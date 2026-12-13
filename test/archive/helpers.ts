import fs from 'node:fs';
import path from 'node:path';
import { describe } from 'vitest';

/** Tests that run the real restic binary. In CI a missing binary is a failure, not a skip. */
export const hasRestic = !!process.env.RESTIC_BIN && fs.existsSync(process.env.RESTIC_BIN);
if (!hasRestic && process.env.CI) throw new Error('restic binary missing: run `node scripts/fetch-restic.mjs` before the tests');
export const describeRestic = hasRestic ? describe : describe.skip;

export const testDir = () => (globalThis as unknown as { __TEST_DIR__: string }).__TEST_DIR__;

export function writeTree(root: string, files: Record<string, string | Buffer>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

/** Deterministic pseudo-random bytes (incompressible, dedup-testable). */
export function noise(len: number, seed: number): Buffer {
  const b = Buffer.alloc(len);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < len; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 0xff;
  }
  return b;
}
