import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { useServer } from "./helpers.ts";

// A fake `tailscale whois --json <ip>` that knows two tailnet users and two tagged devices.
const fakeBin = await mkdtemp(path.join(os.tmpdir(), "slipway-fakebin-"));
await writeFile(
  path.join(fakeBin, "tailscale"),
  `#!/bin/sh
case "$3" in
  100.64.0.1) echo '{"UserProfile":{"LoginName":"alice@github","DisplayName":"Alice"}}' ;;
  100.64.0.2) echo '{"UserProfile":{"LoginName":"bob@github","DisplayName":"Bob"}}' ;;
  100.64.0.3) echo '{"Node":{"Tags":["tag:server"]},"UserProfile":{"LoginName":"tagged-devices","DisplayName":"Tagged Devices"}}' ;;
  100.64.0.4) echo '{"Node":{"Name":"desk.tail0.ts.net.","ComputedName":"desk","Tags":["tag:server"]},"UserProfile":{"LoginName":"desk.tail0.ts.net","DisplayName":"desk"}}' ;;
  *) echo "no such peer" >&2; exit 1 ;;
esac
`,
  { mode: 0o755 },
);
after(() => rm(fakeBin, { recursive: true, force: true }));

const PATH = `${fakeBin}:${process.env.PATH}`;
// The test process stands in for the TLS proxy, which proves itself with a shared secret.
const s = useServer({
  PATH,
  SLIPWAY_OWNERS: "alice@github,tagged-devices",
  SLIPWAY_DEVICE_LOGINS: "desk.tail0.ts.net=alice@github",
  SLIPWAY_PROXY_SECRET: "proxy-secret",
});

const proxied = (ip: string) => ({ "x-forwarded-for": ip, "x-slipway-proxy": "proxy-secret" });
const alice = proxied("100.64.0.1");
const bob = proxied("100.64.0.2");
const tagged = proxied("100.64.0.3");
const desk = proxied("100.64.0.4");

const echo = {
  "slipway.json": JSON.stringify({ start: "node server.mjs" }),
  "server.mjs": `import http from "node:http";
    http.createServer((req, res) => res.end(JSON.stringify({
      login: req.headers["tailscale-user-login"] ?? null,
      name: req.headers["tailscale-user-name"] ?? null,
      secret: req.headers["x-slipway-proxy"] ?? null,
    }))).listen(process.env.PORT, process.env.HOST);`,
};

test("only owners see the dashboard", async () => {
  assert.equal((await s.get("localhost", "/", alice)).status, 200);
  assert.equal((await s.get("localhost", "/", bob)).status, 403);
  assert.equal((await s.get("localhost", "/")).status, 403, "unknown viewer");
});

test("apps get the viewer's identity, and cannot be handed a forged one", async () => {
  await s.slipway("deploy", await s.fixture("who", echo), "--name", "who");
  assert.deepEqual(JSON.parse((await s.get("who.localhost", "/", bob)).body), { login: "bob@github", name: "Bob", secret: null });
  const forged = await s.get("who.localhost", "/", { ...bob, "tailscale-user-login": "alice@github" });
  assert.equal(JSON.parse(forged.body).login, "bob@github");
  const anonymous = await s.get("who.localhost", "/", { "tailscale-user-login": "alice@github" });
  assert.equal(JSON.parse(anonymous.body).login, null);
});

test("access can be limited to owners or named people", async () => {
  await s.slipway("deploy", await s.fixture("secret-site", { "index.html": "hidden" }), "--name", "private");
  assert.equal((await s.get("private.localhost", "/", bob)).status, 200, "the whole tailnet by default");

  await s.slipway("access", "private", "owners");
  assert.equal((await s.get("private.localhost", "/", bob)).status, 403);
  const shown = await s.get("private.localhost", "/", alice);
  assert.equal(shown.body, "hidden");
  for (const tag of [shown.headers.etag!, "*"]) {
    assert.equal((await s.get("private.localhost", "/", { ...bob, "if-none-match": tag })).status, 403, "checked before any 304");
  }
  assert.equal((await s.get("private.localhost", "/")).status, 403, "unknown viewer");

  await s.slipway("access", "private", "bob@github");
  assert.equal((await s.get("private.localhost", "/", bob)).status, 200);
  const listed = JSON.parse(await s.slipway("list", "--json")).find((a: { name: string }) => a.name === "private");
  assert.deepEqual(listed.access, ["bob@github"]);

  await s.slipway("access", "private", "tailnet");
  assert.equal((await s.get("private.localhost", "/")).status, 200);
});

test("websockets to a restricted app are refused for other viewers", async () => {
  await s.slipway("deploy", await s.fixture("ws-private", echo), "--name", "wsprivate");
  await s.slipway("access", "wsprivate", "owners");
  const status = await new Promise<number | string>((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port: s.port,
      headers: { host: `wsprivate.localhost:${s.port}`, connection: "Upgrade", upgrade: "websocket", ...bob },
    });
    req.on("upgrade", () => resolve("upgraded"));
    req.on("response", (res) => resolve(res.statusCode!));
    req.on("error", () => resolve("closed"));
    req.end();
  });
  assert.notEqual(status, "upgraded");
});

test("forwarded addresses without the proxy's secret are ignored", async () => {
  assert.equal((await s.get("localhost", "/", { ...alice, "x-slipway-proxy": "guess" })).status, 403);
  assert.equal((await s.get("localhost", "/", { "x-forwarded-for": "100.64.0.1" })).status, 403);
});

test("tagged devices have no identity, even if listed", async () => {
  assert.equal((await s.get("localhost", "/", tagged)).status, 403);
});

test("a device listed in SLIPWAY_DEVICE_LOGINS counts as that login", async () => {
  assert.equal((await s.get("localhost", "/", desk)).status, 200);
  await s.slipway("deploy", await s.fixture("who-desk", echo), "--name", "whodesk");
  assert.equal(JSON.parse((await s.get("whodesk.localhost", "/", desk)).body).login, "alice@github");
});

test("access can only be set on a deployed app", async () => {
  await assert.rejects(s.slipway("access", "never-deployed", "owners"), /404/);
});
