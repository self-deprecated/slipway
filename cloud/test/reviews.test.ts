import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const testDir = fileURLToPath(new URL(".", import.meta.url));
// Exercise the production Durable Object, SQLite and R2. Only the identity provider is a fixture.
const bundle = buildSync({
  stdin: { resolveDir: testDir, contents: `
    export { WorkspaceDO } from "../src/workspace-do.ts";
    export default { fetch(req, env) {
      const auth = req.headers.get("authorization")?.slice(7);
      const caller = { workspaceId: "test", workspaceSlug: "abcd", id: auth, name: auth,
        owner: true, person: auth === "owner" ? "person" : undefined, apps: auth === "limited" ? "demo" : undefined };
      const headers = new Headers(req.headers);
      headers.set("x-slipway-caller", JSON.stringify(caller));
      return env.WORKSPACE.getByName("test").fetch(new Request(req, {headers}));
    }};
  ` },
  bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
});
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-01-01",
  durableObjects: { WORKSPACE: { className: "WorkspaceDO", useSQLite: true } },
  r2Buckets: ["BLOBS"], bindings: { API_DOMAIN: "example.com", PREVIEW_DOMAIN: "example.test" },
}));
after(() => mf.dispose());

async function api(path: string, method = "GET", data?: object, token = "agent", status = 200) {
  const res = await mf.dispatchFetch("http://localhost/api/" + path, {
    method, headers: { authorization: "Bearer " + token }, body: data instanceof Uint8Array ? new Uint8Array(data) : JSON.stringify(data),
  });
  const result = await res.text();
  assert.equal(res.status, status, result);
  return JSON.parse(result);
}

test("Copy rounds, owner permissions, media, acknowledgements and withdrawal", async () => {
  const root = "copy/items", item = root + "/post";
  const { file } = await api(item + "/media", "POST", Buffer.from("GIF89a............"), "agent", 201);
  const post = { id: "post", text: "First", thread: "local", media: [file] };
  await api(root, "POST", post, "owner", 403);
  const created = await api(root, "POST", post, "agent", 201);
  await api(root, "GET", undefined, "limited", 403);
  await api(root, "POST", post, "agent", 409);
  await api(item + "/approve", "POST", {}, "agent", 403);
  const draft = { text: "First", base: 1, notes: [{ id: "a", text: "Shorten!" }] };
  const saved = await api(item + "/draft", "PUT", draft, "owner");
  assert.ok(saved.status.draft.due);
  await api(item + "/send", "POST", {}, "owner");
  const [delivery] = await api("reviews");
  assert.equal(delivery.route, created.route);
  assert.match(delivery.message, /Shorten!/);
  assert.deepEqual(await api("reviews", "GET", undefined, "another"), []);
  await api("reviews", "POST", delivery, "another", 404);
  await api(item + "/round", "DELETE", {}, "owner");
  await api(item + "/send", "POST", {}, "owner");
  await api("reviews", "POST", delivery);
  const [next] = await api("reviews");
  assert.notEqual(next.key, delivery.key);
  await api("reviews", "POST", next);
  assert.equal((await api(item)).status.agent.state, "delivered");
  await api(item + "/revisions", "POST", { text: "New" });
  await api(item + "/approve", "POST", {}, "owner");
  const [approval] = await api("reviews");
  assert.match(approval.message, /approved/);
  await api(item + "/approve", "DELETE", {}, "owner");
  assert.deepEqual(await api("reviews"), []);
  await api("reviews", "POST", approval);
  assert.match((await api("reviews"))[0].message, /reopened/);
  await api(item, "DELETE");
  assert.deepEqual(await api("reviews"), []);
  await api(item + "/media/" + file, "GET", undefined, "owner", 404);
});

test("Copy wait consumes unthreaded messages once", async () => {
  await api("copy/items", "POST", { id: "plain", text: "First" }, "agent", 201);
  const item = "copy/items/plain";
  await api(item + "/approve", "POST", {}, "owner");
  assert.equal((await api(item)).outbox.length, 1);
  assert.equal((await api(item + "?wait=0")).read, true);
  assert.equal((await api(item + "?wait=0")).outbox.length, 0);
});

