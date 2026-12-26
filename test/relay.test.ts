import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, type KeyObject, sign, verify } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { cli } from "./helpers.ts";

// A stand-in Clerk (JWKS) and a stand-in APNs (cleartext HTTP/2) around a real `slipway relay`.
const clerkKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const apnsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const sandboxKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

const jwks = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ keys: [{ ...clerkKey.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] }));
});

type Delivery = { path: string; headers: http2.IncomingHttpHeaders; body: any };
const deliveries: Delivery[] = [];
let apnsAnswer = { status: 200, reason: "" };
const fakeApns = http2.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    deliveries.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(apnsAnswer.status);
    res.end(apnsAnswer.reason ? JSON.stringify({ reason: apnsAnswer.reason }) : "");
  });
});

const sessions = new Set<http2.ServerHttp2Session>();
fakeApns.on("session", (s) => (sessions.add(s), s.on("close", () => sessions.delete(s))));

const listen = async (server: net.Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
};

let issuer = "";
let relayUrl = "";
let tmp = "";
let relay: ReturnType<typeof spawn>;

before(async () => {
  issuer = `http://127.0.0.1:${await listen(jwks)}`;
  const apnsHost = `http://127.0.0.1:${await listen(fakeApns)}`;
  tmp = await mkdtemp(path.join(os.tmpdir(), "slipway-relay-"));
  const keyFile = path.join(tmp, "AuthKey.p8");
  await writeFile(keyFile, apnsKey.privateKey.export({ format: "pem", type: "pkcs8" }));
  const sandboxKeyFile = path.join(tmp, "AuthKey-sandbox.p8");
  await writeFile(sandboxKeyFile, sandboxKey.privateKey.export({ format: "pem", type: "pkcs8" }));
  // A member's device registered 31 days ago and not since: its registration has lapsed.
  const lapsedAt = new Date(Date.now() - 31 * 86_400_000).toISOString();
  await mkdir(path.join(tmp, "home", "relay"), { recursive: true });
  await writeFile(
    path.join(tmp, "home", "relay", "devices.json"),
    JSON.stringify([{ pushId: "lapsed", token: "9a".repeat(32), environment: "sandbox", user: "user_old", updated: lapsedAt }]),
  );
  const probe = http.createServer();
  const port = await listen(probe); // a free port for the relay
  await new Promise((r) => probe.close(r));
  relayUrl = `http://127.0.0.1:${port}`;
  relay = spawn(cli, ["relay"], {
    env: {
      ...process.env,
      SLIPWAY_HOME: path.join(tmp, "home"),
      SLIPWAY_RELAY_PORT: String(port),
      SLIPWAY_CLERK_ISSUER: issuer,
      SLIPWAY_APNS_KEY_FILE: keyFile,
      SLIPWAY_APNS_KEY_ID: "KEY1234567",
      SLIPWAY_APNS_SANDBOX_KEY_FILE: sandboxKeyFile,
      SLIPWAY_APNS_SANDBOX_KEY_ID: "SANDBOX123",
      SLIPWAY_APNS_TEAM_ID: "TEAM123456",
      SLIPWAY_APNS_HOST: apnsHost,
      SLIPWAY_REQUIRE_MEMBERSHIP: "1",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    relay.stdout!.on("data", (d) => String(d).includes("listening") && resolve());
    relay.once("exit", (code) => reject(new Error(`relay exited (${code})`)));
  });
});

after(async () => {
  relay.kill();
  jwks.close();
  fakeApns.close();
  await rm(tmp, { recursive: true, force: true });
});

function sessionToken(sub: string, plan: string | null) {
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const input = `${enc({ alg: "RS256", kid: "k1" })}.${enc({ sub, iss: issuer, iat: now, exp: now + 60, plan })}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), clerkKey.privateKey).toString("base64url")}`;
}

// Everyone signs in as a member unless `plan` says otherwise.
async function call(method: string, route: string, body?: unknown, user?: string, plan: string | null = "member") {
  const res = await fetch(relayUrl + route, {
    method,
    headers: { "content-type": "application/json", ...(user ? { authorization: `Bearer ${sessionToken(user, plan)}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const deviceToken = "ab".repeat(32);

test("the app trades its APNs token for a push id, which stays the same", async () => {
  assert.equal((await call("POST", "/v1/devices", { token: deviceToken, environment: "sandbox" })).status, 401);
  const first = await call("POST", "/v1/devices", { token: deviceToken, environment: "sandbox" }, "user_a");
  assert.equal(first.status, 200);
  assert.match(first.json.pushId, /^[\w-]{22}$/);
  const again = await call("POST", "/v1/devices", { token: deviceToken.toUpperCase(), environment: "sandbox" }, "user_a");
  assert.equal(again.json.pushId, first.json.pushId);
});

test("a device that changes account gets a new push id", async () => {
  const token = "12".repeat(32);
  const first = await call("POST", "/v1/devices", { token, environment: "sandbox" }, "user_a");
  const switched = await call("POST", "/v1/devices", { token, environment: "sandbox" }, "user_b");
  assert.notEqual(switched.json.pushId, first.json.pushId);
  assert.equal((await call("POST", "/v1/push", { pushId: first.json.pushId, ciphertext: "x" })).status, 404);
});

test("each person keeps their 10 most recent devices", async () => {
  const ids = [];
  for (let i = 0; i < 11; i++) {
    const token = i.toString(16).padStart(2, "0").repeat(32);
    ids.push((await call("POST", "/v1/devices", { token, environment: "sandbox" }, "user_many")).json.pushId);
  }
  assert.equal((await call("POST", "/v1/push", { pushId: ids[0], ciphertext: "x" })).status, 404);
  assert.equal((await call("POST", "/v1/push", { pushId: ids[10], ciphertext: "x" })).status, 200);
});

test("a server's ciphertext reaches APNs under a generic alert, signed with the key for its environment", async () => {
  const { json } = await call("POST", "/v1/devices", { token: deviceToken, environment: "sandbox" }, "user_a");
  const sent = await call("POST", "/v1/push", { pushId: json.pushId, ciphertext: "c2VjcmV0" });
  assert.equal(sent.status, 200);
  const delivery = deliveries.at(-1)!;
  assert.equal(delivery.path, `/3/device/${deviceToken}`);
  assert.equal(delivery.headers["apns-topic"], "ai.selfdeprecated.slipway");
  assert.equal(delivery.body.e, "c2VjcmV0");
  assert.equal(delivery.body.aps["mutable-content"], 1);
  assert.equal(delivery.body.aps.alert.title, "Slipway"); // nothing about what was deployed

  // A development build's token, so the sandbox key signs it.
  signedBy(delivery, "SANDBOX123", sandboxKey.publicKey);

  const production = await call("POST", "/v1/devices", { token: "ef".repeat(32), environment: "production" }, "user_a");
  assert.equal((await call("POST", "/v1/push", { pushId: production.json.pushId, ciphertext: "c2VjcmV0" })).status, 200);
  signedBy(deliveries.at(-1)!, "KEY1234567", apnsKey.publicKey);
});

function signedBy(delivery: Delivery, keyId: string, key: KeyObject) {
  const [header, claims, signature] = String(delivery.headers.authorization).replace("bearer ", "").split(".");
  assert.equal(JSON.parse(Buffer.from(header, "base64url").toString()).kid, keyId);
  assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, "TEAM123456");
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
}

test("unknown push ids and oversized payloads are refused", async () => {
  assert.equal((await call("POST", "/v1/push", { pushId: "nope", ciphertext: "x" })).status, 404);
  const { json } = await call("POST", "/v1/devices", { token: deviceToken, environment: "sandbox" }, "user_a");
  assert.equal((await call("POST", "/v1/push", { pushId: json.pushId, ciphertext: "x".repeat(3001) })).status, 400);
});

test("only the person who registered a device can remove it", async () => {
  const { json } = await call("POST", "/v1/devices", { token: "cd".repeat(32), environment: "production" }, "user_a");
  assert.equal((await call("DELETE", `/v1/devices/${json.pushId}`, undefined, "user_b")).status, 404);
  assert.equal((await call("DELETE", `/v1/devices/${json.pushId}`, undefined, "user_a")).status, 200);
  assert.equal((await call("POST", "/v1/push", { pushId: json.pushId, ciphertext: "x" })).status, 404);
});

test("a token APNs says is gone is forgotten, and the server is told to forget it too", async () => {
  const { json } = await call("POST", "/v1/devices", { token: "ef".repeat(32), environment: "sandbox" }, "user_a");
  apnsAnswer = { status: 410, reason: "Unregistered" };
  try {
    assert.equal((await call("POST", "/v1/push", { pushId: json.pushId, ciphertext: "x" })).status, 404);
  } finally {
    apnsAnswer = { status: 200, reason: "" };
  }
  assert.equal((await call("POST", "/v1/push", { pushId: json.pushId, ciphertext: "x" })).status, 404);
});

test("a device is kept when APNs can't be reached", async () => {
  const { json } = await call("POST", "/v1/devices", { token: "5c".repeat(32), environment: "sandbox" }, "user_a");
  const drop = (session: http2.ServerHttp2Session) => session.destroy();
  fakeApns.on("session", drop);
  sessions.forEach(drop);
  try {
    assert.ok((await call("POST", "/v1/push", { pushId: json.pushId, ciphertext: "x" })).status >= 500); // a server forgets it on 404
  } finally {
    fakeApns.off("session", drop);
  }
  assert.equal((await call("POST", "/v1/push", { pushId: json.pushId, ciphertext: "x" })).status, 200);
});

test("only members can register for notifications", async () => {
  const token = "77".repeat(32);
  const free = await call("POST", "/v1/devices", { token, environment: "sandbox" }, "user_free", "free");
  assert.equal(free.status, 402);
  assert.match(free.json.error, /membership/);
  assert.equal((await call("POST", "/v1/devices", { token, environment: "sandbox" }, "user_free", null)).status, 402); // no plan claim at all
  // Removing a device needs no membership.
  const { json } = await call("POST", "/v1/devices", { token, environment: "sandbox" }, "user_member");
  assert.equal((await call("DELETE", `/v1/devices/${json.pushId}`, undefined, "user_member", "free")).status, 200);
});

test("a registration the app hasn't renewed in 30 days lapses, and the server is told to forget it", async () => {
  const lapsed = await call("POST", "/v1/push", { pushId: "lapsed", ciphertext: "x" });
  assert.equal(lapsed.status, 404);
  assert.match(lapsed.json.error, /lapsed/);
  assert.equal((await call("POST", "/v1/push", { pushId: "lapsed", ciphertext: "x" })).json.error, "unknown push id; forget this device");
});
