const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** JSON for an inline script: a `</script>` inside a value must not end it. */
const js = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");
const repo = "https://github.com/self-deprecated/slipway";

const SHARED_CSS = `
@font-face {
  font-family: "Instrument Serif";
  src: url(/assets/instrument-serif-latin-400-normal.woff2) format("woff2");
  font-display: swap;
}
@font-face {
  font-family: "Instrument Serif";
  font-style: italic;
  src: url(/assets/instrument-serif-latin-400-italic.woff2) format("woff2");
  font-display: swap;
}
@font-face {
  font-family: "DM Sans";
  font-weight: 100 900;
  src: url(/assets/dm-sans-latin-wght-normal.woff2) format("woff2");
  font-display: swap;
}
:root {
  color-scheme: dark;
  --sea: #050f1d;
  --deep: #030b15;
  --paper: #fff9eb;
  --mist: #b7c9dd;
  --foam: #78ebef;
  --gold: #ffc386;
  --sd: #c084fc;
  --line: #284157;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --serif: "Instrument Serif", "Times New Roman", serif;
  --width: min(86%, 1216px);
}
* { box-sizing: border-box }
[hidden] { display: none !important }
body {
  margin: 0;
  background: var(--sea);
  color: var(--paper);
  font: 17px/1.55 "DM Sans", system-ui, sans-serif;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow-wrap: anywhere;
}
a { color: var(--foam); text-underline-offset: .23em }
a:hover { color: white }
button, textarea { font: inherit; color: inherit }
button { border: 0; background: none; padding: 0; cursor: pointer }
button:disabled { opacity: .6; cursor: default }
:focus-visible { outline: 3px solid var(--gold); outline-offset: 4px }
::selection { color: var(--sea); background: var(--foam) }
p, h1, h2, h3, figure, ul, pre { margin: 0 }
h1, h2 { font: 400 clamp(46px, 5.1vw, 78px)/1.01 var(--serif); letter-spacing: -.025em; text-wrap: balance }
h1 em, h2 em { color: var(--foam) }
h3 { font-size: 21px; letter-spacing: -.025em }
p, li { color: var(--mist) }
code, pre { font-family: var(--mono); font-size: .88em }
code, strong { color: var(--paper) }
.wrap, .site { width: var(--width); margin-inline: auto }
.site, .brand, .site nav, .name, .btn { display: flex; align-items: center }
.site { gap: 32px; font-size: 15px; position: relative; z-index: 1 }
header.site { min-height: 96px }
.brand { gap: 16px; margin-right: auto }
.site a { text-decoration: none; color: inherit }
.site nav { gap: clamp(20px, 2.8vw, 46px); font-weight: 550 }
.site nav a { padding-block: 10px }
.site a:hover { color: var(--foam) }
.name { gap: 11px; font: italic 37px/1 var(--serif); letter-spacing: -.03em }
.name img { border-radius: 23% }
.by { font: 12px var(--mono); white-space: nowrap }
.by b { color: var(--sd); font-weight: 400 }
.by:hover b { text-decoration: underline }
.site nav .github { padding: 8px 17px; border: 1px solid #a2cde281; border-radius: 100px }
.github:hover { background: #071626 }
footer.site { margin-top: auto; flex-wrap: wrap; border-top: 1px solid var(--line); padding-block: 32px 48px; color: var(--mist) }
footer .by { margin-right: auto }
footer nav { flex-wrap: wrap }
.btn {
  display: inline-flex;
  justify-content: center;
  font-size: 16px;
  font-weight: 700;
  gap: 14px;
  padding: 14px 24px;
  color: var(--deep);
  background: var(--foam);
  border-radius: 99px;
  text-decoration: none;
}
.btn:hover { background: #bafaff; color: var(--deep) }
.kicker { font: 600 12px/1.5 var(--mono); letter-spacing: .14em; color: var(--foam); text-transform: uppercase; margin-bottom: 20px }
.doc { width: min(var(--width), 700px); margin: clamp(40px, 6vw, 96px) auto 100px }
.doc h1 { margin-bottom: 20px }
.doc h2 { font-size: 38px; margin-bottom: 16px }
.doc .card { padding-top: 28px; margin-top: 32px; border-top: 1px solid var(--line) }
.doc ul { padding-left: 1.15em }
.doc li + li, .doc p + p { margin-top: 14px }
.doc li::marker { color: var(--foam) }
#status, #actions { margin-top: 20px }
#clerk-mount { display: flex; justify-content: center; margin-top: 16px }
#clerk-mount > * { max-width: 100% }
@media (max-width: 900px) {
  :root { --width: 90% }
  .site { gap: 14px }
  .brand { display: block }
  .name { font-size: 30px }
  .name img { width: 31px; height: 31px }
  .by { font-size: 11px }
}
@media (max-width: 650px) {
  header.site { min-height: 84px }
  .site nav { gap: 14px; font-size: 14px }
  header.site .wide { display: none }
  .site nav .github { padding: 8px 13px }
  footer.site { display: block }
  footer.site nav { margin-top: 10px }
}
@media (max-width: 375px) {
  header.site nav a:first-child:not(:last-child) { display: none }
}
`;

