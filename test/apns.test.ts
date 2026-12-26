import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { apns } from "../src/apns.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "slipway-apns-"));
const keyFile = path.join(dir, "key.p8");
writeFileSync(keyFile, generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }));
const closers: (() => void)[] = [() => rmSync(dir, { recursive: true, force: true })];
after(() => closers.forEach((close) => close()));

const listen = async (server: net.Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
};

// A stand-in APNs behind a proxy that can go silent: what's sent disappears, and nothing is closed.
async function stand(answerAfterMs = 0) {
  const got: { token: string; id: string }[] = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    got.push({ token: headers[":path"]!.split("/").at(-1)!, id: String(headers["apns-collapse-id"]) });
    stream.on("error", () => {});
    setTimeout(() => stream.destroyed || (stream.respond({ ":status": 200 }), stream.end()), answerAfterMs);
  });
  const port = await listen(server as unknown as net.Server);
  const connections: { silent: "no" | "answers" | "all"; close: () => void }[] = [];
  const proxy = net.createServer((client) => {
    const up = net.connect(port, "127.0.0.1");
    const connection = { silent: "no" as "no" | "answers" | "all", close: () => (client.destroy(), up.destroy()) };
    connections.push(connection);
    client.on("data", (d) => connection.silent === "all" || up.write(d));
    up.on("data", (d) => connection.silent !== "no" || client.write(d));
    client.on("error", () => {});
    up.on("error", () => {});
  });
  const host = `http://127.0.0.1:${await listen(proxy)}`;
  closers.push(() => (connections.forEach((c) => c.close()), proxy.close(), server.close()));
  return { got, connections, send: apns({ keyFile, keyId: "K", teamId: "T", topic: "x", host }) };
}

describe("the connection to APNs", { concurrency: true }, () => {
  test("one that died silently is replaced once per environment, and its pushes arrive", async () => {
    const { got, connections, send } = await stand();
    await send("warm", "production", {});
    await send("warm", "sandbox", {});
    connections.forEach((c) => (c.silent = "all"));
    got.length = 0;
    const started = Date.now();
    const tokens = Array.from({ length: 40 }, (_, i) => `t${i}`);
    const answers = await Promise.all(tokens.map((t, i) => send(t, i % 2 ? "sandbox" : "production", {})));
    assert.ok(answers.every((a) => a.status === 200));
    assert.ok(Date.now() - started < 13_000); // it used to take 15 s to lose them
    assert.equal(connections.length, 4);
    assert.deepEqual(got.map((g) => g.token).sort(), tokens.sort());
    assert.equal((await send("next", "production", {})).status, 200);
    assert.equal(connections.length, 4);
  });

  test("a push that arrived although its answer didn't is sent again under the same collapse id", async () => {
    const { got, connections, send } = await stand();
    await send("warm", "production", {});
    connections[0].silent = "answers";
    got.length = 0;
    assert.ok((await Promise.all([send("a", "production", {}), send("b", "production", {})])).every((a) => a.status === 200));
    const ids = (token: string) => got.filter((g) => g.token === token).map((g) => g.id);
    for (const token of ["a", "b"]) {
      assert.equal(ids(token).length, 2);
      assert.equal(ids(token)[0], ids(token)[1]);
      assert.match(ids(token)[0], /^[\w-]{1,64}$/); // Apple allows 64 bytes
    }
    assert.notEqual(ids("a")[0], ids("b")[0]);
  });

  test("a slow one is kept, and nothing is sent twice", async () => {
    const { got, connections, send } = await stand(7000);
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => send(`t${i}`, "production", {})));
    assert.ok(answers.every((a) => a.status === 200));
    assert.equal(got.length, 20);
    assert.equal(connections.length, 1);
  });
});
