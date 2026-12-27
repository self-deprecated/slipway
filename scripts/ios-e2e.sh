#!/usr/bin/env bash
# The iOS/iPadOS app's review loop end to end, on the build Mac: a Slipway server with a stand-in Clerk instance, the
# Havn examples in examples/havn/ deployed to it, the app paired with it, and ReviewFlowTests driving the app on a
# fresh Simulator. Then the agent's side: `slipway feedback --wait` must get the note with its element and screenshot.
# PushTests: a notification sealed as a server seals it for the relay must open with the key the app holds.
# CopyTests: a comment and a note on a post reach the agent waiting in `slipway copy wait`, and its revision plays in;
# typing goes on through one.
#
# Runs from the repository root where XcodeGen has generated ios/Slipway.xcodeproj (eve: `eve submit exec --
# scripts/ios-e2e.sh`). Screenshots go to $EVE_ARTIFACTS/screenshots, the log to $EVE_ARTIFACTS/e2e.log.
# It builds Release, as TestFlight does (a Release-only fault once emptied the inbox); `scripts/ios-e2e.sh Debug` for
# Debug, `copy` for only the copy editor's logic (scripts/ios-e2e/copy-editor.swift). Pass `ipad` (or a Simulator device type name) as the second argument or via SLIPWAY_SIMULATOR for an iPad run.
set -euo pipefail

configuration=${1:-Release}
simulator_choice=${2:-${SLIPWAY_SIMULATOR:-iphone}}
root=$(pwd)
project_dir=${EVE_PROJECT_DIR:-$root/ios}
tmp=$(mktemp -d)
artifacts=${EVE_ARTIFACTS:-$tmp/artifacts}
mkdir -p "$artifacts"
exec > >(tee "$artifacts/e2e.log") 2>&1

# Ask the OS for unused loopback ports. Two jobs on one build Mac must leave each other's servers alone.
read -r port clerk_port < <(node --input-type=module -e '
  import { createServer } from "node:net";
  import { once } from "node:events";
  const servers = ["::1", "127.0.0.1"].map(host => createServer().listen(0, host));
  await Promise.all(servers.map(s => once(s, "listening")));
  console.log(...servers.map(s => s.address().port));
  servers.forEach(s => s.close());
')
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
    if [ -z "${SLIPWAY_TEST_UDID:-}" ]; then
      xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true
      xcrun simctl delete "$udid" >/dev/null 2>&1 || true
    fi
  fi
  rm -rf "$tmp"
  echo "e2e: exit $status"
  exit $status
}
trap cleanup EXIT

# The CLI, run with node so it needs no executable bit after the upload. (Background jobs run node itself, so the
# cleanup's kill reaches it rather than a subshell.)
slipway() { node "$root/src/cli.ts" "$@"; }
export SLIPWAY_HOME="$tmp/home" SLIPWAY_PORT=$port SLIPWAY_URL="http://[::1]:$port" XDG_CONFIG_HOME="$tmp/config"
unset SLIPWAY_TOKEN SLIPWAY_DOMAIN SLIPWAY_NOTIFY_URL SLIPWAY_PUSH_RELAY

echo "e2e: Clerk stand-in and server"
PORT=$clerk_port TOKEN_FILE="$tmp/session-token" node scripts/ios-e2e/clerk-stub.mjs &
pids+=($!)
# *.localhost resolves to ::1 on the simulator. Keep the fixtures on this Mac.
SLIPWAY_HOST=::1 SLIPWAY_CLERK_ISSUER="http://127.0.0.1:$clerk_port" node src/cli.ts serve > "$artifacts/server.log" 2>&1 &
pids+=($!)
for i in $(seq 150); do
  curl -fsS -o /dev/null "$SLIPWAY_URL/api/version" -H "authorization: Bearer $(cat "$SLIPWAY_HOME/token" 2>/dev/null)" 2>/dev/null && break
  [ "$i" = 150 ] && { echo "e2e: the server didn't start in 30 s"; exit 1; }
  sleep 0.2
done
export SLIPWAY_TOKEN=$(cat "$SLIPWAY_HOME/token") # the agent's; the CLI looks it up itself only for 127.0.0.1
token=$(cat "$tmp/session-token")

echo "e2e: pairing the test account"
code=$(slipway pair --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).code))')
curl -fsS "$SLIPWAY_URL/api/pair" -H "authorization: Bearer $token" -H "content-type: application/json" \
  -d "{\"code\": \"$code\", \"name\": \"UI test\"}"
echo

echo "e2e: the copy editor, with replies crossing"
node scripts/ios-e2e/carry-cases.mjs > "$tmp/carry-cases.json"
xcrun swiftc -swift-version 5 -parse-as-library -o "$tmp/copy-editor" ios/Slipway/Copy{Model,Carry,Editor}.swift scripts/ios-e2e/copy-editor.swift
OWNER_TOKEN=$token CARRY_CASES="$tmp/carry-cases.json" "$tmp/copy-editor"
[ "$configuration" = copy ] && { echo "e2e: only the copy editor was asked for"; exit 0; }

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
if [ -n "${SLIPWAY_TEST_UDID:-}" ]; then
  # Only for a dedicated, already booted test device. The tests reset Slipway's local state.
  udid=$SLIPWAY_TEST_UDID
else
  udid=$(xcrun simctl create slipway-e2e "$device_type")
  xcrun simctl boot "$udid"
