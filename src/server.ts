import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, createReadStream, createWriteStream, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { chmod, copyFile, cp, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, statfs, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { finished, Transform, Writable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { ClerkVerifier } from "./clerk.ts";
import { config } from "./config.ts";
import { HttpError } from "./errors.ts";
import { fileEtag, forgetHashes, hashLargeFiles, isFinal, type LargeHashes, lastModified, matchesEtag, sameDirectories } from "./etag.ts";
import {
  addNote,
  countNotes,
  deleteNote,
  editNote,
  forgetCounts,
  imageFile,
  inState,
  dropDrafts,
  markDone,
  markSeen,
  type NoteState,
  readNotes,
  readSeen,
  send,
  visibleTo,
} from "./feedback.ts";
import { type Access, isOwner, mayView, PROXY_HEADER, type Viewer, viewerOf } from "./identity.ts";
import { addPerson, newCode, readPeople, redeem, removePerson } from "./people.ts";
import { addDevice, type Notification, pushAll, removeDevice, removeDevices } from "./push.ts";
import * as copy from "./copy.ts";
import { checkThread, nativeAgent, sendReview } from "./agents.ts";
import { promotePersistent, sendSummary, t3Send } from "./t3.ts";
import * as yaynay from "./yaynay.ts";

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const KEEP_RELEASES = 5;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".pdf": "application/pdf",
};

// slipway.json: `start` makes it a process app; `healthPath` is checked before a new release
// goes live; `idleMinutes` stops the process after that long without requests;
// `allowUnixSockets` lets a sandboxed app use unix sockets (e.g. child_process.fork IPC).
type Manifest = { start?: string; healthPath?: string; idleMinutes?: number; allowUnixSockets?: boolean };
// `inflight` holds proxied HTTP requests (a replaced process finishes them first) and
// `sockets` open WebSockets; with neither for `idleMs`, the process is stopped. Sandboxed
// processes run in the systemd `unit`; `child` is then the `systemd-run` attached to it.
type Running = {
  release: string;
  child: ChildProcess;
  unit?: string;
  port: number;
  ready: Promise<void>;
  inflight: Set<OpenRequest>;
  sockets: Set<Duplex>;
  idleMs: number;
  idleTimer?: NodeJS.Timeout;
  stopped?: Promise<void>; // set once stopping has begun
};

// A request an app is answering. `safe`: a GET or HEAD, which the client can simply repeat.
type OpenRequest = {
  safe: boolean;
  res: http.ServerResponse;
  answered?: boolean;
  events?: boolean; // an event stream, which never ends and which clients reopen by themselves
  lastByte: number;
  cut: () => void;
};

const running = new Map<string, Running>();

// Every process started and not yet stopped, so that none outlives the server.
const processes = new Set<Running>();

// The process a new release has replaced, per app, while it answers its last requests and stops.
// Deploys reply without waiting for them. Whatever changes or stops the app next, or touches its
// data, waits until the process is gone (see replacedGone), so there is at most one per app.
const retiring = new Map<string, { entry: Running; gone: Promise<void> }>();

// Rollbacks that are replacing DATA_DIR, and removals, per app. Requests wait for them, rather than
// start the app on files that are being replaced, and the server does not exit halfway through one.
const replacing = new Map<string, Promise<unknown>>();
let shuttingDown = false;

// Recent crashes, per app. Three within a minute back the app off: requests get a 503
// instead of restarting it, for 5s doubling up to 5 minutes. A deploy or restart clears it.
type Crashes = { times: number[]; until: number };
const crashes = new Map<string, Crashes>();

// The minute is counted from the end of the last back-off, so an app that crashes again as
// soon as it may start keeps escalating instead of starting over.
export function nextBackoff(prev: Crashes, now: number): Crashes {
  const times = [...prev.times.filter((t) => now - Math.max(t, prev.until) < 60_000), now];
  const until = times.length >= 3 ? now + Math.min(300_000, 5000 * 2 ** (times.length - 3)) : 0;
  return { times, until };
}

const recordCrash = (name: string) => crashes.set(name, nextBackoff(crashes.get(name) ?? { times: [], until: 0 }, Date.now()));

const backedOff = (name: string) => (crashes.get(name)?.until ?? 0) > Date.now();

const appDir = (name: string) => path.join(config.home, "apps", name);
const currentDir = (name: string) => path.join(appDir(name), "current");
export const appUrl = (name: string) => `${config.publicScheme}://${name}.${config.domain}${config.publicPort}`;

// The manifest of a release directory, or of the live release.
async function readManifest(dir: string): Promise<Manifest> {
  try {
    return JSON.parse(await readFile(path.join(dir, "slipway.json"), "utf8"));
  } catch {
    return {};
  }
}

async function loadToken(): Promise<string> {
  if (process.env.SLIPWAY_TOKEN) return process.env.SLIPWAY_TOKEN;
  const file = path.join(config.home, "token");
  if (existsSync(file)) return (await readFile(file, "utf8")).trim();
  const token = randomBytes(24).toString("base64url");
  await mkdir(config.home, { recursive: true });
  await writeFile(file, token + "\n", { mode: 0o600 });
  return token;
}

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// Who is calling the API: the owner (the `token` file), or a named token. A named token
// can only use apps it created (or new ones), optionally only with names matching `apps`
// (a pattern with one * wildcard). `id` tells a token apart from a later one of the same name.
// `person` is a Clerk user signed in to the iPhone app: they see every app, but can only
// read, review and pin, not deploy or change anything else.
type Caller = { id: string; name: string; owner: boolean; apps?: string; person?: string };
type StoredToken = { id: string; name: string; sha256: string; apps?: string; created: string };

const tokensFile = () => path.join(config.home, "tokens.json");
const sha256 = (value: string) => createHash("sha256").update(value).digest();

async function readTokens(): Promise<StoredToken[]> {
  return JSON.parse(await readFile(tokensFile(), "utf8").catch(() => "[]"));
}

async function writeTokens(tokens: StoredToken[]) {
  const tmp = `${tokensFile()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, tokensFile());
}

// Tokens are compared by their SHA-256, in constant time; only hashes are stored.
async function authenticate(req: http.IncomingMessage, ownerToken: string): Promise<Caller | null> {
  const given = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  if (!given) return null;
  const hash = sha256(given);
  if (timingSafeEqual(hash, sha256(ownerToken))) return { id: "owner", name: "owner", owner: true };
  for (const t of await readTokens()) {
    const stored = Buffer.from(t.sha256, "hex");
    if (stored.length === hash.length && timingSafeEqual(hash, stored)) {
      return { id: t.id, name: t.name, owner: false, apps: t.apps };
    }
  }
  // Slipway tokens are not JWTs, so only something shaped like one is worth verifying.
  const user = await clerkUser(given);
  if (user && (await readPeople()).some((p) => p.id === user)) return { id: `clerk:${user}`, name: user, owner: false, person: user };
  return null;
}

// Membership (the token's `plan` claim) isn't checked here: whoever hosts a server can change
// it (docs/adr/0001-free-server-paid-app.md). The app and the push relay check it.
const clerk = new ClerkVerifier(config.clerkIssuer);
// Slipway tokens are not JWTs, so only something shaped like one is worth verifying.
const clerkUser = async (token: string) => (token.split(".").length === 3 ? ((await clerk.session(token))?.user ?? null) : null);

// The server's own address, as the app reaches it.
const serverUrl = () => `${config.publicScheme}://${config.domain}${config.publicPort}`;

// Anyone signed in with Clerk who holds a code from `slipway pair` becomes an owner.
async function pair(req: http.IncomingMessage, res: http.ServerResponse) {
  const user = await clerkUser((req.headers.authorization ?? "").replace(/^Bearer /, ""));
  if (!user) return json(res, 401, { error: "sign in to the Slipway app first" });
  const { code, name } = (await readJson(req)) as { code?: unknown; name?: unknown };
  const result = typeof code === "string" ? redeem(code, user) : "unknown";
  if (result === "throttled") return json(res, 429, { error: "too many wrong codes; try again in a few minutes" });
  if (result === "unknown") return json(res, 400, { error: "that code is unknown, used or expired; run `slipway pair` for a new one" });
  const display = typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : undefined;
  await withLock("\0people", () => addPerson(user, display));
  json(res, 200, { ok: true, server: serverUrl() });
}

async function handlePeople(req: http.IncomingMessage, res: http.ServerResponse, id?: string) {
  if (!id && req.method === "GET") return json(res, 200, await readPeople());
  if (id && req.method === "DELETE") {
    const removed = await withLock("\0people", () => removePerson(id));
    if (!removed) throw new HttpError(404, `nobody with id ${id}; see \`slipway people\``);
    await withLock("\0devices", () => removeDevices(id));
    // Their drafts would otherwise stay forever: nobody else can see, send or delete them.
    for (const app of await listApps()) await feedbackLock(app.name, () => dropDrafts(feedbackDir(app.name), id));
    return json(res, 200, { removed: id });
  }
  json(res, 404, { error: "not found" });
}

const matches = (pattern: string, name: string) =>
  new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);

// Which token created an app: the first to deploy it or set its secrets.
const metaFile = (name: string) => path.join(appDir(name), "meta.json");
// `expiresAt`: when the app is removed (previews, --ttl); a deploy with a TTL extends it.
type Meta = { createdBy?: string; tokenId?: string; access?: Access; expiresAt?: string };
async function readMeta(name: string): Promise<Meta> {
  return JSON.parse(await readFile(metaFile(name), "utf8").catch(() => "{}"));
}
// Every request reads it, so it's replaced atomically.
async function updateMeta(name: string, change: Meta) {
  const tmp = `${metaFile(name)}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify({ ...(await readMeta(name)), ...change }) + "\n");
  await rename(tmp, metaFile(name));
}

async function mayUse(caller: Caller, name: string): Promise<boolean> {
  if (caller.owner || caller.person) return true;
  if (caller.apps && !matches(caller.apps, name)) return false;
  const { tokenId } = await readMeta(name);
  return tokenId === undefined || tokenId === caller.id;
}

// Record the caller as an app's creator, unless it already has one. Callers hold the app lock.
async function claim(caller: Caller, name: string) {
  if (!(await mayUse(caller, name))) throw new HttpError(403, `token "${caller.name}" can only use apps it created`);
  if (existsSync(metaFile(name))) return;
  await mkdir(appDir(name), { recursive: true });
  await updateMeta(name, { createdBy: caller.name, tokenId: caller.id });
}

// Token changes are serialised (under a lock key no app name can have).
async function handleTokens(req: http.IncomingMessage, res: http.ServerResponse, tokenName?: string) {
  if (req.method !== "GET") return withLock("\0tokens", () => changeTokens(req, res, tokenName));
  if (!tokenName) return json(res, 200, (await readTokens()).map(({ sha256: _, id: __, ...t }) => t));
  json(res, 404, { error: "not found" });
}

async function changeTokens(req: http.IncomingMessage, res: http.ServerResponse, tokenName?: string) {
  const tokens = await readTokens();
  if (!tokenName && req.method === "POST") {
    const { name, apps } = (await readJson(req)) as { name?: unknown; apps?: unknown };
    if (typeof name !== "string" || !NAME_RE.test(name) || name === "owner") {
      throw new HttpError(400, "token names must be lowercase letters, digits and dashes");
    }
    if (tokens.some((t) => t.name === name)) throw new HttpError(409, `a token named ${name} exists; revoke it first`);
    if (apps !== undefined && (typeof apps !== "string" || !/^[a-z0-9-]*\*?[a-z0-9-]*$/.test(apps))) {
      throw new HttpError(400, "--apps is a name pattern with at most one *, such as preview-*");
    }
    const token = `slw_${randomBytes(24).toString("base64url")}`;
    const created = new Date().toISOString();
    const id = randomBytes(8).toString("hex");
    await writeTokens([...tokens, { id, name, sha256: sha256(token).toString("hex"), apps, created }]);
    return json(res, 201, { name, apps, created, token });
  }
  if (tokenName && req.method === "DELETE") {
    if (!tokens.some((t) => t.name === tokenName)) throw new HttpError(404, `no token named ${tokenName}`);
    await writeTokens(tokens.filter((t) => t.name !== tokenName));
    return json(res, 200, { revoked: tokenName });
  }
  json(res, 404, { error: "not found" });
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2) + "\n");
}

// Per-app lock: deploys, restarts and removals of one app run one at a time.
const locks = new Map<string, Promise<unknown>>();

function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const result = (locks.get(name) ?? Promise.resolve()).then(fn);
  const tail = result.catch(() => {});
  locks.set(name, tail);
  tail.then(() => locks.get(name) === tail && locks.delete(name));
  return result;
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; input?: NodeJS.ReadableStream; timeoutMs?: number; env?: Record<string, string>; failOn?: RegExp },
) {
  return new Promise<void>((resolve, reject) => {
    // Own process group, so a timeout also kills children (npm scripts) that hold the output pipes.
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: [opts.input ? "pipe" : "ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    let inputError: Error | undefined;
    let failure: string | undefined; // what `failOn` found, whatever the exit code
    const keep = (d: Buffer) => {
      output += d;
      failure ??= opts.failOn?.exec(output)?.[0];
      output = output.slice(-8000);
    };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    const timer =
      opts.timeoutMs &&
      setTimeout(() => {
        inputError ??= new Error(`timed out after ${opts.timeoutMs! / 1000}s`);
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {}
      }, opts.timeoutMs);
    if (opts.input) {
      const input = opts.input;
      input.pipe(child.stdin!);
      // The command quit before reading everything (e.g. not a gzip file): drain the
      // rest so the client still gets the error response.
      child.stdin!.on("error", () => {
        input.unpipe(child.stdin!);
        input.resume();
      });
      // An aborted upload must end the command rather than leave it waiting for input.
      finished(input, (err) => {
        if (!err) return;
        inputError ??= err;
        child.kill();
      });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (inputError instanceof HttpError) return reject(inputError);
      if (code === 0 && !inputError && !failure) return resolve();
      const reason = code === 0 || code === null ? `failed: ${inputError?.message ?? failure}` : `failed (${code})`;
      reject(new Error(`${cmd} ${args.join(" ")} ${reason}:\n${output.slice(-4000)}`));
    });
  });
}

// --- sandbox -------------------------------------------------------------

// Transient units are named after this server's state directory, so a restarted server
// can find (and stop) the ones it left behind without touching other instances.
const unitPrefix = `slipway-${createHash("sha256").update(config.home).digest("hex").slice(0, 8)}`;

// Wrap a command so it runs in a transient systemd user unit (`unit` is a name prefix) that
// sees only the given paths of the user's files: the rest of /home, /tmp, /dev/shm, the
// Slipway state dir and the user's runtime dir (with its session bus) are hidden. It runs
// in its own PID and IPC namespaces (so it cannot signal or inspect the user's other
// processes), cannot gain privileges or create namespaces, has memory and task limits,
// and gets only `env` as its environment. Without `unixSockets` it cannot use unix
// sockets at all, which also shuts out the host's abstract sockets (an X server, say).
// Without sandboxing, the command runs as-is with `env`.
function sandbox(
  unit: string,
  command: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    readOnly?: string[];
    writable?: string[];
    maxSeconds?: number;
    unixSockets?: boolean;
    secrets?: Record<string, string>;
  },
): { cmd: string; args: string[]; env: Record<string, string>; unit?: string; stdin?: string } {
  const secrets = opts.secrets ?? {};
  if (config.sandbox !== "systemd") return { cmd: command[0], args: command.slice(1), env: { ...opts.env, ...secrets } };
  unit = `${unitPrefix}-${unit}-${randomBytes(3).toString("hex")}`;
  const props = [
    `WorkingDirectory=${opts.cwd}`,
    "ProtectHome=tmpfs",
    `TemporaryFileSystem=${config.home}`, // wherever SLIPWAY_HOME lives; binds below re-expose parts
    "ProtectSystem=strict",
    "PrivateTmp=yes",
    "TemporaryFileSystem=/dev/shm",
    `InaccessiblePaths=-/run/user/${process.getuid!()}`,
    "PrivatePIDs=yes",
    "PrivateIPC=yes",
    "PrivateDevices=yes",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "RestrictNamespaces=yes",
    "RestrictSUIDSGID=yes",
    "RestrictRealtime=yes",
    "LockPersonality=yes",
    "ProtectKernelTunables=yes",
    "ProtectControlGroups=yes",
    "SystemCallArchitectures=native",
    "SystemCallFilter=@system-service",
    `RestrictAddressFamilies=AF_INET AF_INET6${opts.unixSockets ? " AF_UNIX" : ""}`,
    `MemoryMax=${config.appMemoryMax}`,
    "TasksMax=512",
    "TimeoutStopSec=15s",
    ...(opts.readOnly ?? []).map((p) => `BindReadOnlyPaths=${p}`),
    // Tools on PATH stay usable even where they live under /home (e.g. ~/.nix-profile/bin).
    ...(opts.env.PATH ?? "").split(":").filter((p) => p.startsWith("/")).map((p) => `BindReadOnlyPaths=-${p}`),
    ...(opts.writable ?? []).map((p) => `BindPaths=${p}`),
    ...(opts.maxSeconds ? [`RuntimeMaxSec=${opts.maxSeconds}`] : []),
  ];
  // The user manager's own environment (API keys, SSH agent) would otherwise be inherited.
  const env = Object.entries(opts.env).map(([k, v]) => `${k}=${v}`);
  // --expand-environment=no: `$PORT` in a start command is for the shell, not systemd.
  const args = ["--user", "--pipe", "--wait", "--collect", "--quiet", "--expand-environment=no", `--unit=${unit}`];
  return {
    cmd: "systemd-run",
    args: [...args, ...props.flatMap((p) => ["-p", p]), "--", "/usr/bin/env", "-i", ...env, "sh", "-c", INIT, "sh", ...command],
    env: process.env as Record<string, string>,
    unit,
    // Secrets reach the unit's init on stdin, never a command line (/proc/*/cmdline is
    // world-readable) or a file.
    stdin: Object.entries(secrets)
      .map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}'\n`)
      .join(""),
  };
}

