import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { useServer } from "./helpers.ts";

// The app list, the inbox and the dashboard keep what they read from each app's files. These
// tests let everything be kept first, then check that nothing old or anyone else's is shown.

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = http.createServer((_req, res) => {
  res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] }));
});
await new Promise<void>((r) => jwks.listen(0, "127.0.0.1", r));
after(() => jwks.close());
const iss = `http://127.0.0.1:${(jwks.address() as net.AddressInfo).port}`;
function session(sub: string) {
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc({ alg: "RS256", kid: "k1" })}.${enc({ sub, iss, exp: Math.floor(Date.now() / 1000) + 600 })}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

const readsLog = path.join(os.tmpdir(), `slipway-reads-${process.pid}.log`);
const s = useServer({
  SLIPWAY_CLERK_ISSUER: iss,
  SLIPWAY_SWEEP_SECONDS: "1",
  READS_LOG: readsLog,
  NODE_OPTIONS: `--import=${pathToFileURL(path.join(import.meta.dirname, "log-reads.ts"))}`,
});

const ana = session("user_ana");
const ben = session("user_ben");
let owner = "";
let scoped = "";
const inApp = (name: string, ...file: string[]) => path.join(s.env.SLIPWAY_HOME!, "apps", name, ...file);

async function api(as: string, method: string, route: string, body?: unknown) {
  const reply = await s.request("localhost", route, {
    method,
    headers: { authorization: `Bearer ${as}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: reply.status, json: JSON.parse(reply.body) };
}
const inbox = async (as: string): Promise<any[]> => (await api(as, "GET", "/api/inbox")).json;
const listed = async (name: string) => (await api(owner, "GET", "/api/apps")).json.find((a: { name: string }) => a.name === name);
const inInbox = async (as: string, name: string) => (await inbox(as)).find((a) => a.name === name);

// Files are only kept once they have been left alone for three seconds.
async function keepEverything() {
  await new Promise((r) => setTimeout(r, 3200));
  for (const as of [ana, ben, owner]) await inbox(as);
}

async function setUp() {
  owner = (await readFile(path.join(s.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
  scoped = (await api(owner, "POST", "/api/tokens", { name: "scoped", apps: "scoped-*" })).json.token;
  for (const as of [ana, ben]) await api(as, "POST", "/api/pair", { code: JSON.parse(await s.slipway("pair", "--json")).code });
  const site = await s.fixture("site", { "index.html": "hi" });
  const deploy = (name: string, ...args: string[]) => s.slipway("deploy", site, "--name", name, "-m", "first", ...args);
  const names = ["redeployed", "restricted", "noted", "opened", "removed", "edited", "broken", "scoped-app"];
  await Promise.all([...names.map((n) => deploy(n)), deploy("pinned", "--ttl", "1h"), deploy("rolled")]);
  await deploy("rolled");
  await api(ana, "POST", "/api/apps/noted/feedback", { text: "one" });
  await api(ana, "POST", "/api/apps/noted/feedback", { text: "two" });
  await api(ben, "POST", "/api/apps/noted/feedback", { text: "three" });
  await keepEverything();
}
after(() => rm(readsLog, { force: true }));

test("listing apps again reads none of their files, and shows each caller only their own", async () => {
  await setUp();
  await writeFile(readsLog, "");
  assert.deepEqual((await inInbox(ana, "noted")).notes, { draft: 2, sent: 0 });
  assert.deepEqual((await inInbox(ben, "noted")).notes, { draft: 1, sent: 0 });
  assert.deepEqual((await inInbox(owner, "noted")).notes, { draft: 0, sent: 0 }); // agents never see drafts
  assert.deepEqual((await inbox(scoped)).map((a) => a.name), []); // the owner made scoped-app
  assert.equal((await api(owner, "GET", "/api/apps")).json.length, 10);
  assert.match((await s.get("localhost", "/")).body, /redeployed/);
  const read = (await readFile(readsLog, "utf8")).split("\n").filter((f) => f.includes("/apps/"));
  assert.deepEqual(read, []);
});

test("every kind of change shows on the very next request", async () => {
  const site = await s.fixture("site", { "index.html": "hi" });
  await s.slipway("deploy", site, "--name", "redeployed", "-m", "second", "--start", "node -e 'require(`http`).createServer((q,r)=>r.end()).listen(process.env.PORT)'");
  assert.equal((await listed("redeployed")).release.message, "second");
  assert.equal((await listed("redeployed")).kind, "process");

  const { release } = await listed("rolled");
  await s.slipway("rollback", "rolled");
  assert.ok((await listed("rolled")).release.id < release.id);

  await api(owner, "PUT", "/api/apps/restricted/access", { access: ["ana@example.com"] });
  assert.deepEqual((await listed("restricted")).access, ["ana@example.com"]);

  assert.ok((await listed("pinned")).expiresAt);
  await api(ana, "POST", "/api/apps/pinned/pin");
  assert.equal((await listed("pinned")).expiresAt, undefined);

  const opened = await inInbox(ana, "opened");
  assert.equal(opened.unseen, true);
  await api(ana, "POST", "/api/apps/opened/seen", { release: opened.release.id });
  assert.equal((await inInbox(ana, "opened")).unseen, false);
  assert.equal((await inInbox(ben, "opened")).unseen, true);

  await api(ana, "POST", "/api/apps/noted/feedback/send");
  assert.deepEqual((await inInbox(ana, "noted")).notes, { draft: 0, sent: 2 });
  assert.deepEqual((await inInbox(ben, "noted")).notes, { draft: 1, sent: 2 });
  const [{ id }] = (await api(owner, "GET", "/api/apps/noted/feedback")).json;
  await api(owner, "POST", "/api/apps/noted/feedback/done", { ids: [id] });
  assert.deepEqual((await inInbox(ana, "noted")).notes, { draft: 0, sent: 1 });

  await s.slipway("rm", "removed");
  assert.equal(await listed("removed"), undefined);

  // Changed on disk by someone else, in place.
  await writeFile(inApp("edited", "meta.json"), '{"access":"owners"}');
  assert.equal((await listed("edited")).access, "owners");

  // Removed by the sweep once it expires.
  await s.slipway("deploy", site, "--name", "brief", "--ttl", "8s"); // here, so that it can't expire during another check
  await keepEverything();
  for (let i = 0; i < 100 && (await listed("brief")); i++) await new Promise((r) => setTimeout(r, 200));
  assert.equal(await listed("brief"), undefined);
});

test("unreadable and half-written files behave as if nothing was kept", async () => {
  const { id } = (await listed("broken")).release;
  await writeFile(inApp("broken", "meta", `${id}.json`), '{"message":');
  await writeFile(inApp("broken", "releases", id, "slipway.json"), '{"start":');
  assert.deepEqual((await listed("broken")).release, { id });
  assert.equal((await listed("broken")).kind, "static");

  await writeFile(inApp("broken", "meta.json"), '{"access":"own');
  assert.equal((await api(owner, "GET", "/api/apps")).status, 500);
  await writeFile(inApp("broken", "meta.json"), '{"access":"owners"}');
  assert.equal((await listed("broken")).access, "owners");
  if (process.getuid?.() !== 0) {
    await chmod(inApp("broken", "meta.json"), 0);
    assert.equal((await listed("broken")).access, "tailnet");
    await chmod(inApp("broken", "meta.json"), 0o644);
  }

  // Only whose `seen` it is reads who has opened what.
  await writeFile(inApp("opened", "feedback", "seen.json"), "{");
  assert.equal((await api(ana, "GET", "/api/inbox")).status, 500);
  assert.equal((await api(owner, "GET", "/api/inbox")).status, 200);
  await writeFile(inApp("opened", "feedback", "seen.json"), "{}");
  assert.equal((await inInbox(ana, "opened")).unseen, true);
});
