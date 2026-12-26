import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";
import { edits } from "./copy-diff.js";
import { HttpError } from "./errors.ts";
import { isVideo, MEDIA_RE, THREAD_RE } from "./yaynay.ts";

// Copy: one piece of text (a post, a paragraph) that the owner and an agent work on in place. The
// agent writes whole revisions; the owner marks the text up where it stands (comments on words,
// instructions typed into it, notes on the whole post, and edits of their own) and never writes
// the copy into a chat. Markup is a draft, saved as it's made; once the owner pauses (or sends it)
// it goes to the agent's T3 thread as one round, and the text stays locked until the agent's next
// revision answers it. The /copy page diffs each revision against the last and animates it.
//
// Kept per item in copy/<item>/item.json, its media beside it in media/ (content-addressed).
// Callers serialise changes to one item.

export const PLATFORMS = ["linkedin", "x", "plain"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** The agent's reason for a change: `quote` is words of the new text, or of the text it cut. */
export type Reason = { quote: string; why: string };
/** An instruction the owner typed into the text, at a character offset into it. */
export type Chip = { id: string; at: number; text: string };
/** A comment on words of the text; `lost` once a revision no longer has them. */
export type Comment = { id: string; start: number; end: number; quote: string; text: string; lost?: boolean };
export type Note = { id: string; text: string };
export type Markup = { chips: Chip[]; comments: Comment[]; notes: Note[] };
export type Revision = {
  n: number;
  by: "agent" | "owner";
  text: string;
  summary?: string;
  reasons?: Reason[];
  markup?: Markup; // an agent revision: the round it answers (anchored in the revision before it)
  restored?: number; // an owner revision that brought an earlier one back
  at: string;
};
/** The owner's markup on revision `base`, not sent yet. `text` holds their own edits. */
export type Draft = Markup & { base: number; text: string; held?: boolean; updated: string };
/** Markup sent to the agent, waiting for the revision that answers it. */
export type Round = Markup & { base: number; sent: string; delivered?: string };
/** Messages for the agent's thread not delivered yet. */
export type Message = { kind: "round" | "approved" | "reopened"; text: string; at: string };
export type Item = {
  id: string;
  title: string;
  platform: Platform;
  author?: string; // shown on the post, as it would be on the platform
  thread?: string; // the T3 thread rounds go to
  media: string[];
  created: string;
  updated: string;
  revisions: Revision[];
  draft?: Draft;
  round?: Round;
  outbox: Message[];
  delivered?: { kind: Message["kind"]; at: string }; // the last message that reached the agent
  approved?: { revision: number; at: string };
  seen: number; // the newest revision the owner has seen arrive
};

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_TEXT = 10_000;
const MAX_REVISIONS = 300;
export const LIMITS: Record<Platform, string> = {
  linkedin: "LinkedIn shows about the first 210 characters (three lines) before “…see more”; a post can be up to 3,000.",
  x: "X allows 280 characters and counts every link as 23.",
  plain: "",
};
const PLATFORM_NAMES: Record<Platform, string> = { linkedin: "LinkedIn post", x: "X post", plain: "text" };

export const root = () => path.join(config.home, "copy");
const itemDir = (id: string) => path.join(root(), id);
const itemFile = (id: string) => path.join(itemDir(id), "item.json");
export const mediaDir = (id: string) => path.join(itemDir(id), "media");
export const mediaFile = (id: string, file: string) => (MEDIA_RE.test(file) ? path.join(mediaDir(id), file) : null);

export function checkId(id: unknown): string {
  if (typeof id !== "string" || !ID_RE.test(id)) {
    throw new HttpError(400, "a copy id is letters, digits, dots, dashes and underscores (at most 100), such as hackathon-linkedin");
  }
  return id;
}

export async function readItem(id: string): Promise<Item | null> {
  const text = await readFile(itemFile(id), "utf8").catch(() => null);
  return text ? JSON.parse(text) : null;
}

export async function mustRead(id: string): Promise<Item> {
  const item = await readItem(id);
  if (!item) throw new HttpError(404, `no copy ${id}`);
  return item;
}

export async function writeItem(item: Item) {
  // Always later than the last, even within a millisecond: the page's long poll goes by it.
  item.updated = new Date(Math.max(Date.now(), (Date.parse(item.updated) || 0) + 1)).toISOString();
  await mkdir(itemDir(item.id), { recursive: true });
  const tmp = `${itemFile(item.id)}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(item, null, 2) + "\n");
  await rename(tmp, itemFile(item.id));
}

/** Every item, the newest first (a stable order, so the page's number keys keep their items). */
export async function listItems(): Promise<Item[]> {
  const names = (await readdir(root()).catch(() => [])).filter((n) => ID_RE.test(n));
  const items = (await Promise.all(names.map(readItem))).filter((i): i is Item => !!i);
  return items.sort((a, b) => b.created.localeCompare(a.created));
}

export async function removeItem(id: string) {
  await mustRead(id);
  await rm(itemDir(id), { recursive: true, force: true });
}

const latest = (item: Item) => item.revisions.at(-1)!;
const now = () => new Date().toISOString();

// --- checking what callers send ----------------------------------------------

function str(v: unknown, max: number, what: string, required = false): string | undefined {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, `${what} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new HttpError(400, `${what} must be text`);
  if (v.length > max) throw new HttpError(400, `${what} is ${v.length} characters; keep it to ${max}`);
  return v;
}

/** The copy itself: line endings normalised, no trailing whitespace at the end. */
function copyText(v: unknown, what = "text"): string {
  const t = str(v, MAX_TEXT + 1000, what, true)!.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (!t.trim()) throw new HttpError(400, `${what} is empty`);
  if (t.length > MAX_TEXT) throw new HttpError(400, `${what} is ${t.length} characters; keep it to ${MAX_TEXT}`);
  return t;
}

const markId = (v: unknown, what: string) => {
  const id = str(v, 40, `${what}'s id`, true)!;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HttpError(400, `${what}'s id is letters, digits, dashes and underscores`);
  return id;
};

function list(v: unknown, max: number, what: string): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) throw new HttpError(400, `${what} is a list of at most ${max}`);
  return v;
}

