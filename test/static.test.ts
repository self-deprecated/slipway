import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, symlink } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { useServer } from "./helpers.ts";

const s = useServer();

const releaseFiles = async (name: string) => {
  const releases = path.join(s.env.SLIPWAY_HOME!, "apps", name, "releases");
  const [release] = await readdir(releases);
  const { stdout } = await promisify(execFile)("find", [".", "-type", "f"], { cwd: path.join(releases, release) });
  return stdout.split("\n").filter(Boolean).sort();
};

test("symlinks pointing outside the release are not served", async () => {
  const dir = await s.fixture("links", { "index.html": "home", "docs/a.txt": "a" });
  await symlink(path.join(s.env.SLIPWAY_HOME!, "token"), path.join(dir, "token.txt"));
  await symlink("/etc", path.join(dir, "etc"));
  await symlink("docs/a.txt", path.join(dir, "inside.txt"));
  await s.slipway("deploy", dir, "--name", "links");

  assert.equal((await s.get("links.localhost", "/token.txt")).status, 404);
  assert.equal((await s.get("links.localhost", "/etc/hostname")).status, 404);
  assert.equal((await s.get("links.localhost", "/inside.txt")).body, "a");
});

test("dotfiles are not served, except /.well-known", async () => {
  const dir = await s.fixture("dots", {
    "index.html": "home",
    ".hidden/x.txt": "x",
    "sub/.secret": "s",
    ".well-known/security.txt": "contact",
  });
  await s.slipway("deploy", dir, "--name", "dots");
  assert.equal((await s.get("dots.localhost", "/.hidden/x.txt")).status, 404);
  assert.equal((await s.get("dots.localhost", "/sub/.secret")).status, 404);
  assert.equal((await s.get("dots.localhost", "/.well-known/security.txt")).body, "contact");
});

test("dotfiles are not served through a symlinked directory either", async () => {
  const dir = await s.fixture("dotlink", { "index.html": "home", ".hidden/s.txt": "hidden" });
  await symlink(".hidden", path.join(dir, "pub"));
  await s.slipway("deploy", dir, "--name", "dotlink");
  assert.equal((await s.get("dotlink.localhost", "/pub/s.txt")).status, 404);
});

test("deploys skip secrets, caches and .slipwayignore entries", async () => {
  const dir = await s.fixture("ignored", {
    "index.html": "home",
    ".env": "SECRET=1",
    ".env.local": "SECRET=2",
    "key.pem": "-----BEGIN",
    ".next/cache/x": "cache",
    ".svelte-kit/x": "gen",
    "drafts/a.md": "draft",
    "keep/b.md": "keep",
    ".slipwayignore": "# comment\ndrafts\n*.log\n",
    "debug.log": "log",
  });
  await s.slipway("deploy", dir, "--name", "ignored");
  assert.deepEqual(await releaseFiles("ignored"), ["./.slipwayignore", "./index.html", "./keep/b.md"]);
});

test("directories without a trailing slash redirect, so relative links work", async () => {
  const dir = await s.fixture("dirs", { "index.html": "home", "docs/index.html": "docs" });
  await s.slipway("deploy", dir, "--name", "dirs");
  const res = await s.get("dirs.localhost", "/docs?x=1");
  assert.equal(res.status, 301);
  assert.equal(res.headers.location, "/docs/?x=1");
  assert.equal((await s.get("dirs.localhost", "/docs/")).body, "docs");
});

test("static files support conditional and range requests", async () => {
  const dir = await s.fixture("media", { "index.html": "home", "clip.mp4": "0123456789" });
  await s.slipway("deploy", dir, "--name", "media");

  const full = await s.get("media.localhost", "/clip.mp4");
  assert.equal(full.headers["accept-ranges"], "bytes");
  assert.ok(full.headers.etag);
  assert.ok(full.headers["last-modified"]);

  const cached = await s.get("media.localhost", "/clip.mp4", { "if-none-match": full.headers.etag! });
  assert.equal(cached.status, 304);
  assert.equal(cached.body, "");

  const listed = await s.get("media.localhost", "/clip.mp4", { "if-none-match": `"other", ${full.headers.etag}` });
  assert.equal(listed.status, 304);
  assert.equal((await s.get("media.localhost", "/clip.mp4", { "if-none-match": "*" })).status, 304);

  // A range for an older version of the file gets the whole current file instead.
  const stale = await s.get("media.localhost", "/clip.mp4", { range: "bytes=2-5", "if-range": '"stale"' });
  assert.equal(stale.status, 200);
  assert.equal(stale.body, "0123456789");
  assert.equal(
    (await s.get("media.localhost", "/clip.mp4", { range: "bytes=2-5", "if-range": full.headers.etag! })).status,
    206,
  );

  const part = await s.get("media.localhost", "/clip.mp4", { range: "bytes=2-5" });
  assert.equal(part.status, 206);
  assert.equal(part.body, "2345");
  assert.equal(part.headers["content-range"], "bytes 2-5/10");

  const tail = await s.get("media.localhost", "/clip.mp4", { range: "bytes=-3" });
  assert.equal(tail.body, "789");

  const bad = await s.get("media.localhost", "/clip.mp4", { range: "bytes=20-30" });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers["content-range"], "bytes */10");
});
