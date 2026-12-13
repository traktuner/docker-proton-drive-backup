# Proton Drive Backup

A self-hosted web app that backs up local folders to Proton Drive. It works like
a classic two-pane backup tool: your local folders on the left, your Proton Drive
on the right. You define backup sets that upload a selection from the left into
a folder on the right. It talks to Drive through the official
[Proton Drive SDK](https://github.com/ProtonDriveApps/sdk).

> [!IMPORTANT]
> This is an independent community project. It is not made, endorsed, sponsored
> or supported by Proton AG. For the official product and support, see
> [proton.me](https://proton.me).

The 0.x releases ran the `proton-drive` CLI once per operation. Since 1.0, one
process does all the work with the SDK. Each changed file is read once (the CLI
read it twice, images three times), and a run over a million unchanged files
takes about 20 seconds instead of almost 3 minutes and writes nothing. To upgrade, keep the
same compose file and the same `/data` volume and update the image. Sets,
schedules, history, catalog and your login carry over, and the first run uploads
nothing. Rollback works too. See [docs/UPGRADE.md](docs/UPGRADE.md).

## Security

### Web access (optional)

By default the web UI and the API have no login. Anyone who can reach the port
can browse your local files, browse, download and trash Drive files, restore
versions of Versioned sets, create and run backups, and sign the app out of
Proton. Protect them with a password, single sign-on (OpenID Connect, for
example Keycloak), or both. See
[Web access: password and single sign-on](#web-access-password-and-single-sign-on).

### Session at rest

The Proton session (tokens and the key password Proton hands over at sign-in) is
stored unencrypted in `/data/proton/auth-session.json` with mode 0600. It is the
same file and format the 0.x releases used, which is what makes upgrade and
rollback work. The app has to use the session unattended, so any key it could
encrypt it with would sit on the same host. Encrypt the `/data` volume at the storage layer instead, for example
with an encrypted ZFS dataset or LUKS, and treat it like any other secret store.

## Web access: password and single sign-on

By default the web UI and the API have no login: anyone who can reach the port can
browse your local files, browse and trash Drive files, create and run backups, and
sign the app out of Proton. Every page then shows a warning banner, and the log says
so at every start.

You can protect the app with a password, with single sign-on (OpenID Connect, for
example Keycloak), or with both. There are no user accounts: everyone who can sign
in can use and configure the whole app.

**Where it is configured.**

- **Settings → Security → Web access**, stored in `/data/web-auth.json` (mode 0600).
  Changes take effect at once, without a restart.
- **The container environment.** As soon as any of `AUTH_METHODS`, `WEB_PASSWORD`
  or an `OIDC_*` variable is set, the environment decides everything. The Settings
  section is then read-only ("Set in the container configuration"), its write
  endpoints answer 403, and `web-auth.json` is ignored.
- If you remove those variables again, the app falls back to what was set in
  Settings (`web-auth.json`), or to no protection when nothing was set there.

| Environment | Result |
|---|---|
| nothing set | What Settings says: a password, single sign-on, both, or no protection |
| `WEB_PASSWORD` only | Password from `WEB_PASSWORD` |
| `AUTH_METHODS=password` | Password from `WEB_PASSWORD` (required) |
| `AUTH_METHODS=oidc` | Single sign-on only. Password sign-in, HTTP Basic and the password endpoints are off; `WEB_PASSWORD` and `web-auth.json` are ignored |
| `AUTH_METHODS=password,oidc` | Both. Password from `WEB_PASSWORD` (required) |
| `OIDC_*` without `AUTH_METHODS` | Configuration error |
| anything incomplete or invalid | Configuration error |

**A configuration error never opens the app.** Nobody can sign in (not with the
password either), the sign-in page says that sign-in is not configured correctly,
and the container log names the setting, never its value. `/api/health` stays open.
Unknown variable names that start with `AUTH_`, `OIDC_` or `WEB_SESSION_` are errors
too, so a typo cannot silently mean "not set". Kubernetes service-link variables
(`<SERVICE>_SERVICE_HOST`, `<SERVICE>_PORT…`) are ignored.

### Web access environment variables

| Variable | Default | Purpose |
|---|---|---|
| `AUTH_METHODS` | unset | `password`, `oidc` or `password,oidc` |
| `WEB_PASSWORD` | unset | The password (for `password`, `password,oidc`, or alone) |
| `PUBLIC_URL` | unset | The address you open the app at, for example `https://backup.example.com`. Required for single sign-on; `https://` unless the host is `localhost`/`127.0.0.1`. Origin only, no path. The redirect URI is `${PUBLIC_URL}/api/auth/oidc/callback`. Also decides the `Secure`/`__Host-` cookies; recommended behind a reverse proxy |
| `OIDC_ISSUER` | – | Issuer URL, for Keycloak `https://<host>/realms/<realm>` (discovery via `/.well-known/openid-configuration`); `https://` unless loopback |
| `OIDC_CLIENT_ID` | – | Client ID |
| `OIDC_CLIENT_SECRET` / `OIDC_CLIENT_SECRET_FILE` | – | Client secret, or a file that holds it (Docker/Kubernetes secrets). Set exactly one |
| `OIDC_AUTHZ` | – | Required. `idp`: everyone the identity provider lets sign in to this client gets in (Keycloak decides). `claims`: the app also checks groups or roles from the ID token |
| `OIDC_ALLOWED_GROUPS` | unset | Comma-separated groups. Required in `claims` mode unless roles are set; optional extra safety in `idp` mode. `backup-admins` matches `backup-admins` and `/backup-admins`; `/team/admins` matches only exactly that |
| `OIDC_ALLOWED_ROLES` | unset | Comma-separated realm or client roles. Groups OR roles |
| `OIDC_GROUPS_CLAIM` | `groups` | Claim that holds the groups (dot path) |
| `OIDC_ROLES_CLAIM` | `realm_access.roles` and `resource_access.<client ID>.roles` | Comma-separated claim paths for roles |
| `OIDC_SCOPES` | `openid profile email` | Must contain `openid`; `offline_access` is refused |
| `OIDC_ID_TOKEN_ALG` | IdP's advertised algorithms | Pin one ID token algorithm (`RS256`, `ES256`, …). `HS*` and `none` are never accepted |
| `OIDC_BUTTON_LABEL` | `Sign in with single sign-on` | Text of the sign-in button |
| `OIDC_AUTO_REDIRECT` | `false` | Go straight to the identity provider, also when a session ends (idle, maximum, or the check after a container restart), so a live IdP session signs you in again without a click. Not after a sign-in error or a sign-out, at most once a minute, and not when the browser blocks storage for the tab (then the button stays). Only with `AUTH_METHODS=oidc` |
| `OIDC_IDP_LOGOUT` | `true` | Signing out also ends the session at the identity provider |
| `WEB_SESSION_PASSWORD_IDLE` / `_MAX` | `24h` / `7d` | Password sessions: end after this long without use / at the latest |
| `WEB_SESSION_SSO_IDLE` / `_MAX` | `1h` / `12h` | Single sign-on sessions, the same |
| `WEB_SESSION_SSO_RECHECK` | `5m` | How often an SSO session is checked at the identity provider (1m–1h) |

Durations: `30m`, `12h`, `7d` or seconds. "Without use" must be at least 5m, sessions
at most 30d. Set in env, the `WEB_SESSION_*` values and `PUBLIC_URL` win over
Settings, but do not make the section read-only.

### Password

Set it in **Settings → Security → Web access**, or with `WEB_PASSWORD`.

- Browsers sign in on the sign-in page. A session ends after 24 hours without use or
  after 7 days. Sign out with the button next to the settings gear. Changing the
  password signs out every other browser.
- Scripts can send HTTP Basic auth with any user name and the password, for example
  `curl -u admin:PASSWORD http://host:3005/api/backup-sets`.
- After 5 wrong passwords from one address, sign-in waits before the next try
  (2 s, doubling, at most 5 minutes). Wrong passwords from all addresses together
  also count (after 20: at most 30 s), so someone who keeps guessing can slow the
  sign-in page down to about one try per 30 seconds; single sign-on is not affected.
  Wrong HTTP Basic passwords are counted separately, so an old script cannot block
  the sign-in page.
- The password is stored as a scrypt hash.

### Single sign-on with Keycloak

The steps are for Keycloak 26 (tested with 26.8.2). Replace
`https://backup.example.com` with your `PUBLIC_URL` and `proton-drive-backup` with
the client ID you choose.

**1. Create the client.** *Clients → Create client*:

- Client type **OpenID Connect**, Client ID `proton-drive-backup`.
- Capability config: **Client authentication on**, Authorization off. Of the
  authentication flows only **Standard flow** on; Direct access grants, Implicit
  flow, Service accounts, OAuth 2.0 Device Authorization Grant and OIDC CIBA off.
- Login settings:
  - Root URL and Home URL: `https://backup.example.com`
  - Valid redirect URIs: `https://backup.example.com/api/auth/oidc/callback` (exact, no wildcard)
  - Valid post logout redirect URIs: `https://backup.example.com/login` (exact)
  - Web origins: `https://backup.example.com`
- In the client's **Advanced** tab, set "Proof Key for Code Exchange Code Challenge
  Method" to **S256**.
- **Credentials** tab: copy the client secret into `OIDC_CLIENT_SECRET` (or a secret
  file for `OIDC_CLIENT_SECRET_FILE`).

**2. Decide who gets in.** Keycloak lets every user of the realm sign in to every
client unless you stop it. Pick one or combine them:

*a) The app checks a group (`OIDC_AUTHZ=claims`).* Put the group into the ID token:
*Clients → proton-drive-backup → Client scopes → proton-drive-backup-dedicated →
Configure a new mapper → Group Membership*: Name `groups`, Token Claim Name
`groups`, **Add to ID token on** (Add to access token and to userinfo do no harm).

- Full group path **off** (the claim holds `proton-backup_users`): set
  `OIDC_ALLOWED_GROUPS=proton-backup_users`. A name without `/` matches the claim
  `proton-backup_users` and the top-level `/proton-backup_users`. Use a top-level
  group with a unique name: with full path off, Keycloak cannot tell a subgroup of the
  same name elsewhere apart.
- Full group path **on** (the claim holds `/proton-backup_users`, subgroups
  `/team/backup`): either form above works for a top-level group; a subgroup needs
  its full path, e.g. `OIDC_ALLOWED_GROUPS=/team/backup`, which matches only exactly.

*Roles instead of groups:* in the same dedicated scope, add a mapper **By
configuration → User Realm Role** (Token Claim Name `realm_access.roles`, Multivalued
on, Add to ID token on) and/or **User Client Role** (Client ID
`proton-drive-backup`, Token Claim Name `resource_access.${client_id}.roles`,
Multivalued on, Add to ID token on). Create the role (realm role, or *Clients →
proton-drive-backup → Roles → Create role*), assign it to users or to a group
(*Groups → proton-backup_users → Role mapping → Assign role*) and set
`OIDC_ALLOWED_ROLES=<role>`. The app only reads the ID token, so "Add to ID token"
must be on for every mapper it uses.

*b) Keycloak refuses non-members (`OIDC_AUTHZ=idp`).* The app does not need to know
the group.

1. *Clients → proton-drive-backup → Roles → Create role* `access`, and give it to
   the group: *Groups → proton-backup_users → Role mapping → Assign role → Filter by
   clients → proton-drive-backup access*.
2. *Authentication → Create flow*: name `pdb browser`, type Basic flow. In it:
   - *Add sub-flow* `Authenticate` (Generic), requirement **Required**. Inside it:
     *Add step* **Cookie**, requirement **Alternative**; *Add sub-flow* `Forms`,
     **Alternative**; inside `Forms`: *Add step* **Username Password Form**,
     **Required** (add OTP here as in the built-in browser flow if you use it).
   - *Add sub-flow* `Deny non-members` (Generic), requirement **Conditional**.
     Inside it: *Add condition* **Condition - user role**, **Required**; open its
     settings (gear): alias `not-member`, User role `proton-drive-backup access`,
     **Negate output on**. Then *Add step* **Deny access**, **Required**.
3. *Clients → proton-drive-backup → Advanced → Authentication flow overrides*:
   Browser Flow = `pdb browser`.

The `Deny non-members` sub-flow sits after `Authenticate` (not inside `Forms`) on
purpose, so it also runs for users who already have a Keycloak session from another
app. "Condition - user role" sees roles inherited from groups. If your Keycloak
version offers a group condition, you can use it instead of the role.

*Passkeys with the deny gate.* Keycloak 26 (checked on 26.8.2; older 26.x releases
may not have the switch) puts passkey login into the normal Username Password Form,
so the `pdb browser` flow stays as above:

- *Authentication → Policies → Webauthn Passwordless Policy*: **Enable Passkeys on**
  (keep User verification requirement **required**). The sign-in page then shows
  "Sign in with Passkey" and offers saved passkeys when the user clicks the username
  field. Users add a passkey in the account console (*Signing in → Passkey*), or you
  give them the required action **Webauthn Register Passwordless**.
- If you use OTP for password sign-ins, add to `Forms`, after Username Password Form, a
  sub-flow `Conditional 2FA` (**Conditional**) with **Condition - user configured**
  (**Required**), **Condition - credential** (**Required**; Credentials
  `webauthn-passwordless`, Included **off**) and **OTP Form** (**Alternative**), the
  same as in the built-in browser flow. Passkey sign-ins then skip OTP, and password
  sign-ins still ask for it.
- Leave `Deny non-members` outside `Authenticate`. It runs after any successful
  sign-in: password, passkey or Keycloak session cookie.

*c) Both (recommended).* Use b) and also set `OIDC_ALLOWED_GROUPS=proton-backup_users`
(the group mapper from a) must be on the client). It
costs one variable and catches a broken Keycloak flow, and a user who is removed
from the group loses access at the next check (below). `idp` alone is supported.

