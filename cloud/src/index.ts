import { copyHtml, yaynayHtml } from "./app-pages";
import { clerkVerifier, randomBase64Url, sha256Hex, signToken, verifyToken } from "./crypto";
import { DirectoryDO } from "./directory-do";
import { appAuthPage, appHomePage, cliAuthPage, landingPage, previewAuthPage, privacyPage, signInFailedPage, signOutPage, supportPage } from "./pages";
import { RelayDO } from "./relay-do";
import { serveSiteAsset } from "./site-assets";
import { type Caller, type Env, HttpError, jsonResponse, NAME_RE, parsePreviewHost, parseUserHost, previewHost, SIGN_IN_AGAIN } from "./types";
import { WorkspaceDO } from "./workspace-do";

export { DirectoryDO, RelayDO, WorkspaceDO };

const PREVIEW_COOKIE = "__Host-slipway";

function parseCookies(header: string | null): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function cookieSecret(env: Env): string {
  // Always configure TICKET_SECRET via `wrangler secret put TICKET_SECRET` in production.
  return env.TICKET_SECRET || env.CLERK_SECRET_KEY || `dev-${env.API_DOMAIN}`;
}

function directoryStub(env: Env) {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName("global"));
}

function workspaceStub(env: Env, workspaceId: string) {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId));
}

function relayStub(env: Env) {
  return env.RELAY.get(env.RELAY.idFromName("global"));
}

async function ensureWorkspaceSlug(env: Env, workspaceId: string): Promise<string> {
  const res = await directoryStub(env).fetch("https://dir.internal/workspace/ensure", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId }),
  });
  const data = (await res.json()) as { slug: string };
  return data.slug;
}

async function authenticateApi(req: Request, env: Env): Promise<Caller | null> {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "").trim();
  if (!token) return null;

  // 1. Clerk JWT (iOS app, web deck, CLI browser auth)
  if (token.split(".").length === 3) {
    const session = await clerkVerifier(env.CLERK_ISSUER).session(token);
    if (!session) return null;
    const workspaceId = session.org ? `org:${session.org}` : `user:${session.user}`;
    const workspaceSlug = await ensureWorkspaceSlug(env, workspaceId);
    return {
      workspaceId,
      workspaceSlug,
      id: `clerk:${session.user}`,
      name: session.user,
      owner: true,
      person: session.user,
      plan: session.plan,
    };
  }

  // 2. Slipway CLI deploy token (`slw_...`)
  const hash = await sha256Hex(token);
  const res = await directoryStub(env).fetch("https://dir.internal/token/lookup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sha256: hash }),
  });
  if (!res.ok) return null;
  const info = (await res.json()) as { workspaceId: string; workspaceSlug: string; tokenId: string; name: string; apps?: string };
  return {
    workspaceId: info.workspaceId,
    workspaceSlug: info.workspaceSlug,
    id: info.tokenId,
    name: info.name,
    owner: !info.apps,
    apps: info.apps,
  };
}

// --- Preview host (`<app>--<wsSlug>.slipway.link`) -------------------------

const SLUG_TTL_MS = 5 * 60_000;
const MAX_SLUGS = 10_000;
const slugs = new Map<string, { workspaceId: string; until: number }>();

/**
 * Which workspace a slug names, remembered per isolate so page assets don't all queue on the one global directory.
 * It only picks the workspace: access is still checked on every request. Unknown slugs are never remembered, and
 * requests never share a pending lookup (Workers forbids it).
 */
async function workspaceIdForSlug(env: Env, slug: string): Promise<string | null> {
  const known = slugs.get(slug);
  if (known && known.until > Date.now()) return known.workspaceId;
  const res = await directoryStub(env).fetch(`https://dir.internal/workspace/by-slug/${encodeURIComponent(slug)}`);
  if (!res.ok) {
    slugs.delete(slug);
    return null;
  }
  const { workspaceId } = (await res.json()) as { workspaceId: string };
  slugs.delete(slug); // re-insert as newest
  if (slugs.size >= MAX_SLUGS) slugs.delete(slugs.keys().next().value!);
  slugs.set(slug, { workspaceId, until: Date.now() + SLUG_TTL_MS });
  return workspaceId;
}

