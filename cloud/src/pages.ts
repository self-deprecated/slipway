const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function shell(title: string, body: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; --bg: #0e1015; --card: #171a22; --text: #f2f4f8; --muted: #98a2b3; --accent: #5b8cff; --line: #ffffff1a; }
  @media (prefers-color-scheme: light) { :root { --bg: #f6f7fb; --card: #ffffff; --text: #101828; --muted: #475467; --accent: #2563eb; --line: #00000014; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); min-height: 100dvh; display: flex; flex-direction: column; }
  main { width: 100%; max-width: 680px; margin: 48px auto; padding: 0 20px; display: grid; gap: 20px; }
  h1 { margin: 0; font-size: 32px; letter-spacing: -0.025em; }
  h2 { margin: 0 0 8px; font-size: 18px; }
  p, li { color: var(--muted); line-height: 1.6; margin: 0; }
  ul { margin: 8px 0 0; padding-left: 20px; display: grid; gap: 6px; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 20px; display: grid; gap: 12px; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  pre { margin: 0; padding: 14px; border-radius: 10px; background: color-mix(in srgb, var(--bg) 70%, var(--card)); overflow-x: auto; font-size: 13px; color: var(--text); }
  button { font: inherit; font-weight: 600; border: 0; border-radius: 10px; padding: 11px 16px; background: var(--accent); color: #fff; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  footer { margin-top: auto; padding: 24px 20px; text-align: center; font-size: 13px; color: var(--muted); display: flex; gap: 16px; justify-content: center; }
</style>
</head>
<body>
<main>${body}</main>
<footer>
  <a href="https://slipway.link">Slipway</a>
  <a href="https://slipway.link/privacy">Privacy Policy</a>
  <a href="https://slipway.link/support">Support</a>
  <span>Self Deprecated ApS</span>
</footer>
</body>
</html>`;
}

export function landingPage(apiDomain: string) {
  return shell(
    "Slipway — Visual review & decisions for AI agents",
    `<h1>Slipway</h1>
    <p>Agents deploy mockups, comparisons, and quick steering questions. You inspect them on your phone, point and speak what should change, and send decisions straight back.</p>
    <div class="card">
      <h2>Quickstart</h2>
      <pre>slipway login
slipway deploy dist -m "Two hero layouts — which reads better?"
slipway feedback my-app --wait</pre>
      <p>Sign in with the same Self Deprecated account used in <strong>10 &amp; 2</strong>. Previews are private by default and isolated on <code>*.slipway.link</code>.</p>
    </div>
    <div class="card">
      <h2>Links</h2>
      <ul>
        <li>API &amp; Web Deck: <a href="https://${esc(apiDomain)}/yaynay">https://${esc(apiDomain)}/yaynay</a></li>
        <li>Self-hosting &amp; process apps: open-source Node server over Tailscale</li>
      </ul>
    </div>`,
  );
}

export function privacyPage() {
  return shell(
    "Slipway Privacy Policy",
    `<h1>Privacy Policy</h1>
    <p>Effective date: December 2026 · Publisher: Self Deprecated ApS</p>
    <div class="card">
      <h2>What we collect</h2>
      <ul>
        <li><strong>Account info:</strong> Your email address and user ID via Clerk (shared Self Deprecated authentication across Slipway and 10 &amp; 2).</li>
        <li><strong>Workspace content:</strong> Static web mockups, comparison cards, media, review notes, and screenshots you or your agents upload to your private workspace.</li>
        <li><strong>Push notifications:</strong> Your device's APNs token is stored on our push relay to deliver end-to-end encrypted alerts. Notification text is encrypted with a per-device key that never leaves your phone and workspace.</li>
        <li><strong>Voice input:</strong> Spoken replies and markup notes are transcribed using Apple's Speech framework. Audio is not stored by Slipway.</li>
      </ul>
    </div>
    <div class="card">
      <h2>Retention &amp; deletion</h2>
      <p>Hosted previews expire automatically after 14 days unless pinned. Completed Yay/Nay media is purged after 7 days and decision records after 90 days. You can permanently delete your account and all hosted workspace data at any time inside the Slipway iOS app under <strong>Settings → Delete account</strong>.</p>
    </div>
    <div class="card">
      <h2>Contact</h2>
      <p>Questions or data requests: <a href="mailto:support@selfdeprecated.ai">support@selfdeprecated.ai</a></p>
    </div>`,
  );
}

export function supportPage() {
  return shell(
    "Slipway Support",
    `<h1>Slipway Support</h1>
    <div class="card">
      <h2>Need help?</h2>
      <p>Email <a href="mailto:support@selfdeprecated.ai">support@selfdeprecated.ai</a> with your account email and what happened.</p>
    </div>
    <div class="card">
      <h2>Common tasks</h2>
      <ul>
        <li><strong>Connect your laptop:</strong> Run <code>slipway login</code> to sign in via your browser.</li>
        <li><strong>Self-hosted server:</strong> Open Settings → Servers → Add a server and scan your <code>slipway pair</code> QR code.</li>
        <li><strong>Delete account:</strong> Open Settings → Account → Delete account in the iOS app.</li>
      </ul>
    </div>`,
  );
}

/** Browser sign-in page for `slipway login` (Clerk Frontend API JS + approve endpoint). */
export function cliAuthPage(opts: { code: string; clerkPublishableKey: string; clerkIssuer: string; apiDomain: string }) {
  const fapi = opts.clerkIssuer.replace(/^https?:\/\//, "");
  return shell(
    "Sign in to Slipway CLI",
    `<h1>Authorize Slipway CLI</h1>
    <div class="card" id="box">
      <p>Code: <code>${esc(opts.code)}</code></p>
      <div id="status"><p>Loading sign-in…</p></div>
      <div id="clerk-mount"></div>
      <div id="actions" style="display:none">
        <button id="approve">Approve this machine</button>
      </div>
    </div>
    <script async crossorigin="anonymous" data-clerk-publishable-key="${esc(opts.clerkPublishableKey)}" src="https://${esc(fapi)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js"></script>
    <script>
      const code = ${JSON.stringify(opts.code)};
      window.addEventListener("load", async () => {
        const status = document.getElementById("status");
        const mount = document.getElementById("clerk-mount");
        const actions = document.getElementById("actions");
        try {
          await window.Clerk.load();
          if (!window.Clerk.user) {
            status.innerHTML = "<p>Sign in with your Self Deprecated account to authorize the CLI.</p>";
            window.Clerk.mountSignIn(mount, { forceRedirectUrl: location.href });
            return;
          }
          const email = window.Clerk.user.primaryEmailAddress?.emailAddress || window.Clerk.user.id;
          status.innerHTML = "<p>Signed in as <strong>" + email + "</strong>.</p>";
          actions.style.display = "block";
          document.getElementById("approve").onclick = async (e) => {
            e.target.disabled = true;
            e.target.textContent = "Authorizing…";
            try {
              const token = await window.Clerk.session.getToken();
              const res = await fetch("/api/cli-auth/approve", {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer " + token },
                body: JSON.stringify({ code }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || "Authorization failed");
              status.innerHTML = "<p><strong>Authorized!</strong> You can close this tab and return to your terminal.</p>";
              actions.style.display = "none";
            } catch (err) {
              status.innerHTML = "<p style='color:#f87171'>" + err.message + "</p>";
              e.target.disabled = false;
              e.target.textContent = "Approve this machine";
            }
          };
        } catch (err) {
          status.innerHTML = "<p style='color:#f87171'>Couldn't load Clerk: " + err.message + "</p>";
        }
      });
    </script>`,
  );
}

/** Browser auth redirect bridge for desktop users opening a private `*.slipway.link` preview directly. */
export function previewAuthPage(opts: { app: string; host: string; to: string; clerkPublishableKey: string; clerkIssuer: string }) {
  const fapi = opts.clerkIssuer.replace(/^https?:\/\//, "");
  return shell(
    `Sign in to view ${opts.app}`,
    `<h1>Opening ${esc(opts.app)}</h1>
    <div class="card">
      <div id="status"><p>Checking your Self Deprecated session…</p></div>
      <div id="clerk-mount"></div>
    </div>
    <script async crossorigin="anonymous" data-clerk-publishable-key="${esc(opts.clerkPublishableKey)}" src="https://${esc(fapi)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js"></script>
    <script>
      const app = ${JSON.stringify(opts.app)};
      const to = ${JSON.stringify(opts.to)};
      window.addEventListener("load", async () => {
        const status = document.getElementById("status");
        const mount = document.getElementById("clerk-mount");
        try {
          await window.Clerk.load();
          if (!window.Clerk.user) {
            status.innerHTML = "<p>Sign in with your Self Deprecated account to open this private preview.</p>";
            window.Clerk.mountSignIn(mount, { forceRedirectUrl: location.href });
            return;
          }
          const jwt = await window.Clerk.session.getToken();
          const res = await fetch("/api/apps/" + encodeURIComponent(app) + "/ticket", {
            method: "POST",
            headers: { authorization: "Bearer " + jwt },
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "You don't have access to this preview.");
          location.replace(data.url + "&to=" + encodeURIComponent(to));
        } catch (err) {
          status.innerHTML = "<p style='color:#f87171'>" + err.message + "</p>";
        }
      });
    </script>`,
  );
}