**3. Configure the app.**

```yaml
environment:
  - PUBLIC_URL=https://backup.example.com
  - AUTH_METHODS=oidc                    # or password,oidc with WEB_PASSWORD as a fallback
  - OIDC_ISSUER=https://sso.example.com/realms/home
  - OIDC_CLIENT_ID=proton-drive-backup
  - OIDC_CLIENT_SECRET_FILE=/run/secrets/pdb_oidc_secret
  - OIDC_AUTHZ=idp                       # Keycloak decides (step 2b)
  - OIDC_ALLOWED_GROUPS=proton-backup_users  # optional extra safety (step 2c)
  # - OIDC_AUTO_REDIRECT=true            # skip the sign-in page (SSO only)
secrets:
  - pdb_oidc_secret
```

with, at the top level of the compose file:

```yaml
secrets:
  pdb_oidc_secret:
    file: ./pdb_oidc_secret.txt
```

Kubernetes:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: pdb-oidc
stringData:
  client-secret: "<paste the Keycloak client secret>"
---
# in the Deployment's container spec
env:
  - { name: PUBLIC_URL, value: "https://backup.example.com" }
  - { name: AUTH_METHODS, value: "oidc" }
  - { name: OIDC_ISSUER, value: "https://sso.example.com/realms/home" }
  - { name: OIDC_CLIENT_ID, value: "proton-drive-backup" }
  - { name: OIDC_AUTHZ, value: "idp" }
  - { name: OIDC_ALLOWED_GROUPS, value: "proton-backup_users" }
  - { name: OIDC_CLIENT_SECRET_FILE, value: "/run/secrets/pdb-oidc/client-secret" }
# with the Secret mounted as a file:
volumeMounts:
  - { name: pdb-oidc, mountPath: /run/secrets/pdb-oidc, readOnly: true }
