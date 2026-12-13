import fs from 'node:fs';
import http from 'node:http';
import { createHash, randomBytes, Hash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import type { ProtonRuntime } from '@/server/proton/types';

/**
 * Contract test of the REAL SDK bundle (dist-proton/runtime.mjs, built from the
 * pinned SDK): it loads in Node, initialises the crypto endpoint (this fails if
 * the openpgp/lightweight alias — PATCHES.md #1 — is missing), reports the
 * pinned versions, and handles the CLI session file. No network access.
 */
const ROOT = path.resolve(__dirname, '..');
const UPSTREAM = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/server/proton/vendor/UPSTREAM.json'), 'utf8'));
let createRuntime: (o: unknown) => Promise<ProtonRuntime>;
let mapError: (e: unknown) => { code: string };
let scopedSignal: (p?: AbortSignal) => { signal: AbortSignal; dispose(): void };
let fileStream: (abs: string, o: object, h: import('node:crypto').Hash) => { stream: ReadableStream<Uint8Array>; close(): void };
let DiagnosticBaseForTests: new (client: unknown, options: unknown) => { verifyContentPeak(node: unknown): AsyncGenerator<{ type: string }> };
let SeekableStreamForTests: new (source: object) => ReadableStream<Uint8Array>;
let listChildren: (sdk: unknown, folderUid: string, signal?: AbortSignal) => AsyncGenerator<{ uid: string; name: string | null }>;
let LISTING_BATCH: number;
let thumbnailConcurrencyFor: (cores: number) => number;
let gatedThumbnails: (n: number, make: (abs: string, mediaType: string) => Promise<unknown[]>) => (abs: string, mediaType: string) => Promise<unknown[]>;
let THUMBNAIL_CAP: number;
let uploadedSha1: (reported: string | undefined) => string;
let StreamUploaderForTests: new (...a: unknown[]) => { start(stream: ReadableStream<Uint8Array>, thumbnails: unknown[], onProgress?: (n: number) => void): Promise<unknown> };
let SmallFileUploaderForTests: { prototype: { readStreamContent(this: unknown, stream: ReadableStream<Uint8Array>): Promise<{ sha1: string; data: Uint8Array }> } };
let SDK_NODE_BATCH: number;
let UploadDigestsForTests: new () => { digestSha1: unknown; update(d: Uint8Array): void; digests(): { sha1: string } };
let LruCache: new <T>(max: number) => {
  setEntity(k: string, v: T, tags?: string[]): Promise<void>;
  getEntity(k: string): Promise<T>;
  iterateEntitiesByTag(t: string): AsyncGenerator<{ key: string; ok: boolean }>;
  removeEntities(k: string[]): Promise<void>;
  size: number;
  bytes: number;
};

beforeAll(async () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-proton.mjs')], { cwd: ROOT, stdio: 'pipe' });
  ({ createRuntime, LruCache, mapError, scopedSignal, fileStream, DiagnosticBaseForTests, SeekableStreamForTests, UploadDigestsForTests, listChildren, LISTING_BATCH, SDK_NODE_BATCH, thumbnailConcurrencyFor, gatedThumbnails, THUMBNAIL_CAP, uploadedSha1, StreamUploaderForTests, SmallFileUploaderForTests } = await import(pathToFileURL(path.join(ROOT, 'dist-proton/runtime.mjs')).href));
}, 120_000);

