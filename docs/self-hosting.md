# Self-hosting Slipway

Slipway runs on one machine on your tailnet. Agents deploy to it, and you (and whoever you share
with) open the apps from any device on the tailnet, or review them in the Slipway iPhone app.

## What you need

- A Linux machine on your **tailnet** that stays on. Slipway is reached only over Tailscale;
  nothing listens on the internet.
- A **domain** whose DNS you can edit through an API (these steps use Cloudflare), for the
  wildcard certificate and the per-app hostnames: `<app>.slip.example.com`.
- **Docker or Podman**, or Node 24 and `tar` to run it from a checkout.
- Optionally, `systemd` user units, so apps run sandboxed (`SLIPWAY_SANDBOX=systemd`; Linux).

## 1. DNS

Point `slip.example.com` and `*.slip.example.com` (A records, not proxied) at the machine's
tailnet address (`tailscale ip -4`). The records are public but the address only works on your
tailnet. Create a Cloudflare API token for the zone with *Zone → DNS → Edit* and *Zone → Zone →
Read* (the certificate client looks the zone up).

## 2. Run Slipway and a TLS proxy

`compose.yaml`, next to a `traefik.yml` (below) and a `.env` holding `CF_DNS_API_TOKEN`,
`SLIPWAY_PROXY_SECRET` (any long random string: `openssl rand -hex 32`) and `TAILNET_IP`:

```yaml
services:
  slipway:
    image: slipway:0.1.0 # nix build github:self-deprecated/slipway#image && docker load < result
    network_mode: host # listens on the host's 127.0.0.1:4780, behind Traefik
    restart: unless-stopped
    environment:
      SLIPWAY_DOMAIN: slip.example.com
      SLIPWAY_URL: http://127.0.0.1:4780
      SLIPWAY_PROXY_SECRET: ${SLIPWAY_PROXY_SECRET}
      SLIPWAY_OWNERS: you@github # tailnet logins that see the dashboard and every app
    volumes:
      - slipway:/data
      - /var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock # tailscale whois
  traefik:
    image: traefik:v3
    network_mode: host
    restart: unless-stopped
    command:
      - --entrypoints.websecure.address=${TAILNET_IP}:443
      - --providers.file.filename=/etc/traefik/dynamic.yml
      - --certificatesresolvers.le.acme.email=you@example.com
      - --certificatesresolvers.le.acme.storage=/certs/acme.json
      - --certificatesresolvers.le.acme.dnschallenge.provider=cloudflare
    environment:
      CF_DNS_API_TOKEN: ${CF_DNS_API_TOKEN}
      SLIPWAY_PROXY_SECRET: ${SLIPWAY_PROXY_SECRET}
    volumes:
      - ./traefik.yml:/etc/traefik/dynamic.yml:ro
      - certs:/certs
volumes:
  slipway:
  certs:
```

`traefik.yml` sends every hostname to Slipway with the proxy secret, which is how Slipway knows
`X-Forwarded-For` is the viewer's real tailnet address:

```yaml
http:
  routers:
    slipway:
      rule: HostRegexp(`^(.+\.)?slip\.example\.com$`)
      entryPoints: [websecure]
      service: slipway
      middlewares: [proxy-secret]
      tls:
        certResolver: le
        domains: [{ main: slip.example.com, sans: ["*.slip.example.com"] }]
  middlewares:
    proxy-secret:
      headers:
        customRequestHeaders:
          X-Slipway-Proxy: '{{ env "SLIPWAY_PROXY_SECRET" }}'
  services:
    slipway:
      loadBalancer:
        servers: [{ url: "http://127.0.0.1:4780" }]
```

Without a container: `npm install -g @self-deprecated/slipway` (or `git clone`), then
`SLIPWAY_DOMAIN=… slipway serve` under your service manager (requires Node 24+ and `tar`).

To deliver Copy feedback and Yay/Nay answers with `--thread`, run Slipway as the same user
as T3 Code on the same host. Slipway looks for `t3-running` on the server's `PATH` to select
the CLI matching the running server after an upgrade. If that helper is absent, it uses `t3`.
Set `SLIPWAY_T3_BIN` on the server to choose a specific executable.

## 3. Deploy from your machines

For local administration, set `SLIPWAY_URL=http://127.0.0.1:4780` on the server as in the Compose example. Only this loopback address uses the local owner token file. On the server, `docker compose exec slipway slipway token create laptop` prints a token. On
each machine that deploys (where your agents run):

```bash
slipway login https://slip.example.com   # paste the token
slipway doctor
```

Install the agent skill (`skill/slipway/SKILL.md`) where your agents look for skills.

## 4. The iPhone app

The app signs in with a Self Deprecated account, which servers check by default (nothing to
set). Run `slipway pair` on the server and scan the code with the iPhone's camera. Pairing and
the inbox are free; markup notes and notifications need a Self Deprecated membership, bought in
the app. For notifications, set
`SLIPWAY_PUSH_RELAY` to the app's relay (published with the app): each deploy's notification is
encrypted for every paired device and only the phone can read it
([adr/0003-push-relay.md](adr/0003-push-relay.md)). `SLIPWAY_NOTIFY_URL` (ntfy) works too.

## Data snapshots

