import * as copy from "../../src/copy-model.ts";
import { DurableObject } from "cloudflare:workers";
import { base64Decode, randomBase64Url, randomHex, sealPush, sha256Hex } from "./crypto";
import {
  BATCH_RE,
  BLOB_GRACE_MS,
  CARD_RE,
  type Card,
  type CardOption,
  contentTypeFor,
  DEFAULT_APP_TTL_S,
  type Env,
  HttpError,
  jsonResponse,
  KEEP_DONE_NOTES,
  KEEP_RELEASES,
  KINDS,
  type ManifestFile,
  MAX_DEPLOY_BYTES,
  MAX_FILES_PER_RELEASE,
  MAX_IMAGE_BYTES,
  MAX_NOTE_IMAGE_BYTES,
  MAX_OPEN_NOTES,
  MAX_R2_DELETE,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_SECONDS,
  MAX_WORKSPACE_BYTES,
  MEDIA_RE,
  MEDIA_TYPES,
  NAME_RE,
  type Note,
  NOTE_ID_RE,
  previewHost,
  R2_DELETE_MS,
  type ReleaseMeta,
  SHA256_RE,
  STAGES,
  type Target,
  VERDICTS,
  type Verdict,
  YAYNAY_BATCH_TTL_MS,
  YAYNAY_IDLE_MS,
  YAYNAY_MEDIA_TTL_MS,
} from "./types";

// Fields of stored cards and verdicts. SQLite uses an index on one only for a query with the very same expression.
// json_valid: a malformed row must not fail an insert or the building of an index.
const jsonField = (column: string, path: string) => `iif(json_valid(${column}), ${column} ${path}, NULL)`;
const ANSWERED_AT = jsonField("verdict_json", "->> '$.at'");
const FLUSHED_AT = jsonField("verdict_json", "->> '$.flushed'");
const VERDICT = jsonField("verdict_json", "->> '$.verdict'");
const CHANNEL = jsonField("card_json", "-> '$.channel'"); // as JSON: a name cut inside an emoji is not valid text

/**
 * What keeps the app's Yay/Nay calls fast in a large workspace. The calls are right without them, only slower.
 * An index is built once per workspace: to change one, give it a new name.
 */
const CARD_INDEXES = [
  `idx_cards_answered ON yaynay_cards(${ANSWERED_AT}) WHERE verdict_json IS NOT NULL`,
  `idx_cards_flushed ON yaynay_cards(${FLUSHED_AT}) WHERE ${FLUSHED_AT} IS NOT NULL`,
  `idx_cards_verdict ON yaynay_cards(${VERDICT}, ${CHANNEL})`, // no verdict: a waiting card
];

const isVideo = (file: string) => /\.(mp4|mov)$/.test(file);

