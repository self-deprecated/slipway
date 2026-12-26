import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { config } from "../src/config.ts";
import { t3Send } from "../src/t3.ts";
import { useServer } from "./helpers.ts";

const home = mkdtempSync(path.join(os.tmpdir(), "slipway-queue-"));
const bin = path.join(home, "t3");
writeFileSync(bin, `#!/bin/sh
if [ "$1" = auth ]; then echo test-token; exit 0; fi
[ "$1 $2 $4 $5" = "thread send - --json" ] || exit 1
cat >> "${home}/sent"
echo '{"delivery":"queued","threadId":"'$3'","runId":"queued-'$3'"}'
`, { mode: 0o755 });
const s = useServer({ SLIPWAY_T3_BIN: bin, T3CODE_HOME: home, SLIPWAY_YAYNAY_IDLE_S: "60" });

const commands: Record<string, unknown>[] = [];
let refuse = false;
// Threads whose persistent run is still starting: what each look at the runs finds (the last one repeats).
type Look = { active?: string; model?: string; queued?: string; hangUp?: boolean };
const starting: Record<string, Look[]> = {
  soon: [{}, {}, { active: "running" }],
  finished: [{}, { queued: "running", active: "completed" }],
  cancelled: [{}, { queued: "cancelled" }],
  replaced: [{}, { active: "running", model: "gpt-6.3" }],
  closed: [{ hangUp: true }],
  never: [{}],
};
const looks: Record<string, number> = {};
function reply({ id, tag, payload }: { id: string; tag: string; payload: Record<string, string> }) {
  const thread = payload.threadId;
  let value: unknown;
  if (tag === "orchestration.getThreadProjection") {
    assert.deepEqual(payload.fields, ["runs"]);
    if (starting[thread]) {
      const look = starting[thread][Math.min((looks[thread] = (looks[thread] ?? 0) + 1), starting[thread].length) - 1];
      const modelSelection = { model: look.model ?? "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "persistent" }] };
      const runs = [{ id: "active", status: look.active ?? "starting", modelSelection }, { id: "queued-" + thread, status: look.queued ?? "queued", modelSelection }];
      return { _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { runs } }, hangUp: look.hangUp };
    }
    const options = [{ id: "reasoningEffort", value: thread === "ordinary" ? "high" : "persistent" }];
    value = { runs: [
      { id: "unrelated", status: "queued" },
      { id: "active", status: "running", modelSelection: { model: "gpt-6.3-astra", options } },
      { id: "queued-" + thread, status: thread === "gone" ? "cancelled" : "queued" },
    ] };
  } else {
    assert.equal(tag, "orchestration.dispatchCommand");
    commands.push(payload);
    if (refuse) return { _tag: "Exit", requestId: id, exit: { _tag: "Failure" } };
    value = { sequence: 12 };
  }
  return { _tag: "Exit", requestId: id, exit: { _tag: "Success", value } };
}

// T3's local socket. These requests and replies each fit in one small text frame.
const server = http.createServer();
server.on("upgrade", (req, socket) => {
  assert.equal(req.url, "/ws?orchestrationProtocol=2");
  assert.equal(req.headers.authorization, "Bearer test-token");
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 6) return;
    if (buf[0] === 0x88) return socket.end();
    const length = (buf[1] & 127) === 126 ? buf.readUInt16BE(2) : buf[1] & 127;
    const start = length >= 126 ? 8 : 6;
    if (buf.length < start + length) return;
    const data = buf.subarray(start, start + length);
    for (let i = 0; i < length; i++) data[i] ^= buf[start - 4 + i % 4];
    buf = buf.subarray(start + length);
    const { hangUp, ...answer } = reply(JSON.parse(data.toString())) as { hangUp?: boolean };
    const body = Buffer.from(JSON.stringify(answer));
    const head = body.length < 126 ? [129, body.length] : [129, 126, body.length >> 8, body.length & 255];
    socket.write(Buffer.concat([Buffer.from(head), body]));
    if (hangUp) socket.end();
  });
});

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  mkdirSync(path.join(home, "userdata"));
  writeFileSync(path.join(home, "userdata/server-runtime.json"), JSON.stringify({ origin }));
});
after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

async function answer(thread: string) {
  const { cards } = JSON.parse(await s.slipway("yaynay", "push", "--question", "Go?", "--batch", thread, "--thread", thread, "--json"));
  const res = await s.request("localhost", `/yaynay/api/batches/${thread}/cards/${cards[0].id}/verdict`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ verdict: "yay" }),
  });
  assert.equal(res.status, 200);
  return cards[0].id as string;
}