# and in the Pod spec (the file must be readable by the user the app runs as; when it
# runs non-root, set securityContext.fsGroup to its group):
# volumes:
#   - name: pdb-oidc
#     secret: { secretName: pdb-oidc, defaultMode: 0440 }
```

**Without env, in Settings.** *Settings → Security → Web access → Single sign-on →
Use*: fill in issuer, client ID and secret (the field help says where each value is
in Keycloak), confirm the public URL (prefilled with the address in the browser),
choose who decides about access, *Test connection*, *Save web access*. A new or
changed single sign-on setup takes effect only after a **test sign-in** in the same
browser with an account it allows; until then, and after a failed test, the old
setup stays. The same applies to turning off the password while single sign-on is
on. Changes to sign-in methods, the identity provider, access rules or session
lengths also need the current password, or a fresh single sign-on confirmation
(valid for 5 minutes). A committed change signs out every other browser. The client
secret is never shown again after saving.

### How sessions are checked

- Sessions are stored server-side in `/data/web-sessions.db`; the browser only holds
  a random ID (cookie `__Host-pdb_session` over HTTPS, `pdb_session` over plain
  HTTP). Signing out deletes the session on the server.
- Every `WEB_SESSION_SSO_RECHECK` (5 minutes) the app refreshes an SSO session at
  Keycloak with its refresh token, which the app keeps in memory only. The session
  ends when Keycloak refuses (user disabled, signed out in Keycloak, Keycloak
  session expired) or, when groups or roles are checked, when the new ID token no
  longer has them. A group change therefore takes effect within 5 minutes.
- After a container restart, SSO sessions end at their first check (the refresh
  tokens were only in memory); signing in again is one redirect.
- **`OIDC_AUTHZ=idp` without allow-lists:** a refresh does not run the Keycloak flow
  again. A user removed from the group keeps an open session (tested with Keycloak
  26.8.2) until Keycloak refuses a refresh (for example after you sign the user out
  in Keycloak: *Users → user → Sessions → Sign out*), Keycloak's SSO Session Max is
  reached (default 10 h), or `WEB_SESSION_SSO_MAX` (at most 12 h in this mode) is
  reached, whichever comes first. A new sign-in is refused by Keycloak at once. Set
  `OIDC_ALLOWED_GROUPS` too to close that gap.
- "Without use" counts every request, including the background refresh of an open
  tab. A download or other long request that has started is not cut off when its
  session ends.
- Keycloak back-channel logout is not supported; the periodic check ends a session
  that was signed out in Keycloak within `WEB_SESSION_SSO_RECHECK`.
- Signing out also signs out of Keycloak (`OIDC_IDP_LOGOUT`), without sending any
  token through the browser.

### Recovery

- **Identity provider down.** With `password,oidc` the password still works. With
  single sign-on alone, set `AUTH_METHODS=password` and `WEB_PASSWORD` (or remove
  the auth variables to fall back to Settings) and restart the container.
- **Locked out of a setup made in Settings.** Delete `web-auth.json` from the data
  volume; the change applies at once, no restart:

  ```sh
  docker exec proton-drive-backup rm /data/web-auth.json   # use your container name
  ```

  The app is then open (banner on every page) until you set protection again. For an
  install reachable from outside, set `WEB_PASSWORD` in the environment first, then
  delete the file. Do the same if the sign-in page says the file is damaged.
- **Forgot `WEB_PASSWORD`.** Change the variable and restart.

### Troubleshooting

- *"Sign-in is not configured correctly"*: the container log has a line
  `[web-auth] configuration error: <SETTING> …`.
- *Keycloak: "Invalid parameter: redirect_uri"*: Valid redirect URIs must be exactly
  `${PUBLIC_URL}/api/auth/oidc/callback`, and `PUBLIC_URL` must be the address you
  use in the browser.
- *"Your account is not allowed"*: the log names the groups and roles the ID token
  had. Usually "Add to ID token" is off for the mapper, or the full-path setting does
  not match `OIDC_ALLOWED_GROUPS`.
- *"does not support the periodic access check"*: the identity provider issued no
  refresh token, or no ID token on refresh while groups or roles are checked.
- *"The sign-in did not complete"*: more than 10 minutes passed, the sign-in was
  opened twice, or the browser blocked the `pdb_oidc` cookie (check that you use the
  `PUBLIC_URL` address).
- *"Cross-site request blocked"* behind a reverse proxy over plain HTTP: set
  `PUBLIC_URL`.

The protection works on your network; it does not replace TLS. Do not expose the
port to the internet. For access from outside use a VPN or an HTTPS reverse proxy,
and set `PUBLIC_URL`.

## Quick start

```bash
docker compose up -d
```

Then open http://localhost:3000. The bundled
[`docker-compose.yml`](docker-compose.yml) pulls the image from GHCR and
publishes container port 3000 on host port 3000; change the host port freely.
To build locally, uncomment `build: .` in that file.

Mount the folders you want to back up under `/sources`. Read-only is recommended,
because the app only reads them:

```yaml
services:
  proton-drive:
    container_name: proton-drive-backup
    image: ghcr.io/traktuner/docker-proton-drive-backup:latest
    ports:
      - "3000:3000"             # host:container
    volumes:
      - ./data:/data            # session and database; keep it to stay signed in
      - ./sources:/sources:ro   # folders to back up, shown in the left pane
    environment:
      - TZ=Europe/Vienna        # timezone for schedules (default UTC)
    restart: unless-stopped
```

### Several sources

Do not add nested mounts such as `/mnt/share:/sources/share:ro` while
`./sources:/sources:ro` is still active. `runc` creates each nested mountpoint
inside its parent mount, and if that subdirectory does not exist on the host, a
read-only parent makes the container fail to start with
`make mountpoint "/sources/...": read-only file system`
([#72](https://github.com/traktuner/docker-proton-drive-backup/issues/72)).
Use one of these two layouts instead.

(a) Mount the parent read-write and keep the nested data mounts read-only. The
parent directory itself is then writable from inside the container (the data in
the nested mounts is not), and `runc` leaves the created mountpoint directories
behind on the host.

```yaml
    volumes:
      - ./sources:/sources:rw
      - /mnt/nas/photos:/sources/photos:ro
      - /mnt/nas/documents:/sources/documents:ro
```

(b) Leave out the parent mount. Each share mounts directly into the image's
empty `/sources` directory, and nothing else is writable or visible.

```yaml
    volumes:
      - /mnt/nas/photos:/sources/photos:ro
      - /mnt/nas/documents:/sources/documents:ro
