import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { useServer } from "./helpers.ts";

const sandboxed = (() => {
  try {
    execFileSync("systemd-run", ["--user", "--quiet", "--wait", "--collect", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const s = useServer({ SLIPWAY_SANDBOX: sandboxed ? "systemd" : "none" });

const app = {
  "slipway.json": JSON.stringify({ start: "node server.mjs" }),
  "server.mjs": `import http from "node:http";
    http.createServer((req, res) => {
      if (req.url === "/") return res.end("ok");
      res.end(JSON.stringify({ API_KEY: process.env.API_KEY ?? null, TRICKY: process.env.TRICKY ?? null }));
    }).listen(process.env.PORT, process.env.HOST);`,
};
const seen = async (name: string) => JSON.parse((await s.get(`${name}.localhost`, "/env")).body);

// Every process command line on the machine, to check secrets never appear in one.
async function commandLines() {
  const lines: string[] = [];
  for (const pid of (await readdir("/proc")).filter((p) => /^\d+$/.test(p))) {
    lines.push(await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""));
  }
  return lines.join("\n");
}

test("app secrets reach the app, survive redeploys and are never shown", async () => {
  const tricky = `quote" back\\slash $HOME \${PATH} 'single' =eq % # %h trailing\\`;
  await s.slipway("deploy", await s.fixture("sec", app), "--name", "sec");
  await s.slipway("env", "sec", "set", "API_KEY=sk-test-123", `TRICKY=${tricky}`);

  assert.deepEqual(await seen("sec"), { API_KEY: "sk-test-123", TRICKY: tricky });
  assert.doesNotMatch(await commandLines(), /sk-test-123/);

  const listed = await s.slipway("env", "sec");
  assert.match(listed, /API_KEY/);
  assert.doesNotMatch(listed, /sk-test-123/);

  await s.slipway("deploy", await s.fixture("sec2", app), "--name", "sec");
  assert.equal((await seen("sec")).API_KEY, "sk-test-123");

  await s.slipway("env", "sec", "unset", "API_KEY");
  assert.equal((await seen("sec")).API_KEY, null);
});

test("secrets can be loaded from a .env file and are stored privately", async () => {
  await s.slipway("deploy", await s.fixture("dotenv", app), "--name", "dotenv");
  const file = path.join(s.tmp, "prod.env");
  await writeFile(file, `# comment\nAPI_KEY="from-file"\n\nTRICKY=plain value\n`);
  await s.slipway("env", "dotenv", "set", "--file", file);
  assert.deepEqual(await seen("dotenv"), { API_KEY: "from-file", TRICKY: "plain value" });

  const stored = await stat(path.join(s.env.SLIPWAY_HOME!, "apps", "dotenv", "env.json"));
  assert.equal(stored.mode & 0o777, 0o600);
});

test("bad secret names are rejected", async () => {
  await assert.rejects(s.slipway("env", "dotenv", "set", "1BAD=x"), /invalid name/);
  await assert.rejects(s.slipway("env", "dotenv", "set", "PORT=1"), /reserved/);
});

test("malformed secret updates are rejected, not a server error", async () => {
  const token = (await readFile(path.join(s.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
  for (const body of ["null", "[]", '{"set": []}', '{"unset": "ABC"}', '{"set": {"__proto__": "x"}}']) {
    const res = await s.request("localhost", "/api/apps/dotenv/env", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
    });
    assert.equal(res.status, 400, body);
  }
});
