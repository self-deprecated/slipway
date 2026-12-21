import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { cli, useServer } from "./helpers.ts";

// Fake opener and QR encoder that record what they were given.
const fakeBin = await mkdtemp(path.join(os.tmpdir(), "slipway-fakebin-"));
for (const tool of ["xdg-open", "open", "qrencode"]) {
  await writeFile(path.join(fakeBin, tool), `#!/bin/sh\necho "$@" > "${fakeBin}/${tool}.args"\necho "QR for $3"\n`, { mode: 0o755 });
}

// Collects deploy notifications (ntfy-style POSTs).
const notifications: { body: string; headers: http.IncomingHttpHeaders }[] = [];
const ntfy = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => (notifications.push({ body, headers: req.headers }), res.end()));
});
await new Promise<void>((r) => ntfy.listen(0, "127.0.0.1", r));
after(() => (ntfy.close(), rm(fakeBin, { recursive: true, force: true })));

const s = useServer({
  PATH: `${fakeBin}:${process.env.PATH}`,
  SLIPWAY_NOTIFY_URL: `http://127.0.0.1:${(ntfy.address() as { port: number }).port}/deploys`,
});

test("deploys send a notification with a link to the app", async () => {
  await s.slipway("deploy", await s.fixture("pinged", { "index.html": "x" }), "-m", "new layout");
  await new Promise((r) => setTimeout(r, 300));
  const note = notifications.at(-1)!;
  assert.match(note.body, /pinged deployed/);
  assert.match(note.body, /new layout/);
  assert.equal(note.headers.click, `http://pinged.localhost:${s.port}`);
  assert.equal(note.headers.title, "pinged");
});

test("open and qr hand the app's URL to the opener and qrencode", async () => {
  assert.equal((await s.slipway("open", "pinged")).trim(), `http://pinged.localhost:${s.port}`);
  await new Promise((r) => setTimeout(r, 200)); // the opener runs detached
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  assert.equal((await readFile(path.join(fakeBin, `${opener}.args`), "utf8")).trim(), `http://pinged.localhost:${s.port}`);
  // The packaged CLI brings its own qrencode; the checkout uses the fake one.
  const qr = await s.slipway("qr", "pinged");
  assert.ok(qr.includes(`QR for http://pinged.localhost:${s.port}`) || qr.includes("█"), qr);
});

test("info shows an app with its releases", async () => {
  const info = JSON.parse(await s.slipway("info", "pinged", "--json"));
  assert.equal(info.name, "pinged");
  assert.equal(info.releases.length, 1);
  assert.equal(info.releases[0].message, "new layout");
});

test("commands that change things can answer in JSON", async () => {
  await s.slipway("deploy", await s.fixture("jsonish", { "index.html": "x" }));
  assert.deepEqual(JSON.parse(await s.slipway("restart", "jsonish", "--json")), { restarted: "jsonish" });
  assert.deepEqual(JSON.parse(await s.slipway("pin", "jsonish", "--json")), { pinned: "jsonish" });
  assert.deepEqual(JSON.parse(await s.slipway("rm", "jsonish", "--json")), { removed: "jsonish" });
});

test("app names are sent encoded, so odd input cannot reach other routes", async () => {
  await assert.rejects(s.slipway("rm", "../tokens"), /400: app names/);
  await assert.rejects(s.slipway("logs", "a b"), /400: app names/);
});

test("unknown commands and flags fail with usage", async () => {
  await assert.rejects(promisify(execFile)(cli, ["frobnicate"], { env: s.env }), /Usage:/);
});