const offset = (v: unknown, max: number, what: string) => {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > max) throw new HttpError(400, `${what} is outside the text`);
  return v as number;
};

/** Markup as the page sends it, checked against the text it's on. */
function cleanMarkup(given: Record<string, unknown>, text: string): Markup {
  const chips = list(given.chips, 50, "chips").map((raw, i) => {
    const c = (raw ?? {}) as Record<string, unknown>;
    const what = `instruction ${i + 1}`;
    return { id: markId(c.id, what), at: offset(c.at, text.length, `${what}'s place`), text: str(c.text, 1000, what, true)!.trim() };
  });
  const comments = list(given.comments, 100, "comments").map((raw, i) => {
    const c = (raw ?? {}) as Record<string, unknown>;
    const what = `comment ${i + 1}`;
    const body = str(c.text, 2000, what, true)!.trim();
    if (c.lost === true) {
      return { id: markId(c.id, what), start: 0, end: 0, quote: str(c.quote, MAX_TEXT, `${what}'s words`, true)!, text: body, lost: true };
    }
    const start = offset(c.start, text.length, `${what}'s start`);
    const end = offset(c.end, text.length, `${what}'s end`);
    if (end <= start) throw new HttpError(400, `${what} needs some words`);
    return { id: markId(c.id, what), start, end, quote: text.slice(start, end), text: body };
  });
  const notes = list(given.notes, 50, "notes").map((raw, i) => {
    const n = (raw ?? {}) as Record<string, unknown>;
    return { id: markId(n.id, `note ${i + 1}`), text: str(n.text, 2000, `note ${i + 1}`, true)!.trim() };
  });
  const ids = [...chips, ...comments, ...notes].map((m) => m.id);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, "markup ids must differ");
  for (const m of [...chips, ...comments, ...notes]) if (!m.text) throw new HttpError(400, "markup needs words");
  return { chips: chips.sort((a, b) => a.at - b.at), comments, notes };
}

