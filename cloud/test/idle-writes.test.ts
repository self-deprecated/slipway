import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { HAVN } from "../src/site-assets.ts";
import { transactionSync } from "./transaction.ts";

// Newer than this package's Node types.
const { registerHooks } = (process as any).getBuiltinModule("node:module");
const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");

// Run the real workspace Durable Object on Node: SQLite in memory, R2 as a Set.
registerHooks({
  resolve(specifier: string, context: unknown, next: any) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true };
    }
    return next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  },
});
const entry = "../src/workspace-do.ts";
const { WorkspaceDO } = (await import(entry)) as any;

let db: any;
let puts: string[]; // files written to R2
let registered: any[]; // tokens sent to the directory
let ws: any;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  puts = [];
  registered = [];
  const exec = (sql: string, ...args: any[]) => {
    if (/^\s*CREATE/.test(sql)) return db.exec(sql);
    const rows = db.prepare(sql).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  };
  const env = {
    API_DOMAIN: "api.test",
    PREVIEW_DOMAIN: "slipway.link",
    BLOBS: { put: async (key: string) => void puts.push(key), delete: async () => {}, list: async () => ({ objects: [] }) },
    DIRECTORY: { idFromName: String, get: () => ({ fetch: async (_url: string, init: any) => (registered.push(JSON.parse(init.body)), Response.json({ ok: true })) }) },
  };
  ws = new WorkspaceDO({ storage: { sql: { exec }, transactionSync: transactionSync(db), setAlarm: async () => {} }, waitUntil: () => {}, getWebSockets: () => [] }, env);
});

const written = () => db.prepare("SELECT total_changes() AS c").get().c;
const meta = () => Object.fromEntries(db.prepare("SELECT k, v FROM meta").all().map((r: any) => [r.k, r.v]));
const count = (table: string) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;

async function api(path: string, workspaceSlug = "abcd1234") {
  const caller = JSON.stringify({ workspaceId: "user:1", workspaceSlug, id: "t", name: "cli", owner: true });
  const res = await ws.fetch(new Request(`https://api.test/api/${path}`, { headers: { "x-slipway-caller": caller } }));
  assert.equal(res.status, 200, path);
  return (await res.json()) as any;
}
const internal = (path: string, method: string, body: unknown) =>
  ws.fetch(new Request(`https://ws.internal/internal/${path}`, { method, body: JSON.stringify(body) })).then((res: Response) => res.json());

test("reading from a workspace writes nothing to its database", async () => {
  await api("version");
  assert.deepEqual(meta(), { workspaceId: "user:1", slug: "abcd1234", seeded: "1" });
  const before = written();
  for (const path of ["version", "apps", "inbox", "yaynay/deliveries"]) await api(path);
  assert.equal(written() - before, 0);
});

test("a changed slug is stored once", async () => {
  await api("version");
  const before = written();
  assert.equal((await api("version", "ffff0000")).workspace, "ffff0000");
  await api("version", "ffff0000");
  assert.equal(meta().slug, "ffff0000");
  assert.equal(written() - before, 1);
  assert.equal(count("apps"), 1);
});

test("two requests at once set a new workspace up once", async () => {
  await Promise.all([api("version"), api("apps")]);
  assert.deepEqual(meta(), { workspaceId: "user:1", slug: "abcd1234", seeded: "1" });
  assert.equal(puts.length, HAVN.site.length + HAVN.posters.length);
  assert.equal(count("releases"), 1);
  assert.equal(count("yaynay_cards"), 1);
});

test("a deleted account that signs up again gets a working workspace", async () => {
  await api("version");
  await internal("purge", "DELETE", { workspaceId: "user:1" });
  assert.deepEqual(meta(), {});
  await api("version", "ffff0000");
  assert.deepEqual(meta(), { workspaceId: "user:1", slug: "ffff0000", seeded: "1" });
  assert.equal(count("apps"), 1);
  const file = await ws.fetch(new Request("https://ws.internal/internal/resolve-file?app=welcome&path=/")).then((res: Response) => res.json());
  assert.ok(puts.includes(file.key));
});

test("minting a CLI token sets up a new workspace, then writes only the token", async () => {
  const mint = () => internal("mint-cli-token", "POST", { workspaceId: "user:1", workspaceSlug: "abcd1234", name: "cli" });
  assert.match((await mint()).token, /^slw_/);
  assert.deepEqual(meta(), { workspaceId: "user:1", slug: "abcd1234", seeded: "1" });
  assert.equal(count("apps"), 1);
  const before = written();
  await mint();
  assert.equal(written() - before, 1);
  assert.equal(count("tokens"), 2);
  assert.deepEqual(registered.map((t) => t.workspaceId), ["user:1", "user:1"]);
});
