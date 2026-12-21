const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SHARED_CSS = `
:root {
  /* Derived from Slipway's Liquid Glass icon: deep maritime twilight, cyan wave glow, frosted ice. */
  --bg: #071120;
  --bg-deep: #040b16;
  --surface: #0e1d36;
  --surface-2: #14284a;
  --glass: rgba(16, 33, 62, 0.72);
  --text: #eef6ff;
  --muted: #93b0cf;
  --dim: #6482a3;
  --accent: #38e0f2;
  --accent-hover: #74ecfa;
  --accent-text: #041320;
  --cobalt: #2d7dff;
  --teal: #18c4b8;
  --ok: #34d399;
  --danger: #fb7185;
  --amber: #fbbf24;
  --line: rgba(148, 210, 255, 0.14);
  --line-strong: rgba(148, 210, 255, 0.28);
  /* Self-Deprecated's purple, shared across selfdeprecated.ai & 10and2.app */
  --sd: #c084fc;
  --radius: 16px;
  --radius-sm: 10px;
  --width: min(1100px, calc(100% - 40px));
  --font: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --display: 800 italic 1em/0.96 "Barlow Condensed", "DIN Condensed", "Arial Narrow", system-ui, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  color-scheme: dark;
}

* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 16px/1.6 var(--font);
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre { font-family: var(--mono); }
button { font: inherit; cursor: pointer; }

/* Sticky glass header */
header.site {
  position: sticky;
  top: 0;
  z-index: 40;
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  background: rgba(7, 17, 32, 0.78);
  border-bottom: 1px solid var(--line);
}
header.site .inner {
  width: var(--width);
  margin: 0 auto;
  padding: 13px 0;
  display: flex;
  align-items: center;
  gap: 18px;
}
header.site .brand {
  display: inline-flex;
  align-items: center;
  gap: 11px;
  margin-right: auto;
  min-width: 0;
}
header.site .name {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-weight: 760;
  font-size: 19px;
  letter-spacing: -0.02em;
  color: var(--text);
  text-decoration: none;
  white-space: nowrap;
}
header.site .name img {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  display: block;
  box-shadow: 0 4px 16px rgba(56, 224, 242, 0.22);
}
header.site .by {
  font: 12.5px var(--mono);
  color: var(--dim);
  white-space: nowrap;
}
header.site .by b { color: var(--sd); font-weight: 500; }
header.site nav.sections {
  display: flex;
  align-items: center;
  gap: 20px;
  font-size: 14.5px;
}
header.site nav.sections a { color: var(--muted); }
header.site nav.sections a:hover { color: var(--text); text-decoration: none; }
header.site .header-actions { display: flex; align-items: center; gap: 10px; }
.pill-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 13px;
  border-radius: 999px;
  border: 1px solid var(--line-strong);
  background: rgba(14, 29, 54, 0.7);
  color: var(--text);
  font-size: 13.5px;
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  transition: border-color .15s, background .15s, transform .15s;
}
.pill-link:hover { border-color: var(--accent); background: rgba(56, 224, 242, 0.1); text-decoration: none; }
.pill-link.primary {
  background: linear-gradient(135deg, #38e0f2, #22c3e6);
  border-color: rgba(116, 236, 250, 0.45);
  color: var(--accent-text);
  box-shadow: 0 6px 20px rgba(56, 224, 242, 0.24);
}
.pill-link.primary:hover { background: linear-gradient(135deg, #74ecfa, #38e0f2); }

/* Subpage container */
main.doc {
  width: min(740px, calc(100% - 40px));
  margin: 48px auto 72px;
  display: grid;
  gap: 20px;
}
main.doc h1 {
  margin: 0;
  font-size: clamp(32px, 5vw, 44px);
  line-height: 1.08;
  letter-spacing: -0.03em;
}
main.doc h2 { margin: 0 0 8px; font-size: 19px; letter-spacing: -0.015em; }
main.doc p, main.doc li { color: var(--muted); margin: 0; }
main.doc ul { margin: 6px 0 0; padding-left: 20px; display: grid; gap: 8px; }
.card {
  background: var(--glass);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 22px 24px;
  display: grid;
  gap: 12px;
  backdrop-filter: blur(12px);
}
.card pre {
  margin: 0;
  padding: 14px 16px;
  border-radius: var(--radius-sm);
  background: var(--bg-deep);
  border: 1px solid var(--line);
  overflow-x: auto;
  font-size: 13.5px;
  color: var(--text);
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-weight: 700;
  border: 1px solid rgba(116, 236, 250, 0.45);
  border-radius: var(--radius-sm);
  padding: 11px 18px;
  background: linear-gradient(135deg, #38e0f2, #22c3e6);
  color: var(--accent-text);
  text-decoration: none;
  box-shadow: 0 10px 26px rgba(56, 224, 242, 0.24);
  transition: background .15s, transform .15s, box-shadow .15s;
}
.btn:hover { background: linear-gradient(135deg, #74ecfa, #38e0f2); box-shadow: 0 12px 30px rgba(56, 224, 242, 0.34); text-decoration: none; }
.btn:disabled { opacity: 0.5; cursor: default; }

/* Footer */
footer.site {
  margin-top: auto;
  border-top: 1px solid var(--line);
  background: rgba(4, 11, 22, 0.72);
}
footer.site .inner {
  width: var(--width);
  margin: 0 auto;
  padding: 24px 0 34px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px 22px;
  font-size: 14px;
  color: var(--muted);
}
footer.site .credit { color: var(--muted); display: inline-flex; align-items: center; gap: 6px; }
footer.site .credit a { color: var(--sd); font-weight: 600; }
footer.site .links { display: flex; flex-wrap: wrap; gap: 10px 18px; margin-left: auto; }
footer.site .links a { color: var(--muted); }
footer.site .links a:hover { color: var(--text); }
footer.site .copy { width: 100%; font-size: 12.5px; color: var(--dim); padding-top: 6px; border-top: 1px solid rgba(148, 210, 255, 0.08); }

@media (max-width: 820px) {
  header.site nav.sections { display: none; }
  header.site .by { display: none; }
}
`;

