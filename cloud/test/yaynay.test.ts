import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { transactionSync } from "./transaction.ts";

// Newer than this package's Node types.
const { registerHooks } = (process as any).getBuiltinModule("node:module");
const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");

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
const { WorkspaceDO, computeDelivery } = (await import(source)) as any;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (t: number) => new Date(t).toISOString();

let db: any;
let workspace: any;
let ran: { sql: string; args: any[]; rows: number }[]; // the statements of the last call
let sockets: Set<string>; // batches an agent holds a WebSocket for
let background: Promise<unknown>[]; // what the object still does after its responses

/** Start the Durable Object on the database as it is. */
function open() {
  const exec = (sql: string, ...args: any[]) => {
    if (/^\s*CREATE/.test(sql)) return db.exec(sql);
    const rows = db.prepare(sql).all(...args);
    ran.push({ sql, args, rows: rows.length });
    return { toArray: () => rows, one: () => rows[0] };
  };
  const ctx = {
    storage: { sql: { exec }, transactionSync: transactionSync(db), setAlarm: async () => {} },
    waitUntil: (work: Promise<unknown>) => void background.push(work),
    getWebSockets: (tag: string) => (sockets.has(tag.slice("batch:".length)) ? [{ send() {} }] : []),
  };
  workspace = new WorkspaceDO(ctx, { API_DOMAIN: "api.test", PREVIEW_DOMAIN: "slipway.link", BLOBS: { put: async () => {}, delete: async () => {}, list: async () => ({ objects: [] }) } });
}

beforeEach(async () => {
  mock.timers.reset();
  (mock.timers as any).enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  db = new DatabaseSync(":memory:");
  ran = [];
  background = [];
  sockets = new Set();
  open();
  await call("GET", "deck"); // seeds the welcome batch
  await Promise.all(background);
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

const indexes = () => db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'idx_cards_%' ORDER BY name").all().map((r: any) => r.name);
const dropIndexes = () => indexes().forEach((name: string) => db.exec(`DROP INDEX ${name}`));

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
  // For each statement on the cards: the indexes it uses, how, and any sorting left to do.
  const history = [["SEARCH c USING INDEX idx_cards_answered (<expr><?)", "USE TEMP B-TREE FOR LAST 3 TERMS OF ORDER BY"]];
  const plans = {
    deck: [["SEARCH c USING INDEX idx_cards_verdict (<expr>=?)", "USE TEMP B-TREE FOR ORDER BY"], ["SEARCH yaynay_cards USING INDEX idx_cards_verdict (<expr>>?)"]],
    deliveries: [["SEARCH yaynay_cards USING INDEX idx_cards_answered (<expr>>?)", "SEARCH yaynay_cards USING INDEX idx_cards_flushed (<expr>>?)", "USE TEMP B-TREE FOR ORDER BY"]],
    "history?limit=5": history,
    [`history?limit=5&before=${iso(now - 3 * DAY)}`]: history,
  };
  for (const [path, expected] of Object.entries(plans)) {
    await call("GET", path);
    const rows = ran.reduce((sum, q) => sum + q.rows, 0);
    assert.ok(rows <= 10, `${path} loaded ${rows} rows`);
    const plan = ran
      .filter((q) => /FROM yaynay_cards/.test(q.sql) && !/WHERE batch = \?/.test(q.sql)) // not the loading of one batch
      .map(({ sql, args }) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r: any) => r.detail).filter((d: string) => /yaynay_cards|^\w+ c\b|TEMP/.test(d)));
    assert.deepEqual(plan, expected, path);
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
  await agent("GET", "batches/one?wait=0"); // the agent collects it three days late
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

test("deliveries match a look at every batch, up to the millisecond of each limit", async () => {
  let seed = 1;
  const int = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = <T>(from: T[]) => from[int(from.length)];
  const now = Date.now();
  const ages = [0, 1, 15 * MIN, DAY].flatMap((limit) => [limit - 1, limit, limit + 1]).concat(5 * MIN, 60 * MIN, 3 * DAY);
  const states: Record<string, number> = {};
  for (let round = 0; round < 400; round++) {
    if (round === 200) dropIndexes(); // the answer is the same without them
    db.exec("DELETE FROM yaynay_cards; DELETE FROM yaynay_batches");
    sockets.clear();
    for (let b = int(5); b >= 0; b--) {
      const flushed = pick([0, 1, 2]); // none, some or all of the answers
      const cards = Array.from({ length: int(4) }, () => ({
        verdict: int(4) ? { verdict: "yay", at: iso(now - pick(ages)), flushed: int(2) < flushed ? iso(now - pick(ages)) : undefined } : undefined,
      }));
      store(`b${b}`, now - pick(ages), cards);
      if (int(2)) sockets.add(`b${b}`);
      if (int(2)) db.prepare("UPDATE yaynay_batches SET sent_at = ? WHERE batch = ?").run(iso(now), `b${b}`);
    }
    const every = workspace.listBatches().map((b: any) => computeDelivery(b, now, sockets.has(b.batch)));
    const expected = JSON.parse(JSON.stringify(every.filter(Boolean)));
    assert.deepEqual((await call("GET", "deliveries")).deliveries, expected, `round ${round}`);
    for (const d of every) states[d?.state] = (states[d?.state] ?? 0) + 1;
  }
  for (const state of ["saved", "sending", "delivered", "undefined"]) assert.ok(states[state] > 50, `${state}: ${states[state]}`);
});

test("the indexes are built after the first Yay/Nay response, and the calls work without them", async () => {
  const now = Date.now();
  store("good", now, [{ channel: "a", verdict: { verdict: "yay", at: iso(now), flushed: iso(now) } }, { channel: "a" }]);
  const add = db.prepare("INSERT INTO yaynay_cards (batch, id, seq, card_json, verdict_json) VALUES ('bad', ?, 0, '{', ?)");
  ["{", "", "null", "[]"].forEach((verdict, i) => add.run(`x${i}`, verdict)); // malformed
  const works = async () => {
    assert.deepEqual(await deliveries(), ["good delivered 0"]);
    assert.equal((await call("GET", "history")).answers.length, 1);
    assert.deepEqual((await call("GET", "deck")).rates, { a: { yay: 1, nay: 0, likeRate: 1 } });
  };
  const all = indexes();
  assert.equal(all.length, 3);

  dropIndexes();
  background = [];
  open();
  await call("GET", "batches/good");
  assert.equal(background.length, 0);
  await works();
  assert.deepEqual([indexes(), background.length], [[], 1]);
  await Promise.all(background);
  assert.deepEqual(indexes(), all);
  await works();
  add.run("later", "{");

  // One cannot be built: the others are, and a later start builds the rest.
  dropIndexes();
  const error = mock.method(console, "error", () => {});
  db.exec("CREATE TABLE idx_cards_answered (x)");
  open();
  await works();
  await Promise.all(background);
  await works();
  assert.deepEqual([error.mock.callCount(), indexes()], [1, all]); // the table has the missing one's name
  error.mock.restore();
  db.exec("DROP TABLE idx_cards_answered");
  open();
  await works();
  await Promise.all(background);
  assert.deepEqual([indexes(), db.prepare("SELECT type FROM sqlite_master WHERE name = 'idx_cards_answered'").get().type], [all, "index"]);
  await call("PUT", "batches/good/cards/00000001/verdict", { verdict: "nay" });
  assert.deepEqual(await deliveries(), ["good saved 1"]);
});
