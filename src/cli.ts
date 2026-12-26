#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { config, configFile } from "./config.ts";
import { connect, destinations } from "./connect.ts";
import { detect, type Plan, readManifest } from "./detect.ts";

const USAGE = `slipway — publish previews and reviews to Slipway Cloud or a self-hosted server

Usage:
  slipway deploy [dir] [--name <name>] [--start "<cmd>"] [-m "<message>"] [--agent <name>]
                 [--look-at </path>] [--preview] [--ttl <30m|2h|7d>] [--json]
      Upload <dir> (default: .). From a project root, the build output decides what goes up:
      dist/, build/, out/ or _site/ with an index.html as a static site (SPA fallback to
      index.html); a SvelteKit adapter-node, Next standalone, Nuxt, React Router or Astro node
      build as a server; otherwise a start script runs as \`npm start\`. A directory with an
      index.html and no package.json, Gemfile or _config.yml is already a build (slipway deploy
      dist) and goes up as it is, page folders named build/ or out/ included. Build first. The name
      comes from --name, slipway.json's "name", or the directory. The release records the git
      commit, -m, the agent (--agent, $SLIPWAY_AGENT, or detected) and --look-at, the page the
      notification and the iPhone app open. --preview deploys as
      <name>--<git branch> and expires in 7d; --ttl removes any app after that long (a redeploy
      with a TTL extends it).
      With --start (or a slipway.json {"start": "..."} in the dir), the command is run with
      $PORT, $HOST and $DATA_DIR set, and requests are proxied to it. A new release must listen
      (and answer slipway.json's "healthPath", default /, below 500) before it replaces the old one.
      .git, node_modules, .env*, *.pem, *.key and build caches are skipped; add patterns to .slipwayignore.
  slipway detect [dir] [--json]  Show what deploy would upload and run
  slipway pin <name> [--json]    Keep an app that would expire
  slipway feedback <name> [--wait [--timeout 30m]] [--images <dir>] [--json]
                                 Notes the reviewer sent from the iPhone app: the page, the element
                                 (selector and text) and what should change, with screenshots
                                 (saved under --images, default a temp dir). --wait waits until
                                 they send some (exit 1 if --timeout passes first)
  slipway feedback <name> done <id>...
                                 Mark the notes you handled (feedback lists their ids)
  slipway connect [--once]       Deliver Cloud replies to this machine through Switchyard
  slipway sessions <agent> [--json]
                                 List local review destinations for claude, codex, copilot, gemini,
                                 cursor, opencode, pi, antigravity, vscode or t3. Use --thread agent:session or a T3 thread id.
  slipway yaynay push --file cards.json [--thread <id>] [--json]
                                 Put steering questions in front of the owner: cards.json is an array of
                                 {batch, channel, stage, question (<=140 chars), kind, title, hook, details,
                                 media, url, options, ref, thread}; media paths are relative to the file
                                 (1-4 images or one video of at most 60 s). One notification per batch.
                                 Answers go to the thread as one Markdown summary per batch
  slipway yaynay push --question "..." [--channel <c>] [--stage <s>] [--batch <b>] [--title ..]
                      [--hook ..] [--details ..] [--image <file>]... [--video <file>] [--url <url>]
                      [--app <name>] [--path </path>] [--options "A|B|C"] [--ref <id>] [--thread <id>]
                                 The same for one card
  slipway yaynay wait <batch> [--timeout 30m] [--json]
                                 Wait until the batch is answered, or the owner pauses 20 s with new
                                 answers (or sends them), then print the answers; wait again for the
                                 rest. Exit 1 if --timeout passes first
  slipway yaynay stats [--channel <c>] [--json]
                                 Like rate, yay / (yay + nay), per channel and stage; top nay reasons
  slipway yaynay list | rm <batch> [--json]
                                 Batches and how far they're answered; rm removes one with its media
  slipway copy new <id> --file post.md [--title "..."] [--platform linkedin|x|plain] [--author "Name"]
                   [--image <file>]... [--video <file>] [--summary "..."] [--thread <id>] [--json]
                                 Put a piece of copy (a post, a paragraph) on the owner's Copy page as
                                 revision 1. They mark it up in place (comments, instructions in the text,
                                 their own edits); once they pause, it comes to the thread as one round
  slipway copy revise <id> --file post.md [--summary "..."] [--reasons reasons.json] [--json]
                                 The next revision: the whole text. reasons.json is [{"quote", "why"}]: words
                                 of the new text (or of what was cut) and why, shown on each change
  slipway copy show <id> [--json]
                                 The newest revision, and the owner's markup waiting for you
  slipway copy wait <id> [--timeout 30m] [--json]
                                 Wait until the owner sends markup or approves, then print it (no --thread)
  slipway copy list | rm <id> [--json]
                                 Every piece of copy and where it stands; rm removes one with its media
  slipway list [--json]          List deployed apps
  slipway info <name> [--json]   An app's status, access, expiry and releases
  slipway open <name>            Open the app in a browser (or print its URL)
  slipway qr <name>              Show the app's URL as a QR code, to open it on a phone
  slipway logs <name> [-n 200] [-f]
                                 Show the app's process log; -f keeps following it
  slipway releases <name> [--json]
                                 List an app's releases, newest first
  slipway rollback <name> [release] [--with-data] [--json]
                                 Make the previous (or given) release live again; --with-data also
                                 restores $DATA_DIR as that release left it (snapshotted on each deploy)
  slipway env <name>             List an app's secret names (values are never shown)
  slipway env <name> set [--file .env] [KEY=VALUE...]   (prefer --file: arguments end up in shell history)
  slipway env <name> unset KEY...
                                 Set or remove secret environment variables; the app restarts
  slipway access <name> <tailnet|owners|login[,login...]> [--json]
                                 Who may open the app: the whole tailnet (default), only the owners
                                 (SLIPWAY_OWNERS on the server), or the owners plus these logins
  slipway restart <name>         Restart a process app (it starts again on the next request)
  slipway rm <name>              Delete an app and its data
  slipway token create <name> [--apps <pattern>]
                                 Create a named deploy token (printed once); --apps limits it to
                                 matching app names, e.g. preview-*. Owner token only.
  slipway token list | revoke <name> [--json]
  slipway pair [--json]          Show a code (and QR code) that adds someone signed in to the iPhone
                                 app as an owner of this server; single use, valid 10 minutes.
                                 Owner token only
  slipway people [rm <id>] [--json]
                                 Who has paired the app with this server; rm removes one
  slipway share <name> [--ttl 7d] [--revoke <id>] [--json]
                                 Create, list or revoke an expiring view-only share link (Slipway Cloud)
  slipway login [url] [--browser]
                                 Sign in to Slipway Cloud (browser flow) or save a self-hosted server URL and token
  slipway doctor                 Check the server is reachable, the token works and versions match
  slipway serve                  Run the server
  slipway relay                  Run the push relay the iPhone app's notifications go through
                                 (for the app's publisher: it needs the APNs key)

Environment:
  SLIPWAY_URL    API base (default ${config.cloudUrl})
  SLIPWAY_TOKEN  Deploy token (default: saved login)
  SLIPWAY_DOMAIN Server only: base domain for app hostnames (default localhost)
`;

