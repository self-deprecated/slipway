import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { sha256Hex, signToken } from "../src/crypto.ts";
import { transactionSync } from "./transaction.ts";

// Newer than this package's Node types.
const { registerHooks } = (process as any).getBuiltinModule("node:module");
const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");

// Run the real Worker and Durable Objects on Node: SQLite in memory, R2 as a Map.
registerHooks({
  resolve(specifier: string, context: unknown, next: any) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true };
    }
    return next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  },
});
const entry = "../src/index.ts";
const { default: worker, DirectoryDO, WorkspaceDO } = (await import(entry)) as any;

let env: any;
let lookups: string[]; // slug lookups that reached the directory
let directoryDown: boolean;

function storage() {
  const db = new DatabaseSync(":memory:");
  const exec = (sql: string, ...args: any[]) => {
    if (/^\s*CREATE/.test(sql)) return db.exec(sql);
    const rows = db.prepare(sql).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  };
  return { sql: { exec }, transactionSync: transactionSync(db), getAlarm: async () => null, setAlarm: async () => {} };
}

function namespace(DO: any, before = (_path: string) => {}) {
  const objects = new Map<string, any>();
  return {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: async (input: any, init?: any) => {
        const req = input instanceof Request ? input : new Request(input, init);
        before(new URL(req.url).pathname);
        if (!objects.has(id)) objects.set(id, new DO({ storage: storage(), waitUntil: () => {} }, env));
        return objects.get(id).fetch(req);
      },
    }),
  };
}

let nth = 0;
beforeEach(() => {
  mock.timers.reset();
  (mock.timers as any).enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) + nth++ * 86_400_000 }); // nothing remembered from the last test
  lookups = [];
  directoryDown = false;
  const blobs = new Map<string, Uint8Array>();
  env = {
    API_DOMAIN: "api.test",
    RELAY_DOMAIN: "relay.test",
    PREVIEW_DOMAIN: "slipway.link",
    TICKET_SECRET: "test-secret",
    WORKSPACE: namespace(WorkspaceDO),
    DIRECTORY: namespace(DirectoryDO, (path) => {
      if (directoryDown) throw new Error("directory unavailable");
      if (path.startsWith("/workspace/by-slug/")) lookups.push(path.slice("/workspace/by-slug/".length));
    }),
    BLOBS: {
      put: async (key: string, bytes: Uint8Array) => void blobs.set(key, bytes),
      get: async (key: string) => blobs.has(key) && { body: blobs.get(key), size: blobs.get(key)!.length },
      delete: async (keys: string | string[]) => [keys].flat().forEach((key) => blobs.delete(key)),
      list: async ({ prefix }: { prefix: string }) => ({ objects: [...blobs.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) }),
    },
  };
});

const post = (ns: any, id: string, path: string, body: unknown, method = "POST") =>
  ns.get(id).fetch(`https://do.internal${path}`, { method, body: JSON.stringify(body) }).then((res: Response) => res.json());
const get = (url: string, cookie = "", headers = {}) =>
  worker.fetch(new Request(url, { headers: { ...headers, cookie } }), env).then(async (res: Response) => ({ status: res.status, body: await res.text(), headers: res.headers }));

/** Sign a workspace in and deploy `html` as its app `demo`. */
async function signIn(workspaceId: string, html: string) {
  const { slug } = await post(env.DIRECTORY, "global", "/workspace/ensure", { workspaceId });
  const caller = JSON.stringify({ workspaceId, workspaceSlug: slug, id: "t", name: "cli", owner: true });
  const api = async (path: string, method: string, body?: string) => {
    const res = await env.WORKSPACE.get(workspaceId).fetch(`https://api.test/api/${path}`, { method, body, headers: { "x-slipway-caller": caller } });
    assert.ok(res.ok, `${path} ${res.status}`);
    return (await res.json()) as any;
  };
  const sha256 = await sha256Hex(html);
  await api(`blobs/${sha256}`, "PUT", html);
  const files = ["/index.html", "/a.js", "/b.css"].map((path) => ({ path, sha256, size: html.length }));
  await api("apps/demo/releases", "POST", JSON.stringify({ files }));
  const host = `demo--${slug}.slipway.link`;
  const cookie = `__Host-slipway=${await signToken({ host, app: "demo", userId: "u", kind: "owner", exp: 9e9 }, env.TICKET_SECRET)}`;
  return { workspaceId, slug, origin: `https://${host}`, cookie, api };
}

