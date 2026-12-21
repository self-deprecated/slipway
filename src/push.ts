import { createCipheriv, randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";

// Push notifications to the iPhone app, through the app's relay (SLIPWAY_PUSH_RELAY,
// docs/adr/0003-push-relay.md). Each device gave this server a push id and its own key; the
// notification is encrypted for the device, so the relay sees only ciphertext. Pushes are hints:
// the app fetches the inbox itself, so a lost one only delays it.

export type Device = { pushId: string; key: string; user: string; updated: string };

const devicesFile = () => path.join(config.home, "devices.json");

export async function readDevices(): Promise<Device[]> {
  return JSON.parse(await readFile(devicesFile(), "utf8").catch(() => "[]"));
}

async function writeDevices(devices: Device[]) {
  const tmp = `${devicesFile()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(devices, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, devicesFile());
}

// A push id moves to whoever registered it last; each user keeps their 10 most recent devices.
// Callers serialise changes.
export async function addDevice(user: string, pushId: string, key: string) {
  const others = (await readDevices()).filter((d) => d.pushId !== pushId);
  const mine = [{ pushId, key, user, updated: new Date().toISOString() }, ...others.filter((d) => d.user === user)];
  await writeDevices([...others.filter((d) => d.user !== user), ...mine.slice(0, 10)]);
}

export async function removeDevices(user: string) {
  await writeDevices((await readDevices()).filter((d) => d.user !== user));
}

export async function removeDevice(pushId: string, user?: string) {
  const devices = await readDevices();
  await writeDevices(devices.filter((d) => d.pushId !== pushId || (user !== undefined && d.user !== user)));
}

// A deploy names its app and release; a Yay/Nay batch (`yaynay`) has neither, and opens the deck; a
// piece of copy (`copy`) opens on the app's Copy tab. `badge` is the app icon's number: the server's
// unanswered Yay/Nay cards.
export type Notification = { title: string; body: string; server: string; app?: string; release?: string; path: string; yaynay?: string; copy?: string; badge?: number };

/** AES-256-GCM, as base64 of nonce (12 bytes), ciphertext and tag (16): CryptoKit's combined box. */
export function seal(key: Buffer, message: object): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(message)), cipher.final()]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64");
}

/** Sends to every registered device, in the background. Push ids the relay no longer knows are removed. */
export function pushAll(note: Notification, onGone: (pushId: string) => Promise<void>) {
  const relay = config.pushRelay;
  if (!relay) return;
  readDevices().then(
    (devices) =>
      devices.forEach(async (d) => {
        try {
          const res = await fetch(new URL("/v1/push", relay), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pushId: d.pushId, ciphertext: seal(Buffer.from(d.key, "base64"), note) }),
            signal: AbortSignal.timeout(15_000),
          });
          if (res.status === 404) await onGone(d.pushId);
          else if (!res.ok) console.error(`push to ${d.user}: relay ${res.status} ${await res.text()}`);
        } catch (e) {
          console.error(`push to ${d.user}:`, (e as Error).message);
        }
      }),
    (err) => console.error("reading devices:", err.message),
  );
}
