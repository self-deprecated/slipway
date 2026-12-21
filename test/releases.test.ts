import assert from "node:assert/strict";
import { readdir, utimes } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { useServer } from "./helpers.ts";

const s = useServer();

// A process app that answers with its version and pid; `health` sets what /healthz returns.
const versioned = (version: string, opts: { health?: number; listen?: boolean } = {}) => ({
  "slipway.json": JSON.stringify({ start: "node server.mjs", healthPath: "/healthz" }),
  "server.mjs": `import http from "node:http";
    if (${opts.listen === false}) { console.log("crashing ${version}"); process.exit(1); }
    http.createServer((req, res) => {
      if (req.url === "/healthz") { res.statusCode = ${opts.health ?? 200}; return res.end("health"); }
      if (req.url === "/slow") return setTimeout(() => res.end("${version} slow"), 1500);
      if (req.url === "/") { res.writeHead(302, { location: "https://login.invalid/" }); return res.end(); }
      res.end("${version} " + process.pid);
    }).listen(process.env.PORT, process.env.HOST);`,
});

test("a redeploy that fails to start leaves the running version untouched", async () => {
  await s.slipway("deploy", await s.fixture("keep-v1", versioned("v1")), "--name", "keep");
  const before = (await s.get("keep.localhost", "/v")).body;
  assert.match(before, /^v1 /);

  await assert.rejects(s.slipway("deploy", await s.fixture("keep-v2", versioned("v2", { listen: false })), "--name", "keep"), /crashing v2/);
  assert.equal((await s.get("keep.localhost", "/v")).body, before, "same version, same process");

  await assert.rejects(s.slipway("deploy", await s.fixture("keep-v3", versioned("v3", { health: 500 })), "--name", "keep"), /health check/);
  assert.equal((await s.get("keep.localhost", "/v")).body, before);
  assert.equal((await readdir(path.join(s.env.SLIPWAY_HOME!, "apps", "keep", "releases"))).length, 1);
});

test("a redeploy lets requests in flight on the old version finish", async () => {
  await s.slipway("deploy", await s.fixture("swap-v1", versioned("v1")), "--name", "swap");
  const slow = s.get("swap.localhost", "/slow");
  await new Promise((r) => setTimeout(r, 200));
  await s.slipway("deploy", await s.fixture("swap-v2", versioned("v2")), "--name", "swap");
  assert.deepEqual(await slow.then((r) => [r.status, r.body]), [200, "v1 slow"]);
  assert.match((await s.get("swap.localhost", "/v")).body, /^v2 /);
});

test("the health check does not follow redirects, and a bare healthPath works", async () => {
  // versioned() answers / with a redirect to an unreachable host.
  const files = versioned("r1");
  files["slipway.json"] = JSON.stringify({ start: "node server.mjs" });
  await s.slipway("deploy", await s.fixture("redir", files), "--name", "redir");
  files["slipway.json"] = JSON.stringify({ start: "node server.mjs", healthPath: "healthz" });
  await s.slipway("deploy", await s.fixture("redir2", files), "--name", "redir");
});

test("release times come from the deploy, not the uploaded files", async () => {
  const dir = await s.fixture("old-files", { "index.html": "x" });
  await utimes(dir, new Date("2020-01-01"), new Date("2020-01-01"));
  await s.slipway("deploy", dir, "--name", "dated");
  const [release] = JSON.parse(await s.slipway("releases", "dated", "--json"));
  assert.ok(Date.now() - Date.parse(release.created) < 60_000, release.created);
  const [app] = JSON.parse(await s.slipway("list", "--json")).filter((a: { name: string }) => a.name === "dated");
  assert.ok(Date.now() - Date.parse(app.updated) < 60_000, app.updated);
});

test("releases can be listed and rolled back", async () => {
  await s.slipway("deploy", await s.fixture("roll-a", { "index.html": "A" }), "--name", "roll");
  await s.slipway("deploy", await s.fixture("roll-b", { "index.html": "B" }), "--name", "roll");

  const releases = JSON.parse(await s.slipway("releases", "roll", "--json"));
  assert.equal(releases.length, 2);
  assert.deepEqual(
    releases.map((r: { current: boolean }) => r.current),
    [true, false],
    "newest first, B is live",
  );

  assert.match(await s.slipway("rollback", "roll"), new RegExp(`roll → ${releases[1].id}`));
  assert.equal((await s.get("roll.localhost")).body, "A");
  await assert.rejects(s.slipway("rollback", "roll"), /no earlier release/);

  await s.slipway("rollback", "roll", releases[0].id);
  assert.equal((await s.get("roll.localhost")).body, "B");
});

test("rolling back a process app starts the old release", async () => {
  await s.slipway("deploy", await s.fixture("rp-v1", versioned("v1")), "--name", "rp");
  await s.slipway("deploy", await s.fixture("rp-v2", versioned("v2")), "--name", "rp");
  await s.slipway("rollback", "rp");
  assert.match((await s.get("rp.localhost", "/v")).body, /^v1 /);
});

test("the five newest releases are kept", async () => {
  for (let i = 0; i < 7; i++) await s.slipway("deploy", await s.fixture(`many${i}`, { "index.html": String(i) }), "--name", "many");
  assert.equal((await readdir(path.join(s.env.SLIPWAY_HOME!, "apps", "many", "releases"))).length, 5);
  assert.equal((await s.get("many.localhost")).body, "6");
});
