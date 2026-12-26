import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { HttpError } from "./errors.ts";

// Notes on an app, made in the iPhone app while looking at it: optionally pinned to an element
// (its selector, text and where it was on screen) with a screenshot. They never reach an agent
// by themselves. A note is a draft, seen only by its author, until they send their updates; an
// agent then reads the sent notes (`slipway feedback <app>`) and marks the ones it handled done.
//
// Kept per app in feedback/notes.json, images beside it as <id>.jpg; they outlive releases.
// Who has opened which release is kept there too (seen.json).

export type Target = {
  selector: string;
  text?: string;
  html?: string;
  rect: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number };
};

export type Note = {
  id: string;
  release?: string;
  path: string;
  text: string;
  target?: Target;
  image: boolean;
  author: string;
  created: string;
  sent?: string;
  done?: string;
};

export type NoteState = "draft" | "sent" | "done" | "open" | "all";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_OPEN_NOTES = 1000;
const KEEP_DONE = 200; // the newest done notes; older ones go, with their images
const ID_RE = /^[0-9a-f]{12}$/;

const notesFile = (dir: string) => path.join(dir, "notes.json");
export const imageFile = (dir: string, id: string) => (ID_RE.test(id) ? path.join(dir, `${id}.jpg`) : null);

export async function readNotes(dir: string): Promise<Note[]> {
  return JSON.parse(await readFile(notesFile(dir), "utf8").catch(() => "[]"));
}