test("mixed batches isolate routes, freeze retries, and never flush edited answers on a stale receipt", async () => {
  const batch = "mixed";
  const { cards } = await api("yaynay/cards", "POST", { cards: ["One","Two","Three"].map((question,i) => ({
    batch, question, thread: i === 2 ? "other" : "same",
  })) }, "agent", 201);
  const route = "yaynay/batches/" + batch;
  const answer = (i: number, note: string) => api(route + "/cards/" + cards[i].id + "/verdict", "PUT", { verdict: "reply", note }, "owner");
  await answer(0, "ok");
  await api(route + "/send", "POST", {}, "owner");
  const [first] = await api("reviews");
  await answer(1, "later");
  await answer(2, "private");
  assert.equal((await api(route)).list[0].verdict.flushed, undefined);
  const all = await api("reviews");
  assert.equal(all.length, 2);
  assert.deepEqual(all.find((r: any) => r.route === first.route), first);
  assert.doesNotMatch(first.message, /later|private/);
  await answer(0, "changed");
  await api("reviews", "POST", first);
  const fresh = await api("reviews");
  assert.match(fresh.find((r: any) => r.route === first.route).message, /changed/);
  for (const r of fresh) await api("reviews", "POST", r);
  assert.deepEqual(await api("reviews"), []);
});

test("CLI reconnects to its own routes only, and retries a refused send with the same Switchyard key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slipway-connect-"));
  try {
    const policy = join(dir, "agents.json"), binary = join(dir, "switchyard");
    writeFileSync(policy, "{}");
    writeFileSync(binary, `#!${process.execPath}
      const fs = require("node:fs");
      const req = JSON.parse(fs.readFileSync(0, "utf8"));
      const file = ${JSON.stringify(join(dir,"log"))};
      const ok = fs.existsSync(file);
      fs.appendFileSync(file, JSON.stringify(req)+"\\n");
      console.log(JSON.stringify({ok}));
    `, { mode: 0o755 });
    const env = { PATH: process.env.PATH, SLIPWAY_CLOUD_URL: (await mf.ready).origin, SLIPWAY_HOME: dir,
      XDG_CONFIG_HOME: dir, SLIPWAY_AGENT_POLICY: policy, SLIPWAY_AGENT_BIN: binary, SLIPWAY_TOKEN: "agent" };
    const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(testDir, "../../src/cli.ts"), ...args], { env });
    writeFileSync(join(dir, "token"), "old-local-token");
    await assert.rejects(promisify(execFile)(process.execPath, [join(testDir, "../../src/cli.ts"), "list"], {
      env: { ...env, SLIPWAY_TOKEN: "" },
    }), /no token/);
    const card = JSON.parse((await cli("yaynay", "push", "--question", "Go?", "--batch", "check", "--thread", "vscode:abc", "--json")).stdout).cards[0];
    assert.doesNotMatch(JSON.stringify(await api("yaynay/batches/check")), /vscode:abc/);
    await api("yaynay/batches/check/cards/" + card.id + "/verdict", "PUT", { verdict: "yay" }, "owner");
    await api("copy/items", "POST", { id: "elsewhere", text: "Other", thread: card.route }, "agent", 201);
    await api("copy/items/elsewhere/approve", "POST", {}, "owner");
    await assert.rejects(cli("connect", "--once"), /Delivery pending/);
    await cli("connect", "--once");
    await cli("connect", "--once");
    const calls = readFileSync(join(dir,"log"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(calls[0].id, "vscode:abc");
    assert.equal((await api("reviews")).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("partial unthreaded waits report ready exactly once", async () => {
  const batch = "partial";
  const { cards } = await api("yaynay/cards", "POST", { cards: ["First", "Second"].map(question => ({ batch, question })) }, "agent", 201);
  const route = "yaynay/batches/" + batch;
  await api(route + "/cards/" + cards[0].id + "/verdict", "PUT", { verdict: "yay" }, "owner");
  await api(route + "/send", "POST", {}, "owner");
  assert.equal((await api(route)).ready, true);
  assert.equal((await api(route + "?wait=0")).ready, true);
  assert.equal((await api(route + "?wait=0")).ready, false);
});

test("idle drafts are sent by the Durable Object alarm without a phone connected", async () => {
  const id = "alarm";
  await api("copy/items", "POST", { id, text: "First" }, "agent", 201);
  const item = "copy/items/" + id;
  await api(item + "/draft", "PUT", { base: 1, text: "First", notes: [{ id: "n", text: "Go" }] }, "owner");
  const received = await api(item + "?wait=28");
  assert.equal(received.read, true);
  assert.match(received.message, /Go/);
});