Each deploy and rollback first copies the app's `$DATA_DIR` to `apps/<name>/snapshots/<release>`,
which `slipway rollback --with-data` restores. On ext4, a file of 128 KB or more that hasn't changed
since the last snapshot is shared with it (a hard link) instead of copied again. Shared files are
read-only, and their own permissions are put back when they are restored. After the deploy, Slipway
compares them with the app's files in the background, and logs and replaces any that differ.

To make every snapshot a full copy, set `SLIPWAY_SNAPSHOT_LINKS=off` and restart `slipway serve`.
Snapshots that already share files still restore as usual, and go away with their releases.

Before going back to a Slipway version without this, note that it restores shared files read-only:
run `chmod -R u+w` on the app's `data` directory after such a restore.

## Security notes

- In the container, apps run unsandboxed as the container's user (uid 1000, not root). They can
  read everything in `/data`: the owner token (the whole API, pairing included), the other apps'
  data and secrets, and the registered devices; and the proxy secret, and whatever the mounted
  tailscaled socket tells any unprivileged local process (who's who on the tailnet). That suits apps your own agents
  build. For code you trust less, run Slipway from a checkout on the host with
  `SLIPWAY_SANDBOX=systemd`, which hides the secret, the socket and the rest of the machine.
- Only Traefik may know `SLIPWAY_PROXY_SECRET`. Anything that can send it can claim to be any
  tailnet viewer.
- `SLIPWAY_OWNERS` turns identity checks on; without it every app is open to your whole tailnet.

## Standalone coding sessions

Slipway Cloud uses `slipway connect` on your computer. A self-hosted server handles delivery itself.
Both can send Copy and Yay/Nay replies to Claude Code, Codex, Copilot CLI, GitHub Copilot in VS Code,
Gemini CLI, Antigravity CLI, Cursor, Grok Build, OpenCode, Pi and T3 Code. This is optional.
Without it, omit `--thread` and use `slipway copy wait` or `slipway yaynay wait` from any agent.

The quickest way is to ask your coding agent. It asks which agents and projects to allow before it changes anything:

```text
Set up Switchyard for Slipway on this computer. Follow the instructions at
https://raw.githubusercontent.com/self-deprecated/switchyard/main/docs/agent-setup.md
Ask me which agents and projects to allow before you change anything.
```

Or do it yourself:

1. Install [Switchyard](https://github.com/self-deprecated/switchyard) with Node 22.13 or newer, as the user who runs the coding tools:

   ```sh
   npm install -g @self-deprecated/switchyard
   ```

2. For Copilot CLI, Cursor, Pi or OpenCode 1, add the extension that lets open sessions take messages, then restart the agent.
   Antigravity on Linux needs [a setting](https://github.com/self-deprecated/switchyard/blob/main/docs/agents.md) instead. The other agents need nothing.

   ```sh
   switchyard install cursor     # or copilot, pi, opencode
   ```

3. Run the connector or server as that same user. Make `switchyard` and the agent CLIs available on its `PATH`, or set
   `SLIPWAY_AGENT_BIN` to the full path of `switchyard`.
4. Create `~/.config/slipway/agents.json` (or set `SLIPWAY_AGENT_POLICY` to its path). This
   example allows follow-ups in two agents for a single project. Replace the path with yours.

```json
{
  "agents": { "claude": true, "codex": true },
  "projects": ["/home/me/projects/studio"],
  "actions": ["follow_up"],
  "maxRuntimeMode": "approval-required"
}
```

Only enable this for trusted Slipway users and tokens. On self-hosted servers a token
can choose the destination. On Cloud the submitting CLI binds the destination locally. The adapter checks visibility and permissions on each send. It
keeps receipts and review text locally under the local Slipway data directory in `adapters/`.
It does not pair with 10 & 2, and installs no extension by itself. Managed 10 & 2 installations are excluded.

Run discovery on the **agent machine** with the same environment as the service. It lists
local sessions and never exposes them through the Slipway API. Use the exact ID of the
session that requested the review, including the prefix.

```sh
slipway sessions codex --json
slipway copy new studio --file draft.md --thread 'codex:<session-id>'
slipway yaynay push --question "Use this photo?" --thread 'claude:<session-id>'
```

On Cloud, plain T3 IDs and `t3:<id>` both use Switchyard. On self-hosted servers, a plain thread ID keeps Slipway’s existing queue handling, including Persistent Astra.
An explicit `t3:<id>` uses Switchyard instead, with the same project restrictions and
pending prompt checks as other agents. Enable `t3` in the policy to use this route.
`SLIPWAY_T3_BIN` overrides the T3 CLI for both routes. A failed send never switches routes.

The other prefixes are `copilot`, `vscode`, `gemini`, `antigravity`, `cursor` (Grok Build too), `opencode` and `pi`. A card's own
`thread` overrides the batch default. Every agent but Gemini CLI can take a reply in a session that's open.
[What each agent needs, and its limits](https://github.com/self-deprecated/switchyard/blob/main/docs/agents.md).
If a question or approval blocks delivery, resolve it in the agent. If the adapter cannot
confirm a send, check the session before submitting the feedback again. Retrying the
same operation checks its saved receipt and avoids repeating an uncertain send.
