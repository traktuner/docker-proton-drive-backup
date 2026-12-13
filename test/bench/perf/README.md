# Performance scripts

Small, reusable scripts for the numbers in `README.md` ("Memory and performance")
and `src/server/proton/PATCHES.md`. All write only below `$TMPDIR` and remove what
they create. Run with Node 26. Scripts that use the SDK bundle need
`node scripts/build-proton.mjs` first.

| Script | What it measures |
|---|---|
| `digest.mjs [checkout]` | SDK upload digest: pure-JS SHA-1 against `node:crypto` (patch 12) |
| `upload-pipeline.mjs <checkout>` | Emulated SDK per-block pipeline (read, SHA-1, encrypt, sign, verify), with the old pure-JS SDK hash, with patch 12, and (for comparison only, NOT adopted: it would drop the app's independent hash, see PATCHES.md #12) without the app's own hash |
| `listing-requests.mjs [checkout]` | Metadata requests per folder listing with the old batch of 100 and the new 90 |
| `thumbnails.mjs <checkout> [images]` | Time, CPU and RSS of thumbnail generation for 1 to 6 decodes at once |
| `block-parallelism.mjs <checkout>` | Blocks of one file in flight for each `PDB_SDK_BUFFERED_BLOCKS` |
| `scan-reprobe.mjs` | A walk from a fast mount into a slow one, with and without re-probing |

## Live check of the digest patches (real Proton Drive, TEST account only)

`live-digest-check.sh` uploads seeded random files of 1 KB, 5 MB and 40 MB (the 1 KB
and 40 MB ones also with `expectedSha1`) into a new folder `/pdb-perf-sdk-check`,
downloads them again, compares byte by byte and by SHA-1, and removes the folder
afterwards, also on failure. It prints only names, sizes, hashes, booleans and
timings.

It never logs in and never copies a session. Use a session that no other process
uses at the same time: a refresh rotates the refresh token, so a second holder can
invalidate it. It refuses to run unless `CHECK_ACCOUNT_EMAIL` equals the e-mail of
the signed-in account, and refuses if `/pdb-perf-sdk-check` already exists.

```bash
export PATH=/data/t3/scratch/node26/bin:$PATH
CHECK_SESSION_DIR=/path/to/dir-with-auth-session.json \
CHECK_ACCOUNT_EMAIL=<e-mail of the TEST account> \
  test/bench/perf/live-digest-check.sh
```

Optional: `CHECK_FOLDER` (default `pdb-perf-sdk-check`), `CHECK_SEED`, `TMPDIR`.
Exit code 0 = every file passed, 1 = a check failed, 2 = refused.
