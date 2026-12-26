import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { config } from "./config.ts";
import { HttpError } from "./errors.ts";

const agents = ["claude", "codex", "copilot", "gemini", "cursor", "opencode", "pi", "t3", "antigravity", "vscode"];

// Plain IDs and mcp:launch:… are existing T3 destinations. Never try a failed native send in T3.
export function nativeAgent(id: string): string | undefined {
  if (!id.includes(":") || id.startsWith("mcp:launch:")) return;
  const name = id.split(":", 1)[0];
  // T3 launch ids can contain a percent-encoded path. Keep the opaque id intact.
  const valid = name === "t3" ? id.length <= 2048 && /^t3:[A-Za-z0-9](?:[A-Za-z0-9:._~-]|%[0-9a-fA-F]{2})*$/.test(id)
    : name === "vscode" ? /^vscode:[A-Za-z0-9._~-]{1,200}$/.test(id)
    : /^[a-z][a-z0-9]*:[A-Za-z0-9][A-Za-z0-9:._-]{0,149}$/.test(id);
  if (!agents.includes(name) || !valid) {
    throw new HttpError(400, `expected a T3 thread or agent:session from slipway sessions <agent> (${agents.join(", ")})`);
  }
  return name;
}

export function checkThread(thread: unknown): string | undefined {
  if (thread === undefined || thread === null || thread === "") return undefined;
  const agent = typeof thread === "string" && nativeAgent(thread);
  if (typeof thread !== "string" || (!agent && !/^[A-Za-z0-9][A-Za-z0-9:._-]{3,159}$/.test(thread))) {
    throw new HttpError(400, `thread "${String(thread).slice(0, 40)}" is not a T3 thread id or agent:session`);
  }
  if (agent && !existsSync(config.agentPolicy)) {
    throw new HttpError(400, "Standalone agents are not configured on this machine. Configure SLIPWAY_AGENT_POLICY or omit --thread and use wait.");
  }
  return thread;
}

type Session = { id: string; title: string; group: string; status: string; updatedAt: string };
const failures = new Map([
  ["waiting", "Resolve the pending question or approval in the agent first."],
  ["disabled", "This agent is disabled in the review policy."],
  ["managed", "Standalone review delivery is unavailable on managed installations."],
  ["unavailable", "Session unavailable or outside the permitted projects."],
]);

type Request = { action: "list" } | { action: "send"; id: string; key: string; message: string };

// The optional @self-deprecated/switchyard package runs locally. Only a positive
// receipt retires the outbox entry. Keep both review content and server secrets out of argv.
function request(agent: string, body: Request): Promise<Session[]> {
  if (!agents.includes(agent)) throw new Error(`choose an agent: ${agents.join(", ")}`);
  if (!existsSync(config.agentPolicy)) throw new Error("Missing agent policy. Set SLIPWAY_AGENT_POLICY to a local policy file.");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("SLIPWAY_")));
  if (agent === "t3" && config.t3Bin) env.T3_CLI = config.t3Bin;
  const args = [path.resolve(config.agentPolicy), path.resolve(config.home, "adapters")];
  return new Promise((resolve, reject) => {
    const child = execFile(config.agentBin, args, { env, timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        const reason = err.code === "ENOENT" ? "Install @self-deprecated/switchyard or set SLIPWAY_AGENT_BIN." : "Check the local adapter, policy and state directory.";
        return reject(new Error(`Could not reach ${agent}. ${reason}`));
      }
      try {
        const result = JSON.parse(stdout);
        if (result?.ok === false) {
          const reason = result.unknown
            ? "Delivery is uncertain. Check the session before sending again."
            : failures.get(result.code) ?? "Check the session and local agent policy.";
          return reject(new Error(`${agent}: ${reason}`));
        }
        if (result?.ok !== true) throw new Error();
        if (body.action === "send") return resolve([]);
        if (!Array.isArray(result.sessions) || !result.sessions.every((s: Session) =>
          typeof s?.id === "string" && nativeAgent(s.id) === agent &&
          [s.title, s.group, s.status, s.updatedAt].every((v) => typeof v === "string"))) throw new Error();
        resolve(result.sessions);
      } catch {
        reject(new Error(`Invalid receipt from the ${agent} adapter`));
      }
    });
    child.stdin!.on("error", () => {}).end(JSON.stringify({ version: 1, agent, ...body, ...(body.action === "send" && { source: "Slipway" }) }));
  });
}

// Discovery is local only. Slipway tokens and the phone cannot enumerate the server's sessions.
export const sessions = (agent: string) => request(agent, { action: "list" });

export async function sendReview(id: string, message: string, identity: string[]) {
  const agent = nativeAgent(id);
  if (!agent) throw new Error("Expected a standalone agent session");
  const key = createHash("sha256").update(JSON.stringify([id, ...identity])).digest("hex");
  await request(agent, { action: "send", id, key, message });
}
