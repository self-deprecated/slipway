import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createDecipheriv, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type net from "node:net";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { cli, useServer } from "./helpers.ts";

// A stand-in Clerk instance: its JWKS, and session tokens signed with its key.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] }));
});
await new Promise<void>((r) => jwks.listen(0, "127.0.0.1", r));
after(() => jwks.close());
const issuer = `http://127.0.0.1:${(jwks.address() as net.AddressInfo).port}`;

function sessionToken(sub: string, opts: { exp?: number; key?: typeof privateKey; iss?: string } = {}) {
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const input = `${enc({ alg: "RS256", kid: "k1", typ: "JWT" })}.${enc({ sub, iss: opts.iss ?? issuer, iat: now, exp: opts.exp ?? now + 60 })}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), opts.key ?? privateKey).toString("base64url")}`;
}

// A stand-in push relay: it keeps what servers send it, and forgets push ids starting with "gone".
const relayed: { pushId: string; ciphertext: string }[] = [];
const relay = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const push = JSON.parse(body);
    relayed.push(push);
    res.writeHead(push.pushId.startsWith("gone") ? 404 : 200).end("{}");
  });
});
await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
after(() => relay.close());

const s = useServer({ SLIPWAY_CLERK_ISSUER: issuer, SLIPWAY_PUSH_RELAY: `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}` });

const deviceKey = () => randomBytes(32).toString("base64");
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
};

// An API call as someone signed in to the iPhone app.
async function asPerson(method: string, route: string, body?: unknown, token = sessionToken("user_owner")) {
  const reply = await s.request("localhost", route, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: reply.status, json: reply.headers["content-type"]?.includes("json") ? JSON.parse(reply.body) : reply.body };
}

// The smallest thing that starts like a JPEG.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

