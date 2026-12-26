import { MEDIA_RE, isVideo } from "./media.ts";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, statSync, type Stats as FileStat } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checkThread } from "./agents.ts";
import { config } from "./config.ts";
import { HttpError } from "./errors.ts";

// Yay/Nay: agents put small steering questions in front of the owner (a pitch, a few images, a
// short clip, a page, a question with options), who answers each with a swipe on the phone. Each
// verdict is saved at once; the server then sends one summary per batch into the agent's session,
// or the agent waits for the batch (`slipway yaynay wait`).
//
// Kept per batch in yaynay/<batch>/batch.json, its media beside it in media/ (content-addressed).
// Callers serialise changes to one batch.

export const STAGES = ["decision", "pitch", "storyboard", "clip", "preview"] as const;
export const KINDS = ["pitch", "media", "url", "choice", "compare", "text"] as const;
// "unclear": the owner didn't understand the question; the agent asks again, more plainly.
// "reply": the owner's own answer, in words (typed or dictated), in `note`.
export const VERDICTS = ["yay", "nay", "maybe", "choice", "unclear", "reply"] as const;
export type Verdict = {
  verdict: (typeof VERDICTS)[number];
  choice?: string; // the option's id, for choice / compare cards
  reason?: string; // a chip after a nay ("wrong direction", "weak hook", ...)
  note?: string;
  at: string;
  by: string;
  reviewId?: string; // Keep a standalone send separate from later answers, including after restart.
  queuedRunId?: string; // T3 already accepted this summary. Only its promotion may be retried.
  flushed?: string; // when it reached the agent: in its thread, or read with `slipway yaynay wait`
};
export type CardOption = {
  id: string;
  label: string;
  description?: string;
  media?: string[]; // 1-4 images or 1 video uploaded to the batch
  url?: string; // live mockup/preview URL
  app?: string; // deployed Slipway app on the same server
  path?: string; // optional path inside that app, e.g. /settings
};
export type Card = {
  id: string;
  ref?: string; // the agent's own id for what the card shows
  channel: string;
  stage: (typeof STAGES)[number];
  question: string;
  kind: (typeof KINDS)[number];
  title?: string;
  hook?: string;
  details?: string;
  media: string[]; // files in the batch's media/
  url?: string;
  app?: string; // deployed Slipway app on the same server
  path?: string; // optional path inside that app
  options?: CardOption[];
  reasons?: string[]; // optional custom nay reason chips
  thread?: string; // the session the verdict goes to
  created: string;
  verdict?: Verdict;
};
export type Batch = {
  batch: string;
  created: string;
  updated: string;
  cards: Card[];
  sent?: string; // the owner tapped "Send now" (cleared when new cards arrive)
};

const BATCH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export { MEDIA_RE, isVideo } from "./media.ts";
const CARD_RE = /^[0-9a-f]{8}$/;
const MAX_CARDS = 200; // per batch
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 60;

export const MEDIA_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
};

export const root = () => path.join(config.home, "yaynay");
const batchDir = (batch: string) => path.join(root(), batch);
const batchFile = (batch: string) => path.join(batchDir(batch), "batch.json");
export const mediaFile = (batch: string, file: string) => (MEDIA_RE.test(file) ? path.join(batchDir(batch), "media", file) : null);

export function checkBatch(batch: unknown): string {
  if (typeof batch !== "string" || !BATCH_RE.test(batch)) {
    throw new HttpError(400, "a batch is letters, digits, dots, dashes and underscores (at most 100), such as ss-pitches-2026-11-26");
  }
  return batch;
}

export async function readBatch(batch: string): Promise<Batch | null> {
  const text = await readFile(batchFile(batch), "utf8").catch(() => null);
  return text ? JSON.parse(text) : null;
}

function statOf(file: string) {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined; // unreadable, as in readBatch
  }
}

