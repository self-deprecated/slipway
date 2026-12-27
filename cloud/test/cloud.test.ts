import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { base64Decode, base64Encode, sealPush, sha256Hex, signToken, verifyToken } from "../src/crypto.ts";
import { cliAuthPage, landingPage, previewAuthPage, privacyPage, supportPage } from "../src/pages.ts";
import { HAVN, serveSiteAsset } from "../src/site-assets.ts";
import { contentTypeFor, MEDIA_RE, parsePreviewHost, parseUserHost, previewHost } from "../src/types.ts";

test("the welcome preview and posters match the runnable Havn example", async () => {
  const root = new URL("../../examples/havn/", import.meta.url);
  const paths = new Set(HAVN.site.map(asset => asset.path));
  assert.ok(paths.has("/index.html"));
  for (const asset of HAVN.site) {
    const bytes = await readFile(new URL("site" + asset.path, root));
    assert.equal(asset.sha256, await sha256Hex(bytes), asset.path);
    assert.equal(asset.size, bytes.length);
    assert.equal(asset.base64, bytes.toString("base64"));
    if (/\.(css|html)$/.test(asset.path)) {
      for (const [, ref] of bytes.toString().matchAll(/(?:href="|src="|url\()([^")]+)["\)]/g)) {
        assert.ok(paths.has("/" + ref), `missing ${ref} in ${asset.path}`);
      }
    }
  }
  const [comparison] = JSON.parse(await readFile(new URL("cards.json", root), "utf8"));
  assert.equal(HAVN.card.question, comparison.question);
  assert.equal(HAVN.card.options.length, 2);
  for (const [i, option] of HAVN.card.options.entries()) {
    const bytes = await readFile(new URL(comparison.options[i].media[0], root));
    const poster = HAVN.posters[i];
    assert.match(poster.file, MEDIA_RE);
    assert.equal(poster.file, (await sha256Hex(bytes)).slice(0, 16) + ".webp");
    assert.equal(poster.base64, bytes.toString("base64"));
    assert.deepEqual(option, { ...comparison.options[i], media: [poster.file] });
  }
});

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

test("site pages use bundled assets, valid fragments and parseable inline scripts", () => {
  const domain = "slipway.selfdep.com";
  const clerk = { clerkPublishableKey: "test", clerkIssuer: "https://clerk.example" };
  const landing = landingPage(domain);
  const cli = cliAuthPage({ ...clerk, apiDomain: domain, code: "ABCD1234" });
  const preview = previewAuthPage({ ...clerk, app: "demo", host: "demo--abcd.slipway.link", to: "/review" });

  for (const html of [landing, privacyPage(), supportPage(), cli, preview]) {
    assert.match(html, /name="darkreader-lock"/);
    assert.match(html, /color-scheme: dark/);
    assert.doesNotMatch(html, /href="[^"]*\/yaynay"/);
    for (const [, fragment] of html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(html.includes(`id="${fragment}"`), fragment);
    }
    for (const [, path] of html.matchAll(/(\/assets\/[\w.-]+)/g)) {
      const response = serveSiteAsset(path, new Request("https://slipway.link" + path, { method: "HEAD" }));
      assert.equal(response?.status, 200, path);
      assert.equal(response?.body, null);
      if (path.endsWith(".woff2")) assert.equal(response?.headers.get("content-type"), "font/woff2");
    }
    for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      assert.doesNotThrow(() => new Function(script));
    }
  }

  for (const auth of [cli, preview]) {
    assert.match(auth, /id="status"/);
    assert.match(auth, /id="clerk-mount"/);
    assert.match(auth, /window\.Clerk\.mountSignIn/);
  }
  assert.match(cli, /id="actions"/);
  assert.match(cli, /id="approve"/);
  assert.match(cli, /\/api\/cli-auth\/approve/);
  assert.match(preview, /\/api\/apps\/.*\/ticket/);
  assert.equal(serveSiteAsset("/assets/constructor", new Request("https://slipway.link/assets/constructor")), null);
});
