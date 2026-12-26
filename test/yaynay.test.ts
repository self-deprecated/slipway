import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cli, useServer } from "./helpers.ts";

// A stand-in `t3`: each `t3 thread send <id> -` leaves its arguments and message in a directory.
// A thread named broken-… fails the way a t3 that doesn't match the running T3 does.
const t3dir = mkdtempSync(path.join(os.tmpdir(), "slipway-t3-"));
const t3 = path.join(t3dir, "t3");
writeFileSync(
  t3,
  `#!/bin/sh\ncase "$3" in broken-*) echo "[17:25:48.899] ERROR (#2): ServerOwnsDatabaseError: another T3 owns the database"; exit 1;; esac\n` +
    `out="${t3dir}/sent-$(date +%s%N)"\nprintf '%s\\n' "$@" > "$out.args"\ncat > "$out.msg"\necho '{"delivery":"started","threadId":"'$3'"}'\n`,
  { mode: 0o755 },
);
const sent = () =>
  readdirSync(t3dir)
    .filter((f) => f.endsWith(".msg"))
    .sort()
    .map((f) => ({ args: readFileSync(path.join(t3dir, f.replace(/msg$/, "args")), "utf8").trim().split("\n"), message: readFileSync(path.join(t3dir, f), "utf8") }));
const until = async (check: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  return check();
};

const s = useServer({ SLIPWAY_T3_BIN: t3, SLIPWAY_YAYNAY_IDLE_S: "1" });
const THREAD = "mcp:launch:2e4a1f71a6f590a702c2c3cc65753b55a7882272fb6dfbf028f7a1b9e7cc6e51"; // as T3 names launched threads

// The smallest files that pass for a JPEG and for an MP4 of the given length (ftyp, then moov/mvhd).
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0xff, 0xd9]);
function mp4(seconds: number) {
  const sized = (type: string, body: Buffer) => {
    const b = Buffer.concat([Buffer.alloc(4), Buffer.from(type, "latin1"), body]);
    b.writeUInt32BE(b.length, 0);
    return b;
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(seconds * 1000, 16); // duration
  return Buffer.concat([sized("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1")), sized("free", Buffer.alloc(8)), sized("moov", sized("mvhd", mvhd))]);
}

async function cardsFile(name: string, cards: unknown[], files: Record<string, Buffer> = {}) {
  const dir = path.join(s.tmp, "cards", name);
  await mkdir(dir, { recursive: true });
  for (const [file, data] of Object.entries(files)) await writeFile(path.join(dir, file), data);
  await writeFile(path.join(dir, "cards.json"), JSON.stringify(cards));
  return path.join(dir, "cards.json");
}

const failure = (args: string[]) =>
  promisify(execFile)(cli, args, { env: s.env }).then(
    () => assert.fail("expected the command to fail"),
    (err) => err as { code: number; stderr: string; stdout: string },
  );

