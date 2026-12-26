import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";
import { diff, edits } from "../src/copy-diff.js";
import * as copy from "../src/copy.ts";
import { cli, useServer } from "./helpers.ts";

// A stand-in `t3`, as in the Yay/Nay tests: each `t3 thread send <id> -` leaves its message in a directory,
// whole (written aside, then moved), and a thread named broken-… fails the way a t3 that doesn't match the running T3 does.
const t3dir = mkdtempSync(path.join(os.tmpdir(), "slipway-t3-"));
const t3 = path.join(t3dir, "t3");
writeFileSync(
  t3,
  `#!/bin/sh\ncase "$3" in broken-*) echo "[17:25:48.899] ERROR (#2): ServerOwnsDatabaseError: another T3 owns the database"; exit 1;; esac\n` +
    `out="${t3dir}/sent-$(date +%s%N)"\nprintf '%s\\n' "$@" > "$out.args"\ncat > "$out.tmp"\nmv "$out.tmp" "$out.msg"\n`,
  { mode: 0o755 },
);
const sent = () =>
  readdirSync(t3dir)
    .filter((f) => f.endsWith(".msg"))
    .sort()
    .map((f) => ({ args: readFileSync(path.join(t3dir, f.replace(/msg$/, "args")), "utf8").trim().split("\n"), message: readFileSync(path.join(t3dir, f), "utf8") }));
const until = async (check: () => boolean | Promise<boolean>, ms = 6000) => {
  for (const end = Date.now() + ms; !(await check()) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  return check();
};

const s = useServer({ SLIPWAY_T3_BIN: t3, SLIPWAY_YAYNAY_IDLE_S: "1" });
const THREAD = "2e4a1f71-a6f5-90a7-02c2-c3cc65753b55";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0xff, 0xd9]);
const POST = `On Saturday I'm hosting a hackathon where you can't touch your keyboard.

You build a real app in a day by phoning your coding agents.

Bring whatever you use: Codex, Claude Code, Cursor or OpenCode. Free, 50 places.`;

async function files(name: string, given: Record<string, string | Buffer>) {
  const dir = path.join(s.tmp, "copy", name);
  await mkdir(dir, { recursive: true });
  for (const [file, data] of Object.entries(given)) await writeFile(path.join(dir, file), data);
  return (file: string) => path.join(dir, file);
}

const failure = (args: string[]) =>
  promisify(execFile)(cli, args, { env: s.env }).then(
    () => assert.fail("expected the command to fail"),
    (err) => err as { code: number; stderr: string; stdout: string },
  );

