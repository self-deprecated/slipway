import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { useServer } from "./helpers.ts";

const s = useServer();

// Counts visits in a SQLite database (WAL mode) and a plain file in DATA_DIR.
const counter = (version: string) => ({
  "slipway.json": JSON.stringify({ start: "node server.mjs" }),
  "server.mjs": `import http from "node:http"; import fs from "node:fs"; import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.env.DATA_DIR + "/app.db");
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS visits (v TEXT)");
    http.createServer((req, res) => {
      if (req.url === "/") return res.end("ok");
      db.prepare("INSERT INTO visits VALUES (?)").run("${version}");
      fs.writeFileSync(process.env.DATA_DIR + "/last", "${version}");
      res.end("${version} " + db.prepare("SELECT count(*) AS n FROM visits").get().n);
    }).listen(process.env.PORT, process.env.HOST);`,
});

const snapshots = (name: string) => readdir(path.join(s.env.SLIPWAY_HOME!, "apps", name, "snapshots")).catch(() => []);

test("each deploy snapshots the app's data, and rollback can restore it", async () => {
  await s.slipway("deploy", await s.fixture("c-v1", counter("v1")), "--name", "count");
  assert.equal((await s.get("count.localhost", "/visit")).body, "v1 1");
  assert.equal((await s.get("count.localhost", "/visit")).body, "v1 2");
  const [v1] = JSON.parse(await s.slipway("releases", "count", "--json"));

  await s.slipway("deploy", await s.fixture("c-v2", counter("v2")), "--name", "count");
  assert.equal((await s.get("count.localhost", "/visit")).body, "v2 3");

  // The snapshot holds the data as v1 left it, including rows still in the WAL.
  assert.deepEqual(await snapshots("count"), [v1.id]);
  const db = new DatabaseSync(path.join(s.env.SLIPWAY_HOME!, "apps", "count", "snapshots", v1.id, "app.db"), { readOnly: true });
  assert.equal((db.prepare("SELECT count(*) AS n FROM visits").get() as { n: number }).n, 2);
  db.close();

  const releases = JSON.parse(await s.slipway("releases", "count", "--json"));
  assert.deepEqual(
    releases.map((r: { data: boolean }) => r.data),
    [false, true],
  );

  // --with-data brings back the data as v1 left it; a plain rollback keeps the current data.
  await s.slipway("rollback", "count", "--with-data");
  assert.equal((await s.get("count.localhost", "/visit")).body, "v1 3");
  await s.slipway("rollback", "count", releases[0].id);
  assert.equal((await s.get("count.localhost", "/visit")).body, "v2 4");
});

test("rolling back with data needs a snapshot of that release", async () => {
  await s.slipway("deploy", await s.fixture("n-v1", { "index.html": "a" }), "--name", "nodata");
  await s.slipway("deploy", await s.fixture("n-v2", { "index.html": "b" }), "--name", "nodata");
  await assert.rejects(s.slipway("rollback", "nodata", "--with-data"), /no data snapshot/);
});

test("snapshots are pruned with their releases", async () => {
  for (let i = 0; i < 7; i++) await s.slipway("deploy", await s.fixture(`p${i}`, counter(`p${i}`)), "--name", "pruned");
  const releases = (await readdir(path.join(s.env.SLIPWAY_HOME!, "apps", "pruned", "releases"))).sort();
  const snaps = await snapshots("pruned");
  assert.equal(releases.length, 5);
  assert.ok(snaps.length > 0);
  assert.ok(snaps.every((id) => releases.includes(id)), "no snapshot outlives its release");
});

test("snapshots keep ordinary files named like SQLite sidecars", async () => {
  await s.slipway("deploy", await s.fixture("side-v1", counter("v1")), "--name", "side");
  const data = path.join(s.env.SLIPWAY_HOME!, "apps", "side", "data");
  await mkdir(path.join(data, "x-wal"), { recursive: true });
  await writeFile(path.join(data, "x-wal", "f"), "f");
  await writeFile(path.join(data, "notes-journal"), "n");
  await s.slipway("deploy", await s.fixture("side-v2", counter("v2")), "--name", "side");
  const [v1] = await snapshots("side");
  const snap = path.join(s.env.SLIPWAY_HOME!, "apps", "side", "snapshots", v1);
  assert.equal(await readFile(path.join(snap, "x-wal", "f"), "utf8"), "f");
  assert.equal(await readFile(path.join(snap, "notes-journal"), "utf8"), "n");
});

test("a database under constant writes (rollback journal) is still snapshotted", async () => {
  const busy = {
    "slipway.json": JSON.stringify({ start: "node server.mjs" }),
    "server.mjs": `import http from "node:http"; import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.env.DATA_DIR + "/busy.db");
      db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS t (v BLOB)");
      const insert = db.prepare("INSERT INTO t VALUES (randomblob(4096))");
      for (let i = 0; i < 2000; i++) insert.run();
      const write = () => { db.exec("BEGIN"); for (let i = 0; i < 50; i++) insert.run(); db.exec("COMMIT"); setImmediate(write); };
      write();
      http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);`,
  };
  await s.slipway("deploy", await s.fixture("busy-v1", busy), "--name", "busy");
  await s.slipway("deploy", await s.fixture("busy-v2", busy), "--name", "busy");
  assert.equal((await snapshots("busy")).length, 1);
});

test("a rollback --with-data that fails to start puts the current data back", async () => {
  // v1 refuses to start once its data holds "poison", which it writes on request.
  const app = (version: string) => ({
    "slipway.json": JSON.stringify({ start: "node server.mjs" }),
    "server.mjs": `import http from "node:http"; import fs from "node:fs";
      const dir = process.env.DATA_DIR;
      if ("${version}" === "v1" && fs.existsSync(dir + "/poison")) process.exit(1);
      if ("${version}" === "v2") { fs.rmSync(dir + "/poison", { force: true }); fs.writeFileSync(dir + "/last", "v2"); }
      http.createServer((req, res) => {
        if (req.url === "/poison") fs.writeFileSync(dir + "/poison", "");
        res.end("${version}");
      }).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", await s.fixture("poison-v1", app("v1")), "--name", "poison");
  await s.get("poison.localhost", "/poison");
  await s.slipway("deploy", await s.fixture("poison-v2", app("v2")), "--name", "poison");

  await assert.rejects(s.slipway("rollback", "poison", "--with-data"), /failed to start/);
  const data = path.join(s.env.SLIPWAY_HOME!, "apps", "poison", "data");
  assert.equal(await readFile(path.join(data, "last"), "utf8"), "v2");
  assert.equal((await s.get("poison.localhost")).body, "v2");
});