async function handlePreview(req: Request, env: Env, url: URL, app: string, wsSlug: string): Promise<Response> {
  const host = url.hostname.toLowerCase();
  const workspaceId = await workspaceIdForSlug(env, wsSlug);
  if (!workspaceId) return new Response("preview not found\n", { status: 404 });
  const ws = workspaceStub(env, workspaceId);
  const secret = cookieSecret(env);

  // 1. Single-use ticket exchange -> host-only HttpOnly Secure cookie
  if (url.pathname === "/__slipway/auth" && req.method === "GET") {
    const ticket = url.searchParams.get("ticket") ?? "";
    const to = safeRedirectPath(url.searchParams.get("to") ?? "/");
    const redeem = await ws.fetch("https://ws.internal/internal/redeem-ticket", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket, host }),
    });
    if (!redeem.ok) return new Response("Invalid or expired preview ticket.\n", { status: 401 });
    const { userId } = (await redeem.json()) as { userId: string };
    const cookieVal = await signToken({ host, app, userId, kind: "owner", exp: Math.floor(Date.now() / 1000) + 12 * 3600 }, secret);
    return new Response(null, {
      status: 302,
      headers: {
        location: to,
        "set-cookie": `${PREVIEW_COOKIE}=${cookieVal}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200`,
        "cache-control": "no-store",
      },
    });
  }

  // 2. Expiring view-only share link exchange -> host-only cookie
  if (url.pathname === "/__slipway/share" && req.method === "GET") {
    const shareSecret = url.searchParams.get("s") ?? "";
    const to = safeRedirectPath(url.searchParams.get("to") ?? "/");
    const tokenHash = await sha256Hex(shareSecret);
    const verify = await ws.fetch("https://ws.internal/internal/verify-share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tokenHash, app }),
    });
    if (!verify.ok) return new Response("This share link has expired or been revoked.\n", { status: 403 });
    const { id, expiresAt } = (await verify.json()) as { id: string; expiresAt: number };
    const maxAge = Math.max(60, Math.min(86_400, Math.floor((expiresAt - Date.now()) / 1000)));
    const cookieVal = await signToken(
      { host, app, shareId: id, tokenHash, kind: "share", exp: Math.floor(Date.now() / 1000) + maxAge },
      secret,
    );
    return new Response(null, {
      status: 302,
      headers: {
        location: to,
        "set-cookie": `${PREVIEW_COOKIE}=${cookieVal}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`,
        "cache-control": "no-store",
      },
    });
  }

  // 3. Verify host-only cookie on every preview asset request
  const cookies = parseCookies(req.headers.get("cookie"));
  const claims = cookies[PREVIEW_COOKIE]
    ? await verifyToken<{ host: string; app: string; kind: string; tokenHash?: string }>(cookies[PREVIEW_COOKIE], secret)
    : null;
  let authorized = Boolean(claims && claims.host === host && claims.app === app);
  if (authorized && claims?.kind === "share" && claims.tokenHash) {
    // Re-check share wasn't revoked
    const stillValid = await ws.fetch("https://ws.internal/internal/verify-share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tokenHash: claims.tokenHash, app }),
    });
    if (!stillValid.ok) authorized = false;
  }

  if (!authorized) {
    const accept = req.headers.get("accept") ?? "";
    if (accept.includes("text/html")) {
      const to = url.pathname + url.search;
      const loginUrl = `https://${env.API_DOMAIN}/auth/preview?app=${encodeURIComponent(app)}&host=${encodeURIComponent(host)}&to=${encodeURIComponent(to)}`;
      return Response.redirect(loginUrl, 302);
    }
    return new Response("Authentication required\n", { status: 401 });
  }

  // 4. Resolve file in current release and stream from R2
  const accept = req.headers.get("accept") ?? "";
  const resolvedRes = await ws.fetch(
    `https://ws.internal/internal/resolve-file?app=${encodeURIComponent(app)}&path=${encodeURIComponent(url.pathname)}&accept=${encodeURIComponent(accept)}&slug=${encodeURIComponent(wsSlug)}`,
  );
  if (!resolvedRes.ok) return new Response("not found\n", { status: resolvedRes.status });
  const resolved = (await resolvedRes.json()) as { redirect?: string; key?: string; sha256?: string; size?: number; contentType?: string };
  if (resolved.redirect) {
    return Response.redirect(`${url.origin}${resolved.redirect}${url.search}`, 301);
  }
  const etag = `"${resolved.sha256}"`;
  if (etagMatches(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { etag, "x-robots-tag": "noindex, nofollow" } });
  }
  const hasRange = req.headers.has("range");
  const rangeStart = /^bytes=(\d+)-\d*$/.exec(req.headers.get("range") ?? "")?.[1];
  if (rangeStart && Number(rangeStart) >= resolved.size!) {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${resolved.size}`, "x-robots-tag": "noindex, nofollow" } });
  }
  const obj = hasRange
    ? await env.BLOBS.get(resolved.key!, { range: req.headers })
    : await env.BLOBS.get(resolved.key!);
  if (!obj) return new Response("not found\n", { status: 404 });
  const headers = new Headers({
    "content-type": resolved.contentType ?? "application/octet-stream",
    "cache-control": "private, no-cache",
    etag,
    "accept-ranges": "bytes",
    "x-robots-tag": "noindex, nofollow",
    "x-content-type-options": "nosniff",
  });
  if (hasRange && "range" in obj && obj.range && "offset" in obj.range && "length" in obj.range) {
    const start = obj.range.offset ?? 0;
    const len = obj.range.length ?? obj.size - start;
    headers.set("content-range", `bytes ${start}-${start + len - 1}/${obj.size}`);
    headers.set("content-length", String(len));
    return new Response(req.method === "HEAD" ? null : obj.body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(req.method === "HEAD" ? null : obj.body, { status: 200, headers });
}

/** If-None-Match uses weak comparison: Cloudflare's edge may turn our tag into `W/"..."` when it compresses a file. */
function etagMatches(header: string | null, etag: string): boolean {
  return (header ?? "").split(",").some((tag) => ["*", etag, `W/${etag}`].includes(tag.trim()));
}

function safeRedirectPath(raw: string): string {
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/";
  return raw;
}

// --- Web app (`slipway.link/app`) ------------------------------------------
// People sign in with Clerk on API_DOMAIN and come back with a one-minute pass, good only in the browser that asked
// for it (`state`). It starts a session cookie here. `__Host-` keeps previews from setting these cookies, but
// *.slipway.link counts as the same site, so SameSite doesn't stop a preview's requests: `fromApp` does.

const APP_COOKIE = "__Host-slipway-app";
const STATE_COOKIE = "__Host-slipway-state";
const APP_SESSION_S = 12 * 3600;

type AppSession = { kind: "app"; workspaceId: string; workspaceSlug: string; person: string; exp: number };
type AppPass = Omit<AppSession, "kind"> & { kind: "app-pass"; state: string; to: string };

const nowSeconds = () => Math.floor(Date.now() / 1000);
const setCookie = (name: string, value: string, maxAge: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

/** Where to go after sign-in: a page of the web app, whatever was asked for. */
function appPath(raw: unknown): string {
  return typeof raw === "string" && /^\/app(\/(yaynay|copy))?(\?[^#\s]*)?$/.test(raw) ? raw : "/app";
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

/** Browsers name the origin of every change and WebSocket; a plain read from the page itself may leave it out. */
function fromApp(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin");
  return origin === null ? req.method === "GET" || req.method === "HEAD" : origin === url.origin;
}

function workspaceApi(env: Env, caller: Caller, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("x-slipway-caller", JSON.stringify(caller));
  return workspaceStub(env, caller.workspaceId).fetch(`https://ws.internal/api/${path}`, { ...init, headers });
}

