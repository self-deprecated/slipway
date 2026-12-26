import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cli, useServer } from "./helpers.ts";

// What happens to the process a new release replaces while it still has a response open.
const s = useServer();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const appFile = (name: string, ...rest: string[]) => path.join(s.env.SLIPWAY_HOME!, "apps", name, ...rest);

// POST /slow answers once the test creates DATA_DIR/go, with a file read from its release and one
// written to DATA_DIR just before.
const app = (version: string) => ({
  "slipway.json": JSON.stringify({ start: "exec node server.mjs" }),
  "asset.txt": `asset ${version}`,
  "server.mjs": `import http from "node:http"; import fs from "node:fs";
    const dir = process.env.DATA_DIR;
    fs.writeFileSync(dir + "/port-${version}", process.env.PORT);
    http.createServer((req, res) => {
      if (req.url !== "/slow") return res.end("${version}");
      const timer = setInterval(() => {
        if (!fs.existsSync(dir + "/go")) return;
        clearInterval(timer);
        fs.writeFileSync(dir + "/late", "${version}");
        res.end("${version} " + fs.readFileSync("asset.txt"));
      }, 50);
    }).listen(process.env.PORT, process.env.HOST);`,
});

// By port, not pid: in the sandbox, pids are those of its own namespace.
const listening = (port: number) =>
  new Promise<boolean>((r) => net.connect(port, "127.0.0.1", function (this: net.Socket) { this.end(); r(true); }).on("error", () => r(false)));

// Open /slow on an app; `finish` lets it answer.
async function openSlow(name: string) {
  const state = { done: false };
  const slow = s.request(`${name}.localhost`, "/slow", { method: "POST" }).then((r) => r.body, () => "cut off").finally(() => (state.done = true));
  await sleep(300);
  return { slow, state, finish: () => writeFile(appFile(name, "data", "go"), "") };
}

// Deploy v1, open /slow on it, and replace it with v2.
async function replaced(name: string) {
  await s.slipway("deploy", await s.fixture(`${name}-v1`, app("v1")), "--name", name);
  const port = Number(await readFile(appFile(name, "data", "port-v1"), "utf8"));
  const open = await openSlow(name);
  await s.slipway("deploy", await s.fixture(`${name}-v2`, app("v2")), "--name", name);
  return { ...open, port };
}

// Run a command that must wait for the open request, and let that finish a little later.
async function whileOpen(finish: () => Promise<void>, ...command: string[]) {
  const running = s.slipway(...command);
  await sleep(1500);
  await finish();
  await running;
}

test("a redeploy returns once the new release is live, and open responses still finish", async () => {
  const { slow, state, port, finish } = await replaced("swap");
  assert.equal(state.done, false, "deploy did not wait for the open response");
  assert.equal((await s.get("swap.localhost")).body, "v2");
  assert.equal(await listening(port), true);
  await finish();
  assert.equal(await slow, "v1 asset v1");
  for (let i = 0; i < 100 && (await listening(port)); i++) await sleep(50);
  assert.equal(await listening(port), false, "stopped once it had answered");
});

for (const [what, ...args] of [["restart"], ["env", "set", "KEY=value"], ["access", "owners"], ["rm"]]) {
  test(`${what} waits for the replaced process`, async () => {
    const name = `wait-${what}`;
    const { slow, port, finish } = await replaced(name);
    await whileOpen(finish, what, name, ...args);
    assert.equal(await listening(port), false);
    assert.equal(await slow, "v1 asset v1");
    if (what === "rm") assert.ok(!(await readdir(appFile("."))).includes(name));
  });
}

test("the next deploy waits for the replaced process before it snapshots the data", async () => {
  const { slow, port, finish } = await replaced("again");
  await whileOpen(finish, "deploy", await s.fixture("again-v3", app("v3")), "--name", "again");
  assert.equal(await listening(port), false);
  assert.equal(await slow, "v1 asset v1");
  const v2 = (await readdir(appFile("again", "snapshots"))).sort().at(-1)!;
  assert.equal(await readFile(appFile("again", "snapshots", v2, "late"), "utf8"), "v1");
});

test("rollback --with-data waits, so the replaced process cannot write to the restored data", async () => {
  const { slow, finish } = await replaced("back");
  const v2 = (await readdir(appFile("back", "releases"))).sort().at(-1)!;
  await whileOpen(finish, "rollback", "back", "--with-data");
  assert.equal(await slow, "v1 asset v1");
  assert.equal((await s.get("back.localhost")).body, "v1");
  assert.ok(!(await readdir(appFile("back", "data"))).includes("late"));
  assert.equal(await readFile(appFile("back", "snapshots", v2, "late"), "utf8"), "v1", "its last write is in the snapshot taken first");
});

