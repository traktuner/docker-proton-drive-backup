// F3: cost and memory of the app's thumbnail generation (makeThumbnails in the SDK
// bundle) for 24 MP JPEGs, with 1..N decodes at the same time.
// Each concurrency runs in its own process (RSS never shrinks, so a shared process hides the peak).
// Usage: node scripts/build-proton.mjs && node test/bench/perf/thumbnails.mjs [checkout] [images=8] [concurrency]
// Writes only into $TMPDIR (default /tmp); removes it at the end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const root = path.resolve(process.argv[2] ?? '.');
const N = Number(process.argv[3] ?? 8);
const ONLY = process.argv[4] ? Number(process.argv[4]) : 0;
if (!ONLY) {
  for (const c of [1, 2, 3, 4, 6]) spawnSync(process.execPath, ['--expose-gc', ...process.argv.slice(1, 4), String(c)], { stdio: 'inherit' });
  process.exit(0);
}
const { makeThumbnails } = await import(pathToFileURL(path.join(root, 'dist-proton/runtime.mjs')).href);
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pdb-thumb-'));

// A 6000×4000 JPEG with real-photo-like detail: smooth gradient + noise, ~6-8 MB.
const W = 6000, H = 4000;
const raw = Buffer.alloc(W * H * 3);
let seed = 12345;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 3;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const n = (seed >> 16) & 31;
    raw[o] = ((x * 255) / W + n) & 255;
    raw[o + 1] = ((y * 255) / H + n) & 255;
    raw[o + 2] = (((x + y) * 255) / (W + H) + n) & 255;
  }
}
const files = [];
for (let i = 0; i < N; i++) {
  const f = path.join(dir, `p${i}.jpg`);
  await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 90 }).toFile(f);
  files.push(f);
}
if (ONLY === 1) console.log(`${N} images of ${W}x${H} (${(fs.statSync(files[0]).size / 1e6).toFixed(1)} MB each), ${os.availableParallelism()} cores`);

const mb = (n) => (n / 1048576).toFixed(0);
async function run(concurrency) {
  let peak = 0;
  const base = process.memoryUsage().rss;
  const poll = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
  const t0 = performance.now();
  const c0 = process.cpuUsage();
  const queue = [...files];
  let thumbs = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let f; (f = queue.shift()); ) {
        const made = await makeThumbnails(f, 'image/jpeg');
        thumbs += made.length;
      }
    }),
  );
  const wall = (performance.now() - t0) / 1000;
  const cpu = process.cpuUsage(c0);
  clearInterval(poll);
  global.gc?.();
  console.log(
    `${String(concurrency).padStart(2)} at a time: ${(N / wall).toFixed(1).padStart(5)} images/s  ${((wall * 1000) / N).toFixed(0).padStart(5)} ms/image wall  ` +
      `cpu ${((cpu.user + cpu.system) / 1e6 / wall).toFixed(2)} cores  rss +${mb(Math.max(0, peak - base))} MiB peak (${thumbs} thumbnails)`,
  );
}
await makeThumbnails(files[0], 'image/jpeg'); // warm-up (module load, libvips init)
global.gc?.();
await run(ONLY);
fs.rmSync(dir, { recursive: true, force: true });
