// Patch 12: SDK UploadDigests (bundle, node:crypto) vs the original pure-JS SHA-1.
// Usage: node scripts/build-proton.mjs && node test/bench/perf/digest.mjs [checkout]
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sha1 } from '@noble/hashes/legacy.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const root = path.resolve(process.argv[2] ?? '.');
const { UploadDigestsForTests: Patched } = await import(pathToFileURL(path.join(root, 'dist-proton/runtime.mjs')).href);
const BLOCK = 4 << 20;
const N = 24;
const data = new Uint8Array(randomBytes(BLOCK));

const run = (label, make, finish) => {
  const h = make();
  for (let i = 0; i < 2; i++) h.update(data); // warm-up
  const t = performance.now();
  const h2 = make();
  for (let i = 0; i < N; i++) h2.update(data);
  const out = finish(h2);
  const ms = performance.now() - t;
  console.log(`${label.padEnd(34)} ${(ms / N).toFixed(1).padStart(6)} ms/block  ${((N * BLOCK) / 1e6 / (ms / 1000)).toFixed(0).padStart(5)} MB/s  ${out.slice(0, 12)}`);
  return out;
};
const a = run('original (@noble/hashes SHA-1)', () => sha1.create(), (h) => bytesToHex(h.digest()));
const b = run('patched UploadDigests (node:crypto)', () => new Patched(), (h) => h.digests().sha1);
if (a !== b) {
  console.error('DIGESTS DIFFER');
  process.exit(1);
}