const LANDING_CSS = `
section { scroll-margin-top: 20px }
.hero {
  position: relative;
  isolation: isolate;
  margin-top: -96px;
  min-height: clamp(680px, 54vw, 840px);
  display: grid;
  align-items: center;
  padding: 145px 0 96px;
}
.harbor {
  position: absolute;
  z-index: -1;
  inset: 0;
  background: url(/assets/harbor.webp) no-repeat center / cover;
  mask-image: linear-gradient(transparent, #000 14%, #000 81%, transparent);
}
.hero .kicker { display: flex; align-items: center; gap: 12px }
.hero h1 { font-size: clamp(76px, 7.6vw, 116px); line-height: .96; letter-spacing: -.032em }
.hero h1 em { display: block }
.lede { max-width: min(41vw, 485px); margin: 26px 0 32px; font-size: clamp(18px, 1.4vw, 21px); color: #d3e2f1 }
.actions { display: flex; gap: clamp(20px, 2.3vw, 38px); align-items: center; flex-wrap: wrap }
.actions a + a { font-size: 16px; font-weight: 600; color: var(--paper); text-decoration-color: #7494ac; text-underline-offset: 6px }
.actions a + a:hover { color: var(--foam) }
@media (min-width: 1540px) {
  .harbor { background-size: 1580px auto; mask-image: linear-gradient(90deg, transparent calc(50% - 790px), black 45%, black calc(50% + 620px), transparent calc(50% + 790px)), linear-gradient(transparent, black 14%, black 81%, transparent); mask-composite: intersect }
}
@media (max-width: 1120px) {
  .harbor { background-position: 64% center }
  .hero h1 { font-size: 7.9vw }
}
@media (max-width: 930px) {
  .hero { min-height: 610px; padding: 136px 0 66px }
  .harbor { background-size: 113% auto; background-position: 55% 52% }
  .hero .kicker { font-size: 10px }
  .lede { max-width: 46%; font-size: 17px }
}
@media (max-width: 740px) {
  .hero { margin-top: 0; min-height: 0; padding: 44px 0 0; text-align: center }
  .hero .kicker, .actions { justify-content: center }
  .hero h1 { font-size: clamp(54px, 16.3vw, 90px) }
  .lede { max-width: 410px; margin: 21px auto 24px; text-wrap: pretty }
  .harbor { position: relative; grid-row: 2; height: min(89vw, 465px); margin-top: -14px; background-size: auto 114%; background-position: 92% 38%; mask-image: linear-gradient(transparent, black 21%, black 83%, transparent) }
  .actions .btn { padding: 13px 20px }
  .actions a + a { font-size: 15px }
}
.band { border-top: 1px solid var(--line); padding-block: clamp(60px, 7.4vw, 112px) }
#how { padding: 26px 0 clamp(56px, 7vw, 108px) }
.section-head { display: flex; flex-wrap: wrap; align-items: end; justify-content: space-between; gap: 24px; margin-bottom: 36px }
.modes { display: flex; gap: clamp(20px, 2.5vw, 36px); border-bottom: 1px solid var(--line) }
.modes button { font-weight: 550; color: var(--mist); padding: 12px 0; border-bottom: 2px solid transparent; margin-bottom: -1px }
.modes button:hover, .modes [aria-pressed=true] { border-color: var(--foam); color: var(--foam) }
.review {
  display: grid;
  grid-template-columns: 1fr 1fr;
  align-items: center;
  background: radial-gradient(ellipse at 23% 60%, #125670 0%, transparent 48%), linear-gradient(116deg,#0f3049,#07182a 60%);
  border: 1px solid var(--line);
  padding: 48px 6% 48px 3%;
  border-radius: 26px;
  gap: 4%;
  position: relative;
  isolation: isolate;
  overflow: hidden;
}
.review::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -1;
  background: repeating-radial-gradient(ellipse 42% 72% at 20% 76%, transparent 0 calc(10% - 1px), #8ddfff21 10%);
  mask-image: linear-gradient(90deg, #000 0%, transparent 64%);
}
.review h3 { font: 400 clamp(36px, 3.2vw, 52px)/1.07 var(--serif); margin-bottom: 17px }
.review p { max-width: 44ch }
.review .fine { margin-top: 16px; font-size: 14px }
.handset {
  width: min(100%, 296px);
  min-height: 534px;
  margin: auto;
  border-radius: 40px;
  border: 7px solid #020509;
  outline: 1px solid #86a4b9;
  box-shadow: 0 0 0 3px #34485c, 0 32px 50px #0108118c;
  position: relative;
  background: #e9f1f3;
  color: #0a2335;
  color-scheme: light;
  overflow: hidden;
  font-size: 15px;
}
.handset::before { content: ""; display: block; width: 82px; height: 22px; background: #020509; border-radius: 18px; margin: 8px auto 12px }
.handset :focus-visible { outline: 3px solid #a93c07; outline-offset: 2px }
.phone-title { text-align: center; font-weight: 700; font-size: 14px; padding-bottom: 13px }
.phone-title svg { vertical-align: -1px; margin-right: 4px }
.booking { background: #fffaf0; padding-bottom: 19px; text-align: center }
.booking img, .poster img { width: 100%; aspect-ratio: 300 / 138; object-fit: cover; object-position: center 54%; display: block }
.booking button { display: block; margin-inline: auto; border-radius: 5px }
.trip { font: 33px/1.15 var(--serif); margin-top: 13px; padding: 2px 6px }
.time { font-size: 14px; line-height: 32px; padding-inline: 5px }
.booking .book { background: #ff6c40; color: #181e28; font-weight: 600; padding: 8px 20px; margin-top: 10px }
.booking button:hover, .booking [aria-pressed=true] { outline: 2px dashed #1379ec; outline-offset: 1px }
.booking [aria-pressed=true] { outline-style: solid; outline-offset: 2px }
.sheet { padding: 14px 16px 18px }
.sheet label { display: flex; justify-content: space-between; align-items: center; font-size: 14px; font-weight: 650 }
.sheet code { color: #22527c; font-weight: 400 }
.sheet textarea { background: white; border: 1px solid #c6d6de; border-radius: 11px; width: 100%; padding: 9px; resize: none; display: block; line-height: 1.35; margin: 8px 0 12px; font-size: 16px }
.send { background: #0860c7; color: white; width: 100%; padding: 10px; font-weight: 650; border-radius: 24px }
.send:hover { background: #00469d }
.poster { background: #fffaf0; text-align: center; border-radius: 14px; padding-block: 20px; margin: 4px 14px 0; overflow: hidden }
.poster b { font: italic 40px/1 var(--serif) }
.poster img { margin-block: 18px }
.verdict { display: flex; justify-content: space-between; padding: 18px 12px 0 }
.verdict button { padding: 11px 15px; border-radius: 50px; background: #d4dfe8; font-weight: 650 }
.verdict button:first-child { background: #ffd5d1; color: #a71a08 }
.verdict button:last-child { background: #baefda; color: #086138 }
.verdict button:hover, .verdict [aria-pressed=true] { box-shadow: 0 0 0 2px currentColor }
.draft { background: white; border-radius: 14px; margin: 0 14px; padding: 20px; font-size: 19px; min-height: 231px }
.draft small { display: block; font-size: 13px; margin-bottom: 16px; font-weight: 600; color: #435d74 }
.draft mark { color: #044736; background: #bbf5d6 }
.draft del { color: #9c3415 }
.sheet .reason { height: 90px; font-size: 15px; color: #255279 }
.console { padding: 22px; border-radius: 14px; background: var(--deep); margin-top: 26px; border: 1px solid var(--line); font: 14px/1.65 var(--mono) }
.console b { display: block; margin-bottom: 15px; color: var(--mist); font: 12px var(--mono); letter-spacing: .12em; text-transform: uppercase }
.console pre { white-space: pre-wrap; font-size: inherit; overflow-wrap: anywhere }
.console pre::first-line { color: var(--paper) }
.console pre + pre { margin-top: 14px }
.result { color: var(--foam); margin-top: 16px; white-space: pre-wrap }
.result:empty { margin: 0 }
.receipt { display: flex; align-items: center; gap: 18px; margin-top: 18px; padding-top: 18px; border-top: 1px solid var(--line) }
.receipt .result { margin: 0; flex: 1; min-width: 0 }
.thumbnail { width: 113px; height: 118px; overflow: hidden; border-radius: 6px; flex: none }
.thumbnail .booking { width: 282px; color: #0a2335; font: 15px/1.55 "DM Sans", sans-serif; transform-origin: top left; transform: scale(.4) }
.thumbnail [aria-pressed=true] { outline-width: 5px }
@media (max-width: 440px) { .receipt { flex-direction: column; align-items: start } }
@media (max-width: 800px) {
  .review { gap: 26px; padding-inline: 20px }
  .console { padding: 14px; font-size: 13px }
}
@media (max-width: 740px) {
  #how { padding-top: 16px }
  .review { grid-template-columns: 100%; padding: 30px 16px; gap: 30px; background: radial-gradient(ellipse at 35% 18%, #14546b, #07182a 68%) }
  .review::before { mask-image: linear-gradient(black,transparent 58%) }
  .section-head { gap: 16px; margin-bottom: 24px }
  .modes { justify-content: space-between; width: 100% }
  .review h3 { font-size: 35px }
  .review p { font-size: 16px }
  .console { margin-top: 18px }
  .handset { min-height: 505px }
}
.split { display: grid; grid-template-columns: 41% 53%; gap: 6%; align-items: start }
.split h2 + p { max-width: 39ch; margin-top: 20px }
#tour { grid-template-columns: 40% 54%; align-items: center }
.steps { margin-top: 28px }
.steps button {
  display: grid;
  grid-template-columns: 30px 1fr;
  text-align: left;
  border-top: 1px solid var(--line);
  padding-block: 14px;
  width: 100%;
  color: var(--mist);
}
.steps button span { font: 13px/26px var(--mono) }
.steps button b { font-weight: 600 }
.steps button:hover, .steps [aria-pressed=true] { color: var(--foam) }
.steps small { grid-column: 2; font-size: 15px; color: var(--mist); margin-top: 5px }
.steps [aria-pressed=false] small { display: none }
.devices { position: relative; background: radial-gradient(closest-side, #104663, transparent); text-align: center }
.devices a { display: block; position: relative }
.devices img { display: block; width: 100%; border: 7px solid #020409; outline: 1px solid #6c8499; box-shadow: 0 16px 50px #010811ab; border-radius: 6%; height: auto }
.devices .tablet { width: 68%; margin-left: 27% }
.devices .phone { width: 37%; position: absolute; bottom: 54px; left: 3% }
.devices .phone img { border-radius: 15% / 7% }
.devices a::after {
  content: "＋";
  position: absolute;
  right: 12px;
  bottom: 14px;
  width: 36px;
  line-height: 36px;
  border-radius: 50%;
  color: white;
  background: #051329e6;
}
.devices a:hover::after { color: var(--deep); background: var(--foam) }
.devices figcaption { margin-top: 44px; font-size: 14px; color: var(--mist) }
dialog { background: transparent; padding: 0; border: 0; max-height: 96dvh; max-width: 96vw }
dialog::backdrop { background: #010710ee }
dialog img { display: block; width: auto; height: auto; max-width: 96vw; max-height: 94dvh }
dialog button { position: fixed; top: 16px; right: 16px; background: var(--sea); border: 1px solid var(--mist); font-size: 30px; border-radius: 50%; width: 48px; height: 48px }
body:has(dialog[open]) { overflow: hidden }
.commands { display: grid; gap: 23px; counter-reset: step }
.commands h3 { font: 600 17px/1.5 "DM Sans", sans-serif; margin-bottom: 10px }
.commands h3::before { counter-increment: step; content: "0" counter(step); color: var(--foam); font: 14px var(--mono); margin-right: 14px }
.command { display: flex; padding: 5px 7px 5px 16px; gap: 10px; align-items: center; justify-content: space-between; background: var(--deep); border: 1px solid var(--line); border-radius: 9px }
.command button { font-size: 14px; font-weight: 600; color: var(--foam); flex: none; min-height: 42px; padding: 6px 12px; border-radius: 6px }
.command button:hover { background: #153048 }
.commands p { font-size: 15px }
#self-host { margin-top: 68px; display: grid; grid-template-columns: 1fr 1fr; gap: 7% }
#self-host article { padding-top: 26px; border-top: 1px solid var(--line) }
#self-host p { margin: 10px 0 }
#self-host a { font-size: 16px }
details { border-top: 1px solid var(--line) }
summary { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; cursor: pointer; list-style: none; padding-block: 19px; font-size: 19px; font-weight: 550 }
summary::-webkit-details-marker { display: none }
summary::after { content: "+"; color: var(--foam); font: 22px var(--mono) }
details[open] summary::after { content: "−" }
summary:hover { color: var(--foam) }
details p { padding: 0 16px 24px 0 }
@media (max-width: 800px) {
  .split, #tour, #self-host { grid-template-columns: 100%; gap: 36px }
  .devices { max-width: 520px; margin: auto }
  .devices img { border-width: 4px }
  .command { font-size: 15px }
  .steps { display: flex; column-gap: clamp(11px, 4vw, 22px); font-size: clamp(14px, 4vw, 17px); overflow-x: auto; padding: 5px; margin: 18px -5px 0; scrollbar-color: var(--line) transparent }
  .steps button { display: block; white-space: nowrap; border-top: 0; border-bottom: 2px solid var(--line); padding-block: 10px }
  .steps [aria-pressed=true] { border-color: var(--foam) }
  .steps button span, .steps small { display: none }
  #tour { gap: 18px }
  #caption { display: block; min-height: 72px; margin-top: 16px; font-size: 16px }
}
@media (min-width: 801px) { #caption { display: none } }
@media (prefers-reduced-motion: no-preference) {
  html { scroll-behavior: smooth }
  @keyframes arrive { from { opacity: .25; transform: translateY(8px) } }
  .result:not(:empty), .draft mark, .steps [aria-pressed=true] small { animation: arrive .32s ease-out }
  .btn, .site a, button { transition: background-color .18s, color .18s, border-color .18s }
}
`;

