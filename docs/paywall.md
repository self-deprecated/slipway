# The app's paywall

What the iPhone app sells and where it asks. The decision behind it is
[adr/0001-free-server-paid-app.md](adr/0001-free-server-paid-app.md).

- **What it sells:** the Self Deprecated membership, one purchase across Self Deprecated's apps,
  through RevenueCat's paywall for the "Self Deprecated" project's current offering (entitlement
  `member`). RevenueCat's app user ID is the Clerk user ID, so a membership bought in another
  Self Deprecated app is already there.
- **Free, always:** signing in, pairing, the inbox, opening deploys, releases, reading notes,
  and push notifications (Apple Guideline 4.10 prohibits monetizing push notifications).
- **v1.0 launch (Billing off):** `REVENUECAT_API_KEY` is empty in `ios/project.yml` and
  `REQUIRE_MEMBERSHIP=0` on the relay, so everything is free for the 10 & 2 hackathon launch.
- **When billing is enabled later:** gate hosted cloud quotas, longer retention/pinning,
  team workspaces, and advanced review tools rather than built-in OS capabilities. Tapping a
  gated feature opens the paywall; Settings has *Become a member* and *Restore purchases*. It
  never asks on launch, in the inbox, or from a notification.
