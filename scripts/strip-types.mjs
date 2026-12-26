#!/usr/bin/env node
// usage: strip-types.mjs <src> <out>   For the Nix package: the sources as plain JavaScript, so Node
// doesn't strip the types again on every run. Types become spaces and `.ts` imports `.js`, so lines
// and columns in stack traces stay those of the source. Needs no npm packages (Node 24).
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";

const [src, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
for (const file of readdirSync(src)) {
  const from = path.join(src, file);
  if (!file.endsWith(".ts")) {
    copyFileSync(from, path.join(out, file));
    continue;
  }
  const js = stripTypeScriptTypes(readFileSync(from, "utf8")).replace(/((?:from|import) ?\(?"\.\/[\w-]+)\.ts"/g, '$1.js"');
  writeFileSync(path.join(out, file.replace(/\.ts$/, ".js")), js);
}