// The deck's API, as the web page calls it.
const deck = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
  s
    .request("localhost", `/yaynay/api/${route}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    .then((r) => ({ status: r.status, json: JSON.parse(r.body) }));

const pitches = [
  { batch: "ss-pitches", channel: "still-supported", stage: "pitch", kind: "pitch", question: "Worth a storyboard?", title: "Cats run a bank", hook: "The vault is a litter box.", details: "Long notes", media: ["one.jpg"], ref: "c7" },
  { batch: "ss-pitches", channel: "still-supported", stage: "clip", kind: "media", question: "Does the opening land?", title: "Opening", media: ["clip.mp4"], ref: "c8" },
  { batch: "ss-pitches", channel: "still-supported", stage: "decision", kind: "choice", question: "Which thumbnail?", options: [{ id: "a", label: "Red" }, { id: "b", label: "Blue" }] },
];

test("push uploads media, keeps refs in order, and the deck serves the cards and their media", async () => {
  const file = await cardsFile("pitches", pitches, { "one.jpg": jpeg, "clip.mp4": mp4(5) });
  const pushed = JSON.parse(await s.slipway("yaynay", "push", "--file", file, "--thread", THREAD, "--json"));
  assert.deepEqual(pushed.cards.map((c: { ref?: string }) => c.ref), ["c7", "c8", undefined]);
  assert.ok(pushed.cards.every((c: { id: string; batch: string }) => /^[0-9a-f]{8}$/.test(c.id) && c.batch === "ss-pitches"));

  const page = await s.get("localhost", "/yaynay");
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Yay\/Nay<\/title>/);
  const { json } = await deck("GET", "deck?batch=ss-pitches");
  assert.deepEqual(json.cards.map((c: { question: string }) => c.question), pitches.map((p) => p.question));
  const [first, second] = json.cards;
  assert.match(first.media[0], /^[0-9a-f]{16}\.jpg$/);
  assert.equal(first.thread, THREAD);
  const video = await s.get("localhost", `/yaynay/api/batches/ss-pitches/media/${second.media[0]}`, { range: "bytes=0-3" });
  assert.equal(video.status, 206);
  assert.equal(video.headers["content-type"], "video/mp4");
  assert.match(String(video.headers["content-range"]), /^bytes 0-3\/\d+$/);
  // Named by its content, so its tag is a strong one: valid for resuming a download.
  const mediaUrl = `/yaynay/api/batches/ss-pitches/media/${second.media[0]}`;
  const tag = video.headers.etag!;
  assert.match(tag, /^"/);
  assert.equal((await s.get("localhost", mediaUrl, { "if-none-match": tag })).status, 304);
  assert.equal((await s.get("localhost", mediaUrl, { range: "bytes=0-3", "if-range": tag })).status, 206);

  const list = await s.slipway("yaynay", "list");
  assert.match(list, /ss-pitches\s+0\/3/);
});

test("cards that break the contract are refused before anything is stored", async () => {
  const long = await cardsFile("long", [{ ...pitches[0], batch: "bad", media: [], question: "x".repeat(141) }]);
  assert.match((await failure(["yaynay", "push", "--file", long])).stderr, /card 1: question is 141 characters; keep it to 140/);
  const tooLong = await cardsFile("video", [{ batch: "bad", kind: "media", question: "?", media: ["long.mp4"] }], { "long.mp4": mp4(61) });
  assert.match((await failure(["yaynay", "push", "--file", tooLong])).stderr, /413: the video is 61 s; keep it to 60 s/);
  const notMedia = await cardsFile("text", [{ batch: "bad", kind: "media", question: "?", media: ["notes.txt"] }], { "notes.txt": Buffer.from("hello") });
  assert.match((await failure(["yaynay", "push", "--file", notMedia])).stderr, /415/);
  const optionLike = await cardsFile("thread", [{ batch: "bad", question: "?", thread: "-rf" }]);
  assert.match((await failure(["yaynay", "push", "--file", optionLike])).stderr, /card 1: thread "-rf" is not a T3 thread id/);
  assert.doesNotMatch(await s.slipway("yaynay", "list"), /^bad /m);
  // The deck answers; only agents push.
  assert.equal((await deck("POST", "cards", { cards: [{ batch: "web", question: "?" }] })).status, 403);
});

test("answers reach the thread as one summary once the batch is finished, and wait returns them", async () => {
  const { json } = await deck("GET", "deck?batch=ss-pitches");
  const [pitch, clip, choice] = json.cards;
  const verdict = (c: { id: string }, body: unknown, headers?: Record<string, string>) => deck("PUT", `batches/ss-pitches/cards/${c.id}/verdict`, body, headers);
  // Another site's page can't answer with the viewer's identity.
  assert.equal((await verdict(pitch, { verdict: "yay" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await verdict(pitch, { verdict: "yay" }, { "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await verdict(pitch, { verdict: "meh" })).status, 400);
  assert.equal((await verdict(choice, { verdict: "choice", choice: "z" })).status, 400);

  assert.equal((await verdict(pitch, { verdict: "nay" })).status, 200);
  assert.equal((await verdict(pitch, { verdict: "nay", reason: "weak hook", note: "cats are tired" })).status, 200);
  assert.equal((await verdict(clip, { verdict: "yay" })).status, 200);
  assert.equal(sent().length, 0); // not finished yet
  const done = await verdict(choice, { verdict: "choice", choice: "b" });
  assert.equal(done.json.finished, true);

  assert.ok(await until(() => sent().length > 0), "a summary reached the thread");
  await new Promise((r) => setTimeout(r, 1500)); // and nothing more follows
  const messages = sent();
  assert.equal(messages.length, 1, messages.map((m) => m.message).join("\n---\n"));
  const [{ args, message }] = messages;
  assert.deepEqual(args, ["thread", "send", THREAD, "-", "--json"]);
  assert.match(message, /^\*\*Yay\/Nay: ss-pitches\*\* · still-supported · like rate 50% \(1 yay, 1 nay\) · finished/);
  assert.match(message, new RegExp(`- \\*\\*NAY\\*\\* · \`${pitch.id}\` · ref c7 · Cats run a bank · \\[weak hook\\] · “cats are tired”`));
  assert.match(message, new RegExp(`- \\*\\*YAY\\*\\* · \`${clip.id}\` · ref c8 · Opening`));
  assert.match(message, new RegExp(`- \\*\\*CHOICE Blue \\(b\\)\\*\\* · \`${choice.id}\` · Which thumbnail\\?`));

  const waited = JSON.parse(await s.slipway("yaynay", "wait", "ss-pitches", "--json"));
  assert.equal(waited.finished, true);
  assert.deepEqual(
    waited.verdicts.map((v: { ref?: string; verdict: string; reason?: string }) => [v.ref, v.verdict, v.reason]),
    [["c7", "nay", "weak hook"], ["c8", "yay", undefined], [undefined, "b", undefined]],
  );
  assert.match(await s.slipway("yaynay", "wait", "ss-pitches"), /like rate 50%/);

  const [stats] = JSON.parse(await s.slipway("yaynay", "stats", "--channel", "still-supported", "--json"));
  assert.equal(stats.likeRate, 0.5);
  assert.deepEqual(stats.nayReasons, [{ reason: "weak hook", count: 1 }]);
  assert.deepEqual(stats.stages.map((st: { stage: string }) => st.stage), ["decision", "pitch", "clip"]);
  assert.match(await s.slipway("yaynay", "stats"), /still-supported\s+all\s+1\s+1\s+50%\s+nay: weak hook ×1/);
});