const WELCOME_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Welcome to Slipway</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; --bg: #0f1117; --card: #191c26; --text: #f3f5fa; --muted: #98a2b3; --accent: #5b8cff; --line: #ffffff18; }
  @media (prefers-color-scheme: light) { :root { --bg: #f6f7fb; --card: #ffffff; --text: #101828; --muted: #475467; --accent: #2563eb; --line: #00000014; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); min-height: 100dvh; padding: 24px 18px 40px; }
  main { max-width: 520px; margin: 0 auto; display: grid; gap: 16px; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 99px; background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent); font-size: 12px; font-weight: 700; width: fit-content; }
  h1 { margin: 0; font-size: 28px; letter-spacing: -0.02em; line-height: 1.15; }
  p { margin: 0; color: var(--muted); line-height: 1.5; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 16px; display: grid; gap: 10px; }
  .card h2 { margin: 0; font-size: 16px; }
  .cta { appearance: none; border: 0; border-radius: 12px; background: var(--accent); color: #fff; font: inherit; font-weight: 650; padding: 13px 16px; cursor: pointer; }
  .b .hero { border: 2px solid var(--accent); background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 18%, var(--card)), var(--card)); }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px; }
  .stat b { display: block; font-size: 20px; }
  .stat span { font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<main id="root">
  <span class="pill" id="badge">Slipway Preview</span>
  <section class="card hero" id="hero-card">
    <h1 id="headline">Review agent mockups on your phone.</h1>
    <p id="subhead">Turn on <strong>Markup</strong> below, tap any element on this page, and speak or type what should change.</p>
    <button class="cta" id="primary-cta" type="button">Try tapping me in Markup mode</button>
  </section>
  <section class="row">
    <div class="stat" id="stat-speed"><b>&lt; 2s</b><span>Diff deploy</span></div>
    <div class="stat" id="stat-voice"><b>Voice</b><span>Point &amp; speak</span></div>
  </section>
  <section class="card" id="next-steps">
    <h2>Deploy your own</h2>
    <p>Run <code>slipway login</code> on your laptop, then <code>slipway deploy dist</code> to push any static mockup here.</p>
  </section>
</main>
<script>
  const v = new URLSearchParams(location.search).get("variant");
  if (v === "b") {
    document.body.classList.add("b");
    document.getElementById("badge").textContent = "Variant B · Bold";
    document.getElementById("headline").textContent = "Point, speak, ship.";
    document.getElementById("subhead").textContent = "Higher-contrast accent hero designed for fast glanceable decisions.";
  } else if (v === "a") {
    document.getElementById("badge").textContent = "Variant A · Clean";
  }
  document.getElementById("primary-cta").addEventListener("click", (e) => {
    e.target.textContent = "Tapped! Now try Markup mode below";
  });
</script>
</body>
</html>
`;

type CallerCtx = {
  workspaceId: string;
  workspaceSlug: string;
  id: string;
  name: string;
  owner: boolean;
  person?: string;
  apps?: string;
};

type Waiter = { resolve: () => void; timer: ReturnType<typeof setTimeout> };

export class WorkspaceDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private uploads = new Set<{ sha256: string }>();
  private cleanup: Promise<unknown> = Promise.resolve(); // the last gcBlobs
  private r2Delete?: Promise<unknown>; // the one gcBlobs is waiting for
  private noteWaiters = new Map<string, Set<Waiter>>();
  private copyWaiters = new Map<string, Set<Waiter>>();
  private batchWaiters = new Map<string, Set<Waiter>>();
  private cardIndexesStarted = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS apps (
        name TEXT PRIMARY KEY,
        current_release TEXT NOT NULL,
        created_by TEXT,
        token_id TEXT,
        access TEXT NOT NULL DEFAULT 'workspace',
        expires_at INTEGER,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS releases (
        app TEXT NOT NULL,
        id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        meta_json TEXT NOT NULL,
        total_bytes INTEGER NOT NULL,
        PRIMARY KEY (app, id)
      );
      CREATE TABLE IF NOT EXISTS release_files (
        app TEXT NOT NULL,
        release_id TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        PRIMARY KEY (app, release_id, path)
      );
      CREATE INDEX IF NOT EXISTS idx_rf_sha ON release_files(sha256);
      CREATE TABLE IF NOT EXISTS blobs (
        sha256 TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feedback_notes (
        id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        release_id TEXT,
        path TEXT NOT NULL,
        text TEXT NOT NULL,
        target_json TEXT,
        has_image INTEGER NOT NULL DEFAULT 0,
        author TEXT NOT NULL,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        done_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_notes_app ON feedback_notes(app);
      CREATE TABLE IF NOT EXISTS seen (
        app TEXT NOT NULL,
        person TEXT NOT NULL,
        release_id TEXT NOT NULL,
        PRIMARY KEY (app, person)
      );
      CREATE TABLE IF NOT EXISTS yaynay_batches (
        batch TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT,
        finished_at INTEGER,
        media_purged INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS yaynay_cards (
        batch TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        card_json TEXT NOT NULL,
        verdict_json TEXT,
        PRIMARY KEY (batch, id)
      );
      CREATE TABLE IF NOT EXISTS yaynay_media (
        batch TEXT NOT NULL,
        file TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        PRIMARY KEY (batch, file)
      );
      CREATE TABLE IF NOT EXISTS copy_items (
        id TEXT PRIMARY KEY, created TEXT NOT NULL, overview TEXT NOT NULL, due INTEGER, item TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_copy_due ON copy_items(due);
      CREATE TABLE IF NOT EXISTS copy_media (
        batch TEXT NOT NULL, file TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL,
        PRIMARY KEY (batch, file)
      );
      CREATE TABLE IF NOT EXISTS review_routes (
        route TEXT PRIMARY KEY, token TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
        pending INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_pending ON review_routes(token, pending);
      CREATE TABLE IF NOT EXISTS devices (
        push_id TEXT PRIMARY KEY,
        key_b64 TEXT NOT NULL,
        user_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        sha256 TEXT NOT NULL,
        apps TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tickets (
        token TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        host TEXT NOT NULL,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shares (
        id TEXT PRIMARY KEY,
        token_hash TEXT UNIQUE NOT NULL,
        app TEXT NOT NULL,
        created_by TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  private getMeta(k: string): string | null {
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  }

  private setMeta(k: string, v: string) {
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v);
  }

  private blobKey(wsId: string, sha: string) {
    return `ws/${wsId}/blobs/${sha}`;
  }

  private noteImageKey(wsId: string, app: string, id: string) {
    return `ws/${wsId}/feedback/${app}/${id}.jpg`;
  }

  private yaynayMediaKey(wsId: string, batch: string, file: string) {
    return `ws/${wsId}/yaynay/${batch}/${file}`;
  }

  private appUrl(app: string, wsSlug: string) {
    return `https://${previewHost(app, wsSlug, this.env.PREVIEW_DOMAIN)}`;
  }

  private serverUrl() {
    return `https://${this.env.API_DOMAIN}`;
  }

  private async ensureSeeded(wsId: string, wsSlug: string) {
    // Runs on every API request: write only what changed.
    if (this.getMeta("workspaceId") !== wsId) this.setMeta("workspaceId", wsId);
    if (this.getMeta("slug") !== wsSlug) this.setMeta("slug", wsSlug);
    if (this.getMeta("seeded")) return;
    this.setMeta("seeded", "1");
    // Seed a welcome static preview + a sample comparison Yay/Nay card so first sign-in & App Review have live content.
    const htmlBytes = new TextEncoder().encode(WELCOME_HTML);
    const sha = await sha256Hex(htmlBytes);
    await this.env.BLOBS.put(this.blobKey(wsId, sha), htmlBytes, {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
    const now = new Date();
    const nowIso = now.toISOString();
    const releaseId = `${releaseStamp(now.getTime())}-${randomHex(2)}`;
    this.sql.exec("INSERT OR IGNORE INTO blobs (sha256, size, created_at) VALUES (?, ?, ?)", sha, htmlBytes.length, now.getTime());
    this.sql.exec(
      "INSERT OR IGNORE INTO apps (name, current_release, created_by, token_id, access, expires_at, updated_at) VALUES (?, ?, ?, ?, 'workspace', NULL, ?)",
      "welcome",
      releaseId,
      "slipway",
      "system",
      nowIso,
    );
    const meta: ReleaseMeta = {
      message: "Interactive sample mockup — try Markup mode or compare variants in Yay/Nay",
      agent: "slipway",
      by: "system",
      path: "/",
    };
    this.sql.exec(
      "INSERT OR IGNORE INTO releases (app, id, created_at, meta_json, total_bytes) VALUES (?, ?, ?, ?, ?)",
      "welcome",
      releaseId,
      nowIso,
      JSON.stringify(meta),
      htmlBytes.length,
    );
    this.sql.exec(
      "INSERT OR IGNORE INTO release_files (app, release_id, path, sha256, size) VALUES (?, ?, '/index.html', ?, ?)",
      "welcome",
      releaseId,
      sha,
      htmlBytes.length,
    );

    const previewBase = this.appUrl("welcome", wsSlug);
    const card: Card = {
      id: randomHex(4),
      ref: "welcome-hero",
      channel: "welcome",
      stage: "preview",
      question: "Which hero direction feels stronger?",
      kind: "compare",
      title: "Sample comparison card",
      hook: "Tap either option to inspect the live page, or pick a winner right here.",
      media: [],
      options: [
        { id: "a", label: "Variant A · Clean", description: "Calm neutral surface", url: `${previewBase}/?variant=a`, app: "welcome", path: "/?variant=a" },
        { id: "b", label: "Variant B · Bold", description: "Accent border + gradient", url: `${previewBase}/?variant=b`, app: "welcome", path: "/?variant=b" },
      ],
      reasons: ["too busy", "low contrast", "copy needs work"],
      created: nowIso,
    };
    this.sql.exec(
      "INSERT OR IGNORE INTO yaynay_batches (batch, created_at, updated_at, sent_at, finished_at, media_purged) VALUES (?, ?, ?, NULL, NULL, 0)",
      "welcome-compare",
      nowIso,
      nowIso,
    );
    this.sql.exec(
      "INSERT OR IGNORE INTO yaynay_cards (batch, id, seq, card_json, verdict_json) VALUES (?, ?, 0, ?, NULL)",
      "welcome-compare",
      card.id,
      JSON.stringify(card),
    );
  }

  private scheduleNextAlarm() {
    // A maintenance sweep must never postpone a draft that's about to be sent.
    const due = this.sql.exec<{ due: number | null }>("SELECT MIN(due) AS due FROM copy_items").one().due;
    const next = Math.min(due ?? Infinity, Date.now() + 3600_000);
    this.ctx.waitUntil(this.ctx.storage.setAlarm(next));
  }

  async alarm() {
    const wsId = this.getMeta("workspaceId");
    if (!wsId) return;
    const now = Date.now();
    for (const { id } of this.sql.exec<{ id: string }>("SELECT id FROM copy_items WHERE due <= ?", now).toArray()) {
      const item = this.readCopy(id);
      if (copy.takeDraft(item)) this.writeCopy(item);
    }
    // 1. Sweep expired apps.
    const expiredApps = this.sql
      .exec<{ name: string }>("SELECT name FROM apps WHERE expires_at IS NOT NULL AND expires_at <= ?", now)
      .toArray();
    for (const { name } of expiredApps) {
      await this.deleteAppInternal(wsId, name);
    }
    // 2. Sweep expired tickets and shares.
    this.sql.exec("DELETE FROM tickets WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM shares WHERE expires_at <= ?", now);
    // 3. Sweep Yay/Nay media 7 days after completion, and whole batch after 90 days.
    const oldMedia = this.sql
      .exec<{ batch: string }>(
        "SELECT batch FROM yaynay_batches WHERE finished_at IS NOT NULL AND media_purged = 0 AND finished_at <= ?",
        now - YAYNAY_MEDIA_TTL_MS,
      )
      .toArray();
    for (const { batch } of oldMedia) {
      const files = this.sql.exec<{ file: string }>("SELECT file FROM yaynay_media WHERE batch = ?", batch).toArray();
      await this.deleteObjects(files.map((f) => this.yaynayMediaKey(wsId, batch, f.file)));
      this.sql.exec("DELETE FROM yaynay_media WHERE batch = ?", batch);
      this.sql.exec("UPDATE yaynay_batches SET media_purged = 1 WHERE batch = ?", batch);
    }
    const oldBatches = this.sql
      .exec<{ batch: string }>(
        "SELECT batch FROM yaynay_batches WHERE finished_at IS NOT NULL AND finished_at <= ?",
        now - YAYNAY_BATCH_TTL_MS,
      )
      .toArray();
    for (const { batch } of oldBatches) {
      await this.removeBatchInternal(wsId, batch);
    }
    // One scan for every app removed above. Always run it: an interrupted sweep is retried with those apps already gone.
    await this.gcBlobs(wsId);
    // Reschedule if anything still has an expiration.
    const remaining = this.sql
      .exec<{ c: number }>(
        "SELECT (SELECT COUNT(*) FROM apps WHERE expires_at IS NOT NULL) + (SELECT COUNT(*) FROM yaynay_batches WHERE finished_at IS NOT NULL) + (SELECT COUNT(*) FROM copy_items WHERE due IS NOT NULL) AS c",
      )
      .toArray()[0]?.c;
    if (remaining && remaining > 0) this.scheduleNextAlarm();
  }

  private notifyNoteWaiters(app: string) {
    const set = this.noteWaiters.get(app);
    if (!set) return;
    for (const w of set) {
      clearTimeout(w.timer);
      w.resolve();
    }
    set.clear();
  }

  private notifyBatchWaiters(batch: string) {
    const set = this.batchWaiters.get(batch);
    if (set) {
      for (const w of set) {
        clearTimeout(w.timer);
        w.resolve();
      }
      set.clear();
    }
    for (const ws of this.ctx.getWebSockets(`batch:${batch}`)) {
      try {
        ws.send(JSON.stringify({ event: "change", batch }));
      } catch {}
    }
  }

  private waitOn(map: Map<string, Set<Waiter>>, key: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      const waiter: Waiter = {
        resolve: () => {
          set!.delete(waiter);
          resolve();
        },
        timer: setTimeout(() => {
          set!.delete(waiter);
          resolve();
        }, ms),
      };
      set.add(waiter);
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws: WebSocket) {
    ws.close();
  }

  private async deleteObjects(keys: string[]) {
    for (let i = 0; i < keys.length; i += MAX_R2_DELETE) await this.env.BLOBS.delete(keys.slice(i, i + MAX_R2_DELETE));
  }

  /** Delete stored files that no release uses. Call it after removing releases or apps. One runs at a time. */
  private gcBlobs(wsId: string): Promise<void> {
    const run = this.cleanup.then(() => this.removeUnusedBlobs(wsId));
    this.cleanup = run.catch(() => {});
    return run;
  }

  /**
   * A row in `blobs` promises that R2 has the file and that nothing is deleting it: deploys rely on that. So the rows go
   * first, in one step with saving the list of files being deleted. The next cleanup finishes a list left by a failure.
   */
  private async removeUnusedBlobs(wsId: string) {
    for (;;) {
      const list = this.deletingBlobs();
      for (const sha of Object.keys(list)) if (this.hasBlob(sha)) delete list[sha]; // uploaded again since
      const uploading = new Set([...this.uploads].map((u) => u.sha256));
      let group = Object.keys(list).filter((sha) => !uploading.has(sha)).slice(0, MAX_R2_DELETE);
      let more = group.length > 0;
      if (!more) {
        const unused = this.sql
          .exec<{ sha256: string }>(
            "SELECT b.sha256 FROM blobs b LEFT JOIN release_files rf ON rf.sha256 = b.sha256 WHERE rf.sha256 IS NULL AND b.created_at < ? LIMIT ?",
            Date.now() - BLOB_GRACE_MS, // keep fresh in-flight uploads
            MAX_R2_DELETE,
          )
          .toArray();
        more = unused.length === MAX_R2_DELETE;
        group = unused.map((u) => u.sha256).filter((sha) => !uploading.has(sha));
        for (const sha of group) this.sql.exec("DELETE FROM blobs WHERE sha256 = ?", sha);
      }
      for (const sha of group) list[sha] = Date.now();
      this.saveDeleting(list); // on disk before R2 is called: Durable Objects hold calls back until then
      if (!group.length) return;
      this.r2Delete = settleWithin(R2_DELETE_MS, this.env.BLOBS.delete(group.map((sha) => this.blobKey(wsId, sha))));
      try {
        await this.r2Delete;
      } finally {
        this.r2Delete = undefined;
      }
      for (const sha of group) delete list[sha];
      this.saveDeleting(list);
      if (!more) return;
    }
  }

  /** Files whose R2 delete has not been confirmed, and when it was sent. */
  private deletingBlobs(): Record<string, number> {
    return JSON.parse(this.getMeta("deleting") ?? "{}");
  }

  private saveDeleting(list: Record<string, number>) {
    if (Object.keys(list).length) this.setMeta("deleting", JSON.stringify(list));
    else if (this.getMeta("deleting")) this.sql.exec("DELETE FROM meta WHERE k = 'deleting'");
  }

  private hasBlob(sha: string) {
    return this.sql.exec("SELECT 1 FROM blobs WHERE sha256 = ?", sha).toArray().length > 0;
  }

  /** Whether a file is stored. One that no lasting app uses is then kept as if just uploaded: a deploy is about to use it. */
  private holdBlob(sha: string) {
    if (!this.hasBlob(sha)) return false;
    const now = Date.now();
    this.sql.exec(
      `UPDATE blobs SET created_at = ? WHERE sha256 = ? AND NOT EXISTS (
         SELECT 1 FROM release_files f JOIN apps a ON a.name = f.app
         WHERE f.sha256 = blobs.sha256 AND (a.expires_at IS NULL OR a.expires_at > ?))`,
      now,
      sha,
      now + BLOB_GRACE_MS,
    );
    return true;
  }

  /** Wait until no R2 delete that was already sent can remove this file. */
  private async blobDeleted(sha: string) {
    for (;;) {
      const left = (this.deletingBlobs()[sha] ?? 0) + R2_DELETE_MS - Date.now();
      if (left <= 0) return;
      await settleWithin(left, this.r2Delete ?? new Promise(() => {})).catch(() => {});
    }
  }

  /** Leaves the app's stored files behind: call gcBlobs afterwards. */
  private async deleteAppInternal(wsId: string, name: string) {
    const noteImgs = this.sql
      .exec<{ id: string }>("SELECT id FROM feedback_notes WHERE app = ? AND has_image = 1", name)
      .toArray();
    await this.deleteObjects(noteImgs.map((n) => this.noteImageKey(wsId, name, n.id)));
    this.sql.exec("DELETE FROM feedback_notes WHERE app = ?", name);
    this.sql.exec("DELETE FROM seen WHERE app = ?", name);
    this.sql.exec("DELETE FROM release_files WHERE app = ?", name);
    this.sql.exec("DELETE FROM releases WHERE app = ?", name);
    this.sql.exec("DELETE FROM tickets WHERE app = ?", name);
    this.sql.exec("DELETE FROM shares WHERE app = ?", name);
    this.sql.exec("DELETE FROM apps WHERE name = ?", name);
  }

  private async removeBatchInternal(wsId: string, batch: string) {
    const files = this.sql.exec<{ file: string }>("SELECT file FROM yaynay_media WHERE batch = ?", batch).toArray();
    await this.deleteObjects(files.map((f) => this.yaynayMediaKey(wsId, batch, f.file)));
    this.sql.exec("DELETE FROM yaynay_media WHERE batch = ?", batch);
    this.sql.exec("DELETE FROM yaynay_cards WHERE batch = ?", batch);
    this.sql.exec("DELETE FROM yaynay_batches WHERE batch = ?", batch);
    this.sql.exec("DELETE FROM review_routes WHERE kind = 'batch' AND name = ?", batch);
  }

  private async pushNotification(note: Record<string, unknown>, category?: string) {
    const devices = this.sql.exec<{ push_id: string; key_b64: string }>("SELECT push_id, key_b64 FROM devices").toArray();
    if (!devices.length) return;
    const waiting =
      this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM yaynay_cards WHERE verdict_json IS NULL").toArray()[0]?.c ?? 0;
    const payload = { ...note, badge: waiting };
    const relay = this.env.RELAY.get(this.env.RELAY.idFromName("global"));
    await Promise.all(
      devices.map(async (d) => {
        try {
          const ciphertext = await sealPush(d.key_b64, payload);
          const res = await relay.fetch("https://relay.internal/v1/push", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pushId: d.push_id, ciphertext, ...(category ? { category } : {}) }),
          });
          if (res.status === 404) {
            this.sql.exec("DELETE FROM devices WHERE push_id = ?", d.push_id);
          }
        } catch (err) {
          console.error("cloud push failed:", (err as Error).message);
        }
      }),
    );
  }

  private readCaller(req: Request): CallerCtx {
    const raw = req.headers.get("x-slipway-caller");
    if (!raw) throw new HttpError(401, "missing caller context");
    return JSON.parse(raw) as CallerCtx;
  }

  async fetch(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);
      const path = url.pathname;

      // Internal routes called by the Worker router (preview serving, ticket redemption, account purge).
      if (path.startsWith("/internal/")) return await this.handleInternal(req, url);

      const caller = this.readCaller(req);
      await this.ensureSeeded(caller.workspaceId, caller.workspaceSlug);
      return await this.handleApi(req, url, caller);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse({ error: err.message }, err.status);
      console.error("workspace-do error:", err);
      return jsonResponse({ error: err instanceof Error ? err.message : "internal error" }, 500);
    }
  }

  private async handleInternal(req: Request, url: URL): Promise<Response> {
    if (url.pathname === "/internal/redeem-ticket" && req.method === "POST") {
      const { ticket, host } = (await req.json()) as { ticket: string; host: string };
      const row = this.sql
        .exec<{ app: string; host: string; user_id: string; expires_at: number }>(
          "SELECT app, host, user_id, expires_at FROM tickets WHERE token = ?",
          ticket,
        )
        .toArray()[0];
      if (!row || row.expires_at < Date.now() || row.host !== host) {
        return jsonResponse({ error: "invalid or expired ticket" }, 401);
      }
      this.sql.exec("DELETE FROM tickets WHERE token = ?", ticket);
      return jsonResponse({ app: row.app, userId: row.user_id });
    }

    if (url.pathname === "/internal/verify-share" && req.method === "POST") {
      const { tokenHash, app } = (await req.json()) as { tokenHash: string; app: string };
      const row = this.sql
        .exec<{ id: string; app: string; expires_at: number }>(
          "SELECT id, app, expires_at FROM shares WHERE token_hash = ? AND app = ?",
          tokenHash,
          app,
        )
        .toArray()[0];
      if (!row || row.expires_at < Date.now()) return jsonResponse({ error: "share link expired or revoked" }, 403);
      return jsonResponse({ id: row.id, app: row.app, expiresAt: row.expires_at });
    }

    if (url.pathname === "/internal/resolve-file" && req.method === "GET") {
      const app = url.searchParams.get("app") ?? "";
      const reqPath = url.searchParams.get("path") ?? "/";
      const accept = url.searchParams.get("accept") ?? "";
      // The Worker remembers slugs for a few minutes: after an account deletion this one may belong to someone else.
      const slug = url.searchParams.get("slug");
      if (slug !== null && slug !== this.getMeta("slug")) return jsonResponse({ error: "not found" }, 404);
      const appRow = this.sql
        .exec<{ current_release: string; expires_at: number | null }>(
          "SELECT current_release, expires_at FROM apps WHERE name = ?",
          app,
        )
        .toArray()[0];
      if (!appRow) return jsonResponse({ error: "no app" }, 404);
      if (appRow.expires_at && appRow.expires_at <= Date.now()) return jsonResponse({ error: "app expired" }, 404);

      const clean = normalizeFilePath(reqPath);
      if (!clean) return jsonResponse({ error: "bad path" }, 400);
      // Block dotfiles except /.well-known
      const segments = clean.split("/").filter(Boolean);
      if (segments.some((seg, i) => seg.startsWith(".") && !(i === 0 && seg === ".well-known"))) {
        return jsonResponse({ error: "not found" }, 404);
      }

      const lookup = (p: string) =>
        this.sql
          .exec<{ path: string; sha256: string; size: number }>(
            "SELECT path, sha256, size FROM release_files WHERE app = ? AND release_id = ? AND path = ?",
            app,
            appRow.current_release,
            p,
          )
          .toArray()[0];

      let hit = lookup(clean);
      if (!hit && clean.endsWith("/")) hit = lookup(`${clean}index.html`);
      if (!hit && !clean.endsWith("/")) {
        const dirIndex = lookup(`${clean}/index.html`);
        if (dirIndex) return jsonResponse({ redirect: `${clean}/` });
        hit = lookup(`${clean}.html`);
      }
      if (!hit && accept.includes("text/html")) {
        hit = lookup("/index.html"); // SPA fallback
      }
      if (!hit) return jsonResponse({ error: "not found" }, 404);
      const wsId = this.getMeta("workspaceId");
      return jsonResponse({
        key: this.blobKey(wsId!, hit.sha256),
        sha256: hit.sha256,
        size: hit.size,
        contentType: contentTypeFor(hit.path),
      });
    }

    if (url.pathname === "/internal/mint-cli-token" && req.method === "POST") {
      const { workspaceId, workspaceSlug, name } = (await req.json()) as {
        workspaceId: string;
        workspaceSlug: string;
        name: string;
      };
      await this.ensureSeeded(workspaceId, workspaceSlug);
      const tokenName = `${name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "cli"}-${randomHex(3)}`;
      const raw = `slw_${randomBase64Url(24)}`;
      const hash = await sha256Hex(raw);
      const id = randomHex(8);
      const created = new Date().toISOString();
      this.sql.exec("INSERT INTO tokens (id, name, sha256, apps, created_at) VALUES (?, ?, ?, NULL, ?)", id, tokenName, hash, created);
      const dir = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global"));
      await dir.fetch("https://dir.internal/token/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha256: hash, workspaceId, tokenId: id, name: tokenName }),
      });
      return jsonResponse({ token: raw, name: tokenName, id, created });
    }

    if (url.pathname === "/internal/purge" && req.method === "DELETE") {
      const { workspaceId } = (await req.json()) as { workspaceId: string };
      await this.cleanup; // a delete still running could remove files uploaded after a new sign-up
      // Delete all R2 blobs under ws/<workspaceId>/
      let cursor: string | undefined;
      do {
        const listed = await this.env.BLOBS.list({ prefix: `ws/${workspaceId}/`, cursor });
        if (listed.objects.length) await this.env.BLOBS.delete(listed.objects.map((o) => o.key));
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      for (const tbl of [
        "meta",
        "apps",
        "releases",
        "release_files",
        "blobs",
        "feedback_notes",
        "seen",
        "yaynay_batches",
        "yaynay_cards",
        "yaynay_media",
        "copy_items",
        "copy_media",
        "review_routes",
        "devices",
        "tokens",
        "tickets",
        "shares",
      ]) {
        this.sql.exec(`DELETE FROM ${tbl}`);
      }
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "not found" }, 404);
  }

  private async handleApi(req: Request, url: URL, caller: CallerCtx): Promise<Response> {
    const [, , resource, seg1, seg2, seg3, seg4] = url.pathname.split("/");
    const method = req.method;

    if (resource === "version" && method === "GET") {
      return jsonResponse({ version: "0.1.0", caller: caller.name, deploy: "manifest", workspace: caller.workspaceSlug });
    }

    if (resource === "inbox" && method === "GET") {
      return jsonResponse(this.listInbox(caller));
    }

    if (resource === "blobs" && seg1 && method === "PUT") {
      if (caller.person) throw new HttpError(403, "only deploy tokens upload blobs");
      if (!SHA256_RE.test(seg1)) throw new HttpError(400, "invalid sha256");
      const upload = { sha256: seg1 };
      this.uploads.add(upload); // from here on no cleanup starts deleting this file
      try {
        return await this.putBlob(req, caller, seg1);
      } finally {
        this.uploads.delete(upload);
      }
    }

    if (resource === "devices") {
      if (!caller.person) throw new HttpError(403, "devices belong to people signed in to the iPhone app");
      if (!seg1 && method === "POST") {
        const { pushId, key } = (await req.json()) as { pushId?: unknown; key?: unknown };
        const validKey = typeof key === "string" && /^[A-Za-z0-9+/]{43}=$/.test(key);
        if (typeof pushId !== "string" || !/^[\w-]{16,64}$/.test(pushId) || !validKey) {
          throw new HttpError(400, "pushId and 32-byte base64 key are required");
        }
        this.sql.exec(
          "INSERT OR REPLACE INTO devices (push_id, key_b64, user_id, updated_at) VALUES (?, ?, ?, ?)",
          pushId,
          key,
          caller.person,
          new Date().toISOString(),
        );
        return jsonResponse({ ok: true });
      }
      if (seg1 && method === "DELETE") {
        this.sql.exec("DELETE FROM devices WHERE push_id = ? AND user_id = ?", seg1, caller.person);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "not found" }, 404);
    }

    if (resource === "tokens") {
      if (!caller.owner && !caller.person) throw new HttpError(403, "only workspace owners manage tokens");
      return await this.handleTokens(req, caller, seg1);
    }

    if (["copy", "reviews", "yaynay"].includes(resource) && caller.apps) {
      throw new HttpError(403, "app-scoped tokens cannot access workspace reviews");
    }
    if (resource === "reviews" && !seg1 && !caller.person) {
      if (method === "GET") return jsonResponse(this.pendingReviews(caller.id));
      if (method === "POST") {
        const { route, key } = await req.json<{ route: string; key: string }>();
        if (typeof route !== "string" || typeof key !== "string" || !key) throw new HttpError(400, "expected a receipt");
        this.ackReview(caller.id, route, key);
        return jsonResponse({ ok: true });
      }
    }
    if (resource === "copy") {
      return await this.handleCopy(req, url, caller, url.pathname.split("/").slice(3).map(decodeURIComponent));
    }

    if (resource === "yaynay") {
      const parts = url.pathname.split("/").slice(3).map(decodeURIComponent);
      return await this.handleYaynay(req, url, caller, parts);
    }

    if (resource !== "apps") return jsonResponse({ error: "not found" }, 404);

    if (!seg1 && method === "GET") {
      return jsonResponse(this.listApps(caller));
    }

    const name = seg1 ? decodeURIComponent(seg1) : "";
    if (!NAME_RE.test(name)) throw new HttpError(400, "app names must be lowercase letters, digits and dashes");
    if (caller.apps && !matchesPattern(caller.apps, name)) {
      throw new HttpError(403, `token "${caller.name}" may only use apps matching ${caller.apps}`);
    }

    // Check manifest (returns missing sha256 blobs)
    if (seg2 === "manifest" && method === "POST") {
      if (caller.person) throw new HttpError(403, "the iPhone app cannot deploy apps");
      const body = (await req.json()) as { files?: unknown };
      const files = validateManifest(body.files);
      const missing: string[] = [];
      for (const f of files) {
        if (!this.holdBlob(f.sha256)) missing.push(f.sha256);
      }
      return jsonResponse({ missing: [...new Set(missing)] });
    }

    // Commit atomic static release
    if (seg2 === "releases" && method === "POST") {
      if (caller.person) throw new HttpError(403, "the iPhone app cannot deploy apps");
      return await this.commitRelease(req, caller, name);
    }

    if (seg2 === "releases" && method === "GET") {
      return jsonResponse(this.listReleases(name));
    }

    if (seg2 === "rollback" && method === "POST") {
      if (caller.person) throw new HttpError(403, "the iPhone app cannot roll back apps");
      const to = url.searchParams.get("release") ?? undefined;
      return jsonResponse(this.rollback(caller, name, to));
    }

    if (!seg2 && method === "DELETE") {
      if (caller.person) throw new HttpError(403, "the iPhone app cannot remove apps");
      await this.deleteAppInternal(caller.workspaceId, name);
      await this.gcBlobs(caller.workspaceId);
      return jsonResponse({ removed: name });
    }

    if (seg2 === "pin" && method === "POST") {
      const app = this.sql.exec("SELECT 1 FROM apps WHERE name = ?", name).toArray();
      if (!app.length) throw new HttpError(404, `no app named ${name}`);
      this.sql.exec("UPDATE apps SET expires_at = NULL WHERE name = ?", name);
      return jsonResponse({ pinned: name });
    }

    if (seg2 === "seen" && method === "POST") {
      if (!caller.person) throw new HttpError(403, "only signed-in people mark releases seen");
      const { release } = (await req.json()) as { release?: unknown };
      if (typeof release !== "string") throw new HttpError(400, "release required");
      this.sql.exec("INSERT OR REPLACE INTO seen (app, person, release_id) VALUES (?, ?, ?)", name, caller.person, release);
      return jsonResponse({ ok: true });
    }

    if (seg2 === "ticket" && method === "POST") {
      if (!caller.person) throw new HttpError(403, "only signed-in users may mint preview tickets");
      const app = this.sql.exec("SELECT 1 FROM apps WHERE name = ?", name).toArray();
      if (!app.length) throw new HttpError(404, `no app named ${name}`);
      const ticket = randomBase64Url(24);
      const host = previewHost(name, caller.workspaceSlug, this.env.PREVIEW_DOMAIN);
      this.sql.exec(
        "INSERT INTO tickets (token, app, host, user_id, expires_at) VALUES (?, ?, ?, ?, ?)",
        ticket,
        name,
        host,
        caller.person,
        Date.now() + 60_000,
      );
      return jsonResponse({ ticket, host, url: `https://${host}/__slipway/auth?ticket=${encodeURIComponent(ticket)}` });
    }

    if (seg2 === "share") {
      return await this.handleShare(req, caller, name, seg3);
    }

    if (seg2 === "feedback") {
      return await this.handleFeedback(req, url, caller, name, seg3, seg4);
    }

    return jsonResponse({ error: "not found" }, 404);
  }

  private async putBlob(req: Request, caller: CallerCtx, sha: string): Promise<Response> {
    await this.blobDeleted(sha);
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > MAX_DEPLOY_BYTES) throw new HttpError(413, "blob too large");
    const actual = await sha256Hex(bytes);
    if (actual !== sha) throw new HttpError(400, "sha256 mismatch");
    const used = this.sql.exec<{ total: number }>("SELECT COALESCE(SUM(size), 0) AS total FROM blobs").toArray()[0]?.total ?? 0;
    const exists = this.holdBlob(sha);
    if (!exists && used + bytes.length > MAX_WORKSPACE_BYTES) {
      throw new HttpError(413, "workspace storage quota exceeded (500 MB); delete unused apps to free space");
    }
    if (!exists) {
      await this.env.BLOBS.put(this.blobKey(caller.workspaceId, sha), bytes);
      this.sql.exec("INSERT OR REPLACE INTO blobs (sha256, size, created_at) VALUES (?, ?, ?)", sha, bytes.length, Date.now());
    }
    return jsonResponse({ sha256: sha, size: bytes.length }, 201);
  }

  private async handleTokens(req: Request, caller: CallerCtx, tokenName?: string): Promise<Response> {
    if (!tokenName && req.method === "GET") {
      const rows = this.sql
        .exec<{ name: string; apps: string | null; created_at: string }>("SELECT name, apps, created_at FROM tokens ORDER BY created_at DESC")
        .toArray();
      return jsonResponse(rows.map((r) => ({ name: r.name, apps: r.apps ?? undefined, created: r.created_at })));
    }
    if (!tokenName && req.method === "POST") {
      const { name, apps } = (await req.json()) as { name?: unknown; apps?: unknown };
      if (typeof name !== "string" || !NAME_RE.test(name) || name === "owner") {
        throw new HttpError(400, "token names must be lowercase letters, digits and dashes");
      }
      if (apps !== undefined && (typeof apps !== "string" || !/^[a-z0-9-]*\*?[a-z0-9-]*$/.test(apps))) {
        throw new HttpError(400, "--apps is a name pattern with at most one *, such as preview-*");
      }
      const existing = this.sql.exec("SELECT 1 FROM tokens WHERE name = ?", name).toArray();
      if (existing.length) throw new HttpError(409, `a token named ${name} exists; revoke it first`);
      const raw = `slw_${randomBase64Url(24)}`;
      const hash = await sha256Hex(raw);
      const id = randomHex(8);
      const created = new Date().toISOString();
      this.sql.exec("INSERT INTO tokens (id, name, sha256, apps, created_at) VALUES (?, ?, ?, ?, ?)", id, name, hash, apps ?? null, created);
      const dir = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global"));
      await dir.fetch("https://dir.internal/token/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha256: hash, workspaceId: caller.workspaceId, tokenId: id, name, apps }),
      });
      return jsonResponse({ name, apps, created, token: raw }, 201);
    }
    if (tokenName && req.method === "DELETE") {
      const existing = this.sql.exec("SELECT 1 FROM tokens WHERE name = ?", tokenName).toArray();
      if (!existing.length) throw new HttpError(404, `no token named ${tokenName}`);
      this.sql.exec("DELETE FROM tokens WHERE name = ?", tokenName);
      const dir = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global"));
      await dir.fetch("https://dir.internal/token/revoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: caller.workspaceId, name: tokenName }),
      });
      return jsonResponse({ revoked: tokenName });
    }
    return jsonResponse({ error: "not found" }, 404);
  }

  private async handleShare(req: Request, caller: CallerCtx, app: string, id?: string): Promise<Response> {
    const exists = this.sql.exec("SELECT 1 FROM apps WHERE name = ?", app).toArray();
    if (!exists.length) throw new HttpError(404, `no app named ${app}`);
    if (!id && req.method === "GET") {
      const rows = this.sql
        .exec<{ id: string; created_by: string; expires_at: number; created_at: string }>(
          "SELECT id, created_by, expires_at, created_at FROM shares WHERE app = ? AND expires_at > ? ORDER BY created_at DESC",
          app,
          Date.now(),
        )
        .toArray();
      return jsonResponse(
        rows.map((r) => ({ id: r.id, createdBy: r.created_by, created: r.created_at, expiresAt: new Date(r.expires_at).toISOString() })),
      );
    }
    if (!id && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { ttl?: unknown };
      const ttl = typeof body.ttl === "number" && body.ttl > 0 && body.ttl <= 30 * 86_400 ? Math.floor(body.ttl) : 7 * 86_400;
      const shareId = randomHex(6);
      const secret = randomBase64Url(24);
      const hash = await sha256Hex(secret);
      const expiresAt = Date.now() + ttl * 1000;
      this.sql.exec(
        "INSERT INTO shares (id, token_hash, app, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        shareId,
        hash,
        app,
        caller.person ?? caller.name,
        expiresAt,
        new Date().toISOString(),
      );
      this.scheduleNextAlarm();
      const host = previewHost(app, caller.workspaceSlug, this.env.PREVIEW_DOMAIN);
      return jsonResponse(
        {
          id: shareId,
          url: `https://${host}/__slipway/share?s=${encodeURIComponent(secret)}`,
          expiresAt: new Date(expiresAt).toISOString(),
        },
        201,
      );
    }
    if (id && req.method === "DELETE") {
      this.sql.exec("DELETE FROM shares WHERE app = ? AND id = ?", app, id);
      return jsonResponse({ revoked: id });
    }
    return jsonResponse({ error: "not found" }, 404);
  }

  private async commitRelease(req: Request, caller: CallerCtx, name: string): Promise<Response> {
    const body = (await req.json()) as { files?: unknown; meta?: Record<string, unknown>; ttl?: unknown };
    const files = validateManifest(body.files);
    for (const f of files) {
      if (!this.hasBlob(f.sha256)) throw new HttpError(400, `missing blob ${f.sha256}; upload via PUT /api/blobs/${f.sha256}`);
    }
    const ttl =
      typeof body.ttl === "number" && Number.isInteger(body.ttl) && body.ttl > 0 && body.ttl <= 366 * 86_400
        ? body.ttl
        : undefined;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const existing = this.sql
      .exec<{ current_release: string; expires_at: number | null }>("SELECT current_release, expires_at FROM apps WHERE name = ?", name)
      .toArray()[0];

    let stamp = releaseStamp(now);
    if (existing && stamp <= existing.current_release.slice(0, 17)) {
      stamp = releaseStamp(now + 20);
    }
    const releaseId = `${stamp}-${randomHex(2)}`;
    const meta = cleanReleaseMeta(body.meta ?? {}, caller.name);
    const totalBytes = files.reduce((s, f) => s + f.size, 0);

    // Default TTL for new cloud apps: 14 days unless explicitly set (redeploy without TTL keeps existing expiry).
    const expiresAt = ttl ? now + ttl * 1000 : existing ? existing.expires_at : now + DEFAULT_APP_TTL_S * 1000;

    this.sql.exec(
      "INSERT INTO releases (app, id, created_at, meta_json, total_bytes) VALUES (?, ?, ?, ?, ?)",
      name,
      releaseId,
      nowIso,
      JSON.stringify(meta),
      totalBytes,
    );
    for (const f of files) {
      this.sql.exec(
        "INSERT INTO release_files (app, release_id, path, sha256, size) VALUES (?, ?, ?, ?, ?)",
        name,
        releaseId,
        f.path,
        f.sha256,
        f.size,
      );
    }
    this.sql.exec(
      `INSERT INTO apps (name, current_release, created_by, token_id, access, expires_at, updated_at)
       VALUES (?, ?, ?, ?, 'workspace', ?, ?)
       ON CONFLICT(name) DO UPDATE SET current_release = excluded.current_release, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      name,
      releaseId,
      caller.name,
      caller.id,
      expiresAt,
      nowIso,
    );

    // Prune older releases beyond KEEP_RELEASES.
    const allRels = this.sql
      .exec<{ id: string }>("SELECT id FROM releases WHERE app = ? ORDER BY id DESC", name)
      .toArray()
      .map((r) => r.id);
    for (const old of allRels.filter((r) => r !== releaseId).slice(KEEP_RELEASES - 1)) {
      this.sql.exec("DELETE FROM release_files WHERE app = ? AND release_id = ?", name, old);
      this.sql.exec("DELETE FROM releases WHERE app = ? AND id = ?", name, old);
    }
    this.ctx.waitUntil(this.gcBlobs(caller.workspaceId));
    if (expiresAt) this.scheduleNextAlarm();

    const summary = meta.message ?? meta.subject ?? "New release";
    this.ctx.waitUntil(
      this.pushNotification({
        title: name,
        body: meta.agent ? `${summary} · ${meta.agent}` : summary,
        server: this.serverUrl(),
        app: name,
        release: releaseId,
        path: meta.path ?? "/",
      }),
    );

    return jsonResponse({
      name,
      url: this.appUrl(name, caller.workspaceSlug),
      kind: "static",
      release: releaseId,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined,
    });
  }

  private rollback(caller: CallerCtx, name: string, to?: string) {
    const app = this.sql.exec<{ current_release: string }>("SELECT current_release FROM apps WHERE name = ?", name).toArray()[0];
    if (!app) throw new HttpError(404, `no app named ${name}`);
    const rels = this.sql
      .exec<{ id: string }>("SELECT id FROM releases WHERE app = ? ORDER BY id DESC", name)
      .toArray()
      .map((r) => r.id);
    const target = to ?? rels.find((id) => id < app.current_release);
    if (!target) throw new HttpError(409, "no earlier release to roll back to");
    if (!rels.includes(target)) throw new HttpError(404, `no release ${target}`);
    this.sql.exec("UPDATE apps SET current_release = ?, updated_at = ? WHERE name = ?", target, new Date().toISOString(), name);
    return {
      name,
      url: this.appUrl(name, caller.workspaceSlug),
      kind: "static",
      release: target,
      previous: app.current_release,
    };
  }

  private listApps(caller: CallerCtx) {
    const now = Date.now();
    const rows = this.sql
      .exec<{ name: string; current_release: string; access: string; expires_at: number | null; updated_at: string; meta_json: string }>(
        `SELECT a.name, a.current_release, a.access, a.expires_at, a.updated_at, r.meta_json
         FROM apps a JOIN releases r ON r.app = a.name AND r.id = a.current_release
         WHERE a.expires_at IS NULL OR a.expires_at > ?
         ORDER BY a.updated_at DESC`,
        now,
      )
      .toArray();
    return rows
      .filter((r) => !caller.apps || matchesPattern(caller.apps, r.name))
      .map((r) => ({
        name: r.name,
        url: this.appUrl(r.name, caller.workspaceSlug),
        kind: "static",
        access: r.access,
        expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : undefined,
        release: { id: r.current_release, ...(JSON.parse(r.meta_json) as ReleaseMeta) },
        updated: r.updated_at,
      }));
  }

  private listReleases(name: string) {
    const app = this.sql.exec<{ current_release: string }>("SELECT current_release FROM apps WHERE name = ?", name).toArray()[0];
    if (!app) throw new HttpError(404, `no app named ${name}`);
    const rows = this.sql
      .exec<{ id: string; created_at: string; meta_json: string }>(
        "SELECT id, created_at, meta_json FROM releases WHERE app = ? ORDER BY id DESC",
        name,
      )
      .toArray();
    return rows.map((r) => ({
      id: r.id,
      current: r.id === app.current_release,
      created: r.created_at,
      ...(JSON.parse(r.meta_json) as ReleaseMeta),
    }));
  }

  private listInbox(caller: CallerCtx) {
    const apps = this.listApps(caller);
    const seenMap = new Map(
      caller.person
        ? this.sql
            .exec<{ app: string; release_id: string }>("SELECT app, release_id FROM seen WHERE person = ?", caller.person)
            .toArray()
            .map((s) => [s.app, s.release_id])
        : [],
    );
    return apps.map((app) => {
      const notes = this.readNotes(app.name, caller.person);
      return {
        ...app,
        unseen: Boolean(caller.person && seenMap.get(app.name) !== app.release.id),
        notes: {
          draft: notes.filter((n) => !n.sent).length,
          sent: notes.filter((n) => n.sent && !n.done).length,
        },
      };
    });
  }

  // --- Feedback notes ------------------------------------------------------

  private readNotes(app: string, person?: string): Note[] {
    const rows = this.sql
      .exec<{
        id: string;
        release_id: string | null;
        path: string;
        text: string;
        target_json: string | null;
        has_image: number;
        author: string;
        created_at: string;
        sent_at: string | null;
        done_at: string | null;
      }>("SELECT * FROM feedback_notes WHERE app = ? ORDER BY created_at DESC", app)
      .toArray();
    return rows
      .filter((r) => r.sent_at || (person && r.author === person))
      .map((r) => ({
        id: r.id,
        release: r.release_id ?? undefined,
        path: r.path,
        text: r.text,
        target: r.target_json ? (JSON.parse(r.target_json) as Target) : undefined,
        image: r.has_image === 1,
        author: r.author,
        created: r.created_at,
        sent: r.sent_at ?? undefined,
        done: r.done_at ?? undefined,
      }));
  }

  private async handleFeedback(
    req: Request,
    url: URL,
    caller: CallerCtx,
    app: string,
    id?: string,
    sub?: string,
  ): Promise<Response> {
    const appRow = this.sql.exec<{ current_release: string }>("SELECT current_release FROM apps WHERE name = ?", app).toArray()[0];
    if (!appRow) throw new HttpError(404, `no app named ${app}`);
    const method = req.method;

    if (!id && method === "GET") {
      const state = url.searchParams.get("state") ?? (caller.person ? "open" : "sent");
      const filterState = (list: Note[]) =>
        state === "all"
          ? list
          : state === "open"
            ? list.filter((n) => !n.done)
            : state === "draft"
              ? list.filter((n) => !n.sent)
              : state === "sent"
                ? list.filter((n) => n.sent && !n.done)
                : list.filter((n) => n.done);
      const wait = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 55);
      let notes = filterState(this.readNotes(app, caller.person));
      if (!notes.length && wait > 0) {
        await this.waitOn(this.noteWaiters, app, wait * 1000);
        notes = filterState(this.readNotes(app, caller.person));
      }
      return jsonResponse(notes);
    }

    if (!id && method === "POST") {
      if (!caller.person) throw new HttpError(403, "notes are written in the iPhone app");
      const body = (await req.json()) as Record<string, unknown>;
      const noteText = cleanText(body.text, 4000);
      if (!noteText) throw new HttpError(400, "a note needs text");
      const notePath = cleanText(body.path, 500) ?? "/";
      if (!notePath.startsWith("/")) throw new HttpError(400, "path starts with /");
      const openCount =
        this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM feedback_notes WHERE app = ? AND done_at IS NULL", app).toArray()[0]?.c ?? 0;
      if (openCount >= MAX_OPEN_NOTES) throw new HttpError(409, `${MAX_OPEN_NOTES} open notes is the limit`);
      const noteId = randomHex(6);
      let hasImage = 0;
      if (typeof body.image === "string" && body.image) {
        const bytes = base64Decode(body.image);
        if (bytes.length > MAX_NOTE_IMAGE_BYTES) throw new HttpError(413, "the image is larger than 4 MB");
        if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new HttpError(400, "the image must be a base64 JPEG");
        await this.env.BLOBS.put(this.noteImageKey(caller.workspaceId, app, noteId), bytes, {
          httpMetadata: { contentType: "image/jpeg" },
        });
        hasImage = 1;
      }
      const target = cleanTarget(body.target);
      const release = cleanText(body.release, 100) ?? appRow.current_release;
      const created = new Date().toISOString();
      const sendImmediately = body.send === true;
      const sent = sendImmediately ? created : null;
      this.sql.exec(
        `INSERT INTO feedback_notes (id, app, release_id, path, text, target_json, has_image, author, created_at, sent_at, done_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        noteId,
        app,
        release,
        notePath,
        noteText,
        target ? JSON.stringify(target) : null,
        hasImage,
        caller.person,
        created,
        sent,
      );
      if (sendImmediately) this.notifyNoteWaiters(app);
      const note: Note = {
        id: noteId,
        release,
        path: notePath,
        text: noteText,
        target,
        image: hasImage === 1,
        author: caller.person,
        created,
        sent: sent ?? undefined,
      };
      return jsonResponse(note, 201);
    }

    if (id === "send" && !sub && method === "POST") {
      if (!caller.person) throw new HttpError(403, "notes are sent from the iPhone app");
      const now = new Date().toISOString();
      const drafts = this.sql
        .exec<{ id: string }>("SELECT id FROM feedback_notes WHERE app = ? AND author = ? AND sent_at IS NULL", app, caller.person)
        .toArray();
      if (drafts.length) {
        this.sql.exec("UPDATE feedback_notes SET sent_at = ? WHERE app = ? AND author = ? AND sent_at IS NULL", now, app, caller.person);
        this.notifyNoteWaiters(app);
      }
      return jsonResponse({ sent: drafts.length });
    }

    if (id === "done" && !sub && method === "POST") {
      const { ids } = (await req.json()) as { ids?: unknown };
      if (!Array.isArray(ids) || !ids.length || !ids.every((i) => typeof i === "string")) {
        throw new HttpError(400, 'expected {"ids": ["<note id>", ...]}');
      }
      const now = new Date().toISOString();
      let done = 0;
      for (const noteId of ids) {
        const hit = this.sql
          .exec<{ id: string }>("SELECT id FROM feedback_notes WHERE app = ? AND id = ? AND sent_at IS NOT NULL AND done_at IS NULL", app, noteId)
          .toArray();
        if (hit.length) {
          this.sql.exec("UPDATE feedback_notes SET done_at = ? WHERE id = ?", now, noteId);
          done++;
        }
      }
      // Trim oldest done notes beyond KEEP_DONE_NOTES
      const old = this.sql
        .exec<{ id: string; has_image: number }>(
          "SELECT id, has_image FROM feedback_notes WHERE app = ? AND done_at IS NOT NULL ORDER BY done_at DESC",
          app,
        )
        .toArray()
        .slice(KEEP_DONE_NOTES);
      if (old.length) {
        const imgs = old.filter((o) => o.has_image).map((o) => this.noteImageKey(caller.workspaceId, app, o.id));
        await this.deleteObjects(imgs);
        for (const o of old) this.sql.exec("DELETE FROM feedback_notes WHERE id = ?", o.id);
      }
      return jsonResponse({ done });
    }

    if (id && sub === "image" && method === "GET") {
      if (!NOTE_ID_RE.test(id)) throw new HttpError(404, `no image for note ${id}`);
      const note = this.readNotes(app, caller.person).find((n) => n.id === id);
      if (!note?.image) throw new HttpError(404, `no image for note ${id}`);
      const obj = await this.env.BLOBS.get(this.noteImageKey(caller.workspaceId, app, id));
      if (!obj) throw new HttpError(404, `no image for note ${id}`);
      return new Response(obj.body, {
        headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=86400" },
      });
    }

    if (id && !sub && method === "PATCH") {
      if (!caller.person) throw new HttpError(403, "notes are edited in the iPhone app");
      const { text } = (await req.json()) as { text?: unknown };
      const clean = cleanText(text, 4000);
      if (!clean) throw new HttpError(400, "a note needs text");
      const row = this.sql
        .exec<{ sent_at: string | null; author: string }>("SELECT sent_at, author FROM feedback_notes WHERE app = ? AND id = ?", app, id)
        .toArray()[0];
      if (!row || (row.sent_at === null && row.author !== caller.person)) throw new HttpError(404, `no note ${id}`);
      if (row.sent_at) throw new HttpError(409, "only drafts can change; this one has been sent");
      this.sql.exec("UPDATE feedback_notes SET text = ? WHERE id = ?", clean, id);
      return jsonResponse(this.readNotes(app, caller.person).find((n) => n.id === id));
    }

    if (id && !sub && method === "DELETE") {
      if (!caller.person) throw new HttpError(403, "notes are deleted in the iPhone app");
      const row = this.sql
        .exec<{ sent_at: string | null; author: string; has_image: number }>(
          "SELECT sent_at, author, has_image FROM feedback_notes WHERE app = ? AND id = ?",
          app,
          id,
        )
        .toArray()[0];
      if (!row || (row.sent_at === null && row.author !== caller.person)) throw new HttpError(404, `no note ${id}`);
      if (row.sent_at) throw new HttpError(409, "only drafts can change; this one has been sent");
      this.sql.exec("DELETE FROM feedback_notes WHERE id = ?", id);
      if (row.has_image) await this.env.BLOBS.delete(this.noteImageKey(caller.workspaceId, app, id));
      return jsonResponse({ deleted: id });
    }

    return jsonResponse({ error: "not found" }, 404);
  }

  private async reviewMedia(req: Request, caller: CallerCtx, kind: "copy" | "yaynay", batchName: string, id?: string) {
    const method = req.method;
    const agent = !caller.person;
    const key = (file: string) => `ws/${caller.workspaceId}/${kind}/${batchName}/${file}`;
    if (!id && method === "POST") {
      if (!agent) throw new HttpError(403, "only agents upload media");
      const bytes = new Uint8Array(await req.arrayBuffer());
      const ext = sniffMedia(bytes);
      if (!ext) throw new HttpError(415, "media are JPEG, PNG, GIF or WebP images, or MP4/MOV videos");
      if (isVideo(`x.${ext}`)) {
        if (bytes.length > MAX_VIDEO_BYTES) throw new HttpError(413, "video is larger than 50 MB");
        const seconds = mp4SecondsFromBuffer(bytes);
        if (seconds === null) throw new HttpError(415, "could not read the video's length; send an MP4 or MOV");
        if (seconds > MAX_VIDEO_SECONDS) throw new HttpError(413, `the video is ${Math.round(seconds)} s; keep it to ${MAX_VIDEO_SECONDS} s`);
      } else if (bytes.length > MAX_IMAGE_BYTES) {
        throw new HttpError(413, "images are at most 20 MB");
      }
      const hash = (await sha256Hex(bytes)).slice(0, 16);
      const file = `${hash}.${ext}`;
      const contentType = MEDIA_TYPES[`.${ext}`] ?? "application/octet-stream";
      await this.env.BLOBS.put(key(file), bytes, {
        httpMetadata: { contentType },
      });
      this.sql.exec(
        `INSERT OR REPLACE INTO ${kind}_media (batch, file, content_type, size) VALUES (?, ?, ?, ?)`,
        batchName,
        file,
        contentType,
        bytes.length,
      );
      return jsonResponse({ file }, 201);
    }

    if (id && (method === "GET" || method === "HEAD")) {
      if (!MEDIA_RE.test(id)) throw new HttpError(404, `no media ${id}`);
      const obj = await this.env.BLOBS.get(key(id));
      if (!obj) throw new HttpError(404, `no media ${id} in batch ${batchName}`);
      const ext = id.slice(id.lastIndexOf("."));
      const headers = new Headers({
        "content-type": MEDIA_TYPES[ext] ?? "application/octet-stream",
        "cache-control": "private, max-age=86400",
        "content-length": String(obj.size),
        "accept-ranges": "bytes",
      });
      return new Response(method === "HEAD" ? null : obj.body, { headers });
    }

    return jsonResponse({ error: "not found" }, 404);
  }

  // Only the submitting CLI knows which local session a route represents.
  private newRoute(token: string, kind: "copy" | "batch", name: string) {
    const route = randomHex(16);
    this.sql.exec("INSERT INTO review_routes (route, token, kind, name) VALUES (?, ?, ?, ?)", route, token, kind, name);
    return route;
  }

  private pendingReviews(token: string) {
    const routes = this.sql.exec<{ route: string; kind: string; name: string }>(
      "SELECT route, kind, name FROM review_routes WHERE token = ? AND pending = 1", token,
    ).toArray();
    const reviews: { route: string; key: string; message: string }[] = [];
    for (const { route, kind, name } of routes) {
      if (kind === "copy") {
        const first = this.readCopy(name).outbox[0];
        if (first) reviews.push({ route, key: first.reviewId!, message: first.text });
        continue;
      }
      const batch = this.loadBatch(name);
      const pending = batch ? batchUndelivered(batch).filter(c => c.thread === route) : [];
      if (!batch || !pending.length) {
        this.sql.exec("UPDATE review_routes SET pending = 0 WHERE route = ?", route);
        continue;
      }
      // Freeze a summary before handing it to the connector. Later answers wait for its receipt.
      const prior = pending.find(c => c.verdict!.reviewId)?.verdict!.reviewId;
      if (!prior && !batchReady(batch)) continue;
      const key = prior ?? randomHex(16);
      const cards = pending.filter(c => c.verdict!.reviewId === prior).slice(0, 20);
      if (!prior) for (const card of cards) {
        card.verdict!.reviewId = key;
        this.saveVerdict(name, card);
      }
      reviews.push({ route, key, message: renderSummary({ batch: name, cards }, cards) });
    }
    return reviews;
  }

  private saveVerdict(batch: string, card: Card) {
    this.sql.exec("UPDATE yaynay_cards SET verdict_json = ? WHERE batch = ? AND id = ?", JSON.stringify(card.verdict), batch, card.id);
  }

  private ackReview(token: string, route: string, key: string) {
    const row = this.sql.exec<{ kind: string; name: string }>(
      "SELECT kind, name FROM review_routes WHERE token = ? AND route = ?", token, route,
    ).toArray()[0];
    if (!row) throw new HttpError(404, "unknown review route");
    if (row.kind === "copy") {
      const item = this.readCopy(row.name);
      const first = item.outbox[0];
      if (first?.reviewId === key && copy.markDelivered(item, [first])) this.writeCopy(item);
      // Reopening while the connector is sending an approval requires a correction
      // only if that specific approval actually reached the session.
      if (item.withdrawnApproval === key) {
        delete item.withdrawnApproval;
        copy.reopenedAfterSend(item);
        this.writeCopy(item);
      }
      return;
    }
    const batch = this.loadBatch(row.name);
    if (!batch) return;
    for (const c of batchUndelivered(batch)) {
      if (c.thread !== route || c.verdict!.reviewId !== key) continue;
      c.verdict!.flushed = new Date().toISOString();
      this.saveVerdict(row.name, c);
    }
    if (!batchUndelivered(batch).some(c => c.thread === route)) {
      this.sql.exec("UPDATE review_routes SET pending = 0 WHERE route = ?", route);
    }
    this.notifyBatchWaiters(row.name);
  }

  private readCopy(id: string): copy.Item {
    const row = this.sql.exec<{ item: string }>("SELECT item FROM copy_items WHERE id = ?", id).toArray()[0];
    if (!row) throw new HttpError(404, `no copy ${id}`);
    return JSON.parse(row.item);
  }

  private notifyCopyWaiters(id: string) {
    for (const waiter of this.copyWaiters.get(id) ?? []) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.copyWaiters.delete(id);
  }

  private writeCopy(item: copy.Item) {
    item.updated = new Date(Math.max(Date.now(), Date.parse(item.updated) + 1)).toISOString();
    for (const message of item.outbox) message.reviewId ??= randomHex(16);
    const due = copy.draftDue(item, YAYNAY_IDLE_MS);
    const data = JSON.stringify(item);
    // Keep headroom under Durable Object SQLite's 2 MB row limit, including auto-sent drafts.
    const preview = due === null ? item : structuredClone(item);
    if (due !== null) copy.takeDraft(preview);
    const bytes = new TextEncoder();
    if (bytes.encode(data).length > 1_800_000 || (due !== null && bytes.encode(JSON.stringify(preview)).length > 1_799_900)) {
      throw new HttpError(413, "copy history is too large, start a new item");
    }
    if (preview.thread && preview.outbox.some(m => m.text.length > 128000)) throw new HttpError(413, "send a smaller round of markup");
    this.sql.exec("INSERT OR REPLACE INTO copy_items (id, created, overview, due, item) VALUES (?, ?, ?, ?, ?)",
      item.id, item.created, JSON.stringify(copy.overview(item)), due, data);
    if (item.thread) this.sql.exec("UPDATE review_routes SET pending = ? WHERE route = ?", item.outbox.length ? 1 : 0, item.thread);
    if (due !== null) this.scheduleNextAlarm();
    this.notifyCopyWaiters(item.id);
  }

  private copyView(item: copy.Item) {
    const due = copy.draftDue(item, YAYNAY_IDLE_MS);
    const draft = { held: !!item.draft?.held, due: due === null ? undefined : new Date(due).toISOString() };
    const pending = item.outbox[0];
    const agent = pending ? { state: item.thread ? "sending" : "saved", kind: pending.kind }
      : item.delivered ? { state: "delivered", ...item.delivered } : null;
    return { ...copy.view(item), status: { draft, agent }, idleSeconds: YAYNAY_IDLE_MS / 1000 };
  }

  private notifyRevision(item: copy.Item) {
    const rev = item.revisions.at(-1)!;
    this.ctx.waitUntil(this.pushNotification({
      title: "Copy", body: `${rev.n === 1 ? "New copy" : "Revision " + rev.n} · ${item.title}`,
      server: this.serverUrl(), path: `/copy?item=${item.id}`, copy: item.id,
    }));
  }

  private async handleCopy(req: Request, url: URL, caller: CallerCtx, parts: string[]) {
    const [resource, name, action, file] = parts;
    const method = req.method;
    const agent = !caller.person;
    if (resource !== "items" || parts.length > 4) throw new HttpError(404, "not found");
    if (!name && method === "GET") {
      return jsonResponse(this.sql.exec<{ overview: string }>("SELECT overview FROM copy_items ORDER BY created DESC")
        .toArray().map(row => JSON.parse(row.overview)));
    }
    if (!name && method === "POST") {
      if (!agent) throw new HttpError(403, "only agents create copy");
      const body = await req.json<Record<string, unknown>>();
      const item = copy.newItem(body);
      if (this.sql.exec("SELECT 1 FROM copy_items WHERE id = ?", item.id).toArray().length) throw new HttpError(409, "copy already exists");
      for (const media of item.media) {
        if (!this.sql.exec("SELECT 1 FROM copy_media WHERE batch = ? AND file = ?", item.id, media).toArray().length) {
          throw new HttpError(400, "upload the media to this item first");
        }
      }
      this.ctx.storage.transactionSync(() => {
        if (routeLabel(body.thread)) item.thread = this.newRoute(caller.id, "copy", item.id);
        this.writeCopy(item);
      });
      this.notifyRevision(item);
      return jsonResponse({ ...this.copyView(item), route: item.thread }, 201);
    }
    const id = copy.checkId(name);
    if (action === "media") return this.reviewMedia(req, caller, "copy", id, file);
    if (file) throw new HttpError(404, "not found");
    if (!action && method === "GET") {
      const wait = Math.min(55, Math.max(0, Number(url.searchParams.get("wait")) || 0));
      const end = Date.now() + wait * 1000;
      let item = this.readCopy(id);
      while (Date.now() < end && (agent ? !item.outbox.length : item.updated === url.searchParams.get("since"))) {
        await this.waitOn(this.copyWaiters, id, end - Date.now());
        item = this.readCopy(id);
      }
      if (agent && url.searchParams.has("wait") && item.outbox.length) {
        const sent = item.outbox;
        const message = sent.map(m => m.text).join("\n\n---\n\n");
        if (!item.thread && copy.markDelivered(item, sent)) this.writeCopy(item);
        return jsonResponse({ ...this.copyView(item), read: true, message });
      }
      return jsonResponse(this.copyView(item));
    }
    if (!action && method === "DELETE") {
      if (!agent) throw new HttpError(403, "only agents remove copy");
      this.readCopy(id);
      const files = this.sql.exec<{ file: string }>("SELECT file FROM copy_media WHERE batch = ?", id).toArray();
      this.sql.exec("DELETE FROM copy_items WHERE id = ?", id);
      this.sql.exec("DELETE FROM copy_media WHERE batch = ?", id);
      this.sql.exec("DELETE FROM review_routes WHERE kind = 'copy' AND name = ?", id);
      this.notifyCopyWaiters(id);
      await this.deleteObjects(files.map(f => `ws/${caller.workspaceId}/copy/${id}/${f.file}`));
      return jsonResponse({ removed: id });
    }
    if (agent !== (action === "revisions")) throw new HttpError(403, "agents revise, reviewers mark up and approve");
    const body = ["draft", "revisions", "restore", "seen"].includes(action) ? await req.json<Record<string, unknown>>() : {};
    const item = this.readCopy(id);
    switch (method + " " + action) {
      case "POST revisions": copy.revise(item, body); break;
      case "PUT draft": copy.saveDraft(item, body); break;
      case "POST send":
        if (item.round || item.approved) throw new HttpError(409, "this copy is locked");
        copy.takeDraft(item);
        break;
      case "DELETE round": copy.takeBack(item); break;
      case "POST restore": copy.restore(item, body.revision); break;
      case "POST approve": copy.approve(item); break;
      case "DELETE approve":
        if (item.thread && item.approved) item.withdrawnApproval = item.outbox.find(m => m.kind === "approved")?.reviewId;
        copy.reopen(item);
        break;
      case "POST seen": copy.markSeen(item, body.revision); break;
      default: throw new HttpError(404, "not found");
    }
    this.writeCopy(item);
    if (action === "revisions") this.notifyRevision(item);
    return jsonResponse(this.copyView(item));
  }

  // --- Yay/Nay -------------------------------------------------------------

  private loadBatch(batch: string): { batch: string; created: string; updated: string; sent?: string; cards: Card[] } | null {
    const row = this.sql
      .exec<{ batch: string; created_at: string; updated_at: string; sent_at: string | null }>(
        "SELECT batch, created_at, updated_at, sent_at FROM yaynay_batches WHERE batch = ?",
        batch,
      )
      .toArray()[0];
    if (!row) return null;
    const cards = this.sql
      .exec<{ card_json: string; verdict_json: string | null }>(
        "SELECT card_json, verdict_json FROM yaynay_cards WHERE batch = ? ORDER BY seq ASC",
        batch,
      )
      .toArray()
      .map(readCard);
    return { batch: row.batch, created: row.created_at, updated: row.updated_at, sent: row.sent_at ?? undefined, cards };
  }

  /**
   * Build the missing card indexes once the current response is out, one at a time so other requests get in between.
   * One that fails or is cut off is tried again the next time this object starts.
   */
  private indexCardsLater() {
    if (this.cardIndexesStarted) return;
    this.cardIndexesStarted = true;
    const build = async () => {
      for (const index of CARD_INDEXES) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        try {
          this.sql.exec(`CREATE INDEX IF NOT EXISTS ${index}`);
        } catch (err) {
          console.error("card index:", (err as Error).message);
        }
      }
    };
    this.ctx.waitUntil(build());
  }

  /** Every batch with every card. Slow in a large workspace: not for anything the app polls. */
  private listBatches() {
    const names = this.sql
      .exec<{ batch: string }>("SELECT batch FROM yaynay_batches ORDER BY created_at DESC")
      .toArray()
      .map((r) => r.batch);
    return names.map((n) => this.loadBatch(n)).filter((b): b is NonNullable<typeof b> => !!b && b.cards.length > 0);
  }

  private async handleYaynay(req: Request, url: URL, caller: CallerCtx, parts: string[]): Promise<Response> {
    const [resource, batchName, action, id, sub] = parts;
    const method = req.method;
    const agent = !caller.person;

    if (resource === "deck" && !batchName && method === "GET") {
      this.indexCardsLater();
      const first = url.searchParams.get("batch") ?? "";
      const cards = this.sql
        .exec<{ batch: string; card_json: string; verdict_json: null }>(
          `SELECT c.batch, card_json, verdict_json FROM yaynay_cards c JOIN yaynay_batches b ON b.batch = c.batch
           WHERE verdict_json IS NULL AND ${VERDICT} IS NULL ORDER BY c.batch = ? DESC, b.created_at, b.rowid DESC, seq`,
          first,
        )
        .toArray()
        .map((r) => ({ batch: r.batch, ...readCard(r) }));
      const byChannel = new Map<string | undefined, { yay: number; nay: number }>();
      for (const { verdict, channel, n } of this.sql.exec<{ verdict: string; channel: string | null; n: number }>(
        `SELECT ${VERDICT} AS verdict, ${CHANNEL} AS channel, COUNT(*) AS n FROM yaynay_cards WHERE ${VERDICT} > '' GROUP BY 1, 2`,
      ).toArray()) {
        const name = channel === null ? undefined : JSON.parse(channel);
        const rate = byChannel.get(name) ?? { yay: 0, nay: 0 };
        if (verdict === "yay" || verdict === "nay") rate[verdict] = n;
        byChannel.set(name, rate);
      }
      const rates = Object.fromEntries(
        [...byChannel.keys()].sort().map((name) => {
          const { yay, nay } = byChannel.get(name)!;
          return [name, { yay, nay, likeRate: likeRate(yay, nay) }];
        }),
      );
      return jsonResponse({ cards, rates });
    }

    if (resource === "deliveries" && !batchName && method === "GET") {
      this.indexCardsLater();
      const now = Date.now();
      // The only batches computeDelivery can return: an unsent answer from the last day, or answers delivered in the last 15 minutes.
      const deliveries = this.sql
        .exec<{ batch: string }>(
          `SELECT batch FROM yaynay_batches WHERE batch IN (
             SELECT batch FROM yaynay_cards WHERE verdict_json IS NOT NULL AND ${ANSWERED_AT} > ? AND ${FLUSHED_AT} IS NULL
             UNION ALL SELECT batch FROM yaynay_cards WHERE ${FLUSHED_AT} > ?
           ) ORDER BY created_at DESC, rowid`,
          new Date(now - UNSENT_SHOWN_MS).toISOString(),
          new Date(now - DELIVERED_SHOWN_MS).toISOString(),
        )
        .toArray()
        .map((r) => this.loadBatch(r.batch)!)
        .map((b) => computeDelivery(b, now, (this.batchWaiters.get(b.batch)?.size ?? 0) > 0 || this.ctx.getWebSockets(`batch:${b.batch}`).length > 0))
        .filter(Boolean);
      return jsonResponse({ deliveries });
    }

    if (resource === "history" && !batchName && method === "GET") {
      this.indexCardsLater();
      const limit = Math.min(Math.max(Math.floor(Number(url.searchParams.get("limit"))) || 100, 1), 500);
      const before = url.searchParams.get("before") || "~"; // "~" sorts after every date
      const answered = this.sql
        .exec<{ batch: string; card_json: string; verdict_json: string }>(
          `SELECT c.batch, card_json, verdict_json FROM yaynay_cards c JOIN yaynay_batches b ON b.batch = c.batch
           WHERE verdict_json IS NOT NULL AND ${ANSWERED_AT} < ?
           ORDER BY ${ANSWERED_AT} DESC, b.created_at DESC, b.rowid, seq LIMIT ?`,
          before,
          limit + 1,
        )
        .toArray()
        .map((r) => ({ batch: r.batch, ...readCard(r) }));
      const answers = answered.slice(0, limit);
      return jsonResponse({ answers, next: answered.length > limit ? answers.at(-1)!.verdict!.at : undefined });
    }

    if (resource === "stats" && !batchName && method === "GET") {
      return jsonResponse(computeStats(this.listBatches(), url.searchParams.get("channel") ?? undefined));
    }

    if (resource === "cards" && !batchName && method === "POST") {
      if (!agent) throw new HttpError(403, "only agents (Slipway tokens) push cards");
      const body = (await req.json()) as { thread?: unknown; cards?: unknown };
      const defaultThread = routeLabel(body.thread);
      if (!Array.isArray(body.cards) || !body.cards.length || body.cards.length > 100) {
        throw new HttpError(400, 'expected {"cards": [...]} with 1-100 cards');
      }
      const checked = body.cards.map((c, i) => {
        try {
          return cleanCard(c, defaultThread);
        } catch (err) {
          throw new HttpError(err instanceof HttpError ? err.status : 400, `card ${i + 1}: ${(err as Error).message}`);
        }
      });
      const nowIso = new Date().toISOString();
      // Validate every batch before issuing routes. A partial push would strand the
      // first batch without the route ids the CLI needs to collect its reviews.
      const batches = [...new Set(checked.map((c) => c.batch))].map(batch => {
        const added = checked.filter((c) => c.batch === batch).map((c) => c.card);
        for (const file of added.flatMap((c) => [...c.media, ...(c.options ?? []).flatMap((o) => o.media ?? [])])) {
          const hit = this.sql.exec("SELECT 1 FROM yaynay_media WHERE batch = ? AND file = ?", batch, file).toArray();
          if (!hit.length) throw new HttpError(400, `media ${file} was not uploaded to batch ${batch}`);
        }
        const prev = this.loadBatch(batch);
        const fresh = !prev || prev.cards.every((c) => c.verdict);
        const baseSeq = prev ? prev.cards.length : 0;
        if (baseSeq + added.length > 200) throw new HttpError(409, "a batch holds at most 200 cards");
        return { batch, added, fresh, baseSeq };
      });
      for (const { batch, added, fresh, baseSeq } of batches) {
        this.sql.exec(
          `INSERT INTO yaynay_batches (batch, created_at, updated_at, sent_at, finished_at, media_purged)
           VALUES (?, ?, ?, NULL, NULL, 0)
           ON CONFLICT(batch) DO UPDATE SET updated_at = excluded.updated_at, sent_at = NULL, finished_at = NULL, media_purged = 0`,
          batch,
          nowIso,
          nowIso,
        );
        // Each submission gets new server-generated routes, even when a label is reused.
        const routes = new Map<string, string>();
        added.forEach((card, idx) => {
          if (card.thread) {
            if (!routes.has(card.thread)) routes.set(card.thread, this.newRoute(caller.id, "batch", batch));
            card.thread = routes.get(card.thread);
          }
          this.sql.exec(
            "INSERT INTO yaynay_cards (batch, id, seq, card_json, verdict_json) VALUES (?, ?, ?, ?, NULL)",
            batch,
            card.id,
            baseSeq + idx,
            JSON.stringify(card),
          );
        });
        this.notifyBatchWaiters(batch);
        if (fresh) {
          const singleYn = added.length === 1 && !added[0].options;
          this.ctx.waitUntil(
            this.pushNotification(
              {
                title: `Yay/Nay · ${added[0].channel}`,
                body: `${added.length === 1 ? "1 card" : `${added.length} cards`} · ${added[0].question}`,
                server: this.serverUrl(),
                path: `/yaynay?batch=${encodeURIComponent(batch)}`,
                yaynay: batch,
                cardId: singleYn ? added[0].id : undefined,
              },
              singleYn ? "YAYNAY_SINGLE" : undefined,
            ),
          );
        }
      }
      return jsonResponse(
        {
          cards: checked.map(({ batch, card }) => ({ batch, id: card.id, ref: card.ref, route: card.thread })),
          deck: `${this.serverUrl()}/yaynay`,
        },
        201,
      );
    }

    if (resource !== "batches") return jsonResponse({ error: "not found" }, 404);
    if (!batchName) {
      if (method === "GET") return jsonResponse(this.listBatches().map(batchOverview));
      return jsonResponse({ error: "not found" }, 404);
    }
    if (!BATCH_RE.test(batchName)) throw new HttpError(400, "invalid batch name");

    // WebSocket hibernation endpoint for near-zero-cost waiting
    if (action === "ws" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [`batch:${batchName}`]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (!action && method === "GET") {
      const wait = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 55);
      const deadline = Date.now() + wait * 1000;
      let b = this.loadBatch(batchName);
      while (b && !batchReady(b) && Date.now() < deadline) {
        const paused = pausedAt(b);
        const remaining = deadline - Date.now();
        const sleepMs = paused === null ? remaining : Math.min(remaining, Math.max(50, paused - Date.now() + 20));
        await this.waitOn(this.batchWaiters, batchName, sleepMs);
        b = this.loadBatch(batchName);
      }
      if (!b) throw new HttpError(404, `no batch ${batchName}`);
      // Written before the answers are marked as read: after that the batch no longer counts as ready.
      const overview = batchOverview(b);
      const reply = jsonResponse({ ...overview, list: b.cards, summary: renderSummary(b, b.cards) });
      if (agent && url.searchParams.has("wait") && overview.ready) {
        const nowIso = new Date().toISOString();
        for (const c of b.cards) {
          // Legacy batches may have a plain thread but no connector route.
          if (c.thread && this.sql.exec("SELECT 1 FROM review_routes WHERE route = ?", c.thread).toArray().length) continue;
          if (c.verdict && !c.verdict.flushed) {
            c.verdict.flushed = nowIso;
            this.saveVerdict(batchName, c);
          }
        }
      }
      return reply;
    }

    if (!action && method === "DELETE") {
      if (!agent) throw new HttpError(403, "only agents remove batches");
      if (!this.loadBatch(batchName)) throw new HttpError(404, `no batch ${batchName}`);
      await this.removeBatchInternal(caller.workspaceId, batchName);
      this.notifyBatchWaiters(batchName);
      return jsonResponse({ removed: batchName });
    }

    if (action === "media" && !sub) return this.reviewMedia(req, caller, "yaynay", batchName, id);

    if (action === "send" && !id && method === "POST") {
      const b = this.loadBatch(batchName);
      if (!b) throw new HttpError(404, `no batch ${batchName}`);
      const nowIso = new Date().toISOString();
      this.sql.exec("UPDATE yaynay_batches SET sent_at = ?, updated_at = ? WHERE batch = ?", nowIso, nowIso, batchName);
      this.notifyBatchWaiters(batchName);
      const updated = this.loadBatch(batchName)!;
      return jsonResponse({ batch: batchName, threads: [], delivery: computeDelivery(updated, Date.now(), false) });
    }

    if (action === "cards" && id && sub === "verdict" && (method === "PUT" || method === "DELETE")) {
      if (!CARD_RE.test(id)) throw new HttpError(404, `no card ${id}`);
      if (agent) throw new HttpError(403, "only signed-in reviewers can answer cards");
      const v = method === "PUT" ? await req.json<Record<string, unknown>>() : {};
      const b = this.loadBatch(batchName);
      const card = b?.cards.find((c) => c.id === id);
      if (!b || !card) throw new HttpError(404, `no card ${id} in batch ${batchName}`);
      const nowIso = new Date().toISOString();
      if (method === "PUT") {
        const verdict = v.verdict as Verdict["verdict"];
        if (!VERDICTS.includes(verdict)) throw new HttpError(400, `verdict is one of ${VERDICTS.join(", ")}`);
        const choice = verdict === "choice" ? cleanText(v.choice, 20) : undefined;
        if (verdict === "choice" && (!choice || !card.options?.some((o) => o.id === choice))) {
          throw new HttpError(400, "invalid choice option");
        }
        const note = cleanText(v.note, 4000);
        if (verdict === "reply" && !note) throw new HttpError(400, "note is required for reply");
        const reason = cleanText(v.reason, 40);
        card.verdict = { verdict, choice, reason, note, at: nowIso, by: caller.person ?? caller.name };
        this.saveVerdict(batchName, card);
      } else {
        card.verdict = undefined;
        this.sql.exec("UPDATE yaynay_cards SET verdict_json = NULL WHERE batch = ? AND id = ?", batchName, id);
      }
      const done = b.cards.length > 0 && b.cards.every((c) => c.verdict);
      this.sql.exec(
        "UPDATE yaynay_batches SET updated_at = ?, finished_at = ? WHERE batch = ?",
        nowIso,
        done ? Date.now() : null,
        batchName,
      );
      if (card.thread) this.sql.exec("UPDATE review_routes SET pending = 1 WHERE route = ?", card.thread);
      if (done) this.scheduleNextAlarm();
      this.notifyBatchWaiters(batchName);
      return jsonResponse({ card, ...batchOverview(b) });
    }

    return jsonResponse({ error: "not found" }, 404);
  }
}

