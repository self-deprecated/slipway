import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { useServer } from "./helpers.ts";

// npm on a disk that fills up: it warns (if its log level lets it), then says all went well.
const bin = mkdtempSync(path.join(os.tmpdir(), "slipway-fakebin-"));
writeFileSync(
  path.join(bin, "npm"),
  `#!/bin/sh
case "$*" in *--loglevel=warn*) grep -q full package.json && echo "npm warn tar TAR_ENTRY_ERROR ENOSPC: no space left on device, write" >&2;; esac
grep -q odd package.json && echo "npm warn tar TAR_ENTRY_ERROR path contains '..'" >&2
i=0; while [ $i -lt 400 ]; do echo "npm warn deprecated something-$i@1.0.0: this is no longer supported" >&2; i=$((i+1)); done
mkdir node_modules; echo "added 1 package"; exit 0
`,
  { mode: 0o755 },
);
after(() => rmSync(bin, { recursive: true, force: true }));

const s = useServer({ PATH: `${bin}:${process.env.PATH}` });
const app = (name: string) => path.join(s.env.SLIPWAY_HOME!, "apps", name);
const server = (body: string) => `import http from "node:http"; import fs from "node:fs"; ${body}
  http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, process.env.HOST);`;

test("an app starts without a pid file, and one that then fails doesn't end the server", { skip: process.getuid?.() === 0 && "root can write anywhere" }, async () => {
  const files = { "server.mjs": server(`if (fs.existsSync(process.env.DATA_DIR + "/fail")) process.exit(1);`) };
  await s.slipway("deploy", await s.fixture("frail", files), "--name", "frail", "--start", "node server.mjs");
  await s.slipway("restart", "frail"); // stopped until the next request
  const fail = path.join(app("frail"), "data", "fail");
  await writeFile(fail, "");
  chmodSync(app("frail"), 0o555);
  try {
    assert.equal((await s.get("frail.localhost")).status, 502);
    await sleep(500);
    assert.equal(s.server!.exitCode, null);
    await rm(fail);
    assert.equal((await s.get("frail.localhost")).body, "ok");
    assert.deepEqual((await readdir(app("frail"))).filter((f) => f.startsWith("pid-")), []);
  } finally {
    chmodSync(app("frail"), 0o755);
  }
});

test("a deploy fails when npm couldn't write a package's files, though npm says it succeeded", async () => {
  const files = (dependency: string) => ({ "server.mjs": server(""), "package.json": JSON.stringify({ dependencies: { [dependency]: "1.0.0" } }) });
  const deploy = async (dependency: string) => s.slipway("deploy", await s.fixture(dependency, files(dependency)), "--name", "deps", "--start", "node server.mjs");
  await deploy("odd"); // other warnings about an archive are npm's business
  assert.equal((await s.get("deps.localhost")).body, "ok");
  await assert.rejects(deploy("full"), /npm install .* failed: TAR_ENTRY_ERROR ENOSPC: no space left on device/);
  assert.equal((await s.get("deps.localhost")).body, "ok");
  assert.equal((await readdir(path.join(app("deps"), "releases"))).length, 1);
});