async function handleApp(req: Request, env: Env, url: URL): Promise<Response> {
  const res = await routeApp(req, env, url);
  const out = new Response(res.body, res);
  out.headers.set("x-frame-options", "DENY");
  out.headers.set("x-content-type-options", "nosniff");
  out.headers.set("cross-origin-resource-policy", "same-origin");
  out.headers.set("referrer-policy", "same-origin");
  return out;
}

async function routeApp(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/^\/app\/?/, "");
  const cookies = parseCookies(req.headers.get("cookie"));
  const secret = cookieSecret(env);
  const found = cookies[APP_COOKIE] ? await verifyToken<AppSession>(cookies[APP_COOKIE], secret) : null;
  const session = found?.kind === "app" ? found : null;
  const read = req.method === "GET" || req.method === "HEAD";

  if (path === "auth" && read) {
    const pass = await verifyToken<AppPass>(url.searchParams.get("pass") ?? "", secret);
    if (pass?.kind !== "app-pass" || pass.state !== cookies[STATE_COOKIE]) {
      // Another tab may have finished signing in already.
      return session ? Response.redirect(`${url.origin}/app`, 302) : html(signInFailedPage(), 400);
    }
    const { workspaceId, workspaceSlug, person } = pass;
    const started: AppSession = { kind: "app", workspaceId, workspaceSlug, person, exp: nowSeconds() + APP_SESSION_S };
    const headers = new Headers({ location: pass.to, "cache-control": "no-store" });
    headers.append("set-cookie", setCookie(APP_COOKIE, await signToken(started, secret), APP_SESSION_S));
    headers.append("set-cookie", setCookie(STATE_COOKIE, "", 0));
    return new Response(null, { status: 302, headers });
  }

  const api = /^(?:(yaynay|copy)\/api\/(.+)|api\/(apps\/[^/]+\/seen))$/.exec(path);
  if ((api || path === "sign-out") && !fromApp(req, url)) return jsonResponse({ error: "changes come from the page itself" }, 403);

  if (path === "sign-out" && req.method === "POST") {
    return new Response(null, {
      status: 303,
      headers: { location: `https://${env.API_DOMAIN}/auth/sign-out`, "set-cookie": setCookie(APP_COOKIE, "", 0), "cache-control": "no-store" },
    });
  }

  if (!session) {
    if (api || !read) return jsonResponse({ error: SIGN_IN_AGAIN }, 401);
    return signInToApp(env, url, cookies[STATE_COOKIE]);
  }

  const { person, workspaceId, workspaceSlug } = session;
  const caller: Caller = { workspaceId, workspaceSlug, id: `clerk:${person}`, name: person, owner: true, person };
  if (api) {
    const headers = new Headers(req.headers);
    headers.delete("cookie");
    headers.set("x-slipway-session", "1");
    return workspaceApi(env, caller, `${api[3] ?? `${api[1]}/${api[2]}`}${url.search}`, { method: req.method, headers, body: read ? undefined : req.body });
  }
  if (!read) return jsonResponse({ error: "not found" }, 404);
  if (path === "yaynay") return html(yaynayHtml);
  if (path === "copy") return html(copyHtml);
  if (path !== "") return Response.redirect(`${url.origin}/app`, 302);

  const parts = await Promise.all(
    ["yaynay/deck", "copy/items", "inbox"].map((p) => workspaceApi(env, caller, p, { headers: { "x-slipway-session": "1" } })),
  );
  if (parts.some((res) => res.status === 401)) return signInToApp(env, url, cookies[STATE_COOKIE]);
  const failed = parts.find((res) => !res.ok);
  if (failed) throw new Error(`web app home: ${failed.status} ${await failed.text()}`);
  const [deck, copy, apps] = (await Promise.all(parts.map((res) => res.json()))) as any[];
  return html(appHomePage({ cards: deck.cards.length, copy, apps, now: Date.now() }));
}