/** What `DELETE /api/account` does to the workspace and the directory. */
async function deleteAccount(workspaceId: string) {
  await post(env.WORKSPACE, workspaceId, "/internal/purge", { workspaceId }, "DELETE");
  await post(env.DIRECTORY, "global", "/workspace/purge", { workspaceId });
}

test("a page and its assets look the workspace up once, then again after five minutes", async () => {
  const ws = await signIn("user:page", "page");
  for (const path of ["/", "/a.js", "/b.css", "/a.js"]) assert.equal((await get(ws.origin + path, ws.cookie)).body, "page");
  const etag = (await get(ws.origin + "/a.js", ws.cookie)).headers.get("etag");
  assert.equal((await get(ws.origin + "/a.js", ws.cookie, { "if-none-match": etag })).status, 304);
  assert.deepEqual(lookups, [ws.slug]);

  directoryDown = true; // an open page survives a directory outage
  assert.equal((await get(ws.origin + "/a.js", ws.cookie)).status, 200);
  directoryDown = false;
  mock.timers.tick(5 * 60_000);
  assert.equal((await get(ws.origin + "/", ws.cookie)).status, 200);
  assert.deepEqual(lookups, [ws.slug, ws.slug]);
});

test("unknown slugs and failed lookups are not remembered", async () => {
  const slug = (await sha256Hex("user:new")).slice(0, 8);
  const url = `https://demo--${slug}.slipway.link/`;
  assert.equal((await get(url)).status, 404);
  assert.equal((await get(url)).status, 404);
  assert.equal(lookups.length, 2);
  directoryDown = true;
  assert.equal((await get(url)).status, 500);
  directoryDown = false;
  const ws = await signIn("user:new", "new"); // works at once
  assert.equal(ws.slug, slug);
  assert.equal((await get(url, ws.cookie)).body, "new");
});

test("access is checked on every request while the slug is remembered", async () => {
  const one = await signIn("user:one", "one");
  const two = await signIn("user:two", "two");
  assert.equal((await get(one.origin, one.cookie)).body, "one");
  assert.equal((await get(two.origin, two.cookie)).body, "two");
  assert.equal((await get(two.origin, one.cookie)).status, 401);
  assert.equal((await get(one.origin)).status, 401);

  const share = await one.api("apps/demo/share", "POST", "{}");
  const shared = (await get(share.url)).headers.get("set-cookie")!.split(";")[0];
  assert.equal((await get(one.origin, shared)).body, "one");
  await one.api(`apps/demo/share/${share.id}`, "DELETE");
  assert.equal((await get(one.origin, shared)).status, 401);
  await one.api("apps/demo", "DELETE");
  assert.equal((await get(one.origin, one.cookie)).status, 404);
  assert.equal(lookups.length, 2);
});

test("a deleted account stops serving at once, and works at once when it signs up again", async () => {
  const old = await signIn("user:old", "old");
  assert.equal((await get(old.origin, old.cookie)).body, "old");
  await deleteAccount(old.workspaceId);
  assert.equal((await get(old.origin, old.cookie)).status, 404);

  // The same account signs up again and gets the same slug: works at once.
  const again = await signIn("user:old", "again");
  assert.equal(again.slug, old.slug);
  assert.equal((await get(again.origin, again.cookie)).body, "again");
});

test("a slug that moves to another workspace never shows the old workspace's files", async () => {
  // These two ids really do hash to the same slug.
  const [first, second] = ["user:16025", "user:45057"];
  const old = await signIn(first, "old");
  assert.equal((await get(old.origin, old.cookie)).body, "old");
  await deleteAccount(first);
  const next = await signIn(second, "next");
  const back = await signIn(first, "back"); // same workspace object as before, new slug
  assert.equal(next.slug, old.slug);
  assert.notEqual(back.slug, old.slug);

  assert.equal((await get(next.origin, next.cookie)).status, 404); // still remembered as the old workspace: nothing is shown
  assert.equal((await get(back.origin, back.cookie)).body, "back");
  mock.timers.tick(5 * 60_000);
  assert.equal((await get(next.origin, next.cookie)).body, "next");
});

test("the oldest slugs are dropped once 10,000 are remembered", async () => {
  env.DIRECTORY = { idFromName: String, get: () => ({ fetch: async (url: string) => (lookups.push(url), Response.json({ workspaceId: "user:any" })) }) };
  const visit = (n: number) => get(`https://demo--${String(n).padStart(8, "0")}.slipway.link/`);
  for (let n = 0; n <= 10_000; n++) await visit(n);
  assert.equal(lookups.length, 10_001);
  await visit(10_000);
  assert.equal(lookups.length, 10_001);
  await visit(0);
  assert.equal(lookups.length, 10_002);
});
