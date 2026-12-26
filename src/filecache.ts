import { readFile, stat } from "node:fs/promises";

// What was last read from each app's small JSON files, so that listing every app doesn't read
// and parse them all again on every request. A file is still checked on every use, and read
// again unless it is the same file, unchanged. Values are shared between requests, so they are
// frozen: code that changes a file reads its own copy.

// A file changed this recently isn't trusted to be unchanged next time: another write could
// land on the same timestamp (they are as coarse as 2 seconds on some file systems).
const SETTLED_MS = 3000;

type Entry = { file: string; version: string; value: unknown };

// By app, then by kind of file. An app has one entry of each kind, so a new release's files
// take the place of the old one's.
const apps = new Map<string, Map<string, Entry>>();

/** `parse(text)` of one of an app's files; `undefined` stands for a file that can't be read.
 *  `kind` names the file's role and what `parse` makes of it. */
export async function readCached<T>(app: string, kind: string, file: string, parse: (text: string | undefined) => T): Promise<T> {
  const now = Date.now(); // before looking at the file, so a wait can't make it seem settled
  const info = await stat(file, { bigint: true }).catch(() => undefined);
  if (!info) {
    apps.get(app)?.delete(kind);
    return parse(undefined);
  }
  // ctime too: unlike mtime it can't be set back, and it also changes with the permissions.
  const version = `${info.dev}-${info.ino}-${info.size}-${info.mtimeNs}-${info.ctimeNs}`;
  const known = apps.get(app)?.get(kind);
  if (known?.file === file && known.version === version) return known.value as T;

  apps.get(app)?.delete(kind);
  const text = await readFile(file, "utf8").catch(() => undefined);
  const value = freeze(parse(text));
  if (text !== undefined && now - Number(info.mtimeMs) > SETTLED_MS && now - Number(info.ctimeMs) > SETTLED_MS) {
    if (!apps.has(app)) apps.set(app, new Map());
    apps.get(app)!.set(kind, { file, version, value });
  }
  return value;
}

/** Forget every app but these. */
export function keepOnly(names: string[]) {
  const kept = new Set(names);
  for (const app of apps.keys()) if (!kept.has(app)) apps.delete(app);
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(freeze);
  return value;
}
