import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cli } from "./helpers.ts";

const read = (file: string) => readFile(path.resolve(import.meta.dirname, "..", file), "utf8");
const skill = await read("skill/slipway/SKILL.md");

test("every command and flag the skill teaches exists in the CLI", async () => {
  const usage = (await promisify(execFile)(cli, ["help"])).stdout;
  const commands = new Set([...skill.matchAll(/`?slipway ([a-z]+)/g)].map((m) => m[1]));
  assert.ok(commands.size >= 10, `only ${[...commands]}`);
  for (const command of commands) assert.match(usage, new RegExp(`slipway ${command}\\b`), `slipway ${command}`);
  const notOurs = new Set(["--omit"]); // npm's, quoted in the skill
  const flags = new Set([...skill.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)].map((m) => m[1]).filter((f) => !notOurs.has(f)));
  assert.ok(flags.size >= 6, `only ${[...flags]}`);
  for (const flag of flags) assert.ok(usage.includes(flag), flag);
});

test("the slipway.json keys the skill names are the ones the server reads", async () => {
  const server = await read("src/server.ts");
  const manifest = /type Manifest = \{([^}]*)\}/.exec(server)![1];
  const keys = [...skill.matchAll(/`"([a-zA-Z]+)":/g)].map((m) => m[1]).filter((k) => k !== "name");
  assert.ok(keys.length >= 3, `only ${keys}`);
  for (const key of keys) assert.ok(manifest.includes(`${key}?:`), key);
});

test("the skill lists every static output directory detection looks for", async () => {
  const detect = await read("src/detect.ts");
  const outputs = JSON.parse(/STATIC_OUTPUTS = (\[[^\]]*\])/.exec(detect)![1]);
  for (const dir of outputs) assert.ok(skill.includes(`\`${dir}/\``), dir);
});
