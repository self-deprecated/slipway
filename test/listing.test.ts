import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { readdir, readFile, readlink } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { after, suite, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { useServer } from "./helpers.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = http.createServer((_req, res) => {
  res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] }));
});
await new Promise<void>((r) => jwks.listen(0, "127.0.0.1", r));
after(() => jwks.close());
const iss = `http://127.0.0.1:${(jwks.address() as net.AddressInfo).port}`;
function session(sub: string) {
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc({ alg: "RS256", kid: "k1" })}.${enc({ sub, iss, exp: Math.floor(Date.now() / 1000) + 600 })}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

// Repeatable: the seed is in every failure's message, and SEED runs it again.
const seed = Number(process.env.SEED ?? Date.now() % 1e6);
function randomFrom(state: number) {
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

type Who = { token: string; person?: string; id?: string; apps?: RegExp };
const readJson = async (file: string, missing: unknown) => {
  const text = await readFile(file, "utf8").catch(() => undefined);
  return text === undefined ? missing : JSON.parse(text);
};

// What someone's inbox should say, worked out from the files alone.
async function expected(home: string, who: Who) {
  const rows = [];
  for (const name of await readdir(path.join(home, "apps"))) {
    const dir = path.join(home, "apps", name);
    const release = path.basename(await readlink(path.join(dir, "current")).catch(() => ""));
    if (!release) continue;
    const meta = await readJson(path.join(dir, "meta.json"), {});
    if (who.apps && (!who.apps.test(name) || (meta.tokenId && meta.tokenId !== who.id))) continue;
    const notes: any[] = await readJson(path.join(dir, "feedback", "notes.json"), []);
    const seen = await readJson(path.join(dir, "feedback", "seen.json"), {});
    rows.push({
      name,
      access: meta.access ?? "tailnet",
      expiresAt: meta.expiresAt,
      release: { id: release, ...(await readJson(path.join(dir, "meta", `${release}.json`), {})) },
      unseen: !!who.person && seen[who.person] !== release,
      notes: {
        draft: notes.filter((n) => !n.sent && n.author === who.person).length,
        sent: notes.filter((n) => n.sent && !n.done).length,
      },
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

const byName = (rows: any[]) =>
  rows.map(({ url: _, kind: __, updated: ___, ...row }) => row).sort((a, b) => a.name.localeCompare(b.name));
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

const env = { SLIPWAY_CLERK_ISSUER: iss };
const preload = `--import=${pathToFileURL(path.join(import.meta.dirname, "hide-changes.ts"))}`;
const servers = {
  "after random changes, everyone's inbox and app list match the files": useServer(env),
  "and where the file system can't tell that a file changed": useServer({ ...env, NODE_OPTIONS: preload }),
};

suite("listings", { concurrency: true }, () => {
  for (const [title, s] of Object.entries(servers)) {
    test(title, async () => {
      const random = randomFrom(seed);
      const pick = <T>(from: T[]) => from[Math.floor(random() * from.length)];
      const home = s.env.SLIPWAY_HOME!;
      const api = async (who: Who, method: string, route: string, body?: unknown, headers = {}) => {
        const reply = await s.request("localhost", route, {
          method,
          headers: { authorization: `Bearer ${who.token}`, ...headers },
          body: body === undefined || Buffer.isBuffer(body) ? (body as Buffer | undefined) : JSON.stringify(body),
        });
        return { status: reply.status, json: JSON.parse(reply.body) };
      };

      const owner: Who = { token: (await readFile(path.join(home, "token"), "utf8")).trim() };
      const people = ["user_ana", "user_ben", "user_cat"].map((person): Who => ({ person, token: session(person) }));
      for (const p of people) {
        const { code } = (await api(owner, "POST", "/api/pairings")).json;
        assert.equal((await api(p, "POST", "/api/pair", { code })).status, 200);
      }
      const agents: Who[] = [];
      for (const [name, apps, only] of [["any", "*", /./], ["a-only", "a-*", /^a-/]] as const) {
        agents.push({ token: (await api(owner, "POST", "/api/tokens", { name, apps })).json.token, apps: only });
      }
      const stored = await readJson(path.join(home, "tokens.json"), []);
      agents.forEach((a, i) => (a.id = stored[i].id));

      const site = await s.fixture("site", { "index.html": "hi" });
      const { stdout: tar } = await promisify(execFile)("tar", ["-czf", "-", "-C", site, "."], { encoding: "buffer" });
      const names = ["a-one", "a-two", "b-one", "b-two"];
      await Promise.all(names.map((name) => api(owner, "PUT", `/api/apps/${name}`, tar)));
      const kinds = ["deploy", "deploy", "rollback", "note", "note", "note", "edit", "delete", "send", "done", "seen", "access", "pin", "remove"];
      let steps: string[] = []; // three rounds of every kind of change, each in a random order
      for (let i = 0; i < 3; i++) steps = steps.concat(kinds.map((k) => [random(), k] as const).sort((a, b) => a[0] - b[0]).map(([, k]) => k));
      const done = new Set<string>();

      for (const [step, what] of steps.entries()) {
        const name = pick(names);
        const app = `/api/apps/${name}`;
        const person = pick(people);
        const change = async () => {
          if (what === "deploy") {
            const meta = encodeURIComponent(JSON.stringify({ message: `step ${step}` }));
            const ttl: Record<string, string> = random() < 0.3 ? { "x-slipway-ttl": "86400" } : {};
            return api(pick([owner, ...agents]), "PUT", app, tar, { "x-slipway-meta": meta, ...ttl });
          }
          if (what === "rollback") return api(owner, "POST", `${app}/rollback`);
          if (what === "note") return api(person, "POST", `${app}/feedback`, { text: "x" });
          if (what === "edit" || what === "delete") {
            const drafts = (await api(person, "GET", `${app}/feedback?state=draft`)).json;
            if (!drafts.length) return;
            const note = `${app}/feedback/${pick<any>(drafts).id}`;
            return what === "edit" ? api(person, "PATCH", note, { text: "y" }) : api(person, "DELETE", note);
          }
          if (what === "send") return api(person, "POST", `${app}/feedback/send`);
          if (what === "done") {
            const sent = (await api(owner, "GET", `${app}/feedback`)).json;
            return sent.length ? api(owner, "POST", `${app}/feedback/done`, { ids: [pick<any>(sent).id] }) : undefined;
          }
          if (what === "seen") {
            const releases = (await api(person, "GET", `${app}/releases`)).json;
            return releases.length ? api(person, "POST", `${app}/seen`, { release: pick<any>(releases).id }) : undefined;
          }
          if (what === "access") return api(owner, "PUT", `${app}/access`, { access: pick<any>(["tailnet", "owners", ["ana@example.com"]]) });
          if (what === "pin") return api(person, "POST", `${app}/pin`);
          if (random() < 0.5) return api(owner, "DELETE", app);
        };
        // Someone else is looking while it changes: they may see it before or after, not keep it.
        const [reply] = await Promise.all([change(), api(pick(people), "GET", "/api/inbox")]);
        assert.ok((reply?.status ?? 200) < 500, JSON.stringify(reply));
        if (reply && reply.status < 300) done.add(what);

        const check = async (who: Who) => {
          const rows = plain(await expected(home, who));
          const message = `seed ${seed}, step ${step}: ${what} ${name}, seen by ${who.person ?? who.id ?? "owner"}`;
          assert.deepEqual(byName((await api(who, "GET", "/api/inbox")).json), rows, message);
          const listed = rows.map(({ unseen: _, notes: __, ...row }: any) => row);
          assert.deepEqual(byName((await api(who, "GET", "/api/apps")).json), listed, message);
        };
        await Promise.all([...people, ...agents, owner].map(check));
      }
      assert.ok(done.size >= 5, `most kinds of change happened: ${[...done]}`);
    });
  }
});
