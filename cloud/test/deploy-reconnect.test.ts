import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { badProxy, type Fate } from "../../test/bad-proxy.ts";

const testDir = fileURLToPath(new URL(".", import.meta.url));
// The production Durable Object, SQLite and R2, and the CLI, with a bad connection between them.
const bundle = buildSync({
  stdin: { resolveDir: testDir, contents: `
    export { WorkspaceDO } from "../src/workspace-do.ts";
    export default { fetch(req, env) {
      const headers = new Headers(req.headers);
      headers.set("x-slipway-caller", JSON.stringify({ workspaceId: "test", workspaceSlug: "abcd", id: "agent", name: "agent", owner: true }));
      return env.WORKSPACE.getByName("test").fetch(new Request(req, { headers }));
    }};
  ` },
  bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
});
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-01-01",
  durableObjects: { WORKSPACE: { className: "WorkspaceDO", useSQLite: true } },
  r2Buckets: ["BLOBS"], bindings: { API_DOMAIN: "example.com", PREVIEW_DOMAIN: "example.test" },
}));
const dir = mkdtempSync(join(tmpdir(), "slipway-reconnect-"));
let origin = "";
const proxies: Awaited<ReturnType<typeof badProxy>>[] = [];
before(async () => void (origin = (await mf.ready).origin));
after(async () => {
  for (const p of proxies) p.close();
  await mf.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const post = async (path: string, method: string, body?: BodyInit) => (await (await mf.dispatchFetch(`http://localhost/api/${path}`, { method, body: body as string })).json()) as any;
const releases = (app: string): Promise<{ id: string; message?: string }[]> => post(`apps/${app}/releases`, "GET");

/** Deploys through a connection of its own. */
async function deploy(app: string, message: string, fate: (request: string) => Fate = () => undefined) {
  const site = join(dir, app);
  mkdirSync(site, { recursive: true });
  for (let i = 0; i < 12; i++) writeFileSync(join(site, i ? `page-${i}.html` : "index.html"), `<p>${app} ${message} ${i}</p>`);
  const proxy = await badProxy(() => origin);
  proxies.push(proxy);
  proxy.fate = fate;
  const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, SLIPWAY_HOME: dir, SLIPWAY_CLOUD_URL: proxy.url, SLIPWAY_TOKEN: "agent" };
  const ran = await new Promise<{ code: number; out: any; err: string }>((resolve) =>
    execFile(process.execPath, [join(testDir, "../../src/cli.ts"), "deploy", site, "--name", app, "-m", message, "--json"], { env }, (err, out, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, out: out && JSON.parse(out), err: stderr }),
    ),
  );
  return { ...ran, seen: (match: RegExp) => proxy.seen.filter((r) => match.test(r)).length };
}
/** The first request that matches meets this fate; the rest get through. */
const once = (match: RegExp, fate: Fate, meanwhile = () => {}) => {
  let left = 1;
  return (request: string) => (match.test(request) && left-- > 0 ? (meanwhile(), fate) : undefined);
};
const RELEASE = /^POST .*\/releases$/;

test("a deploy outlives a connection dropped at any step, and makes one release", async () => {
  const steps = { check: /\/manifest$/, list: /^GET .*\/releases$/, upload: /^PUT \/api\/blobs/, release: RELEASE };
  for (const fate of ["dropped", "lost", 503] as const) {
    await Promise.all(
      Object.entries(steps).map(async ([step, match]) => {
        const app = `${step}-${fate}`;
        const { code, out, err, seen } = await deploy(app, "First", once(match, fate));
        assert.equal(code, 0, `${app}: ${err}`);
        const made = await releases(app);
        assert.deepEqual([made.length, out.release, out.name, out.kind], [1, made[0]!.id, app, "static"], app);
        assert.match(out.url, new RegExp(app));
        assert.ok(out.expiresAt, app);
        assert.equal(seen(RELEASE), step === "release" && fate !== "lost" ? 2 : 1, app);
      }),
    );
  }
});

test("a release someone else made meanwhile isn't taken for this deploy's", async () => {
  await deploy("shared", "Mine");
  const sha256 = "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"; // of "x"
  await post(`blobs/${sha256}`, "PUT", "x");
  let theirs: Promise<unknown> | undefined;
  const { code, out, err } = await deploy("shared", "Mine too", once(RELEASE, "dropped", () => {
    theirs = post("apps/shared/releases", "POST", JSON.stringify({ files: [{ path: "/index.html", sha256, size: 1 }], meta: { message: "Theirs" } }));
  }));
  await theirs;
  assert.equal(code, 0, err);
  const made = await releases("shared");
  assert.deepEqual(made.map((r) => r.message), ["Mine too", "Theirs", "Mine"]);
  assert.equal(made[0]!.id, out.release);
});

test("a refusal ends the deploy at once", async () => {
  const { code, seen } = await deploy("refused", "No", (r) => (r.startsWith("PUT") ? 400 : undefined));
  assert.equal(code, 1);
  assert.ok(seen(/^PUT/) <= 6);
  assert.equal(seen(RELEASE), 0);
});