/** Off to Clerk, and back to the page asked for. A second tab shares the first one's state, so both can finish. */
function signInToApp(env: Env, url: URL, known?: string): Response {
  const state = known && /^[\w-]{20,64}$/.test(known) ? known : randomBase64Url(24);
  const to = encodeURIComponent(appPath(url.pathname + url.search));
  return new Response(null, {
    status: 302,
    headers: {
      location: `https://${env.API_DOMAIN}/auth/app?state=${state}&to=${to}`,
      "set-cookie": setCookie(STATE_COOKIE, state, 3600),
      "cache-control": "no-store",
    },
  });
}

// --- Control plane (`slipway.selfdep.com`) ---------------------------------

async function handleControlPlane(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;

  // Public health check & static site assets
  if (path === "/health" && req.method === "GET") return jsonResponse({ ok: true });
  if (req.method === "GET" || req.method === "HEAD") {
    const asset = serveSiteAsset(path, req);
    if (asset) return asset;
  }

  // Public landing / privacy / support / CLI auth pages
  if (path === "/" && req.method === "GET") {
    return new Response(landingPage(env.API_DOMAIN), { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  if (path === "/privacy" && req.method === "GET") {
    return new Response(privacyPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  if (path === "/support" && req.method === "GET") {
    return new Response(supportPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  if (path === "/auth/cli" && req.method === "GET") {
    const code = url.searchParams.get("code") ?? "";
    return new Response(
      cliAuthPage({
        code,
        clerkPublishableKey: env.CLERK_PUBLISHABLE_KEY,
        clerkIssuer: env.CLERK_ISSUER,
        apiDomain: env.API_DOMAIN,
      }),
      { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
    );
  }
  if (path === "/auth/preview" && req.method === "GET") {
    const app = url.searchParams.get("app") ?? "";
    const host = url.searchParams.get("host") ?? "";
    const to = safeRedirectPath(url.searchParams.get("to") ?? "/");
    return new Response(
      previewAuthPage({
        app,
        host,
        to,
        clerkPublishableKey: env.CLERK_PUBLISHABLE_KEY,
        clerkIssuer: env.CLERK_ISSUER,
      }),
      { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
    );
  }

  // Sign-in for the web app on slipway.link, where Clerk doesn't run.
  const clerk = { clerkPublishableKey: env.CLERK_PUBLISHABLE_KEY, clerkIssuer: env.CLERK_ISSUER };
  if (path === "/auth/app" && req.method === "GET") {
    return html(appAuthPage({ ...clerk, state: url.searchParams.get("state") ?? "", to: appPath(url.searchParams.get("to")) }));
  }
  if (path === "/auth/sign-out" && req.method === "GET") {
    return html(signOutPage({ ...clerk, home: `https://${env.PREVIEW_DOMAIN}/` }));
  }
  if (path === "/api/app-pass" && req.method === "POST") {
    const caller = await authenticateApi(req, env);
    if (!caller?.person) return jsonResponse({ error: "sign in with your Self Deprecated account first" }, 401);
    const { state, to } = (await req.json()) as { state?: unknown; to?: unknown };
    if (typeof state !== "string" || !/^[\w-]{20,64}$/.test(state)) return jsonResponse({ error: "start from slipway.link/app" }, 400);
    // A first visit sets the workspace up; a session only opens one that exists.
    const ready = await workspaceApi(env, caller, "version");
    if (!ready.ok) return ready;
    const { workspaceId, workspaceSlug, person } = caller;
    const pass: AppPass = { kind: "app-pass", workspaceId, workspaceSlug, person, state, to: appPath(to), exp: nowSeconds() + 60 };
    return jsonResponse({ url: `https://${env.PREVIEW_DOMAIN}/app/auth?pass=${await signToken(pass, cookieSecret(env))}` });
  }
  // Links handed out before the web app had a home (and guesses) lead to it.
  if (req.method === "GET" && /^\/(app|yaynay|copy)$/.test(path)) {
    return Response.redirect(`https://${env.PREVIEW_DOMAIN}${path === "/app" ? "" : "/app"}${path}${url.search}`, 302);
  }

  // CLI device-code login endpoints
  if (path === "/api/cli-auth/start" && req.method === "POST") {
    const res = await directoryStub(env).fetch("https://dir.internal/cli-auth/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: req.body,
    });
    const data = (await res.json()) as { code: string; secret: string; expiresAt: string };
    return jsonResponse(
      { ...data, verifyUrl: `https://${env.API_DOMAIN}/auth/cli?code=${encodeURIComponent(data.code)}` },
      res.status,
    );
  }
  if (path.startsWith("/api/cli-auth/poll/") && req.method === "GET") {
    const code = path.slice("/api/cli-auth/poll/".length);
    return directoryStub(env).fetch(`https://dir.internal/cli-auth/poll/${encodeURIComponent(code)}`, {
      headers: { "x-slipway-poll": req.headers.get("x-slipway-poll") ?? "" },
    });
  }
  if (path === "/api/cli-auth/approve" && req.method === "POST") {
    const caller = await authenticateApi(req, env);
    if (!caller?.person) return jsonResponse({ error: "sign in with your Self Deprecated account first" }, 401);
    const { code } = (await req.json()) as { code?: string };
    if (!code) return jsonResponse({ error: "code required" }, 400);
    const mintedRes = await workspaceStub(env, caller.workspaceId).fetch("https://ws.internal/internal/mint-cli-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: caller.workspaceId, workspaceSlug: caller.workspaceSlug, name: "cli" }),
    });
    if (!mintedRes.ok) return mintedRes;
    const { token, name } = (await mintedRes.json()) as { token: string; name: string };
    return directoryStub(env).fetch("https://dir.internal/cli-auth/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, token, caller: name }),
    });
  }

  // Account deletion (App Store Guideline 5.1.1(v))
  if (path === "/api/account" && req.method === "DELETE") {
    const caller = await authenticateApi(req, env);
    if (!caller?.person) return jsonResponse({ error: "sign in to delete your account" }, 401);
    const userId = caller.person;
    const personalWsId = `user:${userId}`;
    // 1. Purge user's personal workspace DO + R2 blobs
    await workspaceStub(env, personalWsId).fetch("https://ws.internal/internal/purge", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: personalWsId }),
    });
    // 2. Purge directory entries & CLI tokens
    await directoryStub(env).fetch("https://dir.internal/workspace/purge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: personalWsId }),
    });
    // 3. Purge relay push registrations
    await relayStub(env).fetch("https://relay.internal/internal/purge-user", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    // 4. Delete the Clerk user if CLERK_SECRET_KEY is configured
    let clerkDeleted = false;
    if (env.CLERK_SECRET_KEY) {
      const del = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` },
      });
      if (!del.ok && del.status !== 404) {
        return jsonResponse({ error: `workspace deleted, but Clerk user deletion returned ${del.status}` }, 502);
      }
      clerkDeleted = true;
    }
    return jsonResponse({ deleted: true, userId, clerkDeleted });
  }

  // Authenticated workspace API -> route directly to caller's isolated WorkspaceDO
  if (path.startsWith("/api/")) {
    const caller = await authenticateApi(req, env);
    if (!caller) return jsonResponse({ error: "missing or invalid token" }, 401);
    const headers = new Headers(req.headers);
    headers.set("x-slipway-caller", JSON.stringify(caller));
    const forwarded = new Request(req.url, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    });
    return workspaceStub(env, caller.workspaceId).fetch(forwarded);
  }

  return jsonResponse({ error: "not found" }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(req.url);
      const host = url.hostname.toLowerCase();

      // 1. Public push relay (`slipway-relay.selfdep.com`)
      if (host === env.RELAY_DOMAIN.toLowerCase()) {
        return await relayStub(env).fetch(req);
      }

      // 2. Preview apex (`slipway.link`) -> landing / privacy / support / static assets
      if (host === env.PREVIEW_DOMAIN.toLowerCase()) {
        if (req.method === "GET" || req.method === "HEAD") {
          const asset = serveSiteAsset(url.pathname, req);
          if (asset) return asset;
        }
        if (url.pathname === "/app" || url.pathname.startsWith("/app/")) return await handleApp(req, env, url);
        if (["/login", "/signin", "/sign-in"].includes(url.pathname)) return Response.redirect(`${url.origin}/app`, 302);
        if (url.pathname === "/privacy") {
          return new Response(privacyPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (url.pathname === "/support") {
          return new Response(supportPage(), { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        return new Response(landingPage(env.API_DOMAIN), { headers: { "content-type": "text/html; charset=utf-8" } });
      }

      // 3. Isolated preview subdomain (`<app>--<wsSlug>.slipway.link`)
      const preview = parsePreviewHost(host, env.PREVIEW_DOMAIN);
      if (preview) {
        return await handlePreview(req, env, url, preview.app, preview.wsSlug);
      }

      // 3b. Convenience per-user subdomain (`<wsSlug>.slipway.link/<app>[/path]`) -> redirects to isolated app origin
      const userSlug = parseUserHost(host, env.PREVIEW_DOMAIN);
      if (userSlug) {
        const dirRes = await directoryStub(env).fetch(`https://dir.internal/workspace/by-slug/${encodeURIComponent(userSlug)}`);
        if (!dirRes.ok) return new Response("workspace not found\n", { status: 404 });
        const segs = url.pathname.split("/").filter(Boolean);
        if (!segs.length) return Response.redirect(`https://${env.API_DOMAIN}/`, 302);
        const app = segs[0].toLowerCase();
        if (!NAME_RE.test(app)) return new Response("invalid app name\n", { status: 400 });
        const rest = "/" + segs.slice(1).join("/");
        const target = `https://${previewHost(app, userSlug, env.PREVIEW_DOMAIN)}${rest}${url.search}`;
        return Response.redirect(target, 302);
      }

      // Malformed preview labels must never fall through to the marketing site or API.
      if (host.replace(/\.$/, "").endsWith("." + env.PREVIEW_DOMAIN.toLowerCase())) {
        return new Response("preview not found\n", { status: 404 });
      }

      // 4. Control plane (`slipway.selfdep.com` or workers.dev during staging)
      return await handleControlPlane(req, env, url);
    } catch (err) {
      if (err instanceof HttpError) return jsonResponse({ error: err.message }, err.status);
      console.error("worker error:", err);
      return jsonResponse({ error: "internal error" }, 500);
    }
  },
};
