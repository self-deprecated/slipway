import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

const { stat, readFile } = fs;
const reads = mock.method(fs, "readFile");
const stats = mock.method(fs, "stat");
syncBuiltinESMExports();
const { addNote, countNotes, deleteNote, dropDrafts, forgetCounts, markDone, readNotes, send } = await import("../src/feedback.ts");

const root = await fs.mkdtemp(path.join(os.tmpdir(), "slipway-counts-"));
after(() => fs.rm(root, { recursive: true, force: true }));
afterEach(() => {
  stats.mock.mockImplementation(stat);
  reads.mock.mockImplementation(readFile);
});
const newDir = () => fs.mkdtemp(path.join(root, "app-"));
const by = (author: string, n: number) => JSON.stringify(Array.from({ length: n }, () => ({ author })));

// A file system on which no change to a file can be noticed.
const hideChanges = () =>
  stats.mock.mockImplementation((async () => ({ dev: 1n, ino: 1n, size: 1n, mtimeNs: 1n, ctimeNs: 1n })) as unknown as typeof stat);

test("notes are read again only after a change, by hand too", async () => {
  const dir = await newDir();
  const file = path.join(dir, "notes.json");
  assert.deepEqual(await countNotes(dir, "ana"), { draft: 0, sent: 0 });
  await fs.writeFile(file, by("ana", 1));
  await fs.utimes(file, 1e9, 1e9);
  const before = reads.mock.callCount();
  assert.deepEqual(await countNotes(dir, "ana"), { draft: 1, sent: 0 });
  assert.deepEqual(await countNotes(dir, "ben"), { draft: 0, sent: 0 });
  assert.deepEqual(await countNotes(dir), { draft: 0, sent: 0 });
  assert.equal(reads.mock.callCount() - before, 1);

  await fs.writeFile(file, by("ben", 1)); // the same size, with the old time put back
  await fs.utimes(file, 1e9, 1e9);
  assert.deepEqual(await countNotes(dir, "ben"), { draft: 1, sent: 0 });
  await fs.rm(file);
  assert.deepEqual(await countNotes(dir, "ben"), { draft: 0, sent: 0 });
});

test("a failed read isn't kept, and a half-written file fails until it is whole", async () => {
  const dir = await newDir();
  const file = path.join(dir, "notes.json");
  await fs.writeFile(file, by("ana", 2));
  reads.mock.mockImplementationOnce((async () => Promise.reject(new Error("EMFILE"))) as unknown as typeof readFile);
  assert.equal((await countNotes(dir, "ana")).draft, 0);
  assert.equal((await countNotes(dir, "ana")).draft, 2);
  await fs.writeFile(file, "[{");
  for (let i = 0; i < 2; i++) await assert.rejects(countNotes(dir, "ana"), SyntaxError);
  await fs.writeFile(file, by("ana", 3));
  assert.equal((await countNotes(dir, "ana")).draft, 3);
});

test("counts are right even where the file system can't tell that a file changed", async () => {
  hideChanges();
  const dir = await newDir();
  const people = ["ana", "ben", "cat"];
  const pick = <T>(from: T[]) => from[Math.floor(Math.random() * from.length)];
  for (let i = 0; i < 100; i++) {
    const who = pick(people);
    const notes = await readNotes(dir);
    const id = pick(notes.filter((n) => !n.sent && n.author === who))?.id;
    const counting = Promise.all(people.map((p) => countNotes(dir, p))); // these may see it before or after
    const what = pick(["add", "add", "add", "delete", "send", "done", "drop"]);
    if (what === "add") await addNote(dir, { text: "x" }, who, undefined);
    if (what === "delete" && id) await deleteNote(dir, id, who);
    if (what === "send") await send(dir, who);
    if (what === "done" && notes.length) await markDone(dir, [pick(notes).id]);
    if (what === "drop") await dropDrafts(dir, who);
    const now = await readNotes(dir);
    const sent = now.filter((n) => n.sent && !n.done).length;
    for (const p of [...people, undefined]) {
      const draft = now.filter((n) => !n.sent && n.author === p).length;
      assert.deepEqual(await countNotes(dir, p), { draft, sent }, `${what} by ${who}, seen by ${p}`);
    }
    await counting;
  }
});

test("a removed app's counts are forgotten", async () => {
  hideChanges();
  const dir = await newDir();
  await fs.writeFile(path.join(dir, "notes.json"), by("ana", 1));
  assert.equal((await countNotes(dir, "ana")).draft, 1);
  await fs.writeFile(path.join(dir, "notes.json"), by("ana", 2));
  assert.equal((await countNotes(dir, "ana")).draft, 1); // unnoticed, by design of this test
  forgetCounts(dir);
  assert.equal((await countNotes(dir, "ana")).draft, 2);
});