async function writeBatch(b: Batch) {
  b.updated = new Date().toISOString();
  await mkdir(batchDir(b.batch), { recursive: true });
  const tmp = `${batchFile(b.batch)}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(b, null, 2) + "\n");
  await rename(tmp, batchFile(b.batch));
}

// Batches as listBatches last read them, by file, so a poll parses only what changed. The file's stat decides, not
// the writer: a failed write, or a backup restored under a running server, needs nothing here. ctime, as restoring
// a file can bring back its old mtime; the inode, as moving a directory into place keeps its files' ctime.
type Read = { name: string; file: string; stat: FileStat; batch: Batch | null };
let lastRead = new Map<string, Read>();

/** Every batch with cards, newest first. Shared between callers, so read-only: changes start from readBatch's own copy. */
export async function listBatches(): Promise<Batch[]> {
  const dir = root();
  const names = (await readdir(dir).catch(() => [])).filter((n) => BATCH_RE.test(n));
  const reads: Read[] = [];
  let pause = performance.now() + 5;
  for (const name of names) {
    // Sync, as async stats cost several times the CPU; other requests get a turn every 5 ms, should the disk be slow.
    if (performance.now() > pause) {
      await new Promise((resolve) => setImmediate(resolve));
      pause = performance.now() + 5;
    }
    const file = `${dir}/${name}/batch.json`; // batchFile's path.join adds up over many batches
    const stat = statOf(file);
    if (!stat) continue;
    const last = lastRead.get(file);
    const same = last && last.stat.ino === stat.ino && last.stat.ctimeMs === stat.ctimeMs && last.stat.size === stat.size;
    reads.push(same ? last : { name, file, stat, batch: null });
  }
  // Read after their stat, so a write in between shows as a change next time.
  await Promise.all(reads.filter((r) => !r.batch).map(async (r) => void (r.batch = await readBatch(r.name))));
  // One that couldn't be read isn't kept, so it is tried again next time.
  lastRead = new Map(reads.filter((r) => r.batch).map((r) => [r.file, r]));
  const batches = reads.map((r) => r.batch).filter((b): b is Batch => !!b?.cards.length);
  return batches.sort((a, b) => b.created.localeCompare(a.created));
}

export async function removeBatch(batch: string) {
  if (!(await readBatch(batch))) throw new HttpError(404, `no batch ${batch}`);
  await rm(batchDir(batch), { recursive: true, force: true });
}

export const finished = (b: Batch) => b.cards.length > 0 && b.cards.every((c) => c.verdict);

/** Answers that haven't reached an agent yet. */
export const undelivered = (b: Batch) => b.cards.filter((c) => c.verdict && !c.verdict.flushed);

/** When a waiting agent gets the answers it hasn't read (cards without a thread): once answering has paused
 * for SLIPWAY_YAYNAY_IDLE_S, as a thread gets its summary. Milliseconds since the epoch, or null with none to read. */
export function pausedAt(b: Batch): number | null {
  if (!undelivered(b).some((c) => !c.thread)) return null;
  return Math.max(...b.cards.map((c) => (c.verdict ? Date.parse(c.verdict.at) : 0))) + config.yaynayIdleSeconds * 1000;
}

/** `slipway yaynay wait` returns: the batch is finished, or it has answers the agent hasn't read and the
 * owner sent them or answering has paused. Waiting again then waits for the next answers. */
export const ready = (b: Batch, now = Date.now()) =>
  finished(b) || (undelivered(b).length > 0 && (!!b.sent || (pausedAt(b) ?? Infinity) <= now));

// --- media -------------------------------------------------------------------

/** Stores an uploaded image or video (MP4/MOV, at most a minute) in the batch; returns its file name. */
export const storeMedia = (batch: string, body: NodeJS.ReadableStream, maxBytes: number) =>
  storeMediaIn(path.join(batchDir(batch), "media"), body, maxBytes, MAX_VIDEO_SECONDS);

/** Stores an uploaded image or video (MP4/MOV, at most `maxSeconds`) in `dir`, named by its content; returns its file name. */
export async function storeMediaIn(dir: string, body: NodeJS.ReadableStream, maxBytes: number, maxSeconds = Infinity): Promise<string> {
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `upload-${randomBytes(6).toString("hex")}.tmp`);
  const hash = createHash("sha256");
  let bytes = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) return callback(new HttpError(413, `the file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(body, count, createWriteStream(tmp));
    const ext = await sniff(tmp);
    if (!ext) throw new HttpError(415, "media are JPEG, PNG, GIF or WebP images, or MP4/MOV videos");
    if (isVideo(`x.${ext}`)) {
      const seconds = await mp4Seconds(tmp);
      if (seconds === null) throw new HttpError(415, "could not read the video's length; send an MP4 or MOV");
      if (seconds > maxSeconds) throw new HttpError(413, `the video is ${Math.round(seconds)} s; keep it to ${maxSeconds} s`);
    } else if (bytes > MAX_IMAGE_BYTES) throw new HttpError(413, "images are at most 20 MB");
    const file = `${hash.digest("hex").slice(0, 16)}.${ext}`;
    await rename(tmp, path.join(dir, file));
    return file;
  } finally {
    await rm(tmp, { force: true });
  }
}

