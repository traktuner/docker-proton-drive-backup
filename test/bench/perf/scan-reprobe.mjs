// F13: a walk that starts on a fast mount and then crosses into a slow one (a NAS
// share mounted below a local folder, or a share that slows down). "once" = the old
// behaviour (the first 64 stats decide for the whole walk: probeEvery set so high it
// never re-probes); "re-probe" = the default (every 4096 files). The slow part is
// simulated with the walker's artificial stat latency (1 ms per stat, like NFS over WAN-ish LAN).
// Usage: node test/bench/perf/scan-reprobe.mjs   (writes ~13k empty files into $TMPDIR, removes them)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pdb-reprobe-'));
const out = path.join(tmp, 'local.mjs');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
await build({ entryPoints: [path.join(root, 'src/server/local.ts')], outfile: out, bundle: true, platform: 'node', format: 'esm', target: 'node26', logLevel: 'error' });
const { walkSourceStream } = await import(out);

const FOLDERS = 130, PER = 100; // 13,000 files; the first 4,096 are "local", the rest "slow"
const src = path.join(tmp, 'src');
for (let d = 0; d < FOLDERS; d++) {
  fs.mkdirSync(path.join(src, `d${d}`), { recursive: true });
  for (let i = 0; i < PER; i++) fs.writeFileSync(path.join(src, `d${d}`, `f${i}`), '');
}
const run = async (label, stat) => {
  const t = performance.now();
  let n = 0, last = null;
  for await (const _ of walkSourceStream(src, 'R', { stat: { delayUs: [[0, 0], [4096, 1000]], ...stat }, onStatMode: (m) => (last = m) })) n++;
  const s = (performance.now() - t) / 1000;
  console.log(`${label.padEnd(10)} ${n} files in ${s.toFixed(2)} s  (${(n / s).toFixed(0)} files/s)  mode at end: ${last.parallel ? 'parallel' : 'serial'}, ${last.switches} switch(es)`);
  return s;
};
const once = await run('once', { probeEvery: 1e12 });
const re = await run('re-probe', {});
console.log(`speed-up ${(once / re).toFixed(1)}x`);
fs.rmSync(tmp, { recursive: true, force: true });
