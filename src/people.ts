import { randomBytes, randomInt } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.ts";

// The people signed in to the iPhone app who own this server: whoever scanned a code from
// `slipway pair`. They are Clerk users, kept by Clerk user id in people.json.

export type Person = { id: string; name?: string; paired: string };

const peopleFile = () => path.join(config.home, "people.json");

export async function readPeople(): Promise<Person[]> {
  return JSON.parse(await readFile(peopleFile(), "utf8").catch(() => "[]"));
}

async function writePeople(people: Person[]) {
  const tmp = `${peopleFile()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(people, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, peopleFile());
}

// Callers serialise changes.
export async function addPerson(id: string, name: string | undefined) {
  const people = (await readPeople()).filter((p) => p.id !== id);
  await writePeople([...people, { id, name, paired: new Date().toISOString() }]);
}

export async function removePerson(id: string): Promise<boolean> {
  const people = await readPeople();
  if (!people.some((p) => p.id === id)) return false;
  await writePeople(people.filter((p) => p.id !== id));
  return true;
}

// Pairing codes: 8 characters without look-alikes (no 0/O, 1/I), single use, for 10 minutes,
// in memory only. Each person gets 10 wrong guesses per 10 minutes, so guessing one of 32^8
// codes is hopeless, and nobody's guessing can get in the way of anyone else's pairing.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_TTL_MS = 10 * 60_000;
const MAX_MISSES = 10;
const codes = new Map<string, number>(); // code → expiry
const misses = new Map<string, number[]>(); // person → times of wrong guesses

export function newCode(): { code: string; expiresAt: string } {
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  const expires = Date.now() + CODE_TTL_MS;
  codes.set(code, expires);
  return { code, expiresAt: new Date(expires).toISOString() };
}

/** Uses up a code for a person, unless they've guessed wrong too often lately. */
export function redeem(given: string, person: string): "paired" | "unknown" | "throttled" {
  const now = Date.now();
  for (const [c, expires] of codes) if (expires < now) codes.delete(c);
  for (const [p, times] of misses) if (times.every((t) => now - t > CODE_TTL_MS)) misses.delete(p);
  const recent = (misses.get(person) ?? []).filter((t) => now - t <= CODE_TTL_MS);
  if (recent.length >= MAX_MISSES) return "throttled";
  if (codes.delete(given.trim().toUpperCase().replace(/[\s-]/g, ""))) return "paired";
  misses.set(person, [...recent, now]);
  return "unknown";
}
