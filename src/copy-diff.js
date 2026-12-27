// The word diff Copy is built on, shared by the server (the agent's message lists the owner's own
// edits) and the /copy page (which animates each revision and marks the owner's edits). Plain
// JavaScript so the server can inline it into the page as it is: no imports, no types outside JSDoc.

/** @typedef {{ t: "eq", s: string } | { t: "chg", del: string, ins: string }} Seg */

/** The most table cells a diff fills (4 bytes each): beyond it, what lies between the shared ends is one change. */
const MAX_CELLS = 4_000_000;

/** Words, runs of whitespace and single punctuation marks: the unit the diff works in.
 * @param {string} s */
export const tokens = (s) => s.match(/\s+|[\p{L}\p{N}'’&-]+|[^\s\p{L}\p{N}]/gu) ?? [];

/** Word diff of two strings: unchanged runs and changes (what went, what came), in order.
 * @param {string} a @param {string} b @returns {Seg[]} */
export function diff(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  // Shared ends need no table.
  let head = 0;
  while (head < A.length && head < B.length && A[head] === B[head]) head++;
  let tail = 0;
  while (tail < A.length - head && tail < B.length - head && A[A.length - 1 - tail] === B[B.length - 1 - tail]) tail++;
  const a2 = A.slice(head, A.length - tail);
  const b2 = B.slice(head, B.length - tail);
  const n = a2.length;
  const m = b2.length;
  const W = m + 1;
  // Two long texts with little in common (a rewrite of a 10,000-character post) would need a table of
  // hundreds of megabytes: past MAX_CELLS the middle is one change instead.
  const whole = (n + 1) * W > MAX_CELLS;
  const d = new Uint32Array(whole ? 0 : (n + 1) * W);
  for (let i = whole ? -1 : n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) d[i * W + j] = a2[i] === b2[j] ? d[(i + 1) * W + j + 1] + 1 : Math.max(d[(i + 1) * W + j], d[i * W + j + 1]);
  }
  /** @type {{ t: "eq" | "del" | "ins", s: string }[]} */
  const ops = A.slice(0, head).map((s) => ({ t: "eq", s }));
  if (whole) {
    for (const s of a2) ops.push({ t: "del", s });
    for (const s of b2) ops.push({ t: "ins", s });
  }
  for (let i = whole ? n : 0, j = whole ? m : 0; i < n || j < m; ) {
    if (i < n && j < m && a2[i] === b2[j]) ops.push({ t: "eq", s: a2[i++] }), j++;
    else if (j >= m || (i < n && d[(i + 1) * W + j] >= d[i * W + j + 1])) ops.push({ t: "del", s: a2[i++] });
    else ops.push({ t: "ins", s: b2[j++] });
  }
  for (const s of A.slice(A.length - tail)) ops.push({ t: "eq", s });

  // A lone space between two changes belongs to the change, or every other word flickers.
  /** @type {any[]} */
  const grouped = [];
  ops.forEach((o, k) => {
    const last = grouped.at(-1);
    if (o.t === "eq") {
      if (/^[ \t]+$/.test(o.s) && last?.t === "chg" && ops[k + 1] && ops[k + 1].t !== "eq") (last.del += o.s), (last.ins += o.s);
      else if (last?.t === "eq") last.s += o.s;
      else grouped.push({ t: "eq", s: o.s });
    } else {
      const g = last?.t === "chg" ? last : grouped[grouped.push({ t: "chg", del: "", ins: "" }) - 1];
      g[o.t] += o.s;
    }
  });
  // Spaces shared at a change's edges go back to the unchanged text.
  /** @type {Seg[]} */
  const out = [];
  /** @param {string} s */
  const eq = (s) => {
    if (!s) return;
    const last = out.at(-1);
    if (last?.t === "eq") last.s += s;
    else out.push({ t: "eq", s });
  };
  for (const g of grouped) {
    if (g.t === "eq") {
      eq(g.s);
      continue;
    }
    let pre = "";
    let post = "";
    while (g.del && g.ins && g.del[0] === g.ins[0] && /[ \t]/.test(g.del[0])) (pre += g.del[0]), (g.del = g.del.slice(1)), (g.ins = g.ins.slice(1));
    while (g.del && g.ins && g.del.at(-1) === g.ins.at(-1) && /[ \t]/.test(g.del.at(-1))) {
      post = g.del.at(-1) + post;
      g.del = g.del.slice(0, -1);
      g.ins = g.ins.slice(0, -1);
    }
    eq(pre);
    if (g.del === g.ins) eq(g.del);
    else out.push(g);
    eq(post);
  }
  return out;
}

/** The changes from `a` to `b`, each with where it starts in `b`.
 * @param {string} a @param {string} b @returns {{ del: string, ins: string, at: number }[]} */
export function edits(a, b) {
  /** @type {{ del: string, ins: string, at: number }[]} */
  const out = [];
  let at = 0;
  for (const s of diff(a, b)) {
    if (s.t === "eq") at += s.s.length;
    else out.push({ del: s.del, ins: s.ins, at }), (at += s.ins.length);
  }
  return out;
}

/** Carries the changes from `base` to `mine` over to `next`, which was made from `base` too: `put` are those to make in
 * `next` (`at` is where, before any of them is made), `left` those that `next` changed the same words of. `move`
 * takes a place in `mine` to its place in `next` once `put` are made, or null when what was there is gone.
 * @param {string} base @param {string} mine @param {string} next */
export function carry(base, mine, next) {
  /** @param {string} b */
  const spans = (b) => {
    let from = 0;
    let at = 0;
    const out = [];
    for (const s of diff(base, b)) {
      const [del, ins] = s.t === "eq" ? [s.s, s.s] : [s.del, s.ins];
      if (s.t === "chg") out.push({ from, to: from + del.length, at, del, ins, grows: ins.length - del.length });
      from += del.length;
      at += ins.length;
    }
    return out;
  };
  const theirs = spans(next);
  /** @param {number} p a place in `base` */
  const toNext = (p) => {
    let shift = 0;
    for (const t of theirs) {
      if (t.from < p && p < t.to) return null;
      if (t.from < p) shift += t.grows;
    }
    return p + shift;
  };
  const changes = spans(mine).map((m) => {
    const near = theirs.filter((t) => m.from <= t.to && t.from <= m.to);
    const same = near.length === 1 && near[0].from === m.from && near[0].to === m.to && near[0].ins === m.ins;
    return { ...m, same, fits: !near.length };
  });
  return {
    put: changes.filter((m) => m.fits).map((m) => ({ at: /** @type {number} */ (toNext(m.from)), del: m.del, ins: m.ins })),
    left: changes.filter((m) => !m.fits && !m.same).map(({ at, del, ins }) => ({ at, del, ins })),
    /** @param {number} at @returns {number | null} */
    move(at) {
      let p = at; // in `base`
      let shift = 0;
      for (const m of changes) {
        if (at < m.at) break;
        if (at <= m.at + m.ins.length) {
          const start = m.fits || m.same ? toNext(m.from) : null;
          return start === null ? null : start + shift + at - m.at;
        }
        p -= m.grows;
        if (m.fits) shift += m.grows;
      }
      const there = toNext(p);
      return there === null ? null : there + shift;
    },
  };
}
