const enc = new TextEncoder();
const dec = new TextDecoder();

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, "0");
  return out;
}

export function base64UrlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function base64Decode(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(data: string | ArrayBuffer | Uint8Array): Promise<string> {
  const buf: BufferSource = typeof data === "string" ? enc.encode(data) : data instanceof Uint8Array ? new Uint8Array(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", buf));
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

export function randomBase64Url(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** HMAC-SHA256 signed payload token (base64url(payload).base64url(sig)). */
export async function signToken(payload: object, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const body = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return `${body}.${base64UrlEncode(sig)}`;
}

export async function verifyToken<T extends Record<string, unknown>>(token: string, secret: string): Promise<T | null> {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sigStr = token.slice(dot + 1);
  if (!sigStr || sigStr.includes(".")) return null;
  try {
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("HMAC", key, base64UrlDecode(sigStr), enc.encode(body));
    if (!ok) return null;
    const data = JSON.parse(dec.decode(base64UrlDecode(body))) as T;
    if (typeof data.exp === "number" && Date.now() / 1000 > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

/** AES-256-GCM matching CryptoKit's AES.GCM.SealedBox(combined:): nonce(12) || ciphertext || tag(16). */
export async function sealPush(keyBase64: string, message: object): Promise<string> {
  const rawKey = base64Decode(keyBase64);
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const nonce = new Uint8Array(12);
  crypto.getRandomValues(nonce);
  const plain = enc.encode(JSON.stringify(message));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, key, plain));
  const combined = new Uint8Array(nonce.length + encrypted.length);
  combined.set(nonce, 0);
  combined.set(encrypted, nonce.length);
  return base64Encode(combined);
}

// --- Clerk RS256 JWKS verification -----------------------------------------

const SKEW_SECONDS = 5;
const KEYS_TTL_MS = 3600_000;
const KEYS_MAX_AGE_MS = 24 * 3600_000;

export type ClerkSession = { user: string; org?: string; plan?: string };

class ClerkVerifier {
  private issuer: string;
  private keys = new Map<string, CryptoKey>();
  private fetchedAt = 0;
  private triedAt = 0;
  private fetching: Promise<void> | undefined;

  constructor(issuer: string) {
    this.issuer = issuer.replace(/\/$/, "");
  }

  async session(token: string, now = Date.now()): Promise<ClerkSession | null> {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = decodeJsonPart(parts[0]);
    const claims = decodeJsonPart(parts[1]);
    if (!header || !claims || header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const key = await this.key(header.kid);
    if (!key) return null;
    let valid = false;
    try {
      valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64UrlDecode(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
    } catch {
      return null;
    }
    if (!valid) return null;
    const seconds = now / 1000;
    if (typeof claims.exp !== "number" || claims.exp < seconds - SKEW_SECONDS) return null;
    if (typeof claims.nbf === "number" && claims.nbf > seconds + SKEW_SECONDS) return null;
    if (claims.iss !== this.issuer) return null;
    if (typeof claims.sub !== "string" || !claims.sub) return null;
    return {
      user: claims.sub,
      org: typeof claims.org_id === "string" ? claims.org_id : undefined,
      plan: typeof claims.plan === "string" ? claims.plan : undefined,
    };
  }

  private async key(kid: string): Promise<CryptoKey | undefined> {
    if (this.fetching) await this.fetching.catch(() => {});
    const stale = Date.now() - this.fetchedAt > KEYS_TTL_MS;
    if ((stale || !this.keys.has(kid)) && Date.now() - this.triedAt > 60_000) {
      this.fetching ??= this.refresh().finally(() => (this.fetching = undefined));
      await this.fetching.catch((e) => console.error("clerk jwks:", (e as Error).message));
    }
    if (Date.now() - this.fetchedAt > KEYS_MAX_AGE_MS) return undefined;
    return this.keys.get(kid);
  }

  private async refresh() {
    this.triedAt = Date.now();
    const url = `${this.issuer}/.well-known/jwks.json`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} returned ${res.status}`);
    const jwks = (await res.json()) as { keys: JsonWebKey[] };
    const next = new Map<string, CryptoKey>();
    for (const k of jwks.keys) {
      if (k.kty !== "RSA" || typeof (k as { kid?: string }).kid !== "string") continue;
      const imported = await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      next.set((k as { kid: string }).kid, imported);
    }
    this.keys = next;
    this.fetchedAt = Date.now();
  }
}

function decodeJsonPart(part: string): Record<string, unknown> | null {
  try {
    const val = JSON.parse(dec.decode(base64UrlDecode(part)));
    return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const verifiers = new Map<string, ClerkVerifier>();
export function clerkVerifier(issuer: string): ClerkVerifier {
  let v = verifiers.get(issuer);
  if (!v) {
    v = new ClerkVerifier(issuer);
    verifiers.set(issuer, v);
  }
  return v;
}

// --- APNs ES256 JWT + HTTP/2 fetch -----------------------------------------

export type ApnsEnvironment = "sandbox" | "production";

export const apnsGone = (status: number, reason?: string) =>
  status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic" || reason === "Unregistered";

const apnsCache = new Map<string, { jwt: string; at: number }>();

function pemToPkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return base64Decode(b64);
}

async function apnsJwt(pem: string, keyId: string, teamId: string): Promise<string> {
  const cacheKey = `${teamId}:${keyId}`;
  const cached = apnsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 50 * 60_000) return cached.jwt;
  const key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(pem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = base64UrlEncode(enc.encode(JSON.stringify({ alg: "ES256", kid: keyId })));
  const claims = base64UrlEncode(enc.encode(JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) })));
  const input = `${header}.${claims}`;
  // WebCrypto ECDSA returns IEEE P1363 (r || s) directly, which is what JWS ES256 requires.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(input));
  const jwt = `${input}.${base64UrlEncode(sig)}`;
  apnsCache.set(cacheKey, { jwt, at: Date.now() });
  return jwt;
}

export async function sendApnsPush(
  opts: { pem: string; keyId: string; teamId: string; topic: string },
  deviceToken: string,
  environment: ApnsEnvironment,
  payload: object,
): Promise<{ status: number; reason?: string }> {
  const jwt = await apnsJwt(opts.pem, opts.keyId, opts.teamId);
  const host = environment === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";
  const attempt = async () => {
    const res = await fetch(`${host}/3/device/${deviceToken}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": opts.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    let reason: string | undefined;
    try {
      const text = await res.text();
      if (text) reason = (JSON.parse(text) as { reason?: string }).reason;
    } catch {}
    return { status: res.status, reason };
  };
  const first = await attempt();
  if (first.status >= 500 || first.status === 429) return attempt();
  return first;
}
