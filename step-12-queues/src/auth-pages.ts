const PAGE_SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

/**
 * Serves the self-contained HTML sign-in / sign-up page at `/login` (also supports
 * returning to `/accept-invitation?id=...` via `?next=` when accepting an invite).
 */
export function renderLoginPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in — Stockroom Multi-Tenant Sales MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; padding: 16px; }
    .card { width: 100%; max-width: 410px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-sizing: border-box; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 6px; font-size: 1.25rem; }
    p.sub { margin: 0 0 18px; color: #94a3b8; font-size: 0.9rem; line-height: 1.4; }
    .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; background: #0f172a; padding: 4px; border-radius: 8px; margin-bottom: 16px; }
    .tabs button { border: 0; border-radius: 6px; padding: 8px; cursor: pointer; font-weight: 600; background: transparent; color: #94a3b8; }
    .tabs button.active { background: #2563eb; color: #ffffff; }
    label { display: block; font-size: 0.85rem; color: #cbd5e1; margin-bottom: 4px; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 12px; font-size: 0.95rem; }
    button.submit { width: 100%; padding: 11px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; margin-top: 4px; }
    button.submit:disabled { opacity: 0.6; cursor: wait; }
    .sso-box { margin-top: 14px; padding-top: 14px; border-top: 1px solid #334155; }
    .sso-btn { width: 100%; padding: 9px 12px; border: 1px solid #475569; border-radius: 8px; background: transparent; color: #e2e8f0; font-weight: 600; font-size: 0.88rem; cursor: pointer; }
    .sso-btn:hover { border-color: #94a3b8; color: #fff; }
    .msg { margin-top: 12px; padding: 10px; border-radius: 8px; font-size: 0.85rem; display: none; }
    .msg.err { display: block; background: rgba(239,68,68,0.15); border: 1px solid #ef4444; color: #fecaca; }
    .msg.ok { display: block; background: rgba(34,197,94,0.15); border: 1px solid #22c55e; color: #bbf7d0; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Stockroom Multi-Tenant Sales</h1>
    <p class="sub">Sign in or create an account to connect your MCP client. First sign-up creates your personal company on the shared tier as admin.</p>
    <div class="tabs">
      <button type="button" id="tabSignIn" class="active">Sign In</button>
      <button type="button" id="tabSignUp">Create Account</button>
    </div>
    <form id="authForm">
      <div id="nameWrap" style="display:none;">
        <label for="name">Full Name</label>
        <input id="name" name="name" type="text" autocomplete="name" maxlength="80" placeholder="Muhammad Huzaifa" />
      </div>
      <label for="email">Work Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required placeholder="you@company.com" />
      <label for="password">Password (min 8 characters)</label>
      <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required />
      <button type="submit" class="submit" id="submitBtn">Sign In &amp; Continue</button>
      <div id="msg" class="msg"></div>
    </form>
    <div class="sso-box">
      <button type="button" class="sso-btn" id="ssoBtn">Sign in with Company OIDC SSO</button>
    </div>
  </main>
  <script>
    const rawSearch = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";
    const parsedParams = new URLSearchParams(rawSearch);
    const nextPath = parsedParams.get("next") || "";
    const hasOAuthParams = Boolean(parsedParams.get("client_id") && parsedParams.get("sig"));

    let mode = "signin";
    const tabSignIn = document.getElementById("tabSignIn");
    const tabSignUp = document.getElementById("tabSignUp");
    const nameWrap = document.getElementById("nameWrap");
    const nameInput = document.getElementById("name");
    const submitBtn = document.getElementById("submitBtn");
    const ssoBtn = document.getElementById("ssoBtn");
    const msg = document.getElementById("msg");

    function setMode(next) {
      mode = next;
      const isUp = mode === "signup";
      tabSignIn.classList.toggle("active", !isUp);
      tabSignUp.classList.toggle("active", isUp);
      nameWrap.style.display = isUp ? "block" : "none";
      nameInput.required = isUp;
      submitBtn.textContent = isUp ? "Create Account & Continue" : "Sign In & Continue";
      msg.className = "msg";
      msg.textContent = "";
    }

    tabSignIn.addEventListener("click", () => setMode("signin"));
    tabSignUp.addEventListener("click", () => setMode("signup"));

    document.getElementById("authForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      submitBtn.disabled = true;
      msg.className = "msg";
      msg.textContent = "";

      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      const name = nameInput.value.trim();

      const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const payload = mode === "signup"
        ? { name, email, password }
        : { email, password };

      if (hasOAuthParams) {
        payload.oauth_query = rawSearch;
      }

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          msg.className = "msg err";
          msg.textContent = data.message || data.error_description || data.error || "Sign-in failed. Check your details and try again.";
          submitBtn.disabled = false;
          return;
        }
        if (nextPath && nextPath.startsWith("/") && !nextPath.startsWith("//")) {
          window.location.assign(nextPath);
          return;
        }
        if (data.url) {
          window.location.assign(data.url);
          return;
        }
        if (hasOAuthParams) {
          window.location.assign("/api/auth/oauth2/authorize?" + rawSearch);
          return;
        }
        msg.className = "msg ok";
        msg.textContent = "Signed in! You may now return to Claude or ChatGPT.";
      } catch {
        msg.className = "msg err";
        msg.textContent = "Network error while signing in. Please retry.";
      } finally {
        submitBtn.disabled = false;
      }
    });

    ssoBtn.addEventListener("click", async () => {
      const email = document.getElementById("email").value.trim();
      if (!email) {
        msg.className = "msg err";
        msg.textContent = "Enter your work email above so we can locate your company's OIDC identity provider.";
        return;
      }
      ssoBtn.disabled = true;
      msg.className = "msg";
      msg.textContent = "";
      try {
        const callbackURL = hasOAuthParams
          ? "/api/auth/oauth2/authorize?" + rawSearch
          : (nextPath && nextPath.startsWith("/") && !nextPath.startsWith("//") ? nextPath : "/");
        const res = await fetch("/api/auth/sign-in/sso", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ email, callbackURL }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) {
          msg.className = "msg err";
          msg.textContent = data.message || "No OIDC SSO provider is registered for that email domain.";
          return;
        }
        window.location.assign(data.url);
      } catch {
        msg.className = "msg err";
        msg.textContent = "Could not initiate SSO sign-in.";
      } finally {
        ssoBtn.disabled = false;
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, { status: 200, headers: PAGE_SECURITY_HEADERS });
}

/**
 * Serves the OAuth consent & company-selection screen at `/consent`.
 *
 * Deployed reconnect safety (Step 10 Prompt 8):
 * - Loads the user's active organizations from `/api/tenant/my-companies` (filtering out
 *   closed companies and displaying each company's tier: `shared` vs `enterprise`).
 * - Always calls `POST /api/auth/organization/set-active` with the explicitly selected
 *   `organizationId` before posting `{ accept: true, oauth_query }` to `/api/auth/oauth2/consent`,
 *   so switching between two companies on a deployed HTTPS Worker never loops and always
 *   mints a token carrying the exact `org_id` chosen on this page.
 */
export function renderConsentPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Choose Company &amp; Authorize — Stockroom Sales MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; padding: 16px; }
    .card { width: 100%; max-width: 450px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-sizing: border-box; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 8px; font-size: 1.25rem; }
    p.sub { margin: 0 0 16px; color: #94a3b8; font-size: 0.9rem; line-height: 1.45; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px; margin-bottom: 16px; font-size: 0.85rem; }
    .meta div { margin-bottom: 6px; word-break: break-all; }
    .meta div:last-child { margin-bottom: 0; }
    .meta strong { color: #cbd5e1; }
    label { display: block; font-size: 0.85rem; color: #cbd5e1; margin-bottom: 6px; }
    select { width: 100%; padding: 10px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 16px; font-size: 0.95rem; }
    .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    button { padding: 11px; border: 0; border-radius: 8px; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button.approve { background: #2563eb; color: #fff; }
    button.deny { background: #334155; color: #e2e8f0; }
    button.switch-account { width: 100%; margin-top: 10px; background: transparent; border: 1px solid #475569; color: #cbd5e1; font-size: 0.88rem; padding: 9px; }
    button.switch-account:hover { border-color: #94a3b8; color: #ffffff; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .msg { margin-top: 12px; padding: 10px; border-radius: 8px; font-size: 0.85rem; display: none; }
    .msg.err { display: block; background: rgba(239,68,68,0.15); border: 1px solid #ef4444; color: #fecaca; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Connect to Stockroom Sales</h1>
    <p class="sub">Pick the company (tenant) this connection will speak for. Your token will be locked to that single company until you reconnect.</p>
    <div class="meta">
      <div><strong>Client:</strong> <span id="clientIdLabel">Loading...</span></div>
      <div><strong>Requested scopes:</strong> <span id="scopesLabel">Loading...</span></div>
      <div><strong>Signed in as:</strong> <span id="userLabel">Checking session...</span></div>
    </div>
    <label for="orgSelect">Company (tenant) for this connection</label>
    <select id="orgSelect"><option value="">Loading companies...</option></select>
    <div class="actions">
      <button type="button" class="deny" id="denyBtn">Deny</button>
      <button type="button" class="approve" id="approveBtn">Approve Access</button>
    </div>
    <button type="button" class="switch-account" id="switchAccountBtn">Switch Account (Sign in as another user)</button>
    <div id="msg" class="msg"></div>
  </main>
  <script>
    const rawQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";
    const params = new URLSearchParams(rawQuery);
    document.getElementById("clientIdLabel").textContent = params.get("client_id") || "Unknown client";
    document.getElementById("scopesLabel").textContent = params.get("scope") || "default";

    const orgSelect = document.getElementById("orgSelect");
    const approveBtn = document.getElementById("approveBtn");
    const denyBtn = document.getElementById("denyBtn");
    const switchAccountBtn = document.getElementById("switchAccountBtn");
    const msg = document.getElementById("msg");
    let currentActiveOrgId = "";

    function setButtonsDisabled(disabled) {
      approveBtn.disabled = disabled;
      denyBtn.disabled = disabled;
      switchAccountBtn.disabled = disabled;
    }

    async function loadContext() {
      try {
        const [sessionRes, orgsRes] = await Promise.all([
          fetch("/api/auth/get-session", { credentials: "same-origin" }),
          fetch("/api/tenant/my-companies", { credentials: "same-origin" }),
        ]);
        const sessionData = await sessionRes.json().catch(() => null);
        if (!sessionData || !sessionData.user) {
          window.location.assign("/login" + (rawQuery ? "?" + rawQuery : ""));
          return;
        }
        document.getElementById("userLabel").textContent =
          (sessionData.user.name ? sessionData.user.name + " (" + sessionData.user.email + ")" : sessionData.user.email);
        currentActiveOrgId = (sessionData.session && sessionData.session.activeOrganizationId) || "";

        const orgsPayload = await orgsRes.json().catch(() => ({ companies: [] }));
        const orgs = Array.isArray(orgsPayload.companies) ? orgsPayload.companies : [];
        orgSelect.innerHTML = "";
        if (orgs.length > 0) {
          for (const org of orgs) {
            const opt = document.createElement("option");
            opt.value = org.id;
            opt.textContent = org.name + " [" + org.tier + " tier, " + org.role + "]";
            if (org.id === currentActiveOrgId) opt.selected = true;
            orgSelect.appendChild(opt);
          }
        } else {
          const opt = document.createElement("option");
          opt.value = currentActiveOrgId;
          opt.textContent = "Personal Company (shared tier)";
          orgSelect.appendChild(opt);
        }
      } catch {
        msg.className = "msg err";
        msg.textContent = "Failed to load your session details. Please refresh.";
      }
    }

    async function submitConsent(accept) {
      setButtonsDisabled(true);
      msg.className = "msg";
      msg.textContent = "";

      try {
        const chosenOrgId = orgSelect.value;
        if (accept && chosenOrgId) {
          const setActiveRes = await fetch("/api/auth/organization/set-active", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ organizationId: chosenOrgId }),
          });
          if (!setActiveRes.ok) {
            const errData = await setActiveRes.json().catch(() => ({}));
            msg.className = "msg err";
            msg.textContent = errData.message || "Could not switch to the selected company.";
            setButtonsDisabled(false);
            return;
          }
          currentActiveOrgId = chosenOrgId;
        }

        const res = await fetch("/api/auth/oauth2/consent", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ accept, oauth_query: rawQuery }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          msg.className = "msg err";
          msg.textContent = data.message || data.error_description || data.error || "Could not complete authorization.";
          setButtonsDisabled(false);
          return;
        }
        if (data.url) {
          window.location.assign(data.url);
          return;
        }
      } catch {
        msg.className = "msg err";
        msg.textContent = "Network error submitting consent.";
      }
      setButtonsDisabled(false);
    }

    async function switchAccount() {
      setButtonsDisabled(true);
      msg.className = "msg";
      msg.textContent = "";
      try {
        await fetch("/api/auth/sign-out", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "same-origin",
          body: "{}",
        });
      } finally {
        window.location.assign("/login" + (rawQuery ? "?" + rawQuery : ""));
      }
    }

    approveBtn.addEventListener("click", () => submitConsent(true));
    denyBtn.addEventListener("click", () => submitConsent(false));
    switchAccountBtn.addEventListener("click", switchAccount);
    loadContext();
  </script>
</body>
</html>`;

  return new Response(html, { status: 200, headers: PAGE_SECURITY_HEADERS });
}

/**
 * Serves the signed-in company invitation acceptance page at `/accept-invitation`.
 */
export function renderAcceptInvitationPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Accept Company Invitation — Stockroom Sales MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; padding: 16px; }
    .card { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-sizing: border-box; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 8px; font-size: 1.25rem; }
    p.sub { margin: 0 0 16px; color: #94a3b8; font-size: 0.9rem; line-height: 1.45; }
    .meta { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px; margin-bottom: 16px; font-size: 0.85rem; }
    .meta div { margin-bottom: 6px; word-break: break-all; }
    .meta div:last-child { margin-bottom: 0; }
    button { width: 100%; padding: 11px; border: 0; border-radius: 8px; font-weight: 600; font-size: 0.95rem; cursor: pointer; background: #2563eb; color: #fff; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .msg { margin-top: 12px; padding: 10px; border-radius: 8px; font-size: 0.85rem; display: none; }
    .msg.err { display: block; background: rgba(239,68,68,0.15); border: 1px solid #ef4444; color: #fecaca; }
    .msg.ok { display: block; background: rgba(34,197,94,0.15); border: 1px solid #22c55e; color: #bbf7d0; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Accept Stockroom Invitation</h1>
    <p class="sub">Sign in with your verified work email matching this invitation to join the company.</p>
    <div class="meta">
      <div><strong>Invitation ID:</strong> <span id="invIdLabel">Loading...</span></div>
      <div><strong>Signed in as:</strong> <span id="userLabel">Checking session...</span></div>
    </div>
    <button type="button" id="acceptBtn">Accept Invitation</button>
    <div id="msg" class="msg"></div>
  </main>
  <script>
    const params = new URLSearchParams(window.location.search);
    const invId = params.get("id") || "";
    document.getElementById("invIdLabel").textContent = invId || "(missing ?id=...)";
    const acceptBtn = document.getElementById("acceptBtn");
    const msg = document.getElementById("msg");

    async function checkSession() {
      const res = await fetch("/api/auth/get-session", { credentials: "same-origin" });
      const data = await res.json().catch(() => null);
      if (!data || !data.user) {
        const nextUrl = "/accept-invitation" + window.location.search;
        window.location.assign("/login?next=" + encodeURIComponent(nextUrl));
        return;
      }
      document.getElementById("userLabel").textContent =
        data.user.email + (data.user.emailVerified ? " (verified)" : " (unverified)");
    }

    acceptBtn.addEventListener("click", async () => {
      acceptBtn.disabled = true;
      msg.className = "msg";
      msg.textContent = "";
      try {
        const res = await fetch("/accept-invitation", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ invitationId: invId }),
        });
        const data = await res.json().catch(() => ({}));
        msg.className = res.ok ? "msg ok" : "msg err";
        msg.textContent = data.message || (res.ok ? "Invitation accepted!" : "Could not accept invitation.");
      } catch {
        msg.className = "msg err";
        msg.textContent = "Network error while accepting invitation.";
      } finally {
        acceptBtn.disabled = false;
      }
    });

    checkSession();
  </script>
</body>
</html>`;

  return new Response(html, { status: 200, headers: PAGE_SECURITY_HEADERS });
}
