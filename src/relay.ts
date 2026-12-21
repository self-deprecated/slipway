import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { apns, type Environment, gone } from "./apns.ts";
import { ClerkVerifier } from "./clerk.ts";
import { config } from "./config.ts";

// The push relay (`slipway relay`): Slipway servers anyone hosts send the iPhone app's
// notifications through it, because only the app's publisher holds the APNs key.
//
// The app registers its APNs token here, signed in with Clerk, and gets a random push id,
// which it gives (with an encryption key) to the servers it pairs with. A server posts the
// notification encrypted for the device; the relay forwards the ciphertext under a generic
// alert, and the app's notification extension decrypts it. So the relay never sees what was
// deployed, and a server never learns the device's APNs token.

type Device = { pushId: string; token: string; environment: Environment; user: string; updated: string };

const PUSHES_PER_HOUR = 120;
const REGISTRATIONS_PER_HOUR = 30; // per person
const DEVICES_PER_PERSON = 10; // the most recently registered
const MAX_CIPHERTEXT = 3000; // base64; APNs allows 4 KB of payload in all

// With SLIPWAY_REQUIRE_MEMBERSHIP, only Self Deprecated members (the session token's `plan`
// claim) can register, and a registration lapses after this long. The app registers again each
// time it opens, so a member never notices; someone whose membership ended stops getting
// notifications within this time.
const REGISTRATION_LAPSES_MS = 30 * 86_400_000;

