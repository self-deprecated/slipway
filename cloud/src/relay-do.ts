import { DurableObject } from "cloudflare:workers";
import { type ApnsEnvironment, apnsGone, clerkVerifier, randomBase64Url, sendApnsPush } from "./crypto";
import { type Env, jsonResponse } from "./types";

const PUSHES_PER_HOUR = 120;
const REGISTRATIONS_PER_HOUR = 30;
const DEVICES_PER_PERSON = 10;
const MAX_CIPHERTEXT = 3000;
const REGISTRATION_LAPSES_MS = 30 * 86_400_000;

/**
 * Public E2E-encrypted push relay (`slipway-relay.selfdep.com`).
 * Wire-compatible with src/relay.ts: `/v1/devices`, `/v1/push`, `/v1/health`.
 */
export class RelayDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        push_id TEXT PRIMARY KEY,
        token TEXT UNIQUE NOT NULL,
        environment TEXT NOT NULL,
        user_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
      CREATE TABLE IF NOT EXISTS rate_limits (
        rate_key TEXT PRIMARY KEY,
        hour INTEGER NOT NULL,
        count INTEGER NOT NULL
      );
    `);
  }

  private allow(key: string, limit: number): boolean {
    const hour = Math.floor(Date.now() / 3_600_000);
    const row = this.sql.exec<{ hour: number; count: number }>("SELECT hour, count FROM rate_limits WHERE rate_key = ?", key).toArray()[0];
    if (!row || row.hour !== hour) {
      this.sql.exec("INSERT OR REPLACE INTO rate_limits (rate_key, hour, count) VALUES (?, ?, 1)", key, hour);
      return true;
    }
    if (row.count >= limit) return false;
    this.sql.exec("UPDATE rate_limits SET count = count + 1 WHERE rate_key = ?", key);
    return true;
  }

  private requireMembership(): boolean {
    return this.env.REQUIRE_MEMBERSHIP === "1";
  }

  private async session(req: Request) {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    if (token.split(".").length !== 3) return null;
    return clerkVerifier(this.env.CLERK_ISSUER).session(token);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const [, version, resource, id] = url.pathname.split("/");

    // Internal purge when a user deletes their account.
    if (url.pathname === "/internal/purge-user" && req.method === "POST") {
      const { userId } = (await req.json()) as { userId: string };
      this.sql.exec("DELETE FROM devices WHERE user_id = ?", userId);
      return jsonResponse({ ok: true });
    }

    if (version !== "v1") return jsonResponse({ error: "not found" }, 404);
    if (resource === "health" && req.method === "GET") {
      return jsonResponse({ ok: true, apnsConfigured: Boolean(this.env.APNS_KEY_PEM && this.env.APNS_KEY_ID && this.env.APNS_TEAM_ID) });
    }

    if (resource === "devices" && !id && req.method === "POST") {
      const signedIn = await this.session(req);
      if (!signedIn) return jsonResponse({ error: "sign in to the Slipway app first" }, 401);
      if (this.requireMembership() && signedIn.plan !== "member") {
        return jsonResponse({ error: "notifications need a Self Deprecated membership" }, 402);
      }
      if (!this.allow(`register:${signedIn.user}`, REGISTRATIONS_PER_HOUR)) {
        return jsonResponse({ error: "too many registrations; try later" }, 429);
      }
      const body = (await req.json().catch(() => null)) as { token?: unknown; environment?: unknown } | null;
      const token = typeof body?.token === "string" ? body.token.toLowerCase() : "";
      const environment = body?.environment;
      if (!/^[0-9a-f]{32,200}$/.test(token) || (environment !== "sandbox" && environment !== "production")) {
        return jsonResponse({ error: "token (hex) and environment (sandbox or production) are required" }, 400);
      }
      const existing = this.sql
        .exec<{ push_id: string; user_id: string }>("SELECT push_id, user_id FROM devices WHERE token = ?", token)
        .toArray()[0];
      const pushId = existing?.user_id === signedIn.user ? existing.push_id : randomBase64Url(16);
      const now = Date.now();
      this.sql.exec(
        "INSERT OR REPLACE INTO devices (push_id, token, environment, user_id, updated_at) VALUES (?, ?, ?, ?, ?)",
        pushId,
        token,
        environment,
        signedIn.user,
        now,
      );
      // Keep only the 10 most recent devices per person.
      const mine = this.sql
        .exec<{ push_id: string }>("SELECT push_id FROM devices WHERE user_id = ? ORDER BY updated_at DESC", signedIn.user)
        .toArray();
      for (const old of mine.slice(DEVICES_PER_PERSON)) {
        this.sql.exec("DELETE FROM devices WHERE push_id = ?", old.push_id);
      }
      return jsonResponse({ pushId });
    }

    if (resource === "devices" && id && req.method === "DELETE") {
      const signedIn = await this.session(req);
      if (!signedIn) return jsonResponse({ error: "sign in to the Slipway app first" }, 401);
      const existing = this.sql
        .exec<{ push_id: string }>("SELECT push_id FROM devices WHERE push_id = ? AND user_id = ?", id, signedIn.user)
        .toArray()[0];
      if (!existing) return jsonResponse({ error: "no such device" }, 404);
      this.sql.exec("DELETE FROM devices WHERE push_id = ? AND user_id = ?", id, signedIn.user);
      return jsonResponse({ ok: true });
    }

    if (resource === "push" && !id && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { pushId?: unknown; ciphertext?: unknown; category?: unknown } | null;
      const pushId = body?.pushId;
      const ciphertext = body?.ciphertext;
      if (typeof pushId !== "string" || typeof ciphertext !== "string" || !ciphertext || ciphertext.length > MAX_CIPHERTEXT) {
        return jsonResponse({ error: `pushId and ciphertext (base64, at most ${MAX_CIPHERTEXT} characters) are required` }, 400);
      }
      const device = this.sql
        .exec<{ push_id: string; token: string; environment: ApnsEnvironment; updated_at: number }>(
          "SELECT push_id, token, environment, updated_at FROM devices WHERE push_id = ?",
          pushId,
        )
        .toArray()[0];
      if (!device) return jsonResponse({ error: "unknown push id; forget this device" }, 404);
      if (this.requireMembership() && Date.now() - device.updated_at > REGISTRATION_LAPSES_MS) {
        this.sql.exec("DELETE FROM devices WHERE push_id = ?", pushId);
        return jsonResponse({ error: "this device's registration has lapsed; forget it" }, 404);
      }
      if (!this.allow(`push:${pushId}`, PUSHES_PER_HOUR)) {
        return jsonResponse({ error: `at most ${PUSHES_PER_HOUR} notifications an hour per device` }, 429);
      }
      const useSandboxKey = device.environment === "sandbox" && this.env.APNS_SANDBOX_KEY_PEM && this.env.APNS_SANDBOX_KEY_ID;
      const pem = useSandboxKey ? this.env.APNS_SANDBOX_KEY_PEM : this.env.APNS_KEY_PEM;
      const keyId = useSandboxKey ? this.env.APNS_SANDBOX_KEY_ID : this.env.APNS_KEY_ID;
      const teamId = this.env.APNS_TEAM_ID;
      if (!pem || !keyId || !teamId) {
        return jsonResponse({ error: "APNs credentials not configured on relay" }, 503);
      }
      const aps: Record<string, unknown> = {
        alert: { title: "Slipway", body: "Something new to look at" },
        sound: "default",
        "mutable-content": 1,
      };
      if (typeof body?.category === "string" && body.category) aps.category = body.category;
      const { status, reason } = await sendApnsPush(
        { pem, keyId, teamId, topic: this.env.APNS_TOPIC || "ai.selfdeprecated.slipway" },
        device.token,
        device.environment,
        { aps, e: ciphertext },
      );
      if (apnsGone(status, reason)) {
        this.sql.exec("DELETE FROM devices WHERE push_id = ?", pushId);
        return jsonResponse({ error: "the device is gone; forget it" }, 404);
      }
      if (status !== 200) return jsonResponse({ error: `APNs ${status} ${reason ?? ""}`.trim() }, 502);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "not found" }, 404);
  }
}
