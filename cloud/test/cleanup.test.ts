import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { sha256Hex } from "../src/crypto.ts";
import { HAVN } from "../src/site-assets.ts";
import { transactionSync } from "./transaction.ts";

// Newer than this package's Node types.
const { registerHooks } = (process as any).getBuiltinModule("node:module");
const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");

// Run the real workspace Durable Object on Node: SQLite in memory, R2 as a Set that enforces R2's limit.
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

const DAY = 86_400_000;
const WELCOME = HAVN.site.length; // the welcome app's files
const pause = async (turns: number) => {
  while (turns--) await new Promise((resolve) => setImmediate(resolve));
};
const WS = "user:1";
const caller = { workspaceId: WS, workspaceSlug: "abcd1234", id: "t", name: "cli", owner: true };

let db: any;
let stored: Set<string>; // R2
let onDelete: (keys: string[], call: number) => unknown; // runs before R2 removes the keys; may throw
let deleteCalls: number;
let scans: number; // searches for unused files
let background: Promise<unknown>[];
let ws: any;

/** A fresh object on the same storage, as after a restart. */
function open() {
  const exec = (sql: string, ...args: any[]) => {
    if (/^\s*CREATE/.test(sql)) return db.exec(sql);
    if (/FROM blobs b LEFT JOIN/.test(sql)) scans++;
    const rows = db.prepare(sql).all(...args);
    return { toArray: () => rows, one: () => rows[0] };
  };
  const BLOBS = {
    put: async (key: string) => {
      await pause(2);
      stored.add(key);
    },
    delete: async (given: string | string[]) => {
      const keys = [given].flat();
      if (keys.length > 1000) throw new Error("delete: too many keys");
      await onDelete(keys, ++deleteCalls);
      for (const key of keys) stored.delete(key);
    },
  };
  const ctx = { storage: { sql: { exec }, transactionSync: transactionSync(db), setAlarm: async () => {} }, waitUntil: (p: Promise<unknown>) => background.push(p), getWebSockets: () => [] };
  ws = new WorkspaceDO(ctx, { API_DOMAIN: "api.test", PREVIEW_DOMAIN: "slipway.link", BLOBS });
}

beforeEach(async () => {
  mock.timers.reset();
  (mock.timers as any).enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
  db = new DatabaseSync(":memory:");
  stored = new Set();
  onDelete = () => {};
  deleteCalls = scans = 0;
  background = [];
  open();
  await api("version", "GET"); // seeds the pinned welcome app
});

async function api(path: string, method: string, body?: any, person?: string) {
  const headers = { "x-slipway-caller": JSON.stringify({ ...caller, person }) };
  const res = await ws.fetch(new Request(`https://api.test/api/${path}`, { method, headers, body: body && typeof body === "object" ? JSON.stringify(body) : body }));
  assert.ok(res.ok, `${method} ${path}: ${res.status} ${res.ok ? "" : await res.text()}`);
  return (await res.json()) as any;
}

/** Deploy the way the CLI does: ask what is missing, upload that (a lot goes straight into storage, to be quick), commit. */
async function deploy(app: string, contents: string[], ttl?: number, step = async () => {}) {
  const files = await Promise.all(contents.map(async (text, i) => ({ path: `/${i}.txt`, sha256: await sha256Hex(text), size: text.length })));
  const { missing } = await api(`apps/${app}/manifest`, "POST", { files });
  await step();
  const add = db.prepare("INSERT INTO blobs (sha256, size, created_at) VALUES (?, 1, ?)");
  for (const sha of missing) {
    if (missing.length <= 100) {
      await api(`blobs/${sha}`, "PUT", contents[files.findIndex((f) => f.sha256 === sha)]);
      continue;
    }
    add.run(sha, Date.now());
    stored.add(`ws/${WS}/blobs/${sha}`);
  }
  await step();
  await api(`apps/${app}/releases`, "POST", { files, ttl });
}

const settled = () => Promise.all(background.splice(0));

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
const has = async (text: string) => stored.has(`ws/${WS}/blobs/${await sha256Hex(text)}`);
const count = (table: string) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;

/** Every stored file has its row and the other way round, no release lacks a file, and no delete is left unfinished. */
function assertConsistent() {
  const rows = db.prepare("SELECT sha256 FROM blobs").all().map((r: any) => `ws/${WS}/blobs/${r.sha256}`);
  assert.deepEqual([...stored].filter((key) => key.includes("/blobs/")).sort(), rows.sort());
  assertReleasesWork();
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM meta WHERE k = 'deleting'").get().c, 0);
}