// Never uploaded: VCS data, installed dependencies, secrets and build caches.
// Patterns match at any depth; a .slipwayignore in the deployed dir adds more (tar patterns, one per line).
const DEFAULT_EXCLUDES = ["./.git", "./node_modules", ".env", ".env.*", "*.pem", "*.key", ".next/cache", ".svelte-kit"];

const GENERIC_DIRS = new Set(["dist", "build", "out", "public", "site", "_site", "www"]);

function token(): string {
  if (process.env.SLIPWAY_TOKEN) return process.env.SLIPWAY_TOKEN;
  if (config.savedToken) return config.savedToken;
  const file = path.join(config.home, "token");
  if (!config.cloud && config.apiUrl === config.localUrl && existsSync(file)) return readFileSync(file, "utf8").trim();
  fail(`no token for ${config.apiUrl}. Run slipway login for Cloud or set SLIPWAY_URL and SLIPWAY_TOKEN.`);
}

function fail(msg: string): never {
  console.error(`slipway: ${msg}`);
  process.exit(1);
}

type Init = { body?: Buffer; headers?: Record<string, string>; signal?: AbortSignal };

async function api(method: string, route: string, init: Init = {}) {
  return (await call(method, route, init)).text();
}

async function call(method: string, route: string, init: Init = {}) {
  let res: Response;
  try {
    res = await send(method, route, init);
  } catch (err) {
    fail(unreachable(err));
  }
  return res.ok ? res : refused(res);
}

const send = (method: string, route: string, init: Init) =>
  fetch(new URL(route, config.apiUrl), {
    method,
    body: init.body && new Uint8Array(init.body),
    headers: { authorization: `Bearer ${token()}`, ...init.headers },
    signal: init.signal,
  });

const unreachable = (err: unknown) => `cannot reach ${config.apiUrl} (${(err as Error).cause ?? err}). Check your connection.`;

async function refused(res: Response): Promise<never> {
  let msg = await res.text().catch(() => "");
  try {
    msg = JSON.parse(msg).error;
  } catch {}
  fail(`${res.status}: ${msg}`);
}

// The connection dropped before the whole answer came, or a proxy says the server is away. What was asked may
// have been done all the same.
class Unanswered extends Error {}
const AWAY = [502, 503, 504, 520, 521, 522, 523, 524];

/** The body of the answer. Throws Unanswered for the caller to try again; fails for anything trying again won't change. */
async function ask(method: string, route: string, init: Init = {}, otherwise?: { status: number; body: string }) {
  token(); // without one, fail before a try is made of it
  try {
    const res = await send(method, route, init);
    if (AWAY.includes(res.status)) throw new Unanswered(`${res.status} from ${config.apiUrl}`);
    if (res.status === otherwise?.status) return otherwise.body;
    return res.ok ? await res.text() : await refused(res);
  } catch (err) {
    throw err instanceof Unanswered ? err : new Unanswered(unreachable(err));
  }
}

/** Half a second, then twice as long each time up to 30 s, and never quite when every other client does. */
const backOff = (tries: number) => Math.min(30_000, 500 * 2 ** (tries - 1)) * (0.75 + Math.random() / 2);
const TRIES = 6; // for a request someone is watching: about 15 s

/** For requests that do no harm twice. */
async function persist(...args: Parameters<typeof ask>) {
  for (let tries = 1; ; tries++) {
    try {
      return await ask(...args);
    } catch (err) {
      if (tries === TRIES) fail((err as Error).message);
      await sleep(backOff(tries));
    }
  }
}

/**
 * Asks again until `done`, or until --timeout has passed: in rounds of 4 minutes, within fetch's 5-minute limit for
 * response headers. A dropped connection or a server that restarts doesn't end the wait. `done` hears of one, as the
 * reply that got lost may have been the one waited for. The server answers a request it already read that for only at the
 * end of a round, so the first after a drop is short, and so are those of the next minute: Cloud may still be
 * working on the request that was cut off.
 */
async function waitUntil(first: any, timeout: string | undefined, route: (seconds: number) => string, done: (reply: any, dropped: boolean) => boolean) {
  const deadline = Date.now() + (timeout ? parseDuration(timeout, "--timeout") : Infinity) * 1000;
  let reply = first;
  let dropped = 0; // when, last
  let tries = 0;
  while (!done(reply, dropped > 0) && Date.now() < deadline) {
    const round = tries ? 1 : Date.now() - dropped < 60_000 ? 5 : 240;
    const seconds = Math.max(1, Math.min(round, Math.ceil((deadline - Date.now()) / 1000)));
    const asked = Date.now();
    try {
      // The signal is for a connection that died without a word, as when a laptop slept.
      reply = JSON.parse(await ask("GET", route(seconds), { signal: AbortSignal.timeout((seconds + 30) * 1000) }));
      if (tries) console.error("slipway: connected again");
      tries = 0;
    } catch (err) {
      if (!(err instanceof Unanswered)) throw err;
      dropped = Date.now();
      if (dropped - asked > 60_000) tries = 0; // it was connected until now
      if (!tries++) console.error(`slipway: ${err.message} Still waiting; trying again until it's back.`);
      const pause = backOff(tries);
      if (Date.now() + pause >= deadline) fail(err.message);
      await sleep(pause);
    }
  }
  return reply;
}

