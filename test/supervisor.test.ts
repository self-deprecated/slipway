import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { nextBackoff } from "../src/server.ts";
import { cli, useServer } from "./helpers.ts";

const s = useServer();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const status = async (name: string) =>
  JSON.parse(await s.slipway("list", "--json")).find((a: { name: string }) => a.name === name)?.status;
const starts = async (name: string) => (await s.slipway("logs", name, "-n", "1000")).match(/starting:/g)?.length ?? 0;

test("an app that keeps crashing is backed off instead of restarted on every request", async () => {
  const app = await s.fixture("crashy", {
    "slipway.json": JSON.stringify({ start: "node server.mjs" }),
    "server.mjs": `import http from "node:http";
      http.createServer((req, res) => res.end("up")).listen(process.env.PORT, process.env.HOST);
      setTimeout(() => { console.log("boom"); process.exit(1); }, 300);`,
  });
  await s.slipway("deploy", app, "--name", "crashy");
  for (let i = 0; i < 3; i++) {
    await sleep(400);
    await s.get("crashy.localhost"); // starts it again
  }
  await sleep(400);
  const before = await starts("crashy");
  const res = await s.get("crashy.localhost");
  assert.equal(res.status, 503);
  assert.match(res.body, /keeps crashing[\s\S]*boom/);
  assert.equal(await starts("crashy"), before, "no new start while backed off");
  assert.equal(await status("crashy"), "crashed");

  await s.slipway("restart", "crashy"); // clears the back-off
  assert.equal((await s.get("crashy.localhost")).body, "up");
});

test("list shows whether a process app is running or idle", async () => {
  const app = await s.fixture("steady", {
    "slipway.json": JSON.stringify({ start: "node server.mjs" }),
    "server.mjs": `import http from "node:http"; http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "steady");
  assert.equal(await status("steady"), "running");
  await s.slipway("restart", "steady");
  assert.equal(await status("steady"), "idle");
  await s.slipway("deploy", await s.fixture("plain", { "index.html": "x" }), "--name", "plain");
  assert.equal(await status("plain"), undefined);
});

test("apps get 15 seconds to shut down", async () => {
  const app = await s.fixture("slowstop", {
    "slipway.json": JSON.stringify({ start: "node server.mjs" }),
    "server.mjs": `import http from "node:http"; import fs from "node:fs";
      http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);
      process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(process.env.DATA_DIR + "/clean", "1"); process.exit(0); }, 6000));`,
  });
  await s.slipway("deploy", app, "--name", "slowstop");
  await s.slipway("restart", "slowstop");
  assert.equal(await readFile(path.join(s.env.SLIPWAY_HOME!, "apps", "slowstop", "data", "clean"), "utf8"), "1");
});

test("logs -f follows the app log", async () => {
  const app = await s.fixture("talker", {
    "slipway.json": JSON.stringify({ start: "node server.mjs" }),
    "server.mjs": `import http from "node:http";
      http.createServer((req, res) => { console.log("hit " + req.url); res.end("ok"); }).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "talker");
  const follow = spawn(cli, ["logs", "talker", "-f"], { env: s.env });
  let out = "";
  follow.stdout.on("data", (d) => (out += d));
  await sleep(500);
  await s.get("talker.localhost", "/one");
  await s.get("talker.localhost", "/two");
  const deadline = Date.now() + 5000;
  while (!out.includes("hit /two") && Date.now() < deadline) await sleep(100);
  follow.kill();
  assert.match(out, /starting:[\s\S]*hit \/one[\s\S]*hit \/two/);
});

test("an app with idleMinutes is stopped when idle and started again on demand", async () => {
  const app = await s.fixture("sleepy", {
    "slipway.json": JSON.stringify({ start: "node server.mjs", idleMinutes: 0.02 }), // 1.2s
    "server.mjs": `import http from "node:http"; const id = Math.random(); http.createServer((req, res) => res.end("awake " + id)).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "sleepy");
  const first = (await s.get("sleepy.localhost")).body;
  assert.equal(await status("sleepy"), "running");
  await sleep(2000);
  assert.equal(await status("sleepy"), "idle");
  const second = (await s.get("sleepy.localhost")).body;
  assert.match(second, /^awake /);
  assert.notEqual(second, first, "a new process");
});

test("back-off keeps escalating while an app keeps crashing right after each back-off", () => {
  let state = { times: [] as number[], until: 0 };
  let now = 0;
  const waits: number[] = [];
  for (let i = 0; i < 12; i++) {
    state = nextBackoff(state, now);
    if (state.until > now) {
      waits.push(state.until - now);
      now = state.until; // crashes again as soon as it is allowed to start
    } else now += 1000;
  }
  assert.deepEqual(waits.slice(0, 6), [5000, 10000, 20000, 40000, 80000, 160000]);
  assert.equal(Math.max(...waits), 300_000);
});

test("a client that gives up during a cold start does not keep an idle app awake", async () => {
  const app = await s.fixture("impatient", {
    "slipway.json": JSON.stringify({ start: "node server.mjs", idleMinutes: 0.02 }),
    "server.mjs": `import http from "node:http";
      const srv = http.createServer((req, res) => res.end("ok"));
      setTimeout(() => srv.listen(process.env.PORT, process.env.HOST), 800);`,
  });
  await s.slipway("deploy", app, "--name", "impatient");
  await s.slipway("restart", "impatient");
  // Abandon the request while the (slow) lazy start is still under way.
  const req = (await import("node:http")).get({ host: "127.0.0.1", port: s.port, headers: { host: `impatient.localhost:${s.port}` } });
  req.on("error", () => {});
  await sleep(100);
  req.destroy();
  await sleep(3000);
  assert.equal(await status("impatient"), "idle");
});
