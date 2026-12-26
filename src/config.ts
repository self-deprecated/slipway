import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const env = process.env;

// Saved by `slipway login` on machines that deploy remotely.
export const configFile = path.join(env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "slipway", "config.json");
let saved: { url?: string; token?: string; deploy?: "manifest" | "tarball" } = {};
try {
  saved = JSON.parse(readFileSync(configFile, "utf8"));
} catch {}
const port = Number(env.SLIPWAY_PORT ?? 4780);
const domain = (env.SLIPWAY_DOMAIN ?? "localhost").toLowerCase();
// With the default `localhost` domain, apps are reachable at http://<name>.localhost:<port>
// (browsers resolve *.localhost to loopback). With a real domain, a TLS proxy (Traefik on Lattice) terminates on 443.
const local = domain === "localhost";

const cloudUrl = env.SLIPWAY_CLOUD_URL ?? "https://slipway.selfdep.com";
const localUrl = `http://127.0.0.1:${port}`;
const apiUrl = env.SLIPWAY_URL ?? saved.url ?? (env.SLIPWAY_PORT ? localUrl : cloudUrl);

export const config = {
  home: env.SLIPWAY_HOME ?? path.join(env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local/share"), "slipway"),
  host: env.SLIPWAY_HOST ?? "127.0.0.1",
  port,
  domain,
  publicScheme: local ? "http" : "https",
  publicPort: local ? `:${port}` : "",
  maxUploadBytes: Number(env.SLIPWAY_MAX_UPLOAD_MB ?? 500) * 1024 * 1024,
  // Tailnet logins that see the dashboard and every app. Setting any turns identity checks on.
  owners: (env.SLIPWAY_OWNERS ?? "").split(",").map((l) => l.trim()).filter(Boolean),
  // device=login,...: requests from these tailnet devices (MagicDNS short or full name)
  // count as that login. For a tagged device, which otherwise has no identity at all.
  deviceLogins: new Map(
    (env.SLIPWAY_DEVICE_LOGINS ?? "")
      .split(",")
      .map((pair) => pair.split("=").map((s) => s.trim().toLowerCase()))
      .filter((pair): pair is [string, string] => pair.length === 2 && !!pair[0] && !!pair[1]),
  ),
  // Sent by the TLS proxy as X-Slipway-Proxy: only requests carrying it identify viewers.
  proxySecret: env.SLIPWAY_PROXY_SECRET || undefined,
  // "systemd": run apps and npm installs in sandboxed transient user units (Linux).
  sandbox: env.SLIPWAY_SANDBOX ?? "none",
  appMemoryMax: env.SLIPWAY_APP_MEMORY_MAX ?? "1G",
  npmTimeoutMs: Number(env.SLIPWAY_NPM_TIMEOUT_S ?? 600) * 1000,
  // "off": every data snapshot is a full copy, as on filesystems other than ext4.
  snapshotLinks: env.SLIPWAY_SNAPSHOT_LINKS !== "off",
  // A data snapshot may link to the last one's copy of a file only if the file had been left alone for
  // this long when it was copied: longer than any single write takes, even 2 GB to a slow disk.
  snapshotSettleMs: Number(env.SLIPWAY_SNAPSHOT_SETTLE_S ?? 600) * 1000,
  // App logs rotate to app.log.1 at this size.
  logMaxBytes: Number(env.SLIPWAY_LOG_MAX_BYTES ?? 5 * 1024 * 1024),
  // Where to POST a note after each deploy (e.g. https://ntfy.sh/<topic>).
  notifyUrl: env.SLIPWAY_NOTIFY_URL || undefined,
  notifyToken: env.SLIPWAY_NOTIFY_TOKEN || undefined, // e.g. an ntfy access token
  // The iPhone app signs in with Self Deprecated's Clerk instance (one account for all its
  // products): its Frontend API URL, whose keys verify session tokens. Who may use a server is
  // decided by pairing (`slipway pair`). Override it only for a development build of the app.
  clerkIssuer: env.SLIPWAY_CLERK_ISSUER || "https://clerk.selfdep.com",
  // The app's push relay, which this server sends notifications through (its base URL).
  pushRelay: env.SLIPWAY_PUSH_RELAY || undefined,
  // `slipway relay` only: APNs token authentication for the app's notifications (an Apple .p8 key).
  apns:
    env.SLIPWAY_APNS_KEY_FILE && env.SLIPWAY_APNS_KEY_ID && env.SLIPWAY_APNS_TEAM_ID
      ? {
          keyFile: env.SLIPWAY_APNS_KEY_FILE,
          keyId: env.SLIPWAY_APNS_KEY_ID,
          // A key of its own for development builds (Apple's topic keys serve one environment).
          sandbox:
            env.SLIPWAY_APNS_SANDBOX_KEY_FILE && env.SLIPWAY_APNS_SANDBOX_KEY_ID
              ? { keyFile: env.SLIPWAY_APNS_SANDBOX_KEY_FILE, keyId: env.SLIPWAY_APNS_SANDBOX_KEY_ID }
              : undefined,
          teamId: env.SLIPWAY_APNS_TEAM_ID,
          topic: env.SLIPWAY_APNS_TOPIC ?? "ai.selfdeprecated.slipway",
          host: env.SLIPWAY_APNS_HOST || undefined, // instead of Apple's (tests)
        }
      : undefined,
  // `slipway relay`: the push relay's port.
  relayPort: Number(env.SLIPWAY_RELAY_PORT ?? 4781),
  // `slipway relay`: notifications only for Self Deprecated members (the session token's `plan`
  // claim). Off until the app sells the membership (docs/adr/0001-free-server-paid-app.md).
  requireMembership: env.SLIPWAY_REQUIRE_MEMBERSHIP === "1",
  // Standalone agents are opt-in. The server and local session discovery use the same policy.
  agentPolicy: env.SLIPWAY_AGENT_POLICY || path.join(path.dirname(configFile), "agents.json"),
  agentBin: env.SLIPWAY_AGENT_BIN || "switchyard",
  // Optional CLI override for Copy and Yay/Nay delivery to local T3 threads.
  t3Bin: env.SLIPWAY_T3_BIN || undefined,
  // Send Yay/Nay answers once answering has paused this long (a finished batch goes sooner).
  yaynayIdleSeconds: Number(env.SLIPWAY_YAYNAY_IDLE_S ?? 20),
  // How often expired apps (previews, --ttl) are looked for.
  sweepSeconds: Number(env.SLIPWAY_SWEEP_SECONDS ?? 3600),
  apiUrl,
  cloudUrl,
  localUrl,
  savedToken: apiUrl === saved.url ? saved.token : undefined,
  cloud: new URL(apiUrl).origin === new URL(cloudUrl).origin || (apiUrl === saved.url && saved.deploy === "manifest"),
};