function defaultName(dir: string): string {
  const abs = path.resolve(dir);
  const base = GENERIC_DIRS.has(path.basename(abs)) ? path.basename(path.dirname(abs)) : path.basename(abs);
  return base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

// Collects static files for manifest-based deploy (Slipway Cloud), respecting DEFAULT_EXCLUDES and .slipwayignore.
function collectStaticFiles(rootDir: string, ignoreFile?: string): { path: string; abs: string; sha256: string; size: number }[] {
  const ignorePatterns: string[] = [];
  const ig = ignoreFile ?? path.join(rootDir, ".slipwayignore");
  if (existsSync(ig)) {
    for (const line of readFileSync(ig, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) ignorePatterns.push(trimmed.replace(/^\.\//, "").replace(/\/$/, ""));
    }
  }
  const globToRe = (pat: string) =>
    new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
  const ignoreRes = ignorePatterns.map((p) => ({ raw: p, re: globToRe(p) }));
  const skip = (rel: string, name: string) => {
    if (name === ".git" || name === "node_modules" || name === ".svelte-kit") return true;
    if (rel === ".next/cache" || rel.startsWith(".next/cache/")) return true;
    if (name === ".env" || name.startsWith(".env.") || name.endsWith(".pem") || name.endsWith(".key")) return true;
    for (const p of ignoreRes) {
      if (p.re.test(rel) || p.re.test(name)) return true;
    }
    return false;
  };
  const files: { path: string; abs: string; sha256: string; size: number }[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir)) {
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (skip(rel, entry)) continue;
      const abs = path.join(dir, entry);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue; // never follow symlinks outside the build
      if (st.isDirectory()) walk(abs, rel);
      else if (st.isFile()) {
        const data = readFileSync(abs);
        const sha256 = createHash("sha256").update(data).digest("hex");
        files.push({ path: `/${rel}`, abs, sha256, size: data.length });
      }
    }
  };
  walk(rootDir, "");
  return files;
}

async function deployManifest(
  name: string,
  dir: string,
  meta: Record<string, unknown>,
  ttlSeconds: number | undefined,
  ignoreFile: string,
) {
  const files = collectStaticFiles(dir, ignoreFile);
  if (!files.length) fail(`no files to deploy in ${dir}`);
  const manifest = files.map(({ path: p, sha256, size }) => ({ path: p, sha256, size }));
  const release = { body: Buffer.from(JSON.stringify({ files: manifest, meta, ttl: ttlSeconds })), headers: { "content-type": "application/json" } };
  const releases = async (): Promise<(Record<string, unknown> & { id: string })[]> =>
    JSON.parse(await persist("GET", `${appRoute(name)}/releases`, {}, { status: 404, body: "[]" })); // a new app
  const [earlier, check] = await Promise.all([
    releases().then((all) => new Set(all.map((r) => r.id))),
    persist("POST", `${appRoute(name)}/manifest`, release).then((text) => JSON.parse(text) as { missing: string[] }),
  ]);
  const byHash = new Map(files.map((f) => [f.sha256, f]));
  const missing = [...new Set(check.missing)];
  // Upload missing blobs with bounded concurrency (6 at a time).
  for (let i = 0; i < missing.length; i += 6) {
    await Promise.all(
      missing.slice(i, i + 6).map(async (sha) => {
        const f = byHash.get(sha);
        if (!f) return;
        await persist("PUT", `/api/blobs/${sha}`, {
          body: readFileSync(f.abs),
          headers: { "content-type": "application/octet-stream" },
        });
      }),
    );
  }
  // Not to be done twice: when no answer comes, look for the release before asking for it again.
  for (let tries = 1; ; tries++) {
    try {
      return JSON.parse(await ask("POST", `${appRoute(name)}/releases`, release));
    } catch (err) {
      if (!(err instanceof Unanswered)) throw err;
      if (tries === TRIES) fail(err.message);
      await sleep(backOff(tries));
      const ours = (r: Record<string, unknown>) => ["sha", "branch", "subject", "message", "agent"].every((k) => (r[k] ?? "") === String(meta[k] ?? "").trim());
      const made = (await releases()).find((r) => !earlier.has(r.id) && ours(r));
      const app = made && JSON.parse(await persist("GET", "/api/apps")).find((a: { name: string }) => a.name === name);
      if (app) return { name, url: app.url, kind: "static", release: made.id, expiresAt: app.expiresAt };
    }
  }
}

// `ignoreFile`: the project's .slipwayignore (which stays behind when a build is staged).
// `nodeModules`: upload node_modules too, for builds that bundle their dependencies.
function tarball(dir: string, opts: { ignoreFile?: string; nodeModules?: boolean } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ignoreFile = opts.ignoreFile ?? path.join(dir, ".slipwayignore");
    const excludes = DEFAULT_EXCLUDES.filter((p) => !(opts.nodeModules && p === "./node_modules"));
    const args = excludes.map((p) => `--exclude=${p}`);
    if (existsSync(ignoreFile)) args.push(`--exclude-from=${ignoreFile}`);
    const tar = spawn("tar", ["-czf", "-", ...args, "-C", dir, "."], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    tar.stdout.on("data", (c) => chunks.push(c));
    tar.stderr.on("data", (c) => (err += c));
    tar.on("error", reject);
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar failed: ${err}`))));
  });
}

// One line from stdin; on a terminal, without echoing it.
async function readSecretLine(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    return text.split("\n")[0];
  }
  process.stderr.write(prompt);
  process.stdin.setRawMode(true);
  let line = "";
  for await (const chunk of process.stdin) {
    for (const ch of String(chunk)) {
      if (ch === "\r" || ch === "\n") {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stderr.write("\n");
        return line;
      }
      if (ch === "\u0003") process.exit(130); // Ctrl-C
      line = ch === "\u007f" ? line.slice(0, -1) : line + ch;
    }
  }
  return line;
}

// The commit a deploy comes from, if the directory is in a git (or colocated jj) repository.
function gitInfo(dir: string) {
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  const sha = git("rev-parse", "--short=7", "HEAD");
  if (!sha) return {};
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  return {
    sha,
    branch: branch === "HEAD" ? jjBookmark(dir) : branch,
    dirty: !!git("status", "--porcelain"), // anywhere in the repository, not just the deployed dir
    subject: git("log", "-1", "--format=%s"),
  };
}

// In a jj repository git's HEAD is detached; the nearest bookmark names the work instead.
function jjBookmark(dir: string): string | undefined {
  const template = 'local_bookmarks.map(|b| b.name()).join(" ")';
  const args = ["--ignore-working-copy", "log", "--no-graph", "-r", "latest(::@ & bookmarks())", "-T", template];
  const r = spawnSync("jj", args, { cwd: dir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim().split(/\s+/)[0] || undefined : undefined;
}

// Coding agents announce themselves in their environment.
const agentFromEnv = () =>
  process.env.CLAUDECODE ? "claude-code" : process.env.CODEX_SANDBOX || process.env.CODEX_SANDBOX_NETWORK_DISABLED ? "codex" : undefined;

// "<app>--<branch>", kept to a valid 63-character hostname label.
function previewName(app: string, branch: string) {
  const slug = branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) fail(`cannot make a hostname from branch "${branch}"; pass --name`);
  const name = `${app}--${slug}`;
  if (name.length <= 63) return name;
  const hash = createHash("sha256").update(branch).digest("hex").slice(0, 4);
  return `${name.slice(0, 58).replace(/-+$/, "")}-${hash}`;
}

// "7d", "5h", "40m" until an ISO time.
function until(iso: string) {
  const minutes = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
}

function parseDuration(text: string, flag = "--ttl"): number {
  const match = /^(\d+)([smhd])$/.exec(text);
  if (!match || Number(match[1]) === 0) fail(`${flag} takes a duration like 30m, 2h or 7d, not "${text}"`);
  return Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86_400 }[match[2] as "s" | "m" | "h" | "d"];
}

// On stderr, so what scripts read from stdout stays the same. Older servers don't send `finishing`.
function noteFinishing({ finishing }: { finishing?: { release: string; requests: number } }) {
  if (!finishing) return;
  const requests = `${finishing.requests} open request${finishing.requests === 1 ? "" : "s"}`;
  console.error(`the previous release (${finishing.release}) is finishing ${requests}; until then it can still write to DATA_DIR`);
}

const appRoute = (name: string) => `/api/apps/${encodeURIComponent(name)}`;

async function findApp(name: string) {
  const apps = JSON.parse(await api("GET", "/api/apps"));
  return apps.find((a: { name: string }) => a.name === name) ?? fail(`no app named ${name}; see \`slipway list\``);
}

function parsePairs(pairs: string[]): Record<string, string> {
  return Object.fromEntries(
    pairs.map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 1) fail(`expected KEY=VALUE, got "${pair.slice(0, 20)}…"`); // never echo a whole value
      return [pair.slice(0, eq), pair.slice(eq + 1)];
    }),
  );
}