test("a single card from flags; undo puts it back, and Send now delivers at once", async () => {
  const out = await s.slipway("yaynay", "push", "--batch", "one-off", "--channel", "lab", "--question", "Ship the dark theme?", "--options", "Now|Later", "--thread", THREAD);
  assert.match(out, /pushed 1 card to one-off/);
  const [card] = (await deck("GET", "deck?batch=one-off")).json.cards;
  assert.deepEqual(card.options, [{ id: "a", label: "Now" }, { id: "b", label: "Later" }]);
  const before = sent().length;
  await deck("PUT", `batches/one-off/cards/${card.id}/verdict`, { verdict: "choice", choice: "a" });
  await deck("DELETE", `batches/one-off/cards/${card.id}/verdict`);
  assert.equal((await deck("GET", "deck?batch=one-off")).json.cards[0].id, card.id); // back in the deck
  await deck("PUT", `batches/one-off/cards/${card.id}/verdict`, { verdict: "maybe" });
  const send = await deck("POST", "batches/one-off/send");
  assert.deepEqual(send.json.threads, [THREAD]);
  assert.equal(sent().length, before + 1);
  assert.match(sent().at(-1)!.message, /\*\*MAYBE\*\* · `[0-9a-f]{8}` · Ship the dark theme\?/);
});

test("answers the agent already read with wait don't reach its thread a second time", async () => {
  await s.slipway("yaynay", "push", "--batch", "waited", "--question", "Keep the intro?", "--thread", THREAD);
  const [card] = (await deck("GET", "deck?batch=waited")).json.cards;
  const before = sent().length;
  // Already waiting when the answer comes, as an agent is, so it reads it well before the 1 s flush.
  const waiting = s.slipway("yaynay", "wait", "waited", "--json");
  await new Promise((r) => setTimeout(r, 1500));
  await deck("PUT", `batches/waited/cards/${card.id}/verdict`, { verdict: "yay" });
  const got = JSON.parse(await waiting);
  assert.equal(got.verdicts[0].verdict, "yay");
  await new Promise((r) => setTimeout(r, 2500)); // past the 1 s flush
  assert.equal(sent().length, before);
});

test("an unclear answer asks the agent for a plainer question and stays out of the like rate", async () => {
  await s.slipway("yaynay", "push", "--batch", "murky", "--channel", "murk", "--question", "Which line waits?", "--title", "Which line waits", "--thread", THREAD);
  const [card] = (await deck("GET", "deck?batch=murky")).json.cards;
  await deck("PUT", `batches/murky/cards/${card.id}/verdict`, { verdict: "unclear", note: "what does 'waits' mean?" });
  await deck("POST", "batches/murky/send");
  const message = sent().at(-1)!.message;
  assert.match(message, new RegExp(`- \\*\\*UNCLEAR\\*\\* · \`${card.id}\` · Which line waits · “what does 'waits' mean\\?”`));
  assert.match(message, /Rewrite each as a plainer question/);
  assert.match(message, /like rate – \(0 yay, 0 nay\)/);
  const [stats] = JSON.parse(await s.slipway("yaynay", "stats", "--channel", "murk", "--json"));
  assert.deepEqual([stats.likeRate, stats.stages[0].unclear], [null, 1]);
  assert.equal(JSON.parse(await s.slipway("yaynay", "wait", "murky", "--json")).verdicts[0].verdict, "unclear");
});

