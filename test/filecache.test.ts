import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

const realStat = fs.stat;
const reads = mock.method(fs, "readFile");
const stats = mock.method(fs, "stat");
syncBuiltinESMExports();
const { keepOnly, readCached } = await import("../src/filecache.ts");

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slipway-filecache-"));
after(() => fs.rm(dir, { recursive: true, force: true }));
const file = (name: string) => path.join(dir, name);
const parse = (text = "null") => JSON.parse(text);

// As if the files were last changed ten seconds ago.
const realNow = Date.now;
const settled = () => mock.method(Date, "now", () => realNow() + 10_000);
afterEach(() => {
  Date.now = realNow;
  stats.mock.mockImplementation(realStat);
  keepOnly([]);
});

async function readsDuring(fn: () => Promise<unknown>) {
  const before = reads.mock.callCount();
  await fn();
  return reads.mock.callCount() - before;
}

test("an unchanged file is read once, and any change is seen on the next use", async () => {
  settled();
  const f = file("a.json");
  const get = () => readCached("app", "k", f, parse);
  await fs.writeFile(f, "[1]");
  await fs.utimes(f, 1e9, 1e9);
  assert.deepEqual(await get(), [1]);
  assert.equal(await readsDuring(get), 0);

  await fs.writeFile(f, "[2]"); // in place, the same size, with the old mtime put back
  await fs.utimes(f, 1e9, 1e9);
  assert.deepEqual(await get(), [2]);

  await fs.writeFile(file("a.tmp"), "[3]");
  await fs.rename(file("a.tmp"), f);
  assert.deepEqual(await get(), [3]);

  await fs.rm(f);
  assert.equal(await get(), null);
  await fs.writeFile(f, "[4]");
  assert.deepEqual(await get(), [4]);
});

test("rewrites within one tick of a coarse clock are all seen", async () => {
  // Two seconds in which every version of the file has the same inode, size and times.
  const f = file("tick.json");
  await fs.writeFile(f, "[0]");
  const same = await realStat(f, { bigint: true });
  stats.mock.mockImplementation((async () => same) as unknown as typeof fs.stat);
  mock.method(Date, "now", () => Number(same.ctimeMs) + 2000);
  for (let i = 0; i < 5; i++) {
    await fs.writeFile(f, `[${i}]`);
    assert.deepEqual(await readCached("app", "k", f, parse), [i]);
  }
});

test("a file that can't be parsed fails every time, until it can", async () => {
  settled();
  const f = file("half.json");
  await fs.writeFile(f, "[1");
  await assert.rejects(readCached("app", "k", f, parse), SyntaxError);
  await assert.rejects(readCached("app", "k", f, parse), SyntaxError);
  await fs.writeFile(f, "[1]");
  assert.deepEqual(await readCached("app", "k", f, parse), [1]);
});

test("shared values can't be changed", async () => {
  settled();
  const f = file("frozen.json");
  await fs.writeFile(f, '{"access":["a"],"deep":{"n":1}}');
  for (let i = 0; i < 2; i++) {
    const value = await readCached("app", "k", f, parse);
    assert.throws(() => (value.x = 1), TypeError);
    assert.throws(() => value.access.push("b"), TypeError);
    assert.throws(() => (value.deep.n = 2), TypeError);
  }
});

test("removed apps and replaced files are forgotten", async () => {
  settled();
  for (const n of ["old", "new"]) await fs.writeFile(file(n), `["${n}"]`);
  const get = (app: string, name: string) => readCached(app, "release", file(name), parse);
  await get("one", "old");
  await get("two", "old");
  assert.deepEqual(await get("one", "new"), ["new"]); // a new release takes the old one's place
  assert.equal(await readsDuring(() => get("one", "old")), 1);
  keepOnly(["two"]);
  assert.equal(await readsDuring(() => get("two", "old")), 0);
  assert.equal(await readsDuring(() => get("one", "old")), 1);
});
