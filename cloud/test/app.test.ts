import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { buildSync } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

// The real Worker, Durable Objects and R2. Only Clerk is a fixture: its keys are ours.
const cloudDir = fileURLToPath(new URL("..", import.meta.url));
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" }] };
const bundle = buildSync({ entryPoints: [`${cloudDir}src/index.ts`], bundle: true, format: "esm", external: ["cloudflare:workers"], write: false });
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
  durableObjects: Object.fromEntries([["WORKSPACE", "WorkspaceDO"], ["DIRECTORY", "DirectoryDO"], ["RELAY", "RelayDO"]].map(([name, className]) => [name, { className, useSQLite: true }])),
  r2Buckets: ["BLOBS"],
  bindings: { API_DOMAIN: "api.test", RELAY_DOMAIN: "relay.test", PREVIEW_DOMAIN: "slipway.link", CLERK_ISSUER: "https://clerk.test", CLERK_PUBLISHABLE_KEY: "pk", TICKET_SECRET: "secret" },
  outboundService: () => Response.json(jwks) as any,
}));
after(() => mf.dispose());

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function clerkToken(sub: string) {
  const input = `${b64({ alg: "RS256", kid: "k" })}.${b64({ iss: "https://clerk.test", sub, exp: Math.floor(Date.now() / 1000) + 60 })}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
}
const go = (url: string, init: any = {}) => mf.dispatchFetch(url, { redirect: "manual", ...init });
const cookiesOf = (res: any) => res.headers.getSetCookie().map((c: string) => c.split(";")[0]);
const app = "https://slipway.link/app";

/** The trip a browser makes: the app, Clerk's domain, and back. */
async function signIn(user: string, to = "") {
  const away = await go(app + to);
  const [state] = cookiesOf(away);
  const auth = new URL(away.headers.get("location")!);
  const res = await go("https://api.test/api/app-pass", {
    method: "POST", headers: { authorization: `Bearer ${clerkToken(user)}` },
    body: JSON.stringify({ state: auth.searchParams.get("state"), to: auth.searchParams.get("to") }),
  });
  const { url } = (await res.json()) as { url: string };
  const back = await go(url, { headers: { cookie: state } });
  return { away, auth, state, url, back, cookie: cookiesOf(back)[0] };
}

test("signing in goes to Clerk's domain and comes back to the page asked for", async () => {
  const { away, auth, back, cookie } = await signIn("ann", "/yaynay?batch=welcome-compare");
  assert.equal(away.status, 302);
  assert.equal(auth.origin + auth.pathname, "https://api.test/auth/app");
  assert.equal(back.headers.get("location"), "/app/yaynay?batch=welcome-compare");
  assert.match(back.headers.getSetCookie()[0], /^__Host-slipway-app=.*; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200$/);

  const home = await go(app, { headers: { cookie } });
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.equal(home.headers.get("cache-control"), "no-store");
  const page = await home.text();
  assert.match(page, /1 card to answer/);
  assert.match(page, /data-app="welcome"/);
  for (const name of ["yaynay", "copy"]) assert.equal((await go(`${app}/${name}`, { headers: { cookie } })).status, 200);
});

test("a pass works only in the browser that asked for it, and leads only to the app", async () => {
  const { url, cookie } = await signIn("ben");
  for (const state of ["", "__Host-slipway-state=someone-elses-state-000"]) {
    const res = await go(url, { headers: { cookie: state } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.headers.getSetCookie(), []);
  }
  assert.equal((await go(`${app}/auth?pass=${cookie.split("=")[1]}`)).status, 400); // a session isn't a pass
  const pass = new URL(url).searchParams.get("pass");
  assert.equal((await go(app, { headers: { cookie: `__Host-slipway-app=${pass}` } })).status, 302); // nor a pass a session

  for (const to of ["https://evil.test", "//evil.test", "/\\evil.test", "/app/../x", "/apple"]) {
    const res = await go("https://api.test/api/app-pass", {
      method: "POST", headers: { authorization: `Bearer ${clerkToken("ben")}` }, body: JSON.stringify({ state: "s".repeat(32), to }),
    });
    const back = await go(((await res.json()) as any).url, { headers: { cookie: `__Host-slipway-state=${"s".repeat(32)}` } });
    assert.equal(back.headers.get("location"), "/app", to);
  }
});

test("the pages read and answer through the session, and only from the app itself", async () => {
  const { cookie } = await signIn("cat");
  const deck = (await (await go(`${app}/yaynay/api/deck`, { headers: { cookie } })).json()) as any;
  const card = deck.cards[0];
  const route = `${app}/yaynay/api/batches/${card.batch}/cards/${card.id}/verdict`;
  const body = JSON.stringify({ verdict: "choice", choice: card.options[0].id });
  const put = (headers: object) => go(route, { method: "PUT", body, headers: { cookie, ...headers } });
  assert.equal((await put({})).status, 403);
  assert.equal((await put({ origin: "https://demo--abcd1234.slipway.link" })).status, 403);
  assert.equal((await go(`${app}/yaynay/api/deck`, { headers: { cookie, origin: "https://demo--abcd1234.slipway.link" } })).status, 403);
  assert.equal((await go(`${app}/sign-out`, { method: "POST", headers: { cookie, origin: "https://demo--abcd1234.slipway.link" } })).status, 403);
  assert.equal((await put({ origin: "https://slipway.link" })).status, 200);
  assert.equal(((await (await go(`${app}/yaynay/api/deck`, { headers: { cookie } })).json()) as any).cards.length, 0);

  const file = card.options[0].media[0];
  const media = `${app}/yaynay/api/batches/${card.batch}/media/${file}`;
  const whole = Buffer.from(await (await go(media, { headers: { cookie } })).arrayBuffer());
  const part = await go(media, { headers: { cookie, range: "bytes=2-5" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 2-5/${whole.length}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), whole.subarray(2, 6));
  const rest = await go(media, { headers: { cookie, range: "bytes=10-" } });
  assert.deepEqual(Buffer.from(await rest.arrayBuffer()), whole.subarray(10));
  assert.equal((await go(media, { headers: { cookie, range: `bytes=${whole.length}-` } })).status, 416);

  const inbox = (await (await go("https://api.test/api/inbox", { headers: { authorization: `Bearer ${clerkToken("cat")}` } })).json()) as any;
  const release = inbox[0].release.id;
  const seen = await go(`${app}/api/apps/welcome/seen`, { method: "POST", body: JSON.stringify({ release }), headers: { cookie, origin: "https://slipway.link" } });
  assert.equal(seen.status, 200);
  for (const path of ["api/tokens", "api/apps", "api/apps/welcome/share"]) { // nothing but what the pages use
    assert.equal((await go(`${app}/${path}`, { method: "POST", body: "{}", headers: { cookie, origin: "https://slipway.link" } })).status, 404, path);
  }
});

test("without a session pages lead to sign-in and calls say so", async () => {
  const res = await go(`${app}/copy/api/items`);
  assert.equal(res.status, 401);
  assert.match(((await res.json()) as any).error, /Reload the page/);
  const forged = await go(app, { headers: { cookie: "__Host-slipway-app=e30.AAAA" } });
  assert.match(forged.headers.get("location")!, /^https:\/\/api\.test\/auth\/app\?/);
  assert.equal((await go("https://slipway.link/login")).headers.get("location"), app);
  assert.equal((await go("https://api.test/yaynay?batch=b")).headers.get("location"), `${app}/yaynay?batch=b`);
  assert.equal((await go("https://api.test/app")).headers.get("location"), app);
});

test("an open browser can't bring a deleted account's workspace back", async () => {
  const { cookie } = await signIn("dee");
  const authorization = `Bearer ${clerkToken("dee")}`;
  assert.equal((await go("https://api.test/api/account", { method: "DELETE", headers: { authorization } })).status, 200);
  assert.equal((await go(`${app}/yaynay/api/deck`, { headers: { cookie } })).status, 401);
  assert.equal((await go(app, { headers: { cookie } })).status, 302);
  const blobs = await (await mf.getR2Bucket("BLOBS")).list({ prefix: "ws/user:dee/" });
  assert.equal(blobs.objects.length, 0);
});

test("links to a card or a post open the web app", async () => {
  const token = clerkToken("eve");
  const minted = (await (await go("https://api.test/api/tokens", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ name: "agent" }) })).json()) as any;
  const agent = (path: string, body: object) => go(`https://api.test/api/${path}`, { method: "POST", headers: { authorization: `Bearer ${minted.token}` }, body: JSON.stringify(body) }).then((r) => r.json()) as any;
  assert.equal((await agent("yaynay/cards", { cards: [{ batch: "b", channel: "c", stage: "decision", question: "Ship?" }] })).deck, `${app}/yaynay`);
  assert.equal((await agent("copy/items", { id: "post", text: "Hello", title: "<b>Hi" })).page, `${app}/copy?item=post`);
  const page = await (await go(app, { headers: { cookie: (await signIn("eve")).cookie } })).text();
  assert.match(page, /&#60;b&#62;Hi/);
});

test("values from the address can't end the sign-in pages' scripts", async () => {
  const bad = encodeURIComponent("</script><script>alert(1)</script>");
  for (const path of [`preview?app=${bad}&to=/${bad}`, `cli?code=${bad}`, `app?state=${bad}&to=${bad}`]) {
    assert.doesNotMatch(await (await go(`https://api.test/auth/${path}`)).text(), /<script>alert/, path);
  }
});

test("the Worker's copies of the Yay/Nay and Copy pages are current", () => {
  execFileSync(process.execPath, [`${cloudDir}scripts/gen-pages.mjs`, "--check"]);
});