test("a reply is the owner's own answer, in words, and needs some", async () => {
  await s.slipway("yaynay", "push", "--batch", "worded", "--question", "Which line waits?", "--options", "A|B", "--thread", THREAD);
  const [card] = (await deck("GET", "deck?batch=worded")).json.cards;
  assert.equal((await deck("PUT", `batches/worded/cards/${card.id}/verdict`, { verdict: "reply" })).status, 400);
  await deck("PUT", `batches/worded/cards/${card.id}/verdict`, { verdict: "reply", note: "Neither. Park Europe until we have a story." });
  await deck("POST", "batches/worded/send");
  assert.match(sent().at(-1)!.message, /- \*\*REPLY\*\* · `[0-9a-f]{8}` · Which line waits\? · “Neither\. Park Europe until we have a story\.”/);
  const [verdict] = JSON.parse(await s.slipway("yaynay", "wait", "worded", "--json")).verdicts;
  assert.deepEqual([verdict.verdict, verdict.note], ["reply", "Neither. Park Europe until we have a story."]);
});

test("history lists every answer, the latest first, a page at a time", async () => {
  await s.slipway("yaynay", "push", "--file", await cardsFile("looked-back", [
    { batch: "looked-back", channel: "past", question: "Old?" },
    { batch: "looked-back", channel: "past", question: "Older?" },
    { batch: "looked-back", channel: "past", question: "Never answered?" },
  ]));
  const [old, older] = (await deck("GET", "deck?batch=looked-back")).json.cards;
  await deck("PUT", `batches/looked-back/cards/${older.id}/verdict`, { verdict: "nay", reason: "boring" });
  await new Promise((r) => setTimeout(r, 5));
  await deck("PUT", `batches/looked-back/cards/${old.id}/verdict`, { verdict: "yay" });

  const first = (await deck("GET", "history?limit=1")).json;
  assert.deepEqual(first.answers.map((c: { batch: string; question: string; verdict: { verdict: string } }) => [c.batch, c.question, c.verdict.verdict]), [["looked-back", "Old?", "yay"]]);
  assert.ok(first.next, "there are more");
  const second = (await deck("GET", `history?limit=1&before=${encodeURIComponent(first.next)}`)).json;
  assert.deepEqual(second.answers.map((c: { question: string; verdict: { reason?: string } }) => [c.question, c.verdict.reason]), [["Older?", "boring"]]);
  const all = (await s.request("localhost", "/yaynay/api/history?limit=500", {}).then((r) => JSON.parse(r.body)));
  assert.equal(all.next, undefined);
  assert.ok(!all.answers.some((c: { question: string }) => c.question === "Never answered?"), "only answered cards");
  const times = all.answers.map((c: { verdict: { at: string } }) => c.verdict.at);
  assert.deepEqual(times, [...times].sort().reverse());
});

test("without a thread, wait returns once answering pauses, and the deck says where the answers are", async () => {
  await s.slipway("yaynay", "push", "--file", await cardsFile("paused", [
    { batch: "paused", question: "First?" },
    { batch: "paused", question: "Second?" },
  ]));
  const status = async () => (await deck("GET", "deliveries")).json.deliveries.find((d: { batch: string }) => d.batch === "paused");
  assert.equal(await status(), undefined); // nothing answered yet
  const [first, second] = (await deck("GET", "deck?batch=paused")).json.cards;
  await deck("PUT", `batches/paused/cards/${first.id}/verdict`, { verdict: "yay" });
  assert.deepEqual([(await status()).state, (await status()).pending], ["saved", 1]); // no agent is waiting

  const waiting = s.slipway("yaynay", "wait", "paused", "--json");
  let state = "";
  for (const end = Date.now() + 900; state !== "sending" && Date.now() < end; ) state = (await status()).state;
  assert.equal(state, "sending"); // an agent is waiting, before the pause ends
  const got = JSON.parse(await waiting); // after the 1 s pause, though a card is left
  assert.deepEqual([got.ready, got.finished, got.verdicts.map((v: { verdict: string | null }) => v.verdict)], [true, false, ["yay", null]]);
  assert.equal((await status()).state, "delivered");

  // Waiting again waits for the next answer, not the ones already read.
  let returned = false;
  const again = s.slipway("yaynay", "wait", "paused", "--json").then((out) => ((returned = true), JSON.parse(out)));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(returned, false);
  await deck("PUT", `batches/paused/cards/${second.id}/verdict`, { verdict: "nay" });
  assert.equal((await again).finished, true);
});