// In its own PID namespace the command would be PID 1, which ignores SIGTERM, and when
// PID 1 exits the kernel kills everything else in the namespace. So a shell is PID 1: it
// exports the secrets it reads on stdin (shell-quoted assignments), runs the command,
// then waits until every process has exited (an app still shutting down after its parent
// shell died, say), and exits with the command's status.
const INIT =
  'set -a; eval "$(cat)"; set +a; "$@" & wait $!; status=$?; while kill -0 -1 2>/dev/null; do sleep 0.1; done; exit $status';

// What an app (or its npm install) sees: its own variables, never the server's secrets.
// In the sandbox that is an allowlist; otherwise the server's environment minus SLIPWAY_*.
function appEnv(extra: Record<string, string>): Record<string, string> {
  if (config.sandbox === "systemd") {
    const keep = ["PATH", "LANG", "TZ", "LOCALE_ARCHIVE"].filter((k) => process.env[k]);
    return { ...Object.fromEntries(keep.map((k) => [k, process.env[k]!])), HOME: "/tmp", ...extra };
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SLIPWAY_")));
  return { ...(env as Record<string, string>), ...extra };
}

// Stop units a killed server left running.
async function reapUnits() {
  if (config.sandbox !== "systemd") return;
  await run("systemctl", ["--user", "stop", `${unitPrefix}-*`], { cwd: "/" }).catch(() => {});
}

// --- secrets ---------------------------------------------------------------

// Per-app environment variables, kept outside releases and never returned by the API.
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = ["PORT", "HOST", "DATA_DIR", "NODE_ENV", "PATH", "HOME", "__proto__"];
const secretsFile = (name: string) => path.join(appDir(name), "env.json");

async function readSecrets(name: string): Promise<Record<string, string>> {
  return JSON.parse(await readFile(secretsFile(name), "utf8").catch(() => "{}"));
}

// Apply `set` and `unset`, then stop the app so its next start picks them up.
async function updateSecrets(name: string, change: unknown) {
  const isObject = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
  const { set = {}, unset = [] } = (isObject(change) ? change : { set: null }) as { set?: unknown; unset?: unknown };
  if (!isObject(set) || !Array.isArray(unset)) {
    throw new HttpError(400, 'expected {"set": {"KEY": "value"}, "unset": ["KEY"]}');
  }
  const secrets = await readSecrets(name);
  for (const [key, value] of Object.entries(set)) {
    if (!SECRET_NAME.test(key)) throw new HttpError(400, `invalid name: ${key}`);
    if (RESERVED.includes(key)) throw new HttpError(400, `${key} is reserved; Slipway sets it`);
    if (typeof value !== "string" || /[\n\r\0]/.test(value)) throw new HttpError(400, `${key}: values are single-line strings`);
    secrets[key] = value;
  }
  for (const key of unset) delete secrets[String(key)];
  await mkdir(appDir(name), { recursive: true });
  const tmp = `${secretsFile(name)}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(secrets, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, secretsFile(name));
  await stop(name);
  crashes.delete(name); // it may have been crashing for want of a secret
  return { keys: Object.keys(secrets).sort() };
}

async function readJson(req: http.IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new HttpError(413, "request body too large");
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, "expected a JSON body");
  }
}

// --- app processes -------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForPort(port: number, child: ChildProcess, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited(child)) throw new Error(`process exited (${child.exitCode ?? child.signalCode})`);
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => (sock.end(), resolve(true)));
      sock.on("error", () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`process did not listen on $PORT (${port}) within ${timeoutMs / 1000}s`);
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

const starting = new Map<string, Promise<Running>>();

// The live release's process, started on demand.
async function ensureRunning(name: string, manifest: Manifest): Promise<Running> {
  const existing = running.get(name);
  if (existing && !exited(existing.child)) return existing;
  if (replacing.has(name)) {
    await replacing.get(name)!.catch(() => {});
    if (!existsSync(currentDir(name))) throw new HttpError(404, `no app named "${name}"`);
    return ensureRunning(name, await readManifest(currentDir(name)));
  }
  if (!manifest.start) throw new HttpError(503, `${name} has just been rolled back; try again`); // to a static release
  if (backedOff(name)) {
    const wait = Math.ceil((crashes.get(name)!.until - Date.now()) / 1000);
    throw new HttpError(503, `${name} keeps crashing; trying again in ${wait}s (or now: slipway restart ${name})`);
  }
  let pending = starting.get(name);
  if (!pending) {
    pending = (async () => {
      const entry = await spawnApp(name, manifest, await realpath(currentDir(name)));
      running.set(name, entry);
      entry.ready.then(() => settle(name, entry), () => {});
      entry.ready.catch(() => {
        // Only forget this start attempt; a newer process may already be running.
        if (running.get(name) === entry) running.delete(name);
        stopEntry(entry);
      });
      return entry;
    })().finally(() => starting.delete(name));
    starting.set(name, pending);
  }
  return pending;
}

// Start a release's process; the caller decides whether it becomes the app's live process.
async function spawnApp(name: string, manifest: Manifest, cwd: string): Promise<Running> {
  const start = manifest.start!;
  const port = await freePort();
  const dataDir = path.join(appDir(name), "data");
  await mkdir(dataDir, { recursive: true });
  const secrets = await readSecrets(name);
  refuseWhenShuttingDown(); // nothing below waits, so shutdown sees every process
  const log = openLog(path.join(appDir(name), "app.log"));
  log.write(`\n--- ${new Date().toISOString()} starting: ${start} (port ${port})\n`);

  const command = sandbox(`app-${name}`, ["sh", "-c", start], {
    cwd,
    env: appEnv({ PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dataDir, NODE_ENV: "production" }),
    readOnly: [cwd],
    writable: [dataDir],
    unixSockets: manifest.allowUnixSockets,
    secrets,
  });
  const unit = command.unit;
  const stdin = command.stdin ? "pipe" : "ignore";
  const child = spawn(command.cmd, command.args, { cwd, env: command.env, stdio: [stdin, "pipe", "pipe"], detached: true });
  child.stdin?.on("error", () => {}).end(command.stdin);
  child.stdout!.pipe(log, { end: false });
  child.stderr!.pipe(log, { end: false });
  // During a switch-over two releases run at once, so each process has its own pid file.
  const pidFile = path.join(appDir(name), `pid-${child.pid}`);
  const entry: Running = {
    release: path.basename(cwd),
    child,
    unit,
    port,
    ready: waitForPort(port, child),
    inflight: new Set(),
    sockets: new Set(),
    idleMs: (manifest.idleMinutes ?? 0) * 60_000,
  };
  processes.add(entry);
  child.on("exit", (code, signal) => {
    log.write(`--- exited code=${code} signal=${signal}\n`);
    stopEntry(entry); // whatever else its start command left running
    clearTimeout(entry.idleTimer);
    if (running.get(name)?.child === child) {
      running.delete(name);
      recordCrash(name); // a stopped process has already been removed from `running`
    }
    rm(pidFile, { force: true }).catch(() => {});
  });
  child.on("close", () => log.end()); // after "exit": output may still be on its way
  // Only a server that is killed outright needs the file (reapOrphans), so an app runs without one too: throwing here
  // would leave its process, and the failure of `ready` that nobody handles would end the server.
  try {
    if (child.pid) writeFileSync(pidFile, `${child.pid} ${processStart(child.pid)}\n`);
  } catch (err) {
    console.error(`${name}: running without a pid file:`, (err as Error).message);
  }
  return entry;
}

// Arm the idle timer once a process has no requests or WebSockets left.
function settle(name: string, entry: Running) {
  clearTimeout(entry.idleTimer);
  if (!entry.idleMs || entry.inflight.size || entry.sockets.size) return;
  entry.idleTimer = setTimeout(() => {
    withLock(name, async () => {
      if (running.get(name) !== entry || entry.inflight.size || entry.sockets.size) return;
      running.delete(name);
      await stopEntry(entry);
    });
  }, entry.idleMs).unref();
}

// Stop an app: its live process, and the one that it replaced, if that is still finishing.
async function stop(name: string): Promise<void> {
  const entry = running.get(name);
  running.delete(name);
  await Promise.all([entry && stopEntry(entry), replacedGone(name)]);
}

// Stop an app's whole process group and wait until all of it has exited. `sh -c` may exit
// on SIGTERM straight away while the app it started is still shutting down.
function stopEntry(entry: Running): Promise<void> {
  return (entry.stopped ??= stopProcess(entry).finally(() => processes.delete(entry)));
}

async function stopProcess(entry: Running): Promise<void> {
  clearTimeout(entry.idleTimer);
  if (entry.unit) {
    // systemd sends SIGTERM to the whole unit and SIGKILL after TimeoutStopSec (15s). Just after
    // the start it may not know the unit yet, and would still start it: ask until systemd-run,
    // which waits for the unit, has exited. If the manager does not answer, kill the unit, and at
    // worst stop waiting.
    const exit = exited(entry.child) ? Promise.resolve() : new Promise((r) => entry.child.once("exit", r));
    const deadline = Date.now() + 20_000;
    do {
      await run("systemctl", ["--user", "stop", entry.unit], { cwd: "/", timeoutMs: 20_000 }).catch(() => {});
      await Promise.race([exit, new Promise((r) => setTimeout(r, 200))]);
    } while (!exited(entry.child) && Date.now() < deadline);
    if (exited(entry.child)) return;
    await run("systemctl", ["--user", "kill", "-s", "KILL", entry.unit], { cwd: "/", timeoutMs: 5000 }).catch(() => {});
    await Promise.race([exit, new Promise((r) => setTimeout(r, 5000))]);
    return;
  }
  const signal = (sig: NodeJS.Signals | 0) => {
    try {
      return process.kill(-entry.child.pid!, sig);
    } catch {
      return false; // the group is gone
    }
  };
  if (!signal("SIGTERM")) return;
  const deadline = Date.now() + 15_000;
  while (signal(0) && Date.now() < deadline + 5000) {
    if (Date.now() > deadline) signal("SIGKILL"); // and wait for it: the caller may be about to replace its data
    await new Promise((r) => setTimeout(r, 50));
  }
}

// The kernel's start time for a pid, so a recorded pid is never confused with a reused one.
function processStart(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return "?";
  }
}

// Apps whose server was killed outright keep running and holding their ports. Stop them.
async function reapOrphans() {
  for (const name of await readdir(path.join(config.home, "apps"))) {
    const pidFiles = (await readdir(appDir(name)).catch(() => [])).filter((f) => f.startsWith("pid-"));
    for (const pidFile of pidFiles.map((f) => path.join(appDir(name), f))) {
      const [pid, started] = (await readFile(pidFile, "utf8").catch(() => "")).trim().split(" ");
      if (pid && started !== "?" && processStart(Number(pid)) === started) {
        try {
          process.kill(-Number(pid), "SIGKILL");
        } catch {}
      }
      await rm(pidFile, { force: true });
    }
  }
}

// Append-only log that moves to <file>.1 when it would grow past the size limit.
// Logging is best effort: a failing write (disk full, app directory removed) drops the
// output instead of crashing the server.
function openLog(file: string): Writable {
  let size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const append = () => createWriteStream(file, { flags: "a" }).on("error", () => {});
  let stream = append();
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (size > 0 && size + chunk.length > config.logMaxBytes) {
        stream.end();
        try {
          renameSync(file, file + ".1");
        } catch {}
        stream = append();
        size = 0;
      }
      size += chunk.length;
      stream.write(chunk, () => callback());
    },
    final(callback) {
      if (stream.destroyed) return callback();
      stream.end(() => callback());
    },
  });
}

// --- deploys -------------------------------------------------------------

// Deploys of one app run one at a time, so pruning never removes a release that is still being prepared.
const deploy = (name: string, req: http.IncomingMessage, caller: Caller) =>
  withLock(name, () => deployLocked(name, req, caller));

async function deployLocked(name: string, req: http.IncomingMessage, caller: Caller) {
  const ttlHeader = req.headers["x-slipway-ttl"];
  const ttl = ttlHeader === undefined ? undefined : Number(ttlHeader);
  if (ttl !== undefined && !(Number.isInteger(ttl) && ttl > 0 && ttl <= 366 * 86_400)) {
    throw new HttpError(400, "ttl must be between 1 second and 366 days");
  }
  const max = config.maxUploadBytes;
  if (Number(req.headers["content-length"]) > max) throw new HttpError(413, `upload is larger than ${max} bytes`);
  // Ids must sort in deploy order (rollback relies on it), even if the clock steps back.
  const latest = (await releases(name))[0];
  let stamp = releaseStamp(Date.now());
  if (latest && stamp <= latest.slice(0, 17)) stamp = releaseStamp(Date.parse(releaseTime(latest)) + 10);
  const releaseDir = path.join(appDir(name), "releases", `${stamp}-${randomBytes(2).toString("hex")}`);
  const releaseMeta = parseReleaseMeta(req.headers["x-slipway-meta"], caller.name);
  await mkdir(releaseDir, { recursive: true });

  try {
    let bytes = 0;
    const upload = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > max) {
          // Discard the rest, as Node does for unread bodies, so the client still gets the 413.
          req.unpipe(upload);
          req.resume();
          return callback(new HttpError(413, `upload is larger than ${max} bytes`));
        }
        callback(null, chunk);
      },
    });
    req.pipe(upload);
    finished(req, (err) => err && upload.destroy(err));
    await run("tar", ["-xzf", "-", "--no-same-owner", "--no-same-permissions"], { cwd: releaseDir, input: upload });
    const metaFile = releaseMetaFile(name, path.basename(releaseDir));
    await mkdir(path.dirname(metaFile), { recursive: true });
    await writeFile(metaFile, JSON.stringify(releaseMeta) + "\n");
    const start = req.headers["x-slipway-start"];
    if (typeof start === "string" && start.trim()) {
      await writeFile(path.join(releaseDir, "slipway.json"), JSON.stringify({ start: start.trim() }, null, 2) + "\n");
    }
    const pkg = path.join(releaseDir, "package.json");
    if (existsSync(pkg) && !existsSync(path.join(releaseDir, "node_modules"))) {
      const { dependencies = {} } = JSON.parse(await readFile(pkg, "utf8"));
      if (Object.keys(dependencies).length) {
        const lock = existsSync(path.join(releaseDir, "package-lock.json"));
        const npm = sandbox(`npm-${name}`, ["npm", lock ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=warn"], {
          cwd: releaseDir,
          env: appEnv({}),
          writable: [releaseDir],
          maxSeconds: config.npmTimeoutMs / 1000,
          unixSockets: true, // npm's own child processes talk over unix sockets
        });
        // npm only warns (hence the log level) when it can't write a package's files, and leaves them cut short.
        const failOn = /TAR_ENTRY_ERROR (ENOSPC|EDQUOT|EIO)\b.*/;
        await run(npm.cmd, npm.args, { cwd: releaseDir, env: npm.env, timeoutMs: config.npmTimeoutMs, failOn });
      }
    }
    if (!(await readManifest(releaseDir)).start) {
      const largeHashes = await hashLargeFiles(releaseDir);
      if (Object.keys(largeHashes).length) await writeFile(metaFile, JSON.stringify({ ...releaseMeta, largeHashes }) + "\n");
    }
    await claim(caller, name); // checked again under the lock: another token may have just created it
    await replacedGone(name); // the last deploy's; the upload and npm install needn't wait for it
    await snapshotData(name);
    const result = await activate(name, releaseDir);
    await prune(name);
    notify(name, releaseMeta, path.basename(releaseDir));
    // A TTL sets (or extends) the expiry; a deploy without one keeps any earlier expiry.
    if (ttl) await updateMeta(name, { expiresAt: new Date(Date.now() + ttl * 1000).toISOString() });
    return { ...result, expiresAt: (await readMeta(name)).expiresAt };
  } catch (err) {
    // Never remove the release if it did go live (e.g. pruning failed afterwards).
    if (path.basename(await realpath(currentDir(name)).catch(() => "")) !== path.basename(releaseDir)) {
      await rm(releaseDir, { recursive: true, force: true });
    }
    throw err;
  }
}

// Make a release live. A process app's new release must start (and pass its health check)
// before it replaces the running one, so a broken deploy never takes the app down.
async function activate(name: string, releaseDir: string) {
  const manifest = await readManifest(releaseDir);
  let next: Running | undefined;
  if (manifest.start) {
    next = await spawnApp(name, manifest, releaseDir);
    try {
      await next.ready;
      await healthCheck(next.port, manifest.healthPath ?? "/");
    } catch (err) {
      await stopEntry(next);
      throw new HttpError(422, `the new release failed to start: ${(err as Error).message}\n${await tailLog(name, 40)}`);
    }
  }

  // Let any in-flight lazy start of the old release register first, then take its place.
  while (starting.has(name)) await starting.get(name)!.catch(() => {});
  const previous = running.get(name);
  if (next) running.set(name, next);
  else running.delete(name);
  crashes.delete(name);
  if (next) settle(name, next);

  const tmpLink = path.join(appDir(name), `current.${randomBytes(4).toString("hex")}.tmp`);
  await symlink(path.relative(appDir(name), releaseDir), tmpLink);
  await rename(tmpLink, currentDir(name));
  forgetHashes(appDir(name), releaseDir);
  // Without open requests the old process is gone when a deploy returns. Otherwise it finishes them
  // in the background, and may still write to DATA_DIR, so the reply says so.
  let finishing: { release: string; requests: number } | undefined;
  if (previous) {
    const gone = retire(name, previous);
    if (previous.inflight.size) finishing = { release: previous.release, requests: previous.inflight.size };
    else await gone;
  }
  const kind = manifest.start ? "process" : "static";
  return { name, url: appUrl(name), kind, release: path.basename(releaseDir), finishing };
}

// Let a replaced process finish and stop, in the background.
function retire(name: string, entry: Running): Promise<void> {
  const gone = drain(entry)
    .then(() => stopEntry(entry))
    .catch((err) => console.error(`stopping the old release of ${name}:`, err))
    .finally(() => retiring.delete(name));
  retiring.set(name, { entry, gone });
  return gone;
}

// Wait until the process the last release replaced has exited, as another change to the app or its
// data must. While something waits, requests that would only hold it up are cut off.
async function replacedGone(name: string) {
  const old = retiring.get(name);
  if (old) {
    const cut = () => {
      for (const request of old.entry.inflight) if (!worthFinishing(request)) request.cut();
      if (!old.entry.inflight.size) for (const socket of old.entry.sockets) socket.destroy();
    };
    cut();
    const timer = setInterval(cut, 50);
    await old.gone.finally(() => clearInterval(timer));
  }
}

// Not event streams, nor requests a client can repeat (or whose answer has begun) that have been
// silent for 5s, such as long polls. A download waiting for a slow client is not silent, and a
// POST without an answer may be saving something.
function worthFinishing({ safe, res, answered, events, lastByte }: OpenRequest) {
  if (events) return false;
  if (!safe && !answered) return true;
  return res.writableLength > 0 || Date.now() - lastByte < 5000;
}

function refuseWhenShuttingDown() {
  if (shuttingDown) throw new HttpError(503, "the server is shutting down");
}

// Wait, up to 30s, for a replaced process to answer the requests it already has.
async function drain(entry: Running) {
  const deadline = Date.now() + 30_000;
  while (entry.inflight.size && Date.now() < deadline && !shuttingDown) await new Promise((r) => setTimeout(r, 50));
}

// Any response below 500 counts as healthy.
async function healthCheck(port: number, healthPath: string) {
  const url = `http://127.0.0.1:${port}/${healthPath.replace(/^\//, "")}`;
  // Redirects (to a login page, to https) count as healthy rather than being followed.
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  await res.body?.cancel();
  if (res.status >= 500) throw new Error(`health check GET ${healthPath} returned ${res.status}`);
}

// Stop an app and delete it with its data. Callers hold the app lock.
const removeApp = (name: string) =>
  whileReplacing(name, async () => {
    while (starting.has(name)) await starting.get(name)!.catch(() => {});
    await stop(name);
    // Notes are written under their own lock; none may land in a directory being removed.
    await feedbackLock(name, () => rm(appDir(name), { recursive: true, force: true }));
    forgetHashes(appDir(name));
    forgetCounts(feedbackDir(name));
    snapshotted.delete(name);
  });

// To the iPhone app, with the icon's badge: how many Yay/Nay cards wait for an answer. In the background.
function push(note: Notification) {
  if (!config.pushRelay) return;
  yaynay
    .listBatches()
    .then((batches) => batches.reduce((n, b) => n + b.cards.filter((c) => !c.verdict).length, 0))
    .then(
      (badge) => pushAll({ ...note, badge }, (pushId) => withLock("\0devices", () => removeDevice(pushId))),
      (err) => console.error("counting Yay/Nay cards for a push:", err.message),
    );
}

// Tell SLIPWAY_NOTIFY_URL (an ntfy topic, say) about a deploy, with a link to open it.
// The note carries the -m message or commit subject: use a private or protected topic.
function notify(name: string, meta: ReleaseMeta, release: string) {
  const summary = meta.message ?? meta.subject ?? "New release";
  push({ title: name, body: meta.agent ? `${summary} · ${meta.agent}` : summary, server: serverUrl(), app: name, release, path: meta.path ?? "/" });
  if (!config.notifyUrl) return;
  const url = appUrl(name) + (meta.path ?? "");
  const lines = [`${name} deployed: ${url}`, meta.message ?? meta.subject, meta.agent && `by ${meta.agent}`];
  const auth: Record<string, string> = config.notifyToken ? { authorization: `Bearer ${config.notifyToken}` } : {};
  fetch(config.notifyUrl, {
    method: "POST",
    body: lines.filter(Boolean).join("\n"),
    headers: { title: name, click: url, tags: "rocket", ...auth },
    signal: AbortSignal.timeout(5000),
  }).catch((err) => console.error(`notifying ${config.notifyUrl}:`, err.message));
}

// Remove apps whose expiry has passed (checked again under each app's lock).
async function sweepExpired() {
  for (const app of await listApps()) {
    if (!app.expiresAt || Date.parse(app.expiresAt) > Date.now()) continue;
    await withLock(app.name, async () => {
      const { expiresAt } = await readMeta(app.name);
      if (!expiresAt || Date.parse(expiresAt) > Date.now()) return;
      await removeApp(app.name);
      console.log(`removed ${app.name}: expired ${expiresAt}`);
    }).catch((err) => console.error(`removing expired ${app.name}:`, err));
  }
}

// Keep the newest releases, and always the live one; data snapshots go with their release.
async function prune(name: string) {
  const live = path.basename(await realpath(currentDir(name)));
  const old = (await releases(name)).filter((r) => r !== live);
  const busy = retiring.get(name);
  for (const r of old.slice(KEEP_RELEASES - 1)) {
    if (r !== busy?.entry.release) await rm(path.join(appDir(name), "releases", r), { recursive: true, force: true });
    else pruneOnce(name, busy.gone); // its process still reads its files (it had been rolled back to)
  }
  const kept = await releases(name);
  for (const snap of await readdir(snapshotsDir(name)).catch(() => [])) {
    if (!kept.includes(snap)) await rm(path.join(snapshotsDir(name), snap), { recursive: true, force: true });
  }
  for (const dir of ["meta", "snapshot-modes"].map((d) => path.join(appDir(name), d))) {
    for (const file of await readdir(dir).catch(() => [])) {
      if (!kept.includes(path.basename(file, ".json"))) await rm(path.join(dir, file), { force: true });
    }
  }
}

function pruneOnce(name: string, gone: Promise<void>) {
  gone
    .then(() => withLock(name, async () => {
      if (!shuttingDown && existsSync(currentDir(name))) await prune(name);
    }))
    .catch((err) => console.error(`pruning ${name}:`, err));
}

const snapshotsDir = (name: string) => path.join(appDir(name), "snapshots");

// Each app's latest snapshot, and which of its files the next one may hard-link instead of copying:
// path in DATA_DIR -> the source file when it was copied, the copy, and the source's permissions.
// Only in memory, where apps can't write; after a restart (or a power cut, which can lose a
// timestamp but keep the data) the next snapshot is a full copy.
type Shared = { source: string; copy: string; mode: number };
type Snapshot = { dir: string; files: Map<string, Shared> };
const snapshotted = new Map<string, Snapshot>();

// Shared copies are read-only on disk, so that editing one by hand can't quietly change every
// snapshot that has it. Their own permissions are kept here, as [path, mode] pairs, for a restore.
const modesFile = (name: string, release: string) => path.join(appDir(name), "snapshot-modes", `${release}.json`);
const LINK_MIN_BYTES = 128 * 1024; // smaller files are as quick to copy

// Only ext4 (and ext2/3): it has no copy-on-write, and every write there changes the file's ctime.
// On tmpfs, for one, writes to a mapped file don't.
const canLink = async (dir: string) => config.snapshotLinks && (await statfs(dir)).type === 0xef53;

// Changes whenever the file is written, replaced or has its attributes set, even if its size and
// mtime are put back. Undefined for anything but a large regular file.
async function sourceId(file: string) {
  const s = await lstat(file, { bigint: true }).catch(() => null);
  if (!s?.isFile() || s.size < LINK_MIN_BYTES) return;
  return { id: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":"), dev: s.dev, ctimeNs: s.ctimeNs };
}

