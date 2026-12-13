# Design: web access with password and OpenID Connect (Keycloak)

Status: implemented in the PR "2.0.0: OpenID Connect (Keycloak) login". It builds on
the optional web password (#110, never released on its own) and replaces its
stateless cookie with one server-side session store for both methods. Revised after
the Fable 5.2 design review.

## Goals and non-goals

- Methods: password, single sign-on (OIDC), or both. They are configured through the
  environment, or through Settings when no auth env var is set.
- SSO only means SSO only: no password path, in any state.
- Fail closed on every configuration error. A broken or incomplete config never
  opens the app. Removing all auth configuration is the one documented way to get an
  open app, and it shows a banner on every page plus a WARN line at every start.
- No user accounts. The IdP decides, optionally narrowed by groups or roles from the
  signed ID token. Everyone who can sign in is a full admin, including of the web
  access settings themselves.
- Non-goals: several IdPs, account linking, per-user permissions, back-channel
  logout.

## Threat model

Assets: the app's control surface (browse, restore, delete backups, sign the Proton
account out), the Proton session it holds, the OIDC client secret, refresh tokens.

| Attacker | Capability | Defences |
|---|---|---|
| Anonymous network client | Any request and header (`Host`, `X-Forwarded-*`, `Origin`), any cookie values | Proxy gate on every route (route-inventory test); server-side sessions with 256-bit random IDs, stored as SHA-256; external origin only from `PUBLIC_URL` (also while the config is in error); an exact public allow-list; password throttling. Unauthenticated visitors write nothing server-side except a used-state row for a callback that carries a matching state and a code or error (capped at 2000 rows, kept 11 min) |
| Malicious page in the owner's browser | Cross-site requests and top-level navigations carrying the owner's cookies (subject to SameSite) | `SameSite=Lax` cookies; `Sec-Fetch-Site`/`Origin` check on every non-GET/HEAD/OPTIONS request on every path; logout is a POST; return-to targets go through one validator (same-origin paths, no control characters or backslashes, parsed and re-checked) |
| Login CSRF, code injection, mix-up | Make the browser finish an attacker-started flow, replay a code | `state` + `nonce` + PKCE S256 in an AES-256-GCM-sealed, HttpOnly, 10-minute cookie; the state must match before it is marked as used (single use); RFC 9207 `iss` check by the library |
| Forged or misconfigured ID token | Wrong key, `alg=none`, HS256 signed with the client secret, wrong `aud`/`iss`/`nonce` | `openid-client` 6 with `enableNonRepudiationChecks` (without it, v6 does not verify the JWS signature of token-endpoint ID tokens); the library supports only asymmetric algorithms; optional alg pin; a test with a fake IdP and a mutation check |
| Realm user who should not get in | Valid IdP credentials | `OIDC_AUTHZ` must be set; `claims` checks the signed ID token; `idp` relies on a Keycloak flow that denies non-members (README, integration test) |
| Removed or disabled user with an open session | Keeps using it | Refresh-token re-check every `WEB_SESSION_SSO_RECHECK` (5 min); a refused refresh or lost membership ends the session; idle and absolute limits |
| Holder of a stolen session cookie | Uses the app as the owner | Cannot change web access without step-up (current password, or SSO re-authentication with `prompt=login`, `max_age=0` and a checked `auth_time`, valid 5 min) |
| Reader of logs, diagnostics or `/data` | Read access | Tokens, codes, secrets and cookie values are never logged or returned (log-grep test); session IDs are hashed; refresh tokens live in memory only; the env password's fingerprint is scrypt with a per-install salt. In Settings mode the client secret is in `web-auth.json` (0600) by design |
| Script sending a wrong Basic password | Repeated failures | Basic has its own throttle bucket and a negative cache, so it cannot lock the sign-in form |
| Stranger guessing at the sign-in form | Many attempts, in parallel | Throttle check, synchronous verification and recording with no await in between; per address 5 free tries then up to 5 min; all addresses together 20 then up to 30 s. A persistent stranger can hold the form at about one try per 30 s (availability, not access); signed-in users' "current password" checks use a per-session bucket; SSO is unaffected. Throttle keys come from `X-Forwarded-For` only when address-shaped (`ip:<addr>`, else `direct`), so a forged value cannot reach another bucket family |

Out of scope: a compromised host or container, a compromised IdP, XSS in the app
itself (React escaping; no `dangerouslySetInnerHTML` in auth pages), a bypass of the
Next.js proxy layer itself (mitigated by staying on a current Next release).

## Configuration

### Sources

`src/server/auth-config.ts` produces one resolved config:

1. **env**, if any of `AUTH_METHODS`, `WEB_PASSWORD`, or an `OIDC_*` variable is set
   (non-empty after trimming). Settings is then read-only, its write endpoints answer
   403, `web-auth.json` is ignored.