const LANDING_CSS = `
/* Hero */
.hero {
  position: relative;
  isolation: isolate;
  padding: clamp(54px, 7vw, 92px) 0 clamp(56px, 6vw, 84px);
  overflow: hidden;
}
.hero::before {
  content: "";
  position: absolute;
  inset: -120px -10% auto;
  height: 760px;
  z-index: -2;
  background:
    radial-gradient(640px 460px at 78% 28%, rgba(56, 224, 242, 0.22), transparent 68%),
    radial-gradient(560px 480px at 22% 18%, rgba(45, 125, 255, 0.24), transparent 70%),
    radial-gradient(900px 520px at 50% 0%, rgba(24, 196, 184, 0.12), transparent 70%);
}
.hero::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -1;
  background-image:
    linear-gradient(rgba(148, 210, 255, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(148, 210, 255, 0.045) 1px, transparent 1px);
  background-size: 48px 48px;
  mask-image: linear-gradient(180deg, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0.25) 68%, transparent 100%);
}
.hero-grid {
  width: var(--width);
  margin: 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1.18fr) minmax(0, 0.82fr);
  gap: clamp(32px, 5vw, 64px);
  align-items: center;
}
.kicker {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font: 600 12.5px/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.13em;
  color: var(--accent);
  margin: 0 0 16px;
}
.kicker .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 12px var(--accent);
}
.hero h1 {
  margin: 0 0 20px;
  font: 820 clamp(40px, 5.4vw, 66px)/1.02 var(--font);
  letter-spacing: -0.038em;
  text-wrap: balance;
}
.hero h1 .hl {
  display: block;
  background: linear-gradient(95deg, #6ef0ff 0%, #38e0f2 45%, #5aa2ff 100%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.lede {
  margin: 0 0 28px;
  max-width: 540px;
  font-size: clamp(16.5px, 1.35vw, 19px);
  line-height: 1.6;
  color: #c8ddf4;
}

/* Install command bar */
.install-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 470px;
  padding: 7px 7px 7px 16px;
  border-radius: 13px;
  background: rgba(4, 11, 22, 0.86);
  border: 1px solid var(--line-strong);
  box-shadow: 0 14px 38px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  margin-bottom: 18px;
}
.install-bar .prompt-sign { color: var(--accent); font: 600 14px var(--mono); user-select: none; }
.install-bar code {
  font-size: 14px;
  color: var(--text);
  overflow-x: auto;
  white-space: nowrap;
  flex: 1;
}
.copy-btn {
  flex: none;
  border: 1px solid rgba(56, 224, 242, 0.28);
  background: rgba(56, 224, 242, 0.14);
  color: var(--accent);
  font: 600 13px var(--font);
  padding: 8px 13px;
  border-radius: 9px;
  transition: background .15s, color .15s, border-color .15s;
}
.copy-btn:hover { background: var(--accent); color: var(--accent-text); border-color: transparent; }
.copy-btn.copied { background: var(--ok); color: #041911; border-color: transparent; }

.hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 16px;
}
.btn-ghost {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 11px 16px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-strong);
  background: rgba(14, 29, 54, 0.55);
  color: var(--text);
  font-weight: 620;
  text-decoration: none;
  transition: border-color .15s, background .15s;
}
.btn-ghost:hover { border-color: var(--accent); background: rgba(56, 224, 242, 0.09); text-decoration: none; }
.meta-note {
  margin: 0;
  font-size: 13.5px;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
}
.meta-note span::before { content: "·"; margin-right: 14px; color: var(--dim); }
.meta-note span:first-child::before { content: none; margin: 0; }

/* Hero phone showcase */
.hero-stage {
  position: relative;
  display: flex;
  justify-content: center;
  align-items: center;
}
.hero-glow {
  position: absolute;
  width: 340px;
  height: 340px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(56, 224, 242, 0.34), rgba(45, 125, 255, 0.14) 55%, transparent 74%);
  filter: blur(28px);
  z-index: -1;
}
.phone-bezel {
  position: relative;
  width: min(306px, 84vw);
  padding: 10px;
  border-radius: 44px;
  background: linear-gradient(155deg, rgba(164, 220, 255, 0.32), rgba(14, 29, 54, 0.92) 38%, rgba(45, 125, 255, 0.26));
  box-shadow: 0 32px 72px rgba(0, 0, 0, 0.62), inset 0 1px 1px rgba(255, 255, 255, 0.25);
}
.phone-bezel img {
  display: block;
  width: 100%;
  height: auto;
  border-radius: 35px;
  background: #fff;
}
.float-pill {
  position: absolute;
  left: -36px;
  bottom: -18px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 14px;
  background: rgba(8, 20, 38, 0.94);
  border: 1px solid var(--line-strong);
  backdrop-filter: blur(14px);
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.55);
  max-width: 245px;
}
.float-pill img { width: 32px; height: 32px; border-radius: 8px; flex: none; }
.float-pill strong { display: block; font-size: 12.5px; line-height: 1.2; color: var(--text); }
.float-pill span { display: block; font-size: 11.5px; color: var(--muted); line-height: 1.3; margin-top: 2px; }

/* Works-with strip */
.works-with {
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  background: rgba(4, 11, 22, 0.45);
}
.works-with .inner {
  width: var(--width);
  margin: 0 auto;
  padding: 20px 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 24px;
}
.works-with .label {
  font: 600 12px var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.13em;
  color: var(--dim);
  margin-right: 4px;
}
.agent-chips { display: flex; flex-wrap: wrap; gap: 10px; }
.agent-chip {
  padding: 6px 12px;
  border-radius: 999px;
  background: rgba(14, 29, 54, 0.65);
  border: 1px solid var(--line);
  font: 550 13.5px var(--font);
  color: #d6e7fa;
}

/* Section wrapper */
section.band {
  width: var(--width);
  margin: 0 auto;
  padding: clamp(56px, 6.5vw, 86px) 0;
}
section.band + section.band { border-top: 1px solid rgba(148, 210, 255, 0.08); }
.band-head { max-width: 680px; margin-bottom: 32px; }
.band-head h2 {
  margin: 0 0 12px;
  font-size: clamp(28px, 3.6vw, 42px);
  font-weight: 800;
  line-height: 1.08;
  letter-spacing: -0.03em;
}
.band-head p { margin: 0; color: var(--muted); font-size: 17px; }

/* Interactive Demo */
.demo-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px;
  border-radius: 14px;
  background: rgba(4, 11, 22, 0.72);
  border: 1px solid var(--line);
  margin-bottom: 24px;
}
.demo-tab {
  border: 0;
  background: transparent;
  color: var(--muted);
  padding: 9px 16px;
  border-radius: 10px;
  font-weight: 650;
  font-size: 14.5px;
  transition: background .15s, color .15s;
}
.demo-tab:hover { color: var(--text); }
.demo-tab[aria-selected="true"] {
  background: rgba(56, 224, 242, 0.16);
  color: var(--accent);
  box-shadow: inset 0 0 0 1px rgba(56, 224, 242, 0.34);
}
.demo-split {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 24px;
  align-items: stretch;
}
.terminal {
  background: var(--bg-deep);
  border: 1px solid var(--line-strong);
  border-radius: 18px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 22px 50px rgba(0, 0, 0, 0.42);
}
.term-bar {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 12px 16px;
  background: rgba(14, 29, 54, 0.72);
  border-bottom: 1px solid var(--line);
  font: 500 12.5px var(--mono);
  color: var(--muted);
}
.term-dot { width: 10px; height: 10px; border-radius: 50%; background: rgba(148, 210, 255, 0.22); }
.term-bar .title { margin-left: 8px; }
.term-body {
  padding: 18px 20px;
  font: 13.5px/1.65 var(--mono);
  color: #cfe4fa;
  flex: 1;
  overflow-x: auto;
  white-space: pre-wrap;
}
.t-cmd { color: #eef6ff; }
.t-p { color: var(--accent); }
.t-ok { color: var(--ok); }
.t-dim { color: var(--dim); }
.t-url { color: #74ecfa; text-decoration: underline; }
.t-warn { color: var(--amber); }
.t-del { color: var(--danger); }

.demo-phone {
  background: linear-gradient(160deg, rgba(22, 46, 82, 0.9), rgba(9, 20, 38, 0.96));
  border: 1px solid var(--line-strong);
  border-radius: 26px;
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  box-shadow: 0 22px 50px rgba(0, 0, 0, 0.42);
}
.demo-phone-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  color: var(--muted);
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.demo-phone-head strong { color: var(--text); font-size: 14px; }
.badge-pill {
  font: 600 11.5px var(--mono);
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(56, 224, 242, 0.14);
  color: var(--accent);
}

/* Interactive Markup surface */
.mock-page {
  background: #f8fafc;
  color: #0f172a;
  border-radius: 14px;
  padding: 16px;
  display: grid;
  gap: 11px;
}
.mock-el {
  text-align: left;
  width: 100%;
  border: 2px dashed transparent;
  border-radius: 10px;
  padding: 10px 12px;
  background: #fff;
  color: #0f172a;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
  transition: border-color .15s, box-shadow .15s, transform .1s;
}
.mock-el:hover { border-color: rgba(37, 99, 235, 0.55); }
.mock-el.selected {
  border: 2px solid #2563eb;
  box-shadow: 0 0 0 4px rgba(37, 99, 235, 0.18);
}
.mock-el small { display: block; font: 600 11px var(--mono); color: #2563eb; margin-bottom: 2px; }
.mock-el.cta-mock { background: #1d4ed8; color: #fff; text-align: center; font-weight: 700; }
.mock-el.cta-mock small { color: #bfdbfe; }
.mock-composer {
  display: flex;
  gap: 8px;
  align-items: center;
}
.mock-composer input {
  flex: 1;
  min-width: 0;
  border-radius: 10px;
  border: 1px solid var(--line-strong);
  background: rgba(4, 11, 22, 0.8);
  color: var(--text);
  padding: 10px 12px;
  font: 14px var(--font);
}
.mock-composer button {
  border: 0;
  border-radius: 10px;
  padding: 10px 14px;
  background: var(--accent);
  color: var(--accent-text);
  font-weight: 700;
  font-size: 13.5px;
  white-space: nowrap;
}

/* Interactive Yay/Nay surface */
.yn-card {
  background: #ffffff;
  color: #0f172a;
  border-radius: 16px;
  overflow: hidden;
  display: grid;
}
.yn-media {
  background: linear-gradient(145deg, #091d3a, #0e335c);
  display: grid;
  place-items: center;
  padding: 22px;
}
.yn-media img { width: 120px; height: 120px; border-radius: 26px; box-shadow: 0 14px 30px rgba(0,0,0,0.4); }
.yn-body { padding: 14px 16px 16px; }
.yn-body small { font: 600 11px var(--mono); color: #64748b; letter-spacing: 0.06em; }
.yn-body h4 { margin: 4px 0 4px; font-size: 18px; }
.yn-body p { margin: 0; font-size: 13.5px; color: #475569; }
.yn-actions { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
.yn-btn {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 11px 10px;
  font-weight: 700;
  font-size: 14px;
  transition: transform .1s, background .15s;
}
.yn-btn:active { transform: scale(0.97); }
.yn-btn.nay { background: rgba(251, 113, 133, 0.16); color: #fda4af; border-color: rgba(251, 113, 133, 0.35); }
.yn-btn.maybe { background: rgba(148, 163, 184, 0.15); color: #cbd5e1; }
.yn-btn.yay { background: rgba(52, 211, 153, 0.18); color: #6ee7b7; border-color: rgba(52, 211, 153, 0.4); }

/* Interactive Copy surface */
.copy-card {
  background: #ffffff;
  color: #0f172a;
  border-radius: 14px;
  padding: 16px;
  font-size: 14.5px;
  line-height: 1.55;
}
.copy-meta { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; font-size: 12.5px; color: #64748b; }
.copy-avatar {
  width: 30px; height: 30px; border-radius: 50%;
  background: #2563eb; color: #fff; font-weight: 700; font-size: 12px;
  display: grid; place-items: center;
}
.copy-inline-note {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 6px;
  background: #fef3c7;
  color: #92400e;
  font: 600 12px var(--mono);
  margin-left: 4px;
}
.copy-del { text-decoration: line-through; color: #b91c1c; background: #fee2e2; padding: 0 4px; border-radius: 4px; }
.copy-add { color: #065f46; background: #d1fae5; padding: 0 4px; border-radius: 4px; font-weight: 600; }

/* Screenshot tour */
.tour-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 24px;
}
.tour-pill {
  border: 1px solid var(--line);
  background: rgba(14, 29, 54, 0.55);
  color: var(--muted);
  padding: 8px 14px;
  border-radius: 999px;
  font-size: 14px;
  font-weight: 620;
  transition: border-color .15s, background .15s, color .15s;
}
.tour-pill:hover { color: var(--text); border-color: var(--line-strong); }
.tour-pill[aria-selected="true"] {
  background: var(--accent);
  color: var(--accent-text);
  border-color: transparent;
}
.tour-stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
  gap: 32px;
  align-items: center;
  background: var(--glass);
  border: 1px solid var(--line);
  border-radius: 22px;
  padding: clamp(22px, 3.5vw, 36px);
}
.tour-shot {
  display: flex;
  justify-content: center;
  align-items: center;
}
.tour-shot img {
  display: block;
  max-height: 490px;
  max-width: 100%;
  width: auto;
  border-radius: 24px;
  border: 1px solid rgba(148, 210, 255, 0.24);
  box-shadow: 0 26px 60px rgba(0, 0, 0, 0.55);
}
.tour-copy h3 { margin: 0 0 10px; font-size: 26px; letter-spacing: -0.025em; }
.tour-copy p { margin: 0 0 18px; color: var(--muted); font-size: 16.5px; }
.tour-points { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; }
.tour-points li {
  display: flex;
  gap: 10px;
  align-items: baseline;
  color: #d6e7fa;
  font-size: 15px;
}
.tour-points li::before { content: "→"; color: var(--accent); font-family: var(--mono); }

/* Setup steps */
.steps-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 18px;
}
.step-card {
  background: var(--glass);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 22px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.step-num {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: rgba(56, 224, 242, 0.14);
  border: 1px solid rgba(56, 224, 242, 0.3);
  color: var(--accent);
  font: 700 13.5px var(--mono);
  display: grid;
  place-items: center;
}
.step-card h3 { margin: 0; font-size: 18.5px; letter-spacing: -0.015em; }
.step-card p { margin: 0; color: var(--muted); font-size: 14.5px; }
.step-card pre {
  margin: auto 0 0;
  padding: 11px 13px;
  border-radius: 10px;
  background: var(--bg-deep);
  border: 1px solid var(--line);
  font-size: 13px;
  color: #dff4ff;
  overflow-x: auto;
}

/* Cloud vs Self-host */
.compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
}
.tier-card {
  background: var(--glass);
  border: 1px solid var(--line);
  border-radius: 20px;
  padding: 28px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.tier-card.featured {
  border-color: rgba(56, 224, 242, 0.42);
  background: linear-gradient(160deg, rgba(19, 44, 79, 0.85), rgba(9, 21, 41, 0.92));
  box-shadow: 0 22px 54px rgba(0, 0, 0, 0.38);
}
.tier-tag {
  align-self: flex-start;
  font: 600 12px var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(56, 224, 242, 0.14);
  color: var(--accent);
}
.tier-card h3 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
.tier-card > p { margin: 0; color: var(--muted); font-size: 15.5px; }
.tier-list { margin: 4px 0 8px; padding: 0; list-style: none; display: grid; gap: 9px; }
.tier-list li { display: flex; gap: 10px; font-size: 15px; color: #d6e7fa; }
.tier-list li::before { content: "✓"; color: var(--ok); font-weight: 700; }

/* FAQ */
.faq-list { display: grid; gap: 10px; max-width: 820px; }
.faq-list details {
  background: var(--glass);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 16px 20px;
}
.faq-list details[open] { border-color: var(--line-strong); }
.faq-list summary {
  font-weight: 660;
  font-size: 16.5px;
  cursor: pointer;
  list-style: none;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 14px;
}
.faq-list summary::-webkit-details-marker { display: none; }
.faq-list summary::after { content: "+"; font: 500 20px var(--mono); color: var(--accent); }
.faq-list details[open] summary::after { content: "−"; }
.faq-list details p { margin: 12px 0 0; color: var(--muted); font-size: 15px; }

/* Closing CTA */
.closing {
  margin-top: 12px;
  border-radius: 24px;
  padding: clamp(32px, 5vw, 52px);
  background:
    radial-gradient(500px 320px at 85% 20%, rgba(56, 224, 242, 0.22), transparent 70%),
    linear-gradient(145deg, rgba(18, 41, 76, 0.92), rgba(7, 17, 32, 0.96));
  border: 1px solid var(--line-strong);
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 24px;
}
.closing h2 { margin: 0 0 8px; font-size: clamp(26px, 3.6vw, 40px); line-height: 1.08; letter-spacing: -0.03em; }
.closing h2 span { color: var(--accent); }
.closing p { margin: 0; color: var(--muted); max-width: 520px; }

@media (max-width: 920px) {
  .hero-grid, .demo-split, .tour-stage, .steps-grid, .compare-grid { grid-template-columns: 1fr; }
  .float-pill { left: 8px; top: auto; bottom: -16px; }
  .hero-stage { padding-bottom: 18px; }
}
`;

