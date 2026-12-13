#!/usr/bin/env bash
# Live check of the 2.0.0 engine performance work against REAL Proton Drive.
# TEST ACCOUNT ONLY. Bundles live-engine-check.ts with the real SDK runtime and
# runs it. It works only in the Drive folder "pdb-perf-engine-check" (LIVE_FOLDER)
# and removes it afterwards.
#
#   SESSION_DIR=/path/with/auth-session.json \
#   PDB_LIVE_EXPECT_USER_ID=<test account user id>   (or PDB_LIVE_EXPECT_EMAIL=<test account e-mail>) \
#   test/bench/perf/live-engine-check.sh
#
# Optional: LIVE_DIR (work directory for the database and local files, default a
# new temp dir, removed afterwards), LIVE_FOLDER, PDB_LIVE_MAX_USED_GIB (default 50).
# The session file is used in place: its tokens may be refreshed (rotated). Make sure
# no other process uses the same session at the same time.
set -euo pipefail
ROOT=${ROOT:-$(cd "$(dirname "$0")/../../.." && pwd)}
: "${SESSION_DIR:?set SESSION_DIR to the directory holding the TEST account auth-session.json}"
: "${PDB_LIVE_EXPECT_USER_ID:=}"
: "${PDB_LIVE_EXPECT_EMAIL:=}"
if [ -z "$PDB_LIVE_EXPECT_USER_ID" ] && [ -z "$PDB_LIVE_EXPECT_EMAIL" ]; then
  echo "set PDB_LIVE_EXPECT_USER_ID or PDB_LIVE_EXPECT_EMAIL to the TEST account" >&2
  exit 2
fi
export PDB_LIVE_EXPECT_USER_ID PDB_LIVE_EXPECT_EMAIL
OWN_DIR=
if [ -z "${LIVE_DIR:-}" ]; then
  LIVE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/pdb-live-engine-XXXXXX")
  OWN_DIR=1
fi
cleanup() { [ -n "$OWN_DIR" ] && rm -rf "$LIVE_DIR"; }
trap cleanup EXIT
mkdir -p "$LIVE_DIR/sources"
rm -f "$LIVE_DIR"/check.db*
(cd "$ROOT" && node scripts/build-proton.mjs >/dev/null)
OUT="$LIVE_DIR/live-engine-check.mjs"
(cd "$ROOT" && node -e '
  const { build } = require("esbuild");
  build({ entryPoints: ["test/bench/perf/live-engine-check.ts"], outfile: process.argv[1], bundle: true, platform: "node", format: "esm",
    target: "node26", alias: { "@": "./src" }, logLevel: "warning",
    banner: { js: "import { createRequire } from \"node:module\"; import { fileURLToPath as __f } from \"node:url\"; const require = createRequire(import.meta.url); const __dirname = __f(new URL(\".\", import.meta.url));" } })
    .catch(() => process.exit(1));
' "$OUT")
export DB_PATH="$LIVE_DIR/check.db"
export LOCAL_ROOT="$LIVE_DIR/sources"
export PROTON_DRIVE_CACHE_DIR="$SESSION_DIR"
export PROTON_RUNTIME="${PROTON_RUNTIME:-$ROOT/dist-proton/runtime.mjs}"
export TMPDIR="$LIVE_DIR"
node "$OUT"