/** R2 has every file of every release. */
function assertReleasesWork() {
  const lost = db.prepare("SELECT app, path, sha256 FROM release_files").all().filter((f: any) => !stored.has(`ws/${WS}/blobs/${f.sha256}`));
  assert.deepEqual(lost, []);
}

test("a sweep frees more files than one R2 call may delete, and keeps shared and fresh ones", async () => {
  await deploy("old", [...names("old", 1500), "shared"], 60);
  await deploy("live", ["live", "shared"]);
  mock.timers.tick(DAY);
  await api(`blobs/${await sha256Hex("fresh")}`, "PUT", "fresh");
  await ws.alarm();
  assert.equal(count("blobs"), WELCOME + 3); // and live, shared, fresh
  for (const text of ["live", "shared", "fresh"]) assert.ok(await has(text), text);
  assertConsistent();
  mock.timers.tick(11 * 60_000); // never deployed: goes once it is over 10 minutes old
  await ws.alarm();
  assert.equal(await has("fresh"), false);
  assert.equal(count("blobs"), WELCOME + 2);
});

test("ten expired apps are swept with one search for unused files", async () => {
  for (let i = 0; i < 10; i++) await deploy(`app-${i}`, [`file${i}`, "shared"], 60);
  mock.timers.tick(DAY);
  scans = 0;
  await ws.alarm();
  assert.equal(scans, 1);
  assert.equal(count("apps"), 1);
  assert.equal(count("blobs"), WELCOME);
  assertConsistent();
});

test("removing an app through the API frees its files, but not those another app uses", async () => {
  await deploy("one", [...names("one", 1100), "shared"]);
  await deploy("two", ["two", "shared"]);
  mock.timers.tick(DAY);
  await api("apps/one", "DELETE");
  assert.equal(await has("one0"), false);
  assert.ok((await has("two")) && (await has("shared")));
  assert.equal(count("blobs"), WELCOME + 2);
  assertConsistent();
});

test("note images and Yay/Nay media are deleted in groups too", async () => {
  await deploy("noted", ["page"], 60);
  const note = db.prepare("INSERT INTO feedback_notes (id, app, path, text, has_image, author, created_at, sent_at, done_at) VALUES (?, 'noted', '/', 't', 1, 'p', 't', 't', ?)");
  const addNotes = (prefix: string, n: number, done: string | null) => {
    for (const id of names(prefix, n)) {
      note.run(id, done);
      stored.add(`ws/${WS}/feedback/noted/${id}.jpg`);
    }
  };
  const images = () => [...stored].filter((key) => key.includes("/feedback/")).length;
  addNotes("done", 1201, "2026-01-01"); // left over from trims that failed
  addNotes("open", 1000, null);
  await api("apps/noted/feedback/done", "POST", { ids: ["open0"] });
  assert.equal(images(), 1199); // 200 done and 999 open
  assert.equal(count("feedback_notes"), 1199);

  const media = db.prepare("INSERT INTO yaynay_media (batch, file, content_type, size) VALUES (?, ?, 'image/jpeg', 1)");
  for (const batch of ["week", "quarter", "removed"]) {
    const finished = Date.now() - (batch === "week" ? 8 : 91) * DAY;
    db.prepare("INSERT INTO yaynay_batches (batch, created_at, updated_at, finished_at) VALUES (?, 't', 't', ?)").run(batch, finished);
    for (const file of names("m", 1100)) {
      media.run(batch, file);
      stored.add(`ws/${WS}/yaynay/${batch}/${file}`);
    }
  }
  await api("yaynay/batches/removed", "DELETE");
  mock.timers.tick(DAY);
  await ws.alarm();
  assert.equal(images(), 0);
  assert.equal(count("yaynay_media"), HAVN.posters.length); // the welcome batch's, not answered yet
  assert.deepEqual([...stored].filter((key) => !key.includes("/blobs/") && !key.includes("/yaynay/welcome-compare/")), []);
  assertConsistent();
});

test("a deploy or upload during a sweep keeps its files", async () => {
  const old = names("old", 2500);
  await deploy("old", old.slice(0, 1250), 60);
  await deploy("older", old.slice(1250), 60);
  mock.timers.tick(DAY);
  const reused: string[] = [];
  onDelete = async (keys, call) => {
    if (call !== 1) return;
    onDelete = () => {};
    // While the first group is being deleted, a new app starts using files of the later groups.
    for (const text of old) if (!keys.includes(`ws/${WS}/blobs/${await sha256Hex(text)}`) && reused.length < 50) reused.push(text);
    await deploy("new", [...reused, "brand new"]);
    await api(`blobs/${await sha256Hex("uploading")}`, "PUT", "uploading");
  };
  await ws.alarm();
  assert.equal(reused.length, 50);
  for (const text of [...reused, "brand new", "uploading"]) assert.ok(await has(text), text);
  assert.equal(count("blobs"), WELCOME + 52);
  assertConsistent();
});