/** The promise, or a failure once it takes longer than `ms`. */
function settleWithin<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("storage took too long")), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// --- Validation & formatting helpers ---------------------------------------

function routeLabel(value: unknown): string | undefined {
  if (value == null || value === "") return;
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,159}$/.test(value)) {
    throw new HttpError(400, "invalid thread");
  }
  return value;
}

function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
}

function cleanTarget(given: unknown): Target | undefined {
  if (given === undefined || given === null) return undefined;
  const t = given as Record<string, any>;
  const selector = cleanText(t?.selector, 500);
  if (!selector || typeof t.rect !== "object" || typeof t.viewport !== "object") {
    throw new HttpError(400, "target needs a selector, rect and viewport");
  }
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);
  return {
    selector,
    text: cleanText(t.text, 200),
    html: cleanText(t.html, 500),
    rect: { x: num(t.rect?.x), y: num(t.rect?.y), width: num(t.rect?.width), height: num(t.rect?.height) },
    viewport: { width: num(t.viewport?.width), height: num(t.viewport?.height) },
  };
}

function validateManifest(given: unknown): ManifestFile[] {
  if (!Array.isArray(given) || !given.length) throw new HttpError(400, "manifest files array is required");
  if (given.length > MAX_FILES_PER_RELEASE) throw new HttpError(413, `at most ${MAX_FILES_PER_RELEASE} files per release`);
  let total = 0;
  const seen = new Set<string>();
  const out: ManifestFile[] = [];
  for (const raw of given) {
    const f = (raw ?? {}) as Record<string, unknown>;
    const p = typeof f.path === "string" ? normalizeFilePath(f.path) : null;
    if (!p || !SHA256_RE.test(String(f.sha256)) || typeof f.size !== "number" || f.size < 0) {
      throw new HttpError(400, "each file needs a valid path, sha256 and size");
    }
    if (seen.has(p)) continue;
    seen.add(p);
    total += f.size;
    if (total > MAX_DEPLOY_BYTES) throw new HttpError(413, `deploy exceeds ${Math.round(MAX_DEPLOY_BYTES / 1024 / 1024)} MB limit`);
    out.push({ path: p, sha256: String(f.sha256), size: f.size });
  }
  return out;
}

