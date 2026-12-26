import http from "node:http";
import type { AddressInfo } from "node:net";

/** What becomes of a request: "dropped" never reaches the server; "lost" does, but its reply doesn't come back; a number is the proxy's own answer. */
export type Fate = "dropped" | "lost" | number | undefined;

/** A proxy with a bad connection, to put between the CLI and a server (its address is asked for with each request). */
export async function badProxy(target: () => string) {
  const proxy = {
    url: "",
    seen: [] as string[],
    /** Decides what becomes of each request. */
    fate: (_request: string): Fate => undefined,
    /** Drop every connection. The server isn't told: it goes on with what it was asked. */
    cut: () => server.closeAllConnections(),
    close: () => (server.close(), server.closeAllConnections()),
  };
  const server = http.createServer((req, res) => {
    const request = `${req.method} ${req.url}`;
    proxy.seen.push(request);
    const fate = proxy.fate(request);
    if (fate === "dropped") return req.socket.destroy();
    if (typeof fate === "number") return res.writeHead(fate).end("<html>away</html>");
    const { host: _, ...headers } = req.headers;
    const up = http.request(new URL(req.url!, target()), { method: req.method, headers, agent: false }, (reply) => {
      if (fate === "lost") return reply.resume().on("end", () => req.socket.destroy());
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    up.on("error", () => req.socket.destroy());
    req.pipe(up);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  proxy.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return proxy;
}
