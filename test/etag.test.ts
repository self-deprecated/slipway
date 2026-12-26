import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { mock, test } from "node:test";
import { fileEtag, forgetHashes, hashLargeFiles, LARGE_FILE_BYTES } from "../src/etag.ts";
import { useServer } from "./helpers.ts";

const s = useServer();

// Deploys `files`, all with the given modification time, as a build would leave them.
async function deploy(name: string, files: Record<string, string>, mtime: number) {
  const dir = path.join(s.tmp, "src", name);
  await rm(dir, { recursive: true, force: true });
  await s.fixture(name, files);
  for (const file of Object.keys(files)) await utimes(path.join(dir, file), mtime, mtime);
  await s.slipway("deploy", dir, "--name", name);
}
const etag = async (name: string, file: string) => (await s.get(`${name}.localhost`, file)).headers.etag!;
const ifNoneMatch = (name: string, file: string, tag: string) => s.get(`${name}.localhost`, file, { "if-none-match": tag });
const live = (name: string) => realpath(path.join(s.env.SLIPWAY_HOME!, "apps", name, "current"));
const large = (fill: string) => fill.repeat(LARGE_FILE_BYTES + 1);

test("a rebuild only sends the files whose bytes changed", async () => {
  await deploy("rebuilt", { "index.html": "one", "app.js": "same" }, 1_700_000_000);
  const [page, script] = [await etag("rebuilt", "/"), await etag("rebuilt", "/app.js")];
  await deploy("rebuilt", { "index.html": "two", "app.js": "same" }, 1_700_000_100);
  const kept = await ifNoneMatch("rebuilt", "/app.js", script);
  assert.deepEqual([kept.status, kept.body, kept.headers.etag], [304, "", script]);
  const changed = await ifNoneMatch("rebuilt", "/", page);
  assert.deepEqual([changed.status, changed.body], [200, "two"]);
});

test("a new release or a rollback is sent even with the same size and time, or an older time", async () => {
  await deploy("swap", { "index.html": "aaa" }, 1_700_000_000);
  const a = await s.get("swap.localhost", "/");
  await deploy("swap", { "index.html": "bbb" }, 1_700_000_000);
  const b = await ifNoneMatch("swap", "/", a.headers.etag!);
  assert.deepEqual([b.status, b.body], [200, "bbb"]);
  const since = await s.get("swap.localhost", "/", { "if-modified-since": a.headers["last-modified"]! });
  assert.deepEqual([since.status, since.body], [200, "bbb"], "same size and time");

  await deploy("swap", { "index.html": "ccc" }, 1_700_000_100);
  const c = await s.get("swap.localhost", "/");
  await s.slipway("rollback", "swap");
  const headers = { "if-none-match": c.headers.etag!, "if-modified-since": c.headers["last-modified"]! };
  assert.equal((await s.get("swap.localhost", "/", headers)).body, "bbb");
  assert.equal((await s.get("swap.localhost", "/", { "if-modified-since": c.headers["last-modified"]! })).body, "bbb");
  assert.equal((await ifNoneMatch("swap", "/", b.headers.etag!)).status, 304, "back to the bytes it had");
});

test("a file changed on disk is sent, even with its size and time put back", async () => {
  await deploy("edited", { "index.html": "before" }, 1_700_000_000);
  const file = path.join(await live("edited"), "index.html");
  await new Promise((r) => setTimeout(r, 2100)); // long enough for its hash to be remembered
  const tag = await etag("edited", "/");
  assert.equal((await ifNoneMatch("edited", "/", tag)).status, 304);
  await writeFile(file, "after!");
  await utimes(file, 1_700_000_000, 1_700_000_000);
  const changed = await ifNoneMatch("edited", "/", tag);
  assert.deepEqual([changed.status, changed.body], [200, "after!"]);
});

