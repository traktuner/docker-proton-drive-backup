// Emulates the SDK per-block upload pipeline (no network): read-hash (node SHA-1) -> noble SHA-1
// -> encrypt+sign -> SHA-256 of ciphertext (not awaited) -> decrypt (verifyBlock).
// Reports wall MB/s and CPU seconds, for K files in parallel.
import { createHash, webcrypto, randomBytes } from 'node:crypto';
const W = process.argv[2];
const openpgp = await import(W + '/node_modules/openpgp/dist/node/openpgp.mjs');
const { sha1 } = await import(W + '/node_modules/@noble/hashes/legacy.js');
const BLOCK = 4 * 1024 * 1024;
const data = new Uint8Array(randomBytes(BLOCK));
const { privateKey } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ name: 'x' }], format: 'object', config: { aeadProtect: true } });
const { privateKey: addrKey } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ name: 'a' }], format: 'object' });
const cfg = { ignoreSEIPDv2FeatureFlag: false, preferredCompressionAlgorithm: openpgp.enums.compression.uncompressed };
const sessionKey = await openpgp.generateSessionKey({ encryptionKeys: [privateKey.toPublic()], config: cfg });
async function file(blocks, { nobleSha = true, verify = true, appSha = true } = {}) {
  const h = createHash('sha1');
  const d = nobleSha ? sha1.create() : createHash('sha1');
  const hashes = [];
  for (let i = 0; i < blocks; i++) {
    if (appSha) h.update(data); // app
    d.update(data); // SDK digests
    const message = await openpgp.createMessage({ binary: data });
    const [enc] = await Promise.all([
      openpgp.encrypt({ message, sessionKey, format: 'binary', config: cfg }),
      openpgp.sign({ message, signingKeys: [addrKey], detached: true, format: 'binary' }),
    ]);
    hashes.push(webcrypto.subtle.digest('SHA-256', enc));
    if (verify) {
      const m = await openpgp.readMessage({ binaryMessage: enc });
      await openpgp.decrypt({ message: m, sessionKeys: sessionKey, format: 'binary', config: cfg });
    }
  }
  await Promise.all(hashes);
}
async function run(label, k, blocks, opts) {
  await file(2, opts);
  const c0 = process.cpuUsage(); const t0 = performance.now();
  await Promise.all(Array.from({ length: k }, () => file(blocks, opts)));
  const wall = (performance.now() - t0) / 1000; const c = process.cpuUsage(c0);
  const mb = (k * blocks * BLOCK) / 1e6;
  console.log(`${label.padEnd(52)} ${String(k).padStart(2)} file(s): ${(mb / wall).toFixed(0).padStart(4)} MB/s = ${((mb * 8) / wall).toFixed(0).padStart(4)} Mbit/s   cpu ${(((c.user + c.system) / 1e6) / wall).toFixed(2)} cores, ${(((c.user + c.system) / 1e3) / (k * blocks)).toFixed(0)} cpu-ms/block`);
}
console.log('UV_THREADPOOL_SIZE=' + (process.env.UV_THREADPOOL_SIZE ?? 'default(4)'));
// F1 (patch 12): the SDK's digest goes from pure-JS to node:crypto. "No second (app) hash"
// is for comparison only and NOT adopted: the app's own hash is an independent integrity
// witness (PATCHES.md #12).
await run('before: noble SHA-1 in the SDK, app hash', 1, 24);
await run('before: noble SHA-1 in the SDK, app hash', 5, 8);
await run('patch 12: node SHA-1 in the SDK, app hash', 1, 24, { nobleSha: false });
await run('patch 12: node SHA-1 in the SDK, app hash', 5, 8, { nobleSha: false });
await run('(not adopted) no second app hash', 1, 24, { nobleSha: false, appSha: false });
await run('(not adopted) no second app hash', 5, 8, { nobleSha: false, appSha: false });
