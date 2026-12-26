import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { useServer } from "./helpers.ts";

// Deploys, rollbacks, restarts, removals and a shutdown that overlap on one app, under traffic.
// STRESS_SEED and STRESS_OPS repeat or lengthen a run.
const seed = Number(process.env.STRESS_SEED ?? 1);
const ops = Number(process.env.STRESS_OPS ?? 15);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const systemd = (() => {
  try {
    execFileSync("systemd-run", ["--user", "--quiet", "--wait", "--collect", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

for (const sandbox of ["none", "systemd"]) {
  const skip = process.platform !== "linux" || (sandbox === "systemd" && !systemd); // it reads /proc
  describe(`overlapping changes (sandbox: ${sandbox})`, { skip }, () => {
    const s = useServer({ SLIPWAY_SANDBOX: sandbox });
    const appDir = () => path.join(s.env.SLIPWAY_HOME!, "apps", "storm");
    const current = async () => path.basename(await readlink(path.join(appDir(), "current")).catch(() => ""));

    // The app's processes, as [pid, release]: those that run server.mjs in a release directory (tar unpacks there too).
    const release = async (pid: string) => {
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
      if (!cwd.startsWith(appDir()) || !(await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).includes("server.mjs")) return "";
      return cwd.startsWith(`${appDir()}/releases/`) ? path.basename(cwd).replace(/ \(deleted\)$/, "") : "";
    };
    const processes = async () => {
      const pids = (await readdir("/proc")).filter((f) => /^\d+$/.test(f));
      const all = await Promise.all(pids.map(async (pid) => [pid, await release(pid)]));
      return all.filter(([, r]) => r);
    };

    async function tarball(version: string, server?: string) {
      const dir = await s.fixture(`storm-${version}`, {
        "slipway.json": JSON.stringify({ start: "exec node server.mjs" }),
        "server.mjs": server ?? `import http from "node:http"; import fs from "node:fs";
          const server = http.createServer((req, res) => {
            if (req.url === "/events") { res.writeHead(200, { "content-type": "text/event-stream" }); return res.write("data: x\\n\\n"); }
            if (req.url === "/slow") return setTimeout(() => { fs.writeFileSync(process.env.DATA_DIR + "/last", "${version}"); res.end("ok"); }, 1200);
            res.end("${version}");
          }).listen(process.env.PORT, process.env.HOST);
          process.on("SIGTERM", () => server.close(() => process.exit()));`,
      });
      return execFileSync("tar", ["-czf", "-", "-C", dir, "."]);
    }

    let token = "";
    const api = async (method: string, route: string, body?: string | Buffer) => {
      token ||= (await readFile(path.join(s.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
      const headers = { authorization: `Bearer ${token}` };
      return s.request("localhost", `/api/apps/storm${route}`, { method, headers, body });
    };

    // Clients that keep opening requests until told to stop.
    function traffic(t: TestContext) {
      let on = true;
      const open = new Set<http.ClientRequest>();
      const clients = ["/events", "/events", "/slow", "/"].map(async (url) => {
        while (on) {
          await new Promise<void>((resolve) => {
            const method = url === "/slow" ? "POST" : "GET";
            const req = http.request({ host: "127.0.0.1", port: s.port, path: url, method, headers: { host: "storm.localhost" }, agent: false }, (res) =>
              res.on("error", () => {}).resume().on("close", resolve),
            );
            open.add(req.on("error", () => resolve()).on("close", () => (open.delete(req), resolve())));
            req.end();
          });
          await sleep(50);
        }
      });
      const stop = async () => {
        on = false;
        for (const req of open) req.destroy();
        await Promise.all(clients);
      };
      t.after(stop); // also when the test fails
      return stop;
    }

    // Of the releases with a process, at most one is not the live one: replaced, or not live yet.
    function watch(t: TestContext) {
      let on = true;
      const seen = { samples: 0, replaced: 0, tooMany: [] as string[] };
      const done = (async () => {
        while (on) {
          const live = await current();
          const others = (await processes()).filter(([, r]) => r !== live);
          // Counted only if all of them still run, and the same release is still live.
          const still = await Promise.all(others.map(([pid]) => release(pid)));
          if (live && live === (await current()) && still.every(Boolean)) {
            const releases = new Set(still);
            seen.samples++;
            if (releases.size === 1) seen.replaced++;
            if (releases.size > 1) seen.tooMany.push([...releases].join(" and "));
          }
          await sleep(30);
        }
      })();
      t.after(() => (on = false));
      return async () => ((on = false), await done, seen);
    }

    // Starts `ops` changes, without waiting for one before the next.
    let version = 0;
    let random = seed;
    const pick = (n: number) => (random = (random * 48271) % 2147483647) % n;
    async function storm(count: number) {
      const running: Promise<{ op: string; status: number }>[] = [];
      for (let i = 0; i < count; i++) {
        const n = pick(20);
        const [op, method, route] =
          n < 9 ? ["deploy", "PUT", ""]
          : n < 13 ? ["rollback", "POST", "/rollback"]
          : n < 16 ? ["rollback with data", "POST", "/rollback?data=1"]
          : n < 19 ? ["restart", "POST", "/restart"]
          : ["remove", "DELETE", ""];
        const body = op === "deploy" ? await tarball(`v${++version}`) : undefined;
        running.push(api(method, route, body).then((r) => ({ op, status: r.status }), () => ({ op, status: 0 })));
        await sleep(pick(500));
      }
      return running;
    }

    test("one replaced process at most, and the last change wins", async (t) => {
      assert.equal((await api("PUT", "", await tarball("v0"))).status, 200);
      const [stopTraffic, stopWatching] = [traffic(t), watch(t)];
      const running = await storm(ops);
      const last = await api("PUT", "", await tarball("last")); // most of the others are still queued
      const results = await Promise.all(running);
      const seen = await stopWatching();
      await stopTraffic();
      // A rollback has nothing to go back to right after a removal; everything else succeeds.
      for (const { op, status } of results) assert.ok(status === 200 || (op.startsWith("rollback") && [404, 409].includes(status)), `${op}: ${status}`);
      assert.deepEqual(seen.tooMany, []);
      assert.ok(seen.samples > 20 && seen.replaced > 0, JSON.stringify(seen));
      assert.equal(last.status, 200);
      assert.equal((await s.get("storm.localhost")).body, "last");

      // A restart returns when no replaced process is left; the next request starts the live release.
      assert.equal((await api("POST", "/restart")).status, 200);
      assert.deepEqual(await processes(), []);
      assert.equal((await s.get("storm.localhost")).body, "last");
      assert.equal((await api("DELETE", "")).status, 200);
      assert.deepEqual(await processes(), []);
    });

    test("stopping the server in the middle leaves no process behind", async (t) => {
      // A release that is still starting.
      let reply = "";
      const stuck = api("PUT", "", await tarball("stuck", "setInterval(() => {}, 1000);")).then((r) => (reply = `${r.status} ${r.body}`), (err) => (reply = String(err)));
      while (!reply && !(await processes()).length) await sleep(50);
      assert.equal(reply, "", "still starting");
      await s.stop();
      assert.deepEqual(await processes(), []);
      await stuck;
      await s.start();

      for (let round = 0; round < 3; round++) {
        assert.equal((await api("PUT", "", await tarball("base"))).status, 200);
        const stopTraffic = traffic(t);
        const running = await storm(4);
        await s.stop();
        assert.deepEqual(await processes(), [], `round ${round}`);
        await stopTraffic();
        await Promise.all(running);
        await s.start();
        assert.deepEqual(await processes(), []);
        const live = await current();
        if (!live) continue; // removed
        const manifest = await readFile(path.join(appDir(), "releases", live, "server.mjs"), "utf8");
        const { status, body } = await s.get("storm.localhost");
        assert.equal(status, 200, body);
        assert.ok(manifest.includes(`res.end("${body}")`), "the live release is served");
      }
    });
  });
}
