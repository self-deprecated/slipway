import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { LARGE_FILE_BYTES } from "../src/etag.ts";
import { useServer } from "./helpers.ts";

// Random deploys, rollbacks and edits on disk, all with colliding sizes and times. A browser that
// remembers everything it ever got asks again, and each answer must stand for the bytes on disk.
// ETAG_SEED=<n> tries other sequences, ETAG_STEPS=<n> longer ones.
const s = useServer();
const SEED = Number(process.env.ETAG_SEED ?? 1);
const STEPS = Number(process.env.ETAG_STEPS ?? 16);
const TIMES = [1_700_000_000, 1_700_000_100, 1_699_999_900];
const FILES = ["index.html", "a.js", "page.html", "sub/b.js", "sub2/b.js", "big.bin"];
const URLS = ["/", "/a.js", "/page", "/sub/b.js", "/sub2/b.js", "/big.bin", "/elsewhere"];

type Seen = { etag: string; modified: string; body: Buffer };

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// Each on a new connection: a kept one may be closed by the server just as it is used again.
function request(host: string, url: string, headers: Record<string, string> = {}, method = "GET", body?: Buffer) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const options = { host: "127.0.0.1", port: s.port, path: url, method, headers: { host, accept: "text/html", ...headers }, agent: false };
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c)).on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject).end(body);
  });
}