test("a release is not pruned while its process still serves from it", async () => {
  for (let i = 1; i <= 5; i++) await s.slipway("deploy", await s.fixture(`old-v${i}`, app(`v${i}`)), "--name", "old");
  const v1 = (await readdir(appFile("old", "releases"))).sort()[0];
  await s.slipway("rollback", "old", v1);
  const { slow, finish } = await openSlow("old");
  await s.slipway("deploy", await s.fixture("old-v6", app("v6")), "--name", "old");
  await finish();
  assert.equal(await slow, "v1 asset v1");
  const releases = () => readdir(appFile("old", "releases"));
  for (let i = 0; i < 100 && (await releases()).includes(v1); i++) await sleep(50);
  assert.equal((await releases()).length, 5, "pruned afterwards");
});

test("a replaced process is stopped with the server, and after a crash of the server", async () => {
  const first = await replaced("quit");
  assert.equal(await listening(first.port), true);
  const start = Date.now();
  await s.stop();
  assert.ok(Date.now() - start < 25_000, "did not wait for the open response");
  assert.equal(await listening(first.port), false);
  assert.match(await first.slow, /^upstream error/);
  await s.start();

  const second = await replaced("crash");
  const server = s.server!;
  server.kill("SIGKILL");
  await new Promise((r) => server.once("exit", r));
  assert.equal(await listening(second.port), true, "still running");
  await s.start();
  await sleep(500);
  assert.equal(await listening(second.port), false);
});

test("the reply and the CLI say when the old release still has requests open", async () => {
  const name = "told";
  const deploy = async (version: string, ...args: string[]) =>
    promisify(execFile)(cli, ["deploy", await s.fixture(`${name}-${version}`, app(version)), "--name", name, ...args], { env: s.env });
  await deploy("v1");
  const [v1] = JSON.parse(await s.slipway("releases", name, "--json"));
  const first = await openSlow(name);
  assert.deepEqual(JSON.parse((await deploy("v2", "--json")).stdout).finishing, { release: v1.id, requests: 1 });
  await first.finish();
  await first.slow;

  const port = Number(await readFile(appFile(name, "data", "port-v2"), "utf8"));
  const quiet = await deploy("v3");
  assert.doesNotMatch(quiet.stderr, /finishing/);
  assert.equal(await listening(port), false, "with nothing open, the old process is gone when the deploy returns");

  await rm(appFile(name, "data", "go"));
  const second = await openSlow(name);
  const { stdout, stderr } = await deploy("v4");
  assert.match(stdout, /^deployed told [^\n]*\n$/, "stdout stays as it was");
  assert.match(stderr, /finishing 1 open request; .*DATA_DIR/);
  await second.finish();
  await second.slow;
});

// Endless responses, a slow POST, and an app that waits for them all (WebSockets too) when told to stop.
const endless = (version: string) => ({
  "slipway.json": JSON.stringify({ start: "exec node server.mjs" }),
  "server.mjs": `import http from "node:http"; import fs from "node:fs";
    fs.writeFileSync(process.env.DATA_DIR + "/port-${version}", process.env.PORT);
    const server = http.createServer((req, res) => {
      if (req.url === "/events") { res.writeHead(200, { "content-type": "text/event-stream" }); return setInterval(() => res.write("data: x\\n\\n"), 200); }
      if (req.url === "/poll") return;
      if (req.url === "/save") return setTimeout(() => { fs.writeFileSync(process.env.DATA_DIR + "/saved", "yes"); res.end("saved"); }, 7000);
      if (req.url === "/download") { let n = 0; const t = setInterval(() => { res.write("x"); if (++n === 14) { clearInterval(t); res.end(); } }, 500); return; }
      res.end("${version}");
    }).listen(process.env.PORT, process.env.HOST);
    server.on("upgrade", (req, socket) => socket.on("end", () => socket.end()).resume().write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n"));
    process.on("SIGTERM", () => server.close(() => { fs.writeFileSync(process.env.DATA_DIR + "/clean-${version}", ""); process.exit(); }));`,
});

// Open a request and resolve with a promise for its end.
const opened = (name: string, urlPath: string) =>
  new Promise<{ closed: Promise<void> }>((resolve, reject) => {
    const headers = { host: `${name}.localhost`, ...(urlPath === "/ws" && { connection: "Upgrade", upgrade: "websocket" }) };
    const req = http.get({ host: "127.0.0.1", port: s.port, path: urlPath, headers, agent: false }, (res) => {
      res.on("error", () => {}).resume();
      resolve({ closed: new Promise((r) => res.on("close", r)) });
    });
    req.on("upgrade", (_res, socket) => (socket.on("error", () => {}), resolve({ closed: new Promise((r) => socket.on("close", () => r())) })));
    req.on("error", reject);
  });

