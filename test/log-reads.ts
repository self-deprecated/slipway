// Preloaded into a server under test: appends the path of every file it reads whole to READS_LOG.
import { appendFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const { readFile } = fs;
fs.readFile = ((...args: Parameters<typeof readFile>) => {
  appendFileSync(process.env.READS_LOG!, `${args[0]}\n`);
  return readFile(...args);
}) as typeof readFile;
syncBuiltinESMExports();
