# 1. The server is free to self-host; the app is where the Self Deprecated membership pays

Date: 2026-10-31, revised 2026-11-05. Status: accepted.

## Context

Slipway's server is a small, dependency-free Node program anyone can run on their own machine.
What people get daily use out of is reviewing their agents' work on the phone: the inbox,
marking up elements, sending updates, notifications. Self Deprecated needs something to sell.

Self Deprecated sells one developer membership across its products: one sign-in and one payment.

## Decision

The server stays open source and free to self-host. The iPhone app, published by Self
Deprecated ApS (`ai.selfdeprecated.slipway`), signs in with the shared "Self Deprecated" Clerk
application (production at `clerk.selfdep.com`), so self-hosted servers check sign-ins against
that instance by default (`SLIPWAY_CLERK_ISSUER` overrides it, for a development build). The app
sells the membership as its own in-app purchase through RevenueCat (project "Self Deprecated",
entitlement `member`, app user ID = Clerk user ID).

| Free | Needs the membership |
|---|---|
| Signing in, pairing, the inbox, looking at deploys and their releases | Markup notes, push notifications, sharing, voice review |

Paid status reaches everything outside the app as the `plan` claim in the Clerk session token
(`member` means paid), so nothing but the app talks to RevenueCat. It's checked where Self
Deprecated is in control:

- **The app** reads the claim from its own session token and shows the paywall instead of
  markup mode; it registers for notifications only as a member.
- **The push relay** (ADR 3) refuses to register a device unless the token says `member`, and
  lets registrations lapse after 30 days unless the app renews them, which it does daily while
  in use. Registration is the one request where the relay sees the person's token; pushes come
  from servers, which hold no token.
- **Never the server**: whoever hosts it can change it, so a check there would only
  inconvenience honest users. Servers don't read the claim.

Billing is off until RevenueCat's keys exist, as in ScreenGate: a build without
`REVENUECAT_API_KEY` sells nothing and locks nothing, and the relay enforces membership only with
`SLIPWAY_REQUIRE_MEMBERSHIP=1`. Both are switched on together.

## Consequences

- The app must work with any server, not one built-in URL: servers are added by pairing (ADR 2).
- Notifications need a relay Self Deprecated runs (ADR 3).
- After a purchase the app waits for a session token that carries the plan (Self Deprecated
  sets it on the Clerk account from RevenueCat's event), up to half a minute.
- Sharing and voice review don't exist yet; each checks the claim in the app when it's built.
- Licensed under MIT for easy adoption and self-hosting.
