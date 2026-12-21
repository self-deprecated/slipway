import { createPublicKey, verify, type KeyObject } from "node:crypto";

// Clerk session tokens (the iPhone app's sign-in), verified with Node's crypto against the
// instance's published keys (JWKS). No Clerk SDK needed. `issuer` is the instance's Frontend
// API URL, which is also the `iss` of its tokens.

const SKEW_SECONDS = 5;
// Keys are refetched at least this often, so a key Clerk removes stops working here too. If
// Clerk can't be reached, the last keys fetched keep working for a day.
const KEYS_TTL_MS = 3600_000;
const KEYS_MAX_AGE_MS = 24 * 3600_000;

export class ClerkVerifier {
  private issuer: string;
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0; // last successful fetch
  private triedAt = 0; // last attempt
  private fetching: Promise<void> | undefined;

  constructor(issuer: string) {
    this.issuer = issuer.replace(/\/$/, "");
  }

  /**
   * Who a valid, unexpired session token belongs to, or null. `plan` is the Self Deprecated
   * membership claim ("member" when paid).
   */
  async session(token: string, now = Date.now()): Promise<{ user: string; plan?: string } | null> {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = decodePart(parts[0]);
    const claims = decodePart(parts[1]);
    if (!header || !claims || header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const key = await this.key(header.kid);
    if (!key) return null;
    const signed = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
    if (!signed) return null;
    const seconds = now / 1000;
    if (typeof claims.exp !== "number" || claims.exp < seconds - SKEW_SECONDS) return null;
    if (typeof claims.nbf === "number" && claims.nbf > seconds + SKEW_SECONDS) return null;
    if (claims.iss !== this.issuer) return null;
    if (typeof claims.sub !== "string" || !claims.sub) return null;
    return { user: claims.sub, plan: typeof claims.plan === "string" ? claims.plan : undefined };
  }

  // Keys are cached for an hour; an unknown key id refetches the set, at most once a minute.
  // Requests that arrive during a fetch wait for it. If a refetch fails, the cached keys stay.
  private async key(kid: string): Promise<KeyObject | undefined> {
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
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${url} returned ${res.status}`);
    const jwks = (await res.json()) as { keys: any[] };
    this.keys = new Map(
      jwks.keys.filter((k) => k.kty === "RSA" && typeof k.kid === "string").map((k) => [k.kid, createPublicKey({ key: k, format: "jwk" })]),
    );
    this.fetchedAt = Date.now();
  }
}

function decodePart(part: string): Record<string, any> | null {
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
