export interface Env {
  WORKSPACE: DurableObjectNamespace;
  DIRECTORY: DurableObjectNamespace;
  RELAY: DurableObjectNamespace;
  BLOBS: R2Bucket;

  API_DOMAIN: string;
  RELAY_DOMAIN: string;
  PREVIEW_DOMAIN: string;
  CLERK_ISSUER: string;
  CLERK_PUBLISHABLE_KEY: string;
  APNS_TOPIC: string;
  REQUIRE_MEMBERSHIP?: string;

  // Secrets
  TICKET_SECRET?: string;
  CLERK_SECRET_KEY?: string;
  APNS_KEY_PEM?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_SANDBOX_KEY_PEM?: string;
  APNS_SANDBOX_KEY_ID?: string;
}

export const VERSION = "0.1.0";
export const KEEP_RELEASES = 5;
export const DEFAULT_APP_TTL_S = 14 * 86_400; // 14 days unless pinned
export const YAYNAY_MEDIA_TTL_MS = 7 * 86_400_000; // 7 days after batch finished
export const YAYNAY_BATCH_TTL_MS = 90 * 86_400_000; // 90 days after batch finished
export const YAYNAY_IDLE_MS = 20_000;
export const MAX_DEPLOY_BYTES = 50 * 1024 * 1024; // 50 MB per deploy
export const MAX_WORKSPACE_BYTES = 500 * 1024 * 1024; // 500 MB per workspace
export const MAX_FILES_PER_RELEASE = 2000;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 60;
export const MAX_NOTE_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_OPEN_NOTES = 1000;
export const MAX_R2_DELETE = 1000; // R2 rejects a delete call with more keys
export const R2_DELETE_MS = 60_000; // an R2 delete that has not finished by then counts as failed
export const BLOB_GRACE_MS = 10 * 60_000; // how long an uploaded file waits for its release
export const KEEP_DONE_NOTES = 200;

export const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const BATCH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const CARD_RE = /^[0-9a-f]{8}$/;
export const MEDIA_RE = /^[0-9a-f]{16}\.(jpg|png|gif|webp|mp4|mov)$/;
export const NOTE_ID_RE = /^[0-9a-f]{12}$/;

export const STAGES = ["decision", "pitch", "storyboard", "clip", "preview"] as const;
export const KINDS = ["pitch", "media", "url", "choice", "compare", "text"] as const;
export const VERDICTS = ["yay", "nay", "maybe", "choice", "unclear", "reply"] as const;

export type Caller = {
  workspaceId: string;
  workspaceSlug: string;
  id: string;
  name: string;
  owner: boolean;
  person?: string;
  plan?: string;
  apps?: string;
};

export type ReleaseMeta = {
  sha?: string;
  branch?: string;
  dirty?: boolean;
  subject?: string;
  message?: string;
  agent?: string;
  by?: string;
  path?: string;
};

export type ManifestFile = {
  path: string;
  sha256: string;
  size: number;
};

export type CardOption = {
  id: string;
  label: string;
  description?: string;
  media?: string[];
  url?: string;
  app?: string;
  path?: string;
};

export type Verdict = {
  verdict: (typeof VERDICTS)[number];
  choice?: string;
  reason?: string;
  note?: string;
  at: string;
  by: string;
  flushed?: string;
};

export type Card = {
  id: string;
  ref?: string;
  channel: string;
  stage: (typeof STAGES)[number];
  question: string;
  kind: (typeof KINDS)[number];
  title?: string;
  hook?: string;
  details?: string;
  media: string[];
  url?: string;
  app?: string;
  path?: string;
  options?: CardOption[];
  reasons?: string[];
  thread?: string;
  created: string;
  verdict?: Verdict;
};

export type Target = {
  selector: string;
  text?: string;
  html?: string;
  rect: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number };
};

export type Note = {
  id: string;
  release?: string;
  path: string;
  text: string;
  target?: Target;
  image: boolean;
  author: string;
  created: string;
  sent?: string;
  done?: string;
};

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".pdf": "application/pdf",
};

export const MEDIA_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
};

export function contentTypeFor(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  return MIME[filePath.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

/** Build the single-level preview hostname: `<app>--<wsSlug>.<previewDomain>` (free Cloudflare Universal SSL). */
export function previewHost(app: string, wsSlug: string, previewDomain: string): string {
  // Keep label <= 63 chars: app is validated <= 63, wsSlug is 8 chars, separator is "--" (2 chars).
  const maxApp = 63 - 2 - wsSlug.length;
  const trimmed = app.length <= maxApp ? app : app.slice(0, maxApp).replace(/-+$/, "");
  return `${trimmed}--${wsSlug}.${previewDomain}`;
}

export function parsePreviewHost(host: string, previewDomain: string): { app: string; wsSlug: string } | null {
  const clean = host.replace(/:\d+$/, "").toLowerCase();
  const suffix = `.${previewDomain.toLowerCase()}`;
  if (!clean.endsWith(suffix)) return null;
  const label = clean.slice(0, -suffix.length);
  if (label.includes(".")) return null;
  const idx = label.lastIndexOf("--");
  if (idx <= 0 || idx + 2 >= label.length) return null;
  const app = label.slice(0, idx);
  const wsSlug = label.slice(idx + 2);
  if (!NAME_RE.test(app) || !/^[a-z0-9]{4,16}$/.test(wsSlug)) return null;
  return { app, wsSlug };
}

/** Convenience per-user host `<wsSlug>.slipway.link` (redirects `/<app>/...` to isolated `<app>--<wsSlug>.slipway.link/...`). */
export function parseUserHost(host: string, previewDomain: string): string | null {
  const clean = host.replace(/:\d+$/, "").toLowerCase();
  const suffix = `.${previewDomain.toLowerCase()}`;
  if (!clean.endsWith(suffix)) return null;
  const label = clean.slice(0, -suffix.length);
  if (label.includes(".") || label.includes("--")) return null;
  return /^[a-z0-9]{4,16}$/.test(label) ? label : null;
}
