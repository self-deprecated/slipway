import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, statfs, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { useServer } from "./helpers.ts";

// Snapshots hard-link large files that have not changed since the last one (on ext4).
const SETTLE_S = 2;
const s = useServer({ SLIPWAY_SNAPSHOT_SETTLE_S: String(SETTLE_S) });
const cautious = useServer(); // the default: a file must have been left alone for 10 minutes
const eager = useServer({ SLIPWAY_SNAPSHOT_SETTLE_S: "0" });
const off = useServer({ SLIPWAY_SNAPSHOT_SETTLE_S: "0", SLIPWAY_SNAPSHOT_LINKS: "off" });
const settle = () => sleep(SETTLE_S * 1000 + 200);
const SIZE = 256 * 1024;

type Server = typeof s;
const appDir = (name: string, server: Server = s) => path.join(server.env.SLIPWAY_HOME!, "apps", name);
const inode = async (file: string) => (await lstat(file)).ino;
const links = async () => (await statfs(s.tmp)).type === 0xef53;

// Straight to the API, as these tests deploy a lot.
async function api(server: Server, method: string, urlPath: string, body?: Buffer) {
  const token = (await readFile(path.join(server.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
  const res = await server.request("localhost", `/api/apps/${urlPath}`, { method, body, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, res.body);
  return JSON.parse(res.body);
}

// Deploy a static release and return its id; the release it replaces is the one snapshotted.
async function deploy(name: string, server: Server = s): Promise<string> {
  const dir = await server.fixture("release", { "index.html": "x" });
  const { stdout } = await promisify(execFile)("tar", ["-czf", "-", "-C", dir, "."], { encoding: "buffer" });
  return (await api(server, "PUT", name, stdout)).release;
}
const restore = (name: string, id: string) => api(s, "POST", `${name}/rollback?release=${id}&data=1`);

// Every path under a directory with its type and content (as a hash), and its mode.
async function contents(dir: string, modes = true) {
  const all: Record<string, string> = {};
  for (const file of (await readdir(dir, { recursive: true })).sort()) {
    const full = path.join(dir, file);
    const st = await lstat(full);
    const what = st.isFile() ? createHash("sha256").update(await readFile(full)).digest("hex") : st.isSymbolicLink() ? await readlink(full) : "dir";
    all[file] = modes && !st.isSymbolicLink() ? `${(st.mode & 0o7777).toString(8)} ${what}` : what;
  }
  return all;
}
// Without modes: a snapshot's shared files are read-only until they are restored.
const withoutModes = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).map(([f, what]) => [f, what.replace(/^[0-7]+ /, "")]));
const assertSnapshot = async (dir: string, was: Record<string, string>, message?: string) => assert.deepEqual(await contents(dir, false), withoutModes(was), message);

async function overwrite(file: string, data: Buffer) {
  const handle = await open(file, "r+");
  await handle.write(data, 0, data.length, 0);
  await handle.close();
}

test("unchanged files are shared, changed ones never are, and every kept snapshot restores exactly", async (t) => {
  const name = "share";
  const data = path.join(appDir(name), "data");
  let live = await deploy(name);
  await mkdir(path.join(data, "sub", "empty"), { recursive: true });
  const names = ["same", "inplace", "mtime", "renamed", "recreated", "sub/mode", "x-wal"];
  for (const f of names) await writeFile(path.join(data, f), randomBytes(SIZE));
  await writeFile(path.join(data, "small"), "small");
  await chmod(path.join(data, "same"), 0o4755); // restored exactly, though its shared copy is read-only
  await symlink(path.join(data, "same"), path.join(data, "symlink")); // cp makes relative links absolute
  await settle();

  const expected = new Map<string, Awaited<ReturnType<typeof contents>>>();
  const snap = (id: string, file: string) => path.join(appDir(name), "snapshots", id, file);
  const next = async () => {
    const id = live;
    const before = await contents(data);
    live = await deploy(name);
    expected.set(id, before);
    for (const [kept, was] of expected) await assertSnapshot(snap(kept, ""), was, `snapshot ${kept}`);
    for (const f of names) assert.notEqual(await inode(snap(id, f)), await inode(path.join(data, f)), `${f}: shared with the app`);
    return id;
  };

  const first = await next();
  const second = await next();
  if (await links()) {
    for (const f of names) {
      assert.equal(await inode(snap(second, f)), await inode(snap(first, f)), `${f}: not shared`);
      assert.equal((await lstat(snap(second, f))).mode & 0o222, 0, `${f}: shared but writable`);
    }
  } else t.diagnostic("not ext4: files are copied, so sharing was not tested");
  assert.notEqual(await inode(snap(second, "small")), await inode(snap(first, "small")));

  // Every change keeps the size; most also put the mtime back.
  const file = (f: string) => path.join(data, f);
  const keepingMtime = async (f: string, change: () => Promise<unknown>) => {
    const { atime, mtime } = await lstat(file(f));
    await change();
    await utimes(file(f), atime, mtime);
  };
  await overwrite(file("inplace"), randomBytes(SIZE));
  await keepingMtime("mtime", () => overwrite(file("mtime"), randomBytes(SIZE)));
  await keepingMtime("renamed", async () => {
    await writeFile(file("new"), randomBytes(SIZE));
    await rename(file("new"), file("renamed"));
  });
  await keepingMtime("recreated", async () => {
    await rm(file("recreated"));
    await writeFile(file("recreated"), randomBytes(SIZE));
  });
  await chmod(file("sub/mode"), 0o600);
  const third = await next();
  for (const f of names.slice(1, -1)) assert.notEqual(await inode(snap(third, f)), await inode(snap(second, f)), `${f}: changed but shared`);

  // Restoring a snapshot gives the app its own files: writing to them leaves every snapshot alone.
  for (const [id, was] of [...expected]) {
    expected.set(live, await contents(data));
    await restore(name, id);
    live = id;
    assert.deepEqual(await contents(data), was, `restored ${id}`);
    await overwrite(file("same"), randomBytes(SIZE));
    for (const [kept, content] of expected) await assertSnapshot(snap(kept, ""), content, `snapshot ${kept} after a restore`);
  }
});

test("pruning a snapshot leaves the ones that share its files whole", async () => {
  const data = path.join(appDir("pruned"), "data");
  await deploy("pruned");
  await mkdir(data);
  await writeFile(path.join(data, "big"), randomBytes(SIZE));
  await settle();
  const was = await contents(data);
  for (let i = 0; i < 7; i++) await deploy("pruned");
  const snapshots = await readdir(path.join(appDir("pruned"), "snapshots"));
  assert.equal(snapshots.length, 4);
  for (const id of snapshots) await assertSnapshot(path.join(appDir("pruned"), "snapshots", id), was);
  assert.deepEqual((await readdir(path.join(appDir("pruned"), "snapshot-modes"))).sort(), snapshots.map((id) => `${id}.json`).sort());
  await s.slipway("rm", "pruned");
  assert.ok(!existsSync(appDir("pruned")));
});

test("a last snapshot that is missing, damaged or left half-made is not built on", async () => {
  const data = path.join(appDir("damaged"), "data");
  let live = await deploy("damaged");
  await mkdir(data);
  for (const f of ["gone", "short", "edited"]) await writeFile(path.join(data, f), randomBytes(SIZE));
  await settle();
  const was = await contents(data);
  const snapshots = path.join(appDir("damaged"), "snapshots");
  const next = async () => {
    const id = live;
    live = await deploy("damaged");
    await assertSnapshot(path.join(snapshots, id), was);
    return path.join(snapshots, id);
  };

  let last = await next();
  await rm(path.join(last, "gone"));
  for (const f of ["short", "edited"]) await chmod(path.join(last, f), 0o644);
  await truncate(path.join(last, "short"), 10);
  await overwrite(path.join(last, "edited"), randomBytes(SIZE));
  last = await next();
  await rm(last, { recursive: true });
  await next();

  // A crash leaves the unfinished snapshot under another name: no release has it, and it goes away.
  await s.stop();
  const half = path.join(snapshots, `${live}.tmp`);
  await mkdir(half);
  await writeFile(path.join(half, "leftover"), "x");
  await s.start();
  assert.equal(JSON.parse(await s.slipway("releases", "damaged", "--json"))[0].data, false);
  await next();
  assert.ok(!existsSync(half));
});

test("a file written while it is being copied is not taken for unchanged later", async () => {
  const data = path.join(appDir("racing"), "data");
  const snapshots = path.join(appDir("racing"), "snapshots");
  const live = await deploy("racing");
  await mkdir(data);
  const names = ["a", "b", "c", "d"];
  for (const f of names) await writeFile(path.join(data, f), randomBytes(8 * 1024 * 1024));
  await settle();

  // As soon as a file's copy appears, change its first bytes (likely copied already) and put its mtime back.
  const deployed = deploy("racing");
  await Promise.all(
    names.map(async (f) => {
      const { atime, mtime } = await lstat(path.join(data, f));
      while (!existsSync(path.join(snapshots, `${live}.tmp`, f)) && !existsSync(path.join(snapshots, live))) await new Promise(setImmediate);
      await overwrite(path.join(data, f), randomBytes(16));
      await utimes(path.join(data, f), atime, mtime);
    }),
  );
  const second = await deployed;
  await deploy("racing");
  await assertSnapshot(path.join(snapshots, second), await contents(data));
});

test("a write through a memory map is seen", async () => {
  // SQLite writes a WAL index (-shm) through a shared map. The app's data has a second name for one,
  // which is an ordinary file to Slipway. Writing to a page again before it reaches the disk sets no
  // time, so go quickly: there is no waiting for files to settle here.
  const data = path.join(appDir("mapped", eager), "data");
  let live = await deploy("mapped", eager);
  await mkdir(data);
  const file = path.join(eager.tmp, "mapped.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF; CREATE TABLE t (v BLOB)");
  const insert = db.prepare("INSERT INTO t VALUES (zeroblob(?))");
  insert.run(12_000_000);
  await link(`${file}-shm`, path.join(data, "mapped"));
  assert.ok((await lstat(path.join(data, "mapped"))).size >= 128 * 1024);
  let log = "";
  eager.server!.stderr!.on("data", (d) => (log += d));
  for (let round = 0; round < 12; round++) {
    insert.run(1);
    const [id, was] = [live, await contents(data)];
    live = await deploy("mapped", eager);
    await assertSnapshot(path.join(appDir("mapped", eager), "snapshots", id), was, `round ${round}`);
  }
  db.close();
  assert.equal(log, "", "only noticed afterwards");
});

test("a shared file that does not match the app's is found after the deploy and copied again", async (t) => {
  if (!(await links())) return t.skip("not ext4: nothing is shared");
  const data = path.join(appDir("wrong"), "data");
  const first = await deploy("wrong");
  await mkdir(data);
  for (const f of ["bad", "good"]) await writeFile(path.join(data, f), randomBytes(SIZE));
  await settle();
  const was = await contents(data);
  const second = await deploy("wrong");
  const copy = (id: string, f: string) => path.join(appDir("wrong"), "snapshots", id, f);

  // Damage a copy without a trace in its size, mtime or mode, so that the next snapshot shares it.
  const touch = (from: string, to: string) => promisify(execFile)("touch", ["-r", from, to]);
  const ref = path.join(s.tmp, "ref");
  await touch(copy(first, "bad"), ref);
  const { mode } = await lstat(copy(first, "bad"));
  await chmod(copy(first, "bad"), 0o644);
  await overwrite(copy(first, "bad"), randomBytes(SIZE));
  await chmod(copy(first, "bad"), mode);
  await touch(ref, copy(first, "bad"));

  let log = "";
  s.server!.stderr!.on("data", (d) => (log += d));
  await deploy("wrong");
  for (let i = 0; i < 100 && !log.includes("copied it again"); i++) await sleep(100);
  assert.match(log, /data snapshot \S+ of wrong: "bad" did not match the app's file; copied it again/);
  assert.doesNotMatch(log, /"good"/);
  await assertSnapshot(copy(second, ""), was);
  assert.equal(await inode(copy(second, "good")), await inode(copy(first, "good")), "the damaged copy was never shared");
  await restore("wrong", second);
  assert.deepEqual(await contents(data), was);
});

test("SLIPWAY_SNAPSHOT_LINKS=off makes every snapshot a full copy", async () => {
  const data = path.join(appDir("full", off), "data");
  const ids = [await deploy("full", off)];
  await mkdir(data);
  await writeFile(path.join(data, "big"), randomBytes(SIZE));
  await sleep(100);
  for (let i = 0; i < 3; i++) ids.push(await deploy("full", off));
  const copies = await Promise.all(ids.slice(0, 3).map((id) => lstat(path.join(appDir("full", off), "snapshots", id, "big"))));
  assert.equal(new Set(copies.map((c) => c.ino)).size, 3);
  assert.ok(copies.every((c) => (c.mode & 0o777) === 0o644));
});

test("random changes between many snapshots: each one holds and restores exactly what was there", async (t) => {
  const seed = Number(process.env.SLIPWAY_TEST_SEED ?? randomInt(2 ** 31));
  t.diagnostic(`SLIPWAY_TEST_SEED=${seed}`);
  let state = seed;
  const random = (below: number) => {
    state = (state + 0x6d2b79f5) | 0; // mulberry32
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % below;
  };
  const name = "random";
  const data = path.join(appDir(name), "data");
  const kept = new Map<string, Record<string, string>>();
  let live = await deploy(name);
  await mkdir(path.join(data, "sub"), { recursive: true });
  const all = Array.from({ length: 16 }, (_, i) => path.join(data, i % 3 ? `f${i}` : `sub/f${i}`));
  const size = () => (random(4) ? 128 * 1024 + random(SIZE) : random(128 * 1024));
  const create = (f: string) => writeFile(f, randomBytes(size()));
  for (const f of all) await create(f);

  // Change a file through its own permissions, sometimes putting its times back afterwards.
  const change = async (f: string, how: (st: Stats) => Promise<unknown>) => {
    const st = await lstat(f);
    await chmod(f, 0o600);
    await how(st);
    await chmod(f, st.mode);
    if (random(2)) await utimes(f, st.atime, st.mtime);
  };
  const write = async (f: string, at: number, length: number) => {
    const handle = await open(f, "r+");
    await handle.write(randomBytes(length), 0, length, at);
    await handle.close();
  };
  const ops: ((f: string) => Promise<unknown>)[] = [
    (f) => change(f, (st) => write(f, 0, st.size)),
    (f) => change(f, (st) => write(f, random(st.size + 1), 1 + random(4096))),
    (f) => change(f, (st) => truncate(f, random(st.size + 1))),
    (f) => change(f, (st) => truncate(f, st.size + random(SIZE))),
    (f) => chmod(f, [0o644, 0o600, 0o444, 0o755, 0o664][random(5)]),
    (f) => utimes(f, random(2 ** 30), random(2 ** 30)),
    (f) => rm(f),
    async (f) => (await rm(f), await create(f)),
    async (f) => (await create(`${f}.new`), await rename(`${f}.new`, f)),
    (f) => rename(f, all[random(all.length)]),
    async (f) => {
      const other = all[random(all.length)];
      if (other === f || !existsSync(other)) return;
      await rename(f, `${f}.swap`);
      await rename(other, f);
      await rename(`${f}.swap`, other);
    },
    async (f) => {
      const other = all[random(all.length)];
      if (!existsSync(other)) await link(f, other); // two names, one file
    },
  ];

  let sharedFiles = 0;
  for (let round = 0; round < 16; round++) {
    if (round % 5 === 0) await settle(); // now and then everything is old enough to share
    for (let n = random(5); n > 0; n--) {
      const f = all[random(all.length)];
      await (existsSync(f) ? ops[random(ops.length)](f) : create(f));
    }
    kept.set(live, await contents(data));
    const from = live;
    live = await deploy(name);
    const snapshots = path.join(appDir(name), "snapshots");
    const ids = await readdir(snapshots);
    for (const id of kept.keys()) if (!ids.includes(id)) kept.delete(id);
    assert.ok(kept.has(from));
    for (const [id, was] of kept) await assertSnapshot(path.join(snapshots, id), was, `seed ${seed}, round ${round}, snapshot ${id}`);
    for (const f of Object.keys(kept.get(from)!)) if ((await lstat(path.join(snapshots, from, f))).nlink > 1 && f !== "sub") sharedFiles++;
  }
  if (await links()) assert.ok(sharedFiles > 20, `only ${sharedFiles} shared files`);

  for (const [id, was] of [...kept]) {
    kept.set(live, await contents(data));
    await restore(name, id);
    live = id;
    assert.deepEqual(await contents(data), was, `seed ${seed}, restored ${id}`);
    await ops[0](path.join(data, Object.keys(was).find((f) => f !== "sub")!));
  }
});

test("by default, a recently changed file is copied again", async () => {
  const data = path.join(appDir("recent", cautious), "data");
  const ids = [await deploy("recent", cautious)];
  await mkdir(data);
  await writeFile(path.join(data, "big"), randomBytes(SIZE));
  await settle();
  ids.push(await deploy("recent", cautious));
  await deploy("recent", cautious);
  const [a, b] = ids.map((id) => path.join(appDir("recent", cautious), "snapshots", id, "big"));
  assert.notEqual(await inode(a), await inode(b));
});