// The page's API, as /copy calls it.
const page = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
  s
    .request("localhost", `/copy/api/${route}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    .then((r) => ({ status: r.status, json: JSON.parse(r.body) }));
const item = async (id: string) => (await page("GET", `items/${id}`)).json;

test("the word diff keeps whole words and gives each change its place", () => {
  assert.deepEqual(diff("you can't touch it", "you cannot touch it"), [
    { t: "eq", s: "you " },
    { t: "chg", del: "can't", ins: "cannot" },
    { t: "eq", s: " touch it" },
  ]);
  assert.deepEqual(edits("a b c d", "a x c d e"), [
    { del: "b", ins: "x", at: 2 },
    { del: "", ins: " e", at: 7 },
  ]);
  assert.deepEqual(edits("same", "same"), []);
  // Two long texts with nothing in common don't fill a huge table: the middle is one change.
  const a = Array.from({ length: 2500 }, (_, i) => `a${i}`).join(" "), b = Array.from({ length: 2500 }, (_, i) => `b${i}`).join(" ");
  const big = diff(`Start. ${a} End.`, `Start. ${b} End.`);
  assert.deepEqual([big.length, big[0], big[2]], [3, { t: "eq", s: "Start. " }, { t: "eq", s: " End." }]);
});

test("an approval that reaches the agent after the owner reopened it is followed by a reopen", () => {
  const item = { id: "p", title: "Post", revisions: [{ n: 2, by: "agent", text: "x", at: "" }], outbox: [] } as unknown as copy.Item;
  assert.equal(copy.reopenedAfterSend(item), true);
  assert.match(item.outbox[0].text, /^\*\*Copy reopened: Post\*\* \(`p`\): revision 2 is not final/);
  assert.equal(copy.reopenedAfterSend(item), false, "once");
});

test("an agent puts copy on the page, with its media; the page and the list show it", async () => {
  const f = await files("first", { "post.md": POST + "\n\n", "one.jpg": jpeg });
  const out = await s.slipway("copy", "new", "hackathon", "--file", f("post.md"), "--title", "Voice-only hackathon", "--platform", "linkedin", "--author", "Sam Rivers", "--image", f("one.jpg"), "--thread", THREAD, "--summary", "First go");
  assert.match(out, /Voice-only hackathon is on the Copy page → http:\/\/.*\/copy\?item=hackathon/);
  const html = await s.get("localhost", "/copy");
  assert.equal(html.status, 200);
  assert.match(html.body, /<title>Copy<\/title>/);
  assert.match(html.body, /function diff\(a, b\)/); // the shared diff, inlined
  assert.doesNotMatch(html.body, /^export /m);
  const it = await item("hackathon");
  assert.equal(it.revisions.length, 1);
  assert.equal(it.revisions[0].text, POST); // trailing whitespace gone
  assert.equal(it.author, "Sam Rivers");
  assert.equal(it.unseen, true);
  const media = await s.get("localhost", `/copy/api/items/hackathon/media/${it.media[0]}`);
  assert.equal(media.status, 200);
  assert.equal(media.headers["content-type"], "image/jpeg");
  assert.match(await s.slipway("copy", "list"), /hackathon\s+linkedin\s+r1\s+unseen\s+Voice-only hackathon/);
  assert.match((await failure(["copy", "new", "hackathon", "--file", f("post.md")])).stderr, /409: copy hackathon exists; send a new revision/);
  assert.match((await failure(["copy", "new", "no spaces", "--file", f("post.md")])).stderr, /copy id is letters/);
  // The page marks up; only agents write copy.
  assert.equal((await page("POST", "items", { id: "web", text: "hi" })).status, 403);
  assert.equal((await page("POST", "items/hackathon/seen", { revision: 1 })).json.unseen, false);
});

test("the owner's markup rests, then reaches the thread as one round, with their edits as a revision of theirs", async () => {
  const it = await item("hackathon");
  const text = it.revisions[0].text.replace("phoning", "calling");
  const tools = "Codex, Claude Code, Cursor or OpenCode";
  const draft = {
    base: 1,
    text,
    chips: [{ id: "c1", at: 0, text: "Lead with the no-keyboard rule" }],
    comments: [{ id: "k1", start: text.indexOf(tools), end: text.indexOf(tools) + tools.length, text: "reads like a sponsor slide" }],
    notes: [{ id: "n1", text: "shorter" }],
  };
  // Another site's page can't mark up with the viewer's identity, and the markup must fit the text.
  assert.equal((await page("PUT", "items/hackathon/draft", draft, { origin: "https://evil.example" })).status, 403);
  assert.equal((await page("PUT", "items/hackathon/draft", { ...draft, base: 7 })).status, 409);
  assert.equal((await page("PUT", "items/hackathon/draft", { ...draft, comments: [{ id: "k1", start: 5, end: 99_999, text: "x" }] })).status, 400);
  assert.equal((await page("PUT", "items/hackathon/draft", { ...draft, text: "  " })).status, 400);

  const saved = await page("PUT", "items/hackathon/draft", draft);
  assert.equal(saved.status, 200);
  assert.equal(saved.json.draft.comments[0].quote, tools);
  assert.ok(saved.json.status.draft.due, "it goes once the owner pauses");
  assert.equal(sent().length, 0);

  assert.ok(await until(() => sent().length === 1), "the round reached the thread");
  const [{ args, message }] = sent();
  assert.deepEqual(args, ["thread", "send", THREAD, "-"]);
  assert.match(message, /^\*\*Copy: Voice-only hackathon\*\* \(`hackathon`\) · LinkedIn post · markup on revision 2/);
  assert.match(message, /slipway copy revise hackathon --file post.md/);
  assert.match(message, /keep these as they wrote them:\n- “phoning” → “calling”/);
  assert.match(message, /On the whole text:\n- shorter/);
  assert.match(message, /1\. On “Codex, Claude Code, Cursor or OpenCode”: reads like a sponsor slide/);
  assert.match(message, /```text\n⟦Lead with the no-keyboard rule⟧On Saturday/);
  assert.match(message, /LinkedIn shows about the first 210 characters/);

  assert.ok(await until(async () => !!(await item("hackathon")).round?.delivered), "and it's recorded as delivered");
  const now = await item("hackathon");
  assert.deepEqual(now.revisions.map((r: { by: string }) => r.by), ["agent", "owner"]);
  assert.equal(now.revisions[1].text, text);
  assert.equal(now.round.base, 2);
  assert.equal(now.draft, undefined);
  assert.equal(now.status.agent.state, "delivered");
  assert.match(await s.slipway("copy", "show", "hackathon"), /with you: the owner's markup waits for a revision[\s\S]*⟦Lead with/);

  // The text is locked while the agent revises; comments still collect, for the next round.
  assert.equal((await page("PUT", "items/hackathon/draft", { base: 2, text: text + " More." })).status, 409);
  assert.equal((await page("POST", "items/hackathon/send")).status, 409);
  const later = { base: 2, text, comments: [{ id: "k2", start: text.indexOf("Free"), end: text.indexOf("Free") + 4, text: "say it louder" }] };
  assert.equal((await page("PUT", "items/hackathon/draft", later)).status, 200);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(sent().length, 1, "nothing goes while the agent has the round");
});