// A snapshot's file. Not its ctime, which changes as other snapshots link to it.
async function copyId(file: string) {
  const s = await lstat(file, { bigint: true }).catch(() => null);
  return s?.isFile() ? [s.dev, s.ino, s.size, s.mtimeNs, s.mode].join(":") : undefined;
}

// The large files that a later snapshot may link to once they are copied, apart from those `known`
// already. A write sets ctime when it starts and may go on for a while, so recent ones don't count;
// and only once a file is synced does the next write through a memory map set ctime too. All before
// copying starts: a sync in between would also wait for the copies made so far.
async function syncSettled(data: string, known?: Snapshot["files"]) {
  const settled = BigInt(Date.now() - config.snapshotSettleMs) * 1_000_000n;
  const synced = new Map<string, string>();
  const names = (await readdir(data, { recursive: true }).catch(() => [])).values();
  const worker = async () => {
    for (const file of names) {
      const src = path.join(data, file);
      const before = await sourceId(src);
      if (!before || before.ctimeNs >= settled || known?.get(file)?.source === before.id) continue;
      const handle = await open(src).catch(() => null);
      const ok = await handle?.sync().then(() => true, () => false);
      await handle?.close();
      if (ok && (await sourceId(src))?.id === before.id) synced.set(file, before.id);
    }
  };
  await Promise.all([worker(), worker(), worker()]); // leaving one of Node's four file threads free
  return synced;
}