async function browse(app: string, seed: number, counts: Record<string, number>, withLarge: boolean) {
  const files = withLarge ? FILES : FILES.filter((file) => file !== "big.bin");
  const urls = withLarge ? URLS : URLS.filter((url) => url !== "/big.bin");
  const rand = random(seed);
  const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)];
  const token = (await readFile(path.join(s.env.SLIPWAY_HOME!, "token"), "utf8")).trim();
  const appDir = path.join(s.env.SLIPWAY_HOME!, "apps", app);
  const live = () => realpath(path.join(appDir, "current"));
  const host = `${app}.localhost`;
  const seen = new Map<string, Seen[]>(urls.map((url) => [url, []]));
  const log: string[] = [];
  const content = (file: string) => pick(["x", "y", "z"]).repeat(file === "big.bin" ? LARGE_FILE_BYTES + 1 : 9);

  const api = (method: string, urlPath: string, body?: Buffer) => request("localhost", urlPath, { authorization: `Bearer ${token}` }, method, body);
  async function deploy() {
    const dir = path.join(s.tmp, "random", app);
    await rm(dir, { recursive: true, force: true });
    const mtime = pick(TIMES);
    for (const file of files) {
      if (file !== "index.html" && rand() < 0.1) continue;
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content(file));
      await utimes(path.join(dir, file), mtime, mtime);
    }
    const tar = await new Promise<Buffer>((resolve, reject) =>
      execFile("tar", ["-czf", "-", "-C", dir, "."], { encoding: "buffer", maxBuffer: 1e8 }, (err, out) => (err ? reject(err) : resolve(out))),
    );
    return async () => assert.equal((await api("PUT", `/api/apps/${app}`, tar)).status, 200);
  }
  // What is on disk for a URL, found without the server's help.
  async function onDisk(url: string) {
    const p = path.join(await live(), url);
    for (const file of [p, path.join(p, "index.html"), `${p}.html`, path.join(await live(), "index.html")]) {
      if ((await stat(file).catch(() => null))?.isFile()) return readFile(file);
    }
    throw new Error(`nothing for ${url}`);
  }
  function remember(url: string, res: { headers: http.IncomingHttpHeaders; body: Buffer }) {
    const got = { etag: res.headers.etag!, modified: res.headers["last-modified"]!, body: res.body };
    const list = seen.get(url)!;
    for (const old of list) if (old.etag === got.etag) assert.ok(old.body.equals(got.body), `one tag, two contents: ${url} ${got.etag}`);
    if (!list.some((old) => old.etag === got.etag && old.modified === got.modified)) list.push(got);
  }

  const steps: Record<string, () => Promise<unknown>> = {
    async deploy() {
      const send = await deploy();
      const before = new Map(await Promise.all(urls.map(async (url) => [url, await onDisk(url)] as const)));
      // Requests around the moment it goes live may get either release, but never a mix.
      const done = send();
      const during = await Promise.all([...urls, ...urls, ...urls].map(async (url) => [url, await request(host, url)] as const));
      await done;
      for (const [url, res] of during) {
        assert.ok([before.get(url)!, await onDisk(url)].some((body) => body.equals(res.body)), `during a deploy: ${url}`);
        remember(url, res);
      }
    },
    // Two releases within the same second or two, then back to the first.
    async deployTwice() {
      const [first, second] = [await deploy(), await deploy()];
      await first();
      const id = path.basename(await live());
      await second();
      await steps.wait();
      await checkAll();
      assert.equal((await api("POST", `/api/apps/${app}/rollback?release=${id}`)).status, 200);
      await steps.wait();
    },
    async rollback() {
      const to = pick(await readdir(path.join(appDir, "releases")));
      assert.equal((await api("POST", `/api/apps/${app}/rollback?release=${to}`)).status, 200);
    },
    // The same size, and the time put back.
    async edit() {
      const file = path.join(await live(), pick(files));
      const old = await stat(file).catch(() => null);
      if (!old) return;
      await writeFile(file, content(path.basename(file)));
      await utimes(file, old.atime, old.mtime);
    },
    async replace() {
      const file = path.join(await live(), pick(files));
      const old = await stat(file).catch(() => null);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(`${file}.new`, content(path.basename(file)));
      if (old) await utimes(`${file}.new`, old.atime, old.mtime);
      await rename(`${file}.new`, file);
    },
    // Files that move with their directory keep all of their own times.
    async swapDirectories() {
      const root = await live();
      const move = (a: string, b: string) => rename(path.join(root, a), path.join(root, b)).catch(() => {});
      await move("sub", "tmp");
      await move("sub2", "sub");
      await move("tmp", "sub2");
    },
    async remove() {
      await rm(path.join(await live(), pick(files.slice(1))), { force: true });
    },
    wait: () => new Promise((r) => setTimeout(r, 3100)), // until Last-Modified is final and hashes are remembered
  };

  async function check(url: string) {
    // Mostly recent ones: they are the likeliest to be mistaken for what is there now.
    const recent = seen.get(url)!.slice(rand() < 0.7 ? -3 : 0);
    const [a, b] = [pick(recent), pick(recent)];
    const mode = a ? pick(["etag", "etag", "weak", "list", "since", "since", "since", "both", "if-range", "if-range-date", "none"]) : "none";
    const range = { range: "bytes=2-5" };
    const headers: Record<string, string> = {
      etag: { "if-none-match": a?.etag },
      weak: { "if-none-match": `W/${a?.etag.replace(/^W\//, "")}` },
      list: { "if-none-match": `"other", ${a?.etag}, ${b?.etag}` },
      since: { "if-modified-since": a?.modified },
      both: { "if-none-match": a?.etag, "if-modified-since": b?.modified },
      "if-range": { ...range, "if-range": a?.etag },
      "if-range-date": { ...range, "if-range": a?.modified },
      none: {},
    }[mode] as Record<string, string>;
    const [disk, res] = await Promise.all([onDisk(url), request(host, url, headers)]);
    const what = `${url} ${mode} ${JSON.stringify(headers)}`;
    const same = a?.body.equals(disk);
    counts[`${mode} ${res.status}`] = (counts[`${mode} ${res.status}`] ?? 0) + 1;
    if (res.status === 304) {
      // The browser shows what it kept, so that must be what is on disk.
      assert.ok(mode === "list" ? same || b.body.equals(disk) : same, `wrong 304: ${what}`);
      assert.equal(res.body.length, 0);
    } else if (res.status === 206) {
      assert.ok(mode === "if-range" && same, `a range of another version: ${what}`);
      assert.ok(res.body.equals(disk.subarray(2, 6)), what);
    } else {
      assert.equal(res.status, 200, what);
      assert.ok(res.body.equals(disk), `old bytes: ${what}`);
      // A large file edited since its deploy has no hash, only a tag for that version.
      const hashed = [a?.etag, res.headers.etag].every((tag) => tag && !tag.includes('"v.'));
      if (["etag", "weak", "both"].includes(mode)) assert.ok(!same || !hashed, `sent again for nothing: ${what}`);
      remember(url, res);
    }
  }

  // Twice, so that the second round asks about what the first one got.
  async function checkAll() {
    for (let round = 0; round < 2; round++) await Promise.all([...urls, ...urls].map(check));
  }

  try {
    await (await deploy())();
    for (let i = 0; i < STEPS; i++) {
      const step = pick(["deploy", "deployTwice", "rollback", "rollback", "edit", "edit", "replace", "swapDirectories", "remove", "wait", "wait"]);
      log.push(step);
      await steps[step]();
      await checkAll();
    }
  } catch (err) {
    throw new Error(`seed ${SEED}, ${app}, after ${log.join(", ")}`, { cause: err });
  }
}

test("random deploys, rollbacks and edits never leave a browser with old bytes", async () => {
  const counts: Record<string, number> = {};
  const apps = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => browse(`random-${i}`, SEED * 1000 + i, counts, i === 0)));
  for (const result of apps) if (result.status === "rejected") throw result.reason;
  // The answers this is about did come up.
  for (const kind of ["etag 304", "etag 200", "since 304", "since 200", "if-range 206", "if-range 200"]) assert.ok(counts[kind], kind);
  if (process.env.ETAG_SEED) console.log(JSON.stringify(counts));
});
