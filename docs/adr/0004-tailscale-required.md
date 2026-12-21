# 4. Self-hosting requires Tailscale, for now

Date: 2026-10-31. Status: accepted.

## Context

Slipway's privacy is the tailnet: apps are only reachable from it, and who is viewing comes from
`tailscale whois` on the viewer's address. A server on the open internet would need its own
login in front of every app, including inside the iPhone app's web view.

## Decision

Self-hosted Slipway runs on a tailnet machine, reached only over Tailscale, as Lattice's does.
The iPhone app talks to it over the tailnet too.

## Consequences

- Simple and private by default; viewers need Tailscale on their devices.
- Supporting servers outside a tailnet means app-page sessions (a cookie for people signed in to
  the app) and is deferred until someone needs it.
