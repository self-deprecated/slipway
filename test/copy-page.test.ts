import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, test } from "node:test";
import { openCopyPage, type Fate, type Sent } from "./copy-page.ts";
import { useServer } from "./helpers.ts";

const s = useServer({ SLIPWAY_YAYNAY_IDLE_S: "600", SLIPWAY_T3_BIN: "/bin/false", SLIPWAY_TOKEN: "tok" });
type Page = Awaited<ReturnType<typeof openCopyPage>>;
type Data = Record<string, any>;
const pages: Page[] = [];
afterEach(() => pages.splice(0).forEach((p) => p.close()));

const TEXT = "One two three four.\n\nFive six seven eight.";
const call = async (method: string, route: string, body?: unknown, agent = false) => {
  const r = await s.request("localhost", `${agent ? "/api/copy" : "/copy/api"}/${route}`, {
    method,
    headers: { "content-type": "application/json", connection: "close", ...(agent ? { authorization: "Bearer tok" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: JSON.parse(r.body) as Data };
};
const item = async (id: string) => (await call("GET", `items/${id}`)).json;
const create = (id: string, text = TEXT) => call("POST", "items", { id, text }, true);
const revise = (id: string, text: string) => call("POST", `items/${id}/revisions`, { text, summary: "Again" }, true);
let html = "";
async function open(id: string) {
  const p = await openCopyPage((html ||= (await s.get("localhost", "/copy")).body), s.request, id);
  pages.push(p);
  return p;
}
const isSave = (r: Sent) => r.method === "PUT", isPoll = (r: Sent) => r.route.includes("wait=");
const until = async (check: () => unknown, what: string) => {
  for (const end = Date.now() + 8000; !(await check()); await new Promise((r) => setTimeout(r, 10))) assert.ok(Date.now() < end, what);
};
function gate() {
  let open = () => {};
  const shut = new Promise<void>((r) => (open = r));
  return { shut, open };
}

const plain = ({ version: _v, asked: _a, draft: _d, ...rest }: Data) => JSON.stringify(Object.entries(rest).sort());
const textOf = (v: Data) => (v.draft?.text ?? v.revisions.at(-1).text) as string;
/** The page holds what the server does (its `draft` aside: the editor has the live one) and, with `text`, shows it. */
async function agrees(p: Page, id: string, what: string, text = true) {
  let v: Data = {};
  const ok = async () => {
    v = await item(id);
    return plain(p.item()) === plain(v) && (!text || p.text() === textOf(v));
  };
  await until(ok, what).catch(() => {
    assert.deepEqual({ ...p.item(), version: 0, asked: 0, draft: 0, text: p.text() }, { ...v, version: 0, asked: 0, draft: 0, text: text ? textOf(v) : p.text() }, what);
  });
}

test("two tabs on one item: neither's text is replaced under it, and what happens to the item reaches both", async () => {
  await create("tabs");
  const a = await open("tabs"), b = await open("tabs");
  await a.type(" A1");
  await agrees(a, "tabs", "a save");
  await agrees(b, "tabs", "the other tab hears of it", false);
  assert.equal(b.text(), TEXT);
  assert.equal(b.item().draft.text, `${TEXT} A1`);
  await b.type(" B1");
  await agrees(b, "tabs", "the last to save is what the server has");
  assert.equal(a.text(), `${TEXT} A1`);

  assert.equal((await revise("tabs", "No.")).status, 409, "the agent can't write over unsent edits");
  await a.run("held = true; ed.textContent = latest().text; touch(); save()");
  await a.comment(4, 7, "which two?");
  await a.act("send");
  for (const p of [a, b]) {
    await agrees(p, "tabs", "the round went");
    assert.equal(p.run("editable()"), false);
  }
  await b.note("and warmer");
  await a.act("takeback");
  for (const p of [a, b]) {
    await agrees(p, "tabs", "the round came back");
    assert.deepEqual(p.run("JSON.stringify(collect().comments.map((c) => [c.start, c.end, c.text]))"), '[[4,7,"which two?"]]');
    assert.equal(p.run("collect().notes[0].text"), "and warmer");
  }
  await a.act("send");
  await revise("tabs", TEXT.replace("two", "2"));
  for (const p of [a, b]) await agrees(p, "tabs", "the revision");
  await b.run("playing && playing(); restore(1)");
  for (const p of [a, b]) await agrees(p, "tabs", "restored");
  await a.act("approve");
  for (const p of [a, b]) await agrees(p, "tabs", "approved");
  await b.act("reopen");
  for (const p of [a, b]) await agrees(p, "tabs", "reopened");
  await b.type(" B2");
  await agrees(b, "tabs", "a save after all that");
});

const notesOf = (p: Page): string[] => JSON.parse(p.run("JSON.stringify(collect().notes.map((n) => n.text))"));
/** Changes made on the page while none of its saves arrive. */
async function unsaved(p: Page, code: string) {
  p.fate = (r) => (isSave(r) ? "offline" : undefined);
  await p.run(`held = true; ${code}; touch(); save()`);
  assert.equal(p.run("dirty"), true);
}
const saves = async (p: Page, id: string, what: string) => {
  p.fate = () => undefined;
  await p.run("playing && playing(); save()");
  await agrees(p, id, what);
};

test("what's typed as a revision arrives goes on the new text, which isn't written over", async () => {
  await create("typing");
  const p = await open("typing");
  p.fate = (r) => (isPoll(r) ? "offline" : undefined); // so the page hears of it from the refused save
  await p.run("pollToken++"); // the poll already waiting ends unheard
  await revise("typing", "One two 3 four.\n\nFive six seven eight.");
  await p.type(" Nine ten.");
  assert.equal(p.text(), "One two 3 four.\n\nFive six seven eight. Nine ten.");
  assert.match(p.toast(), /your changes are on the new one/);
  void p.run("follow()");
  await saves(p, "typing", "saved on the new text");
  const v = await item("typing");
  assert.deepEqual([v.draft.text, v.draft.base, v.draft.held, v.revisions.length], [p.text(), 2, true, 2]);
});

test("an edit to words the agent changed too is kept as a note, not put over them", async () => {
  await create("clash");
  const p = await open("clash");
  await unsaved(p, 'replaceRange(ed, 4, 7, "TWO"); replaceRange(ed, 30, 35, "7")');
  await revise("clash", TEXT.replace("two", "2"));
  await until(() => p.run("latest().n") === 2, "the revision");
  assert.equal(p.text(), "One 2 three four.\n\nFive six 7 eight.");
  assert.deepEqual(notesOf(p), ["“two” → “TWO”"]);
  assert.match(p.toast(), /kept as a note/);
  await saves(p, "clash", "both are saved");
});

test("markup made while the agent revises is there after its revision, saved or not", async () => {
  await create("round");
  const p = await open("round");
  await p.note("shorter");
  await p.act("send");
  await p.note("saved");
  await unsaved(p, `addNote("unsaved"); for (const [i, at, end, text] of [["c1", 8, 13, "three?"], ["c2", 0, 3, "One?"]]) { wrapRange(ed, at, end, markOf(i, "draft")); notes.set(i, { kind: "comment", text, state: "draft" }); }`);
  await revise("round", "Well, two three four.\n\nFive.");
  await until(() => p.run("latest().n") === 2, "the revision");
  assert.deepEqual(notesOf(p), ["saved", "unsaved"]);
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(collect().comments)")), [
    { id: "c1", start: 10, end: 15, text: "three?" },
    { id: "c2", lost: true, quote: "One", text: "One?" },
  ]);
  await saves(p, "round", "all saved");
  assert.deepEqual((await item("round")).draft.notes.map((n: Data) => n.text), ["saved", "unsaved"]);
});

test("unsaved edits when the round goes from elsewhere wait as notes, as the text is locked", async () => {
  await create("sent");
  const p = await open("sent");
  await p.note("shorter");
  await unsaved(p, `ed.append(" Nine."); placeChip(makeChip("i1", "a name", "draft"), 3); notes.set("i1", { kind: "chip", text: "a name", state: "draft" })`);
  await call("POST", "items/sent/send");
  await until(() => p.run("!!item.round"), "the round");
  assert.equal(p.text(), TEXT);
  assert.deepEqual(notesOf(p), ["Add “Nine.”", "After “One”: a name"]);
  await saves(p, "sent", "saved for the next round");
});

test("an unsaved instruction keeps its place in the new text, or says where it was", async () => {
  await create("chips");
  const p = await open("chips");
  const chip = (id: string, at: number) => `placeChip(makeChip("${id}", "${id}!", "draft"), ${at}); notes.set("${id}", { kind: "chip", text: "${id}!", state: "draft" })`;
  await unsaved(p, `${chip("b", 28)}; ${chip("a", 5)}`);
  await revise("chips", TEXT.replace("One two", "Two"));
  await until(() => p.run("latest().n") === 2, "the revision");
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(collect().chips)")), [{ id: "b", at: 24, text: "b!" }]);
  assert.deepEqual(notesOf(p), ["After “One t”: a!"]);
  await saves(p, "chips", "saved");
});

test("an approval from elsewhere leaves unsaved work in the note box", async () => {
  await create("approved");
  const p = await open("approved");
  await unsaved(p, 'ed.append(" Nine."); addNote("warmer")');
  await call("POST", "items/approved/approve");
  await until(() => p.run("!!item.approved"), "approved");
  assert.equal(p.text(), TEXT);
  assert.equal(p.run('$("#wholein").value'), "Add “Nine.” · warmer");
  assert.equal(p.run("dirty"), false);
});

test("going back to a revision drops unsaved edits, as it asked, and keeps notes", async () => {
  await create("back");
  const p = await open("back");
  await revise("back", "Brand new.");
  await until(() => p.run("latest().n") === 2, "the revision");
  await p.run("playing && playing()");
  await unsaved(p, 'ed.append(" Dropped."); addNote("kept")');
  await p.run("restore(1)");
  assert.equal(p.text(), TEXT);
  assert.deepEqual(notesOf(p), ["kept"]);
  await saves(p, "back", "saved");
});

test("a save whose reply is lost is saved again, to the same end", async () => {
  await create("lost");
  const p = await open("lost");
  p.fate = (r) => (isSave(r) ? "lost" : undefined);
  await p.type(" typed");
  assert.equal(p.run("dirty"), true);
  assert.equal((await item("lost")).draft.text, `${TEXT} typed`, "it had arrived");
  p.fate = () => undefined;
  await p.run("save()");
  await agrees(p, "lost", "saved again");
  assert.equal((await item("lost")).draft.text, `${TEXT} typed`);
  assert.equal((await item("lost")).revisions.length, 1);
});

test("a save refused while the reload fails too keeps the text on screen", async () => {
  await create("refused");
  const p = await open("refused");
  p.run("pollToken++");
  p.fate = (r) => (isSave(r) ? undefined : "offline");
  await revise("refused", "Brand new.");
  await p.type(" typed");
  assert.equal(p.text(), `${TEXT} typed`);
  assert.equal(p.run("dirty"), true);
  p.fate = () => undefined;
  void p.run("follow()");
  await p.run("save()");
  await agrees(p, "refused", "the next save brings the revision");
});

test("typing carries on across a server restart", async () => {
  await create("restart");
  const p = await open("restart");
  await p.type(" one");
  await s.stop();
  await p.type(" two");
  assert.equal(p.run("dirty"), true);
  await s.start();
  await p.run("save()");
  await agrees(p, "restart", "saved after the restart");
  assert.ok(p.text().endsWith(" one two"));
  await call("PUT", "items/restart/draft", { base: 1, text: TEXT, notes: [{ id: "n1", text: "from the app" }], held: true });
  await until(() => p.item().draft?.notes?.[0]?.text === "from the app", "the long poll is back");
});

test("a reply that comes late never brings back what was there before", async () => {
  await create("late");
  const p = await open("late");
  await p.note("n");
  // A save's reply, held until the agent's revision is on screen.
  const save = gate(), seen = gate();
  p.fate = (r) => (isSave(r) ? save.shut : r.route.includes("/seen") ? seen.shut : undefined);
  const saved = p.note("m");
  await until(async () => (await item("late")).draft.notes.length === 2, "the save arrived");
  await revise("late", "Brand new.");
  await agrees(p, "late", "the revision");
  save.open();
  await saved;
  assert.equal(p.run("latest().n"), 2);
  assert.equal(p.text(), "Brand new.");
  // So does the reply to "seen revision 2", held until the owner has gone back to revision 1 (as revision 3).
  await until(async () => (await item("late")).seen === 2, "revision 2 is seen");
  await p.run("playing && playing(); restore(1)");
  seen.open();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(p.item().seen, 3);
  await p.run("restore(2)");
  // A long poll's whole reply (the round sent elsewhere), held until the page has taken the round back.
  await p.run("playing && playing()");
  await agrees(p, "late", "seen");
  const poll = gate();
  let held = false;
  p.fate = (r) => (isPoll(r) && !held ? ((held = true), poll.shut) : undefined);
  await call("PUT", "items/late/draft", { base: 4, text: "Brand new.", notes: [{ id: "n9", text: "shorter" }], held: true }); // ends the poll already waiting
  await until(() => held, "the held poll went out");
  await call("POST", "items/late/send");
  await p.act("takeback");
  await p.type(" typed since");
  p.run("var rounds = [], real = receive; receive = (...a) => { real(...a); rounds.push(!!item.round); }");
  poll.open();
  await call("PUT", "items/late/draft", { base: 4, text: p.text(), notes: [{ id: "n10", text: "from the app" }], held: true });
  await until(() => p.item().draft?.notes?.[0]?.id === "n10", "the next poll is heard");
  assert.ok(!p.run("rounds.includes(true)"), "the late one never showed");
  await agrees(p, "late", "all as the server has it");
  assert.ok(p.text().endsWith(" typed since"));
  assert.equal(p.run("!!item.round"), false);
});

test("an older item is taken when it's what the server has now: restored from a backup, or removed and made again", async () => {
  await create("backup");
  const file = path.join(s.tmp, "home", "copy", "backup", "item.json");
  const kept = await readFile(file, "utf8");
  const p = await open("backup");
  await p.type(" lost with the disk");
  await s.stop();
  await writeFile(file, kept);
  await s.start();
  await agrees(p, "backup", "the backup is what the page shows", false);
  await p.type(".");
  await agrees(p, "backup", "and it can be edited");

  // Made again while the server's clock is an hour behind what it was.
  await call("DELETE", "items/backup", undefined, true);
  const anew = JSON.parse(kept), past = new Date(Date.now() - 3_600_000).toISOString();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...anew, created: past, updated: past, revisions: [{ ...anew.revisions[0], text: "Another post." }] }));
  if (p.run("!item")) await p.run("loadList()");
  await until(() => p.run("item?.revisions[0].text") === "Another post.", "the new item");
});