test("large files get their hash at deploy, and a safe tag if they change later", async () => {
  const get = (headers: Record<string, string>) => s.get("big.localhost", "/clip.mp4", headers);
  await deploy("big", { "index.html": "home", "clip.mp4": large("a") }, 1_700_000_000);
  const tag = await etag("big", "/clip.mp4");
  assert.match(tag, /^"/, "a strong tag");
  await deploy("big", { "index.html": "home", "clip.mp4": large("a") }, 1_700_000_100);
  assert.equal((await get({ "if-none-match": tag })).status, 304, "rebuilt with the same bytes");
  await s.stop();
  await s.start();
  assert.equal((await get({ "if-none-match": tag })).status, 304, "after a restart");
  const range = { range: "bytes=0-1" };
  assert.equal((await get({ ...range, "if-range": tag })).body, "aa");

  const file = path.join(await live("big"), "clip.mp4");
  await writeFile(file, large("b"));
  await utimes(file, 1_700_000_100, 1_700_000_100);
  const changed = await get({ "if-none-match": tag });
  assert.deepEqual([changed.status, changed.body[0]], [200, "b"]);
  const weak = changed.headers.etag!;
  assert.match(weak, /^W\//);
  assert.equal((await get({ "if-none-match": weak })).status, 304);
  assert.equal((await get({ ...range, "if-range": tag })).status, 200, "a range of the old bytes");
  assert.equal((await get({ ...range, "if-range": weak })).status, 200, "a weak tag is no promise of the same bytes");
  assert.equal((await get(range)).body, "bb");
  await new Promise((r) => setTimeout(r, 2100));
  const strong = await etag("big", "/clip.mp4");
  assert.match(strong, /^"v\./, "no hash, but this very version of the file");
  assert.equal((await get({ ...range, "if-range": strong })).status, 206, "so a video can be resumed");
});

test("validators work with proxies' weak tags, HEAD and ranges", async () => {
  await deploy("heads", { "a.txt": "0123456789" }, 1_700_000_000);
  const full = await s.get("heads.localhost", "/a.txt");
  const tag = full.headers.etag!;
  assert.equal((await ifNoneMatch("heads", "/a.txt", `"x", W/${tag}`)).status, 304);
  // If-None-Match decides alone, whatever the time says.
  const both = { "if-none-match": '"x"', "if-modified-since": full.headers["last-modified"]! };
  assert.equal((await s.get("heads.localhost", "/a.txt", both)).status, 200);

  const head = await s.request("heads.localhost", "/a.txt", { method: "HEAD" });
  const cached = await ifNoneMatch("heads", "/a.txt", tag);
  const part = await s.get("heads.localhost", "/a.txt", { range: "bytes=2-5", "if-range": tag });
  assert.deepEqual([head.status, head.body, head.headers["content-length"]], [200, "", "10"]);
  assert.deepEqual([part.status, part.body], [206, "2345"]);
  for (const res of [head, cached, part]) {
    for (const name of ["etag", "cache-control", "content-type", "accept-ranges"]) assert.equal(res.headers[name], full.headers[name], name);
    assert.ok(res.headers["last-modified"]);
  }
  assert.equal((await s.get("heads.localhost", "/a.txt", { range: "bytes=2-5", "if-range": `W/${tag}` })).status, 200);
});

test("a client that only knows the time gets a 304 while the same content stays live", async () => {
  await deploy("dated", { "index.html": "old", "a.js": "same" }, 1_700_000_000);
  const settle = () => new Promise((r) => setTimeout(r, 3100)); // the time is final once its second has passed
  const time = async () => (await s.get("dated.localhost", "/")).headers["last-modified"]!;
  const since = (modified: string, file = "/") => s.get("dated.localhost", file, { "if-modified-since": modified });
  const early = await time();
  assert.equal((await since(early)).status, 200, "another release could still go live in the same second");
  await settle();
  const old = await time();
  assert.ok(Math.abs(Date.parse(old) - Date.now()) < 60_000, "when it went live, not what the tar says");
  assert.equal((await since(old)).status, 304);
  assert.equal((await since(new Date(Date.now() + 60_000).toUTCString())).status, 200, "a later time proves nothing");

  await deploy("dated", { "index.html": "new", "a.js": "same" }, 1_700_000_000);
  assert.equal((await since(old)).body, "new");
  await settle();
  const latest = await time();
  await s.slipway("rollback", "dated");
  await settle();
  for (const modified of [old, latest]) assert.equal((await since(modified)).body, "old");

  // Files that move with their directory keep their own times.
  const root = await live("dated");
  await mkdir(path.join(root, "x"));
  await writeFile(path.join(root, "x", "f.txt"), "one");
  await mkdir(path.join(root, "y"));
  await writeFile(path.join(root, "y", "f.txt"), "two");
  await settle();
  const moved = (await s.get("dated.localhost", "/x/f.txt")).headers["last-modified"]!;
  assert.equal((await since(moved, "/x/f.txt")).status, 304);
  await rename(path.join(root, "x"), path.join(root, "z"));
  await rename(path.join(root, "y"), path.join(root, "x"));
  assert.equal((await since(moved, "/x/f.txt")).body, "two");
});

test("a file is read once for many requests, and again only when it changes", async () => {
  const dir = path.join(s.tmp, "unit");
  await mkdir(dir);
  const file = path.join(dir, "app.js");
  await writeFile(file, "content");
  const none = async () => ({});
  const reads = mock.method(fs.promises, "open").mock;
  const now = Date.now;
  syncBuiltinESMExports();
  try {
    const info = await stat(file);
    const tags = await Promise.all(Array.from({ length: 50 }, () => fileEtag(file, info, none)));
    assert.equal(new Set(tags).size, 1);
    assert.equal(reads.callCount(), 1);
    await fileEtag(file, info, none);
    assert.equal(reads.callCount(), 2, "a file written just now could change again unnoticed, so it is not remembered");

    Date.now = () => now() + 10_000;
    for (let i = 0; i < 5; i++) assert.equal(await fileEtag(file, info, none), tags[0]);
    assert.equal(reads.callCount(), 3);

    // The hashes of releases that are no longer live are dropped, those of the live one stay.
    forgetHashes(path.dirname(dir), dir);
    await fileEtag(file, info, none);
    assert.equal(reads.callCount(), 3);
    forgetHashes(path.dirname(dir), path.join(dir, "other"));
    await fileEtag(file, info, none);
    assert.equal(reads.callCount(), 4);

    // Changed between reading its size and reading its content: not the tag of the new content.
    await writeFile(file, "content, and more");
    const stale = await fileEtag(path.join(dir, ".", "app.js"), { ...info, size: 6 } as fs.Stats, none);
    assert.match(stale, /^"v\./);
    assert.notEqual(await fileEtag(file, await stat(file), none), stale);
  } finally {
    Date.now = now;
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("hashing a release ignores small files and does not follow links out of it", async () => {
  const dir = path.join(s.tmp, "walk");
  await mkdir(path.join(dir, "sub"), { recursive: true });
  await writeFile(path.join(dir, "small.txt"), "small");
  await writeFile(path.join(dir, "sub", "large.bin"), large("x"));
  await symlink("..", path.join(dir, "sub", "loop"));
  await symlink("/etc", path.join(dir, "etc"));
  assert.equal(Object.keys(await hashLargeFiles(dir)).length, 1);
});

test("release listings do not include the hashes", async () => {
  const meta = path.join(path.dirname(await live("big")), "..", "meta", `${path.basename(await live("big"))}.json`);
  assert.ok(JSON.parse(await readFile(meta, "utf8")).largeHashes);
  assert.doesNotMatch(await s.slipway("list", "--json"), /largeHashes/);
});