const hasMarkup = (m: Markup) => m.chips.length + m.comments.length + m.notes.length > 0;
/** Whether the draft changes anything: markup, or the owner's own edits. */
export const draftCounts = (item: Item) => !!item.draft && (hasMarkup(item.draft) || item.draft.text !== latest(item).text);

function cleanMedia(given: unknown, id: string): Promise<string[]> {
  const media = list(given, 4, "media");
  if (!media.every((m) => typeof m === "string" && MEDIA_RE.test(m))) throw new HttpError(400, "media are files uploaded to the copy first (slipway copy new does this)");
  const videos = (media as string[]).filter(isVideo).length;
  if (videos && media.length > 1) throw new HttpError(400, "media are 1-4 images or one video");
  return Promise.all(
    (media as string[]).map(async (file) => {
      if (!(await stat(mediaFile(id, file)!).catch(() => null))?.isFile()) throw new HttpError(400, `media ${file} was not uploaded to copy ${id}`);
      return file;
    }),
  );
}

function cleanReasons(given: unknown): Reason[] | undefined {
  const reasons = list(given, 100, "reasons").map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    return { quote: str(r.quote, 2000, `reason ${i + 1}'s quote`, true)!.trim(), why: str(r.why, 500, `reason ${i + 1}'s why`, true)!.trim() };
  });
  return reasons.length ? reasons : undefined;
}

function checkThread(thread: unknown): string | undefined {
  if (thread === undefined || thread === null || thread === "") return undefined;
  if (typeof thread !== "string" || !THREAD_RE.test(thread)) throw new HttpError(400, `thread "${String(thread).slice(0, 40)}" is not a T3 thread id`);
  return thread;
}

// --- what agents do ----------------------------------------------------------

/** A new item, with the agent's first revision. */
export async function create(given: unknown): Promise<Item> {
  const g = (given ?? {}) as Record<string, unknown>;
  const id = checkId(g.id);
  if (await readItem(id)) throw new HttpError(409, `copy ${id} exists; send a new revision with slipway copy revise ${id}`);
  const platform = (g.platform ?? "plain") as Platform;
  if (!PLATFORMS.includes(platform)) throw new HttpError(400, `platform is one of ${PLATFORMS.join(", ")}`);
  const at = now();
  const item: Item = {
    id,
    title: str(g.title, 120, "title")?.trim() || id,
    platform,
    author: str(g.author, 80, "author")?.trim() || undefined,
    thread: checkThread(g.thread),
    media: await cleanMedia(g.media, id),
    created: at,
    updated: at,
    revisions: [{ n: 1, by: "agent", text: copyText(g.text), summary: str(g.summary, 280, "summary")?.trim() || undefined, at }],
    outbox: [],
    seen: 0,
  };
  await writeItem(item);
  return item;
}

/** The agent's next revision: the whole text. It answers the round waiting on it, if there is one. */
export async function revise(id: string, given: unknown): Promise<Item> {
  const item = await mustRead(id);
  const g = (given ?? {}) as Record<string, unknown>;
  const text = copyText(g.text);
  const summary = str(g.summary, 280, "summary")?.trim() || undefined;
  const reasons = cleanReasons(g.reasons);
  const last = latest(item);
  if (item.approved) throw new HttpError(409, `the owner approved revision ${item.approved.revision}; they reopen it before it changes`);
  if (item.revisions.length >= MAX_REVISIONS) throw new HttpError(409, `copy ${id} has ${MAX_REVISIONS} revisions; start a new one`);
  if (!item.round && item.draft && (item.draft.chips.length || item.draft.text !== last.text)) {
    throw new HttpError(409, `the owner is editing revision ${last.n}; their changes come to you as a round (slipway copy wait ${id})`);
  }
  const round = item.round;
  const markup = round ? { chips: round.chips, comments: round.comments, notes: round.notes } : undefined;
  item.revisions.push({ n: last.n + 1, by: "agent", text, summary, reasons, markup, at: now() });
  item.round = undefined;
  item.outbox = item.outbox.filter((m) => m.kind !== "round"); // answered, so the thread needn't get it
  rebase(item);
  await writeItem(item);
  return item;
}

