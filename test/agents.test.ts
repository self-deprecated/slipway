import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { nativeAgent } from "../src/agents.ts";
import { useServer } from "./helpers.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "slipway-agents-"));
const bin = path.join(dir, "switchyard"), policy = path.join(dir, "agents.json"), calls = path.join(dir, "calls");
const fail = path.join(dir, "fail");
writeFileSync(policy, "{}");
writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const r = JSON.parse(fs.readFileSync(0, "utf8"));
if (process.argv.length !== 4 || process.argv[2] !== ${JSON.stringify(policy)} || process.env.SLIPWAY_PROXY_SECRET) process.exit(1);
if (r.agent === "t3" && process.env.T3_CLI !== ${JSON.stringify(path.join(dir, "t3"))}) process.exit(1);
if (r.version !== 1 || (r.action === "send" && r.source !== "Slipway")) process.exit(1);
if (r.action === "list") {
  console.log(JSON.stringify({ok:true,sessions:[{id:r.agent+":abc",title:"Draft",group:"Studio",status:"idle",updatedAt:"now"}]}));
} else {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(r)+"\\n");
  console.log(fs.existsSync(${JSON.stringify(fail)}) ? '{"ok":false,"unknown":true,"error":"private transcript"}' : '{"ok":true}');
}
`, { mode: 0o755 });
const t3 = path.join(dir, "t3");
writeFileSync(t3, `#!/bin/sh\ncat >> "${dir}/t3.log"\necho '{"delivery":"started"}'\n`, { mode: 0o755 });
const s = useServer({ SLIPWAY_AGENT_BIN: bin, SLIPWAY_AGENT_POLICY: policy, SLIPWAY_T3_BIN: t3, SLIPWAY_YAYNAY_IDLE_S: "60", SLIPWAY_PROXY_SECRET: "server-only" });
after(() => rmSync(dir, { recursive: true, force: true }));
const sent = () => readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
async function page(route: string, method = "GET", data?: object) {
  const res = await s.request("localhost", route, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  assert.equal(res.status, 200, res.body);
  return JSON.parse(res.body);
}

test("session discovery is local and review targets are explicit", async () => {
  for (const agent of ["codex", "claude", "pi", "cursor", "opencode", "gemini", "copilot", "t3", "antigravity", "vscode"]) {
    assert.equal(JSON.parse(await s.slipway("sessions", agent, "--json"))[0].id, agent + ":abc");
  }
  assert.match(await s.slipway("sessions", "claude"), /claude:abc .*Studio · Draft/);
  const push = (id: string) => s.slipway("yaynay", "push", "--question", "Go?", "--thread", id);
  await assert.rejects(push("unknown:abc"), /agent:session/);
  await assert.rejects(push("codex:--bad"), /agent:session/);
  rmSync(policy);
  await assert.rejects(push("pi:abc"), /SLIPWAY_AGENT_POLICY/);
  writeFileSync(policy, "{}");
});

test("Copy preserves the native receipt key on restart and never falls through to T3", async () => {
  const file = path.join(dir, "post.md");
  writeFileSync(file, "Hello.");
  await s.slipway("copy", "new", "draft", "--file", file, "--thread", "codex:abc");
  const route = "/copy/api/items/draft";
  await page(route + "/draft", "PUT", { base: 1, text: "Hello.", notes: [{ id: "n1", text: "Friendlier" }] });
  writeFileSync(fail, "");
  await page(route + "/send", "POST");
  async function until(state: string) {
    for (let n = 0; n < 100; n++) {
      const item = await page(route);
      if (item.status.agent?.state === state) return item;
      await sleep(50);
    }
    assert.fail("expected " + state);
  }
  const failed = await until("failed");
  assert.doesNotMatch(failed.status.agent.error, /private transcript/);
  assert.equal(failed.outbox.length, 1);
  await s.stop();
  rmSync(fail);
  await s.start();
  assert.equal((await until("delivered")).outbox.length, 0);
  const [first, second] = sent();
  assert.equal(first.agent, "codex");
  assert.equal(first.id, "codex:abc");
  assert.match(first.message, /Friendlier/);
  assert.match(first.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(first, second);
  assert.equal(existsSync(path.join(dir, "t3.log")), false);
});

test("a mixed batch keeps a failed summary separate from later answers and T3", async () => {
  const file = path.join(dir, "cards.json");
  writeFileSync(file, JSON.stringify(["First", "Second", "Third"].map((question, i) => ({
    batch: "mixed", question, thread: i === 2 ? "mcp:launch:123456" : "claude:abc",
  }))));
  const { cards } = JSON.parse(await s.slipway("yaynay", "push", "--file", file, "--json"));
  const route = "/yaynay/api/batches/mixed";
  const answer = (n: number) => page(route + "/cards/" + cards[n].id + "/verdict", "PUT", { verdict: "yay" });
  await answer(0);
  writeFileSync(fail, "");
  assert.equal((await page(route + "/send", "POST")).delivery.state, "failed");
  const first = sent().at(-1);
  await answer(1);
  await answer(2);
  rmSync(fail);
  const result = await page(route + "/send", "POST");
  assert.equal(result.delivery.state, "delivered");
  assert.deepEqual(result.threads.sort(), ["claude:abc", "mcp:launch:123456"]);
  const [retry, second] = sent().slice(-2);
  assert.deepEqual(retry, first);
  assert.notEqual(first.key, second.key);
  assert.match(first.message, /First/);
  assert.match(second.message, /Second/);
  assert.doesNotMatch(second.message, /First|Third/);
  const t3log = readFileSync(path.join(dir, "t3.log"), "utf8");
  assert.match(t3log, /Third/);
  assert.doesNotMatch(t3log, /First|Second/);
});

test("an explicitly prefixed T3 session uses Switchyard without falling back to plain T3", async () => {
  const { cards } = JSON.parse(await s.slipway("yaynay", "push", "--batch", "prefixed", "--question", "Send via Switchyard?", "--thread", "t3:abc", "--json"));
  const route = "/yaynay/api/batches/prefixed";
  await page(route + "/cards/" + cards[0].id + "/verdict", "PUT", { verdict: "yay" });
  writeFileSync(fail, "");
  try {
    assert.equal((await page(route + "/send", "POST")).delivery.state, "failed");
    assert.equal(sent().at(-1).id, "t3:abc");
    if (existsSync(path.join(dir, "t3.log"))) assert.doesNotMatch(readFileSync(path.join(dir, "t3.log"), "utf8"), /Send via Switchyard/);
  } finally { rmSync(fail); }
});


test("Switchyard accepts opaque T3 launch and VS Code session ids without decoding them", () => {
  assert.equal(nativeAgent("t3:launch:" + "folder%2F".repeat(45)), "t3");
  assert.equal(nativeAgent("vscode:one~two"), "vscode");
  assert.throws(() => nativeAgent("t3:launch:%invalid"));
});
