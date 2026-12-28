import vm from "node:vm";
import type { Reply } from "./helpers.ts";

// The Copy page's own script, whole, on just enough of a DOM to edit text and mark it up, against a
// real server. No layout, selection or keys. Its timers run 40 times faster; its intervals never do.

class Text {
  nodeType = 3;
  parentNode: Elem | null = null;
  data: string;
  constructor(data: string) {
    this.data = data;
  }
  get parentElement() {
    return this.parentNode;
  }
  get textContent() {
    return this.data;
  }
  splitText(at: number) {
    const rest = new Text(this.data.slice(at));
    this.data = this.data.slice(0, at);
    this.parentNode!.put(this.parentNode!.childNodes.indexOf(this) + 1, [rest]);
    return rest;
  }
  replaceWith(...nodes: (Node | string)[]) {
    const p = this.parentNode!, at = p.childNodes.indexOf(this);
    this.remove();
    p.put(at, nodes);
  }
  remove() {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
    this.parentNode = null;
  }
}
type Node = Text | Elem;

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
class Elem {
  [key: string]: any;
  nodeType = 1;
  parentNode: Elem | null = null;
  childNodes: Node[] = [];
  attrs: Record<string, string> = {};
  className = "";
  hidden = false;
  value = "";
  style = { setProperty() {} };
  tagName: string;
  dataset = new Proxy({} as Record<string, string>, {
    get: (_t, k) => this.attrs[`data-${kebab(String(k))}`],
    set: (_t, k, v) => ((this.attrs[`data-${kebab(String(k))}`] = String(v)), true),
  });
  classList = {
    contains: (c: string) => this.className.split(" ").includes(c),
    add: (...cs: string[]) => cs.forEach((c) => this.classList.toggle(c, true)),
    remove: (...cs: string[]) => cs.forEach((c) => this.classList.toggle(c, false)),
    toggle: (c: string, on = !this.classList.contains(c)) => {
      this.className = [...this.className.split(" ").filter((x) => x && x !== c), ...(on ? [c] : [])].join(" ");
    },
  };
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get parentElement() {
    return this.parentNode;
  }
  get children() {
    return this.childNodes.filter((n): n is Elem => n.nodeType === 1);
  }
  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(s: string) {
    for (const n of this.childNodes) n.parentNode = null;
    this.childNodes = [];
    if (s) this.put(0, [String(s)]);
  }
  put(at: number, nodes: (Node | string)[]) {
    const made = nodes.map((n) => (typeof n === "string" ? new Text(n) : n));
    for (const n of made) n.remove();
    this.childNodes.splice(at, 0, ...made);
    for (const n of made) n.parentNode = this;
  }
  append(...nodes: (Node | string)[]) {
    this.put(this.childNodes.length, nodes);
  }
  prepend(...nodes: (Node | string)[]) {
    this.put(0, nodes);
  }
  remove = Text.prototype.remove as (this: any) => void;
  replaceWith = Text.prototype.replaceWith as (this: any, ...nodes: (Node | string)[]) => void;
  normalize() {
    const kids = this.childNodes;
    this.childNodes = [];
    for (const n of kids) {
      const last = this.childNodes.at(-1);
      if (n instanceof Text && last instanceof Text) last.data += n.data;
      else if (!(n instanceof Text) || n.data) this.childNodes.push(n);
      if (n instanceof Elem) n.normalize();
    }
  }
  hasAttribute(k: string) {
    return k in this.attrs;
  }
  setAttribute(k: string, v: unknown) {
    this.attrs[k] = String(v);
  }
  addEventListener() {}
  focus() {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { width: 0, left: 0, right: 0, top: 0, bottom: 0 };
  }
  // Lists of tag, .class, [attr] and [attr="value"]; no descendants.
  matches(selector: string) {
    return selector.split(",").some((one) => {
      const s = one.trim().replace(/:not\([^)]*\)|:empty/g, "");
      const tag = /^[a-z]+/.exec(s)?.[0];
      return (
        (!tag || tag.toUpperCase() === this.tagName) &&
        [...s.matchAll(/\.([\w-]+)/g)].every((m) => this.classList.contains(m[1]!)) &&
        [...s.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].every((m) => m[1]! in this.attrs && (m[2] === undefined || this.attrs[m[1]!] === m[2]))
      );
    });
  }
  closest(selector: string): Elem | null {
    return this.matches(selector) ? this : (this.parentNode?.closest(selector) ?? null);
  }
  querySelectorAll(selector: string): Elem[] {
    if (/:not|:empty| \w/.test(selector.replace(/, /g, ","))) return [];
    return this.children.flatMap((c) => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  contains(n: Node | null): boolean {
    return !!n && (n === this || this.contains(n.parentNode));
  }
}

// From the start of an element up to a place in it, which is all the page measures without a selection.
class Range {
  root!: Elem;
  end!: [Node, number];
  start!: [Node, number];
  selectNodeContents(root: Elem) {
    this.root = root;
  }
  setStart(n: Node, at: number) {
    this.start = [n, at];
  }
  setEnd(n: Node, at: number) {
    this.end = [n, at];
  }
  insertNode(node: Node) {
    const [n, at] = this.start;
    if (n instanceof Elem) return n.put(at, [node]);
    n.splitText(at);
    n.parentNode!.put(n.parentNode!.childNodes.indexOf(n) + 1, [node]);
  }
  // Within one element, or from text to text.
  deleteContents() {
    const [from, a] = this.start, [to, b] = this.end;
    if (from === to && from instanceof Text) return void (from.data = from.data.slice(0, a) + from.data.slice(b));
    let on = false;
    const walk = (e: Elem) => {
      for (const n of [...e.childNodes]) {
        if (n instanceof Elem) walk(n);
        else if (n === from) (on = true), (n.data = n.data.slice(0, a));
        else if (n === to) (on = false), (n.data = n.data.slice(b));
        else if (on) n.data = "";
      }
    };
    let root = from.parentNode!;
    while (!root.contains(to)) root = root.parentNode!;
    walk(root);
  }
  cloneContents() {
    const [end, at] = this.end;
    let over = false;
    const copy = (from: Elem) => {
      const to = new Elem(from.tagName);
      to.attrs = { ...from.attrs };
      for (const [i, n] of [...from.childNodes, null].entries()) {
        if (from === end && i === at) over = true;
        if (over || !n) break;
        to.append(n instanceof Elem ? copy(n) : new Text(n === end ? n.data.slice(0, at) : n.data));
        if (n === end) over = true;
      }
      return to;
    };
    return copy(this.root);
  }
}

export type Sent = { method: string; route: string };
/** What becomes of a request: "lost" reaches the server but its reply never comes; a promise holds the reply back. */
export type Fate = "lost" | "offline" | Promise<unknown> | undefined;

type Request = (host: string, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Reply>;

export async function openCopyPage(html: string, request: Request, id: string) {
  const byId: Record<string, Elem> = {};
  const get = (name: string) => (byId[name] ??= new Elem("div"));
  get("slot").append(get("feed"), get("fold"));
  get("pop").hidden = true;
  const document = {
    hidden: false,
    title: "",
    activeElement: null,
    documentElement: new Elem("html"),
    addEventListener() {},
    createElement: (tag: string) => new Elem(tag),
    createTextNode: (s: string) => new Text(s),
    createRange: () => new Range(),
    createTreeWalker(root: Elem, _what: number, filter: { acceptNode(n: Text): number }) {
      const all: Text[] = [];
      const walk = (e: Elem) => e.childNodes.forEach((n) => (n instanceof Elem ? walk(n) : filter.acceptNode(n) && all.push(n)));
      walk(root);
      return { currentNode: null as Text | null, nextNode() { return (this.currentNode = all.shift() ?? null); } };
    },
    querySelector: (s: string) => (/^#[\w-]+$/.test(s) ? get(s.slice(1)) : get("slot").querySelector(s)),
  };
  const page = {
    /** Decides what becomes of each request. */
    fate: (_: Sent): Fate => undefined,
    run: (code: string): any => vm.runInContext(code, context),
    /** The page's own item, as plain data. */
    item: () => JSON.parse(page.run("JSON.stringify(item)")),
    text: (): string => page.run("liveText()"),
    toast: () => get("toast").textContent,
    type: (s: string): Promise<void> => page.run(`held = true; ed.append(${JSON.stringify(s)}); touch(); save()`),
    note: (s: string): Promise<void> => page.run(`held = true; addNote(${JSON.stringify(s)}); save()`),
    /** A comment on the characters from `start` to `end`. */
    comment: (start: number, end: number, s: string): Promise<void> =>
      page.run(`{ const id = uid(); wrapRange(ed, ${start}, ${end}, markOf(id, "draft")); notes.set(id, { kind: "comment", text: ${JSON.stringify(s)}, state: "draft" }); held = true; touch(); save(); }`),
    act: (what: string): Promise<void> => page.run(`act("${what}")`),
    close() {
      page.run("pollToken++; clearTimeout(saveTimer)");
    },
  };
  const context = vm.createContext({
    document,
    window: { scrollTo() {} },
    location: { search: `?item=${id}` },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: true, addEventListener() {} }), // reduced motion
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 0 },
    addEventListener() {},
    getSelection: () => ({ rangeCount: 0, isCollapsed: true, removeAllRanges() {} }),
    confirm: () => true,
    innerWidth: 1200,
    URLSearchParams,
    setInterval() {},
    clearTimeout,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms / 40).unref(),
    async fetch(url: string, opts: { method: string; headers: Record<string, string>; body?: string }) {
      const fate = page.fate({ method: opts.method, route: url.replace("copy/api/", "") });
      if (fate === "offline") throw new TypeError("offline");
      // A connection of its own: the server closes idle ones after 5 s, which a slow machine can run into.
      const res = await request("localhost", `/${url}`, { ...opts, headers: { ...opts.headers, connection: "close" } });
      if (fate === "lost") throw new TypeError("the connection dropped");
      await fate;
      return { ok: res.status < 400, status: res.status, json: async () => JSON.parse(res.body) };
    },
  });
  page.run(/<script>([\s\S]*)<\/script>/.exec(html)![1]!);
  for (const end = Date.now() + 10_000; !page.run("item && ed && !loading"); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error(`the page didn't open: ${page.toast()}`);
  return page;
}
