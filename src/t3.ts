import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { config } from "./config.ts";

function t3(args: string[], input?: string, bin = config.t3Bin ?? "t3-running"): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { timeout: 60_000, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // After an upgrade, t3-running selects the CLI matching the still-running server.
      // Only fall back if it couldn't start. A failed command may already have sent the message.
      if (!config.t3Bin && bin === "t3-running" && err.code === "ENOENT") return resolve(t3(args, input, "t3"));
      // The CLI prints some failures on stdout. Never include auth output in a delivery error.
      if (args[0] === "auth") return reject(new Error(`T3 session ${args[2]} failed`));
      const detail = (stderr.trim() || stdout.trim() || err.message).split("\n")[0].slice(0, 400);
      reject(new Error(`${bin} exited ${err.code}: ${detail}`));
    });
    child.stdin!.on("error", () => {}).end(input);
  });
}

export const t3Send = (thread: string, message: string) => t3(["thread", "send", thread, "-"], message);

// Keep T3's handling of idle threads and pending questions. A successful send is never
// repeated just because an older CLI or a wrapper didn't return a JSON receipt.
export async function sendSummary(thread: string, message: string): Promise<string | undefined> {
  const output = await t3(["thread", "send", thread, "-", "--json"], message);
  try {
    const sent = JSON.parse(output);
    if (sent.threadId === thread && sent.delivery === "queued" && typeof sent.runId === "string") return sent.runId;
  } catch {
    console.warn(`T3 accepted the summary for ${thread} without a JSON receipt`);
  }
}

type Run = {
  id: string;
  status: string;
  modelSelection: { model: string; options?: { id: string; value: unknown }[] };
};

// Node supports upgrade headers in addition to the browser WebSocket constructor.
const NodeWebSocket = WebSocket as typeof import("undici-types").WebSocket;

// The CLI can only queue for a busy thread. T3's orchestration v2 API can move that
// same message into a running turn without creating a second copy.
async function promote(socket: InstanceType<typeof NodeWebSocket>, threadId: string, queuedRunId: string) {
  let calls = 0;
  const call = <T>(tag: string, payload: object) =>
    new Promise<T>((resolve, reject) => {
      const id = String(++calls);
      socket.onerror = socket.onclose = () => reject(new Error("Lost connection to T3"));
      socket.onmessage = ({ data }) => {
        try {
          const result = JSON.parse(data);
          if (result._tag !== "Exit" || result.requestId !== id) return;
          if (result.exit._tag === "Success") resolve(result.exit.value);
          else {
            const reading = tag === "orchestration.getThreadProjection";
            reject(new Error(reading ? "T3 refused to list runs" : "T3 could not move the queued summary into the current turn"));
          }
        } catch {
          reject(new Error("Invalid T3 response"));
        }
      };
      const send = () => socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      if (socket.readyState === WebSocket.OPEN) send();
      else if (socket.readyState === WebSocket.CONNECTING) socket.onopen = send;
      else reject(new Error("Lost connection to T3")); // closed between two calls
    });

  // While the run is still starting, look again each second for up to 10 s, then leave it to the
  // caller's retry. Every look checks again that there is still something to move, and where to.
  let active: Run | undefined;
  for (let look = 0; ; look++) {
    const { runs } = await call<{ runs: Run[] }>("orchestration.getThreadProjection", { threadId, fields: ["runs"] });
    if (!runs.some((r) => r.id === queuedRunId && r.status === "queued")) return; // already started, promoted or cancelled
    active = runs.find((r) => r.status === "running") ?? runs.findLast((r) => ["preparing", "starting", "waiting"].includes(r.status));
    if (!active || !/(^|-)astra($|-)/i.test(active.modelSelection.model)) return;
    if (!active.modelSelection.options?.some((o) => o.id === "reasoningEffort" && o.value === "persistent")) return;
    if (active.status === "running") break;
    if (look === 10) throw new Error("Persistent Astra is not ready for the queued summary yet");
    await sleep(1000);
  }
  await call("orchestration.dispatchCommand", {
    type: "queued-message.promote-to-steer",
    commandId: randomUUID(),
    threadId,
    queuedRunId,
    targetRunId: active.id,
    unattended: true, // refuse instead of restarting, interrupting tools or bypassing a held queue
  });
}

export async function promotePersistent(threadId: string, queuedRunId: string) {
  // Use the local server even with T3 Connect enabled. Never send a session token off-machine.
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  const { origin } = JSON.parse(await readFile(path.join(home, "userdata/server-runtime.json"), "utf8"));
  const url = new URL("/ws?orchestrationProtocol=2", origin);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("Expected a local T3 server");
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const auth = await t3([
    "auth", "session", "issue", "--scope", "orchestration:read", "--scope", "orchestration:operate",
    "--ttl", "30s", "--label", "Slipway Yay/Nay", "--token-only",
  ]);
  const socket = new NodeWebSocket(url, { headers: { authorization: `Bearer ${auth.trim()}` } });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promote(socket, threadId, queuedRunId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out contacting T3")), 15_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}
