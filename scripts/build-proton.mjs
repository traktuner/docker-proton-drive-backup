#!/usr/bin/env node
// Bundle the Proton SDK boundary (src/server/proton/runtime.ts) with
// @protontech/drive-sdk, @protontech/crypto (TypeScript-only on npm), openpgp, ky
// and the vendored account module into ONE ES module: dist-proton/runtime.mjs.
//
// The Next.js server loads that file once per process (src/server/drive.ts), so
// the SDK, its CryptoProxy singleton and the session exist exactly once — never
// duplicated across route bundles. Native packages (sharp) stay external.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Patch 7 (PATCHES.md): the SDK buffers up to 15 encrypted 4 MiB blocks per file
// ahead of the 5 block uploads. Encryption is ~100x faster than the upload, so a
// few blocks of lead are enough; 15 only cost memory (production: ~400 MB of
// ArrayBuffers for ONE file). Default 6, env PDB_SDK_BUFFERED_BLOCKS. The build
// fails if upstream changes the line, so an SDK update can't drop the patch silently.
const SDK_PATCHES = [
  {
    file: /drive-sdk[\\/]dist[\\/]internal[\\/]upload[\\/]streamUploader\.js$/,
    from: 'const MAX_BUFFERED_BLOCKS = 15;',
    to: 'const MAX_BUFFERED_BLOCKS = Math.max(1, Number(process.env.PDB_SDK_BUFFERED_BLOCKS) || 6);',
  },
  // Patch 10 (PATCHES.md): "Check on Drive" Quick reads the first KiB of each
  // file through a seekable stream and drops it. The download slot (5 per client)
  // comes back only when that stream ends, is cancelled or aborted, so the check
  // hung for good after 5 files. Cancel the stream after the read; if the stream
  // cannot even be created (no claimed block sizes), give the slot back directly.
  {
    file: /drive-sdk[\\/]dist[\\/]diagnostic[\\/]sdkDiagnosticBase\.js$/,
    from: `            const stream = downloader.getSeekableStream();
            const peak = await stream.read(1024);`,
    to: `            let stream;
            let peak;
            try {
                stream = downloader.getSeekableStream();
                peak = await stream.read(1024);
            } finally {
                /* PDB patch 10: give the download slot back */
                if (stream) await stream.reader?.cancel('peak read done').catch(()=>{});
                else downloader.onFinish?.();
            }`,
  },
  // Patch 12 (PATCHES.md): the SDK hashes every uploaded byte with the pure-JS
  // SHA-1 of @noble/hashes on the main thread (34 ms per 4 MiB block measured here;
  // node:crypto: 7 ms). Same interface (update/digests), same lowercase-hex output.
  {
    file: /drive-sdk[\\/]dist[\\/]internal[\\/]upload[\\/]digests\.js$/,
    from: `import { sha1 } from '@noble/hashes/legacy.js';
import { bytesToHex } from '@noble/hashes/utils.js';
export class UploadDigests {
    digestSha1;
    constructor(digestSha1 = sha1.create()){
        this.digestSha1 = digestSha1;
        this.digestSha1 = digestSha1;
    }
    update(data) {
        this.digestSha1.update(data);
    }
    digests() {
        return {
            sha1: bytesToHex(this.digestSha1.digest())
        };
    }
}`,
    to: `import { createHash as pdbCreateHash } from 'node:crypto';
export class UploadDigests {
    digestSha1;
    constructor(digestSha1 = pdbCreateHash('sha1')){
        this.digestSha1 = digestSha1;
    }
    update(data) {
        this.digestSha1.update(data);
    }
    digests() {
        return {
            sha1: this.digestSha1.digest('hex')
        };
    }
}`,
  },
  // Patch 12, second place: "Check on Drive" (full content check) hashes every
  // downloaded byte with the same pure-JS SHA-1. The stream only calls
  // create().update(chunk) and .digest().toHex(); a node:crypto Hash does the same
  // (its Buffer result has toHex(); lowercase hex, same value).
  {
    file: /drive-sdk[\\/]dist[\\/]diagnostic[\\/]integrityVerificationStream\.js$/,
    from: "import { sha1 } from '@noble/hashes/legacy.js';",
    to: "import { createHash as pdbCreateHash } from 'node:crypto';\nconst sha1 = { create: () => pdbCreateHash('sha1') };",
  },
];
const applied = new Set();
const sdkPatches = {
  name: 'sdk-patches',
  setup(b) {
    b.onLoad({ filter: /drive-sdk[\\/]dist[\\/].*\.js$/ }, (args) => {
      const patch = SDK_PATCHES.find((p) => p.file.test(args.path));
      if (!patch) return undefined;
      const src = fs.readFileSync(args.path, 'utf8');
      if (!src.includes(patch.from)) throw new Error(`SDK patch no longer applies to ${args.path}: "${patch.from}" not found`);
      applied.add(patch.from);
      return { contents: src.replace(patch.from, patch.to), loader: 'js' };
    });
  },
};
const outfile = path.join(ROOT, 'dist-proton/runtime.mjs');

const result = await build({
  entryPoints: [path.join(ROOT, 'src/server/proton/runtime.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  // Patch 1 (see src/server/proton/PATCHES.md): @protontech/crypto imports the
  // browser-only `openpgp/lightweight` entry; use the Node build of openpgp.
  alias: { 'openpgp/lightweight': 'openpgp' },
  conditions: ['node', 'import'],
  external: ['sharp'],
  plugins: [sdkPatches],
  // CJS deps inside an ESM bundle need a real require().
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  legalComments: 'linked',
  minify: true,
  keepNames: true, // error class names are part of the error mapping contract
  sourcemap: 'linked',
  metafile: true,
  logLevel: 'warning',
});

for (const p of SDK_PATCHES) if (!applied.has(p.from)) throw new Error(`SDK patch not applied (file not bundled?): ${p.from}`);
fs.writeFileSync(path.join(ROOT, 'dist-proton/meta.json'), JSON.stringify(result.metafile));
const bytes = fs.statSync(outfile).size;
console.log(`build-proton: ${path.relative(ROOT, outfile)} ${(bytes / 1024).toFixed(0)} KiB`);