function normalizeFilePath(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    const parts = decoded.split("/").filter((s) => s.length > 0 && s !== ".");
    if (parts.some((s) => s === ".." || s.includes("\\") || s.includes("\0"))) return null;
    return "/" + parts.join("/") + (decoded.endsWith("/") && parts.length > 0 ? "/" : "");
  } catch {
    return null;
  }
}

function cleanReleaseMeta(given: Record<string, unknown>, by: string): ReleaseMeta {
  return {
    sha: cleanText(given.sha, 200),
    branch: cleanText(given.branch, 200),
    dirty: typeof given.dirty === "boolean" ? given.dirty : undefined,
    subject: cleanText(given.subject, 200),
    message: cleanText(given.message, 200),
    agent: cleanText(given.agent, 200),
    by,
    path: typeof given.path === "string" && /^\/\S*$/.test(given.path) ? given.path.slice(0, 200) : undefined,
  };
}

function releaseStamp(ms: number) {
  return new Date(ms).toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 17);
}

function matchesPattern(pattern: string, name: string) {
  return new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
}

function cleanMediaArray(given: unknown, label = "media"): string[] {
  if (given === undefined) return [];
  if (!Array.isArray(given) || !given.every((m) => typeof m === "string" && MEDIA_RE.test(m))) {
    throw new HttpError(400, `${label} must be uploaded media filenames`);
  }
  const videos = given.filter(isVideo).length;
  if (given.length > 4 || (videos && given.length > 1)) throw new HttpError(400, `${label} are 1-4 images or one video`);
  return given as string[];
}

