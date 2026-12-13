// F10: metadata requests per listing, with the app's batch size vs the old 100.
// Models the SDK's iterateNodes (nodes/nodesAccess.js: uncached uids are loaded in
// requests of BATCH_LOADING_SIZE) with the SDK constant read from node_modules.
// Usage: node scripts/build-proton.mjs && node test/bench/perf/listing-requests.mjs [checkout]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2] ?? '.');
const { LISTING_BATCH } = await import(pathToFileURL(path.join(root, 'dist-proton/runtime.mjs')).href);
const sdkSrc = fs.readFileSync(path.join(root, 'node_modules/@protontech/drive-sdk/dist/internal/nodes/nodesAccess.js'), 'utf8');
const SDK_BATCH = Number(/const BATCH_LOADING_SIZE = (\d+);/.exec(sdkSrc)[1]);

const requests = (children, batch) => {
  let n = 0;
  for (let left = children; left > 0; left -= batch) n += Math.ceil(Math.min(batch, left) / SDK_BATCH);
  return n;
};
console.log(`SDK batch ${SDK_BATCH}; app batch before: 100, now: ${LISTING_BATCH} (all children uncached)`);
for (const children of [30, 90, 100, 500, 1000, 10_000, 30_000]) {
  const before = requests(children, 100);
  const after = requests(children, LISTING_BATCH);
  console.log(`${String(children).padStart(6)} children: ${String(before).padStart(5)} → ${String(after).padStart(5)} requests (${(((before - after) / before) * 100).toFixed(0)} % fewer)`);
}
