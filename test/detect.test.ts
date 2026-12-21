import assert from "node:assert/strict";
import { test } from "node:test";
import { useServer } from "./helpers.ts";

const s = useServer();

const detect = async (dir: string) => JSON.parse(await s.slipway("detect", dir, "--json"));
// A tiny server that listens where the framework's real server would.
const listener = (hostVar: string, body: string) =>
  `const http = require("node:http"); const fs = require("node:fs");
   http.createServer((req, res) => res.end(${body})).listen(process.env.PORT, process.env.${hostVar});`;

test("a Vite build deploys its dist directory as a static site", async () => {
  const dir = await s.fixture("vite-app", {
    "package.json": JSON.stringify({ name: "vite-app", scripts: { build: "vite build" }, devDependencies: { vite: "7" } }),
    "src/main.ts": "console.log(1)",
    "dist/index.html": "<h1>vite</h1>",
  });
  assert.deepEqual(await detect(dir), { framework: "static", kind: "static", from: "dist" });
  assert.match(await s.slipway("deploy", dir), /deployed vite-app \(static\)/);
  assert.equal((await s.get("vite-app.localhost")).body, "<h1>vite</h1>");
});

test("a SvelteKit adapter-node build runs as `node build`", async () => {
  const dir = await s.fixture("kit-app", {
    "package.json": JSON.stringify({ name: "kit-app", type: "commonjs", devDependencies: { "@sveltejs/kit": "2" } }),
    "build/index.js": listener("HOST", '"kit " + fs.existsSync("package.json")'),
    "src/routes/+page.svelte": "<h1>src</h1>",
  });
  const start = "HOST_HEADER=x-forwarded-host PROTOCOL_HEADER=x-forwarded-proto node build";
  assert.deepEqual(await detect(dir), { framework: "sveltekit", kind: "process", start });
  await s.slipway("deploy", dir);
  assert.equal((await s.get("kit-app.localhost")).body, "kit true");
});

test("a Next standalone build is staged with its static files and public dir", async () => {
  const dir = await s.fixture("next-app", {
    "package.json": JSON.stringify({ name: "next-app", dependencies: { next: "15" } }),
    ".next/standalone/server.js": listener(
      "HOSTNAME",
      'require("dep") + " " + fs.readFileSync(".next/static/chunk.js", "utf8") + " " + fs.readFileSync("public/logo.txt", "utf8")',
    ),
    ".next/standalone/node_modules/dep/index.js": 'module.exports = "dep";',
    ".next/standalone/package.json": "{}",
    ".next/static/chunk.js": "chunk",
    "public/logo.txt": "logo",
  });
  assert.deepEqual(await detect(dir), { framework: "next", kind: "process", start: "HOSTNAME=$HOST node server.js" });
  await s.slipway("deploy", dir);
  assert.equal((await s.get("next-app.localhost")).body, "dep chunk logo");
});

test("an Astro node build runs its server entry", async () => {
  const dir = await s.fixture("astro-app", {
    "package.json": JSON.stringify({ name: "astro-app", devDependencies: { astro: "5" } }), // no install on the server
    "dist/server/entry.mjs": `import http from "node:http"; http.createServer((q, r) => r.end("astro")).listen(process.env.PORT, process.env.HOST);`,
    "dist/client/favicon.svg": "<svg/>",
  });
  assert.deepEqual(await detect(dir), { framework: "astro", kind: "process", start: "node dist/server/entry.mjs" });
  await s.slipway("deploy", dir);
  assert.equal((await s.get("astro-app.localhost")).body, "astro");
});

test("a built Node project with a start script runs npm start", async () => {
  const dir = await s.fixture("api-app", {
    "package.json": JSON.stringify({ name: "api-app", scripts: { build: "tsc", start: "node dist/index.js" } }),
    "src/index.ts": "x",
    "dist/index.js": listener("HOST", '"api"'),
  });
  assert.deepEqual(await detect(dir), { framework: "npm", kind: "process", from: ".", start: "npm start" });
  await s.slipway("deploy", dir);
  assert.equal((await s.get("api-app.localhost")).body, "api");
});

