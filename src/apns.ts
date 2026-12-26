import { createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type ClientHttp2Session } from "node:http2";

// Apple's push service with token (.p8) authentication, over Node's http2: one session per
// environment, and a provider JWT per key renewed every 50 minutes. `host` replaces Apple's (tests).
// A key Apple scoped to one app topic serves one environment, so sandbox (development builds) can
// have a key of its own; without one it uses the main key.

type Key = { keyFile: string; keyId: string };
export type ApnsConfig = Key & { sandbox?: Key; teamId: string; topic: string; host?: string };
export type Environment = "sandbox" | "production";
export type Send = (token: string, environment: Environment, payload: object) => Promise<{ status: number; reason?: string }>;

const LATE_MS = 2000; // no answer to a push yet: check the connection
const PING_MS = 3000; // no answer to the ping either: it's dead

// APNs answers like this for a token that will never work again.
export const gone = (status: number, reason?: string) =>
  status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic" || reason === "Unregistered";

export function apns(cfg: ApnsConfig): Send {
  const signer = ({ keyFile, keyId }: Key) => {
    const key: KeyObject = createPrivateKey(readFileSync(keyFile, "utf8"));
    let jwt = { value: "", at: 0 };
    return () => {
      if (Date.now() - jwt.at > 50 * 60_000) {
        const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
        const input = `${enc({ alg: "ES256", kid: keyId })}.${enc({ iss: cfg.teamId, iat: Math.floor(Date.now() / 1000) })}`;
        const sig = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
        jwt = { value: `${input}.${sig}`, at: Date.now() };
      }
      return jwt.value;
    };
  };
  const production = signer(cfg);
  const tokens: Record<Environment, () => string> = { production, sandbox: cfg.sandbox ? signer(cfg.sandbox) : production };
  const sessions = new Map<string, ClientHttp2Session>();

  const session = (environment: Environment) => {
    const existing = sessions.get(environment);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const host = cfg.host ?? (environment === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com");
    const s = connect(host);
    // Only forget this session: a replacement may already be in the map.
    const forget = () => sessions.get(environment) === s && sessions.delete(environment);
    s.on("error", forget);
    s.on("goaway", forget);
    s.on("close", forget);
    s.setTimeout(10 * 60_000, () => s.close()); // idle sessions close; the next push opens a new one
    s.unref();
    sessions.set(environment, s);
    return s;
  };

  // A connection can die without a word (a NAT or firewall forgot it). Apple still answers a ping when
  // it's only slow; without an answer the connection goes, and `send` tries its pushes on a new one.
  const checking = new WeakSet<ClientHttp2Session>();
  const check = (s: ClientHttp2Session) => {
    if (s.connecting || s.closed || s.destroyed || checking.has(s)) return;
    checking.add(s);
    const dead = setTimeout(() => s.destroy(), PING_MS);
    s.ping(() => {
      clearTimeout(dead);
      checking.delete(s);
    });
  };

  const once = (deviceToken: string, environment: Environment, payload: object, id: string): ReturnType<Send> =>
    new Promise((resolve, reject) => {
      const s = session(environment);
      const req = s.request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${tokens[environment]()}`,
        "apns-topic": cfg.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
        "apns-collapse-id": id,
      });
      let status = 0;
      let body = "";
      req.setTimeout(15_000, () => req.close());
      const late = setTimeout(() => check(s), LATE_MS);
      req.on("response", (h) => (status = Number(h[":status"])));
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (!status && s.destroyed) return reject(new Error("the connection to APNs died"));
        let reason: string | undefined;
        try {
          reason = body ? JSON.parse(body).reason : undefined;
        } catch {}
        resolve({ status, reason });
      });
      req.on("error", reject);
      req.on("close", () => {
        clearTimeout(late);
        reject(new Error("stream closed without a response")); // no-op once resolved
      });
      req.end(JSON.stringify(payload));
    });

  // One retry, for a dropped connection or Apple's 5xx and 429. The first try may have arrived all the
  // same: with one collapse id, the phone shows the two as one notification.
  return async (deviceToken, environment, payload) => {
    const id = randomUUID();
    try {
      const first = await once(deviceToken, environment, payload, id);
      if (first.status < 500 && first.status !== 429) return first;
    } catch {}
    return once(deviceToken, environment, payload, id);
  };
}
