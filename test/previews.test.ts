import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { useServer } from "./helpers.ts";

const s = useServer({ SLIPWAY_SWEEP_SECONDS: "1" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (dir: string, ...args: string[]) =>
  promisify(execFile)("git", args, {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
const app = async (name: string) =>
  JSON.parse(await s.slipway("list", "--json")).find((a: { name: string }) => a.name === name);

async function repo(dir: string, branch: string) {
  const path = await s.fixture(dir, { "index.html": branch });
  await git(path, "init", "-q", "-b", branch);
  await git(path, "add", ".");
  await git(path, "commit", "-q", "-m", "x");
  return path;
}

test("--preview deploys the branch as <app>--<branch>, expiring in a week", async () => {
  const dir = await repo("habits", "fix/Streak-Calc");
  const out = await s.slipway("deploy", dir, "--preview");
  assert.match(out, /deployed habits--fix-streak-calc \(static\) → http:\/\/habits--fix-streak-calc\.localhost:\d+ \(expires in 7d\)/);
  const preview = await app("habits--fix-streak-calc");
  const days = (Date.parse(preview.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 6.9 && days <= 7, String(days));
});

test("long branch names still make a valid hostname", async () => {
  const dir = await repo("very-long-application-name-here", `feature/${"x".repeat(80)}`);
  const out = await s.slipway("deploy", dir, "--preview");
  const name = /deployed (\S+)/.exec(out)![1];
  assert.ok(name.length <= 63, name);
  assert.match(name, /^very-long-application-name-here--feature-x+-[0-9a-f]{4}$/);
});

test("--preview needs a git branch", async () => {
  await assert.rejects(s.slipway("deploy", await s.fixture("nobranch", { "index.html": "x" }), "--preview"), /git branch/);
});

test("apps past their --ttl are removed, unless pinned", async () => {
  await s.slipway("deploy", await s.fixture("brief", { "index.html": "x" }), "--ttl", "2s");
  await s.slipway("deploy", await s.fixture("kept", { "index.html": "x" }), "--ttl", "2s");
  await s.slipway("pin", "kept");
  assert.equal((await app("kept")).expiresAt, undefined);
  for (const deadline = Date.now() + 8000; (await app("brief")) && Date.now() < deadline; ) await sleep(250);
  assert.equal(await app("brief"), undefined);
  assert.equal((await s.get("brief.localhost")).status, 404);
  assert.ok(await app("kept"));
});

test("a bad --ttl is refused", async () => {
  await assert.rejects(s.slipway("deploy", await s.fixture("badttl", { "index.html": "x" }), "--ttl", "soon"), /--ttl/);
});

test("--preview names a jj repository's preview after its bookmark", async () => {
  const dir = await s.fixture("jjapp", { "index.html": "jj" });
  const jj = (...args: string[]) =>
    promisify(execFile)("jj", args, { cwd: dir, env: { ...process.env, JJ_USER: "t", JJ_EMAIL: "t@t", JJ_CONFIG: "/dev/null" } });
  await jj("git", "init", "--colocate", "--quiet");
  await jj("commit", "-m", "x", "--quiet");
  await jj("bookmark", "create", "feat/jj-thing", "-r", "@-", "--quiet");
  assert.match(await s.slipway("deploy", dir, "--preview"), /deployed jjapp--feat-jj-thing /);
});

test("a redeploy without --ttl keeps, and reports, the app's expiry", async () => {
  const dir = await s.fixture("keeps", { "index.html": "x" });
  await s.slipway("deploy", dir, "--ttl", "3d");
  assert.match(await s.slipway("deploy", dir), /\(expires in 3d\)/);
  assert.match(await s.slipway("list"), /keeps .* expires in 3d/);
});

test("out-of-range TTLs and branch names with nothing to slug are refused", async () => {
  await assert.rejects(s.slipway("deploy", await s.fixture("forever", { "index.html": "x" }), "--ttl", "400d"), /400: .*ttl/i);
  const dir = await repo("odd", "x");
  await git(dir, "checkout", "-q", "-b", "___");
  await assert.rejects(s.slipway("deploy", dir, "--preview"), /branch "___"/);
});
