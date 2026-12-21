#!/usr/bin/env node
import { chmodSync, copyFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dist = path.join(root, "dist");

rmSync(dist, { recursive: true, force: true });

const tsc = path.join(root, "node_modules", ".bin", "tsc");
execFileSync(tsc, ["-p", path.join(root, "tsconfig.build.json")], { stdio: "inherit" });

for (const asset of ["yaynay.html", "copy.html", "copy-diff.js"]) {
  copyFileSync(path.join(root, "src", asset), path.join(dist, asset));
}

chmodSync(path.join(root, "bin", "slipway.js"), 0o755);