// KEY=VALUE lines; blank lines, # comments and `export ` are ignored, matching quotes stripped.
function parseDotenv(text: string): Record<string, string> {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  const pairs = parsePairs(lines.map((l) => l.trim().replace(/^export\s+/, "")));
  for (const [k, v] of Object.entries(pairs)) pairs[k] = v.replace(/^(["'])(.*)\1$/, "$2");
  return pairs;
}

// Yay/Nay: steering questions for the owner's phone, answered with a swipe.
async function yaynayCommand(positionals: string[], values: Record<string, any>) {
  const [sub, arg] = positionals;
  const jsonHeaders = { "content-type": "application/json" };
  const batchRoute = (b: string) => `/api/yaynay/batches/${encodeURIComponent(b)}`;
  if (sub === "push") {
    let cards: Record<string, any>[];
    let base: string;
    if (values.file) {
      try {
        cards = JSON.parse(readFileSync(values.file, "utf8"));
      } catch (err) {
        fail(`cannot read ${values.file}: ${(err as Error).message}`);
      }
      if (!Array.isArray(cards)) fail(`${values.file} must hold an array of cards`);
      base = path.dirname(path.resolve(values.file));
    } else {
      if (!values.question) fail("usage: slipway yaynay push --file cards.json | --question \"...\" [--channel ...] (see slipway help)");
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      const labels = values.options ? String(values.options).split("|").map((l: string) => l.trim()).filter(Boolean) : undefined;
      cards = [
        {
          batch: values.batch ?? `${values.channel ?? "general"}-${stamp}`,
          channel: values.channel,
          stage: values.stage,
          question: values.question,
          kind: values.kind,
          title: values.title,
          hook: values.hook,
          details: values.details,
          ref: values.ref,
          media: [...(values.image ?? []), ...(values.video ? [values.video] : [])],
          url: values.url,
          app: values.app,
          path: values.path,
          options: labels?.map((label: string, i: number) => ({ id: String.fromCharCode(97 + i), label })),
        },
      ];
      base = process.cwd();
    }
    const local = config.cloud ? destinations(cards.map(card => card?.thread ?? values.thread), token()) : undefined;
    if (local) cards.forEach((card, i) => { card.thread = local.labels[i]; });
    // Media go up first (card-level and per-option), each once per batch; the cards then name what the server stored.
    const uploaded = new Map<string, string>();
    const uploadMediaList = async (batchName: string, list: unknown, label: string) => {
      if (!Array.isArray(list)) fail(`${label}: media is a list of file paths`);
      return Promise.all(
        list.map(async (given: unknown) => {
          const file = path.resolve(base, String(given));
          if (!existsSync(file) || !statSync(file).isFile()) fail(`${label}: no file ${file}`);
          const key = `${batchName}\0${file}`;
          if (!uploaded.has(key)) {
            const route = `${batchRoute(batchName)}/media`;
            const body = readFileSync(file);
            uploaded.set(key, JSON.parse(await api("POST", route, { body, headers: { "content-type": "application/octet-stream" } })).file);
          }
          return uploaded.get(key);
        }),
      );
    };
    for (const [i, card] of cards.entries()) {
      if (card?.media !== undefined) {
        card.media = await uploadMediaList(String(card.batch), card.media, `card ${i + 1}`);
      }
      if (Array.isArray(card?.options)) {
        for (const [j, opt] of card.options.entries()) {
          if (opt && typeof opt === "object" && opt.media !== undefined) {
            opt.media = await uploadMediaList(String(card.batch), opt.media, `card ${i + 1} option ${j + 1}`);
          }
        }
      }
    }
    const body = Buffer.from(JSON.stringify({ thread: local ? undefined : values.thread, cards }));
    const result = JSON.parse(await api("POST", "/api/yaynay/cards", { body, headers: jsonHeaders }));
    local?.save(result.cards);
    if (values.json) return console.log(JSON.stringify(result, null, 2));
    const batches = [...new Set(result.cards.map((c: { batch: string }) => c.batch))];
    console.log(`pushed ${result.cards.length} card${result.cards.length === 1 ? "" : "s"} to ${batches.join(", ")} → ${config.cloud ? "Yay/Nay in the Slipway app" : result.deck}`);
    console.log(values.thread || cards.some((c) => c.thread) ? "answers go to the thread as they come" : `no --thread: collect the answers with \`slipway yaynay wait ${batches[0]}\``);
    return;
  }
  if (sub === "wait") {
    if (!arg) fail("usage: slipway yaynay wait <batch> [--timeout 30m] [--json]");
    const first = JSON.parse(await api("GET", batchRoute(arg) + "?wait=0"));
    // Answers count as read once the server replies, even if that reply never arrives.
    const read = (batch: any) => batch.list.flatMap((c: any) => (c.verdict?.flushed ? [`${c.id} ${c.verdict.at}`] : []));
    const before = read(first);
    const b = await waitUntil(first, values.timeout, (seconds) => `${batchRoute(arg)}?wait=${seconds}`, (now, dropped) => {
      if (dropped && read(now).some((answer: string) => !before.includes(answer))) now.ready = true;
      return now.ready;
    });
    if (values.json) {
      const { list, summary: _, ...rest } = b;
      const verdicts = list.map((c: any) => ({
        id: c.id,
        ref: c.ref,
        title: c.title,
        channel: c.channel,
        stage: c.stage,
        question: c.question,
        // yay, nay, maybe (skipped), unclear (ask again, more plainly), reply (their own answer, in note), the chosen option's id, or null while unanswered
        verdict: c.verdict ? (c.verdict.verdict === "choice" ? c.verdict.choice : c.verdict.verdict) : null,
        reason: c.verdict?.reason,
        note: c.verdict?.note,
        at: c.verdict?.at,
      }));
      console.log(JSON.stringify({ ...rest, verdicts }, null, 2));
    } else console.log(b.summary);
    if (!b.ready) fail(`${arg}: ${b.answered}/${b.cards} answered when --timeout ${values.timeout} passed`);
    return;
  }
  if (sub === "stats") {
    const stats = JSON.parse(await api("GET", `/api/yaynay/stats${values.channel ? `?channel=${encodeURIComponent(values.channel)}` : ""}`));
    if (values.json) return console.log(JSON.stringify(stats, null, 2));
    if (!stats.length) return console.log("no answers yet");
    const pct = (r: number | null) => (r === null ? "–" : `${Math.round(r * 100)}%`);
    console.log(`${"channel".padEnd(24)} ${"stage".padEnd(11)} ${"yay".padStart(4)} ${"nay".padStart(4)} ${"maybe".padStart(6)} ${"like".padStart(5)}`);
    for (const s of stats) {
      for (const st of s.stages) {
        console.log(`${s.channel.padEnd(24)} ${st.stage.padEnd(11)} ${String(st.yay).padStart(4)} ${String(st.nay).padStart(4)} ${String(st.maybe).padStart(6)} ${pct(st.likeRate).padStart(5)}`);
      }
      const reasons = s.nayReasons.map((r: { reason: string; count: number }) => `${r.reason} ×${r.count}`).join(", ");
      console.log(`${s.channel.padEnd(24)} ${"all".padEnd(11)} ${String(s.yay).padStart(4)} ${String(s.nay).padStart(4)} ${"".padStart(6)} ${pct(s.likeRate).padStart(5)}${reasons ? `   nay: ${reasons}` : ""}`);
    }
    return;
  }
  if (sub === "list" || sub === "ls") {
    const batches = JSON.parse(await api("GET", "/api/yaynay/batches"));
    if (values.json) return console.log(JSON.stringify(batches, null, 2));
    if (!batches.length) return console.log("no batches");
    for (const b of batches) {
      const state = b.finished ? "finished" : b.sent ? "sent" : `${b.answered}/${b.cards}`;
      console.log(`${b.batch.padEnd(36)} ${state.padEnd(9)} ${String(b.yay).padStart(3)} yay ${String(b.nay).padStart(3)} nay  ${b.channels.join(",")}`);
    }
    return;
  }
  if (sub === "rm" && arg) {
    const result = await api("DELETE", batchRoute(arg));
    return console.log(values.json ? result.trim() : `removed ${arg} and its media`);
  }
  fail("usage: slipway yaynay push|wait|stats|list|rm (see slipway help)");
}

// Copy: text the owner marks up in place on the Copy page, and the agent revises.
async function copyCommand(positionals: string[], values: Record<string, any>) {
  const [sub, id] = positionals;
  const jsonHeaders = { "content-type": "application/json" };
  const route = (i: string) => `/api/copy/items/${encodeURIComponent(i)}`;
  const read = (file: string, what: string) => {
    try {
      return readFileSync(file, "utf8");
    } catch (err) {
      fail(`cannot read ${what} ${file}: ${(err as Error).message}`);
    }
  };
  const header = (item: any) => {
    const rev = item.revisions.at(-1);
    const state = item.approved ? `approved (revision ${item.approved.revision})` : item.round ? "with you: the owner's markup waits for a revision" : item.draft ? "the owner is marking it up" : "with the owner";
    return `${item.title} (${item.id}) · ${item.platform} · revision ${rev.n} by ${rev.by === "owner" ? "the owner" : "the agent"} · ${state}`;
  };
  if (sub === "new") {
    if (!id || !values.file) fail('usage: slipway copy new <id> --file post.md [--title "..."] [--platform linkedin|x|plain] (see slipway help)');
    const local = config.cloud ? destinations([values.thread], token()) : undefined;
    const text = read(values.file, "the text in");
    const files = [...(values.image ?? []), ...(values.video ? [values.video] : [])];
    const media = [];
    for (const given of files) {
      const file = path.resolve(given);
      if (!existsSync(file) || !statSync(file).isFile()) fail(`no file ${file}`);
      media.push(JSON.parse(await api("POST", `${route(id)}/media`, { body: readFileSync(file), headers: { "content-type": "application/octet-stream" } })).file);
    }
    const body = { id, text, title: values.title, platform: values.platform, author: values.author, summary: values.summary, thread: local ? local.labels[0] : values.thread, media };
    const item = JSON.parse(await api("POST", "/api/copy/items", { body: Buffer.from(JSON.stringify(body)), headers: jsonHeaders }));
    local?.save([item]);
    if (values.json) return console.log(JSON.stringify(item, null, 2));
    console.log(item.page ? `${item.title} is on the Copy page → ${item.page}` : `${item.title} is in Copy in the Slipway app`);
    console.log(values.thread ? "the owner's markup comes to the thread as rounds" : `no --thread: collect the owner's markup with \`slipway copy wait ${id}\``);
    return;
  }
  if (sub === "revise") {
    if (!id || !values.file) fail('usage: slipway copy revise <id> --file post.md [--summary "..."] [--reasons reasons.json]');
    let reasons: unknown;
    if (values.reasons) {
      try {
        reasons = JSON.parse(read(values.reasons, "reasons"));
      } catch (err) {
        fail(`${values.reasons}: ${(err as Error).message}`);
      }
    }
    const body = { text: read(values.file, "the text in"), summary: values.summary, reasons };
    const item = JSON.parse(await api("POST", `${route(id)}/revisions`, { body: Buffer.from(JSON.stringify(body)), headers: jsonHeaders }));
    if (values.json) return console.log(JSON.stringify(item, null, 2));
    return console.log(`revision ${item.revisions.at(-1).n} of ${id} is on the Copy page; it plays in when the owner looks`);
  }
  if (sub === "show" || sub === "wait") {
    if (!id) fail(`usage: slipway copy ${sub} <id>${sub === "wait" ? " [--timeout 30m]" : ""} [--json]`);
    let item = JSON.parse(await api("GET", route(id)));
    if (sub === "wait") {
      const before = item.delivered?.at;
      item = await waitUntil(item, values.timeout, (seconds) => `${route(id)}?wait=${seconds}`, (now, dropped) => {
        // Read by a request whose reply never arrived. What it said is in the item, if not in the same words.
        if (dropped && !now.read && now.delivered && now.delivered.at !== before) {
          now.read = true;
          now.message ??= `The owner ${now.approved ? `approved revision ${now.approved.revision}; it is final` : "reopened this copy; it is not final any more"}.\n\n${now.revisions.at(-1).text}`;
        }
        return now.read;
      });
    }
    if (values.json) console.log(JSON.stringify(item, null, 2));
    else {
      console.log(header(item));
      if (item.message) console.log(`\n${item.message}`);
      else console.log(`\n${item.revisions.at(-1).text}`);
    }
    if (sub === "wait" && !item.read) fail(`${id}: nothing from the owner when --timeout ${values.timeout} passed`);
    return;
  }
  if (sub === "list" || sub === "ls") {
    const items = JSON.parse(await api("GET", "/api/copy/items"));
    if (values.json) return console.log(JSON.stringify(items, null, 2));
    if (!items.length) return console.log("no copy");
    for (const i of items) {
      const state = i.approved ? "approved" : i.withAgent ? "with agent" : i.drafts ? "marking up" : i.unseen ? "unseen" : "with owner";
      console.log(`${i.id.padEnd(32)} ${i.platform.padEnd(9)} r${String(i.revision).padEnd(3)} ${state.padEnd(11)} ${i.title}`);
    }
    return;
  }
  if (sub === "rm" && id) {
    const result = await api("DELETE", route(id));
    return console.log(values.json ? result.trim() : `removed ${id} and its media`);
  }
  fail("usage: slipway copy new|revise|show|wait|list|rm (see slipway help)");
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      start: { type: "string" },
      json: { type: "boolean" },
      "with-data": { type: "boolean" },
      message: { type: "string", short: "m" },
      agent: { type: "string" },
      preview: { type: "boolean" },
      ttl: { type: "string" },
      file: { type: "string" },
      apps: { type: "string" },
      n: { type: "string", short: "n" },
      follow: { type: "boolean", short: "f" },
      "look-at": { type: "string" },
      images: { type: "string" },
      wait: { type: "boolean" },
      timeout: { type: "string" },
      thread: { type: "string" },
      batch: { type: "string" },
      channel: { type: "string" },
      stage: { type: "string" },
      question: { type: "string" },
      kind: { type: "string" },
      title: { type: "string" },
      hook: { type: "string" },
      details: { type: "string" },
      ref: { type: "string" },
      image: { type: "string", multiple: true },
      video: { type: "string" },
      url: { type: "string" },
      app: { type: "string" },
      path: { type: "string" },
      options: { type: "string" },
      browser: { type: "boolean" },
      once: { type: "boolean" },
      revoke: { type: "string" },
      platform: { type: "string" },
      author: { type: "string" },
      summary: { type: "string" },
      reasons: { type: "string" },
    },
  });

  switch (command) {
    case "serve": {
      const { startServer } = await import("./server.ts");
      await startServer();
      break;
    }
    case "relay": {
      const { startRelay } = await import("./relay.ts");
      await startRelay();
      break;
    }
    case "detect": {
      const dir = positionals[0] ?? ".";
      if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`${dir} is not a directory`);
      const { framework, kind, from, start } = detect(dir);
      const plan = { framework, kind, from, start };
      if (values.json) console.log(JSON.stringify(plan));
      else console.log(kind === "static" ? `${framework}: upload ${path.join(dir, from!)} as a static site` : `${framework}: run \`${start}\``);
      break;
    }
    case "deploy": {
      const dir = positionals[0] ?? ".";
      if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`${dir} is not a directory`);
      const manifest = readManifest(dir);
      let name = values.name ?? manifest.name ?? defaultName(dir);
      if (!name) fail("could not derive an app name; pass --name");
      let ttl = values.ttl;
      if (values.preview) {
        const branch = gitInfo(dir).branch;
        if (!branch) fail("--preview needs a git branch (or jj bookmark) to name the preview after");
        name = previewName(name, branch);
        ttl ??= "7d";
      }
      const ttlSeconds = ttl === undefined ? undefined : parseDuration(ttl);
      // With --start, the directory is uploaded as it is; otherwise the build output decides.
      const plan: Plan = values.start ? { framework: "custom", kind: "process", from: "." } : detect(dir);
      // Bounded here too: the metadata travels in a header (Node allows 16 KiB in all).
      const cap = (v?: string) => v?.trim().slice(0, 200) || undefined;
      const info = gitInfo(dir);
      const meta = {
        ...info,
        subject: cap(info.subject),
        message: cap(values.message),
        agent: cap(values.agent || process.env.SLIPWAY_AGENT || agentFromEnv()),
        path: values["look-at"] && "/" + values["look-at"].trim().replace(/^\/+/, ""),
      };
      let result: any;
      if (config.cloud) {
        if (plan.kind === "process") {
          fail(
            `${plan.framework} is a Node process app (\`${plan.start ?? values.start}\`). Slipway Cloud hosts static builds and mockups; deploy process apps to a self-hosted Slipway server (see docs/self-hosting.md).`,
          );
        }
        result = await deployManifest(name, path.join(dir, plan.from ?? "."), meta, ttlSeconds, path.join(dir, ".slipwayignore"));
      } else {
        let body: Buffer;
        if (plan.stage) {
          const staging = mkdtempSync(path.join(os.tmpdir(), "slipway-stage-"));
          try {
            for (const [src, dest] of plan.stage) {
              if (existsSync(path.join(dir, src))) cpSync(path.join(dir, src), path.join(staging, dest), { recursive: true });
            }
            const { name: _, ...settings } = manifest;
            writeFileSync(path.join(staging, "slipway.json"), JSON.stringify({ ...settings, start: plan.start }, null, 2) + "\n");
            body = await tarball(staging, { ignoreFile: path.join(dir, ".slipwayignore"), nodeModules: plan.nodeModules });
          } finally {
            rmSync(staging, { recursive: true, force: true });
          }
        } else {
          body = await tarball(path.join(dir, plan.from ?? "."), { ignoreFile: path.join(dir, ".slipwayignore") });
        }
        const headers: Record<string, string> = {
          "content-type": "application/gzip",
          "x-slipway-meta": encodeURIComponent(JSON.stringify(meta)),
        };
        if (ttlSeconds) headers["x-slipway-ttl"] = String(ttlSeconds);
        if (values.start) headers["x-slipway-start"] = values.start;
        else if (plan.start && !plan.stage) headers["x-slipway-start"] = plan.start;
        result = JSON.parse(await api("PUT", `/api/apps/${encodeURIComponent(name)}`, { body, headers }));
      }
      const expires = result.expiresAt ? ` (expires in ${until(result.expiresAt)})` : "";
      console.log(values.json ? JSON.stringify(result, null, 2) : `deployed ${result.name} (${result.kind}) → ${result.url}${expires}`);
      if (!values.json) noteFinishing(result);
      break;
    }
    case "pin": {
      if (!positionals[0]) fail("usage: slipway pin <name>");
      const result = await api("POST", `${appRoute(positionals[0])}/pin`);
      console.log(values.json ? result.trim() : `pinned ${positionals[0]}; it no longer expires`);
      break;
    }
    case "feedback": {
      const [name, sub, ...ids] = positionals;
      if (!name || (sub && sub !== "done") || (sub === "done" && !ids.length)) fail("usage: slipway feedback <name> [done <id>...]");
      if (sub === "done") {
        const body = Buffer.from(JSON.stringify({ ids }));
        const result = await api("POST", `${appRoute(name)}/feedback/done`, { body, headers: { "content-type": "application/json" } });
        console.log(values.json ? result.trim() : `marked ${JSON.parse(result).done} notes on ${name} done`);
        break;
      }
      const route = `${appRoute(name)}/feedback?state=sent`;
      let notes = JSON.parse(await api("GET", route));
      if (values.wait) notes = await waitUntil(notes, values.timeout, (seconds) => `${route}&wait=${seconds}`, (now) => now.length > 0);
      if (values.wait && !notes.length) fail(`no notes on ${name} after ${values.timeout}`);
      // Screenshots go to files, so an agent can look at them.
      const dir = values.images ?? path.join(os.tmpdir(), `slipway-feedback-${name}`);
      for (const note of notes.filter((n: { image: boolean }) => n.image)) {
        mkdirSync(dir, { recursive: true });
        const image = Buffer.from(await (await call("GET", `${appRoute(name)}/feedback/${note.id}/image`)).arrayBuffer());
        note.imageFile = path.join(dir, `${note.id}.jpg`);
        writeFileSync(note.imageFile, image);
      }
      if (values.json) console.log(JSON.stringify(notes, null, 2));
      else if (!notes.length) console.log(`no notes on ${name} waiting; drafts appear once the reviewer sends them`);
      else {
        console.log(`${notes.length} note${notes.length === 1 ? "" : "s"} on ${name}:\n`);
        notes.forEach((n: any, i: number) => {
          const where = n.target ? `${n.target.selector}${n.target.text ? ` ("${n.target.text.slice(0, 60)}")` : ""}` : "the whole page";
          console.log(`${i + 1}. [${n.id}] ${n.path}  ${where}`);
          console.log(`   ${n.text.replaceAll("\n", "\n   ")}`);
          if (n.imageFile) console.log(`   screenshot: ${n.imageFile}`);
        });
        console.log(`\nOnce they're dealt with: slipway feedback ${name} done ${notes.map((n: { id: string }) => n.id).join(" ")}`);
      }
      break;
    }
    case "connect": {
      if (!config.cloud) fail("connect requires Slipway Cloud. Run slipway login first.");
      await connect(token(), Boolean(values.once));
      break;
    }
    case "sessions": {
      if (positionals.length !== 1) fail("usage: slipway sessions <agent> [--json]");
      const { sessions } = await import("./agents.ts");
      const items = await sessions(positionals[0]);
      if (values.json) return console.log(JSON.stringify(items, null, 2));
      for (const item of items) {
        const label = [item.status, item.group, item.title].join(" · ").replace(/\p{Cc}/gu, " ");
        console.log(item.id + "  " + label);
      }
      if (!items.length) console.log("No visible sessions.");
      break;
    }
    case "yaynay": {
      await yaynayCommand(positionals, values);
      break;
    }
    case "copy": {
      await copyCommand(positionals, values);
      break;
    }
    case "pair": {
      const pairing = JSON.parse(await api("POST", "/api/pairings"));
      if (values.json) {
        console.log(JSON.stringify(pairing, null, 2));
        break;
      }
      // The Camera app opens the Slipway app from the QR code; the code is for typing it in.
      const qr = spawnSync("qrencode", ["-t", "ansiutf8", pairing.url], { stdio: ["ignore", "inherit", "ignore"] });
      if (qr.error || qr.status !== 0) console.log(pairing.url);
      console.log(`\nScan with the iPhone's camera, or in the Slipway app add ${pairing.server} with code ${pairing.code}.`);
      console.log(`The code works once, until ${new Date(pairing.expiresAt).toLocaleTimeString()}.`);
      break;
    }
    case "people": {
      const [sub, id] = positionals;
      if (sub === "rm" && id) {
        const result = await api("DELETE", `/api/people/${encodeURIComponent(id)}`);
        console.log(values.json ? result.trim() : `removed ${id}; their devices no longer get notifications`);
      } else if (!sub) {
        const people = JSON.parse(await api("GET", "/api/people"));
        if (values.json) console.log(JSON.stringify(people, null, 2));
        else if (!people.length) console.log("nobody has paired the app yet: slipway pair");
        else for (const p of people) console.log(`${p.id.padEnd(34)} ${(p.name ?? "").padEnd(30)} ${p.paired.slice(0, 10)}`);
      } else fail("usage: slipway people [rm <id>]");
      break;
    }
    case "list":
    case "ls": {
      const apps = JSON.parse(await api("GET", "/api/apps"));
      if (values.json) console.log(JSON.stringify(apps, null, 2));
      else if (!apps.length) console.log("no apps deployed");
      else
        for (const a of apps) {
          console.log(`${a.name.padEnd(24)} ${(a.status ?? a.kind).padEnd(8)} ${a.url}${a.expiresAt ? `  expires in ${until(a.expiresAt)}` : ""}`);
        }
      break;
    }
    case "logs": {
      if (!positionals[0]) fail("usage: slipway logs <name>");
      const route = `${appRoute(positionals[0])}/logs?lines=${values.n ?? 200}${values.follow ? "&follow=1" : ""}`;
      for await (const chunk of (await call("GET", route)).body!) process.stdout.write(chunk);
      break;
    }
    case "releases": {
      if (!positionals[0]) fail("usage: slipway releases <name>");
      const releases = JSON.parse(await api("GET", `/api/apps/${encodeURIComponent(positionals[0])}/releases`));
      if (values.json) console.log(JSON.stringify(releases, null, 2));
      else
        for (const r of releases)
          console.log(`${r.current ? "*" : " "} ${r.id}  ${r.created.slice(0, 16).replace("T", " ")}${r.data ? "  data" : ""}`);
      break;
    }
    case "rollback": {
      const [name, release] = positionals;
      if (!name) fail("usage: slipway rollback <name> [release]");
      const query = new URLSearchParams();
      if (release) query.set("release", release);
      if (values["with-data"]) query.set("data", "1");
      const result = JSON.parse(await api("POST", `/api/apps/${encodeURIComponent(name)}/rollback?${query}`));
      console.log(values.json ? JSON.stringify(result, null, 2) : `${name} → ${result.release} (was ${result.previous})`);
      if (!values.json) noteFinishing(result);
      break;
    }
    case "env": {
      const [name, sub, ...args] = positionals;
      if (!name) fail("usage: slipway env <name> [set KEY=VALUE... | unset KEY...]");
      const route = `/api/apps/${encodeURIComponent(name)}/env`;
      let keys: string[];
      if (!sub) keys = JSON.parse(await api("GET", route)).keys;
      else if (sub === "set" || sub === "unset") {
        const change =
          sub === "set"
            ? { set: { ...(values.file ? parseDotenv(readFileSync(values.file, "utf8")) : {}), ...parsePairs(args) } }
            : { unset: args };
        const body = Buffer.from(JSON.stringify(change));
        keys = JSON.parse(await api("PUT", route, { body, headers: { "content-type": "application/json" } })).keys;
      } else fail(`unknown env command "${sub}"; use set or unset`);
      if (values.json) console.log(JSON.stringify(keys, null, 2));
      else console.log(keys.length ? keys.join("\n") : `${name} has no secrets`);
      break;
    }
    case "token": {
      const [sub, tokenName] = positionals;
      if (sub === "create" && tokenName) {
        const body = Buffer.from(JSON.stringify({ name: tokenName, apps: values.apps }));
        const created = JSON.parse(await api("POST", "/api/tokens", { body, headers: { "content-type": "application/json" } }));
        console.error(`created token "${created.name}"${created.apps ? ` for apps matching ${created.apps}` : ""}; it is shown only once:`);
        console.log(created.token);
      } else if (sub === "list" || sub === "ls") {
        const tokens = JSON.parse(await api("GET", "/api/tokens"));
        if (values.json) console.log(JSON.stringify(tokens, null, 2));
        else if (!tokens.length) console.log("no named tokens");
        else for (const t of tokens) console.log(`${t.name.padEnd(24)} ${(t.apps ?? "all apps").padEnd(16)} ${t.created.slice(0, 10)}`);
      } else if (sub === "revoke" && tokenName) {
        const result = await api("DELETE", `/api/tokens/${encodeURIComponent(tokenName)}`);
        console.log(values.json ? result.trim() : `revoked ${tokenName}`);
      } else fail("usage: slipway token create <name> [--apps <pattern>] | list | revoke <name>");
      break;
    }
    case "share": {
      const name = positionals[0];
      if (!name) fail("usage: slipway share <name> [--ttl 7d] [--revoke <id>] [--json]");
      if (values.revoke) {
        const result = await api("DELETE", `${appRoute(name)}/share/${encodeURIComponent(values.revoke)}`);
        console.log(values.json ? result.trim() : `revoked share ${values.revoke} on ${name}`);
        break;
      }
      const ttl = values.ttl ? parseDuration(values.ttl) : 7 * 86_400;
      const result = JSON.parse(
        await api("POST", `${appRoute(name)}/share`, {
          body: Buffer.from(JSON.stringify({ ttl })),
          headers: { "content-type": "application/json" },
        }),
      );
      if (values.json) console.log(JSON.stringify(result, null, 2));
      else console.log(`${result.url}${result.expiresAt ? `  (expires in ${until(result.expiresAt)}, id ${result.id})` : ""}`);
      break;
    }
    case "login": {
      const url = positionals[0] ?? config.cloudUrl;
      if (!/^https?:\/\/[^/]+/.test(url)) fail("usage: slipway login [https://host] [--browser]");
      const { hostname, protocol } = new URL(url);
      if (protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
        console.error(`warning: ${url} is plain http; the token will cross the network unencrypted`);
      }
      const useBrowser = Boolean(values.browser || (!positionals[0] && process.stdin.isTTY));
      if (useBrowser) {
        const startRes = await fetch(new URL("/api/cli-auth/start", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ host: os.hostname() }),
        }).catch((err) => fail(`cannot reach ${url} (${err.cause ?? err})`));
        if (!startRes.ok) fail(`${url} does not support browser login (${startRes.status}); pass a token instead`);
        const { code, secret, verifyUrl } = (await startRes.json()) as { code: string; secret: string; verifyUrl: string };
        console.log(`Open to sign in: ${verifyUrl}`);
        const opener = spawn(process.platform === "darwin" ? "open" : "xdg-open", [verifyUrl], { detached: true, stdio: "ignore" });
        opener.on("error", () => {});
        opener.unref();
        const deadline = Date.now() + 5 * 60_000;
        let auth: { token: string; caller: string; deploy?: "manifest" | "tarball" } | null = null;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 2000));
          const poll = await fetch(new URL(`/api/cli-auth/poll/${encodeURIComponent(code)}`, url), {
            headers: { "x-slipway-poll": secret },
          });
          if (poll.status === 202) continue;
          if (!poll.ok) fail(`login failed (${poll.status}): ${await poll.text()}`);
          auth = (await poll.json()) as { token: string; caller: string; deploy?: "manifest" | "tarball" };
          break;
        }
        if (!auth) fail("login timed out after 5 minutes");
        mkdirSync(path.dirname(configFile), { recursive: true });
        writeFileSync(
          configFile,
          JSON.stringify({ url, token: auth.token, ...(auth.deploy ? { deploy: auth.deploy } : {}) }, null, 2) + "\n",
          { mode: 0o600 },
        );
        console.log(`logged in to ${url} as ${auth.caller} (saved in ${configFile})`);
        break;
      }
      const given = (await readSecretLine("token: ")).trim();
      const res = await fetch(new URL("/api/version", url), { headers: { authorization: `Bearer ${given}` } }).catch(
        (err) => fail(`cannot reach ${url} (${err.cause ?? err})`),
      );
      if (!res.ok) fail(`${url} rejected the token (${res.status})`);
      const { caller, deploy } = (await res.json()) as { caller: string; deploy?: "manifest" | "tarball" };
      mkdirSync(path.dirname(configFile), { recursive: true });
      writeFileSync(
        configFile,
        JSON.stringify({ url, token: given, ...(deploy ? { deploy } : {}) }, null, 2) + "\n",
        { mode: 0o600 },
      );
      console.log(`logged in to ${url} as ${caller} (saved in ${configFile})`);
      break;
    }
    case "doctor": {
      let ok = true;
      const check = (good: boolean, message: string) => {
        console.log(`${good ? "✓" : "✗"} ${message}`);
        ok &&= good;
      };
      const res = await fetch(new URL("/api/version", config.apiUrl), { headers: { authorization: `Bearer ${token()}` } }).catch(
        (err: Error) => err,
      );
      if (res instanceof Error) check(false, `cannot reach ${config.apiUrl} (${res.cause ?? res.message})`);
      else {
        check(true, `${config.apiUrl} reachable`);
        if (!res.ok) check(false, `token rejected (${res.status}); run \`slipway login ${config.apiUrl}\``);
        else {
          const server = await res.json();
          check(true, `token "${server.caller}" valid`);
          const mine = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
          check(server.version === mine, `server ${server.version}${server.version === mine ? "" : `, but this CLI is ${mine}`}`);
        }
      }
      process.exit(ok ? 0 : 1);
      break;
    }
    case "access": {
      const [name, who] = positionals;
      if (!name || !who) fail("usage: slipway access <name> <tailnet|owners|login[,login...]>");
      const access = who === "tailnet" || who === "owners" ? who : who.split(",").map((l) => l.trim());
      const body = Buffer.from(JSON.stringify({ access }));
      const result = await api("PUT", `${appRoute(name)}/access`, { body, headers: { "content-type": "application/json" } });
      if (values.json) console.log(result.trim());
      else console.log(`${name} is open to ${Array.isArray(access) ? `the owners and ${access.join(", ")}` : `the ${access === "tailnet" ? "whole tailnet" : "owners"}`}`);
      break;
    }
    case "restart": {
      if (!positionals[0]) fail("usage: slipway restart <name>");
      const result = await api("POST", `${appRoute(positionals[0])}/restart`);
      console.log(values.json ? result.trim() : `restarted ${positionals[0]}`);
      break;
    }
    case "rm": {
      if (!positionals[0]) fail("usage: slipway rm <name>");
      const result = await api("DELETE", appRoute(positionals[0]));
      console.log(values.json ? result.trim() : `removed ${positionals[0]}`);
      break;
    }
    case "info": {
      if (!positionals[0]) fail("usage: slipway info <name>");
      const app = await findApp(positionals[0]);
      const releases = JSON.parse(await api("GET", `${appRoute(app.name)}/releases`));
      if (values.json) console.log(JSON.stringify({ ...app, releases }, null, 2));
      else {
        console.log(`${app.name}  ${app.url}\n${app.kind}${app.status ? ` · ${app.status}` : ""} · access: ${app.access}${app.expiresAt ? ` · expires ${app.expiresAt}` : ""}`);
        for (const r of releases) console.log(`${r.current ? "*" : " "} ${r.id}  ${[r.branch && r.sha ? `${r.branch}@${r.sha}` : r.sha, r.agent, r.message ?? r.subject].filter(Boolean).join(" · ")}`);
      }
      break;
    }
    case "open": {
      if (!positionals[0]) fail("usage: slipway open <name>");
      const { url } = await findApp(positionals[0]);
      console.log(url); // the opener may be missing or silent (a server, no desktop session)
      const opener = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" });
      opener.on("error", () => {});
      opener.unref();
      break;
    }
    case "qr": {
      if (!positionals[0]) fail("usage: slipway qr <name>");
      const { url } = await findApp(positionals[0]);
      const qr = spawnSync("qrencode", ["-t", "ansiutf8", url], { stdio: "inherit" });
      if (qr.error || qr.status !== 0) fail(`qrencode ${qr.error ? "is not installed" : "failed"}; the URL is ${url}`);
      break;
    }
    default:
      (command && command !== "help" && command !== "--help" ? process.stderr : process.stdout).write(USAGE);
      process.exit(command && command !== "help" && command !== "--help" ? 1 : 0);
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
