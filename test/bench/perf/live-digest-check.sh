#!/usr/bin/env bash
# Runs live-digest-check.ts against real Proton Drive (TEST account only). See README.md.
set -euo pipefail
ROOT=${ROOT:-$(cd "$(dirname "$0")/../../.." && pwd)}
: "${CHECK_SESSION_DIR:?directory that holds auth-session.json of the TEST account (used exclusively; never copied)}"
: "${CHECK_ACCOUNT_EMAIL:?e-mail of the TEST account; the check refuses any other account}"
[ -f "$CHECK_SESSION_DIR/auth-session.json" ] || { echo "no auth-session.json in $CHECK_SESSION_DIR (this script never logs in)" >&2; exit 2; }
WORK=$(mktemp -d "${TMPDIR:-/tmp}/pdb-live-digest-XXXXXX")
trap 'rm -rf "$WORK"' EXIT
(cd "$ROOT" && node scripts/build-proton.mjs >/dev/null)
(cd "$ROOT" && node -e '
  const { build } = require("esbuild");
  build({ entryPoints: ["test/bench/perf/live-digest-check.ts"], outfile: process.argv[1], bundle: true, platform: "node", format: "esm",
    target: "node26", alias: { "@": "./src" }, logLevel: "warning",
    banner: { js: "import { createRequire } from \"node:module\"; import { fileURLToPath as __f } from \"node:url\"; const require = createRequire(import.meta.url); const __dirname = __f(new URL(\".\", import.meta.url));" } })
    .catch(() => process.exit(1));
' "$WORK/check.mjs")
export CHECK_WORK_DIR="$WORK"
export DB_PATH="$WORK/check.db"
export LOCAL_ROOT="$WORK/sources"
mkdir -p "$LOCAL_ROOT"
export PROTON_DRIVE_CACHE_DIR="$CHECK_SESSION_DIR"
export PROTON_RUNTIME="$ROOT/dist-proton/runtime.mjs"
node "$WORK/check.mjs"
