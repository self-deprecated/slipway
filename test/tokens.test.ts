import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cli, useServer } from "./helpers.ts";

const s = useServer();

// Run the CLI as another machine would: no local state, a given token (or a login config).
async function remote(env: Record<string, string>, ...args: string[]) {
  const home = path.join(s.tmp, "remote");
  await mkdir(home, { recursive: true });
  const base = { PATH: process.env.PATH!, SLIPWAY_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "config") };
  return (await promisify(execFile)(cli, args, { env: { ...base, SLIPWAY_URL: `http://127.0.0.1:${s.port}`, ...env } })).stdout;
}

test("named tokens are shown once, stored hashed, and can be revoked", async () => {
  const token = (await s.slipway("token", "create", "agent")).trim().split("\n").at(-1)!;
  assert.match(token, /^slw_[A-Za-z0-9_-]{20,}$/);
  assert.doesNotMatch(await readFile(path.join(s.env.SLIPWAY_HOME!, "tokens.json"), "utf8"), new RegExp(token));
  assert.match(await s.slipway("token", "list"), /agent/);
  assert.doesNotMatch(await s.slipway("token", "list"), new RegExp(token));

  const site = await s.fixture("by-agent", { "index.html": "agent" });
  await remote({ SLIPWAY_TOKEN: token }, "deploy", site, "--name", "by-agent");
  await assert.rejects(remote({ SLIPWAY_TOKEN: token }, "token", "create", "sneaky"), /403/);

  await s.slipway("token", "revoke", "agent");
  await assert.rejects(remote({ SLIPWAY_TOKEN: token }, "list"), /401/);
});

test("a token limited to a name pattern can only touch matching apps", async () => {
  const token = (await s.slipway("token", "create", "scoped", "--apps", "scoped-*")).trim().split("\n").at(-1)!;
  const site = await s.fixture("scoped", { "index.html": "x" });
  await remote({ SLIPWAY_TOKEN: token }, "deploy", site, "--name", "scoped-one");
  await assert.rejects(remote({ SLIPWAY_TOKEN: token }, "deploy", site, "--name", "other"), /403/);
  await assert.rejects(remote({ SLIPWAY_TOKEN: token }, "logs", "by-agent"), /403/);
});

test("tokens can only use apps they created", async () => {
  const token = (await s.slipway("token", "create", "tidy")).trim().split("\n").at(-1)!;
  const site = await s.fixture("tidy", { "index.html": "x" });
  await s.slipway("deploy", site, "--name", "owners-app");
  await remote({ SLIPWAY_TOKEN: token }, "deploy", site, "--name", "tidy-app");
  for (const args of [
    ["rm", "owners-app"],
    ["deploy", site, "--name", "owners-app"],
    ["logs", "owners-app"],
    ["env", "owners-app", "set", "X=1"],
    ["env", "owners-app"],
    ["rollback", "owners-app"],
    ["restart", "owners-app"],
  ]) {
    await assert.rejects(remote({ SLIPWAY_TOKEN: token }, ...args), /403/, args.join(" "));
  }
  const listed = JSON.parse(await remote({ SLIPWAY_TOKEN: token }, "list", "--json")).map((a: { name: string }) => a.name);
  assert.deepEqual(listed, ["tidy-app"]);
  await remote({ SLIPWAY_TOKEN: token }, "rm", "tidy-app");

  // A new token with a revoked token's name does not inherit its apps.
  await remote({ SLIPWAY_TOKEN: token }, "deploy", site, "--name", "tidy-again");
  await s.slipway("token", "revoke", "tidy");
  const again = (await s.slipway("token", "create", "tidy")).trim().split("\n").at(-1)!;
  await assert.rejects(remote({ SLIPWAY_TOKEN: again }, "rm", "tidy-again"), /403/);
});

test("login stores the URL and token for later commands, and doctor checks them", async () => {
  const token = (await s.slipway("token", "create", "laptop")).trim().split("\n").at(-1)!;
  const home = path.join(s.tmp, "laptop");
  const env = { PATH: process.env.PATH!, SLIPWAY_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "config") };
  const login = promisify(execFile)(cli, ["login", `http://127.0.0.1:${s.port}`], { env });
  login.child.stdin!.end(token + "\n");
  assert.match((await login).stdout, /logged in to http:\/\/127\.0\.0\.1:\d+ as laptop/);

  const config = await readFile(path.join(home, "config", "slipway", "config.json"), "utf8");
  assert.equal((await stat(path.join(home, "config", "slipway", "config.json"))).mode & 0o777, 0o600);
  assert.match(config, /"token": "slw_/);
  // Works without SLIPWAY_TOKEN; this token sees none of the other tokens' apps.
  assert.match((await promisify(execFile)(cli, ["list"], { env })).stdout, /no apps deployed/);

  const doctor = (await promisify(execFile)(cli, ["doctor"], { env })).stdout;
  assert.match(doctor, /✓ .*reachable/);
  assert.match(doctor, /✓ token "laptop"/);
  assert.match(doctor, /✓ server \d+\.\d+\.\d+/);

  await assert.rejects(
    promisify(execFile)(cli, ["doctor"], { env: { ...env, SLIPWAY_TOKEN: "slw_wrong" } }),
    (err: { stdout: string }) => /✗ token/.test(err.stdout),
  );
});

test("a saved login token is only sent to the server it was saved for", async () => {
  const token = (await s.slipway("token", "create", "pinned")).trim().split("\n").at(-1)!;
  const home = path.join(s.tmp, "pinned");
  const env = { PATH: process.env.PATH!, SLIPWAY_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "config") };
  const login = promisify(execFile)(cli, ["login", `http://127.0.0.1:${s.port}`], { env });
  login.child.stdin!.end(token + "\n");
  await login;
  await assert.rejects(
    promisify(execFile)(cli, ["list"], { env: { ...env, SLIPWAY_URL: "http://127.0.0.1:1" } }),
    /no token/,
  );
});

test("concurrent token creation keeps every token", async () => {
  await Promise.all(["c1", "c2", "c3", "c4"].map((n) => s.slipway("token", "create", n)));
  const listed = await s.slipway("token", "list");
  for (const n of ["c1", "c2", "c3", "c4"]) assert.match(listed, new RegExp(`^${n} `, "m"));
});