/** Moves the draft onto the newest revision: its comments find their words again, or are marked lost. The
 * pause before it's sent starts again, so the owner sees the new text before their comments on the old one go. */
function rebase(item: Item) {
  const d = item.draft;
  if (!d) return;
  const text = latest(item).text;
  d.comments = d.comments.map((c) => {
    if (c.lost) return c;
    let best = -1;
    for (let at = text.indexOf(c.quote); at >= 0; at = text.indexOf(c.quote, at + 1)) if (best < 0 || Math.abs(at - c.start) < Math.abs(best - c.start)) best = at;
    return best < 0 ? { ...c, start: 0, end: 0, lost: true } : { ...c, start: best, end: best + c.quote.length };
  });
  d.chips = [];
  d.base = latest(item).n;
  d.text = text;
  d.updated = now();
  if (!hasMarkup(d)) item.draft = undefined;
}

// --- what the owner does -----------------------------------------------------

/** The owner's markup and edits as they stand (each change saves it); restarts the pause before it's sent. */
export async function saveDraft(id: string, given: unknown): Promise<Item> {
  const item = await mustRead(id);
  const g = (given ?? {}) as Record<string, unknown>;
  const last = latest(item);
  if (g.base !== last.n) throw new HttpError(409, `revision ${last.n} is the newest now; reload`);
  if (item.approved) throw new HttpError(409, "this copy is approved; reopen it to change it");
  const text = copyText(g.text);
  const markup = cleanMarkup(g, text);
  if (item.round && (text !== last.text || markup.chips.length)) {
    throw new HttpError(409, "the text is locked while the agent revises; comments and notes wait for the next round");
  }
  const draft: Draft = { base: last.n, text, ...markup, held: g.held === true || undefined, updated: now() };
  item.draft = draft.text !== last.text || hasMarkup(draft) ? draft : undefined;
  await writeItem(item);
  return item;
}

/** Sends the draft: the owner's edits become a revision of theirs, and the markup goes to the agent as a round. */
export function takeDraft(item: Item) {
  const d = item.draft;
  if (!d || item.round || item.approved) return false;
  if (d.text !== latest(item).text) {
    const changes = edits(latest(item).text, d.text).length;
    item.revisions.push({ n: latest(item).n + 1, by: "owner", text: d.text, summary: `Your edits (${changes} ${changes === 1 ? "change" : "changes"})`, at: now() });
    item.seen = latest(item).n;
  }
  item.draft = undefined;
  if (!hasMarkup(d)) return true;
  item.round = { base: latest(item).n, chips: d.chips, comments: d.comments, notes: d.notes, sent: now() };
  item.outbox = [...item.outbox.filter((m) => m.kind !== "round"), { kind: "round", text: roundMessage(item), at: now() }];
  return true;
}

/** When a draft that's left alone goes to the agent, or null if it waits (held, or a round is with the agent). */
export function draftDue(item: Item, idleMs: number): number | null {
  if (!draftCounts(item) || item.round || item.approved || item.draft!.held) return null;
  return Date.parse(item.draft!.updated) + idleMs;
}

/** Takes the round back from the agent: its markup is a draft again (held, so it doesn't go straight back). */
export async function takeBack(id: string): Promise<Item> {
  const item = await mustRead(id);
  const r = item.round;
  if (!r) throw new HttpError(409, "nothing is with the agent");
  const d = item.draft;
  item.draft = {
    base: r.base,
    text: latest(item).text,
    chips: r.chips,
    comments: [...r.comments, ...(d?.comments ?? [])],
    notes: [...r.notes, ...(d?.notes ?? [])],
    held: true,
    updated: now(),
  };
  item.round = undefined;
  item.outbox = item.outbox.filter((m) => m.kind !== "round");
  await writeItem(item);
  return item;
}

