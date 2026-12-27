// Random texts changed on both sides, and what the /copy page's `carry` makes of them: the app's port must agree.
import { carry } from "../../src/copy-diff.js";

let seed = 11;
const int = (n) => (seed = (seed * 48271) % 2147483647) % n;
const words = () => Array.from({ length: 1 + int(3) }, () => ["harbor", "night", "ferry,", "Hven’s", "boat 🛥️", "æble", "at 23:00.", "\n\n"][int(8)]).join(" ");
const change = (s) => {
  for (let i = 0; i < 1 + int(3); i++) {
    const at = int(s.length + 1), end = Math.min(s.length, at + int(12));
    s = (s.slice(0, at) + (int(3) ? ` ${words()} ` : "") + s.slice(end)).toWellFormed();
  }
  return s;
};
const cases = [];
for (let i = 0; i < 1500; i++) {
  const base = Array.from({ length: 1 + int(12) }, words).join(" "), mine = change(base), next = change(base);
  const c = carry(base, mine, next);
  cases.push({ base, mine, next, put: c.put, left: c.left, moves: Array.from({ length: mine.length + 1 }, (_, at) => c.move(at) ?? -1) });
}
console.log(JSON.stringify(cases));