test("`slipway pair` gives a single-use code that makes a Clerk user an owner", async () => {
  await s.slipway("deploy", await s.fixture("gate", { "index.html": "hi" }), "--name", "gate");
  assert.equal((await asPerson("GET", "/api/inbox")).status, 401);
  const pairing = JSON.parse(await s.slipway("pair", "--json"));
  assert.match(pairing.code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(pairing.url, `slipway://pair?server=${encodeURIComponent(pairing.server)}&code=${pairing.code}`);

  assert.equal((await asPerson("POST", "/api/pair", { code: pairing.code }, "not-a-token")).status, 401);
  assert.equal((await asPerson("POST", "/api/pair", { code: "WRONGONE" })).status, 400);
  const paired = await asPerson("POST", "/api/pair", { code: pairing.code.toLowerCase(), name: "jordan@example.com" });
  assert.equal(paired.status, 200);
  assert.equal(paired.json.server, pairing.server);
  assert.equal((await asPerson("POST", "/api/pair", { code: pairing.code }, sessionToken("user_second"))).status, 400); // used up
  assert.equal((await asPerson("GET", "/api/inbox")).status, 200);

  const [person] = JSON.parse(await s.slipway("people", "--json"));
  assert.equal(person.id, "user_owner");
  assert.equal(person.name, "jordan@example.com");
  assert.equal((await asPerson("POST", "/api/pairings")).status, 403); // people can't pair others in
});

test("removing a person locks them out and forgets their devices", async () => {
  const { code } = JSON.parse(await s.slipway("pair", "--json"));
  const second = sessionToken("user_second");
  await asPerson("POST", "/api/pair", { code }, second);
  await asPerson("POST", "/api/devices", { pushId: "second-device-push-id", key: deviceKey() }, second);
  assert.match(await s.slipway("people", "rm", "user_second"), /removed user_second/);
  assert.equal((await asPerson("GET", "/api/inbox", undefined, second)).status, 401);
  const devices = JSON.parse(await readFile(`${s.env.SLIPWAY_HOME}/devices.json`, "utf8"));
  assert.equal(devices.some((d: { user: string }) => d.user === "user_second"), false);
});

test("only a valid session token of a paired Clerk user gets in", async () => {
  assert.equal((await asPerson("GET", "/api/inbox")).status, 200);
  assert.equal((await asPerson("GET", "/api/inbox", undefined, sessionToken("user_stranger"))).status, 401);
  assert.equal((await asPerson("GET", "/api/inbox", undefined, sessionToken("user_owner", { key: other.privateKey }))).status, 401);
  assert.equal((await asPerson("GET", "/api/inbox", undefined, sessionToken("user_owner", { exp: 1000 }))).status, 401);
  assert.equal((await asPerson("GET", "/api/inbox", undefined, sessionToken("user_owner", { iss: "https://elsewhere" }))).status, 401);
});

test("people in the app review and pin, but cannot deploy, remove or change apps", async () => {
  for (const [method, route] of [
    ["PUT", "/api/apps/gate"],
    ["DELETE", "/api/apps/gate"],
    ["PUT", "/api/apps/gate/env"],
    ["PUT", "/api/apps/gate/access"],
    ["POST", "/api/apps/gate/rollback"],
    ["POST", "/api/apps/gate/restart"],
    ["GET", "/api/tokens"],
  ]) {
    const reply = await asPerson(method, route);
    assert.equal(reply.status, 403, `${method} ${route}: ${JSON.stringify(reply.json)}`);
  }
  assert.equal((await asPerson("GET", "/api/apps/gate/releases")).status, 200);
  assert.equal((await asPerson("POST", "/api/apps/gate/pin")).status, 200);
});

test("the inbox puts the newest release first and remembers which ones were opened", async () => {
  await s.slipway("deploy", await s.fixture("later", { "index.html": "x" }), "--name", "later", "--look-at", "settings", "-m", "bigger buttons");
  const [first, second] = (await asPerson("GET", "/api/inbox")).json;
  assert.equal(first.name, "later");
  assert.equal(second.name, "gate");
  assert.equal(first.release.path, "/settings");
  assert.equal(first.release.message, "bigger buttons");
  assert.equal(first.unseen, true);
  assert.deepEqual(first.notes, { draft: 0, sent: 0 });

  assert.equal((await asPerson("POST", "/api/apps/later/seen", { release: first.release.id })).status, 200);
  assert.equal((await asPerson("GET", "/api/inbox")).json[0].unseen, false);
  assert.equal((await asPerson("POST", "/api/apps/later/seen", { release: "nope" })).status, 404);

  // A token caller has nobody to have seen anything.
  const forToken = JSON.parse((await s.request("localhost", "/api/inbox", { headers: { authorization: `Bearer ${await token()}` } })).body);
  assert.equal(forToken[0].unseen, false);
});

const token = async () => (await readFile(`${s.env.SLIPWAY_HOME}/token`, "utf8")).trim();

test("notes stay drafts until sent, then an agent reads them and marks them done", async () => {
  const target = { selector: "#save", text: "Save", rect: { x: 10, y: 20, width: 80, height: 30 }, viewport: { width: 390, height: 844 } };
  const made = await asPerson("POST", "/api/apps/later/feedback", { path: "/settings", text: "This should be bigger", target, image: jpeg.toString("base64") });
  assert.equal(made.status, 201);
  assert.equal(made.json.image, true);
  assert.equal(made.json.author, "user_owner");
  assert.match(made.json.release, /^\d{8}-/);
  const whole = (await asPerson("POST", "/api/apps/later/feedback", { path: "/", text: "darker" })).json;

  // Drafts are the reviewer's alone.
  assert.match(await s.slipway("feedback", "later"), /no notes on later waiting/);
  assert.equal((await asPerson("GET", "/api/inbox")).json[0].notes.draft, 2);

  assert.equal((await asPerson("PATCH", `/api/apps/later/feedback/${whole.id}`, { text: "much darker" })).json.text, "much darker");
  assert.equal((await asPerson("DELETE", `/api/apps/later/feedback/${whole.id}`)).status, 200);
  assert.equal((await asPerson("POST", "/api/apps/later/feedback/send")).json.sent, 1);
  assert.equal((await asPerson("PATCH", `/api/apps/later/feedback/${made.json.id}`, { text: "x" })).status, 409);

  const out = await s.slipway("feedback", "later", "--images", `${s.tmp}/shots`);
  assert.match(out, /1 note on later/);
  assert.match(out, /\/settings {2}#save \("Save"\)/);
  assert.match(out, /This should be bigger/);
  assert.deepEqual(await readFile(`${s.tmp}/shots/${made.json.id}.jpg`), jpeg);

  const [json] = JSON.parse(await s.slipway("feedback", "later", "--json", "--images", `${s.tmp}/shots`));
  assert.deepEqual(json.target.rect, target.rect);

  assert.match(out, new RegExp(`slipway feedback later done ${made.json.id}`));
  assert.match(await s.slipway("feedback", "later", "done", made.json.id), /marked 1 notes on later done/);
  assert.equal((await asPerson("GET", "/api/apps/later/feedback?state=done")).json.length, 1);
  assert.equal((await asPerson("GET", "/api/apps/later/feedback")).json.length, 0); // open = drafts and sent
});

test("notes are checked: text, a path and a real JPEG", async () => {
  assert.equal((await asPerson("POST", "/api/apps/later/feedback", { path: "/" })).status, 400);
  assert.equal((await asPerson("POST", "/api/apps/later/feedback", { path: "x", text: "a" })).status, 400);
  assert.equal((await asPerson("POST", "/api/apps/later/feedback", { text: "a", image: "aGVsbG8=" })).status, 400);
  assert.equal((await asPerson("POST", "/api/apps/later/feedback", { text: "a", target: { selector: "p" } })).status, 400);
  assert.equal((await asPerson("POST", "/api/apps/nope/feedback", { text: "a" })).status, 404);
  assert.equal((await asPerson("GET", "/api/apps/later/feedback/..%2f..%2ftoken/image")).status, 404);

  // Agents read notes; only people write them.
  const reply = await s.request("localhost", "/api/apps/later/feedback", {
    method: "POST",
    headers: { authorization: `Bearer ${await token()}` },
    body: JSON.stringify({ text: "from an agent" }),
  });
  assert.equal(reply.status, 403);
});

test("the app registers its devices for push", async () => {
  const pushId = "AAAAAAAAAAAAAAAAAAAAAA";
  assert.equal((await asPerson("POST", "/api/devices", { pushId, key: deviceKey() })).status, 200);
  assert.equal((await asPerson("POST", "/api/devices", { pushId, key: "short" })).status, 400);
  assert.equal((await asPerson("POST", "/api/devices", { pushId: "../x", key: deviceKey() })).status, 400);
  const devices = JSON.parse(await readFile(`${s.env.SLIPWAY_HOME}/devices.json`, "utf8"));
  assert.deepEqual(devices.map((d: { pushId: string; user: string }) => [d.pushId, d.user]), [[pushId, "user_owner"]]);
  assert.equal((await asPerson("DELETE", `/api/devices/${pushId}`)).status, 200);
  assert.deepEqual(JSON.parse(await readFile(`${s.env.SLIPWAY_HOME}/devices.json`, "utf8")), []);
});

test("a deploy's notification reaches the relay encrypted for each device", async () => {
  const key = deviceKey();
  await asPerson("POST", "/api/devices", { pushId: "phone-push-id-0001", key });
  await asPerson("POST", "/api/devices", { pushId: "gone-push-id-00001", key: deviceKey() });
  relayed.length = 0;
  await s.slipway("deploy", await s.fixture("pushed", { "index.html": "x" }), "--name", "pushed", "-m", "Bigger buttons", "--look-at", "/form");
  await until(() => relayed.length === 2);

  const mine = relayed.find((p) => p.pushId === "phone-push-id-0001")!;
  assert.doesNotMatch(mine.ciphertext, /pushed|Bigger/); // the relay can't read it
  const box = Buffer.from(mine.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), box.subarray(0, 12));
  decipher.setAuthTag(box.subarray(-16));
  const note = JSON.parse(Buffer.concat([decipher.update(box.subarray(12, -16)), decipher.final()]).toString());
  assert.equal(note.title, "pushed");
  assert.match(note.body, /^Bigger buttons( · [\w-]+)?$/); // and the agent, when one deployed it
  assert.equal(note.app, "pushed");
  assert.equal(note.path, "/form");
  assert.match(note.server, /^http:\/\/localhost:\d+$/);
  assert.equal(note.badge, 0); // the app icon's number: no Yay/Nay cards wait

  // The relay said it doesn't know the other push id any more: the server forgets it.
  await until(() => !readFileSync(`${s.env.SLIPWAY_HOME}/devices.json`, "utf8").includes("gone-push-id"));
  assert.doesNotMatch(await readFile(`${s.env.SLIPWAY_HOME}/devices.json`, "utf8"), /gone-push-id/);
  await asPerson("DELETE", "/api/devices/phone-push-id-0001");
});

test("an agent can wait for the reviewer to send their notes", async () => {
  const waiting = promisify(execFile)(cli, ["feedback", "later", "--wait", "--json", "--images", `${s.tmp}/waited`], { env: s.env });
  await new Promise((r) => setTimeout(r, 500));
  await asPerson("POST", "/api/apps/later/feedback", { path: "/", text: "one more thing" });
  await asPerson("POST", "/api/apps/later/feedback/send");
  const notes = JSON.parse((await waiting).stdout);
  assert.deepEqual(notes.map((n: { text: string }) => n.text), ["one more thing"]);

  await s.slipway("feedback", "later", "done", notes[0].id);
  await assert.rejects(s.slipway("feedback", "later", "--wait", "--timeout", "2s"), /no notes on later after 2s/);
});

test("each person's drafts are theirs alone, and agents never see drafts", async () => {
  const { code } = JSON.parse(await s.slipway("pair", "--json"));
  const other = sessionToken("user_other");
  await asPerson("POST", "/api/pair", { code }, other);
  const mine = (await asPerson("POST", "/api/apps/later/feedback", { text: "mine", image: jpeg.toString("base64") })).json;
  const theirs = (await asPerson("POST", "/api/apps/later/feedback", { text: "theirs, half-wri" }, other)).json;

  assert.deepEqual((await asPerson("GET", "/api/apps/later/feedback")).json.map((n: { text: string }) => n.text), ["mine"]);
  assert.equal((await asPerson("PATCH", `/api/apps/later/feedback/${theirs.id}`, { text: "x" })).status, 404);
  assert.equal((await asPerson("DELETE", `/api/apps/later/feedback/${theirs.id}`)).status, 404);
  assert.equal((await asPerson("GET", "/api/inbox")).json.find((a: { name: string }) => a.name === "later").notes.draft, 1);

  // An agent asking for drafts, or a draft's screenshot, gets nothing.
  const agent = async (route: string) => s.request("localhost", route, { headers: { authorization: `Bearer ${await token()}` } });
  assert.deepEqual(JSON.parse((await agent("/api/apps/later/feedback?state=draft")).body), []);
  assert.equal((await agent(`/api/apps/later/feedback/${mine.id}/image`)).status, 404);

  // Sending sends only the sender's drafts.
  assert.equal((await asPerson("POST", "/api/apps/later/feedback/send")).json.sent, 1);
  assert.equal((await agent(`/api/apps/later/feedback/${mine.id}/image`)).status, 200);
  const sent = JSON.parse((await agent("/api/apps/later/feedback")).body);
  assert.deepEqual(sent.map((n: { text: string }) => n.text), ["mine"]);
  await s.slipway("feedback", "later", "done", mine.id);
  await asPerson("DELETE", `/api/apps/later/feedback/${theirs.id}`, undefined, other);
});

test("a named token's inbox only has the apps it may use", async () => {
  const limited = (await s.slipway("token", "create", "previews", "--apps", "preview-*")).trim();
  await promisify(execFile)(cli, ["deploy", await s.fixture("p1", { "index.html": "x" }), "--name", "preview-one"], {
    env: { ...s.env, SLIPWAY_TOKEN: limited },
  });
  const names = async (route: string) =>
    JSON.parse((await s.request("localhost", route, { headers: { authorization: `Bearer ${limited}` } })).body).map((a: { name: string }) => a.name);
  assert.deepEqual(await names("/api/inbox"), ["preview-one"]);
  assert.deepEqual(await names("/api/apps"), ["preview-one"]);
});

test("too many wrong pairing codes slow that person down, not everyone", async () => {
  const { code } = JSON.parse(await s.slipway("pair", "--json"));
  const guesser = sessionToken("user_guesser");
  for (let i = 0; i < 10; i++) await asPerson("POST", "/api/pair", { code: "AAAAAAAA" }, guesser);
  assert.equal((await asPerson("POST", "/api/pair", { code }, guesser)).status, 429);
  assert.equal((await asPerson("POST", "/api/pair", { code }, sessionToken("user_patient"))).status, 200);
});

test("an app may be called error", async () => {
  await s.slipway("deploy", await s.fixture("error", { "index.html": "x" }), "--name", "error");
  await asPerson("POST", "/api/apps/error/feedback", { text: "fine" });
  assert.deepEqual((await asPerson("POST", "/api/apps/error/feedback/send")).json, { sent: 1 });
});

test("removing a person drops their unsent drafts", async () => {
  const { code } = JSON.parse(await s.slipway("pair", "--json"));
  const leaving = sessionToken("user_leaving");
  await asPerson("POST", "/api/pair", { code }, leaving);
  await asPerson("POST", "/api/apps/later/feedback", { text: "never sent", image: jpeg.toString("base64") }, leaving);
  await s.slipway("people", "rm", "user_leaving");
  const notes = JSON.parse(await readFile(`${s.env.SLIPWAY_HOME}/apps/later/feedback/notes.json`, "utf8"));
  assert.equal(notes.some((n: { author: string }) => n.author === "user_leaving"), false);
});

test("releases record the page --look-at names", async () => {
  const [release] = JSON.parse((await promisify(execFile)(cli, ["releases", "later", "--json"], { env: s.env })).stdout);
  assert.equal(release.path, "/settings");
});

test("a Yay/Nay batch sends one notification; the iPhone app answers it but can't push cards", async () => {
  const key = deviceKey();
  await asPerson("POST", "/api/devices", { pushId: "yaynay-push-id-001", key });
  relayed.length = 0;
  await s.slipway("yaynay", "push", "--batch", "phone", "--channel", "lab", "--question", "First?");
  await s.slipway("yaynay", "push", "--batch", "phone", "--channel", "lab", "--question", "Second?"); // same batch, still open
  await until(() => relayed.length >= 1);
  await new Promise((r) => setTimeout(r, 200));
  const mine = relayed.filter((p) => p.pushId === "yaynay-push-id-001");
  assert.equal(mine.length, 1);
  const box = Buffer.from(mine[0].ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), box.subarray(0, 12));
  decipher.setAuthTag(box.subarray(-16));
  const note = JSON.parse(Buffer.concat([decipher.update(box.subarray(12, -16)), decipher.final()]).toString());
  assert.deepEqual([note.title, note.body, note.yaynay, note.path, note.app], ["Yay/Nay · lab", "1 card · First?", "phone", "/yaynay?batch=phone", undefined]);
  assert.equal(note.badge, 1, "the card waiting for an answer");

  const { json: deck } = await asPerson("GET", "/api/yaynay/deck?batch=phone");
  assert.deepEqual(deck.cards.map((c: { question: string }) => c.question), ["First?", "Second?"]);
  const answered = await asPerson("PUT", `/api/yaynay/batches/phone/cards/${deck.cards[0].id}/verdict`, { verdict: "yay" });
  assert.equal(answered.json.card.verdict.by, "user_owner");
  assert.equal((await asPerson("POST", "/api/yaynay/cards", { cards: [{ batch: "phone", question: "?" }] })).status, 403);
  assert.equal((await asPerson("DELETE", "/api/yaynay/batches/phone")).status, 403);
});