test("the agent's revision answers the round, with reasons; waiting comments find their words again", async () => {
  const f = await files("second", {
    "post.md": "You're not allowed to touch your keyboard.\n\nOn Saturday I'm hosting a hackathon: build a real app in a day by calling your agents.\n\nBring whatever agent you use. Free, 50 places.",
    "reasons.json": JSON.stringify([{ quote: "whatever agent you use", why: "The tool list read like a sponsor slide" }]),
  });
  const out = await s.slipway("copy", "revise", "hackathon", "--file", f("post.md"), "--summary", "Shorter, with the rule up front", "--reasons", f("reasons.json"));
  assert.match(out, /revision 3 of hackathon is on the Copy page/);
  const it = await item("hackathon");
  const rev = it.revisions[2];
  assert.equal(rev.by, "agent");
  assert.equal(rev.summary, "Shorter, with the rule up front");
  assert.deepEqual(rev.reasons, [{ quote: "whatever agent you use", why: "The tool list read like a sponsor slide" }]);
  assert.equal(rev.markup.chips[0].text, "Lead with the no-keyboard rule"); // what it answers, for the page's animation
  assert.equal(it.round, undefined);
  assert.equal(it.unseen, true);
  const free = it.draft.comments[0];
  assert.equal(free.quote, "Free");
  assert.equal(rev.text.slice(free.start, free.end), "Free");
  // That comment goes as the next round once it rests again.
  assert.ok(await until(() => sent().length === 2), "the waiting comment went as the next round");
  assert.match(sent()[1].message, /markup on revision 3[\s\S]*On “Free”: say it louder/);
  assert.doesNotMatch(sent()[1].message, /keep these as they wrote them/);
});

test("the agent can't write over the owner's unsent edits, or an approved text", async () => {
  const f = await files("third", { "post.md": "Something else entirely." });
  // Answer the open round first.
  await s.slipway("copy", "revise", "hackathon", "--file", f("post.md"));
  const it = await item("hackathon");
  const n = it.revisions.at(-1).n;
  assert.equal((await page("PUT", "items/hackathon/draft", { base: n, text: "Something else, entirely.", held: true })).status, 200);
  assert.match((await failure(["copy", "revise", "hackathon", "--file", f("post.md")])).stderr, /409: the owner is editing revision 4/);
  // Held: it doesn't go on its own.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await item("hackathon")).revisions.length, n);

  const approved = await page("POST", "items/hackathon/approve");
  assert.equal(approved.status, 200);
  assert.equal(approved.json.revisions.at(-1).by, "owner"); // the unsent edit became the owner's revision
  assert.deepEqual(approved.json.approved.revision, n + 1);
  assert.ok(await until(() => sent().some((m) => m.message.startsWith("**Copy approved: Voice-only hackathon**"))));
  assert.match(sent().at(-1)!.message, /revision 5 is final\.\n\n```text\nSomething else, entirely\.\n```/);
  assert.match((await failure(["copy", "revise", "hackathon", "--file", f("post.md")])).stderr, /409: the owner approved revision 5/);

  assert.equal((await page("DELETE", "items/hackathon/approve")).status, 200);
  assert.ok(await until(() => /^\*\*Copy reopened/.test(sent().at(-1)!.message)));
});

