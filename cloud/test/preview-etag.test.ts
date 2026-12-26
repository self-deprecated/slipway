import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { test } from "node:test";
import { signToken } from "../src/crypto.ts";
import type { Env } from "../src/types.ts";

// The Worker is written for a bundler and workerd: resolve its extensionless imports and stub the runtime module.
type Resolve = (specifier: string, context: unknown, next: (specifier: string, context: unknown) => unknown) => unknown;
// registerHooks is newer than the @types/node that cloud/ installs.
const { registerHooks } = nodeModule as unknown as { registerHooks(hooks: { resolve: Resolve }): void };
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {}", shortCircuit: true };
    return next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  },
});
const { default: worker } = await import("../src/index.ts");

const HOST = "demo--abcd1234.slipway.link";
const OLD = "a".repeat(64);
const NEW = "b".repeat(64);
const BODY = "0123456789";

/** A preview host serving one 10-byte file, with the workspace and R2 stubbed. */
async function preview() {
  const state = { sha256: OLD, shareValid: true, r2Reads: 0 };
  const namespace = (answer: (path: string) => Response) => ({
    idFromName: (name: string) => name,
    get: () => ({ fetch: async (url: string) => answer(new URL(url).pathname) }),
  });
  const env = {
    API_DOMAIN: "api.test",
    PREVIEW_DOMAIN: "slipway.link",
    RELAY_DOMAIN: "relay.test",
    TICKET_SECRET: "test-secret",
    DIRECTORY: namespace(() => Response.json({ workspaceId: "user:u1" })),
    WORKSPACE: namespace((path) =>
      path === "/internal/verify-share"
        ? new Response("{}", { status: state.shareValid ? 200 : 403 })
        : Response.json({ key: state.sha256, sha256: state.sha256, size: BODY.length, contentType: "text/javascript" }),
    ),
    BLOBS: {
      get: async (_key: string, options?: { range: Headers }) => {
        state.r2Reads++;
        const [, start, end] = /^bytes=(\d+)-(\d*)$/.exec(options?.range.get("range") ?? "") ?? [];
        if (!start) return { body: BODY, size: BODY.length };
        const offset = Number(start);
        if (offset >= BODY.length) throw new Error("get: The requested range is not satisfiable (10039)");
        const body = BODY.slice(offset, end ? Number(end) + 1 : undefined);
        return { body, size: BODY.length, range: { offset, length: body.length } };
      },
    },
  } as unknown as Env;
  const cookie = (claims: object) =>
    signToken({ host: HOST, app: "demo", exp: Math.floor(Date.now() / 1000) + 60, ...claims }, "test-secret");
  const owner = await cookie({ kind: "owner" });
  const share = await cookie({ kind: "share", tokenHash: "hash" });
  const get = (headers: Record<string, string>, token: string | null = owner) =>
    worker.fetch(
      new Request(`https://${HOST}/app.js`, { headers: { ...(token && { cookie: `__Host-slipway=${token}` }), ...headers } }),
      env,
    );
  return { state, share, get };
}

test("a preview file is not resent when any If-None-Match tag matches, weak or strong", async () => {
  const { state, get } = await preview();
  for (const tag of [`"${OLD}"`, `W/"${OLD}"`, `"other", W/"${OLD}"`, `W/"other",W/"${OLD}"`, "*"]) {
    const res = await get({ "if-none-match": tag });
    assert.equal(res.status, 304, tag);
    assert.equal(res.headers.get("etag"), `"${OLD}"`);
    assert.equal(await res.text(), "");
  }
  assert.equal(state.r2Reads, 0);

  for (const tag of [`"${NEW}"`, `W/"${NEW}"`, OLD, `w/"${OLD}"`, ""]) {
    const res = await get({ "if-none-match": tag });
    assert.equal(res.status, 200, tag);
    assert.equal(await res.text(), BODY);
  }
});

test("a new release or rollback is sent in full to a browser holding the other version's tag", async () => {
  const { state, get } = await preview();
  for (const [current, held] of [[NEW, OLD], [OLD, NEW]]) {
    state.sha256 = current;
    const res = await get({ "if-none-match": `W/"${held}"` });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("etag"), `"${current}"`);
    assert.equal(await res.text(), BODY);
  }
});

test("a matching tag never gets past the access check", async () => {
  const { state, share, get } = await preview();
  for (const tag of [`"${OLD}"`, `W/"${OLD}"`, "*"]) {
    state.shareValid = true;
    assert.equal((await get({ "if-none-match": tag }, share)).status, 304);
    state.shareValid = false;
    assert.equal((await get({ "if-none-match": tag }, share)).status, 401);
    assert.equal((await get({ "if-none-match": tag }, null)).status, 401);
  }
});

test("a range starting past the end of a preview file is 416, others still work", async () => {
  const { state, share, get } = await preview();
  for (const range of ["bytes=10-", "bytes=200-300"]) {
    const res = await get({ range });
    assert.equal(res.status, 416, range);
    assert.equal(res.headers.get("content-range"), "bytes */10");
  }
  assert.equal(state.r2Reads, 0);

  const last = await get({ range: "bytes=9-" });
  assert.equal(last.status, 206);
  assert.equal(last.headers.get("content-range"), "bytes 9-9/10");
  assert.equal(await last.text(), "9");

  state.shareValid = false;
  assert.equal((await get({ range: "bytes=10-" }, share)).status, 401);
});
