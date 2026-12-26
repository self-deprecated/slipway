import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

// Newer than this package's Node types.
const { registerHooks } = process.getBuiltinModule("node:module") as any;
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;

// Run the real Durable Object on Node, with SQLite in memory.
registerHooks({
  resolve(specifier: string, context: unknown, next: any) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true };
    }
    return next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  },
});
const source = "../src/workspace-do.ts";
const { WorkspaceDO } = (await import(source)) as any;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (t: number) => new Date(t).toISOString();

let db: any;
let workspace: any;
let ran: { sql: string; args: any[]; rows: number }[]; // the statements of the last call
let sockets: Set<string>; // batches an agent holds a WebSocket for

/** Start the Durable Object on the database as it is. */
function open() {
  const exec = (sql: string, ...args: any[]) => {
    if (/^\s*CREATE/.test(sql)) return db.exec(sql);
    const rows = db.prepare(sql).all(...args);
    ran.push({ sql, args, rows: rows.length });
    return { toArray: () => rows };
  };
  const ctx = {
    storage: { sql: { exec }, setAlarm: async () => {} },
    waitUntil: () => {},
    getWebSockets: (tag: string) => (sockets.has(tag.slice("batch:".length)) ? [{ send() {} }] : []),
  };
  workspace = new WorkspaceDO(ctx, { API_DOMAIN: "api.test", PREVIEW_DOMAIN: "slipway.link", BLOBS: { put: async () => {}, delete: async () => {}, list: async () => ({ objects: [] }) } });
}

beforeEach(async () => {
  mock.timers.reset();
  (mock.timers as any).enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  db = new DatabaseSync(":memory:");
  ran = [];
  sockets = new Set();
  open();
  await call("GET", "deck"); // seeds the welcome batch
  db.exec("DELETE FROM yaynay_cards; DELETE FROM yaynay_batches");
});

