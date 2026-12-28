<p align="center">
  <img src="docs/assets/icon.png" width="104" height="104" alt="Slipway app icon" />
</p>

<h1 align="center">Slipway</h1>

<p align="center">
  <strong>Push prototypes, mockups, steering questions, and copy drafts from AI agents straight to your phone.</strong>
</p>

<p align="center">
  <a href="https://slipway.link">Website</a> ·
  <a href="https://www.npmjs.com/package/@self-deprecated/slipway">npm</a> ·
  <a href="docs/self-hosting.md">Self-Hosting</a> ·
  <a href="skill/slipway/SKILL.md">Agent Skill</a> ·
  <a href="LICENSE">MIT License</a>
</p>

---

AI agents build fast, but reviewing what they made usually means squinting at screenshots in a chat thread or hunting down localhost ports. **Slipway** gives your agents a single CLI (`@self-deprecated/slipway`) to publish private web previews, visual steering cards, and collaborative copy drafts — and gives you a native iPhone & iPad app to inspect, mark up, and steer them from anywhere.

```console
$ npm install -g @self-deprecated/slipway
$ slipway login
$ slipway deploy dist --name landing -m "Two hero layouts — which reads better?"
deployed landing (static) → https://landing--you.slipway.link
```

Use **Slipway Cloud** ([slipway.link](https://slipway.link)) for static sites, mockups, Yay/Nay cards and Copy reviews. **Self-host** the dependency-free server to run Node apps, with persistent data snapshots and systemd sandboxing.

## Visual tour

[Try the Havn example](examples/havn/README.md) to review a ferry booking flow, pick a poster for the pier and edit a late-sailing announcement.

<table>
  <tr>
    <td align="center" width="25%">
      <img src="docs/assets/iphone-inbox.png" alt="Slipway inbox with four Havn previews" width="210" /><br />
      <sub><strong>Inbox</strong><br />Find new builds and previews with unsent drafts.</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/assets/iphone-markup.png" alt="A price suggestion on the ferry ticket button" width="210" /><br />
      <sub><strong>Markup</strong><br />Tap a button or SVG element and say what should change.</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/assets/iphone-notes.png" alt="Review notes with outlined screenshots" width="210" /><br />
      <sub><strong>Notes</strong><br />Send the selector, viewport and screenshot with each note.</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/assets/iphone-yaynay.png" alt="Two illustrated posters for the last ferry" width="210" /><br />
      <sub><strong>Yay/Nay</strong><br />Compare two directions or vote on one idea at a time.</sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="docs/assets/ipad-inspector.png" alt="Slipway on iPad with three-column split view and side-by-side Notes inspector" width="760" /><br />
  <sub><strong>iPad</strong> · Review the live preview and your draft notes side by side.</sub>
</p>

---

## Quick start

### 1. Install the CLI

```bash
npm install -g @self-deprecated/slipway
# or run without installing globally:
npx @self-deprecated/slipway --help
```

> Requires **Node ≥ 20** for the CLI (`Node ≥ 24` and `tar` if self-hosting `slipway serve`). Zero runtime npm dependencies.

### 2. Sign in

**Slipway Cloud** (browser login — works anywhere over HTTPS):

```bash
slipway login
```

**Self-hosted server** (on your own tailnet):

```bash
slipway login https://slip.example.com
slipway doctor
```

### 3. Deploy a preview

From any project directory (after building with `npm run build`, `pnpm build`, etc.):

```bash
slipway deploy -m "Tightened the pricing cards — check mobile spacing" --look-at /pricing
```

Slipway automatically detects common build outputs:

- **Static sites:** `dist/`, `build/`, `out/`, `_site/`, `build/client/`, or a plain folder with `index.html` (with SPA fallback).
- **Server apps (self-hosted):** Next.js `output: "standalone"`, SvelteKit `adapter-node`, Nuxt `.output`, React Router v7, Astro `@astrojs/node`, or any `package.json` `start` script / `--start "<cmd>"`.
- **Branch previews:** `slipway deploy --preview` publishes `<app>--<branch>` with a 7-day TTL (`--ttl 2h`, `slipway pin <name>`).
- **Safe by default:** `.git`, `node_modules`, `.env*`, `*.pem`, `*.key`, and build caches are never uploaded (extend with `.slipwayignore`).

---

## Workflows

### Replies to coding sessions

The CLI defaults to Slipway Cloud. Use `slipway login` with the same account as the phone app. In a browser, [slipway.link/app](https://slipway.link/app) lists your previews and opens Yay/Nay and Copy. Any agent can collect replies with `slipway yaynay wait` or `slipway copy wait`.

For automatic replies, [install Switchyard and configure a local policy](docs/self-hosting.md#standalone-coding-sessions) on the machine running the agent. Enable only the agents and folders you want to receive follow-ups. Run the connector there in another terminal or as a user service.

```bash
slipway connect
```

Use `slipway sessions t3 --json` to find the exact session ID, then pass it to the review command.

```bash
slipway yaynay push --question "Use the shorter headline?" --thread 't3:<id>'
slipway copy new introduction --file intro.md --thread 'codex:<id>'
```

Cloudflare stores the reviews and issues opaque routing IDs. Session IDs stay on the submitting computer. The connector uses the same Slipway login as the submission and acknowledges each reply after Switchyard confirms delivery. An offline connector can catch up when restarted. Use `slipway connect --once` to check for pending replies once. Keep the same login for open reviews. An independent login has separate delivery routes.

### Visual markup & review notes

Review deploys on iPhone or iPad, tap any element (including SVG diagrams), dictate or type a note, and tap **Send updates**. Your agent pulls the structured notes and outlined screenshots right back into its loop:

```bash
slipway feedback my-app --wait --timeout 30m
# …agent inspects screenshots, applies edits, redeploys…
slipway feedback my-app done <note-id>...
```

### Yay/Nay — fast steering questions

When an agent needs a quick call (which thumbnail, which direction, whether a pitch is worth building), push a batch of cards instead of a wall of chat text:

```bash
slipway yaynay push --file cards.json
slipway yaynay push --question "Ship the dark theme?" --options "Now|Later" --channel app
slipway yaynay wait <batch> --timeout 30m --json
```

Supports pitches, 1–4 images, clips up to 60 s, live URL/app previews, multiple-choice options, visual side-by-side comparisons (`kind: "compare"`), voice replies, and like-rate stats (`slipway yaynay stats`).

### Copy — collaborative text editing

Select words to comment, leave inline instructions (`// …`) or edit directly. Tap a highlighted change to read the agent’s explanation or restore the original words.

```bash
slipway copy new launch-post --file post.md --title "Launch announcement" --platform linkedin
slipway copy wait launch-post --timeout 30m
slipway copy revise launch-post --file post.md --summary "Shorter hook" --reasons reasons.json
```

### Sharing & Live AR

- **Expiring share links (Slipway Cloud):** `slipway share my-app --ttl 7d` creates a view-only link for people outside your workspace.
- **AR Quick Look & Live AR:** Open `.usdz` models natively in Apple Quick Look straight from a preview, or place and arrange 3D boxes in your room using the native Live AR designer ([docs/live-ar.md](docs/live-ar.md)).

### Agent skill

Teach Claude Code, Codex, or any skill-aware coding agent how to deploy previews, collect feedback, push Yay/Nay cards, and iterate on Copy using the bundled skill at [`skill/slipway/SKILL.md`](skill/slipway/SKILL.md) (also shipped inside the `@self-deprecated/slipway` npm package).

---

## CLI reference

```text
slipway deploy [dir] [--name <name>] [-m "<message>"] [--look-at /path] [--preview] [--ttl 7d] [--start "<cmd>"]
slipway detect | list | info | open | qr | logs [-f] | releases | rollback [--with-data] | restart | rm
slipway feedback <name> [done <id>...] [--wait [--timeout 30m]] [--images <dir>]
slipway sessions <agent> [--json]
slipway connect [--once]
slipway yaynay push --file cards.json [--thread <id>] | wait <batch> | stats | list | rm <batch>
slipway copy new <id> --file post.md [--platform linkedin|x|plain] [--thread <id>] | revise <id> --file post.md | show | wait | list | rm
slipway share <name> [--ttl 7d] [--revoke <id>]
slipway pair | people [rm <id>]
slipway env <name> [set --file .env | unset KEY] | access <name> <who> | pin <name>
slipway token create|list|revoke | login [url] | doctor | serve | relay
```

Run `slipway help` for every command and flag. Most commands support `--json`.

---

## Self-hosting

Slipway's server (`slipway serve`) is completely open source, free, and has **zero runtime dependencies**. It runs on any Linux or macOS machine on your Tailscale tailnet and includes:

- On-demand Node server supervision with health checks, graceful handoff, crash back-off, and idle sleep
- Atomic releases with `slipway rollback` and automatic `$DATA_DIR` snapshots (`--with-data`, using SQLite's online backup API)
- Per-app secrets stored outside releases (`slipway env <name> set --file .env`)
- Optional `systemd` user-unit sandboxing on Linux (`SLIPWAY_SANDBOX=systemd`)
- Tailscale viewer identity (`SLIPWAY_OWNERS`, `slipway access`) and QR pairing with the iOS/iPadOS app (`slipway pair`)

```
phone ──tailnet──▶ TLS reverse proxy (Traefik, *.slip.example.com)
                        │
                        ▼
        slipway serve 127.0.0.1:4780 ── routes by Host
          ├─ static:  ~/.local/share/slipway/apps/<name>/current
          └─ process: sh -c "$start" on a free port ($PORT, $HOST, $DATA_DIR)
```

See **[docs/self-hosting.md](docs/self-hosting.md)** for the full Docker Compose + Traefik + Tailscale guide, and **[docs/adr](docs/adr)** for architectural design decisions.

---

## Repository layout

| Path | What's inside |
|---|---|
| [`src/`](src/) | CLI, self-hosted server, web Yay/Nay deck, web Copy editor, and push relay (TypeScript, zero runtime deps) |
| [`cloud/`](cloud/) | Slipway Cloud on Cloudflare Workers + Durable Objects + R2 (`slipway.link`) |
| [`ios/`](ios/) | Native SwiftUI universal iPhone & iPad app (XcodeGen) |
| [`skill/slipway/`](skill/slipway/) | Agent skill teaching AI coding agents the Slipway workflow |
| [`docs/`](docs/) | Self-hosting guide, Live AR notes, and ADRs |
| [`flake.nix`](flake.nix) / [`package.nix`](package.nix) | Nix flake for the CLI/server package and OCI container image |

## Local development

```bash
npm install
npm run check          # TypeScript typecheck + full test suite
npm run build          # Compile dist/ for npm distribution

# Run a local server and deploy a test site:
bin/slipway serve &
SLIPWAY_URL=http://127.0.0.1:4780 bin/slipway deploy some/dir --name demo   # → http://demo.localhost:4780
```

For Slipway Cloud (`cloud/`):

```bash
cd cloud
npm install
npm run typecheck && npm test
```

## License

MIT © 2026 Self-Deprecated ApS — see [LICENSE](LICENSE).