test("restore brings an earlier revision back; take back returns a round to the owner", async () => {
  const restored = await page("POST", "items/hackathon/restore", { revision: 1 });
  assert.equal(restored.status, 200);
  const last = restored.json.revisions.at(-1);
  assert.equal(last.restored, 1);
  assert.equal(last.text, POST);
  assert.equal((await page("POST", "items/hackathon/restore", { revision: last.n })).status, 409);

  const before = sent().length;
  assert.equal((await page("PUT", "items/hackathon/draft", { base: last.n, text: POST, notes: [{ id: "n2", text: "warmer" }], held: true })).status, 200);
  const sentNow = await page("POST", "items/hackathon/send");
  assert.equal(sentNow.status, 200);
  assert.equal(sentNow.json.round.base, last.n);
  assert.ok(await until(() => sent().length === before + 1));
  assert.match(sent().at(-1)!.message, /went back to revision 1's text/);
  const back = await page("DELETE", "items/hackathon/round");
  assert.equal(back.status, 200);
  assert.equal(back.json.round, undefined);
  assert.deepEqual(back.json.draft.notes, [{ id: "n2", text: "warmer" }]);
  assert.equal(back.json.draft.held, true);
});

test("without a thread the agent collects the markup with wait, and it isn't sent twice", async () => {
  const f = await files("nothread", { "post.md": "Plain words for the event page." });
  await s.slipway("copy", "new", "about", "--file", f("post.md"), "--title", "About");
  assert.equal((await page("PUT", "items/about/draft", { base: 1, text: "Plain words for the event page.", notes: [{ id: "n1", text: "friendlier" }] })).status, 200);
  assert.equal((await page("POST", "items/about/send")).status, 200);
  // show only looks: what waits is still there for wait.
  assert.match(await s.slipway("copy", "show", "about"), /On the whole text:\n- friendlier/);
  assert.equal((await item("about")).outbox.length, 1);
  const { stdout } = await promisify(execFile)(cli, ["copy", "wait", "about", "--timeout", "30s"], { env: s.env });
  assert.match(stdout, /^About \(about\) · plain · revision 1 by the agent · with you/);
  assert.match(stdout, /On the whole text:\n- friendlier/);
  const it = await item("about");
  assert.equal(it.outbox.length, 0);
  assert.equal(it.status.agent.state, "delivered");
  assert.match((await failure(["copy", "wait", "about", "--timeout", "1s"])).stderr, /nothing from the owner/);
});

test("a thread that can't be reached is retried, and the page says why", async () => {
  const f = await files("broken", { "post.md": "Hello." });
  await s.slipway("copy", "new", "broken", "--file", f("post.md"), "--thread", "broken-thread");
  assert.equal((await page("PUT", "items/broken/draft", { base: 1, text: "Hello.", notes: [{ id: "n1", text: "more" }] })).status, 200);
  assert.ok(await until(async () => (await item("broken")).status.agent?.state === "failed"));
  const it = await item("broken");
  assert.match(it.status.agent.error, /ServerOwnsDatabaseError: another T3 owns the database/);
  assert.ok(Date.parse(it.status.agent.due) > Date.now() + 30_000);
  assert.equal(it.round.delivered, undefined);
  assert.match(await s.slipway("copy", "rm", "broken"), /removed broken/);
  assert.equal((await page("GET", "items/broken")).status, 404);
});

// What the page makes of a reply: the parts left out are the ones it has.
type Reply = Record<string, any>;
const merged = (had: Reply, v: Reply): Reply => (v.same ? { ...had, ...v } : v);
const bare = ({ version: _v, same: _s, draft: _d, ...rest }: Reply) => rest;

test("a page that says what it has gets the whole item only when more than the draft changed", async () => {
  const f = await files("slim", { "one.md": "One two three.", "two.md": "One two four." });
  await s.slipway("copy", "new", "slim", "--file", f("one.md"));
  const url = "items/slim", draft = (base: number, text: string, more = {}) => ({ base, text, held: true, ...more });
  let has = (await page("GET", `${url}?have=`)).json;
  assert.match(has.version, /^[0-9a-f]{64}$/);
  // Each step's reply, put together with what the page had, is the item as anyone else reads it.
  const step = async (whole: boolean, method: string, route: string, body?: unknown) => {
    const { status, json } = await page(method, `${url}${route}${route.includes("?") ? "&" : "?"}have=${has.version}`, body);
    assert.equal(status, 200);
    assert.equal(!json.same, whole, `${method} ${route}`);
    assert.equal("revisions" in json, whole);
    has = merged(has, json);
    assert.deepEqual(bare(has), bare(await item("slim")), `${method} ${route}`);
    return json;
  };
  const saved = await step(false, "PUT", "/draft", draft(1, "One two three!"));
  assert.ok(!("draft" in saved), "its own draft isn't sent back");
  assert.equal((await step(false, "GET", "")).draft.text, "One two three!", "a draft it may not have is");
  assert.ok(!("draft" in (await step(false, "GET", `?since=${has.updated}`))), "nothing changed");
  // The same request again, as after a dropped connection, changes nothing.
  await step(false, "PUT", "/draft", draft(1, "One two three!"));
  await step(false, "PUT", "/draft", draft(1, "One two three."));
  assert.equal((await step(false, "GET", "")).draft, null, "the draft is gone");

  // A round sent and taken back, an approval and its reopening: as many revisions as before, but never the same item.
  const first = has.version;
  await step(false, "PUT", "/draft", draft(1, "One two three.", { notes: [{ id: "n1", text: "shorter" }] }));
  await step(true, "POST", "/send");
  await step(false, "PUT", "/draft", draft(1, "One two three.", { notes: [{ id: "n2", text: "warmer" }] }));
  assert.equal((await step(true, "DELETE", "/round")).draft.notes.length, 2);
  await step(false, "PUT", "/draft", draft(1, "One two three."));
  await step(true, "POST", "/approve");
  assert.equal((await page("PUT", `${url}/draft?have=${has.version}`, draft(1, "No"))).status, 409);
  await step(true, "DELETE", "/approve");
  await s.slipway("copy", "revise", "slim", "--file", f("two.md"));
  assert.equal((await page("PUT", `${url}/draft?have=${has.version}`, draft(1, "One two three?"))).status, 409);
  await step(true, "GET", "");
  await step(true, "POST", "/restore", { revision: 1 });

  // The version outlives the server, and an item made anew under the same id has another.
  await s.stop();
  await s.start();
  await step(false, "PUT", "/draft", draft(3, "One two three!"));
  await s.slipway("copy", "rm", "slim");
  await s.slipway("copy", "new", "slim", "--file", f("one.md"));
  assert.notEqual((await page("GET", `${url}?have=${first}`)).json.version, first);

  // Without ?have= (the CLI, agents, the app) nothing is left out and nothing added.
  const plain = (await page("PUT", `${url}/draft`, draft(1, "One two three!"))).json;
  assert.deepEqual(plain, await item("slim"));
  assert.ok(plain.revisions && plain.draft && !("version" in plain) && !("same" in plain));
});

test("a page's own save doesn't end its long poll; anyone else's change does", async () => {
  const f = await files("poll", { "one.md": "One two three.", "two.md": "One two four." });
  await s.slipway("copy", "new", "poll", "--file", f("one.md"));
  const url = "items/poll", save = (text: string, query = "") => page("PUT", `${url}/draft${query}`, { base: 1, text, held: true });
  const has = (await page("GET", `${url}?have=`)).json;
  const poll = (query: string, since = has.updated) => {
    const p: { done: boolean; reply: Promise<Reply> } = { done: false, reply: page("GET", `${url}?wait=20&since=${since}${query}`).then((r) => ((p.done = true), r.json)) };
    return p;
  };
  const beat = () => new Promise((r) => setTimeout(r, 300));
  const mine = poll(`&tab=a&have=${has.version}`), other = poll(`&tab=b&have=${has.version}`), app = poll("");
  await beat();
  const last = (await save("One two three!", `?tab=a&have=${has.version}`)).json;
  const seen = await other.reply;
  assert.deepEqual([seen.same, seen.updated, seen.draft.text], [true, last.updated, "One two three!"]);
  assert.equal((await app.reply).revisions.length, 1, "an older page or the app hears of it as before, in full");
  await beat();
  assert.equal(mine.done, false);
  await save("One two three?"); // the app's
  assert.equal((await mine.reply).draft.text, "One two three?");

  const again = poll(`&tab=a&have=${has.version}`, (await item("poll")).updated);
  await beat();
  await save("One two three.", `?tab=a&have=${has.version}`);
  await s.slipway("copy", "revise", "poll", "--file", f("two.md"));
  assert.equal((await again.reply).revisions.length, 2);
  // Every save has its own `updated`, however fast they come: the poll goes by it.
  const quick = await Promise.all(Array.from({ length: 40 }, (_, i) => page("PUT", `${url}/draft`, { base: 2, text: `One ${i}`, held: true })));
  assert.equal(new Set(quick.map((r) => r.json.updated)).size, 40);
});

test("the page keeps to the item chosen while it loads, and never mixes in a late reply", async () => {
  const html = readFileSync(new URL("../src/copy.html", import.meta.url), "utf8");
  const part = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to));
  const asked: { route: string; reply: (v: unknown) => void; fail: (err: Error) => void }[] = [], every: (() => void)[] = [];
  const nothing = () => {};
  const p = vm.createContext({
    api: (_method: string, route: string) => new Promise((reply, fail) => asked.push({ route, reply, fail })),
    setInterval: (fn: () => void) => every.push(fn), document: { hidden: false, addEventListener: nothing }, window: { scrollTo: nothing }, history: { replaceState: nothing },
    enc: encodeURIComponent, collect: () => ({ text: "typed" }), clearTimeout, closePop: nothing, hideBubble: nothing, clearFocus: nothing, refresh: nothing, renderDock: nothing, toast: nothing,
  });
  vm.runInContext(
    `let list = [], item = null, playing = null, feed = false, pollToken = 0, loading = null, dirty = false, saving = null, saveTimer = null; const tab = "t", receive = (v) => { item = v; };` +
      part("async function save()", "// The server's state of the active item.") + part("// ---------- Choosing and following", "// ---------- Marking up"),
    p,
  );
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const answer = async (route: string, v: unknown) => {
    const at = asked.findIndex((a) => a.route.startsWith(route));
    assert.ok(at >= 0, `asked for ${route}`);
    asked.splice(at, 1)[0].reply(v);
    await tick();
  };
  vm.runInContext(`select("slow")`, p);
  await tick();
  every[0](); // the list, polled while "slow" is on its way
  await answer("items", { id: "slow", version: "1", updated: "u1", revisions: [1] }); // the item, asked for first
  assert.equal(vm.runInContext("item.id", p), "slow");
  vm.runInContext(`select("slower")`, p);
  await tick();
  asked.splice(0, asked.length - 1); // the old item's long poll, and the list
  every[0]();
  const listAt = asked.findIndex((a) => a.route === "items");
  asked.splice(listAt, 1)[0].reply([{ id: "first" }, { id: "slower" }]);
  await tick();
  assert.ok(!asked.some((a) => a.route.startsWith("items/first")), "the list doesn't choose another");
  vm.runInContext(`select("last")`, p);
  await tick();
  await answer("items/last", { id: "last", version: "1", updated: "u1", revisions: [1] });
  await answer("items/slower", { id: "slower", version: "1", updated: "u1", revisions: [1] });
  assert.equal(vm.runInContext("item.id", p), "last", "the last one chosen wins");

  // A reply for the version it has is put together; one for a version it's past fetches the item whole.
  assert.deepEqual({ ...(await vm.runInContext(`whole({ id: "last", version: "1", same: true, updated: "u2" })`, p)) }, { id: "last", version: "1", updated: "u2", revisions: [1] });
  const late = vm.runInContext(`item.version = "2"; whole({ id: "last", version: "1", same: true, updated: "u2" })`, p);
  await tick();
  const fresh = { id: "last", version: "2", updated: "u3", revisions: [1, 2] };
  await answer("items/last?have=", fresh).catch(() => assert.fail("the item is fetched whole"));
  assert.equal(await late, fresh);

  // A save refused for a newer revision, whose reload fails too: what's on screen stays, to be saved again.
  asked.length = 0;
  const refused = vm.runInContext("dirty = true; save()", p);
  await tick();
  assert.match(asked[0].route, /^items\/last\/draft\?tab=t&have=2$/);
  asked.shift()!.fail(Object.assign(new Error("revision 2 is the newest now; reload"), { status: 409 }));
  await tick();
  asked.shift()!.fail(new Error("offline"));
  await refused;
  assert.equal(vm.runInContext("dirty && item.updated", p), "u1");
});
