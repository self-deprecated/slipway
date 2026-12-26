import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, statfs, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { useServer } from "./helpers.ts";

// Snapshots hard-link large files that have not changed since the last one (on ext4).
const SETTLE_S = 2;
const s = useServer({ SLIPWAY_SNAPSHOT_SETTLE_S: String(SETTLE_S) });
const cautious = useServer(); // the default: a file must have been left alone for 10 minutes
const settle = () => sleep(SETTLE_S * 1000 + 200);
const SIZE = 256 * 1024;

type Server = typeof s;
const appDir = (name: string, server: Server = s) => path.join(server.env.SLIPWAY_HOME!, "apps", name);
const inode = async (file: string) => (await lstat(file)).ino;
const links = async () => (await statfs(s.tmp)).type === 0xef53;

// Deploy a static release and return its id; the release it replaces is the one snapshotted.
async function deploy(name: string, server: Server = s): Promise<string> {
  const dir = await server.fixture(`${name}-${randomBytes(4).toString("hex")}`, { "index.html": name });
  await server.slipway("deploy", dir, "--name", name);
  return path.basename(await readlink(path.join(appDir(name, server), "current")));
}

// Every path under a directory with its type, mode and content (as a hash).
async function contents(dir: string) {
  const all: Record<string, string> = {};
  for (const file of (await readdir(dir, { recursive: true })).sort()) {
    const full = path.join(dir, file);
    const st = await lstat(full);
    const what = st.isFile() ? createHash("sha256").update(await readFile(full)).digest("hex") : st.isSymbolicLink() ? await readlink(full) : "dir";
    all[file] = `${st.isSymbolicLink() ? "link" : (st.mode & 0o7777).toString(8)} ${what}`;
  }
  return all;
}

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
  await symlink(path.join(data, "same"), path.join(data, "symlink")); // cp makes relative links absolute
  await settle();

  const expected = new Map<string, Awaited<ReturnType<typeof contents>>>();
  const snap = (id: string, file: string) => path.join(appDir(name), "snapshots", id, file);
  const next = async () => {
    const id = live;
    const before = await contents(data);
    live = await deploy(name);
    expected.set(id, before);
    for (const [kept, was] of expected) assert.deepEqual(await contents(snap(kept, "")), was, `snapshot ${kept}`);
    for (const f of names) assert.notEqual(await inode(snap(id, f)), await inode(path.join(data, f)), `${f}: shared with the app`);
    return id;
  };

  const first = await next();
  const second = await next();
  if (await links()) {
    for (const f of names) assert.equal(await inode(snap(second, f)), await inode(snap(first, f)), `${f}: not shared`);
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
    await s.slipway("rollback", name, id, "--with-data");
    live = id;
    assert.deepEqual(await contents(data), was, `restored ${id}`);
    await overwrite(file("same"), randomBytes(SIZE));
    for (const [kept, content] of expected) assert.deepEqual(await contents(snap(kept, "")), content, `snapshot ${kept} after a restore`);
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
  for (const id of snapshots) assert.deepEqual(await contents(path.join(appDir("pruned"), "snapshots", id)), was);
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
    assert.deepEqual(await contents(path.join(snapshots, id)), was);
    return path.join(snapshots, id);
  };

  let last = await next();
  await rm(path.join(last, "gone"));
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
  for (const f of names) await writeFile(path.join(data, f), randomBytes(16 * 1024 * 1024));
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
  assert.deepEqual(await contents(path.join(snapshots, second)), await contents(data));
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