interface ShellOptions {
  title: string;
  description?: string;
  body: string;
  isLanding?: boolean;
  nav?: string;
  path?: string;
}

function shell(opts: ShellOptions) {
  const desc = opts.description ?? "Sign in to Slipway with your Self Deprecated account.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#050f1d">
<meta name="darkreader-lock">
<title>${esc(opts.title)}</title>
<meta name="description" content="${esc(desc)}">
${opts.path ? `<meta property="og:url" content="https://slipway.link${opts.path}">` : '<meta name="robots" content="noindex">'}
<meta property="og:type" content="website">
<meta property="og:site_name" content="Slipway">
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
${opts.isLanding ? '<link rel="preload" as="image" href="/assets/harbor.webp">' : ""}
<style>${SHARED_CSS}${opts.isLanding ? LANDING_CSS : ""}</style>
</head>
<body>
<header class="site">
  <div class="brand">
    <a class="name" href="/"><img src="/assets/icon.png" alt="" width="40" height="40">Slipway</a>
    <a class="by" href="https://selfdeprecated.ai">by <b>Self-Deprecated</b></a>
  </div>
  <nav aria-label="Main">
    ${opts.isLanding ? `<a href="#tour">Tour</a>
    <a class="wide" href="#self-host">Self-host</a>
    <a class="wide" href="#faq">FAQ</a>
    <a class="wide" href="${repo}">GitHub</a>
    <a class="github" href="/app">Sign in</a>` : opts.nav ?? `<a href="/support">Support</a><a class="wide" href="/privacy">Privacy</a>
    <a class="github" href="${repo}">GitHub ↗</a>`}
  </nav>
</header>
${opts.body}
<footer class="site">
  <a class="by" href="https://selfdeprecated.ai">Made by <b>Self-Deprecated</b></a>
  <nav aria-label="Footer">
    <a href="https://10and2.app">10 &amp; 2</a>
    <a href="${repo}">GitHub</a>
    <a href="/privacy">Privacy</a>
    <a href="/support">Support</a>
  </nav>
</footer>
${opts.isLanding ? `<script>${LANDING_SCRIPT}</script>` : ""}
</body>
</html>`;
}

// The same Havn crossing as the welcome preview, the CLI example and the app screenshots.
const screens = [
  ["inbox", "Inbox", "See what each agent changed. Filter the list to find new previews or drafts you still need to send.", "Four Havn previews, with a release message from each agent and a draft count on Island Ferry"],
  ["markup", "Markup", "Tap an HTML or SVG element. If you land on the label instead of the button, tap Bigger area. Type your note or say it out loud.", "A note asking for the total price on Havn’s ticket button, with Speak note and Bigger area controls"],
  ["notes", "Notes", "Collect a few fixes before you send them. Each targeted note carries the selector, viewport and a screenshot with the element outlined.", "Two drafts showing the selected ferry illustration and ticket button"],
  ["yaynay", "Yay/Nay", "Swipe through images, clips or competing designs. Leave a voice reply when a yes or no won’t quite do it.", "A choice between a sunset poster and a night poster for the last ferry"],
  ["copy", "Copy", "Edit a draft in place. Tap a change in the next revision to read the agent’s reason for it.", "An edit to Havn’s late ferry announcement and the agent’s explanation for the change"],
];

function command(title: string, value: string) {
  return `<div><h3>${title}</h3>
    <div class="command"><code>${esc(value)}</code><button hidden aria-live="polite">Copy</button></div></div>`;
}

export function landingPage(_apiDomain: string) {
  return shell({
    title: "Slipway — Review the build on your phone",
    description: "Open your coding agent’s private preview on iPhone or iPad. Tap an element and send back a note with its selector, viewport and screenshot.",
    isLanding: true,
    path: "/",
    body: `<main>
  <section class="hero">
    <div class="harbor" aria-hidden="true"></div>
    <div class="wrap">
      <p class="kicker"><svg width="35" height="15" viewBox="0 0 35 15" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M0 5Q4 0 9 4T18 4T27 4T36 4M0 11Q4 6 9 10T18 10T27 10T36 10"/></svg>For Claude Code, Codex &amp; more</p>
      <h1>Review the build <em>on your phone.</em></h1>
      <p class="lede">Your coding agent sends a private preview to your iPhone or iPad. Tap what’s off, say what to change, and send back the exact element with a screenshot.</p>
      <div class="actions">
        <a class="btn" href="#how">Try a review <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M9 2V16M3 10L9 16L15 10" stroke="currentColor" stroke-width="1.8" fill="none"/></svg></a>
        <a href="#setup">Set up the CLI</a>
      </div>
    </div>
  </section>

  <section id="how" class="wrap">
    <div class="section-head">
      <div><p class="kicker">Interactive demo</p><h2>“Make <em>this</em> bigger.”</h2></div>
      <div class="modes" role="group" aria-label="Review examples" hidden>
        <button aria-pressed="true" aria-controls="markup">Markup</button>
        <button aria-pressed="false" aria-controls="verdict">Yay/Nay</button>
        <button aria-pressed="false" aria-controls="revision">Copy</button>
      </div>
    </div>
    <noscript><p>Turn on JavaScript to try the sample review, or <a href="#tour">see the app screenshots</a>.</p></noscript>
    <div class="review" hidden>
      <div class="handset">
        <div id="markup">
          <div class="phone-title"><svg width="11" height="13" viewBox="0 0 11 13" aria-hidden="true"><path fill="currentColor" d="M1 5h9v7H1z"/><path stroke="currentColor" fill="none" stroke-width="1.5" d="M3 6V4a2.5 2.5 0 0 1 5 0v2"/></svg>ferry--demo.slipway.link</div>
          <div class="booking" role="group" aria-label="Select an element">
            <img src="/assets/havn-sunset.webp" alt="The ferry passes Hven’s lighthouse at sunset" loading="lazy">
            <button class="trip" aria-pressed="false" data-selector="#route" data-note="Add the arrival port to the title.">The evening ferry</button>
            <button class="time" aria-pressed="false" data-selector="#departure" data-note="Show the crossing time here too.">18:40 · Pier 3 · Copenhagen</button>
            <button class="book" aria-pressed="true" data-selector="#book" data-note="Make this bigger. It’s hard to hit with my thumb.">Choose tickets</button>
          </div>
          <div class="sheet">
            <label for="note">Note <code id="target">#book</code></label>
            <textarea id="note" rows="2" maxlength="300"></textarea>
            <button class="send" id="send">Send note ↑</button>
          </div>
        </div>
        <div id="verdict" hidden>
          <div class="phone-title">Yay/Nay · 1 of 1</div>
          <div class="poster"><b>Last boat home</b><img src="/assets/havn-crossing.webp" alt="The night ferry under a full moon" loading="lazy"><strong style="color:inherit">Use this for the night timetable?</strong></div>
          <div class="verdict">
            <button aria-pressed="false">Nay</button><button aria-pressed="false">Maybe</button><button aria-pressed="false">Yay</button>
          </div>
        </div>
        <div id="revision" hidden>
          <div class="phone-title">Copy · Timetable update</div>
          <div class="draft" id="original"><small>Revision 1</small>We’re pleased to announce that starting Friday, the last ferry leaves at 23:00.</div>
          <div class="draft" id="revised" hidden><small>Revision 2</small><del>We’re pleased to announce that starting Friday,</del> <mark>From Friday,</mark> the last ferry leaves at 23:00.</div>
          <div class="sheet">
            <p class="reason" id="reason">// Cut the announcement. Just tell me when the boat leaves.</p>
            <button class="send" id="revise">Send instruction ↑</button>
          </div>
        </div>
      </div>
      <div>
        <div data-for="markup">
          <h3>Which button? That one.</h3>
          <p>Try the ferry page. Tap the title, departure time or button, then send a note. Watch what comes back to the terminal.</p>
          <div class="console"><b>Agent · terminal</b><pre>$ slipway deploy dist --name ferry
→ https://ferry--demo.slipway.link</pre><pre>$ slipway feedback ferry --wait --json</pre>
            <div class="receipt" hidden><div class="thumbnail" inert></div><div class="result" role="status"></div></div></div>
        </div>
        <div data-for="verdict" hidden>
          <h3>Would you run this poster?</h3>
          <p>Sometimes your agent just needs a vote. Pick a verdict on the phone. The agent collects the answer by batch name.</p>
          <div class="console"><b>Agent · terminal</b><pre>$ slipway yaynay push --batch night --image ferry.png --question "Use this for the night timetable?"</pre><pre>$ slipway yaynay wait night --json</pre><div class="result" role="status"></div></div>
        </div>
        <div data-for="revision" hidden>
          <h3>Skip the preamble.</h3>
          <p>Send an instruction right where the sentence needs work. Read the changes in place, then approve the final words.</p>
          <div class="console"><b>Agent · terminal</b><pre>$ slipway copy new ferry --file post.md</pre><pre>$ slipway copy wait ferry</pre><div class="result" role="status"></div></div>
        </div>
        <p class="fine">Simulated review. Your notes stay in this tab.</p>
      </div>
    </div>
  </section>

  <section id="tour" class="wrap band split">
    <div>
      <p class="kicker">iPhone &amp; iPad</p>
      <h2>Inside Slipway.</h2>
      <div class="steps" role="group" aria-label="iPhone screenshots">
        ${screens.map(([slug, name, text, alt], i) => `<button data-image="/assets/iphone-${slug}.webp" data-alt="${esc(alt)}" aria-pressed="${i === 0}">
          <span>0${i + 1}</span><b>${name}</b><small>${text}</small>
        </button>`).join("")}
      </div>
      <p id="caption" aria-live="polite">${screens[0][2]}</p>
      <noscript><style>.steps, #caption { display: none }</style>
        ${screens.map(([slug, name]) => `<a href="/assets/iphone-${slug}.webp">${name}</a>`).join(" · ")}
      </noscript>
    </div>
    <figure class="devices">
      <a class="tablet" href="/assets/ipad-inspector.webp"><img src="/assets/ipad-inspector.webp" alt="iPad showing Slipway’s sidebar, the Havn booking page and two notes side by side" loading="lazy" width="1100" height="1467"></a>
      <a class="phone" href="/assets/iphone-inbox.webp"><img src="/assets/iphone-inbox.webp" alt="${screens[0][3]}" loading="lazy" width="540" height="1174"></a>
      <figcaption>Tap either screen to enlarge.</figcaption>
    </figure>
    <dialog aria-label="Enlarged screenshot"><button aria-label="Close screenshot">×</button></dialog>
  </section>

  <section class="wrap band" id="setup">
    <div class="split">
      <div>
        <p class="kicker">Get started</p>
        <h2>Send your <em>first build.</em></h2>
        <p>Start in a terminal with Node 20 or later and a static build in <code>dist/</code>. Sign in on your phone and in the browser with the same Self Deprecated account. You can also answer Yay/Nay cards and edit copy at <a href="/app">slipway.link/app</a>.</p>
        <p style="margin-top:16px"><a href="${repo}/blob/main/skill/slipway/SKILL.md">Read the agent skill ↗</a></p>
      </div>
      <div class="commands">
        ${command("Install the CLI", "npm install -g @self-deprecated/slipway")}
        ${command("Approve this machine in your browser", "slipway login")}
        ${command("Send a private preview", 'slipway deploy dist --name ferry -m "Can you reach the button?"')}
        ${command("Wait for the notes", "slipway feedback ferry --wait")}
        <p>Open the preview, mark it up, then tap <strong>Send updates</strong>. The waiting command prints your notes and saves the screenshots locally.</p>
      </div>
    </div>
    <div id="self-host">
      <article>
        <h3>Slipway Cloud</h3>
        <p>For static builds, mockups and Yay/Nay cards. Each preview gets its own private address. Share a view-only link when someone else needs a look.</p>
        <code>slipway share ferry --ttl 2h</code>
      </article>
      <article>
        <h3>Self-hosted · MIT</h3>
        <p>Need a running Node app or persistent data? Run the server on your Tailscale network, then pair your phone with <code>slipway pair</code>.</p>
        <a href="${repo}/blob/main/docs/self-hosting.md">Self-hosting guide ↗</a>
      </article>
    </div>
  </section>

  <section class="wrap band split" id="faq">
    <div><p class="kicker">FAQ</p><h2>Before you deploy.</h2></div>
    <div>
      <details>
        <summary>Who can open a preview?</summary>
        <p>On Cloud, your workspace can open it. Each preview has a separate hostname and a sign-in cookie that stays on that host. Anyone with a share link can view the preview until you revoke the link or it expires.</p>
      </details>
      <details>
        <summary>How long does the link last?</summary>
        <p>A new Cloud preview lasts 14 days by default. Redeploying to the same name keeps the expiry. Set a different lifetime with <code>--ttl</code> or keep it with <code>slipway pin ferry</code>. Share links have their own clock and default to seven days.</p>
      </details>
      <details>
        <summary>Which agents can use it?</summary>
        <p>Any agent that can run the CLI, including Claude Code and Codex. The npm package includes a <a href="${repo}/blob/main/skill/slipway/SKILL.md">skill</a> with the commands to deploy, collect feedback and mark notes done.</p>
      </details>
      <details>
        <summary>Can I use it with 10 &amp; 2?</summary>
        <p>Yes. Both apps use your Self Deprecated account. Ask your agent for a change by voice in <a href="https://10and2.app">10 &amp; 2</a>. Have it deploy with Slipway so you can check the result when you’re parked.</p>
      </details>
      <details>
        <summary>What does it cost?</summary>
        <p>Cloud and the iPhone and iPad app are free at launch. The CLI and self-hosted server are open source under the MIT license. If you host it yourself, you cover the machine and domain.</p>
      </details>
    </div>
  </section>
</main>`,
  });
}

const LANDING_SCRIPT = `
(() => {
  const find = (selector) => document.querySelector(selector);
  function choices(selector, select) {
    const buttons = document.querySelectorAll(selector);
    for (const button of buttons) {
      button.addEventListener("click", () => {
        for (const other of buttons) other.setAttribute("aria-pressed", String(button === other));
        select(button);
      });
    }
  }

  const note = find("#note");
  const target = find("#target");
  const send = find("#send");
  const result = (mode) => find("[data-for=" + mode + "] .result");
  const output = (mode, text) => {
    const el = result(mode);
    el.textContent = text;
    const box = el.getBoundingClientRect();
    if (box.top < 0 || box.bottom > innerHeight) el.scrollIntoView({ block: "center" });
  };
  const labels = {
    markup: "“Make <em>this</em> bigger.”",
    verdict: "“Would you <em>ship it?</em>”",
    revision: "“Get to <em>the point.</em>”",
  };
  choices(".modes button", (button) => {
    const mode = button.getAttribute("aria-controls");
    find("#how h2").innerHTML = labels[mode];
    for (const panel of document.querySelectorAll("[data-for]")) {
      panel.hidden = panel.dataset.for !== mode;
      document.getElementById(panel.dataset.for).hidden = panel.hidden;
    }
  });
  const drafts = new Map();
  function selectTarget(button) {
    drafts.set(target.textContent, note.value);
    target.textContent = button.dataset.selector;
    note.value = drafts.get(target.textContent) ?? button.dataset.note;
    send.disabled = !note.value.trim();
    find(".receipt").hidden = true;
  }
  note.value = find(".booking [aria-pressed=true]").dataset.note;
  choices("#markup .booking button", selectTarget);
  note.addEventListener("input", () => { send.disabled = !note.value.trim(); });
  send.addEventListener("click", () => {
    const shot = find("#markup .booking").cloneNode(true);
    find(".thumbnail").replaceChildren(shot);
    find(".receipt").hidden = false;
    output("markup", [
      "Note received · " + target.textContent,
      "path       /",
      "viewport   390 × 844",
      "imageFile  bc27829f2e93.jpg",
      "“" + note.value.trim() + "”"
    ].join("\\n"));
  });
  choices(".verdict button", (button) => {
    output("verdict", "Card answered · excerpt\\n" + JSON.stringify({ verdict: button.textContent.toLowerCase() }, null, 2));
  });

  const revise = find("#revise");
  const reason = find("#reason");
  const instruction = reason.textContent;
  let round = 0;
  revise.addEventListener("click", () => {
    round = (round + 1) % 3;
    find("#original").hidden = round !== 0;
    find("#revised").hidden = round === 0;
    reason.textContent = [instruction, "Agent · I kept the start date and cut the preamble.", "Approved. The agent has the final words."][round];
    revise.textContent = ["Send instruction ↑", "Approve revision", "Try again"][round];
    if (round === 1) result("revision").textContent = instruction + "\\n$ slipway copy revise ferry --file post.md";
    if (round === 2) output("revision", "Approved · From Friday, the last ferry leaves at 23:00.");
    if (!round) result("revision").textContent = "";
  });
  find(".review").hidden = find(".modes").hidden = false;

  choices(".steps button", (button) => {
    const phone = find(".phone");
    const img = phone.querySelector("img");
    img.alt = button.dataset.alt;
    img.src = phone.href = button.dataset.image;
    find("#caption").textContent = button.querySelector("small").textContent;
  });
  const dialog = find("dialog");
  if (dialog.showModal) {
    for (const link of document.querySelectorAll(".devices a")) {
      link.setAttribute("aria-haspopup", "dialog");
      link.addEventListener("click", (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        const img = link.querySelector("img").cloneNode();
        img.loading = "eager";
        dialog.append(img);
        dialog.showModal();
      });
    }
    dialog.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => dialog.querySelector("img").remove());
  }

  for (const button of document.querySelectorAll(".command button")) {
    button.hidden = false;
    const command = button.previousElementSibling;
    let timer;
    button.addEventListener("click", async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(command.textContent);
        button.textContent = "Copied";
      } catch {
        const range = document.createRange();
        range.selectNodeContents(command);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        button.textContent = "Selected";
      }
      timer = setTimeout(() => { button.textContent = "Copy"; }, 2000);
    });
  }
})();
`;

export function privacyPage() {
  return shell({
    title: "Slipway Privacy Policy",
    path: "/privacy",
    description: "How Slipway handles your account, previews, review notes, push alerts and voice input.",
    body: `<main class="doc">
      <p class="kicker">Legal</p>
      <h1>Privacy Policy</h1>
      <p>Effective December 2026 · Self-Deprecated ApS</p>
      <div class="card">
        <h2>What we collect</h2>
        <ul>
          <li><strong>Account.</strong> Clerk handles sign-in and provides your email address and user ID. Slipway and 10 &amp; 2 use the same Self Deprecated account.</li>
          <li><strong>Workspace.</strong> Slipway Cloud stores the previews, release details, comparison cards, media, notes and screenshots you or your agents upload. Your self-hosted server stores its own workspace content.</li>
          <li><strong>Notifications.</strong> Our push relay stores your device’s Apple push token and account ID. Your workspace encrypts alert text with a per-device key before sending it to the relay. Slipway decrypts it on your device.</li>
          <li><strong>Voice.</strong> Slipway uses Apple’s Speech framework for dictation. It prefers on-device recognition when available. Apple may process audio otherwise. Slipway does not store the audio.</li>
        </ul>
      </div>
      <div class="card">
        <h2>Retention and deletion</h2>
        <p>New Cloud previews expire after 14 days by default. You can set a different lifetime or pin a preview to keep it. After you finish a Yay/Nay batch, Cloud schedules deletion of its media after seven days and its decision records after 90 days.</p>
        <p>In the app, go to <strong>Settings → Account → Delete account</strong>. This permanently deletes your personal Cloud workspace, push registrations and shared Self Deprecated account, including your sign-in for 10 &amp; 2. Manage self-hosted data separately on your server.</p>
      </div>
      <div class="card">
        <h2>Contact</h2>
        <p>For questions or data requests, email <a href="mailto:support@selfdeprecated.ai">support@selfdeprecated.ai</a>.</p>
      </div>
    </main>`,
  });
}

export function supportPage() {
  return shell({
    title: "Slipway Support",
    path: "/support",
    description: "Get help with Slipway Cloud, the CLI, the iPhone and iPad app, or self-hosting.",
    body: `<main class="doc">
      <p class="kicker">Help</p>
      <h1>Slipway Support</h1>
      <p>Email <a href="mailto:support@selfdeprecated.ai">support@selfdeprecated.ai</a> with your account email and what happened. For a public bug report, <a href="${repo}/issues">open a GitHub issue</a>. Leave out tokens and private links.</p>
      <div class="card">
        <h2>Connect your computer</h2>
        <p>With Node 20 or later, run <code>npm install -g @self-deprecated/slipway</code> or use <code>npx @self-deprecated/slipway</code>. Run <code>slipway login</code> in a terminal and sign in with the same account you use on your phone.</p>
      </div>
      <div class="card">
        <h2>Pair a self-hosted server</h2>
        <p>Connect both devices to your tailnet. Run <code>slipway pair</code> against your server. Scan its QR code with the Camera app, or enter the address and code under <strong>Settings → Servers → Add self-hosted server</strong>. See the <a href="${repo}/blob/main/docs/self-hosting.md">setup guide</a> for DNS and TLS.</p>
      </div>
      <div class="card">
        <h2>Delete your account</h2>
        <p>Open <strong>Settings → Account → Delete account</strong> in the app. This also deletes the shared account you use for 10 &amp; 2. Read the <a href="/privacy">Privacy Policy</a> for details.</p>
      </div>
    </main>`,
  });
}

/** Browser sign-in page for `slipway login` (Clerk Frontend API JS + approve endpoint). */
export function cliAuthPage(opts: { code: string; clerkPublishableKey: string; clerkIssuer: string; apiDomain: string }) {
  const fapi = opts.clerkIssuer.replace(/^https?:\/\//, "");
  return shell({
    title: "Sign in to Slipway CLI",
    body: `<main class="doc">
    <p class="kicker">CLI sign-in</p>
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
      const code = ${js(opts.code)};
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
    <p class="kicker">Private Preview</p>
    <h1>Opening ${esc(opts.app)}</h1>
    <div class="card">
      <div id="status"><p>Checking your Self Deprecated session…</p></div>
      <div id="clerk-mount"></div>
    </div>
    </main>
    <script async crossorigin="anonymous" data-clerk-publishable-key="${esc(opts.clerkPublishableKey)}" src="https://${esc(fapi)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js"></script>
    <script>
      const app = ${js(opts.app)};
      const to = ${js(opts.to)};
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

