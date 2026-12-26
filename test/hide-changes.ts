// Preloaded into a server under test: a file system on which no change to a file can be noticed.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const { stat } = fs;
fs.stat = (async (file: string, opts?: { bigint?: boolean }) => {
  const info = await stat(file, opts as {});
  return opts?.bigint ? { dev: 1n, ino: 1n, size: 1n, mtimeNs: 1n, ctimeNs: 1n } : info;
}) as unknown as typeof stat;
syncBuiltinESMExports();
