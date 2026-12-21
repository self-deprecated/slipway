#!/usr/bin/env bash
# The iOS/iPadOS app's review loop end to end, on the build Mac: a Slipway server with a stand-in Clerk instance, the
# fixture sites in scripts/ios-e2e/ deployed to it, the app paired with it, and ReviewFlowTests driving the app on a
# fresh Simulator. Then the agent's side: `slipway feedback --wait` must get the note with its element and screenshot.
# PushTests: a notification sealed as a server seals it for the relay must open with the key the app holds.
# CopyTests: a comment and a note on a post reach the agent waiting in `slipway copy wait`, and its revision plays in.
#
# Runs from the repository root where XcodeGen has generated ios/Slipway.xcodeproj (eve: `eve submit exec --
# scripts/ios-e2e.sh`). Screenshots go to $EVE_ARTIFACTS/screenshots, the log to $EVE_ARTIFACTS/e2e.log.
# It builds Release, as TestFlight does (a Release-only fault once emptied the inbox); `scripts/ios-e2e.sh Debug` for
# Debug. Pass `ipad` (or a Simulator device type name) as the second argument or via SLIPWAY_SIMULATOR for an iPad run.
set -euo pipefail

configuration=${1:-Release}
simulator_choice=${2:-${SLIPWAY_SIMULATOR:-iphone}}
root=$(pwd)
project_dir=${EVE_PROJECT_DIR:-$root/ios}
tmp=$(mktemp -d)
artifacts=${EVE_ARTIFACTS:-$tmp/artifacts}
mkdir -p "$artifacts"
exec > >(tee "$artifacts/e2e.log") 2>&1

port=47811
clerk_port=47812
server="http://localhost:$port"
pids=()
udid=""
cleanup() {
  status=$?
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  if [ -n "$udid" ]; then
    xcrun simctl spawn "$udid" log show --last 15m --style compact \
      --predicate 'subsystem == "ai.selfdeprecated.slipway" OR process == "SlipwayNotifications"' \
      > "$artifacts/simulator.log" 2>&1 || true
    xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
    xcrun simctl delete "$udid" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
  echo "e2e: exit $status"
  exit $status
}
trap cleanup EXIT

# The CLI, run with node so it needs no executable bit after the upload. (Background jobs run node itself, so the
# cleanup's kill reaches it rather than a subshell.)
slipway() { node "$root/src/cli.ts" "$@"; }
# A run that died before its cleanup can leave its servers on the test ports.
for p in $port $clerk_port; do
  stale=$(lsof -ti "tcp:$p" -sTCP:LISTEN || true)
  [ -n "$stale" ] && { echo "e2e: stopping a stale process on port $p"; kill $stale; sleep 1; }
done

export SLIPWAY_HOME="$tmp/home" SLIPWAY_PORT=$port SLIPWAY_URL="http://127.0.0.1:$port" XDG_CONFIG_HOME="$tmp/config"
unset SLIPWAY_TOKEN SLIPWAY_DOMAIN

echo "e2e: Clerk stand-in and server"
PORT=$clerk_port TOKEN_FILE="$tmp/session-token" node scripts/ios-e2e/clerk-stub.mjs &
pids+=($!)
# *.localhost resolves to ::1 first on macOS, so listen on both stacks.
SLIPWAY_HOST=:: SLIPWAY_CLERK_ISSUER="http://127.0.0.1:$clerk_port" node src/cli.ts serve > "$artifacts/server.log" 2>&1 &
pids+=($!)
for i in $(seq 150); do
  curl -fsS -o /dev/null "http://127.0.0.1:$port/api/version" -H "authorization: Bearer $(cat "$SLIPWAY_HOME/token" 2>/dev/null)" 2>/dev/null && break
  [ "$i" = 150 ] && { echo "e2e: the server didn't start in 30 s"; exit 1; }
  sleep 0.2
done
token=$(cat "$tmp/session-token")