test("a rollback right after a deploy does not wait for event streams and WebSockets", async () => {
  await s.slipway("deploy", await s.fixture("undo-v1", endless("v1")), "--name", "undo");
  const events = await opened("undo", "/events");
  const socket = await opened("undo", "/ws");
  const port = Number(await readFile(appFile("undo", "data", "port-v1"), "utf8"));
  await s.slipway("deploy", await s.fixture("undo-v2", endless("v2")), "--name", "undo");
  assert.equal(await listening(port), true);
  const start = Date.now();
  await s.slipway("rollback", "undo");
  assert.ok(Date.now() - start < 30_000, `took ${Date.now() - start} ms`);
  assert.equal((await s.get("undo.localhost")).body, "v1");
  await Promise.all([events.closed, socket.closed]);
  assert.ok((await readdir(appFile("undo", "data"))).includes("clean-v1"), "v1 could shut down, rather than being killed after 15s");
});

test("a waiting deploy lets downloads and unanswered POSTs finish, and cuts silent GETs", async () => {
  await s.slipway("deploy", await s.fixture("fair-v1", endless("v1")), "--name", "fair");
  const save = s.request("fair.localhost", "/save", { method: "POST" });
  const download = s.get("fair.localhost", "/download");
  const poll = s.get("fair.localhost", "/poll");
  await sleep(300);
  await s.slipway("deploy", await s.fixture("fair-v2", endless("v2")), "--name", "fair");
  await s.slipway("deploy", await s.fixture("fair-v3", endless("v3")), "--name", "fair");
  assert.equal((await save).body, "saved");
  assert.equal(await readFile(appFile("fair", "data", "saved"), "utf8"), "yes");
  assert.equal((await download).body, "x".repeat(14));
  assert.equal((await poll).status, 502);
  assert.equal((await s.get("fair.localhost")).body, "v3");
});

test("stopping the server during a rollback --with-data puts the live release's data back", async () => {
  // v1 never starts on data it has marked, so the rollback is waiting for it when the server stops.
  const stuck = (version: string) => ({
    "slipway.json": JSON.stringify({ start: "exec node server.mjs" }),
    "server.mjs": `import http from "node:http"; import fs from "node:fs";
      const dir = process.env.DATA_DIR;
      if ("${version}" === "v1" && fs.existsSync(dir + "/mark")) { fs.writeFileSync(dir + "/stuck", ""); setInterval(() => {}, 1000); }
      else http.createServer((req, res) => { if (req.url === "/mark") fs.writeFileSync(dir + "/mark", ""); res.end("${version}"); }).listen(process.env.PORT, process.env.HOST);
      if ("${version}" === "v2") { fs.rmSync(dir + "/mark", { force: true }); fs.writeFileSync(dir + "/v2", "yes"); }`,
  });
  await s.slipway("deploy", await s.fixture("half-v1", stuck("v1")), "--name", "half");
  await s.get("half.localhost", "/mark");
  await s.slipway("deploy", await s.fixture("half-v2", stuck("v2")), "--name", "half");
  const rollback = s.slipway("rollback", "half", "--with-data").then(() => "done", () => "failed");
  const data = () => readdir(appFile("half", "data")).catch((): string[] => []);
  for (let i = 0; i < 400 && !(await data()).includes("stuck"); i++) await sleep(50);
  assert.ok((await data()).includes("stuck"), "v1 is starting on its old data");
  const visit = s.get("half.localhost").catch(() => {});
  await sleep(1500);
  assert.ok(!(await data()).includes("v2"), "a request meanwhile does not start v2 on that data");
  await s.stop();
  assert.equal(await rollback, "failed");
  await visit;
  assert.deepEqual(await data(), ["v2"]);
  await s.start();
  assert.equal((await s.get("half.localhost")).body, "v2");
});

test("requests do not start an app that is being removed", async () => {
  // It takes a second to stop, and keeps writing new files while it runs.
  const dir = await s.fixture("gone-v1", {
    "slipway.json": JSON.stringify({ start: "exec node server.mjs" }),
    "server.mjs": `import http from "node:http"; import fs from "node:fs";
      let n = 0;
      setInterval(() => { try { fs.mkdirSync(process.env.DATA_DIR, { recursive: true }); fs.writeFileSync(process.env.DATA_DIR + "/" + process.pid + "-" + n++, ""); } catch {} }, 1);
      process.on("SIGTERM", () => setTimeout(() => process.exit(), 1000));
      http.createServer((req, res) => res.end("up")).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", dir, "--name", "gone");
  let on = true;
  const visits = (async () => {
    while (on) await s.get("gone.localhost").catch(() => {});
  })();
  await s.slipway("rm", "gone").finally(() => (on = false));
  await visits;
  assert.equal((await s.get("gone.localhost")).status, 404);
  assert.ok(!(await readdir(appFile("."))).includes("gone"));
});
