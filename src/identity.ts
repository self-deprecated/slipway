import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { promisify } from "node:util";
import { config } from "./config.ts";

// Who is viewing: the tailnet user behind a request. Tailscale forwards raw TCP (with the
// PROXY protocol) to the TLS proxy, which puts the viewer's tailnet address in
// X-Forwarded-For and proves it is the proxy with the X-Slipway-Proxy secret header;
// `tailscale whois` turns the address into a login.
//
// This holds only if nothing but tailscaled can reach the proxy's loopback port (a local
// process could otherwise send its own PROXY header), and if apps cannot read the secret:
// run them sandboxed, and firewall the proxy's port to root.
export type Viewer = { login: string; name: string };

export const PROXY_HEADER = "x-slipway-proxy";
const whoisCache = new Map<string, { viewer: Viewer | null; until: number }>();
const digest = (value: string) => createHash("sha256").update(value).digest();

export function viewerOf(req: http.IncomingMessage): Promise<Viewer | null> {
  return identify(req).catch(() => null);
}

async function identify(req: http.IncomingMessage): Promise<Viewer | null> {
  if (!config.proxySecret) return null;
  const given = req.headers[PROXY_HEADER];
  if (typeof given !== "string" || !timingSafeEqual(digest(given), digest(config.proxySecret))) return null;
  // The proxy appends the address it saw; anything before it came from the client.
  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)?.trim();
  return ip ? whois(ip) : null;
}

async function whois(ip: string): Promise<Viewer | null> {
  const cached = whoisCache.get(ip);
  if (cached && cached.until > Date.now()) return cached.viewer;
  let viewer: Viewer | null = null;
  try {
    const { stdout } = await promisify(execFile)("tailscale", ["whois", "--json", ip], { timeout: 5000 });
    const { Node, UserProfile } = JSON.parse(stdout);
    const device = [Node?.ComputedName, String(Node?.Name ?? "").replace(/\.$/, "")].map((n) => String(n ?? "").toLowerCase());
    const deviceLogin = device.map((n) => config.deviceLogins.get(n)).find(Boolean);
    // Tagged devices all share the pseudo-user "tagged-devices": no identity at all.
    const login = String(UserProfile?.LoginName ?? "");
    if (deviceLogin) viewer = { login: deviceLogin, name: deviceLogin };
    else if (!Node?.Tags?.length && /^[\x21-\x7e]+$/.test(login)) viewer = { login, name: String(UserProfile.DisplayName ?? login) };
  } catch {}
  whoisCache.set(ip, { viewer, until: Date.now() + (viewer ? 300_000 : 30_000) });
  return viewer;
}

// Who may view an app (`access` from its metadata): the whole tailnet (the default), only
// the owners, or the owners plus the listed logins. With no owners configured, identity
// checks are off and everything is open to the tailnet as before.
export type Access = "tailnet" | "owners" | string[];

export function mayView(access: Access | undefined, viewer: Viewer | null): boolean {
  if (!config.owners.length || (access ?? "tailnet") === "tailnet") return true;
  if (!viewer) return false;
  return config.owners.includes(viewer.login) || (Array.isArray(access) && access.includes(viewer.login));
}

export const isOwner = (viewer: Viewer | null) => !config.owners.length || (!!viewer && config.owners.includes(viewer.login));