```

Either way, the shares appear as top-level folders in the left pane, and source
paths in a backup set are relative to `/sources` (for example `/photos/...`).

### Platforms

Images are published for `linux/amd64` and `linux/arm64`; `uname -m` must report
`x86_64` or `aarch64`. There is no 32-bit ARM build. Typical arm64 hosts are a
Raspberry Pi 4 or 5 on a 64-bit OS, Apple Silicon and generic arm64 Linux
servers. Most ARM Synology models cannot run Docker at all: Container Manager is
only offered on the x86 "+" models, which use the amd64 image.

## Using it

1. Open the UI, click **Connect Proton Drive** and finish the sign-in in the new
   tab, or copy the link to another device. The app continues once the session
   is live. Sign-in uses Proton's browser flow, so your password never reaches
   the app and no localhost callback is needed.
2. On the **Files** page, tick local files or folders on the left, open or create
   a target folder on the right, name the set, pick a mode and optionally a
   schedule and excludes, then click **Create backup set**.
3. Click **Run** on a set to upload now. Its status updates live.

You can add more source folders to an existing set while it is stopped: select
them on the left and open the set's editor. This keeps the set's catalog, so
unchanged files are not uploaded again. Existing sources cannot be removed this
way, overlapping sources are rejected, and a queued or running set stays locked.

## Backup modes

| Mode | What it does |
|---|---|
| Add new | Uploads files that are not on Drive yet. Never updates or deletes. Suits write-once archives. |
| Backup (recommended) | Uploads new files and re-uploads changed ones. Files you delete locally stay on Drive. |
| Mirror | Like Backup, but also moves files you deleted locally to the Drive trash, within the folders the set backs up. |
| Versioned | Keeps earlier versions and stores identical data only once. On Drive the set is encrypted data blocks, not single files; you browse and restore it with this app. See [Versioned backups](#versioned-backups). |

In Backup and Mirror, a changed file becomes a new revision of the same Drive
file, so earlier versions stay in Drive's version history. Folders are created on
Drive too, including empty ones.

### How changes are detected

The app records in a SQLite catalog (`/data/backup.db`) what Drive has confirmed
for each set, including the Drive node of every file and folder. An unchanged
file costs one `stat` and one indexed lookup: no Drive request and no file read.

A file counts as changed when its size differs, or when its modification time
differs by more than 2 seconds and its SHA-1 differs from the recorded one (for
catalogs from 0.x releases, from the one Drive stores). A change that keeps both
size and modification time is invisible to this check. To catch it, Shift-click
**Verify**: this reads every local file, compares its SHA-1 with Drive's, and the
next run re-uploads the mismatches. A plain **Verify** checks the catalog against
Drive and re-uploads anything that was deleted or changed there.

A file is recorded only after Drive confirmed the upload. If the container dies
between the confirmation and the record, the next run finds the same content on
Drive and records it without a second revision. A Drive item with the same name
that already holds the local content is adopted the same way.

The set's target folder is tracked by its Drive node, not its name. If you rename
it on Drive, the app follows. If it was moved, deleted or replaced by a new folder
with the same name, the run stops before writing and tells you; **Verify**
re-checks the set and starts it over if the folder is really gone.

## Versioned backups

A Versioned set keeps earlier versions of your files and stores identical data
only once. It suits many versions, duplicates, server data, database dumps and VM
images. Unlike the other modes, Drive does not hold your files one by one: it
holds encrypted, deduplicated data blocks. You browse versions and restore files
with this app (or, in an emergency, without it: see
[Restore without the app](#restore-without-the-app)).

The backup engine is [restic](https://restic.net) 0.20.0, which ships in the image.
The app runs it and stores its repository on Proton Drive through the same
Proton session as everything else. A Versioned set is a standard restic
repository.

### How a Versioned backup works

A Versioned backup is a **block backup**, not a file copy. The other modes (Add
new, Backup, Mirror) upload every file as a file, under its own name, so you can
open it in Proton Drive. A Versioned set never does that.

1. **Cut into blocks.** The engine reads each file and cuts it into pieces of about
   1 MiB on average. The cut points depend on the content, not on fixed offsets.
   If you insert a line at the start of a large file, only the pieces around the
   change are new; everything after it is cut the same way as before.
2. **Identical pieces are stored once.** Each piece is identified by its hash. A piece
   that is already in the repository is not uploaded again, wherever it came from:
   the same file in another folder, an unchanged part of a changed file, a copy,
   a renamed or moved file, or a file from an earlier version. Ten copies of a VM
   image or a daily database dump that changes a little cost far less than ten
   times the space and upload time.
3. **Pieces are bundled and encrypted.** Many pieces are collected into data blocks
   of about 32 MiB, encrypted with a key that comes from your recovery key, and
   uploaded as one file each. A folder of 100,000 small files becomes a few
   hundred uploads instead of 100,000, which is also kinder to Proton's request
   limits.
4. **A version is a small list.** At the end of a run the engine saves a snapshot: the
   list of folders, files and the pieces each file is made of. A new version
   costs only that list plus the new pieces. A run without changes saves no
   version.
5. **Restore reads only what it needs.** To restore one file, the app reads the
   list, finds the data blocks that hold its pieces, downloads those, and puts the
   file together. You do not download the whole backup.

What this means for you:

| | Add new / Backup / Mirror | Versioned |
|---|---|---|
| On Drive | Your files and folders, by name | A folder of encrypted data blocks whose names are hashes |
| Browse and open in Proton Drive | Yes | No: use **Versions** in this app |
| Earlier versions | Only Drive's revisions of a file (Backup, Mirror) | Every version, with your retention rule |
| Same data twice | Uploaded and stored twice | Stored once |
| Changed large file | The whole file again | The changed pieces |
| Moved or renamed file | Moved or copied on Drive | Nothing (no new pieces) |
| Many small files | One upload per file | Bundled into few uploads |
| Restore | Download from Drive, or any Proton client | This app, rescue mode, or restic with the recovery key |
| Without the recovery key | Files stay readable on Drive | Nobody can read the backup |
| Space on Drive | Size of the files (plus Mirror's trash) | Size of the unique data, plus the extra protection if on |

Good to know:

- **The first run uploads everything** (compressed and deduplicated, but still all
  of it). It is the longest run by far. Later runs upload only new pieces.
  **Stop** keeps what was uploaded, and the next run continues from there.
- **Deleting a version does not free space at once.** **Clean up** (weekly) removes
  versions that your rule no longer keeps and frees the data blocks that no
  remaining version uses. A block that is only partly used is rewritten when more
  than 10 % of the repository is unused; one run rewrites at most 4 GB.
- **Drive's own sharing, preview and search do not work** on the data blocks, and the
  Proton web app does not show your files or any version of them. Proton also
  encrypts what you upload, so the data is encrypted twice.
- **Do not edit, rename or delete anything** in the set's folder on Drive, not even
  single data blocks. The repository checks them (**Verify**), and **Extra
  protection** can rebuild a few lost blocks, but it is no reason to experiment.
- **The recovery key is the backup.** The blocks are useless without it.

**Create a set.** Pick the **Versioned** tile, choose sources and a Drive folder as
usual, then:

- **Keep versions**: Recommended (7 daily, 4 weekly, 12 monthly, 3 yearly), every
  version, or your own rule.
- **Extra protection**: Off, Standard (any 2 of 16 lost data blocks can be rebuilt,
  about 13 % more space) or High (any 4 of 16, about 25 %). Choose it when you
  create the set: switched on later, it covers new data at once, but data already
  stored only at about 4 GB per weekly maintenance.

Before the set is created, the app shows its **recovery key**. Without it nobody
can restore the backup, not even you. Copy it or download the recovery file (key
plus the repository's key file and config, about 1 KB), and keep it somewhere
else than this server. By default the app also keeps a copy in the backup folder
on Drive; anyone you share that folder with can then open the backup too.

**On Drive** the set is one folder, `<name> (versioned)`, with exactly two entries:

```
<name> (versioned)/
  ! DO NOT TOUCH - READ ME.txt
  backup data - do not modify/
    owner.json          which installation writes this backup
    repo/               the restic repository
    parity/             extra protection (if on)
    key/                copy of the recovery key (if on)
```

Do not rename, move or delete anything in it. If something was deleted by
mistake, restore it from the Drive trash and click **Verify**. The app also moves
a moved or trashed data block back by itself when it needs it.

**Runs.** A run reads the sources, uploads only data that is not stored yet, and
saves a new version at the end. A run without changes saves no version and costs
only a few Proton requests. Versioned sets have **Stop** instead of Pause: data
already uploaded is kept, and the next run uploads only what is missing. A run
that waits behind another one can be stopped before it starts. On `docker stop`
the app stops a running Versioned backup cleanly; give the container at least
30 seconds for that (`stop_grace_period: 60s` in the example compose file). If a
source is missing, is an empty mount point, or has far fewer files than the last
version (the Mirror safety share in Settings), the run saves no version. Use
**Run with “confirm sources”** if you removed the files on purpose.

**Maintenance** runs weekly (default Sunday 03:00, change it under **Edit**):
**Verify** reads 1/52 of the data each week, so every block is read once a year,
and **Clean up** removes versions that “Keep versions” no longer keeps and frees
their space. A scheduled backup ends a running maintenance cleanly; it continues
the next week. Both are also buttons in the set's row.

**Restore.** **Versions** shows every version and its files without contacting
Proton (the file list of the newest and recently opened versions is kept in the
database). Download one file, or one folder as ZIP. To restore a mixed selection
or a large folder, add a writable `/restore` volume (see
[`docker-compose.yml`](docker-compose.yml)): **Restore to folder** writes into a
new folder `/restore/<set>/<date-time>/` and never overwrites anything.

**Import** (Import → *Import existing versioned backup*) adds a Versioned backup
from Drive to this app, for example after a reinstall: open the Drive folder that
holds it on the right, then give the recovery key or the recovery file. If
another installation still writes to it, the app asks before it takes over; two
installations must never write the same backup.

**Delete** offers two choices: remove the set from this app (the backup stays on
Drive; you need the recovery key to use it again), or delete the backup and all
versions (the folder goes to the Drive trash).

**Local data** lives in `/data/archive/<set-id>/`: the key (mode 0600), the
engine's cache, a block cache (2 GB by default, **Edit → Advanced**) and spool
files of the running upload. **Settings → System → Versioned backups** shows the
cache size and clears it; the next run rebuilds it from Drive. If `/data` is lost,
import the backup again with the recovery key or file.

**Requests and memory.** One data block of about 32 MiB is uploaded at a time. The
engine keeps its index in memory: plan about 1 GiB for 1 TB of data on top of the
app's own memory.

## Restore without the app

You need the Proton sign-in and the recovery key or recovery file of the set.

**First way: rescue mode of the same image.** It needs no configuration and no old
data volume:

```bash
mkdir restore
docker run --rm -it -p 127.0.0.1:3005:3005 -v ./restore:/restore \
  ghcr.io/traktuner/docker-proton-drive-backup:latest rescue
