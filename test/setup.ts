import os from 'node:os';
import { afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';

// Per-file isolated environment: a fresh temp dir for the SQLite DB and the local
// source root, so DB/catalog/config tests don't touch real data or each other.
// Runs before each test file's imports, so db.ts/local.ts read these values.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdb-test-'));
// Every other temp file of this test file (os.tmpdir()) lands below it as well
// and goes with it (afterAll below), so a run never leaves anything in /tmp.
process.env.TMPDIR = dir;
process.env.DB_PATH = path.join(dir, 'backup.db');
process.env.LOCAL_ROOT = path.join(dir, 'sources');
process.env.CONFIG_DIR = path.join(dir, 'config');
process.env.PROTON_DRIVE_CACHE_DIR = path.join(dir, 'proton');
process.env.TZ = 'UTC';
// Near-zero upload-retry backoff so failure-path tests (batch isolation / bisection)
// don't wait out the real multi-second exponential backoff.
process.env.PDB_UPLOAD_RETRY_BASE_MS = '1';
process.env.PDB_RATE_LIMIT_COOLDOWN_MS = '20'; // the real SDK cool-down is 60 s
fs.mkdirSync(process.env.LOCAL_ROOT, { recursive: true });

// Remove the temp dir when the file's tests are done: the Versioned tests write
// sources, caches and restores of several hundred MB each.
// A Versioned run still finishing (started without await) would write below the
// removed dir again: wait for it first, at most 30 s.
afterAll(async () => {
  const g = globalThis as unknown as { __pdArchive?: { running: Map<string, unknown> }; __pdArchiveQueue?: Map<string, unknown> };
  for (let i = 0; i < 300 && ((g.__pdArchive?.running.size ?? 0) > 0 || (g.__pdArchiveQueue?.size ?? 0) > 0); i++) await new Promise((r) => setTimeout(r, 100));
  fs.rmSync(dir, { recursive: true, force: true });
}, 40_000);

// Expose the temp root for tests that need to create fixture files.
(globalThis as unknown as { __TEST_DIR__: string }).__TEST_DIR__ = dir;

// The real restic binary for the Versioned-set tests (scripts/fetch-restic.mjs,
// run by CI before `npm test`). RESTIC_BIN set by the caller wins.
if (!process.env.RESTIC_BIN) {
  const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');
  const v = /ARG RESTIC_VERSION=(\S+)/.exec(dockerfile)?.[1];
  const bin = path.join(process.cwd(), '.cache', 'restic', `restic-${v}`);
  if (fs.existsSync(bin)) process.env.RESTIC_BIN = bin;
}