test("a sweep that fails or is cut off at any R2 call is finished by the retry", async () => {
  for (let failAt = 1; failAt <= 3; failAt++) {
    await deploy("one", names(`one${failAt}-`, 1200), 60);
    await deploy("two", [...names(`two${failAt}-`, 1200), "shared"], 60);
    await deploy("live", ["shared"]);
    mock.timers.tick(DAY);
    deleteCalls = 0;
    onDelete = (_keys, call) => {
      if (call === failAt) throw new Error("R2 is down");
    };
    await assert.rejects(ws.alarm(), /R2 is down/);
    assert.equal(count("apps"), 2); // the expired apps are already gone, their files are not
    assert.ok(stored.size > 2);
    assertReleasesWork();
    onDelete = () => {};
    open();
    await ws.alarm();
    assert.equal(count("blobs"), WELCOME + 1); // and shared
    assertConsistent();
  }
});

test("a deploy that reuses files while they are being deleted never loses one", async () => {
  const old = names("old", 12);
  let duringDelete = 0;
  for (let moment = 0; moment < 40; moment++) {
    await deploy("old", old, 60);
    await deploy("older", old.slice(0, 8), 60);
    mock.timers.tick(DAY);
    let deleting = false;
    onDelete = async () => {
      deleting = true;
      await pause(12); // the files go at the end of the call
      deleting = false;
    };
    const sweep = ws.alarm();
    await pause(moment % 20);
    if (deleting) duringDelete++;
    // Slow and quick deploys, so that the sweep also starts between the manifest check, the uploads and the commit.
    await deploy("new", [...old, `new${moment}`], undefined, () => pause(moment < 20 ? 0 : 5));
    assertReleasesWork();
    await sweep;
    await settled();
    assertConsistent();
    onDelete = () => {};
    await api("apps/new", "DELETE");
    mock.timers.tick(DAY);
    await ws.alarm();
    assert.equal(count("blobs"), WELCOME);
    assertConsistent();
  }
  assert.ok(duringDelete > 0);
});

test("files a deploy was told are stored stay until it commits", async () => {
  await deploy("old", ["a", "b"], 60);
  mock.timers.tick(DAY);
  await deploy("new", ["a", "b"], undefined, () => ws.alarm());
  assert.equal(count("apps"), 2); // welcome and new
  assertConsistent();
});

for (const landed of [true, false]) {
  test(`a crash ${landed ? "after" : "before"} R2 deletes the files loses and leaves nothing`, async () => {
    await deploy("old", ["a", "b"], 60);
    mock.timers.tick(DAY);
    const crash = async () => {
      onDelete = (keys) => {
        if (landed) for (const key of keys) stored.delete(key);
        return new Promise(() => {});
      };
      ws.alarm().catch(() => {}); // never heard of again
      await pause(2);
      onDelete = () => {};
      open();
    };
    await crash();
    mock.timers.tick(60_000); // by now the lost call cannot remove a new upload any more
    await deploy("new", ["a"]);
    assertReleasesWork();
    await settled(); // every deploy starts a cleanup, which finishes the lost one
    assert.ok((await has("a")) && !(await has("b")));
    assertConsistent();
  });
}

test("a stuck R2 delete holds up only uploads of its files, for a minute", async () => {
  await deploy("old", ["a", "b"], 60);
  mock.timers.tick(DAY);
  onDelete = () => new Promise(() => {});
  const sweep = assert.rejects(ws.alarm(), /too long/);
  await pause(2);
  await deploy("other", ["unrelated"]);

  let deployed = false;
  const reuse = deploy("new", ["a"]).then(() => (deployed = true));
  await pause(20);
  mock.timers.tick(59_000);
  await pause(20);
  assert.equal(deployed, false);
  onDelete = () => {};
  mock.timers.tick(1_000);
  await sweep;
  await ws.alarm(); // the retry must leave the file being uploaded alone
  await reuse;
  assertReleasesWork();
  assert.ok((await has("a")) && !(await has("b")));
  await ws.alarm();
  assertConsistent();
});