function cleanCard(given: unknown, defaultThread?: string): { batch: string; card: Card } {
  if (typeof given !== "object" || !given || Array.isArray(given)) throw new HttpError(400, "each card is an object");
  const c = given as Record<string, unknown>;
  if (typeof c.batch !== "string" || !BATCH_RE.test(c.batch)) throw new HttpError(400, "invalid batch name");
  const question = cleanText(c.question, 140);
  if (!question) throw new HttpError(400, "question is required");
  let options: CardOption[] | undefined;
  if (c.options !== undefined) {
    if (!Array.isArray(c.options) || c.options.length < 2 || c.options.length > 6) {
      throw new HttpError(400, "options are 2-6 {id, label} objects");
    }
    options = c.options.map((raw, i) => {
      const o = (raw ?? {}) as Record<string, unknown>;
      const id = cleanText(o.id, 20);
      const label = cleanText(o.label, 80);
      if (!id || !label) throw new HttpError(400, `option ${i + 1} needs id and label`);
      const opt: CardOption = { id, label };
      const desc = cleanText(o.description, 280);
      if (desc) opt.description = desc;
      const m = cleanMediaArray(o.media, `option ${i + 1}'s media`);
      if (m.length) opt.media = m;
      const u = cleanText(o.url, 2000);
      if (u && !/^https?:\/\/\S+$/.test(u)) throw new HttpError(400, `option ${i + 1}'s url must be http(s)`);
      if (u) opt.url = u;
      const app = cleanText(o.app, 63);
      if (app && !NAME_RE.test(app)) throw new HttpError(400, `option ${i + 1}'s app must be a valid app name`);
      if (app) opt.app = app;
      const p = cleanText(o.path, 200);
      if (p && !/^\/\S*$/.test(p)) throw new HttpError(400, `option ${i + 1}'s path must start with /`);
      if (p) opt.path = p;
      return opt;
    });
    if (new Set(options.map((o) => o.id)).size !== options.length) throw new HttpError(400, "option ids must differ");
  }
  const media = cleanMediaArray(c.media);
  const url = cleanText(c.url, 2000);
  if (url && !/^https?:\/\/\S+$/.test(url)) throw new HttpError(400, "url must be an http(s) URL");
  const app = cleanText(c.app, 63);
  if (app && !NAME_RE.test(app)) throw new HttpError(400, "app must be a valid app name");
  const appPath = cleanText(c.path, 200);
  if (appPath && !/^\/\S*$/.test(appPath)) throw new HttpError(400, "path must start with /");
  let reasons: string[] | undefined;
  if (c.reasons !== undefined) {
    if (!Array.isArray(c.reasons) || !c.reasons.length || c.reasons.length > 8) throw new HttpError(400, "reasons are 1-8 short strings");
    reasons = c.reasons.map((r) => cleanText(r, 40) ?? "").filter(Boolean);
  }
  const hasRichOptions = !!options?.some((o) => o.media?.length || o.url || o.app);
  const kind = (c.kind ?? (options ? (hasRichOptions ? "compare" : "choice") : url || app ? "url" : media.length ? "media" : "text")) as Card["kind"];
  if (!KINDS.includes(kind)) throw new HttpError(400, `kind is one of ${KINDS.join(", ")}`);
  const stage = (c.stage ?? "decision") as Card["stage"];
  if (!STAGES.includes(stage)) throw new HttpError(400, `stage is one of ${STAGES.join(", ")}`);
  return {
    batch: c.batch,
    card: {
      id: randomHex(4),
      ref: cleanText(c.ref, 64),
      channel: cleanText(c.channel, 60) ?? "general",
      stage,
      question,
      kind,
      title: cleanText(c.title, 120),
      hook: cleanText(c.hook, 280),
      details: cleanText(c.details, 4000),
      media,
      url,
      app,
      path: appPath,
      options,
      reasons,
      thread: routeLabel(c.thread) ?? defaultThread,
      created: new Date().toISOString(),
    },
  };
}