interface ShellOptions {
  title: string;
  description?: string;
  body: string;
  extraCss?: string;
  extraScript?: string;
  isLanding?: boolean;
  apiDomain?: string;
}

function shell(opts: ShellOptions) {
  const desc =
    opts.description ??
    "Push private web previews, visual choices, and copy drafts from your coding agents straight to your phone.";
  const api = opts.apiDomain ?? "slipway.selfdep.com";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="darkreader-lock">
<title>${esc(opts.title)}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Slipway">
<meta property="og:url" content="https://slipway.link/">
<meta property="og:title" content="${esc(opts.title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="https://slipway.link/assets/og.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(opts.title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="https://slipway.link/assets/og.jpg">
<meta name="apple-itunes-app" content="app-id=6831313767">
<link rel="icon" type="image/png" href="/assets/favicon.png">
<link rel="apple-touch-icon" href="/assets/icon.png">
<style>${SHARED_CSS}${opts.extraCss ?? ""}</style>
</head>
<body>
<header class="site">
  <div class="inner">
    <div class="brand">
      <a class="name" href="https://slipway.link/"><img src="/assets/icon.png" alt="" width="34" height="34">Slipway</a>
      <a class="by" href="https://selfdeprecated.ai">by <b>Self-Deprecated</b></a>
    </div>
    ${
      opts.isLanding
        ? `<nav class="sections" aria-label="Page sections">
      <a href="#how">How it works</a>
      <a href="#tour">Tour</a>
      <a href="#setup">Setup</a>
      <a href="#self-host">Self-host</a>
      <a href="#faq">FAQ</a>
    </nav>`
        : `<nav class="sections" aria-label="Site navigation">
      <a href="https://slipway.link/">Home</a>
      <a href="https://slipway.link/support">Support</a>
      <a href="https://slipway.link/privacy">Privacy</a>
    </nav>`
    }
    <div class="header-actions">
      <a class="pill-link" href="https://github.com/self-deprecated/slipway">GitHub</a>
      <a class="pill-link primary" href="https://${esc(api)}/yaynay">Web Deck</a>
    </div>
  </div>
</header>
${opts.body}
<footer class="site">
  <div class="inner">
    <span class="credit">Made by <a href="https://selfdeprecated.ai">Self-Deprecated</a></span>
    <div class="links">
      <a href="https://10and2.app">10 &amp; 2</a>
      <a href="https://github.com/self-deprecated/slipway">GitHub</a>
      <a href="https://www.npmjs.com/package/@self-deprecated/slipway">npm</a>
      <a href="https://slipway.link/privacy">Privacy</a>
      <a href="https://slipway.link/support">Support</a>
    </div>
    <div class="copy">© 2026 Self-Deprecated ApS · Slipway CLI &amp; server are MIT open source.</div>
  </div>
</footer>
${opts.extraScript ? `<script>${opts.extraScript}</script>` : ""}
</body>
</html>`;
}

const LANDING_SCRIPT = `
(() => {
  // Click-to-copy install commands
  for (const btn of document.querySelectorAll("[data-copy]")) {
    btn.addEventListener("click", async () => {
      const text = btn.getAttribute("data-copy") || "";
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = "Copied ✓";
        btn.classList.add("copied");
        setTimeout(() => { btn.textContent = orig; btn.classList.remove("copied"); }, 1800);
      } catch {}
    });
  }

  // Interactive demo tabs
  const tabs = Array.from(document.querySelectorAll("[data-demo-tab]"));
  const panels = Array.from(document.querySelectorAll("[data-demo-panel]"));
  const term = document.getElementById("demo-term");
  const termTitle = document.getElementById("demo-term-title");

  const termMarkupBase = (extra = "") =>
    '<span class="t-p">$</span> <span class="t-cmd">slipway deploy dist -m "Two hero layouts — which reads better?"</span>\\n' +
    '<span class="t-ok">deployed</span> landing (static) → <span class="t-url">https://landing--you.slipway.link</span>\\n' +
    '<span class="t-dim">push sent to iPhone (end-to-end encrypted)</span>\\n\\n' +
    '<span class="t-p">$</span> <span class="t-cmd">slipway feedback landing --wait</span>\\n' +
    (extra || '<span class="t-dim">waiting for review notes from Slipway iOS… (tap an element on the right →)</span>');

  const termYaynayBase = (extra = "") =>
    '<span class="t-p">$</span> <span class="t-cmd">slipway yaynay push --question "Is the Liquid Glass icon sharp?" --image icon.png</span>\\n' +
    '<span class="t-ok">pushed</span> 1 card in batch <span class="t-cmd">icon-check</span> → 1 notification sent\\n\\n' +
    '<span class="t-p">$</span> <span class="t-cmd">slipway yaynay wait icon-check --json</span>\\n' +
    (extra || '<span class="t-dim">waiting for verdict… (tap Nay, Maybe, or Yay on the right →)</span>');

  const termCopyBase = (extra = "") =>
    '<span class="t-p">$</span> <span class="t-cmd">slipway copy new launch --file post.md --platform linkedin</span>\\n' +
    '<span class="t-ok">created</span> revision 1 on Copy tab\\n\\n' +
    '<span class="t-p">$</span> <span class="t-cmd">slipway copy wait launch</span>\\n' +
    (extra || '<span class="t-dim">owner is marking up the post… (click "Send round" on the right →)</span>');

  let activeDemo = "markup";
  let selectedEl = { selector: "#hero-cta", label: "Primary CTA button" };

  function selectDemo(name) {
    activeDemo = name;
    for (const t of tabs) t.setAttribute("aria-selected", String(t.dataset.demoTab === name));
    for (const p of panels) p.hidden = p.dataset.demoPanel !== name;
    if (name === "markup") {
      termTitle.textContent = "agent — slipway feedback";
      term.innerHTML = termMarkupBase();
    } else if (name === "yaynay") {
      termTitle.textContent = "agent — slipway yaynay";
      term.innerHTML = termYaynayBase();
    } else {
      termTitle.textContent = "agent — slipway copy";
      term.innerHTML = termCopyBase();
    }
  }
  for (const t of tabs) t.addEventListener("click", () => selectDemo(t.dataset.demoTab));

  // Markup interaction
  const mockEls = Array.from(document.querySelectorAll("[data-mock-selector]"));
  const noteInput = document.getElementById("mock-note-input");
  const sendNoteBtn = document.getElementById("mock-send-note");
  for (const el of mockEls) {
    el.addEventListener("click", () => {
      for (const other of mockEls) other.classList.remove("selected");
      el.classList.add("selected");
      selectedEl = {
        selector: el.getAttribute("data-mock-selector"),
        label: el.getAttribute("data-mock-label"),
      };
      if (noteInput) noteInput.placeholder = "What should change on " + selectedEl.selector + "?";
    });
  }
  if (sendNoteBtn) {
    sendNoteBtn.addEventListener("click", () => {
      const note = (noteInput?.value || "").trim() || "Make the contrast higher and shorten the label";
      const safe = note.replace(/[<>&]/g, (c) => ({"<":"&lt;",">":"&gt;","&":"&amp;"}[c]));
      term.innerHTML = termMarkupBase(
        '<span class="t-ok">✓ 1 review note received</span>\\n' +
        '  page:     <span class="t-cmd">/</span>\\n' +
        '  element:  <span class="t-p">' + selectedEl.selector + '</span> (' + selectedEl.label + ')\\n' +
        '  note:     "' + safe + '"\\n' +
        '  shot:     <span class="t-dim">/tmp/slipway-notes/note-1.jpg (element outlined)</span>\\n\\n' +
        '<span class="t-dim">Run \`slipway feedback landing done n_01\` after deploying the fix.</span>'
      );
      if (noteInput) noteInput.value = "";
    });
  }

  // Yay/Nay interaction
  for (const btn of document.querySelectorAll("[data-yn-verdict]")) {
    btn.addEventListener("click", () => {
      const v = btn.getAttribute("data-yn-verdict");
      const cls = v === "yay" ? "t-ok" : v === "nay" ? "t-del" : "t-warn";
      term.innerHTML = termYaynayBase(
        '<span class="' + cls + '">✓ Verdict: ' + v.toUpperCase() + '</span>\\n' +
        '  {"batch":"icon-check","id":"c_91","verdict":"' + v + '","finished":true}\\n\\n' +
        '<span class="t-dim">Delivered to your agent thread in 120 ms.</span>'
      );
    });
  }

  // Copy interaction
  const copyBtn = document.getElementById("copy-send-round");
  const copyDraft = document.getElementById("copy-v1");
  const copyRev = document.getElementById("copy-v2");
  if (copyBtn && copyDraft && copyRev) {
    let revised = false;
    copyBtn.addEventListener("click", () => {
      revised = !revised;
      copyDraft.hidden = revised;
      copyRev.hidden = !revised;
      copyBtn.textContent = revised ? "Reset draft" : "Send round →";
      if (revised) {
        term.innerHTML = termCopyBase(
          '<span class="t-ok">✓ Round 1 received:</span> inline instruction ⟦lead with the rule⟧\\n\\n' +
          '<span class="t-p">$</span> <span class="t-cmd">slipway copy revise launch --file post-v2.md --summary "Shorter, rule up front"</span>\\n' +
          '<span class="t-ok">✓ Revision 2 live</span> — diff animated on phone, ready for Approve.'
        );
      } else {
        term.innerHTML = termCopyBase();
      }
    });
  }

  // Visual Tour switcher
  const tourData = {
    inbox: {
      img: "/assets/iphone-inbox.webp",
      alt: "Slipway Inbox on iPhone",
      title: "Every deploy arrives like a message",
      desc: "No hunting through terminals or localhost ports. Each preview lands in your Inbox with its branch, commit, and the exact question your agent wants answered.",
      points: [
        "End-to-end encrypted push notifications — the relay never sees your alert text",
        "Deep-link straight to the page that changed with --look-at /pricing",
        "Works with Slipway Cloud and any number of self-hosted Tailscale servers"
      ]
    },
    markup: {
      img: "/assets/iphone-markup.webp",
      alt: "Tap-to-Markup and voice notes on iPhone",
      title: "Point, speak, and send straight back",
      desc: "Switch on Markup mode and tap any HTML or SVG element without triggering links or buttons. Type or dictate what should change using Apple Speech.",
      points: [
        "Captures the exact CSS selector, bounding rect, and viewport size",
        "Automatically crops and outlines the element in a screenshot",
        "Draft multiple notes across pages, then batch-send when ready"
      ]
    },
    notes: {
      img: "/assets/iphone-notes.webp",
      alt: "Structured review notes with outlined screenshots",
      title: "Context your agent can actually act on",
      desc: "Instead of vague chat messages like 'move that box up a bit', your agent receives structured JSON plus outlined screenshots saved straight to disk.",
      points: [
        "Run slipway feedback my-app --wait in the background while you review",
        "Agents inspect the outlined images and mark each note done after fixing",
        "Notes stay private to your workspace and persist across releases"
      ]
    },
    yaynay: {
      img: "/assets/iphone-yaynay.webp",
      alt: "Yay/Nay steering deck on iPhone",
      title: "Fast decisions without a wall of chat",
      desc: "When an agent needs a quick direction — a logo, a clip, two layout variants, or a pitch — it pushes a Yay/Nay card instead of interrupting your flow.",
      points: [
        "Supports images, 60 s video clips, live preview links, and side-by-side comparisons",
        "Swipe Nay, Maybe, or Yay — or tap the mic for a spoken Reply",
        "One notification per batch, with automatic delivery back to your agent"
      ]
    },
    copy: {
      img: "/assets/iphone-copy.webp",
      alt: "Copy revisions on iPhone",
      title: "Edit posts without chat ping-pong",
      desc: "Mark up LinkedIn posts, announcements, or landing copy in place. Each agent revision plays in word-by-word with reasons attached to every edit.",
      points: [
        "See platform previews and character folds (LinkedIn & X) as you edit",
        "Drop inline // instructions or edit sentences directly — agents preserve your edits",
        "Step through revisions and tap Approve when the wording lands"
      ]
    },
    ipad: {
      img: "/assets/ipad-inspector.webp",
      alt: "Slipway three-column Split View on iPad",
      title: "Built natively for iPad too",
      desc: "Full three-column Split View with a persistent sidebar, interactive preview canvas, hover element outlines, keyboard shortcuts, and a side-by-side Notes inspector.",
      points: [
        "Review desktop and tablet layouts at full fidelity with pointer hover",
        "Draft and inspect notes beside the live page without covering content",
        "Universal iPhone + iPad app with one shared Self Deprecated sign-in"
      ]
    }
  };

  const tourPills = Array.from(document.querySelectorAll("[data-tour]"));
  const tourImg = document.getElementById("tour-img");
  const tourTitle = document.getElementById("tour-title");
  const tourDesc = document.getElementById("tour-desc");
  const tourPoints = document.getElementById("tour-points");

  for (const pill of tourPills) {
    pill.addEventListener("click", () => {
      const key = pill.getAttribute("data-tour");
      const item = tourData[key];
      if (!item) return;
      for (const p of tourPills) p.setAttribute("aria-selected", String(p === pill));
      if (tourImg) { tourImg.src = item.img; tourImg.alt = item.alt; }
      if (tourTitle) tourTitle.textContent = item.title;
      if (tourDesc) tourDesc.textContent = item.desc;
      if (tourPoints) tourPoints.innerHTML = item.points.map((pt) => "<li>" + pt + "</li>").join("");
    });
  }

  selectDemo("markup");
})();
`;

export function landingPage(apiDomain: string) {
  return shell({
    title: "Slipway — What your agents made. Ready on your phone.",
    description:
      "Agents push private web previews, visual steering cards, and copy drafts with one command. Inspect, mark up, and steer from iPhone & iPad.",
    extraCss: LANDING_CSS,
    extraScript: LANDING_SCRIPT,
    isLanding: true,
    apiDomain,
    body: `<main>
  <section class="hero">
    <div class="hero-grid">
      <div>
        <p class="kicker"><span class="dot"></span>iPhone · iPad · CLI · Self-Hostable</p>
        <h1>What your agents made.<span class="hl">Ready on your phone.</span></h1>
        <p class="lede">
          Agents deploy private web previews, visual choices, and copy drafts with one command.
          You inspect them on your phone, tap or speak what should change, and send structured feedback straight back.
        </p>

        <div class="install-bar">
          <span class="prompt-sign">$</span>
          <code>npm i -g @self-deprecated/slipway</code>
          <button class="copy-btn" type="button" data-copy="npm i -g @self-deprecated/slipway">Copy</button>
        </div>

        <div class="hero-actions">
          <a class="btn" href="#setup">Get started in 30s</a>
          <a class="btn-ghost" href="#how">Try interactive demo</a>
          <a class="btn-ghost" href="https://github.com/self-deprecated/slipway">View source (MIT)</a>
        </div>

        <p class="meta-note">
          <span>Free on Slipway Cloud</span>
          <span>Zero runtime dependencies</span>
          <span>Shared account with <a href="https://10and2.app">10 &amp; 2</a></span>
        </p>
      </div>

      <div class="hero-stage">
        <div class="hero-glow" aria-hidden="true"></div>
        <div class="phone-bezel">
          <img src="/assets/iphone-yaynay.webp" alt="Slipway iOS app showing a Yay/Nay card with the Liquid Glass icon" width="540" height="1174">
        </div>
        <div class="float-pill">
          <img src="/assets/icon.png" alt="" width="32" height="32">
          <div>
            <strong>landing · just now</strong>
            <span>“Two hero layouts — which reads better?”</span>
          </div>
        </div>
      </div>
    </div>
  </section>

  <div class="works-with">
    <div class="inner">
      <span class="label">Works with</span>
      <div class="agent-chips">
        <span class="agent-chip">Claude Code</span>
        <span class="agent-chip">Codex</span>
        <span class="agent-chip">T3 Code</span>
        <span class="agent-chip">Cursor</span>
        <span class="agent-chip">Any CLI / Agent Skill</span>
      </div>
    </div>
  </div>

  <section class="band" id="how">
    <div class="band-head">
      <p class="kicker"><span class="dot"></span>How it works</p>
      <h2>Try the review loop right here</h2>
      <p>Switch between visual markup, fast Yay/Nay steering, and collaborative Copy revisions to see what your agent sends and receives.</p>
    </div>

    <div class="demo-tabs" role="tablist" aria-label="Interactive Slipway workflows">
      <button class="demo-tab" role="tab" aria-selected="true" data-demo-tab="markup">1. Tap-to-Markup</button>
      <button class="demo-tab" role="tab" aria-selected="false" data-demo-tab="yaynay">2. Yay / Nay Deck</button>
      <button class="demo-tab" role="tab" aria-selected="false" data-demo-tab="copy">3. Copy Revisions</button>
    </div>

    <div class="demo-split">
      <div class="terminal">
        <div class="term-bar">
          <span class="term-dot"></span><span class="term-dot"></span><span class="term-dot"></span>
          <span class="title" id="demo-term-title">agent — slipway feedback</span>
        </div>
        <pre class="term-body" id="demo-term"></pre>
      </div>

      <div class="demo-phone" data-demo-panel="markup">
        <div class="demo-phone-head">
          <strong>landing--you.slipway.link</strong>
          <span class="badge-pill">MARKUP MODE</span>
        </div>
        <div class="mock-page">
          <button type="button" class="mock-el" data-mock-selector="h1.hero-title" data-mock-label="Hero headline">
            <small>h1.hero-title</small>
            <strong>Ship agent prototypes faster</strong>
          </button>
          <button type="button" class="mock-el" data-mock-selector=".pricing-card" data-mock-label="Pricing summary">
            <small>.pricing-card</small>
            <span>Pro Plan · $0/mo during beta · Unlimited static previews</span>
          </button>
          <button type="button" class="mock-el cta-mock selected" data-mock-selector="#hero-cta" data-mock-label="Primary CTA button">
            <small>#hero-cta</small>
            Get Started Now →
          </button>
        </div>
        <div class="mock-composer">
          <input id="mock-note-input" type="text" placeholder="What should change on #hero-cta?" value="Make the button label shorter: Start free">
          <button type="button" id="mock-send-note">Send note</button>
        </div>
      </div>

      <div class="demo-phone" data-demo-panel="yaynay" hidden>
        <div class="demo-phone-head">
          <strong>Yay/Nay · 1 left</strong>
          <span class="badge-pill">DECISION</span>
        </div>
        <div class="yn-card">
          <div class="yn-media">
            <img src="/assets/icon.png" alt="Liquid Glass Slipway icon" width="120" height="120">
          </div>
          <div class="yn-body">
            <small>ICON-CHECK · DECISION</small>
            <h4>Is the Liquid Glass icon sharp?</h4>
            <p>Rendered at 1024×1024 for iOS &amp; iPadOS. Tap a verdict to send it straight back to the agent.</p>
          </div>
        </div>
        <div class="yn-actions">
          <button type="button" class="yn-btn nay" data-yn-verdict="nay">✕ Nay</button>
          <button type="button" class="yn-btn maybe" data-yn-verdict="maybe">Maybe</button>
          <button type="button" class="yn-btn yay" data-yn-verdict="yay">✓ Yay</button>
        </div>
      </div>

      <div class="demo-phone" data-demo-panel="copy" hidden>
        <div class="demo-phone-head">
          <strong>Copy · Hackathon post</strong>
          <span class="badge-pill">LINKEDIN</span>
        </div>
        <div class="copy-card">
          <div class="copy-meta">
            <span class="copy-avatar">SR</span>
            <div><strong>Sam Rivers</strong> · LinkedIn preview</div>
          </div>
          <div id="copy-v1">
            On Saturday I’m hosting a hackathon where you can’t touch your keyboard.
            <span class="copy-inline-note">// lead with the rule</span><br><br>
            You build a real app in a day by phoning your coding agents. Free, 50 places.
          </div>
          <div id="copy-v2" hidden>
            <span class="copy-del">On Saturday I’m hosting</span> <span class="copy-add">Saturday: a hackathon with one rule. No keyboards.</span><br><br>
            <span class="copy-add">Build</span> a real app in a day by <span class="copy-add">calling</span> your coding agents. Free, 50 places.
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="btn" id="copy-send-round" style="padding:9px 15px;font-size:14px;">Send round →</button>
        </div>
      </div>
    </div>
  </section>

  <section class="band" id="tour">
    <div class="band-head">
      <p class="kicker"><span class="dot"></span>On iPhone &amp; iPad</p>
      <h2>Native SwiftUI, built for fast judgment</h2>
      <p>Inspect web builds, SVG diagrams, AR models, visual choices, and copy drafts without touching a laptop.</p>
    </div>

    <div class="tour-pills" role="tablist" aria-label="App screenshots">
      <button class="tour-pill" role="tab" aria-selected="true" data-tour="inbox">Inbox</button>
      <button class="tour-pill" role="tab" aria-selected="false" data-tour="markup">Tap-to-Markup</button>
      <button class="tour-pill" role="tab" aria-selected="false" data-tour="notes">Structured Notes</button>
      <button class="tour-pill" role="tab" aria-selected="false" data-tour="yaynay">Yay / Nay</button>
      <button class="tour-pill" role="tab" aria-selected="false" data-tour="copy">Copy</button>
      <button class="tour-pill" role="tab" aria-selected="false" data-tour="ipad">iPad Split View</button>
    </div>

    <div class="tour-stage">
      <div class="tour-shot">
        <img id="tour-img" src="/assets/iphone-inbox.webp" alt="Slipway Inbox on iPhone">
      </div>
      <div class="tour-copy">
        <h3 id="tour-title">Every deploy arrives like a message</h3>
        <p id="tour-desc">No hunting through terminals or localhost ports. Each preview lands in your Inbox with its branch, commit, and the exact question your agent wants answered.</p>
        <ul class="tour-points" id="tour-points">
          <li>End-to-end encrypted push notifications — the relay never sees your alert text</li>
          <li>Deep-link straight to the page that changed with --look-at /pricing</li>
          <li>Works with Slipway Cloud and any number of self-hosted Tailscale servers</li>
        </ul>
      </div>
    </div>
  </section>

  <section class="band" id="setup">
    <div class="band-head">
      <p class="kicker"><span class="dot"></span>Quickstart</p>
      <h2>Connect your agents in 30 seconds</h2>
      <p>One lightweight npm package with zero runtime dependencies. Works on macOS, Linux, and Windows (Node ≥ 20).</p>
    </div>

    <div class="steps-grid">
      <div class="step-card">
        <div class="step-num">1</div>
        <h3>Install the CLI</h3>
        <p>Install globally or run on demand with <code>npx</code>. The bundled agent skill lives inside the package too.</p>
        <pre>npm i -g @self-deprecated/slipway</pre>
      </div>
      <div class="step-card">
        <div class="step-num">2</div>
        <h3>Sign in once</h3>
        <p>Authorize your machine in the browser using your Self Deprecated account (shared with <strong>10 &amp; 2</strong>).</p>
        <pre>slipway login</pre>
      </div>
      <div class="step-card">
        <div class="step-num">3</div>
        <h3>Push a preview</h3>
        <p>Slipway auto-detects <code>dist/</code>, <code>build/</code>, <code>out/</code>, or a plain HTML folder and pings your phone.</p>
        <pre>slipway deploy -m "Check spacing"</pre>
      </div>
    </div>
  </section>

  <section class="band" id="self-host">
    <div class="band-head">
      <p class="kicker"><span class="dot"></span>Hosted or Self-Hosted</p>
      <h2>Free on Slipway Cloud. Open source on your tailnet.</h2>
      <p>Start immediately with zero infrastructure, or run the exact same CLI against your own MIT-licensed server over Tailscale.</p>
    </div>

    <div class="compare-grid">
      <div class="tier-card featured">
        <span class="tier-tag">Slipway Cloud · Free</span>
        <h3>Zero setup over HTTPS</h3>
        <p>Built on Cloudflare Workers, isolated SQLite workspaces, and R2 — works from cellular anywhere.</p>
        <ul class="tier-list">
          <li>Private static sites &amp; interactive mockups on isolated <code>*.slipway.link</code> origins</li>
          <li>Tap-to-markup review notes with outlined screenshots &amp; voice dictation</li>
          <li>Yay/Nay visual decisions, media clips, and side-by-side comparisons</li>
          <li>Expiring view-only share links (<code>slipway share my-app --ttl 7d</code>)</li>
          <li>End-to-end encrypted push notifications to iPhone &amp; iPad</li>
        </ul>
        <div style="margin-top:auto;padding-top:8px;display:flex;gap:10px;flex-wrap:wrap;">
          <a class="btn" href="#setup">Start with slipway login</a>
          <a class="btn-ghost" href="https://${esc(apiDomain)}/yaynay">Open Web Deck</a>
        </div>
      </div>

      <div class="tier-card">
        <span class="tier-tag">Self-Hosted · MIT Open Source</span>
        <h3>Full Node apps on your Tailscale server</h3>
        <p>Run <code>slipway serve</code> on your own Linux or macOS box with zero runtime npm dependencies.</p>
        <ul class="tier-list">
          <li>On-demand Node servers (Next standalone, SvelteKit, Nuxt, Astro, custom <code>--start</code>)</li>
          <li>Atomic releases, health checks, and <code>rollback --with-data</code> SQLite snapshots</li>
          <li>Per-app secrets (<code>slipway env</code>) and Linux <code>systemd</code> sandboxing</li>
          <li>Full Copy collaborative editor &amp; direct T3 Code thread delivery</li>
          <li>Pair the same iOS/iPadOS app via QR code (<code>slipway pair</code>)</li>
        </ul>
        <div style="margin-top:auto;padding-top:8px;display:flex;gap:10px;flex-wrap:wrap;">
          <a class="btn-ghost" href="https://github.com/self-deprecated/slipway/blob/main/docs/self-hosting.md">Self-hosting guide</a>
          <a class="btn-ghost" href="https://github.com/self-deprecated/slipway">GitHub repo</a>
        </div>
      </div>
    </div>
  </section>

  <section class="band" id="faq">
    <div class="band-head">
      <p class="kicker"><span class="dot"></span>FAQ</p>
      <h2>Questions</h2>
    </div>
    <div class="faq-list">
      <details>
        <summary>Are my previews private?</summary>
        <p>Yes. Every Slipway Cloud preview is authenticated and served on its own isolated subdomain (<code>&lt;app&gt;--&lt;workspace&gt;.slipway.link</code>) with <code>noindex</code> headers and host-only cookies. Nothing is public unless you explicitly mint an expiring share link with <code>slipway share</code>. Secrets like <code>.env*</code>, <code>*.pem</code>, and <code>*.key</code> are never uploaded.</p>
      </details>
      <details>
        <summary>What’s free?</summary>
        <p>Slipway v1.0 is completely free on both Slipway Cloud and the iPhone/iPad app — no paywalls or in-app purchases. The CLI and self-hosted server are open source under the MIT license.</p>
      </details>
      <details>
        <summary>How does Slipway pair with 10 &amp; 2?</summary>
        <p>Both apps share the same Self Deprecated account. Talk to your agents on the move with <a href="https://10and2.app">10 &amp; 2</a>, and when they build something visual to judge, they push it to Slipway so you can inspect it, mark it up, or swipe Yay/Nay.</p>
      </details>
      <details>
        <summary>Which coding agents work with Slipway?</summary>
        <p>Any agent that can run a shell command — Claude Code, Codex, T3 Code, Cursor, Aider, or your own scripts. The package ships with <a href="https://github.com/self-deprecated/slipway/blob/main/skill/slipway/SKILL.md"><code>skill/slipway/SKILL.md</code></a> so agents immediately know how to deploy, wait for notes, and push Yay/Nay cards.</p>
      </details>
      <details>
        <summary>How do notifications stay private?</summary>
        <p>Each paired phone generates an encryption key stored only on the device and your workspace. Before a push alert touches Apple’s APNs or our relay, the title and message are sealed with AES-256-GCM and decrypted locally inside Slipway’s iOS notification extension.</p>
      </details>
    </div>
  </section>

  <section class="band" style="padding-top:24px;">
    <div class="closing">
      <div>
        <h2>Your agents build in seconds.<br><span>Review from anywhere.</span></h2>
        <p>Install the CLI, run <code>slipway login</code>, and ship your first private preview to your phone.</p>
      </div>
      <div style="display:grid;gap:12px;justify-items:start;">
        <div class="install-bar" style="margin:0;">
          <span class="prompt-sign">$</span>
          <code>npm i -g @self-deprecated/slipway</code>
          <button class="copy-btn" type="button" data-copy="npm i -g @self-deprecated/slipway">Copy</button>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <a class="btn" href="https://github.com/self-deprecated/slipway">Explore on GitHub</a>
          <a class="btn-ghost" href="https://www.npmjs.com/package/@self-deprecated/slipway">View on npm</a>
        </div>
      </div>
    </div>
  </section>
