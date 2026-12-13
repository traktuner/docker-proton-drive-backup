// F8 benchmark (local only): POST 4 MiB multipart bodies to a server on 127.0.0.1 through ky with the
// options http-client.ts uses (throwHttpErrors:false), once with ky's default retry (it clones every
// request) and once with retry:0. Usage: node --expose-gc test/bench/perf/ky-retry.mjs <checkout> default|retry0
import http from 'node:http';
import { randomBytes } from 'node:crypto';
const W = process.argv[2];
const mode = process.argv[3]; // 'default' | 'retry0'
const ky = (await import(W + '/node_modules/ky/distribution/index.js')).default;
const server = http.createServer((req, res) => { let n = 0; req.on('data', (c) => (n += c.length)); req.on('end', () => { setTimeout(() => res.end(String(n)), 150); }); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/block`;
const client = ky.create({ timeout: 30000 });
const block = new Uint8Array(randomBytes(4 << 20));
const send = async () => {
  const fd = new FormData();
  fd.append('Block', new Blob([block]), 'blob');
  const res = await client(url, { method: 'POST', body: fd, throwHttpErrors: false, timeout: 600000, ...(mode === 'retry0' && { retry: 0 }) });
  await res.text();
};
await send();
global.gc?.();
let peakRss = 0, peakExt = 0, peakAb = 0;
const iv = setInterval(() => { const m = process.memoryUsage(); peakRss = Math.max(peakRss, m.rss); peakExt = Math.max(peakExt, m.external); peakAb = Math.max(peakAb, m.arrayBuffers); }, 5);
const base = process.memoryUsage();
const c0 = process.cpuUsage(); const t0 = performance.now();
const ROUNDS = 6, PAR = 10;
for (let r = 0; r < ROUNDS; r++) await Promise.all(Array.from({ length: PAR }, send));
const wall = performance.now() - t0; const c = process.cpuUsage(c0);
clearInterval(iv);
const mib = (n) => (n / 1048576).toFixed(0);
console.log(`${mode.padEnd(8)} ${ROUNDS * PAR} x 4 MiB, ${PAR} in parallel: cpu ${((c.user + c.system) / 1000 / (ROUNDS * PAR)).toFixed(1)} ms/request, wall ${(wall / ROUNDS).toFixed(0)} ms/round, peak rss +${mib(peakRss - base.rss)} MiB, peak external +${mib(peakExt - base.external)} MiB (arrayBuffers +${mib(peakAb - base.arrayBuffers)} MiB)`);
server.close(); server.closeAllConnections();