test("a thread that can't be reached shows as failed, with T3's reason, and Send now says so too", async () => {
  await s.slipway("yaynay", "push", "--batch", "unreached", "--question", "Still there?", "--thread", "broken-thread-1");
  const [card] = (await deck("GET", "deck?batch=unreached")).json.cards;
  await deck("PUT", `batches/unreached/cards/${card.id}/verdict`, { verdict: "yay" });
  const sent = await deck("POST", "batches/unreached/send");
  assert.deepEqual(sent.json.threads, []);
  assert.equal(sent.json.delivery.state, "failed");
  assert.equal(sent.json.delivery.error, "ServerOwnsDatabaseError: another T3 owns the database");
  assert.ok(Date.parse(sent.json.delivery.due) > Date.now(), "it says when it tries again");
  const [listed] = (await deck("GET", "deliveries")).json.deliveries.filter((d: { batch: string }) => d.batch === "unreached");
  assert.deepEqual([listed.state, listed.pending], ["failed", 1]);
  await s.slipway("yaynay", "rm", "unreached"); // and its retries stop
});

test("wait gives up after --timeout, and rm removes a batch with its media", async () => {
  await s.slipway("yaynay", "push", "--batch", "waiting", "--question", "Anyone there?");
  const err = await failure(["yaynay", "wait", "waiting", "--timeout", "1s"]);
  assert.equal(err.code, 1);
  assert.match(err.stderr, /waiting: 0\/1 answered when --timeout 1s passed/);
  assert.match(err.stdout, /\(unanswered\)/);

  assert.match(await s.slipway("yaynay", "rm", "ss-pitches"), /removed ss-pitches/);
  assert.doesNotMatch(await s.slipway("yaynay", "list"), /ss-pitches/);
  assert.equal((await deck("GET", "batches/ss-pitches")).status, 404);
  assert.match((await failure(["yaynay", "rm", "ss-pitches"])).stderr, /404: no batch ss-pitches/);
});

test("compare cards upload per-option media, support custom reasons and URLs, and accept choice + note", async () => {
  const file = await cardsFile(
    "compare",
    [
      {
        batch: "ab-hero",
        channel: "design",
        stage: "preview",
        question: "Which hero layout reads better?",
        reasons: ["too busy", "low contrast"],
        options: [
          { id: "a", label: "Compact", description: "Single column", media: ["opt-a.jpg"], url: "https://a.slipway.link" },
          { id: "b", label: "Editorial", description: "Split hero", media: ["opt-b.jpg"], app: "hero-b", path: "/v2" },
        ],
      },
    ],
    { "opt-a.jpg": jpeg, "opt-b.jpg": jpeg },
  );
  const pushed = JSON.parse(await s.slipway("yaynay", "push", "--file", file, "--json"));
  assert.equal(pushed.cards.length, 1);

  const [card] = (await deck("GET", "deck?batch=ab-hero")).json.cards;
  assert.equal(card.kind, "compare");
  assert.deepEqual(card.reasons, ["too busy", "low contrast"]);
  assert.equal(card.options.length, 2);
  assert.match(card.options[0].media[0], /^[0-9a-f]{16}\.jpg$/);
  assert.equal(card.options[0].url, "https://a.slipway.link");
  assert.equal(card.options[1].app, "hero-b");
  assert.equal(card.options[1].path, "/v2");

  const img = await s.get("localhost", `/yaynay/api/batches/ab-hero/media/${card.options[0].media[0]}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers["content-type"], "image/jpeg");

  const res = await deck("PUT", `batches/ab-hero/cards/${card.id}/verdict`, {
    verdict: "choice",
    choice: "b",
    note: "B, but tighten the headline",
  });
  assert.equal(res.status, 200);
  const waited = JSON.parse(await s.slipway("yaynay", "wait", "ab-hero", "--json"));
  assert.deepEqual([waited.verdicts[0].verdict, waited.verdicts[0].note], ["b", "B, but tighten the headline"]);
});