2. Otherwise **file**: `<data>/web-auth.json` (from Settings).
3. Otherwise **none**: no protection (banner and WARN log).

`parseAuthConfig(values, source)` is one pure parser for both sources; the file is
mapped to the env names first. `PUBLIC_URL` and `WEB_SESSION_*` set in env override
single values but do not switch the source. The result is cached by a hash of the
relevant env values and the file's inode/mtime/size, so file changes apply without a
restart.

Typo protection: unknown names starting with `AUTH_`, `OIDC_` or `WEB_SESSION_` are
config errors, with any source. Kubernetes service-link names (`*_SERVICE_HOST`, `*_SERVICE_PORT*`,
`*_PORT`, `*_PORT_*`) are ignored, logged at debug level.

### Decision table

| Source | Setting | Result |
|---|---|---|
| none | – | Open (banner, WARN log) |
| file | v1 file (#110: `secret` + `hash`) | Password (unchanged upgrade path) |
| file | v2 file | Exactly its `methods` list; a v2 file without the list is damaged → locked |
| env | `WEB_PASSWORD` only | Password |
| env | `OIDC_*` without `AUTH_METHODS` | Error |
| env | `AUTH_METHODS=password` | Password; `WEB_PASSWORD` required |
| env | `AUTH_METHODS=oidc` | SSO only; `WEB_PASSWORD` ignored with a warning |
| env | `AUTH_METHODS=password,oidc` (any order, case-insensitive, duplicates folded) | Both; `WEB_PASSWORD` required |
| env | `AUTH_METHODS` empty | As unset |
| env | any other value, an empty element (`password,`) | Error |
| any | `oidc` with missing or invalid OIDC settings | Error |
| any | invalid `PUBLIC_URL` or `WEB_SESSION_*` | Error, also in password-only or open installs |

An error locks everything except `/login`, the public status, the auth endpoints and
`/api/health`: pages redirect to `/login?error=config`, APIs answer 503 with
`x-web-auth: config`. Password sign-in is refused too. The log names the setting,
never the value. An unreachable IdP is not a config error: the password still works
in `password,oidc`.

### OIDC rules

- `OIDC_ISSUER`, `PUBLIC_URL`: `https://`, or `http://` only when `URL.hostname` is
  `localhost`, `::1` or `127.x.y.z`. No credentials, query or fragment. `PUBLIC_URL`
  is an origin (no path).
- Client secret: exactly one of `OIDC_CLIENT_SECRET` and `OIDC_CLIENT_SECRET_FILE`.
- `OIDC_AUTHZ` is required (`idp` | `claims`); there is no default and no "allow all"
  switch. `claims` needs a group or role list. `idp` with lists behaves like `claims`.
- `OIDC_SCOPES` must contain `openid` and must not contain `offline_access` (offline
  tokens survive a sign-out at the IdP).
- `OIDC_ID_TOKEN_ALG` is optional (default: the IdP's advertised algorithms), so a
  realm key change to ES256 does not lock out an SSO-only install.
- `OIDC_AUTO_REDIRECT` is an error with `password,oidc` (it would hide the fallback).
- Session limits: password 24 h idle / 7 d max; SSO 1 h / 12 h, re-check 5 min.
  Idle ≥ 5 min, max ≤ 30 d, idle ≤ max, re-check 1 min–1 h. In `idp` mode without
  lists the SSO max is at most 12 h, with a warning (log and Settings).

## Authorization

- Claims come from the ID token only (signature verified). The README tells the admin
  to turn "Add to ID token" on.
- Groups: an entry with a leading `/` matches only exactly (full path); an entry
  without matches `x` or the top-level `/x`, never `/other/x`. Roles: exact; the
  default paths are realm roles and this client's client roles. Only own properties
  of the claims are read. Groups OR roles.
- Every new SSO session (sign-in, test sign-in, re-authentication) passes `admit`:
  allow-lists on the code-exchange ID token, then **one refresh grant with the
  periodic check's rules**. A setup in which the check cannot work (no refresh token,
  no ID token on refresh while lists are set) fails at sign-in, not five minutes
  later. A refused user gets no session; their refresh token is revoked.

## Session model

`src/server/web-session.ts`: SQLite `<data>/web-sessions.db` (`node:sqlite`, WAL,
created 0600), separate from `backup.db`.

- Cookie `__Host-pdb_session` when the external origin is https (from `PUBLIC_URL`;
  without it, the #110 `X-Forwarded-Proto` heuristic, which can only switch
  `Secure`), else `pdb_session`. HttpOnly, `SameSite=Lax`, `Path=/`, no `Domain`.
  Only the name for the current scheme is read.
- Value: 32 random bytes; the DB stores SHA-256 only. Record: method, credential
  fingerprint, created, last seen (written at most once a minute), last interactive
  authentication (`auth_at`), OIDC subject and display name, next re-check.
- Refresh tokens: process memory only (keyed by session ID). After a restart an SSO
  session ends at its first re-check.
- Valid only if within the idle and absolute limits of the *current* config, its
  method is still active, and its credential fingerprint is current. The
  fingerprint covers the methods list, the password (scrypt digest for
  `WEB_PASSWORD`, the hash for the UI password) or the IdP, client, authz mode,
  lists, claim paths, alg and `PUBLIC_URL`. A password session therefore cannot
  survive a switch to SSO only, and any change of the IdP or access rules ends all
  SSO sessions.
- Every sign-in creates a new ID and deletes the browser's previous session. A step-up
  rotates the ID. `auth_at` comes from the IdP's `auth_time` only (missing → 0, never
  in the future), so a silent SSO sign-in never counts as step-up. Logout, timeout
  and config commits delete the record and revoke the refresh token (best effort,
  compared by token value, so a session that only moved to a new ID keeps its token;
  the committing browser's own old token is forgotten, not revoked, because it shares
  the Keycloak session with its new one).
  At most 1000 sessions.