async function sniff(file: string): Promise<string | null> {
  const handle = await open(file);
  try {
    const { buffer: b } = await handle.read(Buffer.alloc(16), 0, 16, 0);
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
    if (b.subarray(0, 4).toString("hex") === "89504e47") return "png";
    if (b.subarray(0, 4).toString("latin1") === "GIF8") return "gif";
    if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
    if (b.subarray(4, 8).toString("latin1") === "ftyp") return b.subarray(8, 12).toString("latin1") === "qt  " ? "mov" : "mp4";
    return null;
  } finally {
    await handle.close();
  }
}

/** An MP4/MOV's length, from its movie header (moov/mvhd), wherever in the file the moov is. */
export async function mp4Seconds(file: string): Promise<number | null> {
  const handle = await open(file);
  try {
    const { size } = await handle.stat();
    const read = async (pos: number, length: number) => (await handle.read(Buffer.alloc(length), 0, length, pos)).buffer;
    // Boxes in [start, end): returns the first of `type`, as [content start, end].
    const find = async (start: number, end: number, type: string): Promise<[number, number] | null> => {
      for (let pos = start; pos + 8 <= end; ) {
        const head = await read(pos, 16);
        let boxSize = head.readUInt32BE(0);
        let header = 8;
        if (boxSize === 1) [boxSize, header] = [Number(head.readBigUInt64BE(8)), 16];
        else if (boxSize === 0) boxSize = end - pos;
        if (boxSize < header) return null;
        if (head.subarray(4, 8).toString("latin1") === type) return [pos + header, Math.min(pos + boxSize, end)];
        pos += boxSize;
      }
      return null;
    };
    const moov = await find(0, size, "moov");
    const mvhd = moov && (await find(moov[0], moov[1], "mvhd"));
    if (!mvhd) return null;
    const h = await read(mvhd[0], 32);
    const [scale, duration] = h[0] === 1 ? [h.readUInt32BE(20), Number(h.readBigUInt64BE(24))] : [h.readUInt32BE(12), h.readUInt32BE(16)];
    return scale ? duration / scale : null;
  } finally {
    await handle.close();
  }
}

// --- cards -------------------------------------------------------------------

