import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkThread, nativeAgent, sendReview } from "./agents.ts";
import { config } from "./config.ts";

const validId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{32}$/.test(id);

// Separate accounts, servers and machines. Never resolve a session name supplied by the cloud.
function routes(token: string) {
  const account = createHash("sha256").update(JSON.stringify([config.apiUrl, token])).digest("hex");
  return path.join(config.home, "review-routes", account);
}

// Only opaque grouping labels cross the network. The Worker assigns a fresh route per
// submission, batch and label, so reusing a batch name cannot target a previous session.
export function destinations(threads: unknown[], token: string) {
  const directory = routes(token);
  const labels = new Map<string, string>();
  const targets = threads.map(thread => {
    if (thread == null || thread === "") return;
    if (typeof thread !== "string") throw new Error("expected a session id");
    const id = nativeAgent(thread) ? thread : "t3:" + thread;
    checkThread(id);
    if (!labels.has(id)) labels.set(id, randomUUID());
    return id;
  });
  if (labels.size) mkdirSync(directory, { recursive: true, mode: 0o700 });
  return {
    labels: targets.map(id => id && labels.get(id)),
    save(results: { route?: string }[]) {
      const seen = new Map<string, string>();
      targets.forEach((id, i) => {
        if (!id) return;
        const route = results[i]?.route;
        if (!validId(route)) throw new Error("Review uploaded without a delivery route. Use wait to collect the reply.");
        if (seen.get(route) === id) return;
        writeFileSync(path.join(directory, route), id, { mode: 0o600, flag: "wx" });
        seen.set(route, id);
      });
      if (seen.size) console.error("Keep `slipway connect` running on this machine to receive replies.");
    },
  };
}

type Review = { route: string; key: string; message: string };

export async function connect(token: string, once: boolean) {
  const directory = routes(token);
  const endpoint = new URL("/api/reviews", config.apiUrl);
  const request = async (receipt?: Pick<Review, "route" | "key">) => {
    const response = await fetch(endpoint, {
      method: receipt ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: receipt && JSON.stringify(receipt),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Slipway Cloud returned ${response.status}. Check your login with slipway doctor.`);
    return response;
  };
  if (!once) console.error("Listening for Slipway Cloud reviews. Press Ctrl-C to disconnect.");
  let delay = 5000;
  do {
    try {
      const reviews: Review[] = await (await request()).json();
      let failed = false;
      for (const { route, key, message } of reviews) {
        if (!validId(route) || !validId(key) || typeof message !== "string") throw new Error("Invalid review");
        try {
          const id = readFileSync(path.join(directory, route), "utf8");
          await sendReview(id, message, ["cloud", config.apiUrl, route, key]);
          await request({ route, key });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          console.error((error as Error).message);
          failed = true;
        }
      }
      if (failed) throw new Error("Delivery pending. Unconfirmed reviews stay in Slipway Cloud.");
      delay = 5000;
    } catch (error) {
      if (once) throw error;
      delay = Math.min(delay * 2, 60_000);
      console.error((error as Error).message, `Retrying in ${delay / 1000}s.`);
    }
    if (!once) await sleep(delay);
  } while (!once);
}
