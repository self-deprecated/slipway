import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { after, before, beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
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
const { WorkspaceDO } = (await import(source)) as any;
const selfHostedSource = "../../src/yaynay.ts";
const selfHosted = (await import(selfHostedSource)) as any;

const PAUSE = 20_000;
const realTimeout = setTimeout; // the tests move the server's clock themselves
const until = async (check: () => boolean) => {
  for (const end = performance.now() + 60_000; !check(); await new Promise((r) => realTimeout(r, 20))) assert.ok(performance.now() < end, "timed out");
};

let workspace: any;
let ids: string[];
let waits: number; // long polls that reached the server

async function fetchAs(person: string | undefined, method: string, path: string, body?: string) {
  const caller = JSON.stringify({ workspaceId: "user:p1", workspaceSlug: "abcd1234", id: "x", name: "cli", owner: true, person });
  return (await workspace.fetch(new Request(`https://api.test${path}`, { method, body, headers: { "x-slipway-caller": caller } }))) as Response;
}
async function call(person: string | undefined, method: string, path: string, body?: unknown) {
  const res = await fetchAs(person, method, `/api/yaynay/${path}`, body === undefined ? undefined : JSON.stringify(body));
  assert.ok(res.ok, `${method} ${path} ${res.status}`);
  return (await res.json()) as any;
}
const agent = (method: string, path: string, body?: unknown) => call(undefined, method, path, body);
const owner = (method: string, path: string, body?: unknown) => call("p1", method, path, body);
const answer = (i: number, verdict = "yay") => owner("PUT", `batches/b/cards/${ids[i]}/verdict`, { verdict });
const state = async () => (await owner("GET", "deliveries")).deliveries.map((d: any) => `${d.state} ${d.pending}`).join();

// The CLI as agents have it, talking to the workspace over HTTP.
const server = http.createServer(async (req, res) => {
  const reply = fetchAs(undefined, req.method!, req.url!);
  if (/wait=[1-9]/.test(req.url!)) waits++; // the first read, wait=0, returns at once
  const { status } = await reply;
  res.writeHead(status).end(await (await reply).text());
});
before(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)));
after(() => server.close());

function startWait() {
  const run = { done: false, out: undefined as any };
  const env = { PATH: process.env.PATH, HOME: "/nonexistent", SLIPWAY_URL: `http://127.0.0.1:${(server.address() as any).port}`, SLIPWAY_TOKEN: "t" };
  const cli = fileURLToPath(new URL("../../bin/slipway", import.meta.url));
  const child = execFile(cli, ["yaynay", "wait", "b", "--json"], { env }, (err, stdout) => {
    run.done = true;
    run.out = err ? err : JSON.parse(stdout);
  });
  after(() => child.kill());
  return run;
}
const verdicts = (run: { out: any }) => [run.out.ready, run.out.finished, run.out.verdicts.map((v: any) => v.verdict)];

beforeEach(async () => {
  mock.timers.reset();
  (mock.timers as any).enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
  const db = new DatabaseSync(":memory:");
  const exec = (sql: string, ...args: any[]) => {
    if (/^\s*CREATE/.test(sql)) return db.exec(sql);
    const rows = db.prepare(sql).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  };
  const ctx = { storage: { sql: { exec }, transactionSync: transactionSync(db), setAlarm: async () => {} }, waitUntil: () => {}, getWebSockets: () => [] };
  workspace = new WorkspaceDO(ctx, { API_DOMAIN: "api.test", PREVIEW_DOMAIN: "slipway.link", BLOBS: { put: async () => {} } });
  waits = 0;
  ids = (await agent("POST", "cards", { cards: [1, 2, 3].map((n) => ({ batch: "b", question: `${n}?` })) })).cards.map((c: any) => c.id);
});

test("the CLI's wait returns a partly answered batch once per pause, then waits for the next answer", async () => {
  const first = startWait();
  await until(() => waits === 1);
  await answer(0);
  assert.equal(await state(), "sending 1");
  mock.timers.tick(PAUSE - 1);
  await new Promise((r) => realTimeout(r, 200));
  assert.equal(first.done, false);
  mock.timers.tick(100);
  await until(() => first.done);
  assert.deepEqual(verdicts(first), [true, false, ["yay", null, null]]);
  assert.equal(await state(), "delivered 0");

  const second = startWait();
  await until(() => waits === 2);
  mock.timers.tick(PAUSE * 2); // nothing new
  await new Promise((r) => realTimeout(r, 200));
  assert.equal(second.done, false);
  await answer(1, "nay");
  mock.timers.tick(PAUSE + 100);
  await until(() => second.done);
  assert.deepEqual(verdicts(second), [true, false, ["yay", "nay", null]]);
});

test("the CLI's wait returns at once after Send now, and a finished batch returns every time", async () => {
  const first = startWait();
  await until(() => waits === 1);
  await answer(0);
  await owner("POST", "batches/b/send");
  await until(() => first.done);
  assert.deepEqual(verdicts(first), [true, false, ["yay", null, null]]);

  const second = startWait();
  await until(() => waits === 2);
  await new Promise((r) => realTimeout(r, 200));
  assert.equal(second.done, false);
  await answer(1);
  await answer(2);
  await until(() => second.done);
  const again = startWait();
  await until(() => again.done);
  assert.deepEqual(verdicts(again), [true, true, ["yay", "yay", "yay"]]);
});

test("the reply is the one self-hosted Slipway gives: the batch as it was before it counted as read", async () => {
  await answer(0);
  await owner("POST", "batches/b/send");
  const { list, summary, ...overview } = await owner("GET", "batches/b");
  const batch = { batch: "b", created: overview.created, updated: overview.updated, sent: overview.sent, cards: list };
  const got = await agent("GET", "batches/b?wait=5");
  assert.deepEqual(got, JSON.parse(JSON.stringify({ ...selfHosted.overview(batch), list, summary: selfHosted.summary(batch, list) })));
  assert.deepEqual([got.ready, got.list[0].verdict.flushed], [true, undefined]);

  const next = await agent("GET", "batches/b?wait=0");
  assert.deepEqual([next.ready, next.list[0].verdict.flushed], [false, new Date().toISOString()]);
});

test("only an agent's wait for a ready batch marks its answers as delivered", async () => {
  await answer(0);
  assert.equal((await agent("GET", "batches/b?wait=0")).ready, false); // the owner is still answering
  assert.equal(await state(), "saved 1");
  mock.timers.tick(PAUSE);
  for (const path of ["batches/b", "batches/b?wait=5"]) assert.equal((await owner("GET", path)).ready, true);
  assert.equal(await state(), "saved 1");
  assert.equal((await agent("GET", "batches/b")).ready, true); // only a look
  assert.equal(await state(), "saved 1");
  assert.equal((await agent("GET", "batches/b?wait=0")).ready, true); // `slipway yaynay wait` starts with this read
  assert.equal(await state(), "delivered 0");
});