const text = (v: unknown, max: number, what: string, required = false): string | undefined => {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, `${what} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new HttpError(400, `${what} must be text`);
  const t = v.trim();
  if (t.length > max) throw new HttpError(400, `${what} is ${t.length} characters; keep it to ${max}`);
  return t || undefined;
};

const APP_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function cleanMediaList(given: unknown, label = "media"): string[] {
  if (given === undefined) return [];
  if (!Array.isArray(given) || !given.every((m) => typeof m === "string" && MEDIA_RE.test(m))) {
    throw new HttpError(400, `${label} are files uploaded to the batch first (slipway yaynay push does this)`);
  }
  const videos = given.filter(isVideo).length;
  if (given.length > 4 || (videos && given.length > 1)) throw new HttpError(400, `${label} are 1-4 images or one video`);
  return given as string[];
}

function cleanUrl(given: unknown, label = "url"): string | undefined {
  const url = text(given, 2000, label);
  if (url && !/^https?:\/\/\S+$/.test(url)) throw new HttpError(400, `${label} must be an http(s) URL`);
  return url;
}

function cleanApp(given: unknown, label = "app"): string | undefined {
  const app = text(given, 63, label);
  if (app && !APP_RE.test(app)) throw new HttpError(400, `${label} must be a valid Slipway app name`);
  return app;
}

function cleanPath(given: unknown, label = "path"): string | undefined {
  const p = text(given, 200, label);
  if (p && !/^\/\S*$/.test(p)) throw new HttpError(400, `${label} must start with /`);
  return p;
}

function cleanReasons(given: unknown): string[] | undefined {
  if (given === undefined) return undefined;
  if (!Array.isArray(given) || !given.length || given.length > 8) throw new HttpError(400, "reasons are 1-8 short strings");
  return given.map((r, i) => text(r, 40, `reason ${i + 1}`, true)!);
}

/** A card as an agent wrote it, checked; `thread` is the push's default. Media must already be uploaded. */
export function cleanCard(given: unknown, thread: string | undefined): { batch: string; card: Card } {
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw new HttpError(400, "each card is an object");
  const c = given as Record<string, unknown>;
  const batch = checkBatch(c.batch);
  const options = c.options === undefined ? undefined : cleanOptions(c.options);
  const media = cleanMediaList(c.media);
  const url = cleanUrl(c.url);
  const app = cleanApp(c.app);
  const appPath = cleanPath(c.path);
  const reasons = cleanReasons(c.reasons);
  const hasRichOptions = !!options?.some((o) => o.media?.length || o.url || o.app);
  const kind = (c.kind ?? (options ? (hasRichOptions ? "compare" : "choice") : url || app ? "url" : media.length ? "media" : "text")) as Card["kind"];
  if (!KINDS.includes(kind)) throw new HttpError(400, `kind is one of ${KINDS.join(", ")}`);
  const stage = (c.stage ?? "decision") as Card["stage"];
  if (!STAGES.includes(stage)) throw new HttpError(400, `stage is one of ${STAGES.join(", ")}`);
  if ((kind === "choice" || kind === "compare") && !options) throw new HttpError(400, `a ${kind} card needs options`);
  if (kind === "url" && !url && !app) throw new HttpError(400, "a url card needs a url or app");
  if (kind === "media" && !media.length) throw new HttpError(400, "a media card needs media");
  const card: Card = {
    id: randomBytes(4).toString("hex"),
    ref: text(c.ref, 64, "ref"),
    channel: text(c.channel, 60, "channel") ?? "general",
    stage,
    question: text(c.question, 140, "question", true)!,
    kind,
    title: text(c.title, 120, "title"),
    hook: text(c.hook, 280, "hook"),
    details: text(c.details, 4000, "details"),
    media,
    url,
    app,
    path: appPath,
    options,
    reasons,
    thread: checkThread(c.thread) ?? thread,
    created: new Date().toISOString(),
  };
  return { batch, card };
}

function cleanOptions(given: unknown): CardOption[] {
  if (!Array.isArray(given) || given.length < 2 || given.length > 6) throw new HttpError(400, "options are 2-6 {id, label} objects");
  const options: CardOption[] = given.map((raw, i) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const opt: CardOption = {
      id: text(o.id, 20, `option ${i + 1}'s id`, true)!,
      label: text(o.label, 80, `option ${i + 1}'s label`, true)!,
    };
    const description = text(o.description, 280, `option ${i + 1}'s description`);
    if (description) opt.description = description;
    const media = cleanMediaList(o.media, `option ${i + 1}'s media`);
    if (media.length) opt.media = media;
    const url = cleanUrl(o.url, `option ${i + 1}'s url`);
    if (url) opt.url = url;
    const app = cleanApp(o.app, `option ${i + 1}'s app`);
    if (app) opt.app = app;
    const appPath = cleanPath(o.path, `option ${i + 1}'s path`);
    if (appPath) opt.path = appPath;
    return opt;
  });
  if (new Set(options.map((o) => o.id)).size !== options.length) throw new HttpError(400, "option ids must differ");
  return options;
}

/** Every media file referenced by a card (top-level or per-option). */
export function cardMedia(c: Card): string[] {
  return [...c.media, ...(c.options ?? []).flatMap((o) => o.media ?? [])];
}

/** Adds checked cards to a batch, creating it. Returns whether the batch was waiting on nothing before (so it's worth a push). */
export async function appendCards(batch: string, cards: Card[]): Promise<{ batch: Batch; fresh: boolean }> {
  for (const file of cards.flatMap(cardMedia)) {
    if (!(await stat(mediaFile(batch, file)!).catch(() => null))?.isFile()) throw new HttpError(400, `media ${file} was not uploaded to batch ${batch}`);
  }
  const now = new Date().toISOString();
  const b = (await readBatch(batch)) ?? { batch, created: now, updated: now, cards: [] };
  if (b.cards.length + cards.length > MAX_CARDS) throw new HttpError(409, `a batch holds at most ${MAX_CARDS} cards`);
  const fresh = b.cards.every((c) => c.verdict);
  b.cards.push(...cards);
  b.sent = undefined;
  await writeBatch(b);
  return { batch: b, fresh };
}