// Copy DATA_DIR, as the live release has it, to snapshots/<live release>, before another
// release starts on it (and maybe migrates it). SQLite databases are copied with SQLite's
// backup API, so a database the app is writing to is still copied consistently. Large files
// unchanged since the last snapshot are hard links to it, so never write to a snapshot's files.
async function snapshotData(name: string) {
  const live = path.basename(await realpath(currentDir(name)).catch(() => ""));
  const data = path.join(appDir(name), "data");
  if (!live || !existsSync(data)) return;
  const dest = path.join(snapshotsDir(name), live);
  // Built aside and swapped in whole, so a crash never leaves part of one; prune removes leftovers.
  const [tmp, old] = [`${dest}.tmp`, `${dest}.old`];
  for (const dir of [tmp, old]) await rm(dir, { recursive: true, force: true });
  const previous = snapshotted.get(name);
  const files: Snapshot["files"] = new Map();
  const shared: string[] = [];
  const copied = new Map<string, string>();
  const dev = (await canLink(data)) ? (await lstat(data, { bigint: true })).dev : undefined;
  const synced = dev === undefined ? undefined : await syncSettled(data, previous?.files);

  // Link `to` to the last snapshot's copy of an unchanged file, or note that it is being copied.
  const linked = async (src: string, to: string) => {
    const source = await sourceId(src);
    if (!source || source.dev !== dev) return false;
    const file = path.relative(data, src);
    const known = previous?.files.get(file);
    if (known?.source === source.id) {
      const copy = path.join(previous!.dir, file);
      if ((await copyId(copy)) === known.copy && (await link(copy, to).then(() => true, () => false))) {
        files.set(file, known);
        shared.push(file);
        return true;
      }
    }
    if (synced?.get(file) === source.id) copied.set(file, source.id);
    return false;
  };

  try {
    const databases: string[] = [];
    await cp(data, tmp, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE, // copy-on-write where the filesystem supports it
      filter: async (src, to) => {
        if (await isSqlite(src)) return !databases.push(src);
        const sidecarOf = src.replace(/-(wal|shm|journal)$/, ""); // part of a database being backed up
        if (sidecarOf !== src && (await isSqlite(sidecarOf))) return false;
        return !(await linked(src, to));
      },
    });
    for (const src of databases) {
      const target = path.join(tmp, path.relative(data, src));
      await mkdir(path.dirname(target), { recursive: true });
      // Read-only, and waiting out the app's write locks rather than failing on SQLITE_BUSY.
      const db = new DatabaseSync(src, { readOnly: true, timeout: 10_000 });
      try {
        await backup(db, target);
      } finally {
        db.close();
      }
    }
    for (const [file, source] of copied) {
      const copy = path.join(tmp, file);
      const { mode } = await lstat(copy);
      if ((await sourceId(path.join(data, file)))?.id !== source) continue;
      await chmod(copy, mode & 0o555);
      files.set(file, { source, copy: (await copyId(copy))!, mode: mode & 0o7777 });
    }
    const modes = modesFile(name, live);
    await mkdir(path.dirname(modes), { recursive: true });
    await writeFile(`${modes}.tmp`, JSON.stringify([...files].map(([file, { mode }]) => [file, mode])));
    if (existsSync(dest)) await rename(dest, old);
    await rename(`${modes}.tmp`, modes); // while there is no snapshot it could be wrong for
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
  const snapshot = { dir: dest, files };
  snapshotted.set(name, snapshot);
  await rm(old, { recursive: true, force: true });
  if (shared.length) {
    checking = checking
      .then(() => checkShared(name, snapshot, shared))
      .catch((err) => console.error(`checking the data snapshot of ${name}:`, err.message));
  }
}

let checking = Promise.resolve(); // one app at a time
const CHECK_MAX_BYTES = 4 * 1024 ** 3; // per snapshot; with more than this, a random part of it

// In the background after a deploy: read the files a snapshot shares and the app's own, in case one
// was taken for unchanged but was not (or its copy was damaged), and then give the snapshot a new copy.
// A file the app has written since can't be compared. The next snapshot's check replaces this one.
async function checkShared(name: string, snapshot: Snapshot, shared: string[]) {
  await withLock(name, async () => {}); // the deploy itself comes first
  let left = CHECK_MAX_BYTES;
  for (const file of shared.sort(() => Math.random() - 0.5)) {
    if (snapshotted.get(name) !== snapshot || left <= 0) return;
    const known = snapshot.files.get(file)!;
    const src = path.join(appDir(name), "data", file);
    const copy = path.join(snapshot.dir, file);
    const unwritten = async () => (await sourceId(src))?.id === known.source;
    if (!(await unwritten())) continue;
    left -= (await lstat(src).catch(() => null))?.size ?? 0; // it may be gone by now
    if ((await sameContent(src, copy).catch(() => false)) || !(await unwritten())) continue;
    await withLock(name, async () => {
      if (snapshotted.get(name) !== snapshot) return;
      snapshot.files.delete(file); // the next snapshot copies it
      const fixed = `${snapshot.dir}.tmp`;
      await copyFile(src, fixed);
      await chmod(fixed, known.mode & 0o555);
      const replaced = await unwritten();
      await (replaced ? rename(fixed, copy) : rm(fixed));
      const release = path.basename(snapshot.dir);
      console.error(
        `data snapshot ${release} of ${name}: ${JSON.stringify(file)} did not match the app's file` +
          `${replaced ? "; copied it again" : ", which has changed since"}. Earlier snapshots may have the same copy.`,
      );
    });
  }
}

async function sameContent(a: string, b: string) {
  const one = await open(a);
  try {
    const two = await open(b);
    try {
      const [x, y] = [Buffer.allocUnsafe(1024 * 1024), Buffer.allocUnsafe(1024 * 1024)];
      for (let at = 0; ; ) {
        const [m, n] = await Promise.all([one.read(x, 0, x.length, at), two.read(y, 0, y.length, at)]);
        if (m.bytesRead !== n.bytesRead || x.compare(y, 0, n.bytesRead, 0, m.bytesRead)) return false;
        if (!m.bytesRead) return true;
        at += m.bytesRead;
      }
    } finally {
      await two.close();
    }
  } finally {
    await one.close();
  }
}

async function isSqlite(file: string) {
  if (!(await lstat(file).catch(() => null))?.isFile()) return false; // never open a FIFO
  const handle = await open(file).catch(() => null);
  if (!handle) return false;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(16), 0, 16, 0);
    return bytesRead === 16 && buffer.toString("latin1") === "SQLite format 3\0";
  } finally {
    await handle.close();
  }
}

// Replace DATA_DIR with a release's snapshot. The app must be stopped.
async function restoreData(name: string, release: string) {
  const data = path.join(appDir(name), "data");
  const saved = await readFile(modesFile(name, release), "utf8").catch((err) => {
    if (err.code === "ENOENT") return "[]"; // nothing was made read-only
    throw err;
  });
  const modes: [string, number][] = JSON.parse(saved); // before anything is removed
  await rm(data, { recursive: true, force: true });
  await cp(path.join(snapshotsDir(name), release), data, { recursive: true, mode: constants.COPYFILE_FICLONE });
  for (const [file, mode] of modes) await chmod(path.join(data, file), mode);
}

// What a release was deployed from, as the CLI reports it, plus the token that deployed it.
// Stored beside the releases (meta/<release>.json), where neither the app nor its npm
// scripts can rewrite it, and checked again when read.
type ReleaseMeta = {
  sha?: string;
  branch?: string;
  dirty?: boolean;
  subject?: string;
  message?: string;
  agent?: string;
  by?: string;
  path?: string; // the page to look at (--look-at)
};
const releaseMetaFile = (name: string, id: string) => path.join(appDir(name), "meta", `${id}.json`);

function cleanReleaseMeta(given: Record<string, unknown>): ReleaseMeta {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined);
  return {
    sha: text(given.sha),
    branch: text(given.branch),
    dirty: typeof given.dirty === "boolean" ? given.dirty : undefined,
    subject: text(given.subject),
    message: text(given.message),
    agent: text(given.agent),
    by: text(given.by),
    path: typeof given.path === "string" && /^\/\S*$/.test(given.path) ? given.path.slice(0, 200) : undefined,
  };
}

function parseReleaseMeta(header: string | string[] | undefined, by: string): ReleaseMeta {
  try {
    return { ...cleanReleaseMeta(JSON.parse(decodeURIComponent(String(header ?? "{}")))), by };
  } catch {
    return { by };
  }
}

async function readReleaseMeta(name: string, id: string): Promise<ReleaseMeta> {
  try {
    return cleanReleaseMeta(JSON.parse(await readFile(releaseMetaFile(name, id), "utf8")));
  } catch {
    return {};
  }
}

// The hashes of a static release's large files, taken when it was deployed.
async function readLargeHashes(name: string, id: string): Promise<LargeHashes> {
  try {
    return JSON.parse(await readFile(releaseMetaFile(name, id), "utf8")).largeHashes ?? {};
  } catch {
    return {};
  }
}

// Release ids start with their UTC time to the centisecond: 20261011-12425175-<random>.
const releaseStamp = (ms: number) => new Date(ms).toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 17);
const releaseTime = (id: string) =>
  `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:${id.slice(11, 13)}:${id.slice(13, 15)}.${id.slice(15, 17)}0Z`;

// Release ids, newest first.
async function releases(name: string): Promise<string[]> {
  return (await readdir(path.join(appDir(name), "releases")).catch(() => [])).sort().reverse();
}

async function listReleases(name: string) {
  const live = path.basename(await realpath(currentDir(name)).catch(() => ""));
  return Promise.all(
    (await releases(name)).map(async (id) => ({
      id,
      current: id === live,
      data: existsSync(path.join(snapshotsDir(name), id)),
      created: releaseTime(id),
      ...(await readReleaseMeta(name, id)),
    })),
  );
}

// Make an older release live again: the given one, or the newest one before the live release.
// With data, DATA_DIR goes back to how that release left it (the current data is snapshotted first).
async function rollback(name: string, to?: string, withData = false) {
  const all = await releases(name);
  const live = path.basename(await realpath(currentDir(name)).catch(() => ""));
  const target = to ?? all.find((id) => id < live);
  if (!target) throw new HttpError(409, "no earlier release to roll back to");
  if (!all.includes(target)) throw new HttpError(404, `no release ${target}; see \`slipway releases ${name}\``);
  if (withData && !existsSync(path.join(snapshotsDir(name), target))) {
    throw new HttpError(404, `no data snapshot for release ${target}`);
  }
  await replacedGone(name);
  await snapshotData(name);
  if (!withData) return { ...(await activate(name, path.join(appDir(name), "releases", target))), previous: live };

  return whileReplacing(name, () => rollbackData(name, target, live));
}

function whileReplacing<T>(name: string, fn: () => Promise<T>): Promise<T> {
  refuseWhenShuttingDown();
  const result = fn();
  replacing.set(name, result);
  return result.finally(() => replacing.delete(name));
}

async function rollbackData(name: string, target: string, live: string) {
  while (starting.has(name)) await starting.get(name)!.catch(() => {});
  await stop(name);
  await restoreData(name, target);
  try {
    return { ...(await activate(name, path.join(appDir(name), "releases", target))), previous: live };
  } catch (err) {
    // The live release stays; give it back its own data (snapshotted by rollback).
    await restoreData(name, live);
    throw err;
  }
}

// The last lines of the app log, reading at most the final 256 KiB.
async function tailLog(name: string, lines: number) {
  const file = await open(path.join(appDir(name), "app.log")).catch(() => null);
  if (!file) return "";
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 256 * 1024);
    if (!length) return "";
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const all = buffer.toString("utf8").replace(/\n$/, "").split("\n");
    return all.slice(size > length ? 1 : 0).slice(-lines).join("\n") + "\n"; // the first line may be partial
  } finally {
    await file.close();
  }
}

function appStatus(name: string): "running" | "starting" | "idle" | "crashed" {
  if (backedOff(name)) return "crashed";
  if (starting.has(name)) return "starting";
  const entry = running.get(name);
  return entry && !exited(entry.child) ? "running" : "idle";
}