function sniffMedia(b: Uint8Array): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  const ascii = (s: number, e: number) => String.fromCharCode(...b.subarray(s, e));
  if (ascii(0, 4) === "GIF8") return "gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(4, 8) === "ftyp") return ascii(8, 12) === "qt  " ? "mov" : "mp4";
  return null;
}

function mp4SecondsFromBuffer(b: Uint8Array): number | null {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ascii = (s: number, e: number) => String.fromCharCode(...b.subarray(s, e));
  const find = (start: number, end: number, type: string): [number, number] | null => {
    for (let pos = start; pos + 8 <= end; ) {
      let boxSize = view.getUint32(pos);
      let header = 8;
      if (boxSize === 1 && pos + 16 <= end) [boxSize, header] = [Number(view.getBigUint64(pos + 8)), 16];
      else if (boxSize === 0) boxSize = end - pos;
      if (boxSize < header) return null;
      if (ascii(pos + 4, pos + 8) === type) return [pos + header, Math.min(pos + boxSize, end)];
      pos += boxSize;
    }
    return null;
  };
  const moov = find(0, b.length, "moov");
  const mvhd = moov && find(moov[0], moov[1], "mvhd");
  if (!mvhd || mvhd[0] + 32 > b.length) return null;
  const ver = b[mvhd[0]];
  const scale = ver === 1 ? view.getUint32(mvhd[0] + 20) : view.getUint32(mvhd[0] + 12);
  const dur = ver === 1 ? Number(view.getBigUint64(mvhd[0] + 24)) : view.getUint32(mvhd[0] + 16);
  return scale ? dur / scale : null;
}

