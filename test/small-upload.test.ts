import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';

/**
 * The SDK's small-file upload (one request for a file under 128 KiB): the app's
 * feature flag, the "not available" detection and the one-time fallback to the
 * normal upload. Runs against the real SDK bundle's exports; no network.
 */
const ROOT = path.resolve(__dirname, '..');
type Flags = { smallFileUpload: boolean; disabledReason: string | null; isEnabled(f: string): Promise<boolean>; disableSmallFileUpload(r: string): boolean };
let AppFeatureFlags: new () => Flags;
let smallUploadUnavailable: (e: unknown) => boolean;
let smallUploadEligible: (n: number) => boolean;
let withSmallUploadFallback: <T>(f: Flags, size: number, fn: () => Promise<T>, log: (m: string) => void) => Promise<T>;

beforeAll(async () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-proton.mjs')], { cwd: ROOT, stdio: 'pipe' });
  ({ AppFeatureFlags, smallUploadUnavailable, smallUploadEligible, withSmallUploadFallback } = await import(pathToFileURL(path.join(ROOT, 'dist-proton/runtime.mjs')).href));
}, 120_000);

describe('small-file upload', () => {
  it('is on by default for DriveSmallFileUpload only, off with PDB_SMALL_FILE_UPLOAD=0', async () => {
    const f = new AppFeatureFlags();
    expect(await f.isEnabled('DriveSmallFileUpload')).toBe(true);
    expect(await f.isEnabled('SomethingElse')).toBe(false);
    process.env.PDB_SMALL_FILE_UPLOAD = '0';
    try {
      expect(await new AppFeatureFlags().isEnabled('DriveSmallFileUpload')).toBe(false);
    } finally {
      delete process.env.PDB_SMALL_FILE_UPLOAD;
    }
  });

  it('uses the SDK limit: (size + thumbnails) × 1.1 < 128 KiB', () => {
    expect(smallUploadEligible(100 * 1024)).toBe(true);
    expect(smallUploadEligible(120 * 1024)).toBe(false);
  });

  it('tells "endpoint not available" from normal upload errors', () => {
    expect(smallUploadUnavailable({ statusCode: 404, message: 'Not Found' })).toBe(true);
    expect(smallUploadUnavailable({ statusCode: 501 })).toBe(true);
    expect(smallUploadUnavailable({ statusCode: 422, code: 2000, message: 'Feature is not available' })).toBe(true);
    expect(smallUploadUnavailable({ name: 'NodeWithSameNameExistsValidationError', statusCode: 422 })).toBe(false);
    expect(smallUploadUnavailable({ statusCode: 404, code: 2501, message: 'File or folder not found' })).toBe(false);
    expect(smallUploadUnavailable({ statusCode: 422, code: 200001, message: 'Storage quota exceeded' })).toBe(false);
    expect(smallUploadUnavailable({ statusCode: 429, message: 'Too many requests' })).toBe(false);
  });

  it('falls back once to the normal upload and keeps the flag off for the process', async () => {
    const f = new AppFeatureFlags();
    const logs: string[] = [];
    let calls = 0;
    const r = await withSmallUploadFallback(
      f,
      1000,
      async () => {
        calls++;
        if (await f.isEnabled('DriveSmallFileUpload')) throw Object.assign(new Error('Not Found'), { statusCode: 404 });
        return 'ok';
      },
      (m) => logs.push(m),
    );
    expect(r).toBe('ok');
    expect(calls).toBe(2);
    expect(f.smallFileUpload).toBe(false);
    expect(logs).toHaveLength(1);
  });

  it('does not retry normal errors or large files', async () => {
    const f = new AppFeatureFlags();
    let calls = 0;
    const fail = async () => {
      calls++;
      throw Object.assign(new Error('exists'), { name: 'NodeWithSameNameExistsValidationError' });
    };
    await expect(withSmallUploadFallback(f, 1000, fail, () => {})).rejects.toThrow('exists');
    await expect(withSmallUploadFallback(f, 10 << 20, async () => { calls++; throw Object.assign(new Error('nf'), { statusCode: 404 }); }, () => {})).rejects.toThrow('nf');
    expect(calls).toBe(2);
    expect(f.smallFileUpload).toBe(true);
  });
});

describe('SDK metrics', () => {
  it('aggregates upload, download, crypto and error events in fixed counters', async () => {
    const { SdkMetrics } = (await import(pathToFileURL(path.join(ROOT, 'dist-proton/runtime.mjs')).href)) as {
      SdkMetrics: new () => { onEvent(m: unknown): void; snapshot(): Record<string, any> };
    };
    const m = new SdkMetrics();
    m.onEvent({ event: { eventName: 'upload', uploadedSize: 1000 } });
    m.onEvent({ event: { eventName: 'upload', uploadedSize: 10, error: 'rate_limited' } });
    m.onEvent({ event: { eventName: 'download', downloadedSize: 500, error: 'integrity_error' } });
    m.onEvent({ event: { eventName: 'performance', type: 'content_encryption', bytesProcessed: 4e6, milliseconds: 100 } });
    m.onEvent({ event: { eventName: 'decryptionError', field: 'nodeName', uid: 'secret-uid' } });
    m.onEvent({ event: { eventName: 'apiRetrySucceeded', url: 'x', failedAttempts: 2 } });
    for (let i = 0; i < 100; i++) m.onEvent({ event: { eventName: 'upload', uploadedSize: 1, error: `weird_${i}` } });
    const s = m.snapshot();
    expect(s.upload).toMatchObject({ count: 102, failed: 101, bytes: 1110 });
    expect(Object.keys(s.upload.errors).length).toBeLessThanOrEqual(25); // bounded
    expect(s.download).toMatchObject({ count: 1, failed: 1, errors: { integrity_error: 1 } });
    expect(s.crypto.encryption.MBps).toBe(40);
    expect(s.decryptionErrors).toEqual({ nodeName: 1 });
    expect(JSON.stringify(s)).not.toContain('secret-uid');
    expect(s.apiRetries).toEqual({ succeeded: 1, failedAttempts: 2 });
  });
});