- The #110 stateless token is not accepted (it is treated as expired).

### Pre-login state

`GET /api/auth/oidc/login` (and the authenticated POSTs that start a test sign-in or
a re-authentication) seal `{kind, state, nonce, verifier, returnTo, by, stagedId,
stagedHash, baseHash, created}` with AES-256-GCM (key in the session DB) into
`__Host-pdb_oidc`/`pdb_oidc`, HttpOnly, 10 minutes. The callback opens it, compares
`state` in constant time, requires a `code` or `error` parameter, and only then
records the state as used, so a cross-site navigation cannot burn a sign-in, and a
replay is refused before any IdP call. A request that does not prove it belongs to the
sign-in (no valid cookie or a wrong state) does not clear the pre-login cookie, so a
cross-site navigation cannot cancel a sign-in in progress. Test and re-auth callbacks check again, right
before committing or rotating, that the browser session is still the one that started
the flow.

### Periodic re-check

When `recheck_at` has passed, the proxy runs a refresh grant, single flight per
session:

- OAuth refusal (`invalid_grant` etc.) → session deleted (`revoked`).
- Success → new refresh token kept in memory. With lists: the new ID token must
  exist, have the same `sub`, and still match, else the session is deleted.
- If the session was deleted while the refresh ran, the new token is revoked.
- Transport error or 5xx → this request fails (page: `/login?error=idp_unreachable`,
  API: 503), the session is kept but blocked, with a 15-second fast-fail. No grace
  period.

`idp` mode without lists: the refresh does not run the browser flow. Verified with
Keycloak 26.8.2: a user removed from the group keeps an open session until Keycloak
refuses a refresh (admin sign-out, user disabled, SSO Session Max), or
`WEB_SESSION_SSO_MAX` (≤ 12 h) is reached. A new sign-in is refused at once.

## Request gate (`src/proxy.ts`)

For every request the matcher covers (everything except `/_next/static/`,
`/icon.svg`, `/favicon.ico`, anchored):