async function writeNotes(dir: string, notes: Note[]) {
  await mkdir(dir, { recursive: true });
  const tmp = `${notesFile(dir)}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(notes, null, 2) + "\n");
  await rename(tmp, notesFile(dir));
  counted.delete(dir);
}

const stateOf = (n: Note) => (n.done ? "done" : n.sent ? "sent" : "draft");

/** The notes someone may see: every sent one, and drafts only by their author. */
export const visibleTo = (notes: Note[], person?: string) => notes.filter((n) => n.sent || (person && n.author === person));

export function inState(notes: Note[], state: NoteState) {
  if (state === "all") return notes;
  if (state === "open") return notes.filter((n) => !n.done);
  return notes.filter((n) => stateOf(n) === state);
}

// The inbox needs only the number of notes, of every app at once, so the counts are kept until
// the file changes. Every write here forgets them, and a count that was being read meanwhile;
// comparing the file catches changes made by hand.
type Counts = { sent: number; drafts: Map<string, number> }; // drafts by author
const counted = new Map<string, { version: string; counts: Promise<Counts | null> }>();

/** How many notes wait for an agent, and how many drafts this person has: never anyone else's. */
export async function countNotes(dir: string, person?: string) {
  const file = await stat(notesFile(dir), { bigint: true }).catch(() => null);
  const version = file ? [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join() : "";
  let known = counted.get(dir);
  if (known?.version !== version) {
    const read = readFile(notesFile(dir), "utf8");
    known = { version, counts: read.then((text) => countAll(JSON.parse(text)), () => null) };
    counted.set(dir, known);
  }
  const counts = await known.counts;
  if (!counts) counted.delete(dir); // no notes, or unreadable just now
  return { draft: (person && counts?.drafts.get(person)) || 0, sent: counts?.sent ?? 0 };
}

function countAll(notes: Note[]): Counts {
  const drafts = new Map<string, number>();
  for (const n of inState(notes, "draft")) drafts.set(n.author, (drafts.get(n.author) ?? 0) + 1);
  return { sent: inState(notes, "sent").length, drafts };
}

/** For a removed app. */
export const forgetCounts = (dir: string) => counted.delete(dir);

const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);

function cleanTarget(given: unknown): Target | undefined {
  if (given === undefined || given === null) return undefined;
  const t = given as Record<string, any>;
  const selector = text(t?.selector, 500);
  if (!selector || typeof t.rect !== "object" || typeof t.viewport !== "object") {
    throw new HttpError(400, "target needs a selector, rect and viewport");
  }
  return {
    selector,
    text: text(t.text, 200),
    html: text(t.html, 500),
    rect: { x: num(t.rect?.x), y: num(t.rect?.y), width: num(t.rect?.width), height: num(t.rect?.height) },
    viewport: { width: num(t.viewport?.width), height: num(t.viewport?.height) },
  };
}

// Callers serialise changes to one app's notes.
export async function addNote(dir: string, given: unknown, author: string, release: string | undefined): Promise<Note> {
  const body = (given ?? {}) as Record<string, unknown>;
  const noteText = text(body.text, 4000);
  if (!noteText) throw new HttpError(400, "a note needs text");
  const notePath = text(body.path, 500) ?? "/";
  if (!notePath.startsWith("/")) throw new HttpError(400, "path starts with /");
  let image: Buffer | undefined;
  if (body.image !== undefined) {
    image = typeof body.image === "string" ? Buffer.from(body.image, "base64") : Buffer.alloc(0);
    if (image.length > MAX_IMAGE_BYTES) throw new HttpError(413, "the image is larger than 4 MB");
    if (image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) throw new HttpError(400, "the image must be a base64 JPEG");
  }
  const notes = await readNotes(dir);
  if (inState(notes, "open").length >= MAX_OPEN_NOTES) {
    throw new HttpError(409, `${MAX_OPEN_NOTES} open notes is the limit; send them and have the agent mark them done`);
  }
  const note: Note = {
    id: randomBytes(6).toString("hex"),
    release: text(body.release, 100) ?? release,
    path: notePath,
    text: noteText,
    target: cleanTarget(body.target),
    image: !!image,
    author,
    created: new Date().toISOString(),
  };
  if (image) {
    await mkdir(dir, { recursive: true });
    await writeFile(imageFile(dir, note.id)!, image);
  }
  await writeNotes(dir, [...notes, note]);
  return note;
}

// Only drafts change, and only by their author: once sent, an agent may already be reading them.
async function draft(dir: string, id: string, author: string) {
  const notes = await readNotes(dir);
  const note = notes.find((n) => n.id === id && (n.sent || n.author === author));
  if (!note) throw new HttpError(404, `no note ${id}`);
  if (note.sent) throw new HttpError(409, "only drafts can change; this one has been sent");
  return { notes, note };
}

export async function editNote(dir: string, id: string, given: unknown, author: string): Promise<Note> {
  const noteText = text((given as Record<string, unknown>)?.text, 4000);
  if (!noteText) throw new HttpError(400, "a note needs text");
  const { notes, note } = await draft(dir, id, author);
  note.text = noteText;
  await writeNotes(dir, notes);
  return note;
}

export async function deleteNote(dir: string, id: string, author: string) {
  const { notes } = await draft(dir, id, author);
  await writeNotes(dir, notes.filter((n) => n.id !== id));
  await rm(imageFile(dir, id)!, { force: true });
}

/** "I've given my updates": the author's drafts become sent. */
export async function send(dir: string, author: string): Promise<Note[]> {
  const notes = await readNotes(dir);
  const now = new Date().toISOString();
  const sent = notes.filter((n) => !n.sent && n.author === author);
  for (const n of sent) n.sent = now;
  if (sent.length) await writeNotes(dir, notes);
  return sent;
}

/** Someone who left: their unsent drafts go, with their images. */
export async function dropDrafts(dir: string, author: string) {
  const notes = await readNotes(dir);
  const drafts = notes.filter((n) => !n.sent && n.author === author);
  if (!drafts.length) return;
  for (const n of drafts) if (n.image) await rm(imageFile(dir, n.id)!, { force: true });
  await writeNotes(dir, notes.filter((n) => !drafts.includes(n)));
}

/** An agent handled these sent notes. Only the newest KEEP_DONE done notes are kept. */
export async function markDone(dir: string, ids: string[]): Promise<Note[]> {
  const notes = await readNotes(dir);
  const now = new Date().toISOString();
  const done = notes.filter((n) => ids.includes(n.id) && n.sent && !n.done);
  for (const n of done) n.done = now;
  const old = inState(notes, "done").sort((a, b) => b.done!.localeCompare(a.done!)).slice(KEEP_DONE);
  for (const n of old) if (n.image) await rm(imageFile(dir, n.id)!, { force: true });
  if (done.length || old.length) await writeNotes(dir, notes.filter((n) => !old.includes(n)));
  return done;
}

// Release ids by person: what each has opened.
const seenFile = (dir: string) => path.join(dir, "seen.json");

export async function readSeen(dir: string): Promise<Record<string, string>> {
  return JSON.parse(await readFile(seenFile(dir), "utf8").catch(() => "{}"));
}

export async function markSeen(dir: string, person: string, release: string) {
  const seen = { ...(await readSeen(dir)), [person]: release };
  await mkdir(dir, { recursive: true });
  const tmp = `${seenFile(dir)}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(seen) + "\n");
  await rename(tmp, seenFile(dir));
}
