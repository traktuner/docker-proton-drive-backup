import fs from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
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
  ({ createRuntime, LruCache, mapError, scopedSignal, fileStream } = await import(pathToFileURL(path.join(ROOT, 'dist-proton/runtime.mjs')).href));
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
