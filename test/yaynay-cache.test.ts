import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import { config } from "../src/config.ts";
import * as yaynay from "../src/yaynay.ts";

// listBatches keeps the batches it read; it must always answer as if it had read them all again.

const tmp = mkdtempSync(path.join(os.tmpdir(), "slipway-yaynay-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let homes = 0;
beforeEach(() => void (config.home = path.join(tmp, `home-${homes++}`)));

const push = (batch: string, question = "Ship it?") => yaynay.appendCards(batch, [yaynay.cleanCard({ batch, question }, "thread-1").card]);
const file = (batch: string) => path.join(yaynay.root(), batch, "batch.json");
const onDisk = (batch: string): yaynay.Batch => JSON.parse(readFileSync(file(batch), "utf8"));
const listed = async () => Object.fromEntries((await yaynay.listBatches()).map((b) => [b.batch, b]));

/** Replaces functions of node:fs/promises, for src/yaynay.ts too. */
function patch(t: TestContext, fns: Partial<Record<"readFile" | "rename", (...args: any[]) => Promise<any>>>) {
  for (const [name, fn] of Object.entries(fns)) t.mock.method(fsp, name as "readFile", fn as any);
  syncBuiltinESMExports();
  return () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
}

test("only a batch that changed is read again", async (t) => {
  for (const b of ["a", "b", "c"]) await push(b);
  const before = await listed();
  const read: string[] = [];
  const { readFile } = fsp;
  const restore = patch(t, { readFile: (f, ...rest) => (read.push(f), readFile(f, ...(rest as [any]))) });
  try {
    await yaynay.listBatches();
    assert.deepEqual(read, []);
    const { batch } = await yaynay.setVerdict("b", before.b.cards[0].id, { verdict: "yay" }, "owner");
    read.length = 0;
    const now = await listed();
    assert.deepEqual(read, [file("b")]);
    assert.deepEqual(now.b, JSON.parse(JSON.stringify(batch)));
    assert.equal(before.b.cards[0].verdict, undefined); // what a caller already holds doesn't change under it
    await yaynay.removeBatch("a");
    assert.deepEqual(Object.keys(await listed()).sort(), ["b", "c"]);
  } finally {
    restore();
  }
});

test("files changed behind the server show at once", async () => {
  await push("edited", "Red?");
  await push("restored", "New?");
  await push("deleted");
  await listed();

  // The same size and mtime, as a restored backup can have.
  const { atime, mtime } = statSync(file("edited"));
  writeFileSync(file("edited"), readFileSync(file("edited"), "utf8").replace("Red?", "Tan?"));
  utimesSync(file("edited"), atime, mtime);
  assert.equal((await listed()).edited.cards[0].question, "Tan?");

  // Another directory moved into place: its files keep their times.
  const dir = path.dirname(file("restored"));
  mkdirSync(`${dir}.new`);
  writeFileSync(path.join(`${dir}.new`, "batch.json"), readFileSync(file("restored"), "utf8").replace("New?", "Old?"));
  renameSync(dir, path.join(tmp, "aside"));
  renameSync(`${dir}.new`, dir);
  assert.equal((await listed()).restored.cards[0].question, "Old?");

  rmSync(path.dirname(file("deleted")), { recursive: true });
  assert.deepEqual(Object.keys(await listed()).sort(), ["edited", "restored"]);

  // Another home in the same process has its own batches.
  config.home = path.join(tmp, "other");
  await push("edited", "Elsewhere?");
  assert.deepEqual(Object.values(await listed()).map((b) => b.cards[0].question), ["Elsewhere?"]);
});

test("a batch that couldn't be read is tried again, and the rest still show", async (t) => {
  for (const b of ["fine", "flaky"]) await push(b);
  const { readFile } = fsp;
  const restore = patch(t, {
    readFile: (f, ...rest) => (f === file("flaky") ? Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" })) : readFile(f, ...(rest as [any]))),
  });
  try {
    assert.deepEqual(Object.keys(await listed()), ["fine"]);
  } finally {
    restore();
  }
  assert.deepEqual(Object.keys(await listed()).sort(), ["fine", "flaky"]);

  const good = readFileSync(file("flaky"));
  writeFileSync(file("flaky"), "{");
  await assert.rejects(listed(), SyntaxError); // as without the cache
  writeFileSync(file("flaky"), good);
  assert.deepEqual(Object.keys(await listed()).sort(), ["fine", "flaky"]);
});

test("a write that failed changes nothing", async (t) => {
  await push("full");
  const before = await listed();
  const restore = patch(t, { rename: () => Promise.reject(Object.assign(new Error("no space left"), { code: "ENOSPC" })) });
  try {
    await assert.rejects(yaynay.setVerdict("full", before.full.cards[0].id, { verdict: "yay" }, "owner"), /no space left/);
  } finally {
    restore();
  }
  assert.deepEqual(await listed(), before);
  assert.deepEqual(onDisk("full"), before.full);
});

test("lists running during writes and removals leave nothing stale", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `r${i}`);
  for (let round = 0; round < 8; round++) {
    config.home = path.join(tmp, `race-${round}`); // so the first list races too
    const cards = Object.fromEntries(await Promise.all(names.map(async (b) => [b, (await push(b)).batch.cards[0].id])));
    const lists: Promise<unknown>[] = [];
    await Promise.all(
      names.map(async (b, i) => {
        for (let n = 0; n < 4; n++) {
          lists.push(yaynay.listBatches());
          await yaynay.setVerdict(b, cards[b], { verdict: "reply", note: `${n}` }, "owner");
          // An answer that was saved is in every list asked for after it.
          assert.equal((await listed())[b].cards[0].verdict?.note, `${n}`);
        }
        if (i % 3 === 0) await yaynay.removeBatch(b);
      }),
    );
    const end = await listed(); // while the older lists may still be running
    await Promise.all(lists);
    const left = names.filter((_, i) => i % 3);
    for (const now of [end, await listed()]) assert.deepEqual(now, Object.fromEntries(Object.keys(now).map((b) => [b, onDisk(b)])));
    assert.deepEqual(Object.keys(end).sort(), left.sort());
  }
});

test("nothing that reads or changes batches touches the shared ones", async () => {
  const freeze = (v: unknown): void => {
    if (typeof v === "object" && v && !Object.isFrozen(v)) Object.values(Object.freeze(v)).forEach(freeze);
  };
  for (const b of ["one", "two"]) await push(b);
  const { one } = await listed();
  await yaynay.setVerdict("one", one.cards[0].id, { verdict: "nay", reason: "weak hook" }, "owner");
  const shared = await yaynay.listBatches();
  shared.forEach(freeze);
  yaynay.stats(shared);
  yaynay.history(shared);
  for (const b of shared) {
    yaynay.overview(b);
    yaynay.summary(b, b.cards);
    yaynay.unflushed(b);
    yaynay.pausedAt(b);
  }
  const held = shared.find((b) => b.batch === "one")!;
  await yaynay.markQueued("one", held.cards, "run-1");
  await yaynay.markFlushed("one", held.cards);
  await yaynay.markSent("one");
  await yaynay.clearVerdict("one", one.cards[0].id);
  await push("one");
  assert.deepEqual((await listed()).one, onDisk("one"));
});
