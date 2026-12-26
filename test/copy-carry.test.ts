import assert from "node:assert/strict";
import { test } from "node:test";
import { carry } from "../src/copy-diff.js";

const apply = (next: string, put: { at: number; del: string; ins: string }[]) => {
  for (const e of [...put].reverse()) {
    assert.equal(next.slice(e.at, e.at + e.del.length), e.del, "it replaces the words it was made to");
    next = next.slice(0, e.at) + e.ins + next.slice(e.at + e.del.length);
  }
  return next;
};
const base = "The night ferry leaves the harbor at nine.";

test("changes to different words are both kept", () => {
  const c = carry(base, "The last night ferry leaves the harbor at ten.", "The night boat quietly leaves the harbor at nine.");
  assert.equal(apply("The night boat quietly leaves the harbor at nine.", c.put), "The last night boat quietly leaves the harbor at ten.");
  assert.deepEqual(c.left, []);
});

test("changes to the same words are left, and one that both made is neither made twice nor left", () => {
  const next = "The night boat leaves the harbor at ten.";
  const c = carry(base, "The night ship leaves the harbor at ten.", next);
  assert.equal(apply(next, c.put), next);
  assert.deepEqual(c.left, [{ at: 10, del: "ferry", ins: "ship" }]);
  assert.equal(c.move(12), null);
  assert.equal(c.move(36), 36); // in "ten", which is there
});

test("whatever changes: nothing of the owner's vanishes, and places move with the words around them", () => {
  let seed = 7;
  const int = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const words = () => Array.from({ length: 1 + int(2) }, () => ["harbor", "night", "ferry", "crew", "light"][int(5)]).join(" ");
  const change = (s: string) => {
    for (let i = 0; i < 1 + int(3); i++) {
      const at = int(s.length + 1), end = Math.min(s.length, at + int(12));
      s = s.slice(0, at) + (int(3) ? ` ${words()} ` : "") + s.slice(end);
    }
    return s;
  };
  let left = 0, put = 0;
  for (let round = 0; round < 3000; round++) {
    const from = Array.from({ length: 1 + int(12) }, words).join(" "), mine = change(from), next = change(from), what = JSON.stringify([from, mine, next]);
    const c = carry(from, mine, next), got = apply(next, c.put);
    left += c.left.length;
    put += c.put.length;
    if (!c.left.length) for (const e of c.put) assert.ok(got.includes(e.ins), what);
    // A place within words that were put in is within them still.
    let grown = 0;
    for (const e of c.put) {
      for (let at = 0; at <= mine.length; at++) {
        const to = c.move(at);
        if (to === null) continue;
        assert.ok(to >= 0 && to <= got.length, what);
      }
      grown += e.ins.length - e.del.length;
    }
    assert.equal(got.length, next.length + grown, what);
    assert.equal(apply(from, carry(from, mine, from).put), mine, what);
    const same = carry(from, mine, from);
    for (let at = 0; at <= mine.length; at++) assert.equal(same.move(at), at, what);
    const both = carry(from, mine, mine);
    assert.deepEqual([both.put, both.left], [[], []], what);
  }
  assert.ok(left > 300 && put > 300, `${left} left, ${put} put`);
});