describe('SDK runtime bundle', () => {
  it('loads, reports the pinned SDK and identifies honestly as a third-party app', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdb-rt-'));
    const rt = await createRuntime({ sessionDir: dir, appVersion: '1.2.3', appBuild: 'abc1234', clientUid: 'proton_drive_backup-test' });
    expect(rt.versions.sdk).toBe(UPSTREAM.sdkVersion);
    expect(rt.versions.sdkCommit).toBe(UPSTREAM.commit);
    expect(rt.versions.appVersionHeader).toBe('external-drive-traktuner_proton_drive_backup@1.2.3-stable+abc1234');
    expect(rt.hasSession()).toBe(false);
    expect(await rt.account()).toBeNull();
    await expect(rt.drive.root()).rejects.toMatchObject({ name: 'DriveError', code: 'UNAUTHENTICATED' });
    await rt.dispose();
  });

  it('picks up a CLI session file and logs out by removing it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdb-rt-'));
    fs.writeFileSync(
      path.join(dir, 'auth-session.json'),
      JSON.stringify({ cachePassword: 'c', userKeyPassword: 'k', session: { uid: 'u', accessToken: 'a', refreshToken: 'r' } }),
      { mode: 0o600 },
    );
    const rt = await createRuntime({ sessionDir: dir, appVersion: '1.2.3', clientUid: 'x', baseUrl: '127.0.0.1:9' });
    expect(rt.hasSession()).toBe(true);
    await rt.logout(); // server-side revoke fails offline; the local session is still removed
    expect(rt.hasSession()).toBe(false);
    expect(fs.existsSync(path.join(dir, 'auth-session.json'))).toBe(false);
    await rt.dispose();
  });
});

describe('upload file stream', () => {
  const openFds = (file: string) =>
    fs.readdirSync('/proc/self/fd').filter((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`) === file;
      } catch {
        return false;
      }
    }).length;

  it.runIf(fs.existsSync('/proc/self/fd'))('closes the file when an upload stops early while the SDK still holds a reader', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pdb-fs-')), 'big.bin');
    fs.writeFileSync(file, Buffer.alloc(3 << 20, 7)); // 3 chunks: reading stops in the middle
    const { stream, close } = fileStream(file, {}, createHash('sha1'));
    const reader = stream.getReader(); // what the SDK does; it never releases it on an early stop
    expect((await reader.read()).done).toBe(false);
    expect(openFds(file)).toBe(1);
    await expect(stream.cancel()).rejects.toThrow(); // locked: cancel() alone cannot close it
    close();
    await new Promise((r) => setTimeout(r, 50)); // the fd is closed asynchronously
    expect(openFds(file)).toBe(0);
  });
});

describe('HTTP boundary (ky)', () => {
  it('every Proton response passes the app hook: request stats, app identifier header', async () => {
    // A real HTTP round trip through the vendored ApiClient and ky. A ky major
    // update changed the hook signature; unit tests on the fake Drive cannot see that.
    const seen: { method?: string; url?: string; appVersion?: string } = {};
    const server = http.createServer((req, res) => {
      Object.assign(seen, { method: req.method, url: req.url, appVersion: req.headers['x-pm-appversion'] });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"Code":1000}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdb-rt-'));
    fs.writeFileSync(
      path.join(dir, 'auth-session.json'),
      JSON.stringify({ userKeyPassword: 'k', session: { uid: 'u', accessToken: 'a', refreshToken: 'r' } }),
      { mode: 0o600 },
    );
    try {
      const rt = await createRuntime({ sessionDir: dir, appVersion: '1.2.3', clientUid: 'x', baseUrl: `http://127.0.0.1:${port}` });
      await rt.logout(); // DELETE /auth/v4 (session revoke)
      expect(seen).toMatchObject({ method: 'DELETE', url: '/auth/v4', appVersion: expect.stringMatching(/^external-drive-traktuner_proton_drive_backup@1\.2\.3/) });
      expect(rt.requestStats().byStatus).toEqual({ 200: 1 });
      expect(rt.requestStats().byEndpoint).toEqual({ 'DELETE /auth/v4': 1 });
      await rt.dispose();
    } finally {
      server.close();
    }
  });
});