echo "e2e: deploying the fixtures"
slipway deploy scripts/ios-e2e/settings-demo --name settings-demo --look-at /settings -m "Is the settings page clear?"
slipway deploy scripts/ios-e2e/buttons --name buttons -m "New save button"
slipway deploy scripts/ios-e2e/diagram --name diagram -m "Which box should lead?"

echo "e2e: a Yay/Nay card with a video (YayNayTests)"
slipway yaynay push --batch e2e-video --channel e2e --question "Does this clip land?" --video scripts/ios-e2e/clip.mp4
echo "e2e: a Yay/Nay card with an image, after the video's in the deck (YayNayTests.testZoomingAnImage)"
slipway yaynay push --batch e2e-image --channel e2e --question "Is the icon sharp?" --image ios/Slipway/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png

echo "e2e: a LinkedIn post on the Copy tab, and its agent waiting for the markup (CopyTests)"
printf "On Saturday I'm hosting a hackathon where you can't touch your keyboard.\n\nYou build a real app in a day by phoning your coding agents. Free, 50 places.\n" > "$tmp/post.md"
printf "Saturday: a hackathon with one rule. No keyboards.\n\nBuild a real app in a day by calling your coding agents. Free, 50 places.\n" > "$tmp/post-2.md"
printf '[{"quote": "one rule", "why": "Shorter, and it leads with the rule"}]\n' > "$tmp/reasons.json"
slipway copy new e2e-post --file "$tmp/post.md" --title "Hackathon post" --platform linkedin --author "Sam Rivers"
# The agent's side: the markup (with the test's note and comment), then the next revision.
(node src/cli.ts copy wait e2e-post --timeout 15m > "$tmp/copy-round.txt" &&
  node src/cli.ts copy revise e2e-post --file "$tmp/post-2.md" --summary "Shorter, less formal" --reasons "$tmp/reasons.json") > "$artifacts/copy-agent.log" 2>&1 &
copy_agent=$!
pids+=($copy_agent)

echo "e2e: pairing the test account"
code=$(slipway pair --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).code))')
curl -fsS "http://127.0.0.1:$port/api/pair" -H "authorization: Bearer $token" -H "content-type: application/json" \
  -d "{\"code\": \"$code\", \"name\": \"UI test\"}"
echo

# ReviewFlowTests.testPairingByHand pairs again in the app, with a code of its own.
code2=$(slipway pair --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).code))')

# The agent waits for the reviewer's updates while the test makes them.
node src/cli.ts feedback diagram --wait --timeout 15m --json --images "$tmp/shots" > "$tmp/feedback.json" &
feedback=$!

case "$simulator_choice" in
  iphone|iPhone)
    device_type=$(xcrun simctl list devicetypes | grep -oE "iPhone 1[6-9] Pro \(" | tail -1 | sed 's/ ($//')
    device_type=${device_type:-iPhone 16}
    ;;
  ipad|iPad)
    device_type=$(xcrun simctl list devicetypes | grep -oE "iPad Pro 13-inch \(M[0-9]+\) \(" | tail -1 | sed 's/ ($//')
    if [ -z "$device_type" ]; then
      device_type=$(xcrun simctl list devicetypes | grep -oE "iPad Pro 13-inch[^\(]*\(" | tail -1 | sed 's/ ($//')
    fi
    device_type=${device_type:-iPad Pro 13-inch (M4)}
    ;;
  *)
    device_type=$simulator_choice
    ;;
esac
udid=$(xcrun simctl create slipway-e2e "$device_type")
echo "e2e: testing on $device_type ($udid)"
# Booted here, so xcodebuild leaves it running and its log can be read at the end.
xcrun simctl boot "$udid"

