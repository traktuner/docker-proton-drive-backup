#!/usr/bin/env bash
# Phase 0 spike of the Versioned mode against REAL Proton Drive (dedicated test
# account only). Bundles test/live/spike.ts with the real SDK runtime and runs one
# measurement command. See docs/design/versioned-backup.md §15.
#
#   SPIKE_DIR=/path/to/workdir test/live/spike.sh login        # prints/refreshes the sign-in link
#   SPIKE_DIR=… test/live/spike.sh account                       # quota numbers only
#   SPIKE_DIR=… test/live/spike.sh <command> [args]              # see spike.ts
#
# The session lives in $SPIKE_DIR/proton (outside the repo). While `login` waits,
# the current sign-in link is in $SPIKE_DIR/signin-url.txt (renewed every 10 min).
set -euo pipefail
ROOT=${ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}
: "${SPIKE_DIR:?set SPIKE_DIR to a work directory outside the repo}"
mkdir -p "$SPIKE_DIR/proton" "$SPIKE_DIR/sources"
chmod 700 "$SPIKE_DIR/proton"
[ -f "$ROOT/dist-proton/runtime.mjs" ] || (cd "$ROOT" && node scripts/build-proton.mjs >/dev/null)
OUT="$SPIKE_DIR/spike.mjs"
(cd "$ROOT" && node -e '
  const { build } = require("esbuild");
  build({ entryPoints: ["test/live/spike.ts"], outfile: process.argv[1], bundle: true, platform: "node", format: "esm",
    target: "node26", alias: { "@": "./src" }, logLevel: "warning",
    banner: { js: "import { createRequire } from \"node:module\"; import { fileURLToPath as __f } from \"node:url\"; const require = createRequire(import.meta.url); const __dirname = __f(new URL(\".\", import.meta.url));" } })
    .catch(() => process.exit(1));
' "$OUT")
export DB_PATH="$SPIKE_DIR/spike.db"
export LOCAL_ROOT="${LOCAL_ROOT:-$SPIKE_DIR/sources}"
export PROTON_DRIVE_CACHE_DIR="$SPIKE_DIR/proton"
export PROTON_RUNTIME="$ROOT/dist-proton/runtime.mjs"
export RESTIC_BIN="${RESTIC_BIN:-$(cd "$ROOT" && node scripts/fetch-restic.mjs)}"
exec node "$OUT" "$@"