test("new copy sends a notification that opens it; the iPhone app marks it up but can't write it", async () => {
  const key = deviceKey();
  await asPerson("POST", "/api/devices", { pushId: "copy-push-id-0001", key });
  relayed.length = 0;
  const file = path.join(os.tmpdir(), `slipway-copy-${process.pid}.md`);
  await writeFile(file, "Hackathon on Saturday. No keyboards allowed.");
  await s.slipway("copy", "new", "phone-post", "--file", file, "--title", "Hackathon post", "--platform", "x");
  await until(() => relayed.some((p) => p.pushId === "copy-push-id-0001"));
  const box = Buffer.from(relayed.find((p) => p.pushId === "copy-push-id-0001")!.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), box.subarray(0, 12));
  decipher.setAuthTag(box.subarray(-16));
  const note = JSON.parse(Buffer.concat([decipher.update(box.subarray(12, -16)), decipher.final()]).toString());
  assert.deepEqual([note.title, note.body, note.copy, note.path, note.app], ["Copy", "New copy · Hackathon post", "phone-post", "/copy?item=phone-post", undefined]);

  // The app's calls (ios/Slipway/CopyModel.swift): the list, the item, a draft, Send now.
  const { json: list } = await asPerson("GET", "/api/copy/items");
  assert.deepEqual([list[0].id, list[0].unseen, typeof list[0].created], ["phone-post", true, "string"]);
  const draft = { base: 1, text: "Hackathon on Saturday. No keyboards allowed.", notes: [{ id: "n1", text: "Punchier" }], chips: [], comments: [], held: false };
  assert.equal((await asPerson("PUT", "/api/copy/items/phone-post/draft", draft)).status, 200);
  const sent = await asPerson("POST", "/api/copy/items/phone-post/send", { revision: null });
  assert.equal(sent.json.round.notes[0].text, "Punchier");
  assert.equal((await asPerson("POST", "/api/copy/items/phone-post/revisions", { text: "Mine now" })).status, 403);
});