describe('build patches', () => {
  it('patch 7: the SDK block buffer is bounded (default 6, env-tunable)', () => {
    const bundle = fs.readFileSync(path.join(ROOT, 'dist-proton/runtime.mjs'), 'utf8');
    expect(bundle).toContain('PDB_SDK_BUFFERED_BLOCKS');
    expect(bundle).not.toMatch(/MAX_BUFFERED_BLOCKS\s*=\s*15/);
  });

  describe('patch 12: the SDK upload digest uses node:crypto SHA-1', () => {
    const BLOCK = 4 << 20;
    const reference = (parts: Uint8Array[]) => {
      const h = createHash('sha1');
      for (const p of parts) h.update(p);
      return h.digest('hex');
    };
    const patched = (parts: Uint8Array[]) => {
      const d = new UploadDigestsForTests();
      for (const p of parts) d.update(p);
      return d.digests().sha1;
    };

    it('is node:crypto, not the pure-JS hash of @noble/hashes (fails when the patch is removed)', () => {
      expect(new UploadDigestsForTests().digestSha1).toBeInstanceOf(Hash);
    });

    it('empty input gives the SHA-1 of nothing, as lowercase hex', () => {
      expect(patched([])).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
      expect(patched([new Uint8Array(0)])).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    });

    it('matches a reference on random data, however the stream is cut (block boundaries included)', () => {
      const data = new Uint8Array(randomBytes(2 * BLOCK + 12345));
      const want = reference([data]);
      expect(patched([data])).toBe(want);
      for (const cut of [1, 63, 64, 65, BLOCK - 1, BLOCK, BLOCK + 1, data.length - 1]) {
        expect(patched([data.subarray(0, cut), data.subarray(cut)])).toBe(want);
      }
      // what the uploader really does: consecutive 4 MiB blocks, the last one short
      const blocks: Uint8Array[] = [];
      for (let o = 0; o < data.length; o += BLOCK) blocks.push(data.subarray(o, o + BLOCK));
      expect(blocks.length).toBe(3);
      expect(patched(blocks)).toBe(want);
    });

    it('accepts a plain Uint8Array view with an offset (the SDK passes slices of a larger buffer)', () => {
      const big = new Uint8Array(randomBytes(100_000));
      const view = new Uint8Array(big.buffer, 1000, 5000);
      expect(patched([view])).toBe(reference([big.slice(1000, 6000)]));
    });
  });

  describe('patch 13: the SDK reports the digest of what it uploaded (the app hashes once)', () => {
    const BLOCK = 4 << 20;
    const noop = () => undefined;
    const makeStreamUploader = (metadata: Record<string, unknown>) => {
      const committed: { digests: { sha1: string } }[] = [];
      const apiService = {
        requestBlockUpload: async (_a: unknown, _b: unknown, blocks: { contentBlocks: { index: number }[] }) => ({
          blockTokens: blocks.contentBlocks.map((b) => ({ index: b.index, bareUrl: `u/${b.index}`, token: `t/${b.index}` })),
          thumbnailTokens: [],
        }),
        uploadBlock: (_u: string, _t: string, data: Uint8Array, onProgress: (n: number) => void) => onProgress(data.length),
      };
      const cryptoService = {
        encryptThumbnail: async () => undefined,
        encryptBlock: async (verify: (b: Uint8Array) => Promise<void>, _k: unknown, block: Uint8Array, index: number) => {
          await verify(block);
          return { index, encryptedData: block, armoredSignature: 's', verificationToken: 'v', originalSize: block.length, encryptedSize: block.length + 100, hashPromise: Promise.resolve('h') };
        },
      };
      const uploadManager = { commitDraft: async (_d: unknown, _m: unknown, attrs: { digests: { sha1: string } }) => void committed.push(attrs) };
      const telemetry = { getLoggerForRevision: () => ({ debug: noop, info: noop, warn: noop, error: noop }), logBlockVerificationError: noop, uploadFailed: noop, uploadFinished: noop };
      const draft = { nodeRevisionUid: 'v~n~r', nodeUid: 'v~n', nodeKeys: { signingKeys: { addressId: 'a' } } };
      const controller = { waitWhilePaused: async () => undefined };
      const uploader = new StreamUploaderForTests(telemetry, apiService, cryptoService, uploadManager, { verifyBlock: async () => undefined }, draft, metadata, async () => undefined, controller, new AbortController());
      return { uploader, committed };
    };
    const streamOf = (data: Uint8Array, piece = 1 << 20) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          for (let o = 0; o < data.length; o += piece) c.enqueue(data.subarray(o, o + piece));
          c.close();
        },
      });

    it('a streamed upload reports exactly the SHA-1 it commits, equal to the SHA-1 of the file', async () => {
      const data = new Uint8Array(randomBytes(2 * BLOCK + 777));
      const reported: string[] = [];
      const { uploader, committed } = makeStreamUploader({ expectedSize: data.length, pdbOnDigests: (d: { sha1: string }) => reported.push(d.sha1) });
      await uploader.start(streamOf(data), []);
      const want = createHash('sha1').update(data).digest('hex');
      expect(reported).toEqual([want]);
      expect(committed.map((c) => c.digests.sha1)).toEqual([want]);
    });

    it('expectedSha1 is still verified by the SDK: a wrong pin fails the upload with an integrity error', async () => {
      const data = new Uint8Array(randomBytes(BLOCK + 5));
      const good = createHash('sha1').update(data).digest('hex');
      const ok = makeStreamUploader({ expectedSize: data.length, expectedSha1: good });
      await expect(ok.uploader.start(streamOf(data), [])).resolves.toBeDefined();
      const bad = makeStreamUploader({ expectedSize: data.length, expectedSha1: 'f'.repeat(40) });
      await expect(bad.uploader.start(streamOf(data), [])).rejects.toThrow(/does not match the original/);
      expect(bad.committed).toHaveLength(0);
    });

    it('the one-request small-file path reports the digest too', async () => {
      const data = new Uint8Array(randomBytes(50_000));
      const reported: string[] = [];
      const self = { abortController: new AbortController(), metadata: { expectedSize: data.length, pdbOnDigests: (d: { sha1: string }) => reported.push(d.sha1) } };
      const content = await SmallFileUploaderForTests.prototype.readStreamContent.call(self, streamOf(data, 7000));
      expect(reported).toEqual([createHash('sha1').update(data).digest('hex')]);
      expect(content.sha1).toBe(reported[0]);
    });

    it('uploadedSha1: the SDK value, nothing else; no value is a permanent error (not retried as a new revision)', () => {
      expect(uploadedSha1('aa')).toBe('aa');
      for (const none of [undefined, '']) {
        expect(() => uploadedSha1(none)).toThrow(/without reporting/);
        try {
          uploadedSha1(none);
        } catch (e) {
          expect(mapError(e).code).toBe('INTERNAL');
        }
      }
    });
  });

  it('patch 11: the per-node checks that Check on Drive walks with still exist in the SDK', () => {
    const proto = DiagnosticBaseForTests.prototype as unknown as Record<string, unknown>;
    expect(typeof proto.verifyNode).toBe('function');
    expect(typeof proto.verifyContentPeak).toBe('function');
  });

  it('patch 10: the Quick check gives every download slot back (12 files through 5 slots)', async () => {
    // Same contract as the SDK's download queue: 5 slots per client; a slot comes
    // back when the seekable stream ends, is cancelled, or via onFinish.
    let inUse = 0;
    let most = 0;
    const waiting: (() => void)[] = [];
    const release = () => {
      inUse--;
      waiting.shift()?.();
    };
    const client = {
      getFileDownloader: async (node: { uid: string }) => {
        while (inUse >= 5) await new Promise<void>((r) => waiting.push(r));
        most = Math.max(most, ++inUse);
        let done = false;
        const finish = () => {
          if (!done) (done = true), release();
        };
        return {
          onFinish: finish,
          getSeekableStream: () => {
            // An old revision without claimed block sizes: the SDK throws here.
            if (node.uid.endsWith('-old')) throw new Error('Revision does not have defined claimed block sizes');
            return new SeekableStreamForTests({ pull: (c: ReadableStreamDefaultController<Uint8Array>) => c.enqueue(new Uint8Array(4096).fill(1)), cancel: finish, seek: async () => {} });
          },
        };
      },
    };
    const diag = new DiagnosticBaseForTests(client, { verifyContent: 'peakOnly' });
    const findings: string[] = [];
    const all = (async () => {
      for (let i = 0; i < 12; i++) {
        const node = { uid: `f${i}${i % 4 === 3 ? '-old' : ''}`, type: 'file', name: { ok: true, value: `f${i}` }, mediaType: 'image/jpeg' };
        for await (const r of diag.verifyContentPeak(node)) findings.push(r.type);
      }
    })();
    const hung = new Promise((_, rej) => setTimeout(() => rej(new Error(`hung with ${inUse} slots in use`)), 5000));
    await Promise.race([all, hung]);
    expect(inUse).toBe(0);
    expect(most).toBe(1);
    expect(findings).toEqual(['content_download_error', 'content_download_error', 'content_download_error']); // the 3 old revisions
  });
});

