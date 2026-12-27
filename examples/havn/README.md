# Havn

A fictional ferry operator is adding a late sailing from Hven. Review the booking page, choose a poster for the pier, and edit the announcement. The site works offline. It cannot issue tickets, save passenger details, or send notifications.

Open [the booking page](site/index.html) locally to explore the site. To try the review on a phone, run these commands from the repository root with the [Slipway CLI](../../README.md#quick-start) signed in. They create real previews and review items in the selected workspace.

## Review a crossing

```sh
slipway deploy examples/havn/site --name island-ferry --ttl 7d \
  -m "Can you check the new ticket flow on your phone?"
slipway feedback island-ferry --wait --timeout 30m
```

Open **Island Ferry**, turn on **Markup** and tap **Choose tickets**. Ask for the total on the button and save the draft. Tap the illustration and suggest switching to the night crossing after sunset. Open **Notes** and send both updates. The waiting command receives the text, selectors, viewport and screenshots.

To review a particular screen, add `--look-at /pass.html`, `--look-at /alerts.html` or `--look-at /map.html` to the deploy. The map has a selectable SVG marker for the ferry stop.

## Choose a poster

| Golden hour | After dark |
| --- | --- |
| ![Sunset poster with the last departure](art/golden-hour.webp) | ![Moonlit poster with 23:00 in large type](art/after-dark.webp) |

```sh
slipway yaynay push --file examples/havn/cards.json
slipway yaynay wait havn-posters --timeout 30m --json
```

In **Yay/Nay**, tap either design to inspect it. Pick a poster and answer the follow-up about the boarding pass.

## Edit the post

```sh
slipway copy new night-sailings --file examples/havn/post.md \
  --title "Late sailings" --author "Havn Ferries" --platform linkedin \
  --image examples/havn/site/crossing.webp
slipway copy wait night-sailings --timeout 30m
```

Select the opening words in **Copy**, leave a comment, and ask for a reason to take the later boat. After the feedback arrives, send the revision.

```sh
slipway copy revise night-sailings --file examples/havn/revised.md \
  --summary "Lead with the sunset and the new time" --reasons examples/havn/reasons.json
```

Tap the highlighted words to see why they changed. Approval returns the final post to the agent. Publishing remains a separate step.

## Maintaining the example

The iOS UI tests deploy this directory to an isolated server. New Slipway Cloud workspaces start with the site and the first comparison from [cards.json](cards.json). Run `node cloud/scripts/gen-assets.mjs` after editing the site, posters or comparison, then run `npm test --prefix cloud`.

### Rebuild the screenshots

Capture the running app with a test workspace, using portrait PNGs from an iPhone 17 Pro Max (1320 × 2868) and a 13-inch iPad Pro (2064 × 2752). Save each set in `ios/build/screenshots/raw/iphone` or `ios/build/screenshots/raw/ipad`.

| Filename | What to capture |
| --- | --- |
| `markup.png` | On iPhone, select **Choose tickets**, type the note and dismiss the keyboard. On iPad, show both saved drafts in the Notes inspector beside the page. |
| `compare.png` | Both posters in Yay/Nay. Hide the iPad sidebar for the full-width comparison. |
| `preview.png` | The booking page with Markup active. |
| `notes.png` | On iPhone, both drafts in Notes. On iPad, the island map with the ferry marker selected and a note about bike returns. |
| `decision.png` | The boarding pass after choosing a poster. |
| `copy.png` | The revised post after tapping **Stay for the sunset**. |
| `inbox.png` | The four previews, including draft and unread counts. |

From the repository root, render and package both sets locally.

```sh
uv run scripts/frame-screenshots.py ios/build/screenshots --archives ios/build
```

The framed RGB PNGs go into `ios/build/screenshots/store`. The two ZIP files contain numbered RGB PNGs with and without the frames. Add `--tour` to refresh the smaller README and website images and rebuild the Worker’s asset bundle. The script leaves the original captures untouched.