export async function startRelay() {
  if (!config.apns) throw new Error("the relay needs SLIPWAY_APNS_KEY_FILE, SLIPWAY_APNS_KEY_ID and SLIPWAY_APNS_TEAM_ID");
  const send = apns(config.apns);
  const clerk = new ClerkVerifier(config.clerkIssuer);
  const dir = path.join(config.home, "relay");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "devices.json");

  // The relay is devices.json's only writer: it's read once, looked up in memory, and written
  // through on every change (one at a time).
  let devices: Device[] = JSON.parse(await readFile(file, "utf8").catch(() => "[]"));
  let byPushId = new Map(devices.map((d) => [d.pushId, d]));
  let queue: Promise<unknown> = Promise.resolve();
  const change = <T>(fn: (devices: Device[]) => [Device[], T]): Promise<T> => {
    const result = queue.then(async () => {
      const [next, value] = fn(devices);
      const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
      await rename(tmp, file);
      devices = next;
      byPushId = new Map(next.map((d) => [d.pushId, d]));
      return value;
    });
    queue = result.catch(() => {});
    return result;
  };

  // Requests per key (push id, or person registering) in the current hour; reset each hour.
  let hour = 0;
  const counts = new Map<string, number>();
  const allow = (key: string, limit: number) => {
    const now = Math.floor(Date.now() / 3_600_000);
    if (now !== hour) {
      hour = now;
      counts.clear();
    }
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return n <= limit;
  };

  const reply = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body) + "\n");
  };

  const body = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 8192) throw Object.assign(new Error("request body too large"), { status: 413 });
    }
    try {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {}
    throw Object.assign(new Error("expected a JSON object"), { status: 400 });
  };

  const session = async (req: http.IncomingMessage) => {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    return token.split(".").length === 3 ? clerk.session(token) : null;
  };
  const lapsed = (d: Device) => config.requireMembership && Date.now() - Date.parse(d.updated) > REGISTRATION_LAPSES_MS;

  const server = http.createServer(async (req, res) => {
    try {
      const [, version, resource, id] = new URL(req.url ?? "/", "http://x").pathname.split("/");
      if (version !== "v1") return reply(res, 404, { error: "not found" });

      // The app registers its APNs token; the same token keeps its push id.
      if (resource === "devices" && !id && req.method === "POST") {
        const signedIn = await session(req);
        if (!signedIn) return reply(res, 401, { error: "sign in to the Slipway app first" });
        if (config.requireMembership && signedIn.plan !== "member") {
          return reply(res, 402, { error: "notifications need a Self Deprecated membership" });
        }
        const { user } = signedIn;
        if (!allow(`register:${user}`, REGISTRATIONS_PER_HOUR)) return reply(res, 429, { error: "too many registrations; try later" });
        const { token, environment } = await body(req);
        if (typeof token !== "string" || !/^[0-9a-f]{32,200}$/i.test(token) || (environment !== "sandbox" && environment !== "production")) {
          return reply(res, 400, { error: "token (hex) and environment (sandbox or production) are required" });
        }
        // A device that changes account gets a new push id: servers the last account paired with lose it.
        const pushId = await change((all) => {
          const existing = all.find((d) => d.token === token.toLowerCase());
          const device: Device = {
            pushId: existing?.user === user ? existing.pushId : randomBytes(16).toString("base64url"),
            token: token.toLowerCase(),
            environment,
            user,
            updated: new Date().toISOString(),
          };
          const others = all.filter((d) => d !== existing);
          const mine = others.filter((d) => d.user === user).sort((a, b) => b.updated.localeCompare(a.updated));
          const dropped = new Set(mine.slice(DEVICES_PER_PERSON - 1));
          return [[...others.filter((d) => !dropped.has(d)), device], device.pushId];
        });
        return reply(res, 200, { pushId });
      }
      if (resource === "devices" && id && req.method === "DELETE") {
        const user = (await session(req))?.user;
        if (!user) return reply(res, 401, { error: "sign in to the Slipway app first" });
        const removed = await change((all) => {
          const keep = all.filter((d) => d.pushId !== id || d.user !== user);
          return [keep, keep.length < all.length];
        });
        return reply(res, removed ? 200 : 404, removed ? { ok: true } : { error: "no such device" });
      }

      // A server sends a notification: knowing the push id is the authorisation.
      if (resource === "push" && !id && req.method === "POST") {
        const { pushId, ciphertext } = await body(req);
        if (typeof pushId !== "string" || typeof ciphertext !== "string" || !ciphertext || ciphertext.length > MAX_CIPHERTEXT) {
          return reply(res, 400, { error: `pushId and ciphertext (base64, at most ${MAX_CIPHERTEXT} characters) are required` });
        }
        let device = byPushId.get(pushId);
        if (device && lapsed(device)) {
          // The server forgets it too; the app gives it a fresh registration when it opens. A renewal
          // that got in first keeps it.
          const removed = await change((all) => {
            const keep = all.filter((d) => d.pushId !== pushId || !lapsed(d));
            return [keep, keep.length < all.length];
          });
          if (removed) return reply(res, 404, { error: "this device's registration has lapsed; forget it" });
          device = byPushId.get(pushId);
        }
        if (!device) return reply(res, 404, { error: "unknown push id; forget this device" });
        if (!allow(pushId, PUSHES_PER_HOUR)) return reply(res, 429, { error: `at most ${PUSHES_PER_HOUR} notifications an hour per device` });
        const payload = {
          aps: { alert: { title: "Slipway", body: "Something new to look at" }, sound: "default", "mutable-content": 1 },
          e: ciphertext,
        };
        const { status, reason } = await send(device.token, device.environment, payload);
        if (gone(status, reason)) {
          await change((all) => [all.filter((d) => d.pushId !== pushId), undefined]);
          return reply(res, 404, { error: "the device is gone; forget it" });
        }
        if (status !== 200) return reply(res, 502, { error: `APNs ${status} ${reason ?? ""}`.trim() });
        return reply(res, 200, { ok: true });
      }
      if (resource === "health" && req.method === "GET") return reply(res, 200, { ok: true });
      reply(res, 404, { error: "not found" });
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (!status) console.error(err);
      if (!res.headersSent) reply(res, status ?? 500, { error: status ? (err as Error).message : "internal error" });
    }
  });

  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  await new Promise<void>((resolve) => server.listen(config.relayPort, config.host, resolve));
  console.log(`slipway relay listening on http://${config.host}:${config.relayPort}`);
  return server;
}
