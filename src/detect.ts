import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// What `slipway deploy <dir>` uploads, worked out from the build output in the directory.
// `from` is a static site's subdirectory; `stage` lists [source, destination] paths copied
// into a fresh directory for a server build, with `start` to run it (and `nodeModules` when
// the build bundles its own dependencies).
export type Plan = {
  framework: "static" | "sveltekit" | "next" | "nuxt" | "react-router" | "astro" | "npm" | "custom";
  kind: "static" | "process";
  from?: string;
  start?: string;
  stage?: [string, string][];
  nodeModules?: boolean;
};

const STATIC_OUTPUTS = ["dist", "build", "out", "_site", "build/client"];
// Files that mark a project root rather than a build output.
const SOURCE_MARKERS = ["package.json", "Gemfile", "_config.yml"];
const PACKAGE_FILES: [string, string][] = [
  ["package.json", "package.json"],
  ["package-lock.json", "package-lock.json"],
];

const readJson = (file: string) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

export function readManifest(dir: string): { name?: string; start?: string; [key: string]: unknown } {
  return readJson(path.join(dir, "slipway.json")) ?? {};
}

export function detect(dir: string): Plan {
  const has = (p: string) => existsSync(path.join(dir, p));
  if (readManifest(dir).start) return { framework: "custom", kind: "process", from: "." };

  const pkg = readJson(path.join(dir, "package.json")) ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const next = nextServer(dir);
  if (next !== undefined) {
    // `next build` with output: "standalone": the server bundles its node_modules but
    // expects the static assets and public dir next to it (nested in a monorepo).
    const at = (p: string) => path.join(next, p);
    const stage: [string, string][] = [
      [".next/standalone", "."],
      [".next/static", at(".next/static")],
      ["public", at("public")],
    ];
    const start = `${next ? `cd ${next} && ` : ""}HOSTNAME=$HOST node server.js`;
    return { framework: "next", kind: "process", start, stage, nodeModules: true };
  }
  if (deps["@sveltejs/kit"] && has("build/index.js")) {
    // Behind Slipway's proxy, so adapter-node should trust its forwarded host and protocol
    // (form actions check the origin).
    const start = "HOST_HEADER=x-forwarded-host PROTOCOL_HEADER=x-forwarded-proto node build";
    return { framework: "sveltekit", kind: "process", start, stage: [["build", "build"], ...PACKAGE_FILES] };
  }
  if (has(".output/server/index.mjs")) {
    // Nuxt (Nitro's node-server preset): .output is self-contained.
    return { framework: "nuxt", kind: "process", start: "node .output/server/index.mjs", stage: [[".output", ".output"]] };
  }
  if (deps["@react-router/serve"] && has("build/server/index.js")) {
    const start = "npx react-router-serve ./build/server/index.js";
    return { framework: "react-router", kind: "process", start, stage: [["build", "build"], ...PACKAGE_FILES] };
  }
  if (has("dist/server/entry.mjs")) {
    return { framework: "astro", kind: "process", start: "node dist/server/entry.mjs", stage: [["dist", "dist"], ...PACKAGE_FILES] };
  }
  // An index.html outside a project is already a built site (a dist/ passed directly): its own
  // build/ or out/ is a page folder. A project root's index.html is a source (Vite, Jekyll).
  if (has("index.html") && !SOURCE_MARKERS.some(has)) return { framework: "static", kind: "static", from: "." };
  for (const out of STATIC_OUTPUTS) if (has(`${out}/index.html`)) return { framework: "static", kind: "static", from: out };
  if (has("index.html")) return { framework: "static", kind: "static", from: "." };
  if (pkg.scripts?.start) return { framework: "npm", kind: "process", from: ".", start: "npm start" };
  if (pkg.scripts?.build) {
    throw new Error(
      `no recognised build output in ${dir}: build it first (npm run build), deploy the output directory, or pass --start`,
    );
  }
  return { framework: "static", kind: "static", from: "." };
}

// Where a Next standalone build put server.js, relative to .next/standalone ("" at the top,
// apps/web in a monorepo), or undefined without one.
function nextServer(dir: string): string | undefined {
  const root = path.join(dir, ".next/standalone");
  const search = (rel: string, depth: number): string | undefined => {
    if (existsSync(path.join(root, rel, "server.js"))) return rel;
    if (depth === 0) return undefined;
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const found = search(path.join(rel, entry.name), depth - 1);
      if (found !== undefined) return found;
    }
  };
  return existsSync(root) ? search("", 3) : undefined;
}