// Stream what is appended to the app log until the client disconnects.
async function followLog(name: string, res: http.ServerResponse) {
  const file = path.join(appDir(name), "app.log");
  const size = async () => (await stat(file).catch(() => null))?.size ?? 0;
  let offset = await size();
  let reading = false;
  const timer = setInterval(async () => {
    if (reading) return;
    reading = true;
    try {
      const end = await size();
      if (end < offset) offset = 0; // rotated
      if (end === offset) return;
      const handle = await open(file);
      try {
        const length = Math.min(end - offset, 1 << 20);
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, offset);
        offset += bytesRead;
        res.write(buffer.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
    } catch {
      // the log may be mid-rotation; try again on the next tick
    } finally {
      reading = false;
    }
  }, 250);
  res.on("close", () => clearInterval(timer));
}

async function listApps() {
  const dir = path.join(config.home, "apps");
  const names = existsSync(dir) ? (await readdir(dir)).filter((n) => NAME_RE.test(n)).sort() : [];
  const apps = [];
  // A few at a time: file reads share four threads with every other request.
  for (let i = 0; i < names.length; i += 8) apps.push(...(await Promise.all(names.slice(i, i + 8).map(listApp))));
  return apps.filter((a) => a !== null);
}

async function listApp(name: string) {
  const dir = await realpath(currentDir(name)).catch(() => null);
  if (!dir) return null;
  const release = path.basename(dir);
  const [manifest, meta, releaseMeta] = await Promise.all([readManifest(dir), readMeta(name), readReleaseMeta(name, release)]);
  return {
    name,
    url: appUrl(name),
    kind: manifest.start ? "process" : "static",
    status: manifest.start ? appStatus(name) : undefined,
    access: meta.access ?? "tailnet",
    expiresAt: meta.expiresAt,
    release: { id: release, ...releaseMeta },
    updated: releaseTime(release),
  };
}

// --- request handling ----------------------------------------------------

async function serveStatic(name: string, req: http.IncomingMessage, res: http.ServerResponse) {
  // Before finding the release: if another one goes live in between, its files get the older time.
  const live = await lstat(currentDir(name));
  const root = await realpath(currentDir(name));
  let url: URL;
  let pathname: string;
  try {
    url = new URL(req.url ?? "/", "http://x");
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return json(res, 400, { error: "bad path" });
  }
  const notFound = () => {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found\n");
  };
  // Paths must resolve inside the release, so a symlink cannot expose the rest of the disk,
  // and dotfiles (.env, .git) stay private except the /.well-known convention.
  const resolve = async (p: string) => {
    const real = await realpath(p).catch(() => null);
    if (!real || (real !== root && !real.startsWith(root + path.sep))) return null;
    const segments = path.relative(root, real).split(path.sep);
    if (segments.some((seg, i) => seg.startsWith(".") && !(i === 0 && seg === ".well-known"))) return null;
    return { file: real, stat: await stat(real) };
  };
  const target = path.join(root, pathname);
  let hit = await resolve(target);
  if (hit?.stat.isDirectory()) {
    const index = await resolve(path.join(hit.file, "index.html"));
    if (index?.stat.isFile() && !pathname.endsWith("/")) {
      res.writeHead(301, { location: url.pathname + "/" + url.search });
      return res.end();
    }
    hit = index;
  }
  if (!hit?.stat.isFile()) hit = await resolve(target + ".html");
  if (!hit?.stat.isFile() && (req.headers.accept ?? "").includes("text/html")) {
    hit = await resolve(path.join(root, "index.html")); // SPA fallback
  }
  if (!hit?.stat.isFile()) return notFound();
  const { file, stat: info } = hit;
  const modified = lastModified(Math.max(live.ctimeMs, info.ctimeMs));
  const version: Version = {
    etag: await fileEtag(file, info, () => readLargeHashes(name, path.basename(root))),
    modified,
    // Not for fallbacks and symlinks: they can lead to another file without that file changing.
    datable: async () =>
      isFinal(modified) && [target, path.join(target, "index.html")].includes(file) && (await sameDirectories(file, root, modified)),
  };
  await sendFile(req, res, file, info.size, version, MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream");
}

// What a file is validated by. `datable`: whether an equal If-Modified-Since proves the same content.
type Version = { etag: string; modified: Date; datable: () => Promise<boolean> };

// Yay/Nay and Copy media are named by a hash of their content.
const mediaVersion = (file: string, { size, mtime }: { size: number; mtime: Date }): Version => ({
  etag: `"${path.parse(file).name}-${size.toString(16)}"`,
  modified: mtime,
  datable: async () => true,
});

// A file with validators and single byte ranges (what video players, iOS Safari's too, need).
async function sendFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
  size: number,
  { etag, modified, datable }: Version,
  contentType: string,
  cacheControl = "no-cache",
) {
  const headers: http.OutgoingHttpHeaders = {
    "content-type": contentType,
    "cache-control": cacheControl,
    etag,
    "last-modified": modified.toUTCString(),
    "accept-ranges": "bytes",
  };
  const match = req.headers["if-none-match"];
  const since = req.headers["if-modified-since"];
  // Only the very time that was sent counts: after a rollback, a later one is no proof.
  const sameTime = !!since && Date.parse(since) === Math.floor(modified.getTime() / 1000) * 1000;
  if (match !== undefined ? matchesEtag(match, etag) : sameTime && (await datable())) {
    res.writeHead(304, headers);
    return res.end();
  }

  let [start, end, status] = [0, size - 1, 200];
  // If-Range: a range of an older version of the file gets the whole current file instead. Weak
  // tags (and dates) do not promise the same bytes, so they get it too.
  const ifRange = req.headers["if-range"];
  const range = ifRange && (ifRange !== etag || etag.startsWith("W/")) ? null : /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      return res.end();
    }
    status = 206;
    headers["content-range"] = `bytes ${start}-${end}/${size}`;
  }
  headers["content-length"] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === "HEAD" || size === 0) return res.end();
  await pipeline(createReadStream(file, { start, end }), res);
}

async function serveApp(name: string, req: http.IncomingMessage, res: http.ServerResponse, viewer: Viewer | null) {
  if (!existsSync(currentDir(name))) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end(`no app named "${name}" — deploy it with: slipway deploy <dir> --name ${name}\n`);
  }
  const manifest = await readManifest(currentDir(name));
  if (!manifest.start) return serveStatic(name, req, res);

  let entry: Running | undefined;
  try {
    entry = await ensureRunning(name, manifest);
    await entry.ready;
  } catch (err) {
    // A deploy may have replaced the process this request was waiting for.
    const next = running.get(name);
    if (!entry || !next || next === entry || exited(next.child)) {
      const message = err instanceof HttpError ? err.message : `app failed to start: ${(err as Error).message}`;
      res.writeHead(err instanceof HttpError ? err.status : 502, { "content-type": "text/plain" });
      return res.end(`${message}\n\n${await tailLog(name, 40)}\n`);
    }
    entry = next;
  }
  if (res.closed) return; // the client gave up while the app was starting
  const target = entry;
  const request: OpenRequest = {
    safe: req.method === "GET" || req.method === "HEAD",
    res,
    lastByte: Date.now(),
    cut: () => upstream.destroy(),
  };
  target.inflight.add(request);
  clearTimeout(target.idleTimer);
  res.on("close", () => {
    target.inflight.delete(request);
    settle(name, target);
  });
  const upstream = http.request(
    { host: "127.0.0.1", port: entry.port, method: req.method, path: req.url, headers: forwardHeaders(req, viewer) },
    (up) => {
      request.answered = true;
      request.events = request.safe && /^text\/event-stream\b/i.test(up.headers["content-type"] ?? "");
      request.lastByte = Date.now();
      up.on("data", () => (request.lastByte = Date.now()));
      res.writeHead(up.statusCode ?? 502, withoutHopByHop(up.headers));
      // pipeline destroys both on failure: an app dying mid-response cuts the client's response off.
      pipeline(up, res).catch(() => {});
    },
  );
  upstream.on("error", (err) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { "content-type": "text/plain" });
    res.end(`upstream error: ${err.message}\n`);
  });
  // Tell the app when the client goes away (SSE, long polls).
  res.on("close", () => upstream.destroy());
  pipeline(req, upstream).catch(() => {});
}

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

function withoutHopByHop(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const out = { ...headers };
  const listed = String(headers.connection ?? "").split(",");
  for (const h of [...HOP_BY_HOP, ...listed]) delete out[h.trim().toLowerCase()];
  return out;
}

// X-Forwarded-* as set by the TLS proxy in front, or describing this hop when there is none,
// and Tailscale-User-Login/-Name for a known viewer (never as sent by the client).
function forwardHeaders(req: http.IncomingMessage, viewer: Viewer | null): http.OutgoingHttpHeaders {
  const headers = withoutHopByHop(req.headers);
  headers["x-forwarded-for"] ??= req.socket.remoteAddress?.replace(/^::ffff:/, "");
  headers["x-forwarded-host"] ??= req.headers.host;
  headers["x-forwarded-proto"] ??= "http";
  for (const key of Object.keys(headers)) if (key.startsWith("tailscale-user-") || key === PROXY_HEADER) delete headers[key];
  if (viewer) Object.assign(headers, identityHeaders(viewer));
  return headers;
}

const identityHeaders = (viewer: Viewer) => ({
  "tailscale-user-login": viewer.login,
  "tailscale-user-name": encodeURIComponent(viewer.name), // header values must be latin-1
});

function forbidden(res: http.ServerResponse, what: string) {
  res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
  res.end(`${what} is not shared with you.\n`);
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, token: string) {
  // The iPhone app's requests (Clerk tokens are JWTs) are logged, so what a phone sees can be
  // checked from the server; agents' requests aren't.
  let who = "unverified";
  let detail = "";
  if ((req.headers.authorization ?? "").split(".").length === 3) {
    const start = Date.now();
    // The app's own steps so far (diagnostics), printable characters only.
    const trace = String(req.headers["x-slipway-trace"] ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 1000);
    res.on("finish", () => console.log(`app ${who} ${req.method} ${req.url} → ${res.statusCode}${detail} in ${Date.now() - start} ms${trace ? `; app trace: ${trace}` : ""}`));
  }
  if (req.url === "/api/pair" && req.method === "POST") return pair(req, res);
  const caller = await authenticate(req, token);
  if (!caller) return json(res, 401, { error: "missing or invalid token" });
  who = caller.person ?? caller.name;
  const url = new URL(req.url ?? "/", "http://x");
  const [, , resource, name, action, item, sub] = url.pathname.split("/"); // /api/apps/:name/:action/:item/:sub

  if (resource === "version" && req.method === "GET") return json(res, 200, { version: VERSION, caller: caller.name });
  if (caller.person && !personMay(resource, req.method ?? "", name, action)) {
    return json(res, 403, { error: "the iPhone app can read, review and pin apps, not change them" });
  }
  if (resource === "inbox" && req.method === "GET") {
    const entries = await inbox(caller);
    detail = `, ${entries.length} apps`;
    return json(res, 200, entries);
  }
  if (resource === "yaynay") {
    const parts = segments(url.pathname).slice(2);
    return handleYaynay(req, res, { agent: !caller.person, by: caller.person ?? caller.name }, url, parts);
  }
  if (resource === "copy") {
    const parts = segments(url.pathname).slice(2);
    return handleCopy(req, res, { agent: !caller.person, by: caller.person ?? caller.name }, url, parts);
  }
  if (resource === "devices") {
    if (!caller.person) return json(res, 403, { error: "devices belong to people signed in to the iPhone app" });
    return handleDevices(req, res, caller.person!, name);
  }
  if (resource === "tokens") {
    if (!caller.owner) return json(res, 403, { error: "only the owner token can manage tokens" });
    return handleTokens(req, res, name);
  }
  if (resource === "pairings" && req.method === "POST") {
    if (!caller.owner) return json(res, 403, { error: "only the owner token can pair the app" });
    const { code, expiresAt } = newCode();
    const server = serverUrl();
    const url = `slipway://pair?server=${encodeURIComponent(server)}&code=${code}`;
    return json(res, 201, { code, server, url, expiresAt });
  }
  if (resource === "people") {
    if (!caller.owner) return json(res, 403, { error: "only the owner token can manage people" });
    let id: string | undefined;
    try {
      id = name && decodeURIComponent(name);
    } catch {
      throw new HttpError(400, "bad person id");
    }
    return handlePeople(req, res, id);
  }
  if (resource !== "apps") return json(res, 404, { error: "not found" });
  if (!name && req.method === "GET") {
    const apps = await listApps();
    const usable = await Promise.all(apps.map((a) => mayUse(caller, a.name)));
    return json(res, 200, apps.filter((_, i) => usable[i]));
  }
  if (!name || !NAME_RE.test(name)) return json(res, 400, { error: "app names must be lowercase letters, digits and dashes" });
  if (caller.apps && !matches(caller.apps, name)) {
    return json(res, 403, { error: `token "${caller.name}" may only use apps matching ${caller.apps}` });
  }
  if (!(await mayUse(caller, name))) return json(res, 403, { error: `token "${caller.name}" can only use apps it created` });

  if (!action && req.method === "PUT") return json(res, 200, await deploy(name, req, caller));
  if (!action && req.method === "DELETE") {
    await withLock(name, () => removeApp(name));
    return json(res, 200, { removed: name });
  }
  if (action === "logs" && req.method === "GET") {
    const lines = Math.min(Math.max(Math.floor(Number(url.searchParams.get("lines"))) || 200, 1), 5000);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.write(await tailLog(name, lines));
    if (url.searchParams.get("follow") !== "1") return res.end();
    return followLog(name, res);
  }
  if (action === "env" && req.method === "GET") return json(res, 200, { keys: Object.keys(await readSecrets(name)).sort() });
  if (action === "env" && req.method === "PUT") {
    const change = await readJson(req);
    return json(
      res,
      200,
      await withLock(name, async () => {
        await claim(caller, name);
        return updateSecrets(name, change);
      }),
    );
  }
  if (action === "access" && req.method === "PUT") {
    const { access } = (await readJson(req)) as { access?: unknown };
    const valid =
      access === "tailnet" ||
      access === "owners" ||
      (Array.isArray(access) && access.length > 0 && access.every((l) => typeof l === "string" && /^[^\s,]+$/.test(l)));
    if (!valid) throw new HttpError(400, 'access is "tailnet", "owners" or a list of tailnet logins');
    if (!existsSync(currentDir(name))) throw new HttpError(404, `no app named ${name}; deploy it first`);
    await withLock(name, async () => {
      await claim(caller, name);
      await updateMeta(name, { access: access as Access });
      await replacedGone(name); // it may still be answering someone who has just lost access
    });
    return json(res, 200, { name, access });
  }
  if (action === "pin" && req.method === "POST") {
    if (!existsSync(currentDir(name))) throw new HttpError(404, `no app named ${name}`);
    await withLock(name, () => updateMeta(name, { expiresAt: undefined }));
    return json(res, 200, { pinned: name });
  }
  if (action === "releases" && req.method === "GET") return json(res, 200, await listReleases(name));
  if (action === "seen" && req.method === "POST") {
    if (!caller.person) throw new HttpError(403, "only people signed in to the iPhone app see releases");
    const { release } = (await readJson(req)) as { release?: unknown };
    if (typeof release !== "string" || !(await releases(name)).includes(release)) throw new HttpError(404, `no release ${release}`);
    await feedbackLock(name, async () => {
      if (!existsSync(currentDir(name))) throw new HttpError(404, `no app named ${name}`); // removed meanwhile
      await markSeen(feedbackDir(name), caller.person!, release);
    });
    return json(res, 200, { ok: true });
  }
  if (action === "feedback") return handleFeedback(req, res, caller, name, url, item, sub);
  if (action === "rollback" && req.method === "POST") {
    const to = url.searchParams.get("release") ?? undefined;
    const withData = url.searchParams.get("data") === "1";
    return json(res, 200, await withLock(name, () => rollback(name, to, withData)));
  }
  if (action === "restart" && req.method === "POST") {
    await withLock(name, () => stop(name));
    crashes.delete(name);
    return json(res, 200, { restarted: name });
  }
  return json(res, 404, { error: "not found" });
}

