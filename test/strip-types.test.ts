import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const tmp = await mkdtemp(path.join(os.tmpdir(), "slipway-strip-"));
after(() => rm(tmp, { recursive: true, force: true }));

const strip = (src: string, out: string) => exec(process.execPath, [path.join(root, "scripts/strip-types.mjs"), src, out]);

test("the Nix package's sources are plain JavaScript that loads without type stripping", async () => {
  await strip(path.join(root, "src"), path.join(tmp, "dist"));
  await writeFile(path.join(tmp, "package.json"), await readFile(path.join(root, "package.json")));
  const sources = await readdir(path.join(root, "src"));
  assert.deepEqual((await readdir(path.join(tmp, "dist"))).sort(), sources.map((f) => f.replace(/\.ts$/, ".js")).sort());
  // Every module links, including the ones the CLI only imports for `serve` and `relay`.
  const modules = sources.filter((f) => f.endsWith(".ts") && f !== "cli.ts").map((f) => `./dist/${f.replace(/\.ts$/, ".js")}`);
  await writeFile(path.join(tmp, "all.mjs"), modules.map((m) => `await import("${m}");\n`).join(""));
  const env = { ...process.env, SLIPWAY_HOME: path.join(tmp, "home") };
  await exec(process.execPath, ["--no-experimental-strip-types", path.join(tmp, "all.mjs")], { env });
  const { stdout } = await exec(process.execPath, ["--no-experimental-strip-types", path.join(tmp, "dist/cli.js"), "--help"], { env });
  assert.match(stdout, /slipway deploy/);
});

test("stack traces keep the source's lines and columns", async () => {
  const src = path.join(tmp, "src");
  await mkdir(src);
  await writeFile(path.join(src, "a.ts"), 'import { boom } from "./b.ts";\nboom("x");\n');
  await writeFile(
    path.join(src, "b.ts"),
    'type T = {\n  a: string;\n};\nexport function boom(t: string | T, n?: number): never { throw new Error("boom"); }\n',
  );
  await strip(src, path.join(tmp, "out"));
  await writeFile(path.join(tmp, "out/package.json"), '{"type":"module"}');
  const trace = async (file: string) => {
    const err = await exec(process.execPath, [file]).then(() => assert.fail("did not throw"), (e) => e);
    return [...String(err.stderr).matchAll(/([ab])\.[jt]s:(\d+:\d+)/g)].map((m) => `${m[1]}:${m[2]}`);
  };
  const positions = await trace(path.join(tmp, "out/a.js"));
  assert.ok(positions.length >= 2, String(positions));
  assert.deepEqual(positions, await trace(path.join(src, "a.ts")));
});
