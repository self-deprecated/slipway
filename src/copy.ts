import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkThread } from "./agents.ts";
import { config } from "./config.ts";
import { HttpError } from "./errors.ts";
import { MEDIA_RE } from "./media.ts";
import * as model from "./copy-model.ts";
import { ID_RE, type Item } from "./copy-model.ts";
export * from "./copy-model.ts";

export const root = () => path.join(config.home, "copy");
const itemDir = (id: string) => path.join(root(), id);
const itemFile = (id: string) => path.join(itemDir(id), "item.json");
export const mediaDir = (id: string) => path.join(itemDir(id), "media");
export const mediaFile = (id: string, file: string) => (MEDIA_RE.test(file) ? path.join(mediaDir(id), file) : null);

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

export async function create(given: unknown): Promise<Item> {
  const g = (given ?? {}) as Record<string, unknown>;
  const id = model.checkId(g.id);
  if (await readItem(id)) throw new HttpError(409, `copy ${id} exists; send a new revision with slipway copy revise ${id}`);
  const item = model.newItem(g, checkThread(g.thread));
  for (const file of item.media) {
    if (!(await stat(mediaFile(id, file)!).catch(() => null))?.isFile()) throw new HttpError(400, `media ${file} was not uploaded to copy ${id}`);
  }
  await writeItem(item);
  return item;
}

async function change(id: string, mutate: (item: Item) => void) {
  const item = await mustRead(id);
  mutate(item);
  await writeItem(item);
  return item;
}

export const revise = (id: string, given: unknown) => change(id, (item) => model.revise(item, given));
export const saveDraft = (id: string, given: unknown) => change(id, (item) => model.saveDraft(item, given));
export const takeBack = (id: string) => change(id, (item) => model.takeBack(item));
export const restore = (id: string, n: unknown) => change(id, (item) => model.restore(item, n));
export const approve = (id: string) => change(id, (item) => model.approve(item));
export const reopen = (id: string) => change(id, (item) => model.reopen(item));
export const markSeen = (id: string, n: unknown) => change(id, (item) => model.markSeen(item, n));
