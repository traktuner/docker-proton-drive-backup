#!/usr/bin/env bash
# OIDC integration test against a real Keycloak (pinned image) in a container.
#
#   npm run build && test/oidc/keycloak.sh
#
# Runs Keycloak and the built app on 127.0.0.1 only, imports test/oidc/realm.mjs
# (random passwords and client secrets per run), drives the browser flows with
# test/oidc/flow.mjs and removes the container and the work dir afterwards.
# Env: CONTAINER (podman|docker, default: podman if present), KC_PORT (39380),
# APP_PORT (39310), WORK_DIR (default: a new dir under $TMPDIR).
set -euo pipefail

KC_IMAGE="quay.io/keycloak/keycloak:26.8.2"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CONTAINER="${CONTAINER:-$(command -v podman >/dev/null 2>&1 && echo podman || echo docker)}"
KC_PORT="${KC_PORT:-39380}"
APP_PORT="${APP_PORT:-39310}"
WORK="${WORK_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/pdb-oidc-it.XXXXXX")}"
NAME="pdb-oidc-kc-$$"

[ -f "$ROOT/.next/standalone/server.js" ] || { echo "build first: npm run build" >&2; exit 2; }
mkdir -p "$WORK/import"

cleanup() {
  "$CONTAINER" rm -f "$NAME" >/dev/null 2>&1 || true
  [ -n "${KEEP_WORK:-}" ] || rm -rf "$WORK"
}
trap cleanup EXIT

rand() { node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("base64url"))'; }
export KC="http://127.0.0.1:$KC_PORT" APP="http://127.0.0.1:$APP_PORT" WORK
export KC_ADMIN_PASSWORD="$(rand)" CLIENT_SECRET="$(rand)" CLIENT_SECRET_IDP="$(rand)"
export PW_ALICE="$(rand)" PW_BOB="$(rand)" PW_CAROL="$(rand)" WEB_PW="$(rand)"

node --input-type=module -e "
  import { buildRealm } from '$ROOT/test/oidc/realm.mjs';
  import fs from 'node:fs';
  const e = process.env;
  fs.writeFileSync('$WORK/import/pdb-test-realm.json', JSON.stringify(buildRealm({
    app: e.APP, secret: e.CLIENT_SECRET, secretIdp: e.CLIENT_SECRET_IDP,
    passwords: { alice: e.PW_ALICE, bob: e.PW_BOB, carol: e.PW_CAROL },
  })), { mode: 0o644 });
"

echo "Starting $KC_IMAGE ($CONTAINER) on 127.0.0.1:$KC_PORT"
# The realm is copied in (no bind mount: works with rootless podman and 0700 work dirs).
KC_BOOTSTRAP_ADMIN_PASSWORD="$KC_ADMIN_PASSWORD" "$CONTAINER" create --name "$NAME" -p "127.0.0.1:$KC_PORT:8080" \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD \
  "$KC_IMAGE" start-dev --import-realm --http-port=8080 >/dev/null
chmod 755 "$WORK/import"
"$CONTAINER" cp "$WORK/import" "$NAME:/opt/keycloak/data/"
"$CONTAINER" start "$NAME" >/dev/null

for i in $(seq 1 120); do
  if curl -fsS "$KC/realms/pdb-test/.well-known/openid-configuration" >/dev/null 2>&1; then break; fi
  if [ "$i" = 120 ]; then echo "Keycloak did not start" >&2; "$CONTAINER" logs "$NAME" 2>&1 | tail -40 >&2; exit 2; fi
  sleep 2
done
echo "Keycloak is up"

node "$ROOT/test/oidc/flow.mjs"
