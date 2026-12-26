import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { promisify } from "node:util";

// SLIPWAY_BIN tests a built package instead of the checkout.
export const cli = process.env.SLIPWAY_BIN ?? path.resolve(import.meta.dirname, "../bin/slipway");

export type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// One Slipway server per test file, with its own state directory and port.
// Registers before/after hooks; the returned object is filled in by `before`.
export function useServer(extraEnv: Record<string, string> = {}) {
  const ctx = {
    tmp: "",
    port: 0,
    env: {} as NodeJS.ProcessEnv,
    server: undefined as ChildProcess | undefined,

    // Run the CLI against this server and return stdout.
    async slipway(...args: string[]) {
      return (await promisify(execFile)(cli, args, { env: ctx.env })).stdout;
    },

    // Request through the server with a given Host header (*.localhost routing).
    request(
      host: string,
      urlPath = "/",
      opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
    ) {
      return new Promise<Reply>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: ctx.port,
            path: urlPath,
            method: opts.method ?? "GET",
            headers: { host: `${host}:${ctx.port}`, ...opts.headers },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (c) => (body += c));
            res.on("error", reject);
            res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
          },
        );
        req.on("error", reject);
        req.end(opts.body);
      });
    },

    get(host: string, urlPath = "/", headers: Record<string, string> = {}) {
      return ctx.request(host, urlPath, { headers });
    },

    // Open a WebSocket through the server and resolve with the first text frame
    // (unmasked, under 126 bytes — enough for test servers).
    websocket(host: string, urlPath = "/") {
      return new Promise<string>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: ctx.port,
          path: urlPath,
          headers: {
            host: `${host}:${ctx.port}`,
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          },
        });
        req.on("upgrade", (_res, socket, head) => {
          let buf = head;
          const read = () => {
            if (buf.length >= 2 && buf.length >= 2 + buf[1]) {
              socket.destroy();
              resolve(buf.subarray(2, 2 + buf[1]).toString());
            }
          };
          socket.on("data", (d: Buffer) => ((buf = Buffer.concat([buf, d])), read()));
          read();
        });
        req.on("response", (res) => reject(new Error(`no upgrade: ${res.statusCode}`)));
        req.on("error", reject);
        req.end();
      });
    },

    // Write files into a fresh directory under the test's tmp dir.
    async fixture(name: string, files: Record<string, string>) {
      const dir = path.join(ctx.tmp, "src", name);
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), content);
      }
      return dir;
    },

    // (Re)start the server process, e.g. to test what survives a restart.
    async start() {
      const server = spawn(cli, ["serve"], { env: ctx.env, stdio: ["ignore", "pipe", "pipe"] });
      ctx.server = server;
      let stderr = "";
      server.stderr!.on("data", (d) => (stderr += d));
      await new Promise<void>((resolve, reject) => {
        server.stdout!.on("data", (d) => String(d).includes("listening") && resolve());
        server.once("exit", (code) => reject(Object.assign(new Error(`slipway serve exited (${code}): ${stderr}`), { stderr })));
      });
      server.stderr!.pipe(process.stderr);
    },

    async stop() {
      const server = ctx.server;
      if (!server || server.exitCode !== null || server.signalCode !== null) return;
      server.kill("SIGTERM");
      await new Promise((r) => server.once("exit", r));
    },
  };

  before(async () => {
    ctx.tmp = await mkdtemp(path.join(os.tmpdir(), "slipway-test-"));
    ctx.env = { ...process.env, XDG_CONFIG_HOME: path.join(ctx.tmp, "config"), SLIPWAY_HOME: path.join(ctx.tmp, "home"), ...extraEnv };
    for (const key of ["SLIPWAY_TOKEN", "SLIPWAY_DOMAIN", "SLIPWAY_URL", "SLIPWAY_HOST"]) if (!(key in extraEnv)) delete ctx.env[key];
    // Test files run in parallel, so another one can take the port between picking and binding it.
    for (let attempt = 1; ; attempt++) {
      ctx.port = await freePort();
      ctx.env.SLIPWAY_PORT = String(ctx.port);
      try {
        await ctx.start();
        break;
      } catch (err) {
        if (attempt === 5 || !String((err as { stderr?: string }).stderr).includes("EADDRINUSE")) throw err;
      }
    }
  });

  after(async () => {
    await ctx.stop();
    await rm(ctx.tmp, { recursive: true, force: true });
  });

  return ctx;
}