1. CSRF for every method except GET/HEAD/OPTIONS, on any path: `Sec-Fetch-Site` must
   be `same-origin` when present; otherwise `Origin`, when present, must equal
   `PUBLIC_URL` (without it: `X-Forwarded-Host` or `Host`; a cross-site page cannot
   choose either in the victim's browser). `Origin: null` is refused. Clients
   without either header are not browsers and still need to authenticate.
2. Exact public paths: `/login`, `/api/health`, `/api/web-auth`,
   `/api/web-auth/login`, `/api/web-auth/logout`, `/api/auth/oidc/login`,
   `/api/auth/oidc/callback`, `/api/auth/oidc/logout`.
3. Config error → 503 / redirect. No methods → open.
4. A valid session (SSO re-checked when due), or, with the password method, HTTP
   Basic.
5. Otherwise: API 401 with `x-web-auth: required|expired|revoked`; pages 307 to
   `/login?next=…`, the absolute URL built from `PUBLIC_URL` (Next needs an absolute
   Location here), and from the request URL only in installs without `PUBLIC_URL`.

`test/web-access/routes.test.ts` enumerates every `page.tsx` and `route.ts` under
`src/app` with every exported method, checks the proxy refuses each without a
session, pins the public list, and checks the matcher excludes no route. The Keycloak
integration test repeats the inventory against the running server.

## UI configuration (Settings → Security → Web access)

Only when no auth env var is set.

### Storage

`<data>/web-auth.json`, version 2, mode 0600, atomic write (exclusive temp file and
rename), damaged → locked:

```jsonc
{ "v": 2, "hash": "scrypt$…" | null, "methods": ["password", "oidc"],
  "oidc": { "issuer", "clientId", "clientSecret", "publicUrl", "authz", "allowedGroups",
            "allowedRoles", "groupsClaim", "rolesClaim", "scopes", "buttonLabel",
            "autoRedirect", "idpLogout" } | null,
  "sessions": { "WEB_SESSION_…": "12h" } | null,
  "staged": { "id", "expires", "by", "methods", "oidc", "hash", "sessions", "via" } | null }
```

v2 has no `secret`, so a #110 build reads it as damaged and stays locked rather than
open. An unreadable `staged` object is dropped with a warning instead of locking the
app (it is only a proposal). The client secret is write-only in the UI (`clientSecretSet:
true`); an empty field keeps it only while issuer and client ID stay the same.

### Write rules

`planChange(active, next)` is the lockout guard:

| Change | Commit |
|---|---|
| SSO becomes active, its core changes (issuer, client ID, secret, public URL, scopes, authz, lists, claim paths, alg), or the password is dropped while SSO stays | **Staged**; committed only by a successful, allowed test sign-in through the **staged** config |
| SSO only → no protection | Staged; test sign-in through the **active** config |
| → password only, from a state with SSO | The current password in the same request |
| Password set / change / remove, unchanged methods | #110 rules (change/remove need the current password); removing it while SSO stays is staged |
| Button label, auto-redirect, IdP logout only | Direct |

A stored SSO block counts only while SSO is one of the methods: a dormant block (and
the SSO form, when SSO is not being turned on) changes nothing, `PUBLIC_URL`
included. In addition every non-cosmetic change (methods, SSO core, public URL,
session limits, a first password while SSO is on) and "Test connection" need
**step-up** while any method is active: the current
password, or `auth_at` within 5 minutes. For SSO sessions that means
`POST /api/web-auth/reauth` (prompt=login, `max_age=0`, same `sub`, `auth_time` not
older than the flow).

A staged change expires after 15 minutes and is bound to the staging browser's
session; only that session can start its test sign-in or discard it. Adding a
password to an SSO-only setup turns auto-redirect off (the combination is invalid)
and is validated before it is written. A change counts as cosmetic only if the stored
values are unchanged too (an env override of `PUBLIC_URL` or `WEB_SESSION_*` cannot
hide a change). The test sign-in starts with an authenticated POST
(`/api/web-auth/config/test`) whose sealed cookie records the staged ID, a hash of
the staged change, and a hash of the active state. The callback re-checks all three,
the browser session and "still no env config" in one synchronous block (no await
between reading and writing), then writes the file, ends every session, and signs this
browser in. A failed test keeps the old config and the admin's session. A new SSO
config can only be saved from the address it names (`Origin` = its public URL),
because the IdP sends the test sign-in back there.

Reset: delete `web-auth.json`. The app is then open (banner) until protection is set
again; for an exposed install, set `WEB_PASSWORD` first.

### UI

`WebAccess` replaces the single `<WebPassword />` line in `Settings.tsx`. It shows
a read-only status card (methods, IdP host, client, access check, lists, redirect
URI, session limits, warnings) when env decides; otherwise the password block (the
#110 component), the SSO form (identity provider, client, public URL with
confirmation and the redirect URIs to copy, who gets in, sign-in page, advanced),
session limits, the step-up controls, and the staged-change banner with "Test
sign-in". Phone width and the existing tokens. The app has no light theme yet; the
components use the tokens and follow one when it exists.

## Secrets

- Never logged: client secret, codes, tokens, cookie and state values. OIDC errors
  go through `describeError` (class, code, OAuth error, HTTP status; never `cause`
  contents or bodies). The integration test greps the full app log of all scenarios
  for every secret, every cookie, code and state it saw, and for any JWT.
- Never returned: the public status has methods, button label, a config-error flag
  and the signed-in display name; the Settings status adds the IdP host, client ID,
  authz mode, lists and limits; neither has the secret.
- All IdP HTTP goes through one fetch wrapper: no redirects, 10 s, 1 MB body cap.
  "Test connection" needs step-up, accepts only a JWKS on the issuer's origin, runs
  one at a time, and returns coarse errors.

## Dependencies

`openid-client` 6.9.1, pinned exactly (with `oauth4webapi` and `jose` from the same
author). No NextAuth/Auth.js: it brings its own session and user model, a second
mechanism next to the password, which the design rules out.

## Known limits

- `idp` mode without lists: see "Periodic re-check".
- "Without use" counts every request, including an open tab's background polling.
- A started download or stream is not cut off when its session ends.
- No back-channel logout: the re-check ends sessions signed out at the IdP within
  `WEB_SESSION_SSO_RECHECK`.
- The redirect URI path `/api/auth/oidc/callback` sits next to the Proton-account
  routes under `/api/auth/*`; it was kept as specified for the Keycloak setup.