describe('folder listing batches (F10)', () => {
  const sdkBatch = () => {
    const src = fs.readFileSync(path.join(ROOT, 'node_modules/@protontech/drive-sdk/dist/internal/nodes/nodesAccess.js'), 'utf8');
    return Number(/const BATCH_LOADING_SIZE = (\d+);/.exec(src)?.[1]);
  };

  it("the app's batch is a multiple of the SDK's own node batch (re-check when the SDK changes it)", () => {
    expect(SDK_NODE_BATCH).toBe(sdkBatch());
    expect(LISTING_BATCH % sdkBatch()).toBe(0);
    expect(LISTING_BATCH).toBeGreaterThanOrEqual(sdkBatch());
  });

  it('asks for node metadata in batches that the SDK splits without a part-empty request', async () => {
    const calls: number[] = [];
    const total = 2 * LISTING_BATCH + 20;
    const sdk = {
      async *iterateFolderChildrenNodeUids() {
        for (let i = 0; i < total; i++) yield `v~n${i}`;
      },
      async *iterateNodes(uids: string[]) {
        calls.push(uids.length);
        for (const uid of uids) yield uid.endsWith('7') ? { missingUid: uid } : { uid, parentUid: 'v~p', type: 'file', name: { ok: true, value: uid }, trashTime: undefined, activeRevision: undefined };
      },
    };
    const seen: string[] = [];
    for await (const n of listChildren(sdk, 'v~p')) seen.push(n.uid);
    expect(calls).toEqual([LISTING_BATCH, LISTING_BATCH, 20]);
    expect(calls.slice(0, -1).every((n) => n % sdkBatch() === 0)).toBe(true);
    // 100 uids would have cost 30+30+30+10 = 4 SDK requests; the app's batch costs LISTING_BATCH / 30 = 3
    expect(Math.ceil(LISTING_BATCH / sdkBatch())).toBe(LISTING_BATCH / sdkBatch());
    expect(seen).toHaveLength(total - Math.ceil(total / 10)); // the uids ending in 7 were removed meanwhile and are skipped
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe('thumbnail concurrency (F3)', () => {
  it('one decode per core but one, at least 1, at most the cap', () => {
    expect(THUMBNAIL_CAP).toBe(4);
    expect([1, 2, 3, 4, 5, 8, 64].map(thumbnailConcurrencyFor)).toEqual([1, 1, 2, 3, 4, 4, 4]);
  });

  it('decodes in parallel up to the gate, never more (memory bound)', async () => {
    for (const n of [1, 3]) {
      let live = 0;
      let most = 0;
      const make = async () => {
        most = Math.max(most, ++live);
        await new Promise((r) => setTimeout(r, 15));
        live--;
        return [];
      };
      const gated = gatedThumbnails(n, make);
      await Promise.all(Array.from({ length: 10 }, (_, i) => gated(`f${i}`, 'image/jpeg')));
      expect(most).toBe(n);
    }
  });

  it('a decode that throws gives its slot back', async () => {
    const gated = gatedThumbnails(1, async (abs) => {
      if (abs === 'bad') throw new Error('corrupt');
      return [];
    });
    await expect(gated('bad', 'image/jpeg')).rejects.toThrow('corrupt');
    await expect(gated('ok', 'image/jpeg')).resolves.toEqual([]);
  });
});

describe('LruCache (replaces the SDK MemoryCache: bounded, O(1))', () => {
  it('evicts the least recently used entry and keeps the tag index consistent', async () => {
    const c = new LruCache<string>(3); // evicts down to 90% (2 entries) when exceeded
    await c.setEntity('a', '1', ['parent-x']);
    await c.setEntity('b', '2', ['parent-x']);
    await c.setEntity('c', '3');
    await c.getEntity('a'); // a is now most recent
    await c.setEntity('d', '4', ['parent-x']); // evicts the oldest (b, then c)
    expect(c.size).toBeLessThanOrEqual(3);
    await expect(c.getEntity('b')).rejects.toThrow();
    const tagged: string[] = [];
    for await (const r of c.iterateEntitiesByTag('parent-x')) if (r.ok) tagged.push(r.key);
    expect(tagged.sort()).toEqual(['a', 'd']);
    await expect(c.getEntity('c')).rejects.toThrow();
    await c.removeEntities(['a']);
    tagged.length = 0;
    for await (const r of c.iterateEntitiesByTag('parent-x')) if (r.ok) tagged.push(r.key);
    expect(tagged).toEqual(['d']);
    expect(c.bytes).toBe(1); // only 'd' ('4') is left
  });

  it('stays fast and bounded with 200k entries', async () => {
    const c = new LruCache<string>(20_000);
    const t0 = performance.now();
    for (let i = 0; i < 200_000; i++) await c.setEntity(`node-${i}`, 'v', [`parent-${i % 100}`]);
    expect(c.size).toBeLessThanOrEqual(20_000);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

describe('Proton API error codes → permanent DriveError codes', () => {
  it('classifies the folder item limit, nesting, size and quota codes (never "transient")', () => {
    const v = (code: number, message = 'x') => ({ name: 'ValidationError', code, message });
    expect(mapError(v(200300, 'Ordnerlimit erreicht.')).code).toBe('FOLDER_FULL');
    expect(mapError(v(200301)).code).toBe('TOO_DEEP');
    expect(mapError(v(200003)).code).toBe('FILE_TOO_LARGE');
    expect(mapError(v(200001)).code).toBe('QUOTA');
    expect(mapError({ name: 'Error', message: 'wrapped', cause: { code: 200300 } }).code).toBe('FOLDER_FULL');
    expect(mapError({ name: 'NotFoundAPIError', code: 2501, message: 'gone' }).code).toBe('NOT_FOUND');
  });
});

describe('per-upload abort signal (the SDK never removes its abort listener)', () => {
  it('follows the run signal while the upload runs and leaves no listener behind', async () => {
    const { getEventListeners } = await import('node:events');
    const run = new AbortController();
    for (let i = 0; i < 1000; i++) {
      const s = scopedSignal(run.signal);
      s.signal.addEventListener('abort', () => {}); // what the SDK's FileUploader does
      s.dispose();
    }
    expect(getEventListeners(run.signal, 'abort')).toHaveLength(0); // nothing keeps 1000 uploaders alive
    const live = scopedSignal(run.signal);
    run.abort(new Error('cancelled'));
    expect(live.signal.aborted).toBe(true); // cancel still reaches a running upload
    const late = scopedSignal(run.signal);
    expect(late.signal.aborted).toBe(true);
  });
});
