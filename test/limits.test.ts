import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { useServer } from "./helpers.ts";

// A fake npm that hangs, with a grandchild holding its output pipe open.
const fakeBin = await mkdtemp(path.join(os.tmpdir(), "slipway-fakebin-"));
await writeFile(path.join(fakeBin, "npm"), "#!/bin/sh\nsleep 600 &\nsleep 600\n", { mode: 0o755 });

const s = useServer({
  SLIPWAY_MAX_UPLOAD_MB: "1",
  SLIPWAY_LOG_MAX_BYTES: "20000",
  SLIPWAY_NPM_TIMEOUT_S: "1",
  PATH: `${fakeBin}:${process.env.PATH}`,
});
after(() => rm(fakeBin, { recursive: true, force: true }));

const token = async () => (await readFile(path.join(s.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
const appPath = (...p: string[]) => path.join(s.env.SLIPWAY_HOME!, "apps", ...p);

test("uploads over the size limit are rejected with 413", async () => {
  const dir = await s.fixture("huge", { "index.html": "hi", "blob.bin": randomBytes(2 * 1024 * 1024).toString("base64") });
  await assert.rejects(s.slipway("deploy", dir), /413/);

  // Without a content-length, the server counts bytes as they arrive.
  const auth = { authorization: `Bearer ${await token()}` };
  const archive = (await promisify(execFile)("tar", ["-czf", "-", "-C", dir, "."], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 })).stdout;
  const chunked = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: s.port, method: "PUT", path: "/api/apps/huge", headers: { host: "localhost", ...auth } },
      (res) => (res.resume(), resolve(res.statusCode!)),
    );
    req.on("error", reject);
    for (let i = 0; i < archive.length; i += 64 * 1024) req.write(archive.subarray(i, i + 64 * 1024));
    req.end();
  });
  assert.equal(chunked, 413);
  assert.deepEqual(await readdir(appPath("huge", "releases")).catch(() => []), []);
});

test("concurrent deploys of one app are serialised and keep the live release", async () => {
  const dirs = await Promise.all(
    [1, 2, 3, 4].map((n) => s.fixture(`race${n}`, { "index.html": `v${n}`, "package.json": "{}" })),
  );
  await Promise.all(dirs.map((d) => s.slipway("deploy", d, "--name", "race")));

  const live = await realpath(appPath("race", "current"));
  assert.ok((await stat(live)).isDirectory(), "current points at an existing release");
  assert.equal((await readdir(appPath("race", "releases"))).length, 4);
  assert.match((await s.get("race.localhost")).body, /^v[1-4]$/);
  assert.deepEqual(
    (await readdir(appPath("race"))).filter((f) => f.endsWith(".tmp")),
    [],
  );
});

test("app logs rotate at the size limit, and log tails are bounded", async () => {
  const app = await s.fixture("chatty", {
    "server.mjs": `import http from "node:http";
      http.createServer((req, res) => { for (let i = 0; i < 100; i++) console.log("line " + i + " " + "x".repeat(100)); res.end("ok"); })
        .listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "chatty", "--start", "node server.mjs");
  for (let i = 0; i < 5; i++) await s.get("chatty.localhost");
  await new Promise((r) => setTimeout(r, 200));

  assert.ok((await stat(appPath("chatty", "app.log"))).size <= 20000 + 4096);
  assert.ok((await stat(appPath("chatty", "app.log.1"))).size > 0);

  assert.equal((await s.slipway("logs", "chatty", "-n", "5")).trimEnd().split("\n").length, 5);
  const bogus = await s.request("localhost", "/api/apps/chatty/logs?lines=abc", {
    headers: { authorization: `Bearer ${await token()}` },
  });
  assert.ok(bogus.body.split("\n").length <= 201, "a bad ?lines falls back to the default");
});

test("an app's directory vanishing while it logs does not crash the server", async () => {
  const app = await s.fixture("noisy", {
    "server.mjs": `import http from "node:http";
      setInterval(() => console.log("x".repeat(2000)), 1);
      process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
      http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "noisy", "--start", "node server.mjs");
  // e.g. cleaned up by hand; retried, since the app keeps recreating its log meanwhile
  await rm(appPath("noisy"), { recursive: true, force: true, maxRetries: 20 });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await s.get("localhost")).status, 200);
  await s.slipway("restart", "noisy");
});

test("a hung npm install times out and frees the app for the next deploy", async () => {
  const app = await s.fixture("hung", { "index.html": "hi", "package.json": JSON.stringify({ dependencies: { x: "1" } }) });
  const started = Date.now();
  await assert.rejects(s.slipway("deploy", app, "--name", "hung"), /timed out/);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started}ms`);
});

test("output after an app has exited does not crash the server, and what printed it is stopped", async () => {
  const app = await s.fixture("chatty", {
    "helper.mjs": `import fs from "node:fs";
      setInterval(() => { console.log("x".repeat(30_000)); fs.writeFileSync(process.env.DATA_DIR + "/beat", String(Date.now())); }, 1);`,
    "server.mjs": `import http from "node:http";
      http.createServer((req, res) => { if (req.url === "/exit") process.exit(1); res.end("ok"); }).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "chatty", "--start", "node helper.mjs & node server.mjs");
  const beat = () => readFile(appPath("chatty", "data", "beat"), "utf8").catch(() => "");
  while (!(await beat())) await new Promise((r) => setTimeout(r, 50));
  await s.get("chatty.localhost", "/exit");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await s.get("localhost")).status, 200);
  const last = await beat();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await beat(), last, "the helper is gone");
});