/** Sign-in for the web app. Clerk runs only on this domain, so the app gets a short pass to start its own session with. */
export function appAuthPage(opts: { state: string; to: string; clerkPublishableKey: string; clerkIssuer: string }) {
  const fapi = opts.clerkIssuer.replace(/^https?:\/\//, "");
  return shell({
    title: "Sign in to Slipway",
    body: `<main class="doc">
    <p class="kicker">Slipway Cloud</p>
    <h1>Sign in</h1>
    <div class="card">
      <div id="status"><p>Checking your Self Deprecated session…</p></div>
      <div id="clerk-mount"></div>
    </div>
    </main>
    <script async crossorigin="anonymous" data-clerk-publishable-key="${esc(opts.clerkPublishableKey)}" src="https://${esc(fapi)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js"></script>
    <script>
      window.addEventListener("load", async () => {
        const status = document.getElementById("status");
        const say = (text) => { status.innerHTML = "<p></p>"; status.firstChild.textContent = text; };
        try {
          await window.Clerk.load();
          if (!window.Clerk.user) {
            say("Use the same Self Deprecated account as in the Slipway app.");
            window.Clerk.mountSignIn(document.getElementById("clerk-mount"), { forceRedirectUrl: location.href });
            return;
          }
          const res = await fetch("/api/app-pass", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + (await window.Clerk.session.getToken()) },
            body: JSON.stringify({ state: ${js(opts.state)}, to: ${js(opts.to)} }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Sign-in failed");
          location.replace(data.url);
        } catch (err) {
          say("Couldn't sign you in: " + err.message);
        }
      });
    </script>`,
  });
}

/** Ends the Clerk session too: with it still open, "Sign in" would go straight back in. */
export function signOutPage(opts: { home: string; clerkPublishableKey: string; clerkIssuer: string }) {
  const fapi = opts.clerkIssuer.replace(/^https?:\/\//, "");
  return shell({
    title: "Signing out of Slipway",
    body: `<main class="doc">
    <h1>Signing out…</h1>
    <div id="status"></div>
    </main>
    <script async crossorigin="anonymous" data-clerk-publishable-key="${esc(opts.clerkPublishableKey)}" src="https://${esc(fapi)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js"></script>
    <script>
      window.addEventListener("load", async () => {
        try {
          await window.Clerk.load();
          await window.Clerk.signOut();
          location.replace(${js(opts.home)});
        } catch (err) {
          document.getElementById("status").textContent = "Couldn't sign you out: " + err.message;
        }
      });
    </script>`,
  });
}

/** The browser came back from sign-in without the cookie it left with, or too late. */
export function signInFailedPage() {
  return shell({
    title: "Sign in to Slipway",
    body: `<main class="doc">
    <h1>That sign-in didn’t finish</h1>
    <p>It took longer than a minute to come back, or this browser blocks cookies for slipway.link.</p>
    <p><a class="btn" href="/app">Try again</a></p>
    </main>`,
  });
}

export interface HomeApp {
  name: string;
  url: string;
  updated: string;
  expiresAt?: string;
  release: { id: string; message?: string; subject?: string; agent?: string; path?: string };
  unseen: boolean;
  notes: { draft: number; sent: number };
}

export interface HomeCopy {
  id: string;
  title?: string;
  unseen: boolean;
  drafts: number;
  withAgent: boolean;
  approved?: unknown;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function span(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} days`;
}

/** The web app's first page: what waits for an answer, then every preview. */
export function appHomePage(opts: { cards: number; copy: HomeCopy[]; apps: HomeApp[]; now: number }) {
  const { cards, copy, apps, now } = opts;
  const waiting = copy.filter((c) => !c.approved && !c.withAgent);
  const copyState = (c: HomeCopy) =>
    c.approved ? "approved" : c.withAgent ? "with the agent" : c.unseen ? "new revision" : c.drafts ? count(c.drafts, "unsent change") : "ready for your markup";
  const preview = (a: HomeApp) => {
    const path = a.release.path?.startsWith("/") ? a.release.path : "";
    const said = a.release.message ?? a.release.subject;
    const meta = [
      a.release.agent,
      `${span(now - Date.parse(a.updated))} ago`,
      a.notes.draft ? count(a.notes.draft, "unsent note") : "",
      a.notes.sent ? `${count(a.notes.sent, "note")} with the agent` : "",
      a.expiresAt ? `expires in ${span(Date.parse(a.expiresAt) - now)}` : "",
    ].filter(Boolean);
    return `<li>${a.unseen ? '<span class="new">New</span>' : ""}<a href="${esc(a.url + path)}" target="_blank" rel="noopener" data-app="${esc(a.name)}" data-release="${esc(a.release.id)}">${esc(a.name)}</a>
      ${said ? `<p>${esc(said)}</p>` : ""}<small>${esc(meta.join(" · "))}</small></li>`;
  };
  return shell({
    title: "Slipway",
    description: "Your previews, Yay/Nay cards and copy.",
    nav: `<a href="/app" aria-current="page">Previews</a><a href="/app/yaynay">Yay/Nay</a><a href="/app/copy">Copy</a>
    <form method="post" action="/app/sign-out"><button class="github">Sign out</button></form>`,
    body: `<style>
      .app { width: min(var(--width), 860px); margin: 32px auto 90px }
      .app h1 { font-size: clamp(38px, 5vw, 54px); margin-bottom: 24px }
      .app h2 { font-size: 30px; margin: 44px 0 8px }
      .app ul { list-style: none; padding: 0 }
      .app li { padding: 18px 0; border-top: 1px solid var(--line) }
      .app li a { font-weight: 650; font-size: 18px }
      .app li p { margin-top: 4px; color: var(--paper) }
      .app small { display: block; margin-top: 4px; color: var(--mist); font-size: 14px }
      .app .new { font: 600 11px var(--mono); color: var(--deep); background: var(--gold); border-radius: 99px; padding: 3px 9px; margin-right: 10px; vertical-align: 2px }
      .app .hint { margin-top: 28px; font-size: 15px }
      .site nav form { display: flex }
      .site nav [aria-current] { color: var(--foam) }
      .site nav a, .site nav button { white-space: nowrap }
      @media (max-width: 650px) {
        header.site { flex-wrap: wrap; padding-top: 18px; gap: 8px }
        header.site nav { width: 100%; justify-content: space-between; font-size: 15px }
        header.site nav a:first-child:not(:last-child) { display: inline }
        .app { margin-top: 24px }
      }
    </style>
    <main class="app">
      <h1>${cards || waiting.length ? "Waiting for you" : "All caught up"}</h1>
      ${cards || copy.length ? `<ul>
        ${cards ? `<li><a href="/app/yaynay">Yay/Nay</a><small>${count(cards, "card")} to answer</small></li>` : ""}
        ${[...waiting, ...copy.filter((c) => !waiting.includes(c))].map((c) => `<li><a href="/app/copy?item=${encodeURIComponent(c.id)}">${esc(c.title || c.id)}</a><small>Copy · ${copyState(c)}</small></li>`).join("")}
      </ul>` : ""}
      <h2>Previews</h2>
      ${apps.length ? `<ul>${apps.map(preview).join("")}</ul>
      <p class="hint">To tap an element and send a note about it, open the preview in the iPhone or iPad app.</p>` : `<p>Nothing deployed yet. <a href="/#setup">Set up the CLI</a> and your agent’s first preview appears here.</p>`}
    </main>
    <script>
      // Opening a preview marks it seen, here and in the app.
      for (const link of document.querySelectorAll("[data-app]")) {
        link.addEventListener("click", () => {
          link.parentNode.querySelector(".new")?.remove();
          fetch("/app/api/apps/" + link.dataset.app + "/seen", {
            method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ release: link.dataset.release }),
          }).catch(() => {});
        });
      }
    </script>`,
  });
}