function cardOf(b: Batch | null, id: string) {
  const card = CARD_RE.test(id) ? b?.cards.find((c) => c.id === id) : undefined;
  if (!b || !card) throw new HttpError(404, `no card ${id} in batch ${b?.batch ?? "?"}`);
  return card;
}

/** The owner's answer to a card (again, to add a reason or note). */
export async function setVerdict(batch: string, id: string, given: unknown, by: string): Promise<{ batch: Batch; card: Card }> {
  const b = await readBatch(batch);
  const card = cardOf(b, id);
  const v = (given ?? {}) as Record<string, unknown>;
  const verdict = v.verdict as Verdict["verdict"];
  if (!VERDICTS.includes(verdict)) throw new HttpError(400, `verdict is one of ${VERDICTS.join(", ")}`);
  const choice = verdict === "choice" ? text(v.choice, 20, "choice", true) : undefined;
  if (choice && !card.options?.some((o) => o.id === choice)) throw new HttpError(400, `no option ${choice} on card ${id}`);
  if (verdict === "choice" && !card.options) throw new HttpError(400, "only choice cards take a choice");
  const note = text(v.note, 4000, "note", verdict === "reply");
  card.verdict = { verdict, choice, reason: text(v.reason, 40, "reason"), note, at: new Date().toISOString(), by };
  await writeBatch(b!);
  return { batch: b!, card };
}

/** Undo: the card goes back in the deck. */
export async function clearVerdict(batch: string, id: string): Promise<Batch> {
  const b = await readBatch(batch);
  cardOf(b, id).verdict = undefined;
  await writeBatch(b!);
  return b!;
}

export async function markSent(batch: string): Promise<Batch> {
  const b = await readBatch(batch);
  if (!b) throw new HttpError(404, `no batch ${batch}`);
  b.sent = new Date().toISOString();
  await writeBatch(b);
  return b;
}

/** Keep a queued summary separate from later answers for the same thread. */
export function unflushed(b: Batch) {
  const groups = Map.groupBy(undelivered(b).filter((c) => c.thread), (c) => JSON.stringify([c.thread, c.verdict!.queuedRunId, c.verdict!.reviewId]));
  return Array.from(groups.values(), (cards) => ({ thread: cards[0].thread!, queuedRunId: cards[0].verdict!.queuedRunId, cards }));
}

/** Reserve an immutable group before a native send. Later answers get a new operation key. */
export async function reserveReview(batch: string, cards: Card[]) {
  const reviewId = cards[0].verdict!.reviewId ?? randomBytes(16).toString("hex");
  const current = await recordDelivery(batch, cards, { reviewId });
  return { reviewId, cards: current };
}

export const markQueued = (batch: string, sent: Card[], queuedRunId: string) => recordDelivery(batch, sent, { queuedRunId });
export const markFlushed = (batch: string, sent: Card[]) => recordDelivery(batch, sent, { flushed: new Date().toISOString(), queuedRunId: undefined, reviewId: undefined });

/** Only record delivery for answers as they were when sent (same `at`). */
async function recordDelivery(batch: string, sent: Card[], receipt: Pick<Verdict, "flushed" | "queuedRunId" | "reviewId">) {
  const b = await readBatch(batch);
  if (!b) return [];
  const changed: Card[] = [];
  for (const c of b.cards) {
    const was = sent.find((s) => s.id === c.id);
    if (was && c.verdict && !c.verdict.flushed && c.verdict.at === was.verdict?.at) {
      Object.assign(c.verdict, receipt);
      changed.push(c);
    }
  }
  if (changed.length) await writeBatch(b);
  return changed;
}

// --- reading -----------------------------------------------------------------

const pct = (yay: number, nay: number) => (yay + nay ? `${Math.round((100 * yay) / (yay + nay))}%` : "–");

function tally(cards: Card[]) {
  const t = { yay: 0, nay: 0, maybe: 0, choice: 0, unclear: 0, reply: 0 };
  for (const c of cards) if (c.verdict) t[c.verdict.verdict]++;
  return t;
}