/** Brings an earlier revision back as a new revision of the owner's. Unsent edits and instructions go; comments stay. */
export async function restore(id: string, n: unknown): Promise<Item> {
  const item = await mustRead(id);
  const from = item.revisions.find((r) => r.n === n);
  if (!from) throw new HttpError(404, `no revision ${n}`);
  if (item.round) throw new HttpError(409, "the agent is revising; take the round back first");
  if (item.approved) throw new HttpError(409, "this copy is approved; reopen it to change it");
  if (from === latest(item)) throw new HttpError(409, `revision ${from.n} is the newest already`);
  item.revisions.push({ n: latest(item).n + 1, by: "owner", text: from.text, summary: `Back to revision ${from.n}`, restored: from.n, at: now() });
  item.seen = latest(item).n;
  rebase(item);
  await writeItem(item);
  return item;
}

/** The owner approves the text: their unsent edits become a revision first; unsent markup must go or be sent. */
export async function approve(id: string): Promise<Item> {
  const item = await mustRead(id);
  if (item.approved) return item;
  if (item.round) throw new HttpError(409, "the agent is still revising; take the round back or wait for its revision");
  if (item.draft && hasMarkup(item.draft)) throw new HttpError(409, "send or remove your markup before approving");
  takeDraft(item);
  item.approved = { revision: latest(item).n, at: now() };
  item.outbox = [...item.outbox.filter((m) => m.kind !== "reopened"), { kind: "approved", text: approvedMessage(item), at: now() }];
  await writeItem(item);
  return item;
}

export async function reopen(id: string): Promise<Item> {
  const item = await mustRead(id);
  if (!item.approved) return item;
  const pending = item.outbox.some((m) => m.kind === "approved");
  item.outbox = item.outbox.filter((m) => m.kind !== "approved");
  // An approval the agent never got needs no taking back.
  if (!pending) item.outbox.push({ kind: "reopened", text: reopenedMessage(item), at: now() });
  item.approved = undefined;
  await writeItem(item);
  return item;
}

const reopenedMessage = (item: Item) =>
  `**Copy reopened: ${item.title}** (\`${item.id}\`): revision ${latest(item).n} is not final any more. Don't publish it; the owner's changes come as a round.`;

export async function markSeen(id: string, n: unknown): Promise<Item> {
  const item = await mustRead(id);
  if (!Number.isInteger(n) || !item.revisions.some((r) => r.n === n)) throw new HttpError(400, `no revision ${n}`);
  if ((n as number) > item.seen) {
    item.seen = n as number;
    await writeItem(item);
  }
  return item;
}

/** The approval reached the agent after the owner reopened it (which dropped it as unsent): say so. */
export function reopenedAfterSend(item: Item) {
  if (item.approved || item.outbox.some((m) => m.kind === "reopened")) return false;
  item.outbox.push({ kind: "reopened", text: reopenedMessage(item), at: now() });
  return true;
}

/** Records that these messages (as they were: same `at`) reached the agent. */
export function markDelivered(item: Item, sent: Message[]) {
  const at = now();
  const gone = item.outbox.filter((m) => sent.some((s) => s.at === m.at && s.kind === m.kind));
  if (!gone.length) return false;
  item.outbox = item.outbox.filter((m) => !gone.includes(m));
  item.delivered = { kind: gone.at(-1)!.kind, at };
  if (item.round && gone.some((m) => m.kind === "round")) item.round.delivered = at;
  return true;
}

// --- what the agent reads ----------------------------------------------------

