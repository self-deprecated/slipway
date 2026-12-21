import assert from "node:assert/strict";
import { test } from "node:test";
import { useServer } from "./helpers.ts";

const s = useServer();

test("static deploy is served by hostname, with SPA fallback", async () => {
  const site = await s.fixture("mockup/dist", { "index.html": "<h1>hello</h1>", "assets/app.js": "console.log(1)" });

  const out = await s.slipway("deploy", site);
  assert.match(out, new RegExp(`deployed mockup \\(static\\) → http://mockup\\.localhost:${s.port}`));

  assert.equal((await s.get("mockup.localhost")).body, "<h1>hello</h1>");
  const js = await s.get("mockup.localhost", "/assets/app.js");
  assert.equal(js.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal((await s.get("mockup.localhost", "/some/route", { accept: "text/html" })).body, "<h1>hello</h1>");
  assert.equal((await s.get("mockup.localhost", "/missing.png")).status, 404);
  assert.equal((await s.get("mockup.localhost", "/../../token")).status, 404);
});

test("process deploy runs the start command and proxies to $PORT", async () => {
  const app = await s.fixture("api", {
    "server.mjs": `import http from "node:http"; import fs from "node:fs";
     http.createServer((req, res) => {
       if (req.url === "/") return res.end("ok"); // the deploy's health check
       const n = Number(fs.existsSync(process.env.DATA_DIR + "/n") ? fs.readFileSync(process.env.DATA_DIR + "/n", "utf8") : 0) + 1;
       fs.writeFileSync(process.env.DATA_DIR + "/n", String(n));
       res.end(req.url + " " + n);
     }).listen(process.env.PORT, process.env.HOST);`,
  });
  const out = await s.slipway("deploy", app, "--name", "counter", "--start", "node server.mjs");
  assert.match(out, /deployed counter \(process\)/);
  assert.equal((await s.get("counter.localhost", "/x")).body, "/x 1");

  // Redeploy restarts the process but keeps DATA_DIR.
  await s.slipway("deploy", app, "--name", "counter", "--start", "node server.mjs");
  assert.equal((await s.get("counter.localhost", "/y")).body, "/y 2");
  assert.equal((await s.slipway("logs", "counter")).match(/starting: node server\.mjs/g)?.length, 2);

  // After a restart, concurrent requests share a single process start.
  await s.slipway("restart", "counter");
  await Promise.all(Array.from({ length: 5 }, () => s.get("counter.localhost", "/z")));
  assert.equal((await s.slipway("logs", "counter")).match(/starting: node server\.mjs/g)?.length, 3);
});

test("a start command that never listens fails the deploy with logs", async () => {
  const app = await s.fixture("broken", { "slipway.json": JSON.stringify({ start: "echo boom; exit 3" }) });
  await assert.rejects(s.slipway("deploy", app), /failed to start[\s\S]*boom/);
});

test("list, dashboard, auth and removal", async () => {
  const list = JSON.parse(await s.slipway("list", "--json"));
  assert.deepEqual(
    list.map((a: { name: string }) => a.name),
    ["counter", "mockup"], // "broken" never went live
  );
  assert.match((await s.get("localhost")).body, new RegExp(`<a href="http://mockup\\.localhost:${s.port}">mockup</a>`));

  const unauth = await fetch(`http://127.0.0.1:${s.port}/api/apps`);
  assert.equal(unauth.status, 401);

  await s.slipway("rm", "mockup");
  assert.equal((await s.get("mockup.localhost")).status, 404);
});

test("websocket upgrades are passed through to process apps", async () => {
  // Minimal WebSocket server: completes the handshake and sends one text frame.
  const app = await s.fixture("ws", {
    "server.mjs": `import http from "node:http"; import { createHash } from "node:crypto";
     const s = http.createServer((req, res) => res.end("http"));
     s.on("upgrade", (req, socket) => {
       const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
       socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
       const msg = Buffer.from("hi " + req.url);
       socket.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
     });
     s.listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "sock", "--start", "node server.mjs");
  assert.equal(await s.websocket("sock.localhost", "/live"), "hi /live");
});