# Signed to run locally (ad hoc), so the App Group the app shares with its notification extension exists.
xcodebuild_run() {
  local name=$1
  shift
  local status=0
  (cd "$project_dir" && TEST_RUNNER_SLIPWAY_SERVER="$server" TEST_RUNNER_SLIPWAY_TOKEN="$token" \
    TEST_RUNNER_SLIPWAY_PAIR_CODE="$code2" TEST_RUNNER_SLIPWAY_PUSH_KEY="$push_key" \
    TEST_RUNNER_SLIPWAY_PUSH_SEALED="$push_sealed" xcodebuild "$@" \
    -project Slipway.xcodeproj -scheme Slipway -configuration "$configuration" -destination "id=$udid" \
    -derivedDataPath "$tmp/derived" -resultBundlePath "$tmp/$name.xcresult" \
    CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= > "$tmp/$name.log" 2>&1) || status=$?
  grep -E "error:|failed|passed|Test Case|TEST (SUCCEEDED|FAILED)|\*\* " "$tmp/$name.log" | grep -v "^ld: warning" >> "$artifacts/xcodebuild.log" || true
  tail -40 "$tmp/$name.log" >> "$artifacts/xcodebuild.log"
  if [ -d "$tmp/$name.xcresult" ]; then
    xcrun xcresulttool export attachments --path "$tmp/$name.xcresult" --output-path "$tmp/attachments-$name" >/dev/null 2>&1 || true
    # Named after the test's attachments: 1-inbox.png, 2-markup.png, …
    node -e '
      const fs = require("fs"), [dir, out] = process.argv.slice(1);
      fs.mkdirSync(out, { recursive: true });
      for (const test of JSON.parse(fs.readFileSync(dir + "/manifest.json", "utf8")))
        for (const a of test.attachments)
          fs.renameSync(`${dir}/${a.exportedFileName}`, `${out}/${a.suggestedHumanReadableName.replace(/_\d+_[0-9A-F-]+\.png$/, ".png")}`);
    ' "$tmp/attachments-$name" "$artifacts/screenshots" 2>/dev/null || true
  fi
  if [ "$status" != 0 ]; then
    echo "e2e: xcodebuild $name failed ($status); see xcodebuild.log"
    exit 1
  fi
}

# The notification a server would send for the diagram app, sealed as src/push.ts does: AES-256-GCM,
# base64(nonce || ciphertext || tag), under a key the app is given with -uiTestPushKey.
push_key=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')
push_sealed=$(node -e '
  const { createCipheriv, randomBytes } = require("crypto");
  const [key, server] = process.argv.slice(1);
  const message = { title: "diagram", body: "Pushed through the relay", server, app: "diagram", release: "e2e", path: "/" };
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), nonce);
  console.log(Buffer.concat([nonce, cipher.update(JSON.stringify(message)), cipher.final(), cipher.getAuthTag()]).toString("base64"));
' "$push_key" "$server")

xcodebuild_run review test


echo "e2e: the agent's side"
if ! wait "$feedback"; then
  echo "e2e: slipway feedback --wait failed"
  exit 1
fi
node -e '
  const notes = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const note = notes.find((n) => n.text === "This should be bigger");
  if (!note) throw new Error("no sent note: " + JSON.stringify(notes));
  if (note.target?.selector !== "#box-b") throw new Error("wrong element: " + JSON.stringify(note.target));
  if (!note.image || !require("fs").statSync(note.imageFile).size) throw new Error("no screenshot");
  console.log("e2e: the agent got", JSON.stringify({ path: note.path, selector: note.target.selector, text: note.text }));
' "$tmp/feedback.json"
cp "$tmp"/shots/*.jpg "$artifacts/" 2>/dev/null || true
if ! wait "$copy_agent"; then
  echo "e2e: the copy agent didn't get the markup or couldn't revise; see copy-agent.log"
  exit 1
fi
cp "$tmp/copy-round.txt" "$artifacts/"
grep -q "Shorter please" "$tmp/copy-round.txt" || { echo "e2e: the round lacks the note"; exit 1; }
grep -q "Too formal" "$tmp/copy-round.txt" || { echo "e2e: the round lacks the comment"; exit 1; }
echo "e2e: the copy agent got the note and the comment, and revised"
drafts=$(curl -fsS "http://127.0.0.1:$port/api/apps/buttons/feedback?state=draft" -H "authorization: Bearer $token")
echo "$drafts" | grep -q '"Make this green"' || { echo "e2e: the button note isn't a draft on the server: $drafts"; exit 1; }
echo "e2e: passed"