/** One line per answer: YAY/NAY/MAYBE or the chosen option, id, title, reason, note. */
export function verdictLine(c: Card): string {
  const v = c.verdict;
  if (!v) return `- (unanswered) \`${c.id}\` ${c.title ?? c.question}`;
  const label = v.verdict === "choice" ? `CHOICE ${c.options?.find((o) => o.id === v.choice)?.label ?? v.choice} (${v.choice})` : v.verdict.toUpperCase();
  const parts = [`**${label}**`, `\`${c.id}\``, ...(c.ref ? [`ref ${c.ref}`] : []), c.title ?? c.question];
  if (v.reason) parts.push(`[${v.reason}]`);
  if (v.note) parts.push(`“${v.note.replaceAll("\n", " ")}”`);
  return `- ${parts.join(" · ")}`;
}

/** The Markdown an agent gets: the batch, its channels and like rate, then one line per card given. */
export function summary(b: Batch, cards: Card[], standalone = false): string {
  const t = tally(b.cards);
  const answered = b.cards.filter((c) => c.verdict).length;
  const channels = [...new Set(b.cards.map((c) => c.channel))].join(", ");
  const state = finished(b) ? "finished" : `${answered}/${b.cards.length} answered`;
  return [
    // A native retry must keep its message even when other cards have since been answered.
    standalone ? `**Yay/Nay: ${b.batch}**` : `**Yay/Nay: ${b.batch}** · ${channels} · like rate ${pct(t.yay, t.nay)} (${t.yay} yay, ${t.nay} nay) · ${state}`,
    "",
    ...cards.map(verdictLine),
    "",
    ...(cards.some((c) => c.verdict?.verdict === "unclear")
      ? ["The owner didn't understand the UNCLEAR cards. Rewrite each as a plainer question (what is being decided, in everyday words) and push it again as a new card.", ""]
      : []),
    `Details: \`slipway yaynay wait ${b.batch} --json\``,
  ].join("\n");
}

export type Stats = {
  channel: string;
  stages: { stage: string; yay: number; nay: number; maybe: number; choice: number; unclear: number; reply: number; likeRate: number | null }[];
  yay: number;
  nay: number;
  likeRate: number | null;
  nayReasons: { reason: string; count: number }[];
};

/** Like rate (yay / (yay + nay)) per channel and stage, and the most common reasons for a nay. */
export function stats(batches: Batch[], channel?: string): Stats[] {
  const cards = batches.flatMap((b) => b.cards).filter((c) => c.verdict && (!channel || c.channel === channel));
  const rate = (yay: number, nay: number) => (yay + nay ? Math.round((1000 * yay) / (yay + nay)) / 1000 : null);
  return [...new Set(cards.map((c) => c.channel))].sort().map((ch) => {
    const mine = cards.filter((c) => c.channel === ch);
    const stages = STAGES.filter((s) => mine.some((c) => c.stage === s)).map((stage) => {
      const t = tally(mine.filter((c) => c.stage === stage));
      return { stage, ...t, likeRate: rate(t.yay, t.nay) };
    });
    const t = tally(mine);
    const reasons = new Map<string, number>();
    for (const c of mine) if (c.verdict?.verdict === "nay" && c.verdict.reason) reasons.set(c.verdict.reason, (reasons.get(c.verdict.reason) ?? 0) + 1);
    const nayReasons = [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count).slice(0, 5);
    return { channel: ch, stages, yay: t.yay, nay: t.nay, likeRate: rate(t.yay, t.nay), nayReasons };
  });
}

/** Answered cards, the latest answer first, with their batch: `limit` of them, answered before `before` (the
 * last page's `next`) if given. `next` is there while there are more. */
export function history(batches: Batch[], before?: string, limit = 100) {
  const answered = batches
    .flatMap((b) => b.cards.filter((c) => c.verdict && (!before || c.verdict.at < before)).map((c) => ({ batch: b.batch, ...c })))
    .sort((a, b) => b.verdict!.at.localeCompare(a.verdict!.at));
  const answers = answered.slice(0, limit);
  return { answers, next: answered.length > limit ? answers.at(-1)!.verdict!.at : undefined };
}

/** What the list shows of a batch. */
export function overview(b: Batch) {
  const t = tally(b.cards);
  return {
    batch: b.batch,
    created: b.created,
    updated: b.updated,
    channels: [...new Set(b.cards.map((c) => c.channel))],
    threads: [...new Set(b.cards.map((c) => c.thread).filter(Boolean))],
    cards: b.cards.length,
    answered: b.cards.filter((c) => c.verdict).length,
    ...t,
    finished: finished(b),
    sent: b.sent,
    ready: ready(b),
  };
}