// The app, the CLI and older pages: whole replies, from a long poll of their own.
function olderClient(id: string, first: Data) {
  const c = { item: first, open: true };
  const poll = async () => {
    while (c.open) {
      const v = await call("GET", `items/${id}?wait=1&since=${encodeURIComponent(c.item.updated)}`).catch(() => null);
      if (v?.status === 200) c.item = v.json;
    }
  };
  return Object.assign(c, { done: poll() });
}
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// SLIPWAY_COPY_SEED and SLIPWAY_COPY_STEPS try other runs.
const SEED = Number(process.env.SLIPWAY_COPY_SEED ?? 1), STEPS = Number(process.env.SLIPWAY_COPY_STEPS ?? 100);
test(`after any mix of changes the page, an older client and the server hold the same item (seed ${SEED})`, async () => {
  const rnd = random(SEED), pick = <T>(of: T[]) => of[Math.floor(rnd() * of.length)]!;
  const words = () => Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(["harbor", "night", "ferry", "crew", "light"])).join(" ");
  const id = `mix-${SEED}`, url = `items/${id}`;
  await create(id);
  const p = await open(id), old = olderClient(id, await item(id));
  // One reply in ten is lost, and the rest take up to 25 ms, so they overtake each other.
  const chaos = random(SEED + 1);
  p.fate = (): Fate => (chaos() < 0.1 ? "lost" : new Promise((r) => setTimeout(r, chaos() * 25)));
  const saved = async () => {
    for (let i = 0; p.run("dirty") && i < 50; i++) await p.run("save()");
    assert.equal(p.run("dirty"), false);
  };
  const count: Record<string, number> = {}, log: string[] = [];
  let n = 0;
  const change = (v: Data, text: string) => {
    const at = Math.floor(rnd() * (text.length + 1));
    return v.round ? text : `${text.slice(0, at)} ${words()} ${text.slice(at)}`.trimEnd();
  };
  const oldSaves = async () => {
    const v = await item(id), d = v.draft ?? { chips: [], comments: [], notes: [] };
    const r = await call("PUT", `${url}/draft`, { base: v.revisions.at(-1).n, text: v.revisions.at(-1).text, chips: [], comments: [], notes: [...d.notes, { id: `o${n++}`, text: words() }].slice(-5), held: true });
    return { status: r.status };
  };
  const agent = async () => {
    const v = await item(id);
    return revise(id, change({}, v.revisions.at(-1).text).slice(-400));
  };
  const ops: Record<string, () => Promise<unknown>> = {
    async "page types"() {
      if (!p.run("editable()")) return;
      await p.type(` ${words()}`);
      await saved();
      assert.equal(textOf(await item(id)), p.text(), "what was typed is saved");
    },
    async "page marks"() {
      if (p.run("!!item.approved || !!playing") || p.run("notes.size") > 20) return;
      const end = p.text().indexOf(" ", 3);
      await (rnd() < 0.5 || end < 0 ? p.note(words()) : p.comment(0, end, words()));
      await saved();
    },
    async "page clears"() {
      p.run("held = true; for (const [id, x] of [...notes]) if (x.state === 'draft') removeMark(id); if (editable()) ed.textContent = latest().text; touch()");
      await p.run("save()");
      await saved();
    },
    "page sends": () => p.act("send"),
    "page takes back": () => (p.run("!!item.round") ? p.act("takeback") : Promise.resolve()),
    "page approves": () => p.act("approve"),
    "page reopens": () => (p.run("!!item.approved") ? p.act("reopen") : Promise.resolve()),
    "page restores": () => p.run(`restore(${1 + Math.floor(rnd() * p.run("latest().n"))})`),
    "old saves": oldSaves,
    "old sends": () => call("POST", `${url}/send`),
    "old takes back": () => call("DELETE", `${url}/round`),
    "old approves": () => call("POST", `${url}/approve`),
    "old reopens": () => call("DELETE", `${url}/approve`),
    "old restores": () => call("POST", `${url}/restore`, { revision: 1 + Math.floor(rnd() * old.item.revisions.length) }),
    "agent revises": agent,
    async "page types as the agent revises"() {
      if (!p.run("editable()")) return;
      await Promise.all([p.type(` ${words()}`), agent()]);
      await saved();
    },
    async "page marks as the older client sends"() {
      if (p.run("!!item.approved || !!playing")) return;
      await Promise.all([p.note(words()), call("POST", `${url}/send`)]);
      await saved();
    },
  };
  try {
    for (let step = 0; step < STEPS; step++) {
      const name = pick(Object.keys(ops)), before = { item: await item(id), text: p.text() };
      log.push(name);
      await ops[name]!();
      const v = await item(id);
      if (v.updated !== before.item.updated) count[name] = (count[name] ?? 0) + 1;
      const what = `step ${step}, after ${log.slice(-6).join(", ")}`;
      // A draft saved elsewhere leaves this page's text alone; anything else, it shows.
      const elsewhere = name === "old saves";
      await agrees(p, id, what, false);
      if (elsewhere) assert.equal(p.text(), before.text, what);
      else if (!name.startsWith("old") && !name.startsWith("page marks")) await agrees(p, id, what);
      await until(async () => JSON.stringify(old.item) === JSON.stringify(await item(id)), `${what}: the older client`);
    }
  } finally {
    old.open = false;
    await old.done;
  }
  assert.ok(Object.keys(count).length > (STEPS >= 100 ? 10 : 0), `most changes happened: ${JSON.stringify(count)}`);
});
