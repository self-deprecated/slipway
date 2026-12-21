# 3. Notifications go through a relay that sees only ciphertext

Date: 2026-10-31. Status: accepted; the server sends through it (`SLIPWAY_PUSH_RELAY`).

## Context

Only the app's publisher can send it push notifications (the APNs key is Self Deprecated's).
Self-hosted servers can't hold that key, and people self-host precisely so that what their
agents build stays on their machines.

## Decision

`slipway relay`, run by Self Deprecated:

1. The app registers its APNs token with the relay (signed in with Clerk) and gets a random
   push id back; the same token keeps its id.
2. When pairing, the app gives the server that push id and a fresh AES-256-GCM key.
3. The server encrypts the notification (title, body, app, release, page, and the icon's badge:
   its unanswered Yay/Nay cards) for each device and
   posts the ciphertext with the push id to the relay.
4. The relay forwards it to APNs under a generic "Something new to look at" alert with
   `mutable-content`, and the app's notification service extension decrypts and shows it.

The relay rate-limits per device (120 an hour), keeps at most 10 devices per person, forgets
tokens APNs reports gone (and tells the server to forget the push id), and is where membership
is checked (ADR 1): with `SLIPWAY_REQUIRE_MEMBERSHIP=1`, registering needs a session token whose
`plan` claim is `member` (402 otherwise), and a registration lapses 30 days after the app last
renewed it (it renews daily while it's used), so notifications stop within a month of the
membership ending. A device that changes account gets a new push id, so servers the previous
account paired with lose it.

## Consequences

- The relay never learns what was deployed, and a server never learns APNs tokens. A leaked
  push id can't put words on the phone (ciphertext the app can't decrypt only shows the generic
  alert), but it can show that alert up to 120 times an hour until the app deletes and
re-registers its device (`DELETE /v1/devices/<push id>`, then register again for a new id).
- The app needs a notification service extension; without it the generic alert shows.
- Servers need outbound HTTPS to the relay.
