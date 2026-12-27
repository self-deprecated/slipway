import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, afterEach, before, test } from "node:test";
import { badProxy } from "./bad-proxy.ts";
import { cli, useServer } from "./helpers.ts";

const s = useServer({ SLIPWAY_TOKEN: "tok", SLIPWAY_T3_BIN: "/bin/false", SLIPWAY_YAYNAY_IDLE_S: "0.5" });
let proxy: Awaited<ReturnType<typeof badProxy>>;
before(async () => void (proxy = await badProxy(() => `http://127.0.0.1:${s.port}`)));
after(() => proxy.close());
afterEach(() => ((proxy.fate = () => undefined), (proxy.seen = [])));

function start(...args: string[]) {
  const run = { code: undefined as number | undefined, out: "", err: "", done: Promise.resolve() };
  run.done = new Promise((resolve) => {
    execFile(cli, args, { env: { ...s.env, SLIPWAY_URL: proxy.url } }, (err, out, stderr) => {
      Object.assign(run, { code: err ? (err.code as unknown as number) : 0, out, err: stderr });
      resolve();
    });
  });
  return run;
}
const api = async (method: string, route: string, body?: unknown, agent = false) => {
  const r = await s.request("localhost", route, { method, headers: { "content-type": "application/json", connection: "close", ...(agent && { authorization: "Bearer tok" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.ok(r.status < 300, `${method} ${route}: ${r.status} ${r.body}`);
  return JSON.parse(r.body);
};
const until = async (check: () => unknown, what: string) => {
  for (const end = Date.now() + 8000; !check(); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, what);
};
const polls = () => proxy.seen.filter((r) => /wait=[1-9]/.test(r)).length;

async function push(batch: string) {
  const { cards } = await api("POST", "/api/yaynay/cards", { cards: ["One?", "Two?", "Three?"].map((question) => ({ batch, channel: "c", stage: "decision", question })) }, true);
  return (i: number) => api("PUT", `/yaynay/api/batches/${batch}/cards/${cards[i].id}/verdict`, { verdict: "yay" });
}

test("a wait outlives a dropped connection and a server restart", async () => {
  const answer = await push("drop");
  const wait = start("yaynay", "wait", "drop", "--json");
  await until(() => polls() === 1, "waiting");
  proxy.cut();
  await until(() => polls() === 3, "waiting again");
  await s.stop();
  await until(() => polls() > 4, "trying while the server is down");
  await s.start();
  await answer(0);
  await wait.done;
  assert.equal(wait.code, 0, wait.err);
  assert.deepEqual(JSON.parse(wait.out).verdicts.map((v: any) => v.verdict), ["yay", null, null]);
  assert.equal(wait.err.match(/Still waiting/g)?.length, 2, "said once per outage");
  assert.match(wait.err, /connected again/);
});

test("answers read by a request whose reply was lost still reach the agent, though the batch isn't finished", async () => {
  const answer = await push("lost");
  await answer(0);
  await start("yaynay", "wait", "lost").done; // the first answer is read
  proxy.seen = [];
  let lost = 0;
  proxy.fate = (r) => (/wait=[1-9]/.test(r) && !lost++ ? "lost" : undefined);
  const wait = start("yaynay", "wait", "lost", "--json");
  await until(() => polls() === 1, "waiting");
  await answer(1);
  await wait.done;
  assert.equal(wait.code, 0, wait.err);
  const { ready, finished, verdicts } = JSON.parse(wait.out);
  assert.deepEqual([ready, finished, verdicts.map((v: any) => v.verdict)], [true, false, ["yay", "yay", null]]);
});

test("a drop alone doesn't hand over answers the agent has had, and Cloud's abandoned request may read new ones later", async () => {
  const answer = await push("later");
  await answer(0);
  await start("yaynay", "wait", "later").done;
  proxy.seen = [];
  const wait = start("yaynay", "wait", "later", "--json");
  await until(() => polls() === 1, "waiting");
  proxy.cut();
  await until(() => polls() >= 3, "asked again, twice");
  assert.equal(wait.code, undefined, "still waiting");
  await answer(1);
  // Another request of this agent's gets there first.
  await api("GET", "/api/yaynay/batches/later?wait=5", undefined, true);
  await wait.done;
  assert.equal(wait.code, 0, wait.err);
  assert.deepEqual(JSON.parse(wait.out).verdicts.map((v: any) => v.verdict), ["yay", "yay", null]);
});

test("copy: markup and an approval whose reply was lost still reach the agent", async () => {
  const id = "post", url = `/copy/api/items/${id}`;
  await api("POST", "/api/copy/items", { id, text: "Hello there." }, true);
  const lose = async (act: () => Promise<unknown>) => {
    proxy.seen = [];
    let lost = 0;
    proxy.fate = (r) => (/wait=[1-9]/.test(r) && !lost++ ? "lost" : undefined);
    const wait = start("copy", "wait", id, "--json", "--timeout", "20s");
    await until(() => polls() === 1, "waiting");
    await act();
    await wait.done;
    assert.equal(wait.code, 0, wait.err);
    return JSON.parse(wait.out);
  };
  const round = await lose(async () => {
    await api("PUT", `${url}/draft`, { base: 1, text: "Hello there.", chips: [], comments: [], notes: [{ id: "n1", text: "Warmer" }] });
    await api("POST", `${url}/send`);
  });
  assert.match(round.message, /Warmer/);
  await api("POST", `/api/copy/items/${id}/revisions`, { text: "Hello, friend." }, true);
  const approved = await lose(() => api("POST", `${url}/approve`));
  assert.match(approved.message, /approved revision 2; it is final\.\n\nHello, friend\./);
  const reopened = await lose(() => api("DELETE", `${url}/approve`));
  assert.match(reopened.message, /reopened this copy/);
});

test("feedback --wait outlives a dropped connection", async () => {
  await s.slipway("deploy", await s.fixture("site", { "index.html": "<h1>hi</h1>" }), "--name", "site");
  const wait = start("feedback", "site", "--wait", "--timeout", "3s");
  await until(() => polls() === 1, "waiting");
  proxy.cut();
  await wait.done;
  assert.ok(polls() > 1, "asked again");
  assert.match(wait.err, /no notes on site after 3s/);
});

test("a wait ends at its timeout while the server is away, and at once for what trying again won't change", async () => {
  await push("away");
  const started = Date.now();
  const wait = start("yaynay", "wait", "away", "--timeout", "3s");
  await until(() => polls() === 1, "waiting");
  proxy.fate = () => "dropped";
  proxy.cut();
  await wait.done;
  assert.equal(wait.code, 1);
  assert.match(wait.err, /cannot reach/);
  assert.ok(Date.now() - started < 10_000);

  const first = start("yaynay", "wait", "away"); // not reachable to begin with: likely the wrong address
  await first.done;
  assert.deepEqual([first.code, proxy.seen.filter((r) => r.includes("wait=0")).length], [1, 2]);
  proxy.fate = () => undefined;
  const none = start("yaynay", "wait", "no-such-batch");
  await none.done;
  assert.match(none.err, /404: no batch/);
});
