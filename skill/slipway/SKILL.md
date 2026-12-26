---
name: slipway
description: Publish a web app, mockup, demo or static build to Slipway (Slipway Cloud on *.slipway.link or a self-hosted Tailscale server) and hand back a private URL the user can open on their phone. Use when the user asks to "push it up", "deploy a preview", "give me a link" or "a preview URL", "put it on slip", or wants to see work on another device.
---

# Slipway

`slipway deploy` uploads a build to Slipway Cloud (`https://<app>--<ws>.slipway.link`, static sites and mockups) or a self-hosted Slipway server (static + Node server apps over Tailscale) and prints the URL. Previews are private by default (requiring sign-in on Slipway Cloud, or tailnet access when self-hosted), so unfinished work is fine. Secrets are not: never upload them. To share a Slipway Cloud preview externally, create an expiring view-only link with `slipway share <name>`.

## Deploy in four steps

1. **Build** with the project's own tooling (`npm run build`, `pnpm build`, ...). Slipway never builds on the server.
2. **Deploy from the project root** (in a monorepo, the app's directory): `slipway deploy -m "what changed"`. It finds the build output, checking top to bottom (`slipway detect` shows what it would do):

   | Found | Deployed as |
   |---|---|
   | Next with `output: "standalone"` in `next.config` | server: `node server.js` |
   | SvelteKit with `@sveltejs/adapter-node` (`build/index.js`) | server: `node build` |
   | Nuxt (`.output/server/index.mjs`) | server |
   | React Router v7 (`build/server/index.js`) | server: `react-router-serve` |
   | Astro with `@astrojs/node` in `mode: "standalone"` (not middleware) | server |
   | an `index.html` and no `package.json`, `Gemfile` or `_config.yml` (a build output passed directly: `slipway deploy dist`) | static site, as it is (its own `build/` or `out/` page folders are just pages) |
   | `dist/`, `build/`, `out/`, `_site/` or `build/client/` with an `index.html` | static site, unknown paths fall back to `index.html` (client-side routers work) |
   | an `index.html` in the directory (e.g. a plain `package.json` project) | static site |
   | a `start` script in package.json | server: `npm start` |

   If it says `no recognised build output`, run the build and deploy again. A directory with none of these is uploaded whole as a static site, so never deploy the root of a project without a web build: deploy the directory that holds its `index.html`, or pass `--start`.

   SvelteKit's default `adapter-auto` produces nothing runnable: switch to `adapter-node` (or `adapter-static` with `fallback: "index.html"`). A single `index.html` with inline CSS/JS is a fine quick mockup: `slipway deploy path/to/dir`.
3. **Check it** before reporting: `curl -fsS -o /dev/null -w '%{http_code}\n' <url>` should print 200 (3xx is fine for apps that redirect to a login). If the host does not resolve, this machine is not on the tailnet: report the URL anyway instead of redeploying.
4. **Report** the URL first, then what you checked and anything that expires.

`-m` is what the user reads in the notification and in the Slipway iPhone app: say what to look at and judge, not what you did ("Two layouts for the settings page: which reads better?"). `--look-at /settings` opens that page instead of the home page.

## The user's review notes

The user reviews deploys in the Slipway iPhone app: they tap elements of the page (or diagram) and write what should change. Notes stay with them until they send them. When they say they've given their updates (or ask you to pick up their notes):

```bash
slipway feedback my-app          # sent notes: page, element selector and text, what to change, screenshot paths
slipway feedback my-app --json   # the same with each element's rect, the viewport and the release
```

If the user asked you to wait for their review, deploy, then run `slipway feedback my-app --wait --timeout 2h` in the background: it returns as soon as they send their notes (exit 1 if the timeout passes first).

Look at each screenshot (the element is outlined), make the changes, deploy again, then mark the ones you handled with the `slipway feedback my-app done <id>...` line it printed (notes sent meanwhile stay for your next read). Notes are requests, not orders: if one is unclear or conflicts with another, ask the user.

## Yay/Nay: quick steering questions

When you need the user to steer (pick a direction, say whether a pitch or a clip is worth more work), not to review everything, put **Yay/Nay cards** on their phone. They swipe each one yay, nay or maybe (or tap an option), and the answers come back to you.

For both Yay/Nay and Copy, pass your own session to `--thread` when you know it. Use a T3 thread id directly. On Cloud, automatic delivery requires `slipway connect` running on the submitting computer with the same login. Self-hosted servers handle delivery themselves. For a standalone agent, use its exact prefixed id, such as `codex:<id>` or `claude:<id>`. On the agent machine, `slipway sessions <agent> --json` lists visible sessions for `claude`, `codex`, `copilot`, `gemini`, `cursor`, `opencode`, `pi`, `antigravity`, `vscode` or `t3`. Never guess by title or recency. When delivery is unconfigured or you cannot identify your own session, omit `--thread` and use the matching `wait` command below.

Write `cards.json`, an array of cards, then push it for review.

```json
[
  {
    "batch": "ss-pitches-2026-11-26",
    "channel": "still-supported",
    "stage": "pitch",
    "question": "Worth a storyboard?",
    "kind": "pitch",
    "title": "Cats run a bank",
    "hook": "The vault is a litter box.",
    "details": "Longer notes, shown collapsed",
    "media": ["frames/cats.jpg"],
    "ref": "c7"
  },
  {"batch": "ss-pitches-2026-11-26", "channel": "still-supported", "stage": "decision", "kind": "choice",
   "question": "Which thumbnail?", "options": [{"id": "a", "label": "Red"}, {"id": "b", "label": "Blue"}]}
]
```

```bash
slipway yaynay push --file cards.json --thread <session id>   # --json lists each card's id and ref
slipway yaynay push --question "Ship the dark theme?" --options "Now|Later" --channel app --thread <id>   # one card
```

- One question per card, at most 140 characters, that can be answered in a second or two. Steering, not final approval: never "review this 10-minute video for all issues".
- `kind` is `pitch`, `media`, `url`, `choice`, `compare` or `text`; `stage` is `decision`, `pitch`, `storyboard`, `clip` or `preview`. `media` paths are relative to the JSON file: 1-4 images (JPEG, PNG, GIF, WebP), or one MP4/MOV video of at most 60 seconds. `url` (or `app` + optional `path` for an in-app preview) is for `kind: "url"`. For `kind: "compare"`, each option in `options` can include `description`, `media` (1-4 images), `url`, or `app`/`path` so the user can compare options visually, tap into any option full-screen, and pick a winner right from Yay/Nay. Optional `reasons` customizes nay reason chips. `ref` is your own id for the card (at most 64 characters), echoed back with its answer. A card's own `thread` overrides `--thread`.
- The user gets one notification per batch. Each answer is saved at once; this thread then gets one Markdown summary per batch (each line: verdict, card id, ref, title, the nay reason and note) when the batch is finished, or after about 20 seconds without a new answer (they can also tap "Send now"). A busy T3 thread usually gets it as its next turn. Persistent Astra gets it as input to the current turn when T3 can deliver it without interrupting work. If you `wait` for the batch and get its answers, the thread doesn't get them again. If T3 is down, the summary is retried until it arrives.
- An **UNCLEAR** answer means the user didn't understand the card. Don't treat it as a nay: rewrite the question plainly (what is being decided, in everyday words, no internal jargon) and push it again as a new card.
- A **REPLY** is the user's own answer in words (typed or dictated), in place of the options: read it as their answer to the question.
- Without a session id, wait for the answers instead: `slipway yaynay wait <batch> --timeout 2h --json` (in the background) returns when the batch is answered, or when the user pauses for about 20 seconds with new answers (`finished` is then false; wait again for the rest); each verdict has `id`, `ref`, `verdict` (`yay`, `nay`, `maybe` for skipped, `unclear`, `reply`, or the chosen option's id), `reason` and `note`. It exits 1 if the timeout passes first.
- `slipway yaynay stats [--channel <c>]` shows the like rate, yay / (yay + nay), per channel and stage, and the most common nay reasons. `slipway yaynay list` shows batches; `slipway yaynay rm <batch>` removes one (only remove your own).
- Slipway only carries the questions and answers. How much to generate, and what to do with a nay, is up to you and your harness.

## Copy: writing text with the user

When you're writing copy with the user (a post, an announcement, a paragraph for a page), don't iterate on it in chat. Put it on their **Copy page**: they mark the text up where it stands (comments on words, instructions typed into the text, notes on the whole thing, and their own edits), and each revision you send plays in on the same page, with struck words fading out and new ones fading in.

```bash
slipway copy new hackathon-linkedin --file post.md --title "Hackathon announcement" --platform linkedin --thread <session id> [--author "Their Name"] [--image teaser.jpg | --video teaser.mp4] [--summary "first go"]
slipway copy revise hackathon-linkedin --file post.md --summary "Shorter, with the rule up front" --reasons reasons.json
```

- `--platform` is `linkedin`, `x` or `plain`: the page shows the text as that platform would, with its limits (LinkedIn's “…see more” fold after about 210 characters, X's 280). Media: 1-4 images or one video, shown under the text.
- Their markup reaches this thread as one round once they pause for about 20 seconds (or press Send now): the comments with the words they're on, the notes, their own edits (keep those as they wrote them), and the text with each instruction in place as `⟦…⟧`. Answer with `slipway copy revise`: always the whole text, with every `⟦…⟧` written in and none left behind. The text is locked for them until your revision arrives.
- `reasons.json` is `[{"quote": "words of your new text, or of what you cut", "why": "a short reason"}]`. Each reason shows on the change it matches when they tap it; that's where your reasoning goes, not in chat.
- When they approve, the thread gets the final text. Publish or schedule it as planned; if they reopen it, it isn't final any more.
- Without a thread id, collect their markup with `slipway copy wait <id> --timeout 2h` (in the background). `slipway copy show <id>` prints the newest text and what waits for you, leaving it for `wait`; `slipway copy list` and `slipway copy rm <id>` (only your own) as usual.

## Names

- The app name comes from `--name`, else `"name"` in the deployed directory's `slipway.json`, else the directory's name (its parent's for `dist`, `build`, `out`, `public`, `_site`), lowercased with other characters turned into `-`. Add `{"name": "<project>"}` to `slipway.json` so every deploy (yours, other agents') updates the same app.
- Redeploying a name replaces that app. Never deploy over another project's app.
- Not on the main branch, or trying something out? `slipway deploy --preview` deploys as `<name>--<branch>` (in jj, the nearest bookmark) and removes it after 7 days (`--ttl 2h` for any other lifetime; `slipway pin <name>` keeps it).

## Server apps

Slipway runs the start command with:

| Variable | Meaning |
|---|---|
| `PORT` | listen on exactly this port |
| `HOST` | `127.0.0.1`; bind to it |
| `DATA_DIR` | persistent directory that survives redeploys: put SQLite files and uploads here, nowhere else |
| `Tailscale-User-Login` header | the viewer's tailnet login on each request, when known; use it instead of building a login |

- To run something other than the detected build, commit a `slipway.json` such as `{"name": "api", "start": "node server.js"}` (or pass `--start "node server.js"`): the directory is then uploaded as it is.
- Other `slipway.json` settings: `"healthPath": "/healthz"` (checked before a new release replaces the old one; the default is `/`, and anything below 500 passes), `"idleMinutes": 30` (stop when unused; restarted on the next request), `"allowUnixSockets": true` (needed for `child_process.fork` IPC).
- If `package.json` has `dependencies`, the server installs them (`npm ci --omit=dev` with a lockfile). `node_modules` is never uploaded, except inside a Next standalone build.
- A deploy or rollback returns once the new release is live. If requests were still open on the old one, its process finishes them in the background (up to 30 seconds, plus 15 to shut down) and can still write to `DATA_DIR`: the CLI then says so, and `--json` has a `finishing` object with the old `release` and its open `requests`. Before touching `DATA_DIR` yourself, run `slipway restart <name>`, which returns when no old process is left. Another deploy or a rollback cuts event streams and requests that have gone quiet instead of waiting for them.
- A new release that does not start (or fails its health check) is rejected with its log, and the previous release keeps serving. Read the log, fix, redeploy.
- The app may run sandboxed: it can read its own files and write only `DATA_DIR` and `/tmp` (`HOME` is `/tmp`), sees only its own environment variables, and cannot use unix sockets unless allowed.

## Secrets

Never upload `.env` files (Slipway skips `.env`, `.env.*`, `*.pem` and `*.key`; list more in `.slipwayignore`). Set them on the server instead, preferably from a file so the values stay out of shell history:

```bash
slipway env my-app set --file .env.production
slipway env my-app                      # names only; values are never shown
slipway env my-app unset OLD_KEY
```

The app restarts with them on its next request. Values a build bakes in (`VITE_*`, `NEXT_PUBLIC_*`) are read when you build, locally: set them in your shell for the build, not with `slipway env`.

## When something is wrong

```bash
slipway logs my-app -n 100    # process output; -f to follow
slipway info my-app           # status, access, expiry, releases
slipway releases my-app       # newest first, with commit, agent and message
slipway rollback my-app       # the previous release goes live again (--with-data also restores DATA_DIR)
slipway restart my-app        # also clears a crash back-off
```

An app that crashes three times in a minute answers 503 (with its log) and is only retried after a back-off that grows from 5 seconds to 5 minutes. Redeploying a fix, `slipway restart`, or setting a missing secret with `slipway env ... set` clears the back-off at once.

## Other commands

```bash
slipway list                      # apps, status and URLs
slipway share my-app --ttl 7d     # create an expiring view-only share link (Slipway Cloud)
slipway access my-app owners      # only the user; a@github,b@github to share; tailnet for everyone
slipway rm my-app                 # deletes the app AND its DATA_DIR: ask the user first
slipway doctor                    # on another machine: server reachable, token valid
```

Working from another machine, install the CLI with `npm i -g @self-deprecated/slipway` (or run via `npx @self-deprecated/slipway`), then the user runs `slipway login` (Slipway Cloud browser flow) or `slipway login <url>` (self-hosted token) once; don't handle their tokens yourself.