async function call(method: string, path: string, body?: unknown, person: string | undefined = "p1") {
  const caller = JSON.stringify({ workspaceId: "user:p1", workspaceSlug: "abcd1234", id: "x", name: "cli", owner: true, person });
  ran = [];
  const res = await workspace.fetch(
    new Request(`https://api.test/api/yaynay/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "x-slipway-caller": caller } }),
  );
  assert.ok(res.ok, `${method} ${path} ${res.status}`);
  return (await res.json()) as any;
}
const agent = (method: string, path: string, body?: unknown) => call(method, path, body, "");
const deliveries = async () => (await call("GET", "deliveries")).deliveries.map((d: any) => `${d.batch} ${d.state} ${d.pending}`);

/** Store a batch directly. Each card is its channel and its verdict, if it has one. */
function store(batch: string, created: number, cards: { channel?: unknown; verdict?: Record<string, unknown> }[]) {
  db.prepare("INSERT INTO yaynay_batches (batch, created_at, updated_at) VALUES (?, ?, ?)").run(batch, iso(created), iso(created));
  const insert = db.prepare("INSERT INTO yaynay_cards (batch, id, seq, card_json, verdict_json) VALUES (?, ?, ?, ?, ?)");
  cards.forEach(({ channel, verdict }, seq) => {
    const id = `0000000${seq}`;
    insert.run(batch, id, seq, JSON.stringify({ id, channel, question: "?" }), verdict ? JSON.stringify(verdict) : null);
  });
}

test("deck, history and deliveries read only the rows they need, through an index", async () => {
  const now = Date.now();
  for (let b = 0; b < 300; b++) {
    const at = iso(now - 2 * DAY - b * 60 * MIN);
    store(`old-${b}`, now - 90 * DAY + b, [{ channel: "a", verdict: { verdict: "yay", at, flushed: at } }, { channel: "b", verdict: { verdict: "nay", at, flushed: at } }]);
  }
  store("new", now - MIN, [{ channel: "a" }, { channel: "a", verdict: { verdict: "yay", at: iso(now) } }]);
  for (const [path, most] of [["deck", 10], ["deliveries", 10], ["history?limit=5", 10], [`history?limit=5&before=${iso(now - 3 * DAY)}`, 10]] as const) {
    await call("GET", path);
    const rows = ran.reduce((sum, q) => sum + q.rows, 0);
    assert.ok(rows <= most, `${path} loaded ${rows} rows`);
    for (const { sql, args } of ran.filter((q) => /FROM yaynay_/.test(q.sql))) {
      for (const { detail } of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args)) assert.doesNotMatch(detail, /^SCAN \w+$/, `${path}: ${sql}`);
    }
  }
});

test("equal timestamps keep their order: newest batch first in history, oldest first in the deck", async () => {
  const now = Date.now();
  const at = iso(now - MIN);
  // One push can create several batches, all with the same time.
  for (const batch of ["m", "z", "a"]) store(batch, now - DAY, [{ channel: "x", verdict: { verdict: "yay", at } }, { channel: "x", verdict: { verdict: "nay", at } }, { channel: "x" }]);
  store("newest", now, [{ channel: "x", verdict: { verdict: "maybe", at } }, { channel: "x" }]);
  store("empty", now, []);
  const keys = (cards: any[]) => cards.map((c) => `${c.batch}/c${Number(c.id)}`);

  const history = await call("GET", "history");
  assert.deepEqual(keys(history.answers), ["newest/c0", "m/c0", "m/c1", "z/c0", "z/c1", "a/c0", "a/c1"]);
  assert.equal(history.next, undefined);
  const page = await call("GET", "history?limit=2");
  assert.deepEqual([keys(page.answers), page.next], [["newest/c0", "m/c0"], at]);
  assert.deepEqual((await call("GET", `history?limit=2&before=${at}`)).answers, []);

  assert.deepEqual(keys((await call("GET", "deck")).cards), ["a/c2", "z/c2", "m/c2", "newest/c1"]);
  assert.deepEqual(keys((await call("GET", "deck?batch=m")).cards), ["m/c2", "a/c2", "z/c2", "newest/c1"]);
  assert.deepEqual(keys((await call("GET", "deck?batch=gone")).cards), ["a/c2", "z/c2", "m/c2", "newest/c1"]);
});

test("like rates cover every channel with an answer, whatever its name", async () => {
  const at = iso(Date.now());
  const answers = (channel: unknown, ...verdicts: string[]) => verdicts.map((verdict) => ({ channel, verdict: { verdict, at } }));
  store("b1", 1, [...answers("b", "yay", "nay"), ...answers("cut\ud83d", "yay"), ...answers("10", "maybe"), { channel: "unanswered" }]);
  store("b2", 2, [...answers("b", "nay"), ...answers(undefined, "nay"), ...answers("2", "yay", "yay", "nay")]);
  const { rates } = await call("GET", "deck");
  assert.deepEqual(Object.entries(rates), [
    ["2", { yay: 2, nay: 1, likeRate: 0.667 }],
    ["10", { yay: 0, nay: 0, likeRate: null }],
    ["b", { yay: 1, nay: 2, likeRate: 0.333 }],
    ["cut\ud83d", { yay: 1, nay: 0, likeRate: 1 }],
    ["undefined", { yay: 0, nay: 1, likeRate: 0 }],
  ]);
});

test("a delivery shows for a day while unsent and 15 minutes once delivered, however old the answer", async () => {
  const { cards } = await agent("POST", "cards", { cards: [{ batch: "one", question: "?" }, { batch: "two", question: "?" }] });
  const answer = (i: number, method = "PUT") => call(method, `batches/${cards[i].batch}/cards/${cards[i].id}/verdict`, { verdict: "yay" });
  assert.deepEqual(await deliveries(), []);
  await answer(0);
  assert.deepEqual(await deliveries(), ["one saved 1"]);
  sockets.add("one");
  assert.deepEqual(await deliveries(), ["one sending 1"]);
  sockets.clear();
  await answer(0, "DELETE");
  assert.deepEqual(await deliveries(), []);
  await answer(0);
  await answer(1);
  assert.deepEqual(await deliveries(), ["one saved 1", "two saved 1"]); // created together: in the order they were pushed

  mock.timers.tick(DAY - 1);
  assert.equal((await deliveries()).length, 2);
  mock.timers.tick(1);
  assert.deepEqual(await deliveries(), []);
  mock.timers.tick(2 * DAY);
  await agent("GET", "batches/one"); // the agent collects it three days late
  assert.deepEqual(await deliveries(), ["one delivered 0"]);
  mock.timers.tick(15 * MIN - 1);
  assert.deepEqual(await deliveries(), ["one delivered 0"]);
  mock.timers.tick(1);
  assert.deepEqual(await deliveries(), []);

  await agent("DELETE", "batches/two");
  assert.deepEqual((await call("GET", "history")).answers.map((c: any) => c.batch), ["one"]);
  mock.timers.tick(91 * DAY);
  await workspace.alarm();
  assert.deepEqual(await call("GET", "history"), { answers: [] });
  assert.deepEqual(await call("GET", "deck"), { cards: [], rates: {} });
});

test("a workspace from before the indexes opens, even with a malformed row", async () => {
  const now = Date.now();
  store("good", now, [{ channel: "a", verdict: { verdict: "yay", at: iso(now), flushed: iso(now) } }, { channel: "a" }]);
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_cards_%'").all()) db.exec(`DROP INDEX ${name}`);
  const add = db.prepare("INSERT INTO yaynay_cards (batch, id, seq, card_json, verdict_json) VALUES ('bad', ?, 0, '{', ?)");
  ["{", "", "null", "[]"].forEach((verdict, i) => add.run(`x${i}`, verdict));
  open();
  open(); // and again, with the indexes there
  add.run("later", "{");
  assert.deepEqual(await deliveries(), ["good delivered 0"]);
  await call("PUT", "batches/good/cards/00000001/verdict", { verdict: "nay" });
  assert.deepEqual(await deliveries(), ["good saved 1"]);
  assert.equal((await call("GET", "history")).answers.length, 2);
});
