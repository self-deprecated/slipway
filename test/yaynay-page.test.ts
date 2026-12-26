import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

// The deck page's own script, run on just enough of a DOM to see which images it asks for.
const script = /<script>([\s\S]*)<\/script>/.exec(readFileSync(new URL("../src/yaynay.html", import.meta.url), "utf8"))![1]!;

class Node {
  attrs: Record<string, string> = {};
  children: Node[] = [];
  on: Record<string, Set<() => void>> = {};
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  style = {};
  complete = false;
  tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  loads = 0;
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
    if (k === "src") this.complete = !++this.loads; // starts loading
  }
  getAttribute(k: string) {
    return this.attrs[k] ?? null;
  }
  addEventListener(type: string, fn: () => void, { once = false } = {}) {
    const set = (this.on[type] ??= new Set());
    const run = () => (set.delete(run), fn());
    set.add(once ? run : fn);
  }
  append(...nodes: Node[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Node[]) {
    this.children = nodes;
  }
  querySelector() {
    return null;
  }
  focus() {}
  all(tags: string[]): Node[] {
    return this.children.flatMap((c) => (c instanceof Node ? [...(tags.includes(c.tag) ? [c] : []), ...c.all(tags)] : []));
  }
}

type Card = { id: string; media?: string[]; options?: { id: string; label: string; media?: string[] }[] };

async function open(cards: Card[], { saveData = false, hidden = false } = {}) {
  const byId: Record<string, Node> = {};
  const images: Node[] = []; // every <img> made, on the page or not
  const events: Record<string, () => void> = {};
  const main = () => byId.main!.all(["img", "video"]);
  const document = {
    hidden,
    documentElement: new Node("html"),
    getElementById: (id: string) => (byId[id] ??= new Node("div")),
    createElement: (tag: string) => {
      const node = new Node(tag);
      if (tag === "img") images.push(node);
      return node;
    },
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector.includes("img") ? main() : []),
    addEventListener: (type: string, fn: () => void) => (events[type] = fn),
  };
  const page = vm.createContext({
    document,
    location: { search: "", hash: "" },
    navigator: { connection: { saveData } },
    window: new Node("window"),
    matchMedia: () => ({ matches: false }),
    CSS: { escape: (s: string) => s },
    URLSearchParams,
    URL,
    clearTimeout() {},
    setTimeout: (fn: () => void, ms: number) => void (ms < 1000 && fn()), // answering, without its animation
    fetch: async (url: string) => ({
      ok: true,
      json: async () => (url.includes("/deck") ? { cards: cards.map((c) => ({ batch: "b", channel: "app", stage: "design", question: "?", ...c })), rates: {} } : { deliveries: [] }),
    }),
  });
  const run = (code: string) => vm.runInContext(code, page);
  const tick = () => new Promise((r) => setImmediate(r));
  const file = (img: Node) => img.attrs.src!.split("/").at(-1)!;
  run(script);
  await tick();
  return {
    document,
    events,
    run,
    // What's fetched for later: images made that aren't on the page. `since` skips the ones already seen.
    ahead: (since = 0) => images.slice(since).filter((i) => !main().includes(i)).map(file),
    made: () => images.length,
    shown: () => main().map((m) => ({ file: file(m), loads: m.loads })),
    held: () => [...(run("ahead") as Node[])].map(file),
    async settle(type = "load") {
      const shown = main();
      // One download serves every image with its address, so a preload the card opened on ends with it.
      for (const i of images) if (shown.some((m) => m.attrs.src === i.attrs.src)) i.complete = true;
      for (const m of shown) {
        m.complete = true;
        for (const fn of m.on[m.tag === "video" && type === "load" ? "loadedmetadata" : type] ?? []) fn();
      }
      await tick();
    },
    async answer(verdict = "yay") {
      run(`answer({ verdict: "${verdict}" })`);
      await tick();
    },
  };
}

const deck = (n: number): Card[] => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, media: [`${i}.png`] }));

test("the next card's image is fetched once this card's own is in, one card ahead", async () => {
  const p = await open(deck(4));
  assert.deepEqual(p.ahead(), []); // this card's image comes first
  await p.settle();
  assert.deepEqual(p.ahead(), ["1.png"]);
  await p.answer();
  assert.deepEqual(p.held(), ["1.png"]); // still held while the card that shows it loads
  await p.settle();
  assert.deepEqual(p.held(), ["2.png"]);
});

test("a card whose image fails still gets the next one ready", async () => {
  const p = await open(deck(2));
  await p.settle("error");
  assert.deepEqual(p.ahead(), ["1.png"]);
});

test("a card that opens on a preload that then fails asks for its image once more", async () => {
  const p = await open(deck(3));
  await p.settle();
  await p.answer(); // 1.png is still on its way
  await p.settle("error");
  assert.deepEqual(p.shown(), [{ file: "1.png", loads: 2 }]);
  assert.deepEqual(p.held(), ["1.png"]); // the next card still waits for this one
  await p.settle("error");
  assert.deepEqual(p.shown(), [{ file: "1.png", loads: 2 }]); // once, not for ever
  assert.deepEqual(p.held(), ["2.png"]);
});

test("drawing the card again doesn't fetch the next one again", async () => {
  const p = await open(deck(3));
  await p.settle();
  const made = p.made();
  p.run("render()");
  await p.settle();
  p.run("render()");
  await p.settle();
  assert.equal(p.made(), made + 2); // this card's own, drawn twice
  assert.deepEqual(p.held(), ["1.png"]);
});

test("undo changes which card is next", async () => {
  const p = await open(deck(4));
  await p.settle();
  await p.answer();
  await p.settle();
  assert.deepEqual(p.held(), ["2.png"]);
  await p.run("undo()");
  await p.settle();
  assert.deepEqual(p.held(), ["1.png"]);
});

test("options' images are fetched as the card shows them, videos never", async () => {
  const p = await open([
    { id: "a" },
    { id: "b", media: ["b.png", "b.mp4"], options: [{ id: "x", label: "X", media: ["x.png", "x2.png"] }, { id: "y", label: "Y", media: ["y.mov"] }, { id: "z", label: "Z" }] },
  ]);
  assert.deepEqual(p.ahead(), ["b.png", "x.png"]); // the first card has nothing of its own to wait for
});

test("nothing is fetched ahead with Save-Data on, or in a hidden tab until it's back", async () => {
  const saving = await open(deck(3), { saveData: true });
  await saving.settle();
  assert.deepEqual(saving.ahead(), []);
  const p = await open(deck(3), { hidden: true });
  await p.settle();
  assert.deepEqual(p.ahead(), []);
  p.document.hidden = false;
  p.events.visibilitychange!();
  assert.deepEqual(p.ahead(), ["1.png"]);
});