// What a person signed in to the iPhone app may do: read, review and pin. Deploying, removing,
// secrets, access, rollbacks, restarts and tokens stay with Slipway tokens.
function personMay(resource: string, method: string, name?: string, action?: string) {
  if (resource === "inbox" || resource === "devices" || resource === "yaynay" || resource === "copy") return true; // these check who may push
  if (resource !== "apps") return false;
  if (!name) return method === "GET";
  if (action === "releases" || action === "logs") return method === "GET";
  return action === "seen" || action === "feedback" || action === "pin";
}

// Every app with its latest release, newest first, whether the caller has opened that release
// yet, and how many of its notes are drafts and how many wait for an agent.
async function inbox(caller: Caller) {
  const all = await listApps();
  const usable = await Promise.all(all.map((a) => mayUse(caller, a.name)));
  const apps = all.filter((_, i) => usable[i]);
  const rows = await Promise.all(
    apps.map(async (app) => {
      const notes = await countNotes(feedbackDir(app.name), caller.person);
      const seen = caller.person ? (await readSeen(feedbackDir(app.name)))[caller.person] : undefined;
      return {
        ...app,
        unseen: !!caller.person && seen !== app.release.id,
        notes,
      };
    }),
  );
  return rows.sort((a, b) => b.updated.localeCompare(a.updated));
}

// A device is its push id at the app's relay and the key this server encrypts its notifications with.
async function handleDevices(req: http.IncomingMessage, res: http.ServerResponse, person: string, pushId?: string) {
  if (!pushId && req.method === "POST") {
    const { pushId: given, key } = (await readJson(req)) as { pushId?: unknown; key?: unknown };
    const validKey = typeof key === "string" && /^[A-Za-z0-9+/]{43}=$/.test(key); // 32 bytes, base64
    if (typeof given !== "string" || !/^[\w-]{16,64}$/.test(given) || !validKey) {
      throw new HttpError(400, "pushId (from the relay) and key (32 bytes, base64) are required");
    }
    // The body is read first, so a slow client never holds the lock. Membership is checked
    // again under it: removing the person may have just happened.
    await withLock("\0devices", async () => {
      if (!(await readPeople()).some((p) => p.id === person)) throw new HttpError(401, "you are no longer paired with this server");
      await addDevice(person, given, key);
    });
    return json(res, 200, { ok: true });
  }
  if (pushId && req.method === "DELETE") {
    await withLock("\0devices", () => removeDevice(pushId, person));
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: "not found" });
}

const feedbackDir = (name: string) => path.join(appDir(name), "feedback");
// One app's notes change one at a time, without waiting for its deploys.
const feedbackLock = <T>(name: string, fn: () => Promise<T>) => withLock(`${name}\0feedback`, fn);
const NOTE_STATES = ["draft", "sent", "done", "open", "all"];
// Fires `sent:<app>` when notes are sent, for agents waiting on them (namespaced: an app may be
// called "error", which EventEmitter treats specially).
const noteEvents = new EventEmitter().setMaxListeners(0);

// Notes are written by people in the iPhone app; agents (Slipway tokens) read the sent ones and
// mark them done.
async function handleFeedback(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  caller: Caller,
  name: string,
  url: URL,
  id?: string,
  sub?: string,
) {
  const dir = feedbackDir(name);
  const personOnly = () => {
    if (!caller.person) throw new HttpError(403, "notes are written in the iPhone app");
    return caller.person;
  };
  // Changes run under the notes lock, and only while the app exists (it may be being removed).
  const change = <T>(fn: () => Promise<T>) =>
    feedbackLock(name, async () => {
      if (!existsSync(currentDir(name))) throw new HttpError(404, `no app named ${name}`);
      return fn();
    });
  if (!existsSync(currentDir(name))) throw new HttpError(404, `no app named ${name}`);
  // Agents never see drafts; people see their own.
  const visible = async () => visibleTo(await readNotes(dir), caller.person);
  if (!id && req.method === "GET") {
    const state = url.searchParams.get("state") ?? (caller.person ? "open" : "sent");
    if (!NOTE_STATES.includes(state)) throw new HttpError(400, `state is one of ${NOTE_STATES.join(", ")}`);
    // ?wait=<seconds> (at most 300): an agent waiting for the reviewer's updates gets them as they're sent.
    // Listening starts before the read, so notes sent during it aren't missed.
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 300);
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(wait * 1000)]);
    const sent = wait ? once(noteEvents, `sent:${name}`, { signal }).catch(() => {}) : undefined;
    let notes = inState(await visible(), state as NoteState);
    if (!notes.length && sent) {
      await sent;
      if (res.destroyed) return;
      notes = inState(await visible(), state as NoteState);
    }
    stop.abort();
    return json(res, 200, notes);
  }
  if (!id && req.method === "POST") {
    const person = personOnly();
    const body = await readJson(req, 6 * 1024 * 1024); // a 4 MB image, base64
    return json(res, 201, await change(async () => addNote(dir, body, person, path.basename(await realpath(currentDir(name))))));
  }
  if (id === "send" && !sub && req.method === "POST") {
    const person = personOnly();
    const sent = (await change(() => send(dir, person))).length;
    if (sent) noteEvents.emit(`sent:${name}`);
    return json(res, 200, { sent });
  }
  // The ones it handled, by id: notes sent since the agent read them stay for its next read.
  if (id === "done" && !sub && req.method === "POST") {
    const { ids } = (await readJson(req)) as { ids?: unknown };
    if (!Array.isArray(ids) || !ids.length || !ids.every((i) => typeof i === "string")) {
      throw new HttpError(400, 'expected {"ids": ["<note id>", ...]}');
    }
    return json(res, 200, { done: (await change(() => markDone(dir, ids))).length });
  }
  if (id && sub === "image" && req.method === "GET") {
    const file = imageFile(dir, id);
    const note = (await visible()).find((n) => n.id === id);
    const image = file && note?.image && (await readFile(file).catch(() => null));
    if (!image) throw new HttpError(404, `no image for note ${id}`);
    res.writeHead(200, { "content-type": "image/jpeg", "content-length": image.length, "cache-control": "private, max-age=86400" });
    return res.end(image);
  }
  if (id && !sub && req.method === "PATCH") {
    const person = personOnly();
    const body = await readJson(req);
    return json(res, 200, await change(() => editNote(dir, id, body, person)));
  }
  if (id && !sub && req.method === "DELETE") {
    const person = personOnly();
    await change(() => deleteNote(dir, id, person));
    return json(res, 200, { deleted: id });
  }
  json(res, 404, { error: "not found" });
}

// --- yay/nay -------------------------------------------------------------

// Who answers or asks: agents (Slipway tokens) push cards and media and remove batches; the owner
// answers, in the web deck (/yaynay) or the iPhone app.
type Asker = { agent: boolean; by: string };
const yaynayLock = <T>(batch: string, fn: () => Promise<T>) => withLock(`\0yaynay:${batch}`, fn);
// Fires `change:<batch>` when an answer changes or the owner sends the batch, for `yaynay wait`.
const yaynayEvents = new EventEmitter().setMaxListeners(0);
const flushTimers = new Map<string, { timer: NodeJS.Timeout; due: number }>();
// A batch whose last send failed: how many times in a row, and why (for the deck's status line).
const flushFailures = new Map<string, { count: number; error: string }>();
// Agents in `slipway yaynay wait` per batch, so the deck can say the answers are on their way.
const waiters = new Map<string, number>();

// Answers go to their thread one summary per batch: when the batch is finished (after a short
// grace, for an undo or a reason chip), when the owner taps "Send now", or once answering
// has paused for SLIPWAY_YAYNAY_IDLE_S (20 s). A failed send is retried after 1, 2, 4, 8 and then every 10
// minutes, for as long as it takes (T3 down or mid-update), so the answers arrive once it's back.
function scheduleFlush(b: yaynay.Batch, ms?: number) {
  clearTimeout(flushTimers.get(b.batch)?.timer);
  flushTimers.delete(b.batch);
  if (!yaynay.unflushed(b).length) return;
  const idle = config.yaynayIdleSeconds * 1000;
  const delay = ms ?? (yaynay.finished(b) ? Math.min(8000, idle) : idle);
  const timer = setTimeout(() => flush(b.batch).catch((err) => console.error(`yaynay ${b.batch}:`, err)), delay).unref();
  flushTimers.set(b.batch, { timer, due: Date.now() + delay });
}

/** Sends a batch's new answers to their threads; returns the threads reached. */
function flush(batch: string): Promise<string[]> {
  return withLock(`\0yaynay-flush:${batch}`, async () => {
    clearTimeout(flushTimers.get(batch)?.timer);
    flushTimers.delete(batch);
    const b = await yaynay.readBatch(batch);
    if (!b) return [];
    const reached: string[] = [];
    let error = "";
    for (const { thread, cards, queuedRunId } of yaynay.unflushed(b)) {
      try {
        const agent = nativeAgent(thread);
        if (agent) {
          await withLock(`\0adapter:${agent}`, async () => {
            const group = await yaynayLock(batch, () => yaynay.reserveReview(batch, cards));
            if (!group.cards.length) return;
            await sendReview(thread, yaynay.summary(b, group.cards, true), ["yaynay", batch, group.reviewId]);
            await yaynayLock(batch, () => yaynay.markFlushed(batch, group.cards));
            if (!reached.includes(thread)) reached.push(thread);
          });
          continue;
        }
        const runId = queuedRunId ?? (await sendSummary(thread, yaynay.summary(b, cards)));
        if (runId) {
          // Save T3's receipt first. A retry (even after restart) can only move the existing message.
          if (!queuedRunId) await yaynayLock(batch, () => yaynay.markQueued(batch, cards, runId));
          await promotePersistent(thread, runId);
        }
        await yaynayLock(batch, () => yaynay.markFlushed(batch, cards));
        if (!reached.includes(thread)) reached.push(thread);
      } catch (err) {
        error = (err as Error).message;
        console.error(`yaynay ${batch}: sending to thread ${thread} failed: ${error}`);
      }
    }
    const failures = error ? (flushFailures.get(batch)?.count ?? 0) + 1 : 0;
    if (failures) flushFailures.set(batch, { count: failures, error });
    else flushFailures.delete(batch);
    const now = await yaynay.readBatch(batch);
    if (now && failures) scheduleFlush(now, Math.min(60_000 * 2 ** (failures - 1), 600_000));
    else if (now && !failures) scheduleFlush(now); // answers given while sending
    return reached;
  });
}

// What the deck's status line says about a batch's answers:
// - failed: the thread couldn't be reached (`error`); retried at `due`
// - sending: they go at `due`, to the thread or to the agent waiting for the batch
// - saved: no thread and no agent waiting; the agent gets them when it next waits for the batch
// - delivered: all reached the agent, the last at `delivered`
// Answers for a thread show until they reach it, however old; saved ones for a day; delivered ones
// for 15 minutes.
type Delivery = { batch: string; state: "failed" | "sending" | "saved" | "delivered"; pending: number; due?: string; error?: string; delivered?: string };

