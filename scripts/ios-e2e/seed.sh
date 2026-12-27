#!/usr/bin/env bash
# The preview, both poster options and the post are real CLI inputs. The caller supplies an isolated server.
set -euo pipefail

case "${SLIPWAY_URL:-}" in
  http://127.0.0.1:*|http://\[::1\]:*) ;;
  *) echo "Use scripts/ios-e2e.sh to seed an isolated test server." >&2; exit 1 ;;
esac
: "${SLIPWAY_HOME:?An isolated test home is required}"

slipway() { node src/cli.ts "$@"; }

slipway deploy examples/havn/site --name sailing-alerts --look-at /alerts.html --agent "Cursor" \
  -m "Should the last ferry reminder be on by default?"
slipway deploy examples/havn/site --name island-map --look-at /map.html --agent "Claude Code" \
  -m "Check the bike route and the ferry stop on the new map."
slipway deploy examples/havn/site --name harbor-pass --look-at /pass.html --agent "Codex" \
  -m "Boarding time now sits above the barcode." --ttl 7d
slipway deploy examples/havn/site --name island-ferry --agent "Claude Code" \
  -m "Can you check the new ticket flow on your phone?"

slipway yaynay push --file examples/havn/cards.json
slipway copy new night-sailings --file examples/havn/post.md --title "Late sailings" \
  --platform linkedin --author "Havn Ferries" --image examples/havn/site/crossing.webp