async function send(thread: string) {
  const res = await s.request("localhost", `/yaynay/api/batches/${thread}/send`, {
    method: "POST", headers: { "content-type": "application/json" },
  });
  return JSON.parse(res.body).delivery;
}

test("delivery prefers the running T3, falling back only when the helper is absent", async (t) => {
  const dir = path.join(home, "bin");
  mkdirSync(dir);
  const originalPath = process.env.PATH!;
  const originalBin = config.t3Bin;
  t.after(() => {
    process.env.PATH = originalPath;
    config.t3Bin = originalBin;
  });
  process.env.PATH = dir;
  config.t3Bin = undefined;
  const stub = (name: string, script: string) =>
    writeFileSync(path.join(dir, name), "#!/bin/sh\n" + script, { mode: 0o755 });
  stub("t3", 'read -r message; echo "default $message"');
  assert.equal(await t3Send("thread", "feedback\n"), "default feedback\n");

  stub("t3-running", 'read -r message; echo "running $message"');
  assert.equal(await t3Send("thread", "feedback\n"), "running feedback\n");
  stub("t3-running", 'echo "send failed"; exit 1');
  await assert.rejects(t3Send("thread", "feedback"), /t3-running exited 1: send failed/);

  config.t3Bin = "t3";
  assert.equal(await t3Send("thread", "feedback\n"), "default feedback\n");
  config.t3Bin = "missing";
  await assert.rejects(t3Send("thread", "feedback"), /ENOENT/);
});

test("ordinary turns keep their queue and a message that already left it stays alone", async () => {
  for (const thread of ["ordinary", "gone"]) {
    await answer(thread);
    assert.equal((await send(thread)).state, "delivered");
  }
  assert.deepEqual(commands, []);
});

test("Persistent Astra gets just the queued summary, retrying promotion after restart without another send", async () => {
  await answer("persistent");
  refuse = true;
  assert.equal((await send("persistent")).state, "failed");
  assert.equal(commands.length, 1);
  refuse = false;
  await s.stop();
  await s.start();
  assert.equal((await send("persistent")).state, "delivered");
  assert.equal(commands.length, 2);
  for (const { commandId, ...command } of commands) {
    assert.ok(commandId);
    assert.deepEqual(command, {
      type: "queued-message.promote-to-steer", threadId: "persistent",
      queuedRunId: "queued-persistent", targetRunId: "active", unattended: true,
    });
  }
  assert.equal(readFileSync(path.join(home, "sent"), "utf8").match(/Yay\/Nay: persistent/g)?.length, 1);
});

describe("a persistent run that is still starting", { concurrency: true }, () => {
  const sentTo = (thread: string) => readFileSync(path.join(home, "sent"), "utf8").match(new RegExp(`Yay/Nay: ${thread}`, "g"))?.length;
  const moved = (thread: string) => commands.filter((c) => c.threadId === thread);

  test("gets the queued summary as soon as it runs, once", async () => {
    await answer("soon");
    assert.equal((await send("soon")).state, "delivered");
    assert.equal(looks.soon, 3);
    assert.equal(moved("soon").length, 1);
    assert.equal(moved("soon")[0].unattended, true);
    assert.equal(sentTo("soon"), 1);
  });

  test("moves nothing when it finishes, or the message or model changes, meanwhile", async () => {
    await Promise.all(["finished", "cancelled", "replaced"].map(async (thread) => {
      await answer(thread);
      assert.equal((await send(thread)).state, "delivered");
      assert.equal(looks[thread], 2);
      assert.deepEqual(moved(thread), []);
      assert.equal(sentTo(thread), 1);
    }));
  });

  test("fails at once when T3 hangs up meanwhile", async () => {
    await answer("closed");
    const started = Date.now();
    const { state, error } = await send("closed");
    assert.deepEqual([state, error], ["failed", "Lost connection to T3"]);
    assert.ok(Date.now() - started < 12_000); // not the 15 s limit
    assert.equal(looks.closed, 1);
  });

  test("keeps the back-off when it never gets ready, and undo doesn't wait for it", async () => {
    const id = await answer("never");
    let done = false;
    const sending = send("never").finally(() => (done = true));
    while (!looks.never) await new Promise((r) => setTimeout(r, 20));
    const undo = await s.request("localhost", `/yaynay/api/batches/never/cards/${id}/verdict`, { method: "DELETE", headers: { "content-type": "application/json" } });
    assert.equal(undo.status, 200);
    assert.equal(done, false);
    await sending;
    assert.equal(looks.never, 11);
    assert.deepEqual(moved("never"), []);
    assert.equal(sentTo("never"), 1);
  });
});
