import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { useServer } from "./helpers.ts";

const s = useServer();

const token = async () => (await readFile(path.join(s.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
const alive = async () => assert.equal((await s.get("localhost")).status, 200);

// A process app that waits `delay` ms before listening, and has a few test routes.
const slowApp = (delay: number) => ({
  "server.mjs": `import http from "node:http"; import fs from "node:fs";
    fs.writeFileSync(process.env.DATA_DIR + "/port", process.env.PORT);
    let open = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/headers") return res.end(JSON.stringify(req.headers));
      if (req.url === "/die") { res.writeHead(200, { "content-length": "100" }); res.write("partial"); setTimeout(() => process.exit(1), 50); return; }
      if (req.url === "/stream") { open++; res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: hi\\n\\n"); req.on("close", () => open--); return; }
      if (req.url === "/open") return res.end(String(open));
      res.end("pid " + process.pid);
    });
    setTimeout(() => srv.listen(process.env.PORT, process.env.HOST), ${delay});`,
});

test("a client resetting a WebSocket during a cold start does not crash the server", async () => {
  await s.slipway("deploy", await s.fixture("slowws", slowApp(0)), "--name", "slowws", "--start", "node server.mjs");
  await s.slipway("restart", "slowws");
  const sock = net.connect(s.port, "127.0.0.1", () => {
    sock.write(
      `GET / HTTP/1.1\r\nHost: slowws.localhost:${s.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    sock.resetAndDestroy();
  });
  sock.on("error", () => {});
  await sleep(500);
  await alive();
});

test("a bad upload fails the deploy without crashing the server or leaving a release", async () => {
  const res = await s.request("localhost", "/api/apps/garbage", {
    method: "PUT",
    headers: { authorization: `Bearer ${await token()}` },
    body: Buffer.alloc(4 * 1024 * 1024, "not gzip"),
  });
  assert.ok(res.status >= 400, `status ${res.status}`);
  await alive();
  assert.deepEqual(await readdir(path.join(s.env.SLIPWAY_HOME!, "apps", "garbage", "releases")).catch(() => []), []);
});

test("an aborted upload ends the deploy and cleans up its release", async () => {
  const req = http.request({
    host: "127.0.0.1",
    port: s.port,
    method: "PUT",
    path: "/api/apps/aborted",
    headers: { host: "localhost", authorization: `Bearer ${await token()}`, "content-length": String(10 * 1024 * 1024) },
  });
  req.on("error", () => {});
  req.write(Buffer.alloc(64 * 1024));
  await sleep(200);
  req.destroy();
  await sleep(500);
  await alive();
  assert.deepEqual(await readdir(path.join(s.env.SLIPWAY_HOME!, "apps", "aborted", "releases")).catch(() => []), []);
});

test("restarting an app while it starts fails in-flight requests fast and keeps the new process", async () => {
  await s.slipway("deploy", await s.fixture("slow", slowApp(1000)), "--name", "slow", "--start", "node server.mjs");
  await s.slipway("restart", "slow");
  const started = Date.now();
  const first = s.get("slow.localhost"); // starts process A
  await sleep(300);
  await s.slipway("restart", "slow"); // kills A while it is still starting
  const second = await s.get("slow.localhost"); // starts process B
  assert.equal(second.status, 200);
  await first;
  assert.ok(Date.now() - started < 5000, "the request to the killed process should not wait for the start timeout");
  // B must still be the one serving once A's start attempt has been given up.
  await sleep(500);
  assert.equal((await s.get("slow.localhost")).body, second.body);
});

test("a response cut off by the app ends the client's request", async () => {
  await s.slipway("deploy", await s.fixture("dies", slowApp(0)), "--name", "dies", "--start", "node server.mjs");
  const outcome = await Promise.race([
    s.get("dies.localhost", "/die").then(
      () => "ended",
      () => "ended",
    ),
    sleep(3000).then(() => "hung"),
  ]);
  assert.equal(outcome, "ended");
  await alive();
});

test("a client disconnect is passed on to the app", async () => {
  await s.slipway("deploy", await s.fixture("sse", slowApp(0)), "--name", "sse", "--start", "node server.mjs");
  const req = http.get({ host: "127.0.0.1", port: s.port, path: "/stream", headers: { host: `sse.localhost:${s.port}` } });
  req.on("error", () => {});
  await new Promise((r) => req.on("response", r));
  assert.equal((await s.get("sse.localhost", "/open")).body, "1");
  req.destroy();
  await sleep(300);
  assert.equal((await s.get("sse.localhost", "/open")).body, "0");
});

test("proxied requests carry X-Forwarded headers and no hop-by-hop headers", async () => {
  await s.slipway("deploy", await s.fixture("echo", slowApp(0)), "--name", "echo", "--start", "node server.mjs");
  const headers = JSON.parse(
    (await s.get("echo.localhost", "/headers", { connection: "keep-alive, x-secret", "x-secret": "1", "keep-alive": "timeout=5" }))
      .body,
  );
  assert.equal(headers["x-forwarded-host"], `echo.localhost:${s.port}`);
  assert.equal(headers["x-forwarded-proto"], "http");
  assert.equal(headers["x-forwarded-for"], "127.0.0.1");
  assert.equal(headers["x-secret"], undefined);
  assert.equal(headers["keep-alive"], undefined);
  // A TLS proxy in front has already set these; keep its values.
  const proxied = JSON.parse(
    (await s.get("echo.localhost", "/headers", { "x-forwarded-proto": "https", "x-forwarded-for": "100.64.0.1" })).body,
  );
  assert.equal(proxied["x-forwarded-proto"], "https");
  assert.equal(proxied["x-forwarded-for"], "100.64.0.1");
});

test("a malformed URL on a static app is a 400", async () => {
  await s.slipway("deploy", await s.fixture("plain", { "index.html": "hi" }), "--name", "plain");
  assert.equal((await s.get("plain.localhost", "/%E0%A4%A")).status, 400);
});

test("apps left running by a killed server are stopped when it starts again", async () => {
  await s.slipway("deploy", await s.fixture("orphan", slowApp(0)), "--name", "orphan", "--start", "node server.mjs");
  // The app's port, not its pid: in the sandbox, pids are those of its own namespace.
  const port = Number(await readFile(path.join(s.env.SLIPWAY_HOME!, "apps", "orphan", "data", "port"), "utf8"));
  const listening = () =>
    new Promise((r) => net.connect(port, "127.0.0.1", function (this: net.Socket) { this.end(); r(true); }).on("error", () => r(false)));
  const server = s.server!;
  server.kill("SIGKILL");
  await new Promise((r) => server.once("exit", r));
  assert.equal(await listening(), true, "still running");
  await s.start();
  await sleep(500);
  assert.equal(await listening(), false);
});

test("apps started through a shell still get time to shut down gracefully", async () => {
  const app = await s.fixture("graceful", {
    "server.mjs": `import http from "node:http"; import fs from "node:fs";
      const srv = http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);
      process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(process.env.DATA_DIR + "/clean", "1"); process.exit(0); }, 300));`,
  });
  // `; true` keeps sh as the parent instead of exec'ing node.
  await s.slipway("deploy", app, "--name", "graceful", "--start", "node server.mjs; true");
  await s.slipway("restart", "graceful");
  assert.equal(await readFile(path.join(s.env.SLIPWAY_HOME!, "apps", "graceful", "data", "clean"), "utf8"), "1");
});