function delivery(b: yaynay.Batch, now = Date.now()): Delivery | null {
  const pending = yaynay.undelivered(b);
  const last = b.cards.reduce((t, c) => (c.verdict?.flushed && c.verdict.flushed > t ? c.verdict.flushed : t), "");
  const delivered = last || undefined;
  if (!pending.length) return delivered && now - Date.parse(delivered) < 15 * 60_000 ? { batch: b.batch, state: "delivered", pending: 0, delivered } : null;
  if (!pending.some((c) => c.thread || now - Date.parse(c.verdict!.at) < 24 * 3600_000)) return null;
  const iso = (ms?: number | null) => (ms ? new Date(Math.max(ms, now)).toISOString() : undefined);
  const base = { batch: b.batch, pending: pending.length, delivered };
  const failure = flushFailures.get(b.batch);
  if (failure && pending.some((c) => c.thread)) {
    return { ...base, state: "failed", error: failure.error.replace(/^.*? exited \d+: (\[[\d:.]+\] )?(ERROR \(#\d+\): )?/, ""), due: iso(flushTimers.get(b.batch)?.due) };
  }
  if (pending.some((c) => c.thread)) return { ...base, state: "sending", due: iso(flushTimers.get(b.batch)?.due) };
  if (waiters.get(b.batch)) return { ...base, state: "sending", due: iso(yaynay.ready(b, now) ? now : yaynay.pausedAt(b)) };
  return { ...base, state: "saved" };
}

// One notification per batch, when it has something to answer again (never one per card).
function notifyBatch(b: yaynay.Batch, added: yaynay.Card[]) {
  const deck = `${serverUrl()}/yaynay?batch=${encodeURIComponent(b.batch)}`;
  const body = `${added.length === 1 ? "1 card" : `${added.length} cards`} · ${added[0].question}`;
  push({ title: `Yay/Nay · ${added[0].channel}`, body, server: serverUrl(), path: `/yaynay?batch=${encodeURIComponent(b.batch)}`, yaynay: b.batch });
  if (!config.notifyUrl) return;
  const auth: Record<string, string> = config.notifyToken ? { authorization: `Bearer ${config.notifyToken}` } : {};
  fetch(config.notifyUrl, {
    method: "POST",
    body: `${body}\n${deck}`,
    headers: { title: "Yay/Nay", click: deck, tags: "thumbsup", ...auth },
    signal: AbortSignal.timeout(5000),
  }).catch((err) => console.error(`notifying ${config.notifyUrl}:`, err.message));
}

// Unanswered cards, the oldest batch first (the linked batch before the rest), and like rates by channel.
async function deck(first?: string) {
  const batches = (await yaynay.listBatches()).reverse();
  const order = first ? [...batches.filter((b) => b.batch === first), ...batches.filter((b) => b.batch !== first)] : batches;
  const cards = order.flatMap((b) => b.cards.filter((c) => !c.verdict).map((c) => ({ batch: b.batch, ...c })));
  const rates = Object.fromEntries(yaynay.stats(batches).map((s) => [s.channel, { yay: s.yay, nay: s.nay, likeRate: s.likeRate }]));
  return { cards, rates };
}

// /api/yaynay/... and the web deck's /yaynay/api/...: `parts` is what follows.
async function handleYaynay(req: http.IncomingMessage, res: http.ServerResponse, asker: Asker, url: URL, parts: string[]) {
  const [resource, batchName, action, id, sub] = parts;
  const agentOnly = () => {
    if (!asker.agent) throw new HttpError(403, "only agents (Slipway tokens) push cards and remove batches");
  };
  const method = req.method ?? "GET";
  if (resource === "deck" && !batchName && method === "GET") return json(res, 200, await deck(url.searchParams.get("batch") ?? undefined));
  if (resource === "deliveries" && !batchName && method === "GET") {
    const now = Date.now();
    return json(res, 200, { deliveries: (await yaynay.listBatches()).map((b) => delivery(b, now)).filter(Boolean) });
  }
  if (resource === "history" && !batchName && method === "GET") {
    // ?before=<the last page's next>&limit=<1-500, 100 by default>
    const limit = Math.min(Math.max(Math.floor(Number(url.searchParams.get("limit"))) || 100, 1), 500);
    return json(res, 200, yaynay.history(await yaynay.listBatches(), url.searchParams.get("before") ?? undefined, limit));
  }
  if (resource === "stats" && !batchName && method === "GET") {
    return json(res, 200, yaynay.stats(await yaynay.listBatches(), url.searchParams.get("channel") ?? undefined));
  }
  if (resource === "cards" && !batchName && method === "POST") {
    agentOnly();
    const body = (await readJson(req)) as { thread?: unknown; cards?: unknown };
    const thread = checkThread(body.thread);
    if (!Array.isArray(body.cards) || !body.cards.length || body.cards.length > 100) throw new HttpError(400, 'expected {"cards": [...]} with 1-100 cards');
    const checked = body.cards.map((c, i) => {
      try {
        return yaynay.cleanCard(c, thread);
      } catch (err) {
        throw new HttpError((err as HttpError).status ?? 400, `card ${i + 1}: ${(err as Error).message}`);
      }
    });
    for (const batch of new Set(checked.map((c) => c.batch))) {
      const added = checked.filter((c) => c.batch === batch).map((c) => c.card);
      const { batch: b, fresh } = await yaynayLock(batch, () => yaynay.appendCards(batch, added));
      if (fresh) notifyBatch(b, added);
      yaynayEvents.emit(`change:${batch}`);
    }
    const cards = checked.map(({ batch, card }) => ({ batch, id: card.id, ref: card.ref }));
    return json(res, 201, { cards, deck: `${serverUrl()}/yaynay` });
  }
  if (resource !== "batches") return json(res, 404, { error: "not found" });
  if (!batchName) {
    if (method === "GET") return json(res, 200, (await yaynay.listBatches()).map(yaynay.overview));
    return json(res, 404, { error: "not found" });
  }
  const batch = yaynay.checkBatch(batchName);
  if (!action && method === "GET") {
    // ?wait=<seconds> (at most 300): until the batch is ready (yaynay.ready): finished, sent, or
    // answering has paused with answers this agent hasn't read.
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 300);
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(wait * 1000)]);
    const waiting = wait > 0 && asker.agent;
    if (waiting) waiters.set(batch, (waiters.get(batch) ?? 0) + 1);
    let b: yaynay.Batch | null;
    try {
      for (;;) {
        // Listening starts before the read, so a change during it isn't missed.
        const changed = wait ? once(yaynayEvents, `change:${batch}`, { signal }).catch(() => {}) : undefined;
        b = await yaynay.readBatch(batch);
        if (!changed || !b || yaynay.ready(b) || signal.aborted) break;
        // No event marks the pause, so wake for it too.
        const paused = yaynay.pausedAt(b);
        await (paused === null ? changed : Promise.race([changed, sleep(Math.max(0, paused - Date.now()) + 20, undefined, { signal }).catch(() => {})]));
      }
    } finally {
      stop.abort();
      const left = (waiters.get(batch) ?? 1) - 1;
      if (waiting && left) waiters.set(batch, left);
      else if (waiting) waiters.delete(batch);
    }
    if (res.destroyed) return;
    if (!b) throw new HttpError(404, `no batch ${batch}`);
    if (asker.agent && yaynay.ready(b)) {
      // The agent has the answers now (`slipway yaynay wait`), so its thread doesn't get them a second time.
      const read = yaynay.undelivered(b);
      if (read.length) await yaynayLock(batch, () => yaynay.markFlushed(batch, read));
    }
    return json(res, 200, { ...yaynay.overview(b), list: b.cards, summary: yaynay.summary(b, b.cards) });
  }
  if (!action && method === "DELETE") {
    agentOnly();
    await yaynayLock(batch, () => yaynay.removeBatch(batch));
    clearTimeout(flushTimers.get(batch)?.timer);
    flushTimers.delete(batch);
    flushFailures.delete(batch);
    yaynayEvents.emit(`change:${batch}`);
    return json(res, 200, { removed: batch });
  }
  if (action === "media" && !id && method === "POST") {
    agentOnly();
    // Content-addressed and renamed into place, so uploads need no lock (and a slow one holds up nothing).
    const file = await yaynay.storeMedia(batch, req, config.maxUploadBytes);
    return json(res, 201, { file });
  }
  if (action === "media" && id && !sub && (method === "GET" || method === "HEAD")) {
    const file = yaynay.mediaFile(batch, id);
    const found = file && (await stat(file).catch(() => null));
    if (!found) throw new HttpError(404, `no media ${id} in batch ${batch}`);
    return sendFile(req, res, file, found.size, mediaVersion(file, found), yaynay.MEDIA_TYPES[path.extname(file)], "private, max-age=86400");
  }
  if (action === "send" && !id && method === "POST") {
    await yaynayLock(batch, () => yaynay.markSent(batch));
    yaynayEvents.emit(`change:${batch}`);
    const threads = await flush(batch);
    const b = await yaynay.readBatch(batch);
    return json(res, 200, { batch, threads, delivery: b && delivery(b) });
  }
  if (action === "cards" && id && sub === "verdict" && (method === "PUT" || method === "DELETE")) {
    const body = method === "PUT" ? await readJson(req) : undefined;
    const b = await yaynayLock(batch, async () =>
      method === "PUT" ? (await yaynay.setVerdict(batch, id, body, asker.by)).batch : yaynay.clearVerdict(batch, id),
    );
    yaynayEvents.emit(`change:${batch}`);
    scheduleFlush(b);
    return json(res, 200, { card: b.cards.find((c) => c.id === id), ...yaynay.overview(b) });
  }
  json(res, 404, { error: "not found" });
}

// --- copy ----------------------------------------------------------------

// Agents (Slipway tokens) start copy and write its revisions; the owner marks it up and approves
// it, on the /copy page. Markup goes to the agent's thread once the owner has paused for
// SLIPWAY_YAYNAY_IDLE_S (20 s) or sends it; a failed send is retried like Yay/Nay's.
const copyLock = <T>(id: string, fn: () => Promise<T>) => withLock(`\0copy:${id}`, fn);
// Fires `change:<id>` whenever an item changes, for the page and `slipway copy wait`; a page's own
// save says which page made it (`tab`) and the item's `updated` after it.
const copyEvents = new EventEmitter().setMaxListeners(0);
const copyTimers = new Map<string, { timer: NodeJS.Timeout; due: number }>();
const copyFailures = new Map<string, { count: number; error: string; retry: number }>();
const copyIdle = () => config.yaynayIdleSeconds * 1000;

function scheduleCopy(item: copy.Item) {
  clearTimeout(copyTimers.get(item.id)?.timer);
  copyTimers.delete(item.id);
  if (!item.outbox.length) copyFailures.delete(item.id); // nothing left to retry (answered, taken back, read)
  const failure = copyFailures.get(item.id);
  const times = [copy.draftDue(item, copyIdle()), item.thread && item.outbox.length ? (failure?.retry ?? Date.now()) : null].filter((t) => t !== null);
  if (!times.length) return;
  const due = Math.min(...times);
  const timer = setTimeout(() => copyTick(item.id).catch((err) => console.error(`copy ${item.id}:`, err)), Math.max(0, due - Date.now())).unref();
  copyTimers.set(item.id, { timer, due });
}

/** Turns a rested draft (or any draft, `now`) into a round, with the owner's edits as their revision. */
function takeDraft(id: string, now = false): Promise<copy.Item | null> {
  return copyLock(id, async () => {
    const it = await copy.readItem(id);
    const due = it && copy.draftDue(it, copyIdle());
    if (it && copy.draftCounts(it) && (now || (due !== null && due <= Date.now())) && copy.takeDraft(it)) {
      await copy.writeItem(it);
      copyEvents.emit(`change:${id}`);
    }
    return it;
  });
}

/** Sends a rested draft as a round, then delivers what waits for the thread. */
function copyTick(id: string): Promise<copy.Item | null> {
  return withLock(`\0copy-send:${id}`, async () => {
    const item = await takeDraft(id);
    if (!item) return null;
    let error = "";
    for (const message of item.thread ? item.outbox : []) {
      try {
        const agent = nativeAgent(item.thread!);
        if (agent) {
          const sent = await withLock(`\0adapter:${agent}`, async () => {
            // A wait, revision or take-back can retire this round while another send is running.
            const fresh = await copy.readItem(id);
            if (fresh?.thread !== item.thread || !fresh?.outbox.some((m) => m.at === message.at && m.kind === message.kind)) return false;
            await sendReview(item.thread!, message.text, ["copy", id, message.kind, message.at]);
            return true;
          });
          if (!sent) continue;
        } else await t3Send(item.thread!, message.text);
        await copyLock(id, async () => {
          const it = await copy.readItem(id);
          if (!it) return;
          if (copy.markDelivered(it, [message])) await copy.writeItem(it);
          // Reopened while the approval was on its way: it arrived all the same, so the agent hears it's off.
          else if (message.kind === "approved" && !it.approved && copy.reopenedAfterSend(it)) await copy.writeItem(it);
        });
      } catch (err) {
        error = (err as Error).message;
        console.error(`copy ${id}: sending to thread ${item.thread} failed: ${error}`);
        break;
      }
    }
    const gone = !(await copy.readItem(id));
    const count = error && !gone ? (copyFailures.get(id)?.count ?? 0) + 1 : 0;
    if (count) copyFailures.set(id, { count, error, retry: Date.now() + Math.min(60_000 * 2 ** (count - 1), 600_000) });
    else copyFailures.delete(id);
    copyEvents.emit(`change:${id}`);
    const fresh = await copy.readItem(id);
    if (fresh) scheduleCopy(fresh);
    return fresh;
  });
}

// Where the owner's markup is, for the page's status line:
// - draft: `due` when it goes on its own (none while held or while a round is with the agent)
// - agent: sending (to the thread, at `due`), failed (`error`, retried at `due`), saved (no thread:
//   the agent collects it with `slipway copy wait`) or delivered (`at`)
function copyStatus(item: copy.Item) {
  const due = copy.draftDue(item, copyIdle());
  const draft = { due: due === null ? undefined : new Date(Math.max(due, Date.now())).toISOString(), held: !!item.draft?.held };
  const waiting = item.outbox.at(-1);
  const failure = copyFailures.get(item.id);
  const when = (ms?: number) => (ms ? new Date(Math.max(ms, Date.now())).toISOString() : undefined);
  let agent: { state: string; kind?: string; due?: string; error?: string; at?: string } | null = null;
  if (waiting && !item.thread) agent = { state: "saved", kind: waiting.kind };
  else if (waiting && failure) agent = { state: "failed", kind: waiting.kind, error: failure.error.replace(/^.*? exited \d+: (\[[\d:.]+\] )?(ERROR \(#\d+\): )?/, ""), due: when(failure.retry) };
  else if (waiting) agent = { state: "sending", kind: waiting.kind, due: when(copyTimers.get(item.id)?.due) };
  else if (item.delivered) agent = { state: "delivered", kind: item.delivered.kind, at: item.delivered.at };
  return { draft, agent };
}

const copyView = (item: copy.Item) => ({ ...copy.view(item), status: copyStatus(item), idleSeconds: config.yaynayIdleSeconds });

// The item for a caller that says what it already has (?have=<version>, empty at first): the whole
// item with its `version`, or, while that version still holds, only what the version doesn't cover
// (`same`). The version is a hash of the content itself, so a restore, a round taken back or an item
// made anew under the same id can't pass for what the caller has. `draftKnown`: the caller has this
// draft too, so it's left out. Without ?have= (the CLI, agents, the app) the reply is always whole.
function copyReply(item: copy.Item, url: URL, draftKnown: boolean) {
  const whole = copyView(item);
  const have = url.searchParams.get("have");
  if (have === null) return whole;
  const { updated, seen, unseen, draft, status, idleSeconds, ...rest } = whole;
  const version = sha256(JSON.stringify(rest)).toString("hex");
  if (have !== version) return { ...whole, version };
  return { id: item.id, version, same: true, updated, seen, unseen, status, idleSeconds, ...(draftKnown ? {} : { draft: draft ?? null }) };
}

// When an agent starts copy or answers a round: a push to the app (opening it on the Copy tab) and
// one note to SLIPWAY_NOTIFY_URL, opening the page.
function notifyCopy(item: copy.Item) {
  const rev = item.revisions.at(-1)!;
  const path = `/copy?item=${encodeURIComponent(item.id)}`;
  const page = `${serverUrl()}${path}`;
  const body = `${rev.n === 1 ? "New copy" : `Revision ${rev.n}`} · ${item.title}${rev.summary ? `: ${rev.summary}` : ""}`;
  push({ title: "Copy", body, server: serverUrl(), path, copy: item.id });
  if (!config.notifyUrl) return;
  const auth: Record<string, string> = config.notifyToken ? { authorization: `Bearer ${config.notifyToken}` } : {};
  fetch(config.notifyUrl, { method: "POST", body: `${body}\n${page}`, headers: { title: "Copy", click: page, tags: "pencil2", ...auth }, signal: AbortSignal.timeout(5000) }).catch(
    (err) => console.error(`notifying ${config.notifyUrl}:`, err.message),
  );
}

// /api/copy/... and the page's /copy/api/...: `parts` is what follows.
async function handleCopy(req: http.IncomingMessage, res: http.ServerResponse, asker: Asker, url: URL, parts: string[]) {
  const [resource, idName, action, file] = parts;
  const method = req.method ?? "GET";
  const agentOnly = () => {
    if (!asker.agent) throw new HttpError(403, "only agents (Slipway tokens) write copy and remove it");
  };
  const ownerOnly = () => {
    if (asker.agent) throw new HttpError(403, "only the owner marks up and approves copy");
  };
  // A change under the item's lock, then the page and waiting agents hear of it and the timers follow.
  // `saved`: the change is the caller's own draft, which it has.
  const change = async (fn: () => Promise<copy.Item>, saved = false) => {
    const item = await copyLock(id, fn);
    copyEvents.emit(`change:${id}`, saved && { tab: url.searchParams.get("tab"), updated: item.updated });
    scheduleCopy(item);
    return json(res, 200, copyReply(item, url, saved));
  };
  if (resource !== "items") return json(res, 404, { error: "not found" });
  if (!idName) {
    if (method === "GET") return json(res, 200, (await copy.listItems()).map(copy.overview));
    if (method === "POST") {
      agentOnly();
      const body = await readJson(req);
      const id = copy.checkId((body as { id?: unknown })?.id);
      const item = await copyLock(id, () => copy.create(body));
      copyEvents.emit(`change:${id}`);
      notifyCopy(item);
      return json(res, 201, { ...copyView(item), page: `${serverUrl()}/copy?item=${encodeURIComponent(id)}` });
    }
    return json(res, 404, { error: "not found" });
  }
  const id = copy.checkId(idName);
  if (!action && method === "GET") {
    // ?wait=<seconds> (at most 300): for an agent, until something waits for it (a round, an
    // approval); for the page, until the item changes from `since` (its `updated`). With ?tab=, the
    // page's own saves don't end the wait: their replies told it already.
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 300);
    let since = url.searchParams.get("since");
    const tab = url.searchParams.get("tab");
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(wait * 1000)]);
    let item: copy.Item | null;
    try {
      for (;;) {
        const changed = wait ? once(copyEvents, `change:${id}`, { signal }).catch(() => []) : undefined;
        item = await copy.readItem(id);
        const ready = !item || (asker.agent ? item.outbox.length > 0 : since !== item.updated);
        if (!changed || ready || signal.aborted) break;
        const [saved] = await changed;
        if (tab && saved?.tab === tab) since = saved.updated; // anything newer still ends the wait
        else if (!asker.agent) {
          item = await copy.readItem(id);
          break;
        }
      }
    } finally {
      stop.abort();
    }
    if (res.destroyed) return;
    if (!item) throw new HttpError(404, `no copy ${id}`);
    if (asker.agent && url.searchParams.has("wait") && item.outbox.length) {
      // `slipway copy wait` has read what waited for it, so its thread doesn't get it a second time.
      // (`show`, without ?wait, only looks.) Only what's still waiting under the lock counts as read.
      let read: copy.Message[] = [];
      item = await copyLock(id, async () => {
        const it = await copy.mustRead(id);
        read = [...it.outbox];
        if (read.length && copy.markDelivered(it, read)) await copy.writeItem(it);
        return it;
      });
      copyEvents.emit(`change:${id}`);
      scheduleCopy(item);
      if (read.length) return json(res, 200, { ...copyView(item), message: read.map((m) => m.text).join("\n\n---\n\n"), read: true });
    }
    return json(res, 200, copyReply(item, url, since === item.updated));
  }
  if (!action && method === "DELETE") {
    agentOnly();
    await copyLock(id, () => copy.removeItem(id));
    clearTimeout(copyTimers.get(id)?.timer);
    copyTimers.delete(id);
    copyFailures.delete(id);
    copyEvents.emit(`change:${id}`);
    return json(res, 200, { removed: id });
  }
  if (action === "media" && !file && method === "POST") {
    agentOnly();
    // Content-addressed and renamed into place, so uploads need no lock.
    return json(res, 201, { file: await yaynay.storeMediaIn(copy.mediaDir(id), req, config.maxUploadBytes) });
  }
  if (action === "media" && file && (method === "GET" || method === "HEAD")) {
    const found = copy.mediaFile(id, file);
    const info = found && (await stat(found).catch(() => null));
    if (!info) throw new HttpError(404, `no media ${file} in copy ${id}`);
    return sendFile(req, res, found, info.size, mediaVersion(found, info), yaynay.MEDIA_TYPES[path.extname(found)], "private, max-age=86400");
  }
  if (action === "revisions" && method === "POST") {
    agentOnly();
    const body = await readJson(req);
    let revised: copy.Item | undefined;
    const reply = await change(async () => (revised = await copy.revise(id, body)));
    notifyCopy(revised!);
    return reply;
  }
  if (action === "draft" && method === "PUT") {
    ownerOnly();
    const body = await readJson(req);
    return change(() => copy.saveDraft(id, body), true);
  }
  if (action === "send" && method === "POST") {
    ownerOnly();
    // The round exists at once; reaching the thread (which can take a while) carries on without the page.
    const sent = await copyLock(id, async () => {
      const it = await copy.mustRead(id);
      if (it.round) throw new HttpError(409, "the agent is revising; your markup goes with the next round");
      if (it.approved) throw new HttpError(409, "this copy is approved; reopen it to change it");
      if (copy.draftCounts(it) && copy.takeDraft(it)) await copy.writeItem(it);
      return it;
    });
    copyEvents.emit(`change:${id}`);
    copyTick(id).catch((err) => console.error(`copy ${id}:`, err));
    return json(res, 200, copyReply(sent, url, false));
  }
  if (action === "round" && method === "DELETE") {
    ownerOnly();
    return change(() => copy.takeBack(id));
  }
  if (action === "restore" && method === "POST") {
    ownerOnly();
    const { revision } = (await readJson(req)) as { revision?: unknown };
    return change(() => copy.restore(id, revision));
  }
  if (action === "approve" && (method === "POST" || method === "DELETE")) {
    ownerOnly();
    return change(() => (method === "POST" ? copy.approve(id) : copy.reopen(id)));
  }
  if (action === "seen" && method === "POST") {
    ownerOnly();
    const { revision } = (await readJson(req)) as { revision?: unknown };
    return change(() => copy.markSeen(id, revision));
  }
  json(res, 404, { error: "not found" });
}

// The web deck acts with the viewer's tailnet identity, which any page in their browser could
// borrow: changes need a JSON body (which cross-site pages can't send without a preflight this
// server never answers) and, when the browser says where they come from, this origin.
function sameOrigin(req: http.IncomingMessage) {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin") return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  return (req.headers["content-type"] ?? "").startsWith("application/json");
}

// A path's segments after the leading slash, decoded.
function segments(pathname: string) {
  try {
    return pathname.split("/").slice(1).map(decodeURIComponent);
  } catch {
    throw new HttpError(400, "bad path");
  }
}

const deckHtml = readFileSync(new URL("./yaynay.html", import.meta.url), "utf8");
// The copy page, with the word diff it shares with the server.
const copyHtml = readFileSync(new URL("./copy.html", import.meta.url), "utf8").replace(
  "/*COPY-DIFF*/",
  () => readFileSync(new URL("./copy-diff.js", import.meta.url), "utf8").replace(/^export /gm, ""),
);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function ago(iso: string) {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

function expiresIn(iso: string) {
  const hours = (Date.parse(iso) - Date.now()) / 3_600_000;
  return hours < 1 ? "within the hour" : hours < 48 ? `in ${Math.round(hours)}h` : `in ${Math.round(hours / 24)}d`;
}

// "main@a1b2c3d* · claude-code · 12m ago" (* = uncommitted changes)
function deployLine(r: ReleaseMeta, created: string) {
  const source = r.sha ? `${r.branch && r.branch !== "HEAD" ? `${r.branch}@` : ""}${r.sha}${r.dirty ? "*" : ""}` : "";
  const parts = [source, r.agent, r.by && r.by !== "owner" ? `via ${r.by}` : "", ago(created)];
  const line = parts.filter((p): p is string => !!p).map(esc);
  line[line.length - 1] = `<time datetime="${created}" title="${created.slice(0, 16).replace("T", " ")} UTC">${line.at(-1)}</time>`;
  return line.join(" · ");
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="60">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 42rem; margin: 1.5rem auto; padding: 0 1rem; }
  ul { list-style: none; padding: 0; margin: 0; }
  li { padding: .9rem 0; border-bottom: 1px solid #8884; }
  .top { display: flex; gap: .75rem; align-items: center; }
  .top a:first-of-type { font-weight: 600; font-size: 1.15rem; flex: 1; min-height: 44px; display: flex; align-items: center; }
  .dot { width: .6rem; height: .6rem; border-radius: 50%; background: #8888; flex: none; }
  .running { background: #2a2; } .crashed { background: #d33; } .starting { background: #db2; }
  .meta, .msg, .more { font-size: .85rem; opacity: .7; margin-top: .2rem; overflow-wrap: anywhere; }
  .more { opacity: 1; min-height: 44px; display: flex; align-items: center; }
  .current { font-weight: 600; } pre { white-space: pre-wrap; font-size: .8rem; opacity: .8; }
</style></head><body>${body}</body></html>`;
}

function dashboard(apps: Awaited<ReturnType<typeof listApps>>) {
  const rows = apps.map(
    (a) => `<li><div class="top"><span class="dot ${a.status ?? ""}" title="${a.status ?? a.kind}"></span>
      <a href="${esc(a.url)}">${esc(a.name)}</a><a class="more" href="/a/${a.name}">releases</a></div>
      <div class="meta">${a.kind}${a.status ? ` · ${a.status}` : ""} · ${deployLine(a.release, a.updated)}${
        a.expiresAt ? ` · expires ${expiresIn(a.expiresAt)}` : ""
      }</div>
      ${a.release.message || a.release.subject ? `<div class="msg">${esc(a.release.message ?? a.release.subject!)}</div>` : ""}</li>`,
  );
  return page("slipway", `<h1>slipway</h1>${apps.length ? `<ul>${rows.join("\n")}</ul>` : "<p>Nothing deployed yet.</p>"}`);
}

async function appPage(name: string, showLogs: boolean) {
  const rows = (await listReleases(name)).map(
    (r) => `<li class="${r.current ? "current" : ""}">${esc(r.id)}${r.current ? " (live)" : ""}
      <div class="meta">${deployLine(r, r.created)}${r.data ? " · data snapshot" : ""}</div>
      ${r.message || r.subject ? `<div class="msg">${esc(r.message ?? r.subject!)}</div>` : ""}</li>`,
  );
  const logs = showLogs ? `<h2>Log</h2><pre>${esc(await tailLog(name, 100))}</pre>` : "";
  return page(name, `<p><a href="/">← apps</a></p><h1><a href="${esc(appUrl(name))}">${esc(name)}</a></h1>
    <h2>Releases</h2><ul>${rows.join("\n")}</ul>${logs}`);
}

export async function startServer() {
  const token = await loadToken();
  await mkdir(path.join(config.home, "apps"), { recursive: true });
  if (config.sandbox === "systemd" && process.platform !== "linux") throw new Error("SLIPWAY_SANDBOX=systemd needs Linux");
  await reapOrphans();
  await reapUnits();
  const sweep = () => sweepExpired().catch((err) => console.error("sweeping expired apps:", err));
  await sweep();
  setInterval(sweep, config.sweepSeconds * 1000).unref();
  // Answers given before a restart that never reached their thread.
  for (const b of await yaynay.listBatches()) scheduleFlush(b);
  // Copy markup that rested, or never reached its thread, before a restart.
  for (const item of await copy.listItems()) scheduleCopy(item);

  const appName = (req: http.IncomingMessage): string | null => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!host.endsWith("." + config.domain)) return null;
    const name = host.slice(0, -config.domain.length - 1);
    return NAME_RE.test(name) ? name : null;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const name = appName(req);
      if (req.url?.startsWith("/api/") && !name) return await handleApi(req, res, token);
      const viewer = await viewerOf(req);
      if (name) {
        if (!mayView((await readMeta(name)).access, viewer)) return forbidden(res, name);
        return await serveApp(name, req, res, viewer);
      }
      if (req.url === "/" || req.url?.startsWith("/?")) {
        if (!isOwner(viewer)) return forbidden(res, "This dashboard");
        const html = dashboard(await listApps());
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      const pathname = new URL(req.url ?? "/", "http://x").pathname;
      if (pathname === "/yaynay" || pathname.startsWith("/yaynay/api/")) {
        if (!isOwner(viewer)) return forbidden(res, "Yay/Nay");
        if (pathname === "/yaynay") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
          return res.end(deckHtml);
        }
        if (!sameOrigin(req)) return json(res, 403, { error: "changes come from the deck itself" });
        const parts = segments(pathname).slice(2);
        return await handleYaynay(req, res, { agent: false, by: viewer?.login ?? "owner" }, new URL(req.url!, "http://x"), parts);
      }
      if (pathname === "/copy" || pathname.startsWith("/copy/api/")) {
        if (!isOwner(viewer)) return forbidden(res, "Copy");
        if (pathname === "/copy") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
          return res.end(copyHtml);
        }
        if (!sameOrigin(req)) return json(res, 403, { error: "changes come from the page itself" });
        const parts = segments(pathname).slice(2);
        return await handleCopy(req, res, { agent: false, by: viewer?.login ?? "owner" }, new URL(req.url!, "http://x"), parts);
      }
      const detail = /^\/a\/([a-z0-9-]+)$/.exec(req.url ?? "");
      if (detail && NAME_RE.test(detail[1]) && existsSync(currentDir(detail[1]))) {
        if (!isOwner(viewer)) return forbidden(res, "This dashboard");
        // Logs can hold anything an app printed: only for a verified, listed owner.
        const html = await appPage(detail[1], !!viewer && config.owners.includes(viewer.login));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      json(res, 404, { error: "not found" });
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err);
      if (!res.headersSent) json(res, (err as HttpError).status ?? 500, { error: (err as Error).message });
      else res.end();
    }
  });

  // WebSocket / upgrade passthrough for process apps (dev servers, HMR, realtime).
  server.on("upgrade", async (req, socket, head) => {
    // Node drops its own error handler on upgrade; without one, a client reset while
    // the app starts would crash the server.
    socket.on("error", () => socket.destroy());
    try {
      const name = appName(req);
      const manifest: Manifest = name ? await readManifest(currentDir(name)) : {};
      if (!name || !manifest.start) return socket.destroy();
      const viewer = await viewerOf(req);
      if (!mayView((await readMeta(name)).access, viewer)) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      const entry = await ensureRunning(name, manifest);
      await entry.ready;
      if (socket.destroyed) return;
      entry.sockets.add(socket);
      clearTimeout(entry.idleTimer);
      socket.on("close", () => {
        entry.sockets.delete(socket);
        settle(name, entry);
      });
      const up = net.connect(entry.port, "127.0.0.1", () => {
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (!/^(tailscale-user-|x-slipway-proxy$)/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        if (viewer) for (const [k, v] of Object.entries(identityHeaders(viewer))) lines.push(`${k}: ${v}`);
        up.write(lines.join("\r\n") + "\r\n\r\n");
        up.write(head);
        socket.pipe(up).pipe(socket);
      });
      up.on("error", () => socket.destroy());
      up.on("close", () => socket.destroy());
      socket.on("close", () => up.destroy());
    } catch {
      socket.destroy();
    }
  });

  const shutdown = async () => {
    shuttingDown = true; // from here on no process starts, and drains end
    await Promise.all([...processes].map(stopEntry));
    await Promise.allSettled([...replacing.values(), ...[...retiring.values()].map((r) => r.gone)]);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await new Promise<void>((resolve) => server.listen(config.port, config.host, resolve));
  console.log(`slipway listening on http://${config.host}:${config.port}`);
  console.log(`apps served at ${appUrl("<name>")}`);
  console.log(`state in ${config.home}`);
  return server;
}