function readCard(r: { card_json: string; verdict_json: string | null }) {
  const card = JSON.parse(r.card_json) as Card;
  if (r.verdict_json) card.verdict = JSON.parse(r.verdict_json) as Verdict;
  return card;
}

function batchFinished(b: { cards: Card[] }) {
  return b.cards.length > 0 && b.cards.every((c) => c.verdict);
}

function batchUndelivered(b: { cards: Card[] }) {
  return b.cards.filter((c) => c.verdict && !c.verdict.flushed);
}

function pausedAt(b: { cards: Card[] }): number | null {
  if (!batchUndelivered(b).length) return null;
  return Math.max(...b.cards.map((c) => (c.verdict ? Date.parse(c.verdict.at) : 0))) + YAYNAY_IDLE_MS;
}

function batchReady(b: { cards: Card[]; sent?: string }, now = Date.now()) {
  return batchFinished(b) || (batchUndelivered(b).length > 0 && (!!b.sent || (pausedAt(b) ?? Infinity) <= now));
}

function tally(cards: Card[]) {
  const t = { yay: 0, nay: 0, maybe: 0, choice: 0, unclear: 0, reply: 0 };
  for (const c of cards) if (c.verdict) t[c.verdict.verdict]++;
  return t;
}

function batchOverview(b: { batch: string; created: string; updated: string; sent?: string; cards: Card[] }) {
  return {
    batch: b.batch,
    created: b.created,
    updated: b.updated,
    channels: [...new Set(b.cards.map((c) => c.channel))],
    threads: [...new Set(b.cards.map((c) => c.thread).filter(Boolean))],
    cards: b.cards.length,
    answered: b.cards.filter((c) => c.verdict).length,
    ...tally(b.cards),
    finished: batchFinished(b),
    sent: b.sent,
    ready: batchReady(b),
  };
}

