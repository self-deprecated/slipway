// ETags for the files of static releases: a hash of the content, so a file that a rebuild
// rewrote with the same bytes is not downloaded again.
import { createHash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

// Up to this size a file is hashed when it is first asked for (a few milliseconds). Larger
// ones are hashed during the deploy, so that no request waits for it.
export const LARGE_FILE_BYTES = 4 * 1024 * 1024;
const REMEMBERED_FILES = 20_000;
// A write this soon after another one could leave the change time as it was.
const SETTLED_MS = 2000;

// Identifies one version of a file on disk. Modification times come from the uploaded tar, so
// two versions can share one; nobody can set the change time (ctime).
const versionOf = (s: Stats) => `${s.ino}-${s.size}-${s.mtimeMs}-${s.ctimeMs}`;

async function hashFile(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("base64url");
}

// The hash of the version `info` describes, or null if the file changed in the meantime.
async function hashVersion(file: string, info: Stats) {
  const hash = await hashFile(file);
  return versionOf(await stat(file)) === versionOf(info) ? hash : null;
}

// By path, least recently used first. Holds promises, so parallel requests share one hash.
const remembered = new Map<string, { version: string; hash: Promise<string | null> }>();

function smallFileHash(file: string, info: Stats) {
  const version = versionOf(info);
  let entry = remembered.get(file);
  if (entry?.version !== version) {
    const settled = Date.now() - info.ctimeMs > SETTLED_MS;
    const created = { version, hash: hashVersion(file, info).catch(() => null) };
    entry = created;
    created.hash.then((hash) => {
      if ((!hash || !settled) && remembered.get(file) === created) remembered.delete(file);
    });
  }
  remembered.delete(file);
  remembered.set(file, entry);
  if (remembered.size > REMEMBERED_FILES) remembered.delete(remembered.keys().next().value!);
  return entry.hash;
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

/** A file's ETag. Without a known hash (a large file changed since its deploy, say) it is a weak
 * one that only matches this very version of the file. */
export async function fileEtag(file: string, info: Stats, largeHashes: () => Promise<LargeHashes>): Promise<string> {
  const hash = info.size > LARGE_FILE_BYTES ? (await largeHashes())[versionOf(info)] : await smallFileHash(file, info);
  return hash ? `"${hash}"` : `W/"${createHash("sha256").update(file + versionOf(info)).digest("base64url")}"`;
}

/** If-None-Match ignores the weak mark, which a proxy may have added. */
export const matchesEtag = (header: string, etag: string) =>
  header.split(",").some((tag) => ["*", etag.replace(/^W\//, "")].includes(tag.trim().replace(/^W\//, "")));
