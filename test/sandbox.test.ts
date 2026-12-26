import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { useServer } from "./helpers.ts";

// Sandboxing needs a systemd user manager (not available in the Nix build sandbox).
const available = (() => {
  try {
    execFileSync("systemd-run", ["--user", "--quiet", "--wait", "--collect", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// A fake npm that tries to read the deploy token (four levels up from the release) and records its environment.
const fakeBin = await mkdtemp(path.join(os.tmpdir(), "slipway-fakebin-"));
await writeFile(
  path.join(fakeBin, "npm"),
  `#!/bin/sh\nmkdir -p node_modules\n(cat ../../../../token > node_modules/leak) 2>/dev/null\necho "env: $(env | cut -d= -f1 | tr '\\n' ' ')" > node_modules/env\n`,
  { mode: 0o755 },
);
// systemd-run, which reaches systemd only once SLIPWAY_HOME/hold-systemd-run is gone.
if (available) {
  const real = execFileSync("sh", ["-c", "command -v systemd-run"], { encoding: "utf8" }).trim();
  await writeFile(path.join(fakeBin, "systemd-run"), `#!/bin/sh\nwhile [ -e "$SLIPWAY_HOME/hold-systemd-run" ]; do sleep 0.1; done\nexec ${real} "$@"\n`, { mode: 0o755 });
}
after(() => rm(fakeBin, { recursive: true, force: true }));

const s = useServer({
  SLIPWAY_SANDBOX: available ? "systemd" : "none",
  SLIPWAY_APP_MEMORY_MAX: "256M",
  SLIPWAY_TEST_SECRET: "should-not-leak",
  PATH: `${fakeBin}:${process.env.PATH}`,
});

// A process app that reports what it can see.
const probe = {
  "slipway.json": JSON.stringify({ start: "node server.mjs" }),
  "server.mjs": `import http from "node:http"; import fs from "node:fs"; import net from "node:net"; import { spawnSync } from "node:child_process";
    fs.writeFileSync(process.env.DATA_DIR + "/port", process.env.PORT);
    const tryRead = (p) => { try { return fs.readFileSync(p, "utf8").slice(0, 20); } catch (e) { return "denied:" + e.code; } };
    const tryWrite = (p) => { try { fs.writeFileSync(p, "x"); return "written"; } catch (e) { return "denied:" + e.code; } };
    http.createServer(async (req, res) => {
      const q = new URL(req.url, "http://x").searchParams;
      res.end(JSON.stringify({
        token: tryRead(q.get("token")),
        writeRelease: tryWrite("./written"),
        writeData: tryWrite(process.env.DATA_DIR + "/written"),
        bus: fs.existsSync("/run/user/" + process.getuid() + "/bus"),
        env: Object.keys(process.env).sort(),
        signal: (() => { try { process.kill(Number(q.get("pid")), 0); return "reached"; } catch (e) { return e.code; } })(),
        shm: fs.existsSync(q.get("shm") ?? "/nonexistent"),
        abstract: await new Promise((r) => { const c = net.connect({ path: "\\0" + q.get("abstract") }, () => (c.end(), r("connected"))); c.on("error", (e) => r(e.code)); }),
        unshare: spawnSync("unshare", ["-Ur", "true"]).status,
        memoryMax: tryRead("/sys/fs/cgroup" + fs.readFileSync("/proc/self/cgroup", "utf8").trim().split(":")[2] + "/memory.max").trim(),
      }));
    }).listen(process.env.PORT, process.env.HOST);`,
};

test("sandboxed apps cannot reach the deploy token, other files or the user bus", { skip: !available }, async () => {
  await s.slipway("deploy", await s.fixture("probe", probe), "--name", "probe");
  const token = path.join(s.env.SLIPWAY_HOME!, "token");
  const shm = `/dev/shm/slipway-test-${process.pid}`;
  await writeFile(shm, "x");
  const abstract = `slipway-test-${process.pid}`;
  const listener = net.createServer().listen({ path: "\0" + abstract });
  after(() => (listener.close(), rm(shm, { force: true })));
  const query = new URLSearchParams({ token, pid: String(process.pid), shm, abstract });
  const seen = JSON.parse((await s.get("probe.localhost", `/?${query}`)).body);
  assert.notEqual(seen.signal, "reached", "cannot signal processes outside the sandbox");
  assert.equal(seen.shm, false, "private /dev/shm");
  assert.notEqual(seen.abstract, "connected", "no abstract unix sockets of the host");
  assert.notEqual(seen.unshare, 0, "no new namespaces");
  assert.match(seen.token, /^denied/);
  assert.match(seen.writeRelease, /^denied/);
  assert.equal(seen.writeData, "written");
  assert.equal(seen.bus, false);
  assert.equal(seen.memoryMax, String(256 * 1024 * 1024));
});

test("apps only get their own environment", async () => {
  await s.slipway("deploy", await s.fixture("envprobe", probe), "--name", "envprobe");
  const seen = JSON.parse((await s.get("envprobe.localhost", "/?token=/nonexistent")).body);
  assert.ok(!seen.env.some((k: string) => k.startsWith("SLIPWAY_")), seen.env.join(" "));
  for (const k of ["PORT", "HOST", "DATA_DIR", "PATH", "NODE_ENV"]) assert.ok(seen.env.includes(k), k);
  if (available) assert.ok(!seen.env.includes("DBUS_SESSION_BUS_ADDRESS"), "allowlist only in the sandbox");
});

test("npm installs run sandboxed too", { skip: !available }, async () => {
  const dir = await s.fixture("deps", { "index.html": "x", "package.json": JSON.stringify({ dependencies: { a: "1" } }) });
  await s.slipway("deploy", dir, "--name", "deps");
  const releases = path.join(s.env.SLIPWAY_HOME!, "apps", "deps", "releases");
  const [release] = await readdir(releases);
  const nm = path.join(releases, release, "node_modules");
  assert.equal(await readFile(path.join(nm, "leak"), "utf8").catch(() => ""), "");
  assert.doesNotMatch(await readFile(path.join(nm, "env"), "utf8"), /SLIPWAY_TEST_SECRET/);
});

test("sandboxed apps left behind by a killed server are stopped when it starts again", { skip: !available }, async () => {
  await s.slipway("deploy", await s.fixture("orphan", probe), "--name", "orphan");
  const port = Number(await readFile(path.join(s.env.SLIPWAY_HOME!, "apps", "orphan", "data", "port"), "utf8"));
  const listening = () =>
    new Promise((r) => net.connect(port, "127.0.0.1", function (this: net.Socket) { this.end(); r(true); }).on("error", () => r(false)));
  assert.equal(await listening(), true);
  const server = s.server!;
  server.kill("SIGKILL");
  await new Promise((r) => server.once("exit", r));
  await s.start();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await listening(), false);
});

test("a sandboxed app stopped before systemd knows its unit does not start after all", { skip: !available }, async () => {
  await s.slipway("deploy", await s.fixture("early", probe), "--name", "early");
  await s.slipway("restart", "early");
  const hold = path.join(s.env.SLIPWAY_HOME!, "hold-systemd-run");
  await writeFile(hold, "");
  const visit = s.get("early.localhost").catch(() => {});
  const log = () => readFile(path.join(s.env.SLIPWAY_HOME!, "apps", "early", "app.log"), "utf8");
  while ((await log()).match(/starting:/g)!.length < 2) await new Promise((r) => setTimeout(r, 20));
  const token = (await readFile(path.join(s.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
  const restart = s.request("localhost", "/api/apps/early/restart", { method: "POST", headers: { authorization: `Bearer ${token}` } });
  await Promise.race([restart, new Promise((r) => setTimeout(r, 8000))]); // long after a single attempt has given up
  await rm(hold);
  await Promise.all([restart, visit]);
  await new Promise((r) => setTimeout(r, 2000));
  const units = execFileSync("systemctl", ["--user", "list-units", "slipway-*-app-early-*", "--no-legend"], { encoding: "utf8" });
  assert.deepEqual(units.split("\n").filter((l) => l.includes(s.env.SLIPWAY_HOME!)), []);
});

test("start commands reach the shell unexpanded", async () => {
  const app = await s.fixture("dollar", {
    "slipway.json": JSON.stringify({ start: 'echo "port=${PORT} also=$PORT" && exec node server.mjs' }),
    "server.mjs": `import http from "node:http"; http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);`,
  });
  await s.slipway("deploy", app, "--name", "dollar");
  assert.match(await s.slipway("logs", "dollar"), /port=\d+ also=\d+/);
});
