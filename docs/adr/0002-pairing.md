# 2. The app is paired with a server by a one-time code

Date: 2026-10-31. Status: accepted.

## Context

People sign in to the app with Self Deprecated's Clerk instance. A self-hosted server has to
decide which of those people may use it, without its operator setting up Clerk or copying user
ids around.

## Decision

`slipway pair` (owner token) shows a QR code of `slipway://pair?server=…&code=…` and the
8-character code. Scanning it with the iPhone's camera opens the app, which sends the code with
its Clerk session token to `POST /api/pair`; the server verifies the token against the Clerk
instance's published keys and records that Clerk user as an owner in `people.json`. Codes are
single use, last 10 minutes and live only in memory. Each person gets 10 wrong guesses per 10
minutes (then 429), so guessing a code is hopeless and nobody can disturb anyone else's pairing. `slipway people` lists and removes people (and their devices).

People can read, review and pin apps; deploying, removing and changing apps stays with Slipway
tokens.

## Consequences

- No Clerk configuration on the server beyond the issuer, which will default to the app's.
- One app can hold several servers, and sharing a server is pairing someone else.
- Replaced the `SLIPWAY_CLERK_OWNERS` list.