```

Open http://127.0.0.1:3005, sign in to Proton, open the Drive folder that holds
`<name> (versioned)`, click **Import this backup**, give the recovery key or file,
then open **Versions** and restore into `/restore`.

**Second way: download and restic.** The data is a standard restic repository in
`<name> (versioned)/backup data - do not modify/repo`, and the recovery key is its
password. Download that `repo` folder with Proton's own apps (the Drive web app
or the desktop app), then run [restic](https://restic.net) on the local copy.
`--no-lock` keeps restic from writing to it:

```bash
restic -r ./repo --no-lock snapshots
restic -r ./repo --no-lock restore latest --target ./restored
```

Third-party tools such as rclone may work but are not supported.

If the repository's `config` or `keys/` file is lost on Drive, the recovery file
holds copies of both.

### Moved and renamed files

When a file was moved or renamed on disk, a run finds the recorded file with the
same size, modification time and SHA-1 that is gone from its old place. If there is
exactly one, Mirror moves (and renames) it on Drive, and Backup and Add new copy it
there (the old one stays, as these modes keep deleted files): no upload. A folder
whose files all moved together is moved as a whole in Mirror. In Mirror, moves
count toward the deletion safety share like deletions; when the share blocks the
deletion step, the moved files are uploaded instead. **Preview** shows such files as
uploads. `PDB_DETECT_MOVES=0` turns this off.

## Mirror safety

To Mirror, an offline NAS share or an unreadable folder looks like files that
were deleted locally. Mirror therefore moves items only to the Drive trash, where
they can be restored, and skips the deletion step entirely, with the reason
shown, when any of these is true:

- a source path is missing, or a source that was a mounted share last time is now
  a plain directory of the container (an offline NAS leaves an empty mountpoint
  behind);
- a source is empty although it held files last time. If you emptied it or
  changed the mounts on purpose, **Apply deletions** in the set's row confirms it
  once. Only a run whose sources looked fine updates this reference, so an
  offline share never becomes the new normal;
- an upload failed or a file was unreadable in this run;
- the run would remove more than the configured share of the catalog. The default
  is 30%; change or disable it in **Settings → Backup → Mirror safety**. The other
  checks cannot be disabled. A removed folder counts with everything recorded
  below it, so a vanished nested share or a moved top-level folder counts as most
  of the set, not as one entry.

Before trashing an item, the app reads it again from Drive, 90 items at a time,
right before they go to the trash. It must still be the node this backup
uploaded, in the same place and under the same name. If more than 30 seconds pass
between that read and the trash request, the items are read again first. An item
Drive does not return is kept and checked again on the next run. A folder
that also holds anything this backup did not upload is kept; only the backup's
own files inside it are trashed. **Preview** runs the same scan with the same
rules and shows what the next run would upload and delete, without changing
anything.

## Folders over Proton's item limit

Proton Drive accepts about 30,000 items per folder (API error 200300, "folder
limit reached"). When a backed-up folder reaches that limit, the rest of its files
go into a folder next to it named `<name> · part 2`, then `· part 3` and so on.
Nothing is skipped, and existing folders are never reorganised. Runs, revisions,
Mirror and Verify treat a folder and its parts as one.

The mapping is stored in the database; if it is lost, the parts are found again by
their names. In Mirror, a file deleted locally is trashed from whichever part
holds it, and a removed folder takes its parts with it, each identity-checked as
above. Parts are never merged back or rebalanced. If a part is deleted on Drive,
the next upload into that folder, or **Verify**, notices and uploads the missing
files again. To restore through Proton Drive's web app, copy the contents of the
parts back into one folder.

## What gets skipped

A single file never stops a backup. A file that cannot be backed up is skipped,
the run continues, and the set shows it under **N files skipped** with the reason.
A file is skipped when:

- Drive rejects its name. Proton allows 255 characters per name. Linux already
  limits names to 255 bytes, and names with special characters such as
  `Movie [1080p].mkv` work, so this is rare.
- It cannot be read (permission or I/O error). In Mirror this also blocks the
  deletion step, so an unreadable file is never mistaken for a deleted one.
- It is hidden (a dotfile such as `.env` or `.config`) and the set's **Include
  hidden files** option is off, which is the default. As with excludes, turning
  the option off later leaves hidden items already on Drive alone; Mirror does
  not trash them.
- It is a symbolic link. Links are not followed, to avoid loops, duplicates and
  targets outside the share. Each link is listed with the run, and in Mirror a
  link never causes the file or folder it replaced to be trashed. To back up a
  link's target, add the target as a source.

## Check on Drive

**Check on Drive** in a set's row checks what is on Drive against what the set
uploaded, with the Proton Drive SDK's own checks:

- **Quick check**: every file and folder on Drive is compared with the backup
  record (name, size, SHA-1), signatures and metadata are checked, and the first
  block of every file (up to 4 MiB) is downloaded and decrypted. For files
  smaller than 4 MiB that is the whole file: on a set of photos or documents a
  quick check downloads nearly as much as a full one. The dialog shows how much.
- **Full check**: the same, and every byte is downloaded and verified.

The result is a short list in plain words ("12 files differ from the backup
record", "3 items cannot be decrypted") and stays on the set until the next
check. Items on Drive that the set did not upload (for example files excluded
later) are listed but are not an error. A check changes nothing.

The check runs **in the background on the server**:

- You can close the dialog or the browser. The set's row shows the progress
  ("1,200 of 394,000 items · 5.2 items/s · about 21 h left") with **Stop check**.
- **Backups and restores come first.** While any set runs, restores, downloads or
  runs a test restore, the check pauses and then continues. After a run of the
  checked set (or of a set whose folder lies inside it, or contains it), it first
  lists the folders it was working on again, since the run may have changed them.
  (A single folder so large that listing it takes longer than the time between
  two runs of the set is only checked once the runs leave it enough time.)
- **Changes on Drive during the check are followed**, also changes made outside
  the app (in Proton's own apps or in the app's Drive browser). The check reads
  Proton's list of changes on Drive every 30 seconds and before the result. A
  folder that changed after the check passed it is listed and compared again,
  and the items in it that changed are checked again (they count again in
  "n of N"). A folder sent to the trash is never checked in the trash; a folder
  created again under the same name is checked from the start. Before the
  result, the check reads the changes up to that moment until a read brings
  nothing new for the set. If Drive keeps changing the set's folder (three reads
  in a row, not counting changes made by the app's own runs), or Proton cannot
  say what changed (for example when it asks apps to reload everything), the
  result is "Drive changed during the check": check again. It is never "ok".
- **Folders continued in "&lt;name&gt; · part N"** (Proton allows a limited number of
  items per folder) are compared with the backup record as one folder: a file is
  missing only when it is in none of the parts. Parts the record lost are found
  by name next to the folder (not for the set's own folder: there, files in
  unknown parts show as missing).
- **Slow-downs and outages:** when Proton asks the
  app to slow down (429 or server errors), the check pauses and then checks one
  item at a time for a while (folder listings go on, up to three at a time). While Proton cannot be reached at all, the check
  waits and tries again (for about 2 hours) instead of reporting
  the items as unreachable.
- **Sign-in:** a check starts only while the app is signed in to Proton. After a
  sign-out it waits and continues after the next sign-in.
- **If the set changes** during the check (its folder on Drive or its target),
  the check ends with "could not run": start it again.
- **After a restart** (container update, `docker stop`) the check continues where
  it stopped, about a minute after the start; it first reads what changed on
  Drive while it waited. Until it is complete, it never shows a result, so an
  interrupted check is never reported as "ok".
- **Stop check** ends it and keeps what it found so far, with how far it got.
- One set is checked at a time.

How long it takes: the dialog shows an estimate before you start ("About 19 h
for 394,000 items"). Above 10,000 items you confirm the start a second time. On
the test account a quick check needed about 0.2 s per item with four items at a
time (`PDB_CHECK_PARALLEL`, default 4, at most 8): about 3 minutes for 1,000
files. A full check also downloads every byte.

## Test restore

**Test restore** (under **Check on Drive**) downloads 5 random backed-up files from Drive,
decrypted exactly as a restore would, and compares them byte for byte with the
originals. It changes nothing and can run during a backup. Files over 512 MiB are
not sampled, and files that changed locally since the backup are skipped. The API
accepts up to 200 files: `POST /api/backup-sets/<id>/restore-test?files=N`.

## Scheduling

Each set runs manually (off), hourly, daily or weekly. Schedules use the
container's local time, so set `TZ` (default UTC). A run missed while the
container was off is caught up once, on the next check. Scheduled runs wait while
the app is signed out or the Proton account is unconfirmed, and start as soon as
that is resolved.

## Declarative config

To create backup sets without the UI, mount a `/config` directory with a
`backup-sets.yaml` (or `.yml` or `.json`). The container imports it on every
start, matching sets by name, so importing the same file again changes nothing.
Only the keys the file contains are changed; a key it leaves out keeps the set's
current value. Get the format with **Export** on the Files page. You still sign in
once in the browser. See volume `(4)` in [`docker-compose.yml`](docker-compose.yml).
Versioned sets appear in the export under `versionedSets` for reference, without
their keys; importing a config never creates them (use *Import existing versioned
backup*).

## Settings

**Backup → Uploads → Parallel uploads** sets how many files upload at once:
1 to 5, default 5. Five is the SDK's own limit, which also caps file data in
flight at 40 MiB, so large files use less of it; more parallel uploads help most
with many small files. A change applies to a running backup.

The setting is the upper limit. When Proton answers "too many requests" (HTTP
429), a backup halves the number of parallel uploads, down to 1, and adds one
again after each minute without such an answer, up to the setting. The run log
records each change, and `/api/diagnostics` shows the current number.

Before 2.0.0 the default was 2. A value that was saved before 2.0.0 is kept, also a
saved 2, because it may have been chosen on purpose (for example to use less
memory); older releases also saved it when only the speed limit was changed. If you
never changed the upload settings, the new default 5 applies. To use it after an
upgrade, move the slider to 5.

**Backup → Uploads → Limit upload speed** caps how fast backups read files for
upload, in KB/s, shared by all parallel uploads. The minimum is 50 KB/s. The app
throttles its own uploads, so it needs no extra Linux capability, never slows the
web UI, and applies a change within a second, also to a running backup. The
`cap_add: [NET_ADMIN]` that 0.x releases needed for this can be removed.

**Backup → Mirror safety** sets the deletion threshold described in
[Mirror safety](#mirror-safety).

**Display → Text size** scales the whole interface. It is stored per browser.

**Security → Web access** sets the optional password and single sign-on, or shows
them read-only when the container configuration sets them. See
[Web access](#web-access-password-and-single-sign-on).

**System** shows the app, image and SDK versions, whether a newer release is
available, the timezone and the mount paths.

## Memory and performance

One Node.js process runs the web UI, the scheduler, the backup engine and the SDK.
It uses about 60 MiB when idle, signed in or out. During a run, memory is bounded:

- a fixed number of files is in flight (the parallel uploads setting);
- each file is streamed from disk in 1 MiB chunks into the SDK's 4 MiB encryption
  blocks, and the SDK keeps at most 6 encrypted blocks ready per file (upstream
  default 15, see `PDB_SDK_BUFFERED_BLOCKS`);
- photo thumbnails are decoded at most `min(cores − 1, 4)` at a time (24 MP JPEGs,
  measured: about 35 MiB and one core per decode);
- the local scan runs in a separate thread with one batch in flight;
- the catalog lives in SQLite, not in memory.

A fast disk with a slow uplink does not make memory grow; the scan waits for the
uploads. To use less memory, lower the parallel uploads, lower
`PDB_SDK_BUFFERED_BLOCKS`, or turn on **Skip thumbnails** for a set.

### Tuning for your connection

Three settings decide how much happens at once: **Parallel uploads** (files, 1 to
5), `PDB_SDK_BUFFERED_BLOCKS` (blocks of one file) and **Skip thumbnails** (per
set).

**`PDB_SDK_BUFFERED_BLOCKS` sets how many 4 MiB blocks of one file are ready to
upload, and through that how many upload at the same time.** The SDK allows 5 blocks
uploading per file, but it checks that limit only before it asks for the next
upload tokens, and then it starts every block that is ready in one go. So a file has
up to 4 + `PDB_SDK_BUFFERED_BLOCKS` blocks uploading: the setting adds to the SDK's 5
and cannot lower it below 5. Measured with the SDK's own uploader against a fake
network that takes 400 ms per block (`test/bench/perf/block-parallelism.mjs`):

| `PDB_SDK_BUFFERED_BLOCKS` | 1 | 2 | 3 | 6 (default) | 15 (upstream) |
|---|---|---|---|---|---|
| Blocks uploading at once, peak | 5 | 6 | 7 | 10 | 19 |

Memory per file grows with the setting: about 2 × setting + 5 blocks are held at
the peak (the production measurement behind patch 7 was about 400 MB for one file
at 15). The SDK starts a new file only while the files already running add up to
less than 40 MiB, so a big file is uploaded alone: for big files this setting is the
only parallelism you have. For many small files, **Parallel uploads** is.

| Connection | Recommendation | Basis |
|---|---|---|
| About 10 Mbit/s up | `PDB_SDK_BUFFERED_BLOCKS=2`, **Parallel uploads** 1 or 2, **Skip thumbnails** on for photo sets | Estimate, not measured: one 4 MiB block takes about 3.4 s at 1.25 MB/s, so a few blocks in flight already keep the line full and more only hold memory. The setting cannot go below 5 blocks uploading (see above). Skipping thumbnails saves up to 1.1 MB per photo (the size limits in the code are 64 KiB and 1 MiB) and, for files above the 128 KiB small-file limit, one upload request per thumbnail; Proton's apps then show no preview |
| About 1 Gbit/s up | Keep the default `6`; **Parallel uploads** 3 to 5 for many files; leave thumbnails on | Measured on this project's test machine (8 cores, Xeon Gold 6252, no SHA-NI) with an emulation of the SDK's per-block work (read, SHA-1, encrypt, sign, verify; no network, `test/bench/perf/upload-pipeline.mjs`): about 50 to 60 MB/s (400 to 480 Mbit/s), using about 2 cores. That is below 1 Gbit/s, so the CPU limits first and more blocks in flight do not help. What Proton's servers accept per account is not measured here |

Faster CPUs and more cores move the CPU limit up; the numbers are for that one
machine. The upload speed limit in **Settings** works at any speed.

The scan reads file metadata one file after the other on a local disk and many at
once on a network share (NFS, SMB). It measures the first files and measures again
every 4096 files, so a walk that crosses from a local folder into a slow mount
switches. Each measurement takes 16 single stats on a share, so on a very
slow share it costs a little (about 1 %, estimate). The current choice is in `/api/diagnostics` (`statParallel`,
`statSwitches`, `statProbeUs`) and in the run log.

## Network outages

When Proton cannot be reached (router restart, DNS down, no route), a running
backup waits for the network instead of failing. The run shows *waiting for the
network*, and each upload continues where it stopped: the blocks already uploaded
are kept, and the file does not start over. The wait ends when the network is
back, when you cancel the run, when you sign out, or after 30 minutes without a
connection to that Proton server (`PDB_OFFLINE_WAIT_MINUTES`). After that,
requests fail as before, and the files that could not be uploaded are retried on
the next run.

Only failures to connect are waited out. TLS and certificate errors, error answers
from Proton and connections that break after the request was sent are handled as
before. Only backup runs wait: the Drive browser in the web UI, Versioned sets and
Check on Drive fail as before. The Mirror steps that rely on a check made just
before (moving items to the Drive trash, moves and renames of moved files) and
server-side copies never wait: they fail, nothing is moved or deleted, and the
next run tries again.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `TZ` | `UTC` | Timezone for schedules |
| `DB_PATH` | `/data/backup.db` | SQLite database |
| `LOCAL_ROOT` | `/sources` | Folder shown in the left pane |
| `CONFIG_DIR` | `/config` | Directory searched for `backup-sets.yaml`, `.yml` or `.json` |
| `PROTON_DRIVE_CACHE_DIR` | `/data/proton` | Holds the session file `auth-session.json`; must persist |
| `HOME` | `/data/proton` | Kept on the writable `/data` volume so a read-only root and a non-root user both work |
| `PUID` / `PGID` | unset | If set and the container starts as root, chown `/data` and drop to this user and group |
| `AUTH_METHODS`, `WEB_PASSWORD`, `PUBLIC_URL`, `OIDC_*`, `WEB_SESSION_*` | unset | Password and single sign-on for the web UI and API. See [Web access](#web-access-environment-variables) |
| `GITHUB_REPO` | `traktuner/docker-proton-drive-backup` | Repository for the update check; change it if you run a fork |
| `PROTON_DRIVE_BASE_URL` | SDK default | Proton API host. Do not change |
| `UV_THREADPOOL_SIZE` | `16` | Parallel `stat()` calls, which helps NFS and SMB sources |
| `PDB_SDK_BUFFERED_BLOCKS` | `6` | Encrypted 4 MiB blocks kept ready per file (upstream 15); up to 4 more than this upload at once. Lower uses less memory. See [Tuning for your connection](#tuning-for-your-connection) |
| `PDB_ENTITY_CACHE` / `PDB_CRYPTO_CACHE` | `5000` / `200` | Entries in the SDK's node and key caches |
| `PDB_OFFLINE_WAIT_MINUTES` | `30` | How long a backup waits for the network during an outage before requests fail. `0` turns the wait off. See [Network outages](#network-outages) |
| `PDB_DIR_BACKLOG_CAP` | `100000` | Empty folders queued for creation before the scan waits (about 10 MiB per 100,000) |
| `PDB_ENABLE_DOWNLOAD` | unset | `1` enables `GET /api/drive/download`, for tests and diagnostics. It exposes Drive content to anyone who can reach the port |
| `PDB_DEBUG` | unset | `1` logs SDK requests and debug messages |
| `RESTORE_DIR` | `/restore` | Target of "Restore to folder" for Versioned sets (optional writable volume) |
| `PDB_DETECT_MOVES` | on | `0` uploads moved or renamed files again instead of moving or copying them on Drive |
| `PDB_SMALL_FILE_UPLOAD` | on | `0` turns off the one-request upload of files under 128 KiB |
| `PDB_PACK_SIZE_MIB` | `32` | Size of the data blocks of Versioned sets, 4 to 128 MiB |
| `PDB_PACK_UPLOADS` | `2` | Data blocks of a Versioned set uploaded at the same time, 1 to 3. Two measured as fast as the file mode (5.0 against 4.9 MB/s on 2 GB, one alone 4.0): the SDK starts another upload only while less than 40 MiB are in flight, so a third rarely adds anything |
| `PDB_ARCHIVE_DIR` | `/data/archive` | Where Versioned sets keep their local working state (restic cache, indexes). Keep it on the persistent volume |
| `PDB_INDEXED_VERSIONS` | `3` | Versions of a Versioned set whose file list the app keeps ready for browsing |
| `PDB_FOLDER_SIZE_TIMEOUT_MS` | `300000` | Time limit of the request for Proton's folder size ("On Drive: X") |
| `PDB_MOVE_CAP` | `20000` | Moved or renamed files held in memory per run before the rest is uploaded as new |
| `PDB_UPLOAD_RETRY_BASE_MS` | `2000` | First wait before an upload is retried (doubles each time) |
| `PDB_RATE_LIMIT_COOLDOWN_MS` | `60000` | Quiet time without a 429 before the number of parallel uploads grows by one again |
| `PDB_IDENTITY_WINDOW_MS` | `30000` | How old a read of a Drive item may be when Mirror trashes or moves it. Older reads are repeated first |
| `PDB_OFFLINE_RETRY_MS` / `PDB_NETWORK_TICK_MS` | `5000` / `2000` | During a network outage: pause between connection attempts / refresh of the status line |
| `PDB_MAX_REPACK`, `PDB_COMPACT_BUDGET`, `PDB_COMPACT_MIN_SHARE`, `PDB_VERIFY_PARTS`, `PDB_ARCHIVE_HOLD_MS`, `PDB_ARCHIVE_RETRY_MS` | `4G`, `4 GiB`, `0.25`, `52`, built in | Maintenance of Versioned sets (repack size, repair budget and threshold, verification parts, lock hold and retry times). The defaults are meant for everyone; change them only on advice |
| `PDB_SCAN_FORCE_PARALLEL` | unset | `1` makes the scan of local folders always stat in parallel (testing) |

`PROTON_DRIVE_CLI`, `PROTON_DRIVE_CREDENTIALS_STORE`, `PROTON_DRIVE_LOG_LEVEL` and
`BUN_JSC_forceRAMSize` were used by the 0.x releases and are now ignored. Leaving
them in a compose file does no harm.

## Hardening

[`docker-compose.yml`](docker-compose.yml) sets `no-new-privileges` and
`cap_drop: ALL` by default and documents two stronger modes you can turn on. CI
boots every documented mode on each push and pull request to `main`
([`test/deployment/smoke.sh`](test/deployment/smoke.sh)).

Read-only root filesystem: the app writes only to `/data`. Add two tmpfs mounts
for `/tmp` and the Next.js cache:

```yaml
    read_only: true
    tmpfs:
      - /tmp
      - /app/.next/cache
