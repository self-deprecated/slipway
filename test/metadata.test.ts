import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cli, useServer } from "./helpers.ts";

const s = useServer();

const git = (dir: string, ...args: string[]) =>
  promisify(execFile)("git", args, {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });

const deploy = (env: Record<string, string>, ...args: string[]) =>
  promisify(execFile)(cli, ["deploy", ...args], { env: { ...s.env, ...env } });

async function repo(name: string) {
  const dir = await s.fixture(name, { "index.html": "v1" });
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "add", ".");
  await git(dir, "commit", "-q", "-m", "First page");
  return dir;
}

test("each release records the commit, the agent, a message and the token", async () => {
  const dir = await repo("meta");
  const sha = (await git(dir, "rev-parse", "--short=7", "HEAD")).stdout.trim();
  await deploy({ SLIPWAY_AGENT: "codex" }, dir, "-m", "first try ✨");
  const [release] = JSON.parse(await s.slipway("releases", "meta", "--json"));
  assert.equal(release.sha, sha);
  assert.equal(release.branch, "main");
  assert.equal(release.subject, "First page");
  assert.equal(release.dirty, false);
  assert.equal(release.message, "first try ✨");
  assert.equal(release.agent, "codex");
  assert.equal(release.by, "owner");

  await writeFile(path.join(dir, "index.html"), "v2");
  await deploy({ CLAUDECODE: "1", SLIPWAY_AGENT: "" }, dir);
  const [latest] = JSON.parse(await s.slipway("releases", "meta", "--json"));
  assert.equal(latest.dirty, true);
  assert.equal(latest.agent, "claude-code");
});

test("deploys from outside a repository still work", async () => {
  await s.slipway("deploy", await s.fixture("nogit", { "index.html": "x" }));
  const [release] = JSON.parse(await s.slipway("releases", "nogit", "--json"));
  assert.equal(release.sha, undefined);
});

test("the dashboard shows each app's latest deploy and links to its releases", async () => {
  const dash = (await s.get("localhost")).body;
  assert.match(dash, /href="\/a\/meta"/);
  assert.match(dash, /main@[0-9a-f]{7}\*?/);
  assert.match(dash, /claude-code/);
  assert.match(dash, /<meta name="viewport"/);

  const detail = await s.get("localhost", "/a/meta");
  assert.equal(detail.status, 200);
  assert.match(detail.body, /first try ✨/);
  assert.match(detail.body, /First page/);
  assert.equal((await s.get("localhost", "/a/nope")).status, 404);
});

test("hostile or oversized metadata is escaped and bounded, and cannot blank the dashboard", async () => {
  const dir = await s.fixture("hostile", { "index.html": "x" });
  const long = "é".repeat(5000);
  await deploy({ SLIPWAY_AGENT: "<script>alert(1)</script>" }, dir, "-m", long);
  const [release] = JSON.parse(await s.slipway("releases", "hostile", "--json"));
  assert.equal(release.message.length, 200);
  const dash = (await s.get("localhost")).body;
  assert.doesNotMatch(dash, /<script>alert/);
  assert.match(dash, /&#60;script&#62;alert/);

  // A release that rewrites its own metadata (an npm script could) cannot break the page.
  const releases = path.join(s.env.SLIPWAY_HOME!, "apps", "hostile", "releases");
  const [id] = await readdir(releases);
  await writeFile(path.join(releases, id, ".slipway-release.json"), JSON.stringify({ message: { x: 1 }, by: "someone-else" }));
  const after = await s.get("localhost");
  assert.equal(after.status, 200);
  assert.match(after.body, /hostile/);
  assert.equal(JSON.parse(await s.slipway("releases", "hostile", "--json"))[0].by, "owner");
});