const UNSENT_SHOWN_MS = 24 * 3600_000;
const DELIVERED_SHOWN_MS = 15 * 60_000;

/** The deliveries call reads only the batches this can return something for: change its query along with these rules. */
export function computeDelivery(b: { batch: string; cards: Card[]; sent?: string }, now: number, hasWaiter: boolean) {
  const pending = batchUndelivered(b);
  const last = b.cards.reduce((t, c) => (c.verdict?.flushed && c.verdict.flushed > t ? c.verdict.flushed : t), "");
  const delivered = last || undefined;
  if (!pending.length) {
    return delivered && now - Date.parse(delivered) < DELIVERED_SHOWN_MS
      ? { batch: b.batch, state: "delivered", pending: 0, delivered }
      : null;
  }
  if (!pending.some((c) => now - Date.parse(c.verdict!.at) < UNSENT_SHOWN_MS)) return null;
  if (hasWaiter) {
    const due = batchReady(b, now) ? now : pausedAt(b);
    return { batch: b.batch, state: "sending", pending: pending.length, due: due ? new Date(Math.max(due, now)).toISOString() : undefined, delivered };
  }
  return { batch: b.batch, state: "saved", pending: pending.length, delivered };
}

function likeRate(yay: number, nay: number) {
  return yay + nay ? Math.round((1000 * yay) / (yay + nay)) / 1000 : null;
}

function computeStats(batches: { cards: Card[] }[], channel?: string) {
  const cards = batches.flatMap((b) => b.cards).filter((c) => c.verdict && (!channel || c.channel === channel));
  return [...new Set(cards.map((c) => c.channel))].sort().map((ch) => {
    const mine = cards.filter((c) => c.channel === ch);
    const stages = STAGES.filter((s) => mine.some((c) => c.stage === s)).map((stage) => {
      const t = tally(mine.filter((c) => c.stage === stage));
      return { stage, ...t, likeRate: likeRate(t.yay, t.nay) };
    });
    const t = tally(mine);
    const reasons = new Map<string, number>();
    for (const c of mine) if (c.verdict?.verdict === "nay" && c.verdict.reason) reasons.set(c.verdict.reason, (reasons.get(c.verdict.reason) ?? 0) + 1);
    const nayReasons = [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count).slice(0, 5);
    return { channel: ch, stages, yay: t.yay, nay: t.nay, likeRate: likeRate(t.yay, t.nay), nayReasons };
  });
}

function renderSummary(b: { batch: string; cards: Card[] }, cards: Card[]) {
  const t = tally(b.cards);
  const pct = t.yay + t.nay ? `${Math.round((100 * t.yay) / (t.yay + t.nay))}%` : "–";
  const answered = b.cards.filter((c) => c.verdict).length;
  const channels = [...new Set(b.cards.map((c) => c.channel))].join(", ");
  const state = batchFinished(b) ? "finished" : `${answered}/${b.cards.length} answered`;
  const lines = cards.map((c) => {
    const v = c.verdict;
    if (!v) return `- (unanswered) \`${c.id}\` ${c.title ?? c.question}`;
    const label = v.verdict === "choice" ? `CHOICE ${c.options?.find((o) => o.id === v.choice)?.label ?? v.choice} (${v.choice})` : v.verdict.toUpperCase();
    const parts = [`**${label}**`, `\`${c.id}\``, ...(c.ref ? [`ref ${c.ref}`] : []), c.title ?? c.question];
    if (v.reason) parts.push(`[${v.reason}]`);
    if (v.note) parts.push(`“${v.note.replaceAll("\n", " ")}”`);
    return `- ${parts.join(" · ")}`;
  });
  return [
    `**Yay/Nay: ${b.batch}** · ${channels} · like rate ${pct} (${t.yay} yay, ${t.nay} nay) · ${state}`,
    "",
    ...lines,
    "",
    `Details: \`slipway yaynay wait ${b.batch} --json\``,
  ].join("\n");
}