```

`/config` is only read; leave it out or mount it `:ro`.

Non-root user, option (a): run the container as your UID with `user:`. The image
works with any UID, but the host directory bound to `/data` must already be
writable by it. `/sources` stays read-only. Because `HOME` is on `/data`, this
works together with `read_only: true`.

```bash
sudo chown -R 1000:1000 ./data
```

```yaml
    user: "1000:1000"
```

Non-root user, option (b): set `PUID` and `PGID` when you cannot chown the bind
mount yourself. The container starts as root, chowns `/data` to those IDs and
then drops to that user with `setpriv` before starting the app. Do not combine
this with `user:` or `read_only`, because it has to start privileged.

```yaml
    environment:
      - PUID=1000
      - PGID=1000
```

On some hosts with NFSv4 ACLs, the Docker daemon fails with `chmod … operation not
permitted` while creating a bind-mount source. That happens in the daemon, not in
the container; create the mount directories beforehand with the right owner.

## Upgrade, SDK updates and releases

[docs/UPGRADE.md](docs/UPGRADE.md) covers moving from a 0.x (CLI) release to 1.x
and rolling back. The first 1.0 start saves the old database and session before it
changes anything.

The SDK is bundled into one file (`dist-proton/runtime.mjs`) and pinned to an
exact upstream release in `package.json`. A daily workflow opens a pull request
when a newer SDK is published. The footer, Settings, the image labels and
`GET /api/version` show the SDK version. See
[docs/SDK-UPDATE.md](docs/SDK-UPDATE.md).

A release is a git tag `vX.Y.Z` with notes in `docs/releases/vX.Y.Z.md`; a commit
on `main` does not change `latest`. Full notes for each version are on the
[Releases page](https://github.com/traktuner/docker-proton-drive-backup/releases).
See [docs/RELEASING.md](docs/RELEASING.md).

| Built from | Image tags |
|---|---|
| Release tag `vX.Y.Z` | `X.Y.Z`, `X.Y`, `X`, `latest`, plus `X.Y.Z-1` so 0.x containers see the update |
| Release candidate `vX.Y.Z-rc.N` | `X.Y.Z-rc.N` |
| Push to `main` | `main`, `<sha>` (untested) |
| Manual run on a branch | `<branch>`, `<sha>` (untested) |

Pin `:2` to follow all 2.x releases, `:2.0` for 2.0.x fixes only, or an exact
version such as `:2.0.0`. The 0.x releases were tagged `<cliVersion>-<revision>`, for example
`0.9.0-21`.

## API

Without [web access protection](#web-access-password-and-single-sign-on), all
routes are unauthenticated. With it, every route except `/api/health` and the
sign-in routes needs the session cookie (or HTTP Basic auth with the password).

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/auth/login` | Start sign-in; returns `signInUrl` |
| GET | `/api/auth/status` | `{ authenticated, loginState, signInUrl, error }` |
| POST | `/api/auth/confirm` | Confirm the signed-in account for the backup sets |
| POST | `/api/auth/logout` | Sign out |
| GET | `/api/local/list?path=` | List local files under `LOCAL_ROOT` |
| GET | `/api/local/size?path=` | Stream size and file count of a selection (server-sent events) |
| GET | `/api/drive/list?path=` | List a Drive folder |
| POST | `/api/drive/folder` | Create a Drive folder |
| POST | `/api/drive/trash` | Trash a Drive item; refuses a backup target or a folder that contains one |
| POST | `/api/drive/refresh-cache` | Drop cached Drive listings |
| GET | `/api/drive/revisions?path=` · `?node=` | Revisions of a Drive file ("Earlier revisions" in the Drive pane) |
| GET | `/api/drive/revisions/download?revision=&name=` | Download one revision (decrypted, verified, streamed) |
| POST | `/api/drive/revisions/restore` | Make an earlier revision current again `{ revision, node }` |
| GET | `/api/drive/download?revision=` | Download a revision; disabled unless `PDB_ENABLE_DOWNLOAD=1` |
| GET/POST | `/api/backup-sets` | List or create backup sets |
| GET/PATCH/DELETE | `/api/backup-sets/:id` | Read, update or delete a set |
| POST | `/api/backup-sets/:id/source-paths` | Add source folders to a stopped set |
| POST | `/api/backup-sets/:id/run` | Run a set; `?confirmSources=1` confirms an emptied or re-mounted Mirror source once |
| POST | `/api/backup-sets/:id/cancel` · `/pause` | Cancel or pause a running set |
| POST | `/api/backup-sets/:id/verify` | Check the catalog against Drive; `?content=1` also compares the SHA-1 of every file |
| POST | `/api/backup-sets/:id/dry-run` | Preview the next run |
| POST | `/api/backup-sets/:id/restore-test?files=` | Test restore (default 5 files, at most 200) |
| GET/POST/DELETE | `/api/backup-sets/:id/drive-check?level=quick\|full` | Check on Drive: state and last result, start, cancel |
| GET/POST | `/api/config` | Export or import backup sets as YAML |
| GET/POST | `/api/versioned-sets` | List Versioned sets, or create one from a draft |
| POST | `/api/versioned-sets/draft` | New recovery key (nothing is created yet); `GET …/draft/:id/recovery-file` downloads its recovery file |
| POST | `/api/versioned-sets/import` | Import an existing Versioned backup (`secret` = key or recovery file) |
| GET/PATCH/DELETE | `/api/versioned-sets/:id` | Read, update or delete (`{ mode: "remove" \| "delete" }`) |
| POST | `/api/versioned-sets/:id/run` · `/stop` · `/verify` · `/cleanup` · `/repair` | Run, stop, maintain or repair |
| GET | `/api/versioned-sets/:id/versions` · `/tree` · `/file-versions` | Versions and their files (no Proton request) |
| GET | `/api/versioned-sets/:id/download?snapshot=&path=&kind=file\|zip` | One file, or one folder as ZIP |
| POST | `/api/versioned-sets/:id/restore` | Restore into `/restore/<set>/<date-time>/` |
| POST | `/api/versioned-sets/:id/recovery-key` | Show the key or (`?file=1`) the recovery file; needs the web password or the set name |
| GET | `/api/settings` | Settings, versions and account |
| GET/POST | `/api/settings/uploads` | Read or change parallel uploads and the speed limit |
| GET/POST | `/api/settings/mirror-safety` | Read or change the Mirror deletion threshold |
| GET | `/api/settings/check-updates` | Check for a newer image and SDK notices |
| GET | `/api/quota` | Drive storage use |
| GET | `/api/version` | App, image and SDK version |
| GET | `/api/diagnostics` | Memory, request and cache counters (no secrets) |
| GET | `/api/health` | Health check used by the image (always open) |
| GET | `/api/web-auth` | `{ methods, password, sso, signedIn, user, configError }` (always open) |
| POST | `/api/web-auth/login` | Sign in with `{ password }`; sets the session cookie (always open) |
| POST | `/api/web-auth/logout` | Sign this browser out; answers `{ redirect }` with the identity provider's sign-out URL for SSO (always open) |
| GET | `/api/auth/oidc/login` · `/callback` · `/logout` | Single sign-on start, redirect URI, sign-out at the identity provider (always open) |
| GET | `/api/web-auth/access` | Web access status for Settings (never contains the client secret) |
| POST/DELETE | `/api/web-auth/password` | Set or change the Settings password `{ password, current }`, or turn it off `{ current }`. 403 when env decides |
| POST/DELETE | `/api/web-auth/config` | Save `{ methods, oidc, sessions, currentPassword }`, or discard a staged change. 403 when env decides |
| POST | `/api/web-auth/config/test` · `/reauth` · `/oidc/discover` | Start the test sign-in or an SSO confirmation; test the connection to an issuer |

