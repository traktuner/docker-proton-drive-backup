// F12: how many 4 MiB blocks of ONE file are in flight at the same time, for each value
// of PDB_SDK_BUFFERED_BLOCKS. Runs the real (patched) SDK StreamUploader from the
// bundle with a fake network: every block upload takes BLOCK_MS (default 400; the SDK
// polls its limits every 50 ms, so a value below 50 hides the effect), encryption is
// instant (the fast-CPU case), the file is 40 blocks. No Proton request is made.
// Usage: node scripts/build-proton.mjs && [BLOCK_MS=400] node test/bench/perf/block-parallelism.mjs [checkout]
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2] === 'child' ? process.argv[3] : (process.argv[2] ?? '.'));
if (process.argv[2] !== 'child') {
  console.log('PDB_SDK_BUFFERED_BLOCKS → peak block uploads in flight for one file (SDK limit: 5), peak blocks waiting');
  for (const n of ['1', '2', '3', '6', '15']) {
    const r = spawnSync(process.execPath, [process.argv[1], 'child', root], { env: { ...process.env, PDB_SDK_BUFFERED_BLOCKS: n }, encoding: 'utf8' });
    console.log(`${n.padStart(2)} → ${r.stdout.trim() || r.stderr.trim()}`);
  }
  process.exit(0);
}

const { StreamUploaderForTests: StreamUploader } = await import(pathToFileURL(path.join(root, 'dist-proton/runtime.mjs')).href);
const BLOCK = 4 << 20;
const BLOCKS = 40;
const BLOCK_MS = Number(process.env.BLOCK_MS || 400);
let inFlight = 0;
let peakFlight = 0;
let peakWaiting = 0;
const noop = () => undefined;
let uploader;
const apiService = {
  requestBlockUpload: async (_a, _b, blocks) => ({
    blockTokens: blocks.contentBlocks.map((b) => ({ index: b.index, bareUrl: `u/${b.index}`, token: `t/${b.index}` })),
    thumbnailTokens: [],
  }),
  uploadBlock: async (_u, _t, _data, onProgress) => {
    peakFlight = Math.max(peakFlight, ++inFlight);
    await new Promise((r) => setTimeout(r, BLOCK_MS));
    inFlight--;
    onProgress(BLOCK);
  },
};
const cryptoService = {
  encryptThumbnail: async () => undefined,
  encryptBlock: async (verify, _k, block, index) => {
    await verify(block);
    peakWaiting = Math.max(peakWaiting, uploader.encryptedBlocks.size + 1);
    return { index, encryptedData: block, armoredSignature: 's', verificationToken: 'v', originalSize: block.length, encryptedSize: block.length, hashPromise: Promise.resolve('h') };
  },
};
const log = { debug: noop, info: noop, warn: noop, error: noop };
uploader = new StreamUploader(
  { getLoggerForRevision: () => log, logBlockVerificationError: noop, uploadFailed: noop, uploadFinished: noop },
  apiService,
  cryptoService,
  { commitDraft: async () => undefined },
  { verifyBlock: async () => undefined },
  { nodeRevisionUid: 'v~n~r', nodeUid: 'v~n', nodeKeys: { signingKeys: { addressId: 'a' } } },
  { expectedSize: BLOCKS * BLOCK },
  async () => undefined,
  { waitWhilePaused: async () => undefined },
  new AbortController(),
);
const block = new Uint8Array(BLOCK);
const stream = new ReadableStream({
  pull(c) {
    if (c.desiredSize === null) return;
    if (!stream.sent) stream.sent = 0;
    if (stream.sent++ < BLOCKS) c.enqueue(block);
    else c.close();
  },
});
const t = performance.now();
await uploader.start(stream, []);
console.log(`${peakFlight} in flight, ${peakWaiting} waiting   (${((performance.now() - t) / 1000).toFixed(2)} s for ${BLOCKS} blocks)`);