fi
echo "e2e: testing on $device_type ($udid)"

# Signed to run locally (ad hoc), so the App Group the app shares with its notification extension exists.
xcodebuild_run() {
  local name=$1
  shift
  local status=0
  (cd "$project_dir" && TEST_RUNNER_SLIPWAY_SERVER="$server" TEST_RUNNER_SLIPWAY_STALLED_SERVER="http://127.0.0.1:$clerk_port" TEST_RUNNER_SLIPWAY_TOKEN="$token" TEST_RUNNER_SLIPWAY_AGENT_TOKEN="$SLIPWAY_TOKEN" \
    TEST_RUNNER_SLIPWAY_PAIR_CODE="$code2" TEST_RUNNER_SLIPWAY_PUSH_KEY="$push_key" \
    TEST_RUNNER_SLIPWAY_PUSH_SEALED="$push_sealed" xcodebuild "$@" \
    -project Slipway.xcodeproj -scheme Slipway -configuration "$configuration" -destination "id=$udid" \
    -derivedDataPath "${SLIPWAY_DERIVED_DATA:-$tmp/derived}" -resultBundlePath "$tmp/$name.xcresult" \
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

# Built before anything that runs out (a pairing code lasts 10 minutes, the agents wait 15): on a busy Mac the build
# alone can take that long.
code2="" push_key="" push_sealed=""
echo "e2e: building"
xcodebuild_run build build-for-testing

# Cards are shown oldest first. The video playback test precedes the poster comparison.
slipway yaynay push --batch e2e-video --channel Havn --question "Does this clip land?" --video scripts/ios-e2e/clip.mp4
echo "e2e: deploying Havn and preparing its poster and copy reviews"
bash scripts/ios-e2e/seed.sh
(node src/cli.ts copy wait night-sailings --timeout 15m > "$tmp/copy-round.txt" &&
  node src/cli.ts copy revise night-sailings --file examples/havn/revised.md \
    --summary "Lead with the sunset and the new time" --reasons examples/havn/reasons.json) > "$artifacts/copy-agent.log" 2>&1 &
copy_agent=$!
pids+=($copy_agent)

echo "The ferry leaves from pier three." > "$tmp/pier.md"
slipway copy new pier-notice --file "$tmp/pier.md" --title "Pier notice"

# ReviewFlowTests.testPairingByHand pairs again in the app, with a code of its own.
code2=$(slipway pair --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).code))')

# The agent waits for the reviewer's updates while the test makes them.
node src/cli.ts feedback island-ferry --wait --timeout 15m --json --images "$tmp/shots" > "$tmp/feedback.json" &
feedback=$!
pids+=($feedback)

# The notification a server would send for the ferry preview, sealed as src/push.ts does: AES-256-GCM,
# base64(nonce || ciphertext || tag), under a key the app is given with -uiTestPushKey.
push_key=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')
push_sealed=$(node -e '
  const { createCipheriv, randomBytes } = require("crypto");
  const [key, server] = process.argv.slice(1);
  const message = { title: "Island Ferry", body: "Pushed through the relay", server, app: "island-ferry", release: "e2e", path: "/" };
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), nonce);
  console.log(Buffer.concat([nonce, cipher.update(JSON.stringify(message)), cipher.final(), cipher.getAuthTag()]).toString("base64"));
' "$push_key" "$server")

xcodebuild_run review test-without-building

echo "e2e: the agent's side"
if ! wait "$feedback"; then
  echo "e2e: slipway feedback --wait failed"
  exit 1
fi
node -e '
  const notes = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const [selector, text] of [
    ["#book", "Show the total on the button so I know what I’m paying."],
    ["#crossing", "Use the night illustration after sunset."]
  ]) {
    const note = notes.find(n => n.target?.selector === selector);
    if (note?.text !== text) throw new Error("missing note for " + selector + ": " + JSON.stringify(notes));
    if (!note.image || !require("fs").statSync(note.imageFile).size) throw new Error("no screenshot for " + selector);
    console.log("e2e: the agent got", JSON.stringify({ path: note.path, selector, text }));
  }
' "$tmp/feedback.json"
cp "$tmp"/shots/*.jpg "$artifacts/" 2>/dev/null || true
if ! wait "$copy_agent"; then
  echo "e2e: the copy agent didn't get the markup or couldn't revise; see copy-agent.log"
  exit 1
fi
cp "$tmp/copy-round.txt" "$artifacts/"
grep -q "Lead with the sunset" "$tmp/copy-round.txt" || { echo "e2e: the round lacks the note"; exit 1; }
grep -Fq 'On “We’re”: Too formal' "$tmp/copy-round.txt" || { echo "e2e: the comment wasn't attached to the opening word"; exit 1; }
echo "e2e: the copy agent got the note and the comment, and revised"
drafts=$(curl -fsS "$SLIPWAY_URL/api/apps/sailing-alerts/feedback?state=draft" -H "authorization: Bearer $token")
echo "$drafts" | grep -q '"Confirm which alerts are on."' || { echo "e2e: the button note isn't a draft on the server: $drafts"; exit 1; }
map_drafts=$(curl -fsS "$SLIPWAY_URL/api/apps/island-map/feedback?state=draft" -H "authorization: Bearer $token")
echo "$map_drafts" | grep -q '"#ferry-stop"' || { echo "e2e: missing SVG marker draft"; exit 1; }
echo "e2e: passed"