## Troubleshooting

- "Proton session expired" right after upgrading from 0.x: Proton did not accept
  the old session. Click **Reconnect** and sign in once; your sets are untouched.
  If the session expires later, a banner offers the same reconnect, and a running
  backup stops with a message.
- Backups wait for "Confirm the Proton account": see
  [docs/UPGRADE.md](docs/UPGRADE.md).
- The left pane is empty: mount your folders into `/sources`.
- A Mirror run reports a missing or empty source: check the mount on the host.
  Nothing was deleted. If you emptied the folder on purpose, click **Apply
  deletions** in the set's row.
- The container is OOM-killed during a backup: lower the parallel uploads, or turn
  on **Skip thumbnails** for photo sets, or lower `PDB_SDK_BUFFERED_BLOCKS`. See
  [Memory and performance](#memory-and-performance).
- For a bug report, include the output of `GET /api/version`. It shows the app
  version, image tag, SDK version, upstream commit and the exact `x-pm-appversion`
  the app sends to Proton, which has the form
  `external-drive-traktuner_proton_drive_backup@<version>-stable+<commit>`.

## Development

```bash
npm install            # Node 26 (built-in node:sqlite, no native build)
npm run dev            # http://localhost:3000, builds the SDK bundle first
npm run build          # SDK bundle and production build (standalone output)
npm run typecheck      # the app and the SDK boundary against the pinned SDK types
npm test               # SDK pin check and vitest (engine regression suite on a fake Drive)
npm run test:smoke     # boot every documented deployment mode (needs an image)
npm run test:upgrade   # upgrade from the last published 0.x image, see test/upgrade
npm run sdk:update -- <version>   # see docs/SDK-UPDATE.md
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the typecheck and
the vitest suite, then the upgrade test from the last published 0.x image
([`test/upgrade/upgrade.sh`](test/upgrade/upgrade.sh)) and the deployment smoke
test. The smoke test starts the container in every documented mode (default,
hardened, read-only, non-root, read-only with non-root, PUID/PGID and both
multi-source layouts) and fails if one does not start and initialise. Tests
against real Proton Drive use a dedicated account:
[`test/live/live.sh`](test/live/live.sh) and
[`test/live/takeover.sh`](test/live/takeover.sh).

### Project structure

```
src/
  app/
    onboarding/page.tsx   # sign-in
    files/page.tsx        # two-pane set builder
    api/…                 # route handlers
  components/
    FilePane.tsx          # local and Drive browser
    BackupSets.tsx        # set list and actions
    AuthProvider.tsx      # session state and reconnect
  server/
    proton/runtime.ts     # the only file that imports the SDK
    proton/types.ts       # the small contract the rest of the app uses
    proton/vendor/        # pinned upstream account module and UPSTREAM.json
    drive.ts              # runtime loader, paths, sign-in, account binding
    engine.ts             # backup engine (add, backup, mirror), preview, verify, test restore
    archive/              # Versioned sets: restic REST adapter, catalog, runs, parity
    scheduler.ts          # in-process scheduler
    local.ts              # local browsing and the scanner thread
    db.ts                 # SQLite (node:sqlite) and schema migration
    runner.ts             # runs a backup set
Dockerfile · docker-compose.yml · docker-entrypoint.sh
```

## License

[MIT](LICENSE) © traktuner.

The image includes [restic](https://github.com/restic/restic) (BSD 2-Clause, ©
Alexander Neumann and contributors; license in `/usr/share/doc/restic/LICENSE`).
The image bundles the Proton Drive SDK, `@protontech/crypto` and Proton's account
module (MIT, © Proton AG; see `dist-proton/runtime.mjs.LEGAL.txt` and
`src/server/proton/vendor/account/LICENSE.md`). Using Proton's services is subject
to Proton's terms; see the SDK's usage guidelines for third-party apps.

"Proton", "Proton Drive", "Proton Mail" and related names and logos are trademarks
of Proton AG. This project uses them only to name the software it works with and
is not affiliated with, endorsed by or sponsored by Proton AG.
