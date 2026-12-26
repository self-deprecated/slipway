// Validators for the files of static releases: an ETag made of the content, so a file that a
// rebuild rewrote with the same bytes is not downloaded again, and a Last-Modified that no two
// versions share.
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

// Up to this size a file is hashed when it is first asked for (a few milliseconds). Larger
// ones are hashed during the deploy, so that no request waits for it.
export const LARGE_FILE_BYTES = 4 * 1024 * 1024;
const REMEMBERED_FILES = 10_000;
// A write this soon after another one could leave the change time as it was.
const SETTLED_MS = 2000;

// Identifies one version of a file on disk. Modification times come from the uploaded tar, so
// two versions can share one; nobody can set the change time (ctime).
const versionOf = (s: Stats) => `${s.ino}-${s.size}-${s.mtimeMs}-${s.ctimeMs}`;
const settled = (s: Stats) => Date.now() - s.ctimeMs > SETTLED_MS;

// Reads into one buffer, no larger than the file: a stream takes 64 KB for each small file.
async function hashFile(file: string, size: number) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(size + 1, 64 * 1024));
  const handle = await open(file);
  try {
    for (let read; (read = (await handle.read(buffer, 0, buffer.length)).bytesRead); ) hash.update(buffer.subarray(0, read));
  } finally {
    await handle.close();
  }
  return hash.digest("base64url");
}

// The hash of the version `info` describes, or null if the file changed in the meantime.
async function hashVersion(file: string, info: Stats) {
  const hash = await hashFile(file, info.size);
  return versionOf(await stat(file)) === versionOf(info) ? hash : null;
}

// "<hash> <version>" by path, least recently used first.
const remembered = new Map<string, string>();
// Hashes being made, by path and version, so parallel requests share one.
const pending = new Map<string, Promise<string | null>>();

async function smallFileHash(file: string, info: Stats) {
  const version = versionOf(info);
  const known = remembered.get(file);
  if (known?.endsWith(` ${version}`)) {
    remembered.delete(file);
    remembered.set(file, known);
    return known.slice(0, known.indexOf(" "));
  }
  const key = `${file} ${version}`;
  let hash = pending.get(key);
  if (!hash) {
    const keep = settled(info);
    hash = hashVersion(file, info)
      .catch(() => null)
      .then((made) => {
        pending.delete(key);
        if (made && keep) {
          remembered.delete(file);
          remembered.set(file, `${made} ${version}`);
          if (remembered.size > REMEMBERED_FILES) remembered.delete(remembered.keys().next().value!);
        }
        return made;
      });
    pending.set(key, hash);
  }
  return hash;
}

/** Forgets the hashes of an app's files, except those of its live release. */
export function forgetHashes(appDir: string, liveDir?: string) {
  for (const file of remembered.keys()) {
    if (file.startsWith(appDir + path.sep) && !(liveDir && file.startsWith(liveDir + path.sep))) remembered.delete(file);
  }
}

/** Hashes of a release's large files, by file version. Kept in the release's metadata. */
export type LargeHashes = Record<string, string>;

export async function hashLargeFiles(dir: string): Promise<LargeHashes> {
  const hashes: LargeHashes = {};
  // With file types, so that symlinked directories are not followed.
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const info = await stat(file).catch(() => null);
    if (!info || info.size <= LARGE_FILE_BYTES) continue;
    const hash = await hashVersion(file, info).catch(() => null);
    if (hash) hashes[versionOf(info)] = hash;
  }
  return hashes;
}

/** A file's ETag. Without a known hash (a large file deployed before there were any, or changed
 * since) it stands for this very version of the file. That is a strong tag too, which players
 * need to resume a video, unless the file was written just now. */
export async function fileEtag(file: string, info: Stats, largeHashes: () => Promise<LargeHashes>): Promise<string> {
  const hash = info.size > LARGE_FILE_BYTES ? (await largeHashes())[versionOf(info)] : await smallFileHash(file, info);
  if (hash) return `"${hash}"`;
  return `${settled(info) ? "" : "W/"}"v.${createHash("sha256").update(file + versionOf(info)).digest("base64url")}"`;
}

/** If-None-Match ignores the weak mark, which a proxy may have added. */
export const matchesEtag = (header: string, etag: string) =>
  header.split(",").some((tag) => ["*", etag.replace(/^W\//, "")].includes(tag.trim().replace(/^W\//, "")));

/** Last-Modified for content that has been live here since `changedMs`: the next even second,
 * given out once it has passed, so that content replaced within the same second never had it.
 * Until then it is an earlier odd second, which `isFinal` refuses. */
export function lastModified(changedMs: number): Date {
  const final = (Math.floor(changedMs / 2000) + 1) * 2000;
  return new Date(Date.now() >= final + 1000 ? final : final - 3000);
}
export const isFinal = (modified: Date) => modified.getTime() % 2000 === 0;

/** Whether no directory from the file up to `root` changed since `modified`. A directory renamed
 * into place brings files with it whose own times are older. */
export async function sameDirectories(file: string, root: string, modified: Date): Promise<boolean> {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if ((await stat(dir)).ctimeMs >= modified.getTime()) return false;
    if (dir === root || dir === path.dirname(dir)) return dir === root;
  }
}
