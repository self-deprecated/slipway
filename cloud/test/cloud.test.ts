import assert from "node:assert/strict";
import { test } from "node:test";
import { base64Decode, base64Encode, sealPush, sha256Hex, signToken, verifyToken } from "../src/crypto.ts";
import { landingPage, privacyPage, supportPage } from "../src/pages.ts";
import { serveSiteAsset } from "../src/site-assets.ts";
import { contentTypeFor, parsePreviewHost, parseUserHost, previewHost } from "../src/types.ts";

test("previewHost, parsePreviewHost, and parseUserHost enforce single-level hostnames", () => {
  const host = previewHost("landing--feature", "a1b2c3d4", "slipway.link");
  assert.equal(host, "landing--feature--a1b2c3d4.slipway.link");
  assert.deepEqual(parsePreviewHost(host, "slipway.link"), { app: "landing--feature", wsSlug: "a1b2c3d4" });
  assert.equal(parseUserHost(host, "slipway.link"), null);
  assert.equal(parseUserHost("a1b2c3d4.slipway.link", "slipway.link"), "a1b2c3d4");
  assert.equal(parseUserHost("slipway.link", "slipway.link"), null);
  // Two-level subdomains must be rejected
  assert.equal(parsePreviewHost("a.b--a1b2c3d4.slipway.link", "slipway.link"), null);
  assert.equal(parsePreviewHost("slipway.link", "slipway.link"), null);
  // Long app names clamp cleanly to <= 63 chars
  const longHost = previewHost("a".repeat(60), "a1b2c3d4", "slipway.link");
  assert.ok(longHost.split(".")[0].length <= 63);
  assert.ok(parsePreviewHost(longHost, "slipway.link"));
});

test("signToken / verifyToken round-trips and rejects tampering or expiry", async () => {
  const secret = "test-secret-key";
  const tok = await signToken({ host: "demo--abcd1234.slipway.link", app: "demo", exp: Math.floor(Date.now() / 1000) + 60 }, secret);
  const claims = await verifyToken<{ host: string; app: string }>(tok, secret);
  assert.deepEqual(claims?.app, "demo");
  assert.equal(await verifyToken(tok, "wrong-secret"), null);
  assert.equal(await verifyToken(tok + "x", secret), null);

  const expired = await signToken({ app: "demo", exp: Math.floor(Date.now() / 1000) - 5 }, secret);
  assert.equal(await verifyToken(expired, secret), null);
});

test("sealPush produces a valid CryptoKit-compatible AES-256-GCM combined box", async () => {
  const rawKey = new Uint8Array(32);
  crypto.getRandomValues(rawKey);
  const keyB64 = base64Encode(rawKey);
  const payload = { title: "Slipway", body: "New mockup", badge: 2 };
  const sealed = await sealPush(keyB64, payload);
  const bytes = base64Decode(sealed);
  const nonce = bytes.slice(0, 12);
  const cipherAndTag = bytes.slice(12);
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, key, cipherAndTag);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), payload);
});

test("sha256Hex and contentTypeFor work as expected", async () => {
  assert.equal(await sha256Hex("hello"), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  assert.equal(contentTypeFor("/assets/app.js"), "text/javascript; charset=utf-8");
  assert.equal(contentTypeFor("/index.html"), "text/html; charset=utf-8");
  assert.equal(contentTypeFor("/unknown"), "application/octet-stream");
});

test("landing, privacy, support pages and static site assets render cleanly", async () => {
  const html = landingPage("slipway.selfdep.com");
  assert.match(html, /@self-deprecated\/slipway/);
  assert.match(html, /og:image.*slipway\.link\/assets\/og\.jpg/);
  assert.match(html, /apple-itunes-app.*6831313767/);
  assert.match(privacyPage(), /Privacy Policy/);
  assert.match(supportPage(), /Slipway Support/);

  const iconRes = serveSiteAsset("/assets/icon.png", new Request("https://slipway.link/assets/icon.png"));
  assert.ok(iconRes);
  assert.equal(iconRes.status, 200);
  assert.equal(iconRes.headers.get("content-type"), "image/png");
  const etag = iconRes.headers.get("etag");
  assert.ok(etag);

  const notMod = serveSiteAsset(
    "/assets/icon.png",
    new Request("https://slipway.link/assets/icon.png", { headers: { "if-none-match": etag } }),
  );
  assert.equal(notMod?.status, 304);
  assert.equal(serveSiteAsset("/assets/missing.png", new Request("https://slipway.link/assets/missing.png")), null);
});