const fence = (text: string) => {
  const ticks = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}text\n${text}\n${ticks}`;
};
const quoted = (s: string, max = 120) => {
  const one = s.replace(/\s+/g, " ").trim();
  return `“${one.length > max ? one.slice(0, max - 1) + "…" : one}”`;
};

/** What the agent gets for a round: what the owner asked for, and the text with their instructions in place. */
export function roundMessage(item: Item): string {
  const r = item.round!;
  const base = item.revisions.find((v) => v.n === r.base)!;
  const next = base.n + 1;
  const lines = [
    `**Copy: ${item.title}** (\`${item.id}\`) · ${PLATFORM_NAMES[item.platform]} · markup on revision ${base.n}`,
    "",
    `The owner marked up revision ${base.n}. Write revision ${next} and send the whole text back:`,
    `\`slipway copy revise ${item.id} --file post.md --summary "what changed" [--reasons reasons.json]\``,
    `(reasons.json: [{"quote": "words of your new text, or of the text you cut", "why": "a short reason"}]; the owner sees each one on the change.)`,
  ];
  // The owner's own revisions since the agent's last one.
  const lastAgent = item.revisions.findLast((v) => v.by === "agent" && v.n <= base.n);
  const owned = item.revisions.filter((v) => v.by === "owner" && v.n > (lastAgent?.n ?? 0) && v.n <= base.n);
  if (owned.some((v) => v.restored)) {
    const back = owned.findLast((v) => v.restored)!;
    lines.push("", `The owner went back to revision ${back.restored}'s text (as revision ${back.n}).`);
  }
  const since = owned.length ? item.revisions.find((v) => v.n === owned[0].n - 1) : undefined;
  const mine = since ? edits(since.text, base.text).filter((e) => e.del.trim() || e.ins.trim()) : [];
  if (mine.length && !owned.some((v) => v.restored)) {
    lines.push("", "The owner edited the text themselves; keep these as they wrote them:");
    for (const e of mine) lines.push(`- ${e.del.trim() ? quoted(e.del) : "(nothing)"} → ${e.ins.trim() ? quoted(e.ins) : "(cut)"}`);
  }
  if (r.notes.length) lines.push("", "On the whole text:", ...r.notes.map((n) => `- ${n.text.replaceAll("\n", " ")}`));
  if (r.comments.length) {
    lines.push("", "Comments on words:");
    r.comments.forEach((c, i) => lines.push(`${i + 1}. On ${quoted(c.quote)}${c.lost ? " (from an earlier revision)" : ""}: ${c.text.replaceAll("\n", " ")}`));
  }
  let text = base.text;
  for (const c of [...r.chips].reverse()) text = `${text.slice(0, c.at)}⟦${c.text.replaceAll("\n", " ")}⟧${text.slice(c.at)}`;
  lines.push("", r.chips.length ? `Revision ${base.n}, with the owner's instructions where they go as ⟦…⟧:` : `Revision ${base.n}:`, fence(text));
  if (r.chips.length) lines.push("Write each ⟦…⟧ into the text where it sits; leave no ⟦⟧ behind.");
  if (LIMITS[item.platform]) lines.push(LIMITS[item.platform]);
  return lines.join("\n");
}

export function approvedMessage(item: Item): string {
  const rev = latest(item);
  return [
    `**Copy approved: ${item.title}** (\`${item.id}\`) · ${PLATFORM_NAMES[item.platform]} · revision ${rev.n} is final.`,
    "",
    fence(rev.text),
    ...(item.media.length ? ["", `With ${item.media.length === 1 ? "its media file" : `its ${item.media.length} media files`}: \`slipway copy show ${item.id} --json\`.`] : []),
  ].join("\n");
}

/** What the page and the agent see of an item, with where its messages are. */
export function view(item: Item) {
  const last = latest(item);
  const unseen = last.n > item.seen && last.by === "agent";
  return { ...item, unseen, message: item.outbox.at(-1)?.text ?? (item.round ? roundMessage(item) : undefined) };
}

/** What the list shows of an item. */
export function overview(item: Item) {
  const last = latest(item);
  return {
    id: item.id,
    title: item.title,
    platform: item.platform,
    thread: item.thread,
    created: item.created,
    updated: item.updated,
    revision: last.n,
    by: last.by,
    unseen: last.n > item.seen && last.by === "agent",
    drafts: item.draft ? item.draft.chips.length + item.draft.comments.length + item.draft.notes.length + (item.draft.text !== last.text ? 1 : 0) : 0,
    withAgent: !!item.round,
    approved: item.approved,
    waiting: item.outbox.map((m) => m.kind),
  };
}