</main>`,
  });
}

export function privacyPage() {
  return shell({
    title: "Slipway Privacy Policy",
    description: "How Slipway handles your account, private previews, encrypted push alerts, and voice input.",
    body: `<main class="doc">
    <p class="kicker" style="margin-bottom:-8px;"><span class="dot"></span>Legal</p>
    <h1>Privacy Policy</h1>
    <p>Effective date: December 2026 · Publisher: Self-Deprecated ApS</p>
    <div class="card">
      <h2>What we collect</h2>
      <ul>
        <li><strong>Account info:</strong> Your email address and user ID via Clerk (shared Self Deprecated authentication across Slipway and 10 &amp; 2).</li>
        <li><strong>Workspace content:</strong> Static web mockups, comparison cards, media, review notes, and screenshots you or your agents upload to your private workspace.</li>
        <li><strong>Push notifications:</strong> Your device's APNs token is stored on our push relay to deliver end-to-end encrypted alerts. Notification text is encrypted with a per-device key that never leaves your phone and workspace.</li>
        <li><strong>Voice input:</strong> Spoken replies and markup notes are transcribed using Apple's Speech framework. Audio is not stored by Slipway.</li>
      </ul>
    </div>
    <div class="card">
      <h2>Retention &amp; deletion</h2>
      <p>Hosted previews expire automatically after 14 days unless pinned. Completed Yay/Nay media is purged after 7 days and decision records after 90 days. You can permanently delete your account and all hosted workspace data at any time inside the Slipway iOS app under <strong>Settings → Delete account</strong>.</p>
    </div>
    <div class="card">
      <h2>Contact</h2>
      <p>Questions or data requests: <a href="mailto:support@selfdeprecated.ai">support@selfdeprecated.ai</a></p>
    </div>
    </main>`,
  });
}

export function supportPage() {
  return shell({
    title: "Slipway Support",
    description: "Get help with Slipway Cloud, the CLI, iOS/iPadOS app, or self-hosting.",
    body: `<main class="doc">
    <p class="kicker" style="margin-bottom:-8px;"><span class="dot"></span>Help</p>
    <h1>Slipway Support</h1>
    <div class="card">
      <h2>Need help?</h2>
      <p>Email <a href="mailto:support@selfdeprecated.ai">support@selfdeprecated.ai</a> with your account email and what happened, or open an issue on <a href="https://github.com/self-deprecated/slipway/issues">GitHub</a>.</p>
    </div>
    <div class="card">
      <h2>Common tasks</h2>
      <ul>
        <li><strong>Install the CLI:</strong> Run <code>npm install -g @self-deprecated/slipway</code> (or <code>npx @self-deprecated/slipway</code>).</li>
        <li><strong>Connect your laptop:</strong> Run <code>slipway login</code> to sign in via your browser.</li>
        <li><strong>Self-hosted server:</strong> Open Settings → Servers → Add a server and scan your <code>slipway pair</code> QR code.</li>
        <li><strong>Delete account:</strong> Open Settings → Account → Delete account in the iOS app.</li>
      </ul>
    </div>
    </main>`,
  });
}

/** Browser sign-in page for `slipway login` (Clerk Frontend API JS + approve endpoint). */
export function cliAuthPage(opts: { code: string; clerkPublishableKey: string; clerkIssuer: string; apiDomain: string }) {
  const fapi = opts.clerkIssuer.replace(/^https?:\/\//, "");
  return shell({
    title: "Sign in to Slipway CLI",
    apiDomain: opts.apiDomain,
    body: `<main class="doc">
    <p class="kicker" style="margin-bottom:-8px;"><span class="dot"></span>CLI Authorization</p>
    <h1>Authorize Slipway CLI</h1>
    <div class="card" id="box">
      <p>Code: <code>${esc(opts.code)}</code></p>
      <div id="status"><p>Loading sign-in…</p></div>
      <div id="clerk-mount"></div>
      <div id="actions" style="display:none">
        <button class="btn" id="approve">Approve this machine</button>
      </div>
    </div>
    </main>
    <script async crossorigin="anonymous" data-clerk-publishable-key="${esc(opts.clerkPublishableKey)}" src="https://${esc(fapi)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js"></script>
    <script>
      const code = ${JSON.stringify(opts.code)};
      window.addEventListener("load", async () => {
        const status = document.getElementById("status");
        const mount = document.getElementById("clerk-mount");
        const actions = document.getElementById("actions");
        try {
          await window.Clerk.load();
          if (!window.Clerk.user) {
            status.innerHTML = "<p>Sign in with your Self Deprecated account to authorize the CLI.</p>";
            window.Clerk.mountSignIn(mount, { forceRedirectUrl: location.href });
            return;
          }
          const email = window.Clerk.user.primaryEmailAddress?.emailAddress || window.Clerk.user.id;
          status.innerHTML = "<p>Signed in as <strong>" + email + "</strong>.</p>";
          actions.style.display = "block";
          document.getElementById("approve").onclick = async (e) => {
            e.target.disabled = true;
            e.target.textContent = "Authorizing…";
            try {
              const token = await window.Clerk.session.getToken();
              const res = await fetch("/api/cli-auth/approve", {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer " + token },
                body: JSON.stringify({ code }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || "Authorization failed");
              status.innerHTML = "<p><strong>Authorized!</strong> You can close this tab and return to your terminal.</p>";
              actions.style.display = "none";
            } catch (err) {
              status.innerHTML = "<p style='color:#fb7185'>" + err.message + "</p>";
              e.target.disabled = false;
              e.target.textContent = "Approve this machine";
            }
          };
        } catch (err) {
          status.innerHTML = "<p style='color:#fb7185'>Couldn't load Clerk: " + err.message + "</p>";
        }
      });
    </script>`,
  });
}

/** Browser auth redirect bridge for desktop users opening a private `*.slipway.link` preview directly. */
export function previewAuthPage(opts: { app: string; host: string; to: string; clerkPublishableKey: string; clerkIssuer: string }) {
  const fapi = opts.clerkIssuer.replace(/^https?:\/\//, "");
  return shell({
    title: `Sign in to view ${opts.app}`,
    body: `<main class="doc">
    <p class="kicker" style="margin-bottom:-8px;"><span class="dot"></span>Private Preview</p>
    <h1>Opening ${esc(opts.app)}</h1>
    <div class="card">
      <div id="status"><p>Checking your Self Deprecated session…</p></div>
      <div id="clerk-mount"></div>
    </div>
    </main>
    <script async crossorigin="anonymous" data-clerk-publishable-key="${esc(opts.clerkPublishableKey)}" src="https://${esc(fapi)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js"></script>
    <script>
      const app = ${JSON.stringify(opts.app)};
      const to = ${JSON.stringify(opts.to)};
      window.addEventListener("load", async () => {
        const status = document.getElementById("status");
        const mount = document.getElementById("clerk-mount");
        try {
          await window.Clerk.load();
          if (!window.Clerk.user) {
            status.innerHTML = "<p>Sign in with your Self Deprecated account to open this private preview.</p>";
            window.Clerk.mountSignIn(mount, { forceRedirectUrl: location.href });
            return;
          }
          const jwt = await window.Clerk.session.getToken();
          const res = await fetch("/api/apps/" + encodeURIComponent(app) + "/ticket", {
            method: "POST",
            headers: { authorization: "Bearer " + jwt },
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "You don't have access to this preview.");
          location.replace(data.url + "&to=" + encodeURIComponent(to));
        } catch (err) {
          status.innerHTML = "<p style='color:#fb7185'>" + err.message + "</p>";
        }
      });
    </script>`,
  });
}
