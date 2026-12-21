import { DurableObject } from "cloudflare:workers";
import { randomBase64Url, randomHex, sha256Hex } from "./crypto";
import { type Env, jsonResponse } from "./types";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomCode(length = 8): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}

/**
 * Global lightweight directory Durable Object:
 * - Maps workspaceId <-> short URL-safe slug (for `<app>--<slug>.slipway.link`)
 * - Maps deploy token sha256 -> { workspaceId, tokenId, name, apps }
 * - Manages short-lived CLI browser-login device codes (`slipway login`)
 */
export class DirectoryDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        sha256 TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        token_id TEXT NOT NULL,
        name TEXT NOT NULL,
        apps TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tokens_ws ON tokens(workspace_id);
      CREATE TABLE IF NOT EXISTS cli_auth (
        code TEXT PRIMARY KEY,
        secret TEXT NOT NULL,
        host TEXT,
        status TEXT NOT NULL,
        token TEXT,
        caller TEXT,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/workspace/ensure" && req.method === "POST") {
      const { workspaceId } = (await req.json()) as { workspaceId: string };
      const existing = this.sql
        .exec<{ slug: string }>("SELECT slug FROM workspaces WHERE workspace_id = ?", workspaceId)
        .toArray()[0];
      if (existing) return jsonResponse({ workspaceId, slug: existing.slug });
      // Deterministic 8-char lowercase slug derived from SHA-256 of workspaceId (with collision fallback).
      const hash = await sha256Hex(workspaceId);
      let slug = hash.slice(0, 8);
      for (let i = 0; i < 8; i++) {
        const clash = this.sql.exec("SELECT 1 FROM workspaces WHERE slug = ?", slug).toArray();
        if (!clash.length) break;
        slug = randomHex(4);
      }
      this.sql.exec(
        "INSERT INTO workspaces (workspace_id, slug, created_at) VALUES (?, ?, ?)",
        workspaceId,
        slug,
        new Date().toISOString(),
      );
      return jsonResponse({ workspaceId, slug }, 201);
    }

    if (path.startsWith("/workspace/by-slug/") && req.method === "GET") {
      const slug = path.slice("/workspace/by-slug/".length);
      const row = this.sql
        .exec<{ workspace_id: string; slug: string }>("SELECT workspace_id, slug FROM workspaces WHERE slug = ?", slug)
        .toArray()[0];
      if (!row) return jsonResponse({ error: "not found" }, 404);
      return jsonResponse({ workspaceId: row.workspace_id, slug: row.slug });
    }

    if (path === "/workspace/purge" && req.method === "POST") {
      const { workspaceId } = (await req.json()) as { workspaceId: string };
      this.sql.exec("DELETE FROM tokens WHERE workspace_id = ?", workspaceId);
      this.sql.exec("DELETE FROM workspaces WHERE workspace_id = ?", workspaceId);
      return jsonResponse({ ok: true });
    }

    if (path === "/token/register" && req.method === "POST") {
      const { sha256, workspaceId, tokenId, name, apps } = (await req.json()) as {
        sha256: string;
        workspaceId: string;
        tokenId: string;
        name: string;
        apps?: string;
      };
      this.sql.exec(
        "INSERT OR REPLACE INTO tokens (sha256, workspace_id, token_id, name, apps, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        sha256,
        workspaceId,
        tokenId,
        name,
        apps ?? null,
        new Date().toISOString(),
      );
      return jsonResponse({ ok: true }, 201);
    }

    if (path === "/token/lookup" && req.method === "POST") {
      const { sha256 } = (await req.json()) as { sha256: string };
      const row = this.sql
        .exec<{ workspace_id: string; token_id: string; name: string; apps: string | null; slug: string }>(
          `SELECT t.workspace_id, t.token_id, t.name, t.apps, w.slug
           FROM tokens t JOIN workspaces w ON w.workspace_id = t.workspace_id
           WHERE t.sha256 = ?`,
          sha256,
        )
        .toArray()[0];
      if (!row) return jsonResponse({ error: "invalid token" }, 404);
      return jsonResponse({
        workspaceId: row.workspace_id,
        workspaceSlug: row.slug,
        tokenId: row.token_id,
        name: row.name,
        apps: row.apps ?? undefined,
      });
    }

    if (path === "/token/revoke" && req.method === "POST") {
      const { workspaceId, name } = (await req.json()) as { workspaceId: string; name: string };
      this.sql.exec("DELETE FROM tokens WHERE workspace_id = ? AND name = ?", workspaceId, name);
      return jsonResponse({ ok: true });
    }

    // --- CLI browser login flow --------------------------------------------

    if (path === "/cli-auth/start" && req.method === "POST") {
      this.sql.exec("DELETE FROM cli_auth WHERE expires_at < ?", Date.now());
      const { host } = (await req.json().catch(() => ({}))) as { host?: string };
      const code = randomCode(8);
      const secret = randomBase64Url(24);
      const expiresAt = Date.now() + 5 * 60_000;
      this.sql.exec(
        "INSERT INTO cli_auth (code, secret, host, status, expires_at) VALUES (?, ?, ?, 'pending', ?)",
        code,
        secret,
        typeof host === "string" ? host.slice(0, 60) : null,
        expiresAt,
      );
      return jsonResponse({ code, secret, expiresAt: new Date(expiresAt).toISOString() }, 201);
    }

    if (path === "/cli-auth/approve" && req.method === "POST") {
      const { code, token, caller } = (await req.json()) as { code: string; token: string; caller: string };
      const clean = code.trim().toUpperCase().replace(/[\s-]/g, "");
      const row = this.sql
        .exec<{ status: string; expires_at: number }>("SELECT status, expires_at FROM cli_auth WHERE code = ?", clean)
        .toArray()[0];
      if (!row || row.expires_at < Date.now() || row.status !== "pending") {
        return jsonResponse({ error: "login code is unknown, used or expired" }, 400);
      }
      this.sql.exec("UPDATE cli_auth SET status = 'approved', token = ?, caller = ? WHERE code = ?", token, caller, clean);
      return jsonResponse({ ok: true });
    }

    if (path.startsWith("/cli-auth/poll/") && req.method === "GET") {
      const code = path.slice("/cli-auth/poll/".length).trim().toUpperCase();
      const secret = req.headers.get("x-slipway-poll") ?? "";
      const row = this.sql
        .exec<{ secret: string; status: string; token: string | null; caller: string | null; expires_at: number }>(
          "SELECT secret, status, token, caller, expires_at FROM cli_auth WHERE code = ?",
          code,
        )
        .toArray()[0];
      if (!row || row.secret !== secret) return jsonResponse({ error: "unknown login code" }, 404);
      if (row.expires_at < Date.now()) {
        this.sql.exec("DELETE FROM cli_auth WHERE code = ?", code);
        return jsonResponse({ error: "login code expired" }, 410);
      }
      if (row.status !== "approved" || !row.token) return jsonResponse({ status: "pending" }, 202);
      this.sql.exec("DELETE FROM cli_auth WHERE code = ?", code);
      return jsonResponse({ token: row.token, caller: row.caller ?? "cli", deploy: "manifest" });
    }

    return jsonResponse({ error: "not found" }, 404);
  }
}
