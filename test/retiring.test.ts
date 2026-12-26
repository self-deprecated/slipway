import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { useServer } from "./helpers.ts";

// What happens to the process a new release replaces while it still has a response open.
const s = useServer();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const appFile = (name: string, ...rest: string[]) => path.join(s.env.SLIPWAY_HOME!, "apps", name, ...rest);

// /slow answers after `ms`, with a file read from its release and one written to DATA_DIR just before.
const app = (version: string, ms = 3000) => ({
  "slipway.json": JSON.stringify({ start: "exec node server.mjs" }),
  "asset.txt": `asset ${version}`,
  "server.mjs": `import http from "node:http"; import fs from "node:fs";
    fs.writeFileSync(process.env.DATA_DIR + "/port-${version}", process.env.PORT);
    http.createServer((req, res) => {
      if (req.url !== "/slow") return res.end("${version}");
      res.write("${version} ");
      setTimeout(() => {
        fs.writeFileSync(process.env.DATA_DIR + "/late", "${version}");
        res.end(fs.readFileSync("asset.txt"));
      }, ${ms});
    }).listen(process.env.PORT, process.env.HOST);`,
});

// By port, not pid: in the sandbox, pids are those of its own namespace.
const listening = (port: number) =>
  new Promise<boolean>((r) => net.connect(port, "127.0.0.1", function (this: net.Socket) { this.end(); r(true); }).on("error", () => r(false)));

// Deploy v1, open /slow on it, and replace it with v2.
async function replaced(name: string, ms?: number) {
  await s.slipway("deploy", await s.fixture(`${name}-v1`, app("v1", ms)), "--name", name);
  const port = Number(await readFile(appFile(name, "data", "port-v1"), "utf8"));
  const state = { done: false };
  const slow = s.get(`${name}.localhost`, "/slow").then((r) => r.body, () => "cut off").finally(() => (state.done = true));
  await sleep(200);
  await s.slipway("deploy", await s.fixture(`${name}-v2`, app("v2")), "--name", name);
  return { slow, state, port };
}

test("a redeploy returns once the new release is live, and open responses still finish", async () => {
  const { slow, state, port } = await replaced("swap", 8000);
  assert.equal(state.done, false, "deploy did not wait for the open response");
  assert.equal((await s.get("swap.localhost")).body, "v2");
  assert.equal(await listening(port), true);
  assert.equal(await slow, "v1 asset v1");
  for (let i = 0; i < 100 && (await listening(port)); i++) await sleep(50);
  assert.equal(await listening(port), false, "stopped once it had answered");
});

for (const [what, ...args] of [["restart"], ["env", "set", "KEY=value"], ["access", "owners"], ["rm"]]) {
  test(`${what} waits for the replaced process`, async () => {
    const name = `wait-${what}`;
    const { slow, port } = await replaced(name);
    await s.slipway(what, name, ...args);
    assert.equal(await listening(port), false);
    assert.equal(await slow, "v1 asset v1");
    if (what === "rm") assert.ok(!(await readdir(appFile("."))).includes(name));
  });
}

test("the next deploy waits for the replaced process before it snapshots the data", async () => {
  const { slow, port } = await replaced("again");
  await s.slipway("deploy", await s.fixture("again-v3", app("v3")), "--name", "again");
  assert.equal(await listening(port), false);
  assert.equal(await slow, "v1 asset v1");
  const v2 = (await readdir(appFile("again", "snapshots"))).sort().at(-1)!;
  assert.equal(await readFile(appFile("again", "snapshots", v2, "late"), "utf8"), "v1");
});

test("rollback --with-data waits, so the replaced process cannot write to the restored data", async () => {
  const { slow } = await replaced("back");
  const v2 = (await readdir(appFile("back", "releases"))).sort().at(-1)!;
  await s.slipway("rollback", "back", "--with-data");
  assert.equal(await slow, "v1 asset v1");
  assert.equal((await s.get("back.localhost")).body, "v1");
  assert.ok(!(await readdir(appFile("back", "data"))).includes("late"));
  assert.equal(await readFile(appFile("back", "snapshots", v2, "late"), "utf8"), "v1", "its last write is in the snapshot taken first");
});

test("a release is not pruned while its process still serves from it", async () => {
  for (let i = 1; i <= 5; i++) await s.slipway("deploy", await s.fixture(`old-v${i}`, app(`v${i}`)), "--name", "old");
  const v1 = (await readdir(appFile("old", "releases"))).sort()[0];
  await s.slipway("rollback", "old", v1);
  const slow = s.get("old.localhost", "/slow");
  await sleep(200);
  await s.slipway("deploy", await s.fixture("old-v6", app("v6")), "--name", "old");
  assert.equal((await slow).body, "v1 asset v1");
  const releases = () => readdir(appFile("old", "releases"));
  for (let i = 0; i < 100 && (await releases()).includes(v1); i++) await sleep(50);
  assert.equal((await releases()).length, 5, "pruned afterwards");
});

test("a replaced process is stopped with the server, and after a crash of the server", async () => {
  const first = await replaced("quit", 60_000);
  assert.equal(await listening(first.port), true);
  const start = Date.now();
  await s.stop();
  assert.ok(Date.now() - start < 10_000, "did not wait for the open response");
  assert.equal(await listening(first.port), false);
  assert.equal(await first.slow, "cut off");
  await s.start();

  const second = await replaced("crash", 60_000);
  const server = s.server!;
  server.kill("SIGKILL");
  await new Promise((r) => server.once("exit", r));
  assert.equal(await listening(second.port), true, "still running");
  await s.start();
  await sleep(500);
  assert.equal(await listening(second.port), false);
});