test("Nuxt, React Router and nested Next standalone builds are recognised", async () => {
  const nuxt = await s.fixture("nuxt-app", {
    "package.json": "{}",
    ".output/server/index.mjs": `import http from "node:http"; http.createServer((q, r) => r.end("nuxt")).listen(process.env.PORT, process.env.HOST);`,
  });
  assert.deepEqual(await detect(nuxt), { framework: "nuxt", kind: "process", start: "node .output/server/index.mjs" });
  await s.slipway("deploy", nuxt);
  assert.equal((await s.get("nuxt-app.localhost")).body, "nuxt");

  const rr = await s.fixture("rr-app", {
    "package.json": JSON.stringify({ dependencies: { "@react-router/serve": "7" } }),
    "build/server/index.js": "export default {}",
    "build/client/assets/a.js": "x",
  });
  assert.deepEqual(await detect(rr), { framework: "react-router", kind: "process", start: "npx react-router-serve ./build/server/index.js" });
  const spa = await s.fixture("rr-spa", { "package.json": "{}", "build/client/index.html": "spa" });
  assert.deepEqual(await detect(spa), { framework: "static", kind: "static", from: "build/client" });

  const mono = await s.fixture("next-mono", {
    "package.json": "{}",
    ".next/standalone/apps/web/server.js": listener("HOSTNAME", 'fs.readFileSync(".next/static/c.js", "utf8") + fs.readFileSync("public/p.txt", "utf8")'),
    ".next/static/c.js": "c",
    "public/p.txt": "p",
  });
  assert.deepEqual(await detect(mono), { framework: "next", kind: "process", start: "cd apps/web && HOSTNAME=$HOST node server.js" });
  await s.slipway("deploy", mono);
  assert.equal((await s.get("next-mono.localhost")).body, "cp");
});

test("detect refuses a directory that does not exist", async () => {
  await assert.rejects(s.slipway("detect", "/nonexistent"), /not a directory/);
});

test("an unbuilt project asks for a build instead of uploading sources", async () => {
  const dir = await s.fixture("raw-app", {
    "package.json": JSON.stringify({ name: "raw-app", scripts: { build: "vite build" } }),
    "src/main.ts": "x",
  });
  await assert.rejects(s.slipway("deploy", dir), /npm run build/);
});

test("slipway.json pins the app name and its settings win over detection", async () => {
  const dir = await s.fixture("pinned-src", {
    "slipway.json": JSON.stringify({ name: "pinned" }),
    "dist/index.html": "pinned",
    "package.json": "{}",
  });
  assert.match(await s.slipway("deploy", dir), /deployed pinned \(static\)/);
});

test("a built site passed directly deploys as is, not its build/ page folder", async () => {
  const project = await s.fixture("landing", {
    "package.json": JSON.stringify({ name: "landing", scripts: { build: "astro build" }, devDependencies: { astro: "5" } }),
    "dist/index.html": "home",
    "dist/build/index.html": "redirect",
    "dist/services/index.html": "services",
    "dist/robots.txt": "robots",
  });
  const dist = `${project}/dist`;
  assert.deepEqual(await detect(dist), { framework: "static", kind: "static", from: "." });
  assert.match(await s.slipway("deploy", dist, "--name", "landing-dist"), /deployed landing-dist \(static\)/);
  assert.equal((await s.get("landing-dist.localhost")).body, "home");
  assert.equal((await s.get("landing-dist.localhost", "/services/")).body, "services");
  assert.equal((await s.get("landing-dist.localhost", "/robots.txt")).body, "robots");
  // From the project root, dist/ is still the output.
  assert.deepEqual(await detect(project), { framework: "static", kind: "static", from: "dist" });
});

test("a Vite project root's source index.html does not hide its dist/", async () => {
  const dir = await s.fixture("vite-root", {
    "package.json": JSON.stringify({ name: "vite-root", scripts: { build: "vite build" } }),
    "index.html": '<script type="module" src="/src/main.ts"></script>',
    "dist/index.html": "built",
  });
  assert.deepEqual(await detect(dir), { framework: "static", kind: "static", from: "dist" });
});

test("a Jekyll project root deploys its _site, not its source index.html", async () => {
  const dir = await s.fixture("jekyll-root", {
    "_config.yml": "title: blog",
    "Gemfile": 'gem "jekyll"',
    "index.html": "---\nlayout: home\n---",
    "_site/index.html": "built",
  });
  assert.deepEqual(await detect(dir), { framework: "static", kind: "static", from: "_site" });
});

test("a plain directory with index.html is still a static site", async () => {
  const dir = await s.fixture("plain-site", { "index.html": "plain" });
  assert.deepEqual(await detect(dir), { framework: "static", kind: "static", from: "." });
});
