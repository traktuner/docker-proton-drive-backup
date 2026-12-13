/**
 * The Proton Drive SDK boundary.
 *
 * This is the ONLY module that imports @protontech/drive-sdk, @protontech/crypto
 * and the vendored (incubating, unpublished) account module. scripts/build-proton.mjs
 * bundles it — together with those packages — into one ES module that the server
 * loads exactly once per process (src/server/drive.ts). That gives:
 *   - one CryptoProxy endpoint, one session, one request limiter per process
 *     (no duplicate module instances across Next.js route bundles);
 *   - one small, typed surface (./types.ts) the rest of the app depends on.
 *
 * Upstream specifics handled here and nowhere else (see ./PATCHES.md):
 *   - `openpgp/lightweight` is only exported for browsers; the bundle aliases it to
 *     the Node build of `openpgp` (the official CLI ships the same change as a
 *     source patch to @protontech/crypto).
 *   - @protontech/drive-sdk has no `exports` map, so the EXIF helper is imported
 *     from its dist path.
 */
import fs from 'node:fs';
import os from 'node:os';
import { createHash, type Hash } from 'node:crypto';
import { CryptoProxy, updateServerTime } from '@protontech/crypto';
import { Api as CryptoApi } from '@protontech/crypto/proxy/endpoint/api.ts';
import { computeKeyPassword, generateKeySalt, getRandomSrpVerifier, getSrp } from '@protontech/crypto/srp';
import {
  NodeType,
  OpenPGPCryptoWithCryptoProxy,
  ProtonDriveClient,
  VERSION as SDK_VERSION,
  type NodeEntity,
  type Thumbnail,
  ThumbnailType,
} from '@protontech/drive-sdk';
import { generateAdditionalNodeMetadata } from '@protontech/drive-sdk/dist/additionalNodeMetadata';
// No exports map in the SDK (PATCHES.md): the diagnostic module by its dist path.
import { SDKDiagnosticBase } from '@protontech/drive-sdk/dist/diagnostic/sdkDiagnosticBase';
import { NullCache } from '@protontech/drive-sdk/dist/cache';
import { Telemetry, LogFilter, LogLevel } from '@protontech/drive-sdk/dist/telemetry';
import { ApiClient, initAccount, type SessionCredentials, type SessionInfo } from './vendor/account/index';
import UPSTREAM from './vendor/UPSTREAM.json';
import { SessionFile } from './session-store';
import { sdkHttpClient } from './http-client';
import { createEventFeed } from './event-feed';
import {
  DriveError,
  type AccountInfo,
  type CheckEvent,
  type CheckNode,
  type CheckSession,
  type DriveChange,
  type DriveErrorCode,
  type DriveService,
  type LocalFile,
  type LoginStatus,
  type ProtonRuntime,
  type RemoteNode,
  type RuntimeOptions,
  type UpdateNotice,
  type UploadOptions,
  type VerifyTreeResult,
  type UploadResult,
} from './types';

/**
 * Third-party identification required by Proton (SDK README, "x-pm-appversion"):
 * external-drive-{name}@{semver}-{channel}+{commit}. {name} carries the GitHub owner
 * so it stays unique even if another "proton_drive_backup" app exists; each install
 * is additionally told apart by its own clientUid.
 */
export function appVersionHeader(appVersion: string, build?: string): string {
  const semver = /^\d+\.\d+\.\d+$/.test(appVersion) ? appVersion : '0.0.0';
  const channel = semver.startsWith('0.') ? 'beta' : 'stable';
  const suffix = build && /^[0-9a-z]+$/i.test(build) ? `+${build.slice(0, 12)}` : '';
  return `external-drive-traktuner_proton_drive_backup@${semver}-${channel}${suffix}`;
}

/* ------------------------------------------------------------------------ */
/* Credentials: the account module's SessionCredentials over the CLI file     */
/* ------------------------------------------------------------------------ */

class Credentials implements SessionCredentials {
  private info?: SessionInfo;
  private keyPassword?: string;
  private telemetry?: boolean;
  private cachePassword?: string;
  private readonly cbs = new Set<() => void>();
  lost?: () => void;

  constructor(private readonly file: SessionFile) {}

  get uid() {
    return this.info?.uid;
  }
  get accessToken() {
    return this.info?.accessToken;
  }
  get refreshToken() {
    return this.info?.refreshToken;
  }
  on(_e: 'sessionInfoChanged', cb: () => void) {
    this.cbs.add(cb);
  }
  isLoggedIn() {
    return !!this.info && !!this.keyPassword;
  }
  isTelemetryEnabled() {
    return false; // this app never sends telemetry
  }
  getUserKeyPassword() {
    return this.keyPassword;
  }
  async load() {
    const s = this.file.load();
    if (!s) return;
    this.info = { uid: s.session.uid, accessToken: s.session.accessToken, refreshToken: s.session.refreshToken ?? undefined };
    this.keyPassword = s.userKeyPassword;
    this.telemetry = s.telemetryEnabled;
    this.cachePassword = s.cachePassword;
    this.emit();
  }
  async setUserKeyPassword(p: string) {
    this.keyPassword = p;
    this.persist();
    this.emit();
  }
  async setSessionInfo(i: SessionInfo) {
    this.info = i;
    this.persist();
    this.emit();
  }
  async setTelemetryEnabled(e: boolean) {
    this.telemetry = e;
    this.persist();
  }
  async signOut() {
    const had = this.isLoggedIn();
    this.info = undefined;
    this.keyPassword = undefined;
    this.telemetry = undefined;
    this.file.remove();
    this.emit();
    if (had) this.lost?.();
  }
  private persist() {
    if (!this.info || !this.keyPassword) return;
    this.file.save({
      userKeyPassword: this.keyPassword,
      session: { uid: this.info.uid, accessToken: this.info.accessToken, refreshToken: this.info.refreshToken },
      ...(this.cachePassword !== undefined && { cachePassword: this.cachePassword }),
      ...(this.telemetry !== undefined && { telemetryEnabled: this.telemetry }),
    });
  }
  private emit() {
    for (const cb of this.cbs) cb();
  }
}

/* ------------------------------------------------------------------------ */
/* Error mapping                                                             */
/* ------------------------------------------------------------------------ */

/** A Drive event as the check reads it; anything it cannot read one by one is a gap. */
export function toCheckEvent(ev: Record<string, any>): CheckEvent {
  const id = String(ev.eventId);
  switch (ev.type) {
    case 'node_created':
    case 'node_updated':
      return { kind: 'node', id, uid: ev.nodeUid, parentUid: ev.parentNodeUid ?? undefined, trashed: !!ev.isTrashed };
    case 'node_deleted':
      return { kind: 'node', id, uid: ev.nodeUid, parentUid: ev.parentNodeUid ?? undefined, deleted: true };
    case 'fast_forward':
      return { kind: 'skip', id };
    default:
      return { kind: 'gap', id };
  }
}

export function mapError(e: unknown, fallback: DriveErrorCode = 'UNKNOWN'): DriveError {
  if ((e as { name?: string })?.name === 'DriveError') return e as DriveError;
  const err = e as { name?: string; message?: string; code?: number; statusCode?: number; existingNodeUid?: string; isUnfinishedUpload?: boolean };
  const msg = String(err?.message ?? e).slice(0, 300);
  const name = err?.name ?? '';
  // Proton API codes (internal/apiService/errorCodes.ts): permanent, never retried.
  // Also look one level into `cause`, in case an SDK layer wrapped the API error.
  const apiCode = typeof err?.code === 'number' ? err.code : (err as { cause?: { code?: unknown } })?.cause?.code;
  if (apiCode === 200300 || apiCode === 200301 || apiCode === 200003) err.code = apiCode as number;
  if (err?.code === 200300) return new DriveError('FOLDER_FULL', msg, { cause: e });
  if (err?.code === 200301) return new DriveError('TOO_DEEP', msg, { cause: e });
  if (err?.code === 200003) return new DriveError('FILE_TOO_LARGE', msg, { cause: e });
  if (err?.code === 200001 || err?.code === 200002 || err?.code === 200100) return new DriveError('QUOTA', msg, { cause: e });
  if (name === 'NodeWithSameNameExistsValidationError')
    return new DriveError('NAME_CONFLICT', msg, { existingUid: err.existingNodeUid, existingIsDraft: !!err.isUnfinishedUpload, cause: e });
  if (name === 'NotFoundAPIError' || err?.code === 2501) return new DriveError('NOT_FOUND', msg, { cause: e });
  if (name === 'AbortError') return new DriveError('CANCELLED', msg, { cause: e });
  if (name === 'RateLimitedError' || err?.statusCode === 429) return new DriveError('RATE_LIMITED', msg, { cause: e });
  if (name === 'ConnectionError') return new DriveError('NETWORK', msg, { cause: e });
  if (name === 'DecryptionError') return new DriveError('DECRYPTION', msg, { cause: e });
  if (name === 'IntegrityError') return new DriveError('INTEGRITY', msg, { cause: e });
  if (err?.statusCode === 401 || /not logged in|unauthori[sz]ed|session/i.test(name)) return new DriveError('UNAUTHENTICATED', msg, { cause: e });
  if (/quota|storage (is )?full|not enough space|insufficient/i.test(msg)) return new DriveError('QUOTA', msg, { cause: e });
  if (name === 'ValidationError' && /name/i.test(msg)) return new DriveError('INVALID_NAME', msg, { cause: e });
  if (name === 'ServerError' || (err?.statusCode ?? 0) >= 500) return new DriveError('SERVER', msg, { cause: e });
  if (/fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network/i.test(msg)) return new DriveError('NETWORK', msg, { cause: e });
  return new DriveError(fallback, msg, { cause: e });
}

function toRemote(n: NodeEntity): RemoteNode {
  const rev = n.activeRevision;
  const isFile = n.type !== NodeType.Folder && n.type !== NodeType.Album;
  return {
    uid: n.uid,
    parentUid: n.parentUid ?? null,
    name: n.name.ok ? n.name.value : null,
    kind: isFile ? 'file' : 'folder',
    size: isFile ? (rev?.claimedSize ?? null) : null,
    mtimeMs: isFile ? (rev?.claimedModificationTime?.getTime() ?? null) : null,
    sha1: isFile ? (rev?.claimedDigests?.sha1 ?? null) : null,
    mediaType: n.mediaType ?? null,
    trashed: !!n.trashTime,
  };
}

/* ------------------------------------------------------------------------ */
/* Local file streaming (single read per upload, bounded buffering)          */
/* ------------------------------------------------------------------------ */

const READ_CHUNK = 1 << 20; // 1 MiB; the SDK encrypts in 4 MiB blocks

/**
 * The file as a pull-driven stream, plus close(): closes the file whatever the
 * stream's state. stream.cancel() alone cannot: while the SDK still holds a reader
 * on it (SDK 0.23 kept it after an upload stopped early), cancel() rejects and the
 * file stayed open.
 */
export function fileStream(abs: string, opts: UploadOptions, hash: Hash): { stream: ReadableStream<Uint8Array>; close(): void } {
  const rs = fs.createReadStream(abs, { highWaterMark: READ_CHUNK });
  const it = rs[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let read = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(ctrl) {
        const { value, done } = await it.next();
        if (done) {
          ctrl.close();
          return;
        }
        if (opts.throttle) await opts.throttle(value.length);
        read += value.length;
        hash.update(value);
        opts.onProgress?.(read);
        ctrl.enqueue(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      },
      cancel() {
        rs.destroy();
      },
    },
    { highWaterMark: 0 }, // pull-driven: nothing is read ahead of what the SDK asks for
  );
  return { stream, close: () => void rs.destroy() };
}

/**
 * A child signal that follows `parent` (abort) until dispose(): then it is detached
 * from the parent, so whatever listens on the child can be garbage-collected even
 * though the parent lives on.
 */
export function scopedSignal(parent?: AbortSignal): { signal: AbortSignal; dispose(): void } {
  const ctrl = new AbortController();
  const relay = () => ctrl.abort(parent?.reason);
  if (parent?.aborted) ctrl.abort(parent.reason);
  else parent?.addEventListener('abort', relay, { once: true });
  return { signal: ctrl.signal, dispose: () => parent?.removeEventListener('abort', relay) };
}

/**
 * Crypto endpoint (PATCHES.md #8). The upstream endpoint keeps every key it imports
 * or generates in its key store until clearKey(), and the SDK never calls clearKey:
 * every decrypted Drive node — each file and folder a listing reads, each upload —
 * stayed in memory for the life of the process (production: +600 MB live heap after
 * 7 h of listing). The SDK reaches a key only through the reference object it got,
 * so once that object is garbage collected nothing can use the key any more: then
 * it is removed from the store. Keys the SDK still holds (cache, running work) stay.
 */
export const KEY_METHODS = ['generateKey', 'reformatKey', 'importPrivateKey', 'importPublicKey', 'cloneKeyAndChangeUserIDs'] as const;

class CryptoEndpoint extends CryptoApi {
  private readonly unused = new FinalizationRegistry<number>((idx) => {
    try {
      this.keyStore.clear(idx);
    } catch {
      /* already gone: clearKeyStore() on logout */
    }
  });

  constructor() {
    super();
    const self = this as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const m of KEY_METHODS) {
      const orig = self[m].bind(this);
      self[m] = async (...a) => {
        const ref = (await orig(...a)) as { _idx: number };
        this.unused.register(ref, ref._idx);
        return ref;
      };
    }
  }

  get keyCount(): number {
    return (this.keyStore as unknown as { store: Map<number, unknown> }).store.size;
  }
}

let endpoint: CryptoEndpoint | null = null;

/** Keys currently held by the crypto endpoint (diagnostics). */
export function cryptoKeyCount(): number {
  return endpoint?.keyCount ?? 0;
}

/**
 * Node metadata is loaded in batches of 30 uids per request (the SDK's
 * BATCH_LOADING_SIZE in nodes/nodesAccess.ts). iterateNodes() batches the uids it
 * must fetch within ONE call, so a call with a size that is not a multiple of 30
 * ends in a part-empty request (100 uids = 30+30+30+10 = 4 requests; 90 = 3).
 * A multiple of 30 also costs one batch of node objects in memory (≈ 300 at most).
 * test/proton-runtime.test.ts pins the constant against the SDK's.
 */
export const SDK_NODE_BATCH = 30;
export const LISTING_BATCH = 3 * SDK_NODE_BATCH;

/** The slice of the SDK client that listChildren needs (a fake in tests). */
export interface ListingClient {
  iterateFolderChildrenNodeUids(folderUid: string, filter: undefined, signal?: AbortSignal): AsyncIterable<string>;
  iterateNodes(uids: string[], signal?: AbortSignal): AsyncIterable<unknown>;
}

/**
 * Child uids page by page, node metadata in batches (served from the entity cache
 * when fresh): memory stays bounded by one batch for huge folders.
 */
export async function* listChildren(sdk: ListingClient, folderUid: string, signal?: AbortSignal): AsyncGenerator<RemoteNode> {
  let batch: string[] = [];
  const flush = async function* () {
    const uids = batch;
    batch = [];
    for await (const n of sdk.iterateNodes(uids, signal)) {
      if (typeof n === 'object' && n !== null && 'missingUid' in n) continue; // removed between listing and loading
      const r = toRemote(n as NodeEntity);
      if (!r.trashed) yield r;
    }
  };
  for await (const uid of sdk.iterateFolderChildrenNodeUids(folderUid, undefined, signal)) {
    batch.push(uid);
    if (batch.length >= LISTING_BATCH) yield* flush();
  }
  if (batch.length) yield* flush();
}

/** For test/crypto-keystore.test.ts: drives the real endpoint the SDK uses. */
export { CryptoProxy };
/** For the build-patch test (PATCHES.md #10): the classes the patched peak check uses. */
export { SDKDiagnosticBase as DiagnosticBaseForTests } from '@protontech/drive-sdk/dist/diagnostic/sdkDiagnosticBase';
export { BufferedSeekableStream as SeekableStreamForTests } from '@protontech/drive-sdk/dist/internal/download/seekableStream';
/** For the build-patch test (PATCHES.md #12): the SDK's upload digest class. */
export { UploadDigests as UploadDigestsForTests } from '@protontech/drive-sdk/dist/internal/upload/digests';
export { IntegrityVerificationStream as IntegrityStreamForTests } from '@protontech/drive-sdk/dist/diagnostic/integrityVerificationStream';
export { StreamUploader as StreamUploaderForTests } from '@protontech/drive-sdk/dist/internal/upload/streamUploader';

/** EXIF lives in the file header for every format the SDK parses; never read whole images into RAM. */
const EXIF_HEADER_BYTES = 256 * 1024;

async function headerBlob(abs: string, size: number, mtimeMs: number) {
  const fh = await fs.promises.open(abs, 'r');
  try {
    const len = Math.min(size, EXIF_HEADER_BYTES);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    return { lastModified: mtimeMs, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + len) as ArrayBuffer };
  } finally {
    await fh.close();
  }
}

const THUMB_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/bmp', 'image/tiff', 'image/webp']);

/** Same sizes/limits as the official CLI (cli/src/commands/fileSystem/generateThumbnails.ts). */
export async function makeThumbnails(abs: string, mediaType: string): Promise<Thumbnail[]> {
  if (!THUMB_TYPES.has(mediaType)) return [];
  const sharp = (await import('sharp')).default;
  // No libvips operation cache: every image is decoded once and never reused, the
  // cache only holds memory (measured: −10–30 MiB RSS with 5 parallel uploads).
  sharp.cache(false);
  // limitInputPixels bounds decode memory for hostile/huge images (≈ 268 MP default).
  const img = sharp(abs, { failOn: 'none', limitInputPixels: 0x3fff * 0x3fff, sequentialRead: true }).rotate();
  const meta = await img.metadata();
  if (!meta.width || !meta.height) return [];
  // WebP effort 2 instead of the default 4: measured on 24 MP photos −38 % encode
  // time (0.84 → 0.52 s for the 1920 px preview) at the same size (±1 %).
  const fit = async (side: number, maxBytes: number) => {
    for (let q = 90; q > 0; q -= 10) {
      const out = await img.clone().resize(side, side, { fit: 'inside', withoutEnlargement: true }).webp({ quality: q, effort: 2 }).toBuffer();
      if (out.length <= maxBytes) return out;
    }
    return undefined;
  };
  const t1 = await fit(512, 64 * 1024 - 512);
  if (!t1) return [];
  const out: Thumbnail[] = [{ type: ThumbnailType.Type1, thumbnail: new Uint8Array(t1) }];
  const isJpegOrWebp = /^image\/(jpe?g|webp)$/.test(mediaType);
  if (Math.max(meta.width, meta.height) > 1920 || !isJpegOrWebp) {
    const t2 = await fit(1920, 1024 * 1024 - 512);
    if (t2) out.push({ type: ThumbnailType.Type2, thumbnail: new Uint8Array(t2) });
  }
  return out;
}

/**
 * Bounded LRU implementation of the SDK's cache interface. The SDK's own
 * MemoryCache is documented as "not recommended in production": it never evicts
 * (memory grows with every node ever seen — a Verify of a million files keeps a
 * million decrypted nodes) and setEntity scans every tag list (quadratic). Here
 * every operation is O(1) amortised and the size is capped; an evicted entry is
 * simply fetched/decrypted again when needed.
 */
export class LruCache<T> {
  private map = new Map<string, { value: T; tags?: string[] }>();
  private byTag = new Map<string, Set<string>>();
  /** Characters held in string values (the node cache stores JSON): diagnostics. */
  private chars = 0;
  constructor(private readonly max: number) {}
  private weigh(v: T) {
    return typeof v === 'string' ? v.length : 0;
  }
  async clear() {
    this.map.clear();
    this.byTag.clear();
    this.chars = 0;
  }
  private untag(key: string, tags?: string[]) {
    for (const t of tags ?? []) {
      const set = this.byTag.get(t);
      set?.delete(key);
      if (set && set.size === 0) this.byTag.delete(t);
    }
  }
  async setEntity(key: string, value: T, tags?: string[]) {
    const old = this.map.get(key);
    if (old) {
      this.untag(key, old.tags);
      this.map.delete(key);
      this.chars -= this.weigh(old.value);
    }
    this.map.set(key, { value, tags });
    this.chars += this.weigh(value);
    for (const t of tags ?? []) {
      let set = this.byTag.get(t);
      if (!set) this.byTag.set(t, (set = new Set()));
      set.add(key);
    }
    if (this.map.size > this.max) {
      // Evict the oldest 10% in ONE pass: a V8 Map iterator has to skip deleted
      // slots from the front, so evicting one entry per insert is quadratic.
      let drop = this.map.size - Math.floor(this.max * 0.9);
      for (const [k, e] of this.map) {
        if (drop-- <= 0) break;
        this.map.delete(k);
        this.untag(k, e.tags);
        this.chars -= this.weigh(e.value);
      }
    }
  }
  async getEntity(key: string): Promise<T> {
    const e = this.map.get(key);
    if (!e) throw Error('Entity not found');
    this.map.delete(key);
    this.map.set(key, e); // most recently used
    return e.value;
  }
  async *iterateEntities(keys: string[]) {
    for (const key of keys) {
      const e = this.map.get(key);
      yield e ? { key, ok: true as const, value: e.value } : { key, ok: false as const, error: 'Entity not found' };
    }
  }
  async *iterateEntitiesByTag(tag: string) {
    yield* this.iterateEntities([...(this.byTag.get(tag) ?? [])]);
  }
  async removeEntities(keys: string[]) {
    for (const key of keys) {
      const e = this.map.get(key);
      if (!e) continue;
      this.map.delete(key);
      this.untag(key, e.tags);
      this.chars -= this.weigh(e.value);
    }
  }
  get size() {
    return this.map.size;
  }
  /** Approximate bytes of string values (one-byte JSON). */
  get bytes() {
    return this.chars;
  }
}

/** Tiny counting semaphore. */
function semaphore(n: number) {
  let active = 0;
  const waiters: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    while (active >= n) await new Promise<void>((r) => waiters.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

/**
 * Thumbnails decoded at the same time. Measured on 24 MP JPEGs (test/bench/perf/
 * thumbnails.mjs, 8 cores): one decode is single-threaded (1.06 cores, ~0.9 s,
 * ~35 MiB RSS); 2/4 at a time give 2.0×/3.5–4× the images per second, 6 give no
 * more than 4. So: one decode per core except one left for the encryption and
 * request work, at most THUMBNAIL_CAP. The uploads running at the same time are
 * the only callers (one thumbnail each, before its upload starts), so the number of
 * parallel uploads (1–5) bounds it from the other side without a second setting.
 */
export const THUMBNAIL_CAP = 4;
export function thumbnailConcurrencyFor(cores: number): number {
  return Math.min(THUMBNAIL_CAP, Math.max(1, Math.floor(cores) - 1));
}

/** makeThumbnails behind a gate of `n` concurrent decodes (memory bound). */
export function gatedThumbnails(n: number, make: (abs: string, mediaType: string) => Promise<Thumbnail[]> = makeThumbnails) {
  const gate = semaphore(Math.max(1, n));
  return (abs: string, mediaType: string) => gate(() => make(abs, mediaType));
}

/* ------------------------------------------------------------------------ */
/* SDK telemetry metrics (diagnostics)                                       */
/* ------------------------------------------------------------------------ */

type Counts = Record<string, number>;
const bump = (c: Counts, k: string, n = 1) => {
  // Bounded: categories come from the SDK's fixed enums; anything else is "other".
  const key = Object.keys(c).length < 24 || k in c ? k : 'other';
  c[key] = (c[key] ?? 0) + n;
};

/**
 * The SDK's metric events, aggregated in fixed-size counters (no per-file data):
 * uploads, downloads, content encryption/decryption throughput, decryption and
 * verification errors, API retries. Shown in the diagnostics export.
 */
export class SdkMetrics {
  since = Date.now();
  upload = { count: 0, failed: 0, bytes: 0, errors: {} as Counts };
  download = { count: 0, failed: 0, bytes: 0, errors: {} as Counts };
  crypto = { encryption: { count: 0, bytes: 0, ms: 0 }, decryption: { count: 0, bytes: 0, ms: 0 } };
  decryptionErrors: Counts = {};
  verificationErrors: Counts = {};
  blockVerification = { errors: 0, retryHelped: 0 };
  apiRetries = { succeeded: 0, failedAttempts: 0 };
  longWaits = 0;

  onEvent(m: { event?: Record<string, unknown> }) {
    const e = m?.event ?? {};
    switch (e.eventName) {
      case 'upload':
        this.upload.count++;
        this.upload.bytes += Number(e.uploadedSize ?? 0);
        if (e.error) {
          this.upload.failed++;
          bump(this.upload.errors, String(e.error));
        }
        break;
      case 'download':
        this.download.count++;
        this.download.bytes += Number(e.downloadedSize ?? 0);
        if (e.error) {
          this.download.failed++;
          bump(this.download.errors, String(e.error));
        }
        break;
      case 'performance': {
        const t = e.type === 'content_encryption' ? this.crypto.encryption : this.crypto.decryption;
        t.count++;
        t.bytes += Number(e.bytesProcessed ?? 0);
        t.ms += Number(e.milliseconds ?? 0);
        break;
      }
      case 'decryptionError':
        bump(this.decryptionErrors, String(e.field ?? 'unknown'));
        break;
      case 'verificationError':
        bump(this.verificationErrors, String(e.field ?? 'unknown'));
        break;
      case 'blockVerificationError':
        this.blockVerification.errors++;
        if (e.retryHelped) this.blockVerification.retryHelped++;
        break;
      case 'apiRetrySucceeded':
        this.apiRetries.succeeded++;
        this.apiRetries.failedAttempts += Number(e.failedAttempts ?? 0);
        break;
      case 'debounceLongWait':
        this.longWaits++;
        break;
    }
  }

  snapshot() {
    const mbps = (t: { bytes: number; ms: number }) => (t.ms > 0 ? Math.round((t.bytes / 1e6 / (t.ms / 1000)) * 10) / 10 : null);
    return {
      since: this.since,
      upload: { ...this.upload, errors: { ...this.upload.errors } },
      download: { ...this.download, errors: { ...this.download.errors } },
      crypto: {
        encryption: { ...this.crypto.encryption, MBps: mbps(this.crypto.encryption) },
        decryption: { ...this.crypto.decryption, MBps: mbps(this.crypto.decryption) },
      },
      decryptionErrors: { ...this.decryptionErrors },
      verificationErrors: { ...this.verificationErrors },
      blockVerification: { ...this.blockVerification },
      apiRetries: { ...this.apiRetries },
      longWaits: this.longWaits,
    };
  }
}

/* ------------------------------------------------------------------------ */
/* Feature flags: the SDK's small-file upload                               */
/* ------------------------------------------------------------------------ */

/** The SDK sends a file as one request when (size + thumbnails) × 1.1 < 128 KiB. */
export const SMALL_UPLOAD_LIMIT = 128 * 1024;
export const smallUploadEligible = (size: number) => size * 1.1 < SMALL_UPLOAD_LIMIT;

/**
 * Feature flags the app gives the SDK. Only DriveSmallFileUpload is on: a new
 * file or revision under 128 KiB is one request (POST …/files/small) instead of
 * draft → block URLs → block upload → commit. `PDB_SMALL_FILE_UPLOAD=0` turns it
 * off; if Proton answers the small endpoint with "not available", it is switched
 * off for the rest of the process.
 */
export class AppFeatureFlags {
  smallFileUpload = process.env.PDB_SMALL_FILE_UPLOAD !== '0';
  disabledReason: string | null = null;
  async isEnabled(flagName: string): Promise<boolean> {
    return flagName === 'DriveSmallFileUpload' && this.smallFileUpload;
  }
  disableSmallFileUpload(reason: string): boolean {
    if (!this.smallFileUpload) return false;
    this.smallFileUpload = false;
    this.disabledReason = reason;
    return true;
  }
}

/**
 * Does this error mean "the small-file endpoint is not available" (as opposed to
 * a normal upload error such as a name conflict, quota or a missing folder)?
 */
export function smallUploadUnavailable(e: unknown): boolean {
  const err = e as { statusCode?: number; code?: number; name?: string; message?: string } | null;
  if (!err) return false;
  if (err.name === 'NodeWithSameNameExistsValidationError') return false;
  if (err.code === 2501 || err.code === 200300 || err.code === 200301 || err.code === 200001 || err.code === 200002 || err.code === 200003) return false;
  if (err.statusCode === 404 || err.statusCode === 405 || err.statusCode === 501) return true;
  return /feature|not (available|enabled|supported|allowed)|unknown (route|endpoint)/i.test(String(err.message ?? ''));
}

/**
 * Run an upload; when the small-file path was used and Proton says it is not
 * available, turn the flag off and try once more through the normal path.
 */
export async function withSmallUploadFallback<T>(flags: AppFeatureFlags, size: number, fn: () => Promise<T>, log: (m: string) => void): Promise<T> {
  const usedSmall = flags.smallFileUpload && smallUploadEligible(size);
  try {
    return await fn();
  } catch (e) {
    if (!usedSmall || !smallUploadUnavailable(e)) throw e;
    if (flags.disableSmallFileUpload(String((e as Error)?.message ?? e).slice(0, 200))) log('Proton does not accept small-file uploads for this account; using the normal upload from now on');
    return await fn();
  }
}

/* ------------------------------------------------------------------------ */
/* Runtime                                                                   */
/* ------------------------------------------------------------------------ */

let cryptoReady = false;

/** An SDK diagnostic event reduced to safe fields (no keys, no content); null for log noise. */
function toCheckResult(r: Record<string, any>): VerifyTreeResult | null {
  const t = String(r.type);
  if (t === 'metric' || t === 'log_warning' || t === 'log_error') return null;
  const sensitive = r.sensitiveNodeDetails as { name?: { ok: boolean; value?: string }; parentUid?: string } | undefined;
  const name = sensitive?.name?.ok ? sensitive.name.value : (r.expectedNode?.name as string | undefined);
  const detail =
    t === 'http_error'
      ? `HTTP ${r.response?.status ?? '?'}`
      : t === 'sdk_error'
        ? String(r.call ?? '')
        : t === 'fatal_error'
          ? String(r.message ?? '').slice(0, 200)
          : t === 'unverified_author'
            ? String(r.authorType ?? '')
            : t === 'content_integrity_error' || t === 'expected_structure_integrity_error'
              ? [r.claimedSizeInBytes !== r.computedSizeInBytes && r.computedSizeInBytes != null ? 'size' : '', r.claimedSha1 && r.computedSha1 && r.claimedSha1 !== r.computedSha1 ? 'sha1' : ''].filter(Boolean).join(',')
              : undefined;
  return {
    type: t,
    nodeUid: r.safeNodeDetails?.nodeUid,
    parentUid: r.parentNodeUid ?? sensitive?.parentUid ?? undefined,
    name,
    expected: r.expectedNode ? { sha1: r.expectedNode.expectedSha1, size: r.expectedNode.expectedSizeInBytes } : undefined,
    claimed: t === 'expected_structure_integrity_error' ? { sha1: r.claimedSha1, size: r.claimedSizeInBytes } : undefined,
    detail,
  };
}

export async function createRuntime(opts: RuntimeOptions): Promise<ProtonRuntime> {
  const log = opts.log ?? (() => {});
  const baseUrl = opts.baseUrl || 'drive-api.proton.me';
  const header = appVersionHeader(opts.appVersion, opts.appBuild);
  const notices: UpdateNotice[] = [];
  let last429At = 0;
  const stats = { total: 0, byEndpoint: {} as Record<string, number>, byStatus: {} as Record<string, number> };
  const noticeOnce = (kind: UpdateNotice['kind'], message: string) => {
    if (notices.some((n) => n.message === message)) return;
    notices.push({ kind, message, at: Date.now() });
    log('warn', message);
  };

  if (!cryptoReady) {
    // Process-wide singleton in @protontech/crypto: initialise exactly once.
    CryptoApi.init({});
    endpoint = new CryptoEndpoint();
    CryptoProxy.setEndpoint(endpoint, (e) => e.clearKeyStore());
    cryptoReady = true;
  }

  const sessionFile = new SessionFile(opts.sessionDir);
  const credentials = new Credentials(sessionFile);
  const lostCbs = new Set<() => void>();
  credentials.lost = () => lostCbs.forEach((cb) => cb());
  lostCbs.add(() => stopEvents()); // no polling with a dead session

  const logger = {
    debug: (m: string) => log('debug', m),
    info: (m: string) => log('info', m),
    warn: (m: string) => log('warn', m),
    error: (m: string, e?: unknown) => log('error', `${m}${e instanceof Error ? `: ${e.message}` : ''}`),
  };

  const apiClient = new ApiClient({
    baseUrl,
    appVersion: header,
    credentials,
    logger,
    headers: { 'x-pm-drive-sdk-version': SDK_VERSION },
    afterResponseHooks: [
      ({ request: req, response: res }) => {
        stats.total++;
        stats.byStatus[res.status] = (stats.byStatus[res.status] ?? 0) + 1; // 429 = Proton rate limit
        if (res.status === 429) last429At = Date.now();
        try {
          const u = new URL(req.url);
          // Mask ids (long tokens) so the endpoint shape is countable.
          const shape = `${req.method} ${u.pathname.replace(/\/[A-Za-z0-9_=-]{16,}(?=\/|$)/g, '/:id').replace(/\/\d+(?=\/|$)/g, '/:n')}`;
          stats.byEndpoint[shape] = (stats.byEndpoint[shape] ?? 0) + 1;
        } catch {
          /* uncountable URL */
        }
        const d = res.headers.get('x-pm-date') ?? res.headers.get('date');
        const t = d ? new Date(d) : null;
        if (t && !Number.isNaN(t.getTime())) updateServerTime(t);
        const platform = res.headers.get('x-pm-drive-platform-requirements');
        if (platform) {
          const kv = Object.fromEntries(platform.trim().split(/\s+/).map((p) => p.split('=') as [string, string]));
          const newer = (v?: string) => !!v && cmpSemver(SDK_VERSION, v) < 0;
          if (newer(kv.required)) noticeOnce('required', `Proton requires Drive SDK ${kv.required} or newer (this build uses ${SDK_VERSION}).`);
          else if (newer(kv.suggested)) noticeOnce('suggested', `Proton recommends Drive SDK ${kv.suggested} or newer (this build uses ${SDK_VERSION}).`);
        }
      },
    ],
  });

  const { auth, addresses } = await initAccount({
    authClientId: 'external-drive',
    apiClient,
    credentials,
    cryptoProxy: CryptoProxy,
    srpApi: { computeKeyPassword, generateKeySalt, getRandomSrpVerifier, getSrp },
    logger,
    accountUrl: baseUrl.startsWith('drive-api.') ? baseUrl.replace(/^drive-api\./, 'account.') : undefined,
  });

  const httpClient = sdkHttpClient(apiClient, credentials);

  let latestEvent: string | null = null;
  // Bounded: memory does not grow with the number of Drive items a run touches.
  // Sized from a production run: listing a huge folder decrypts every node (and its
  // key); the app keeps what it needs itself, so the SDK caches only need the
  // working set (folders, recent nodes). Keys are the heavy entries (OpenPGP key
  // objects, measured in production): listing only needs the parent folder's key.
  const envInt = (k: string) => (Number(process.env[k]) > 0 ? Number(process.env[k]) : undefined);
  const entitiesCache = new LruCache<string>(opts.entityCacheSize ?? envInt('PDB_ENTITY_CACHE') ?? 5_000);
  const cryptoCache = new LruCache<unknown>(opts.cryptoCacheSize ?? envInt('PDB_CRYPTO_CACHE') ?? 200);
  // The SDK's default telemetry prints every API request (INFO) and every metric to
  // the console: tens of thousands of lines per run. Route it through our logger
  // instead: warnings and errors always, the rest only with PDB_DEBUG.
  const metrics = new SdkMetrics();
  const telemetry = new Telemetry({
    logFilter: new LogFilter({ globalLevel: process.env.PDB_DEBUG ? LogLevel.DEBUG : LogLevel.WARNING }),
    logHandlers: [
      {
        log: (r: { level: string; loggerName: string; message: string; error?: unknown }) => {
          const lvl = r.level === 'ERROR' ? 'error' : r.level === 'WARNING' ? 'warn' : 'debug';
          const err = r.error instanceof Error ? `: ${r.error.message}` : '';
          log(lvl, `${r.loggerName}: ${r.message}${err}`);
        },
      },
    ],
    metricHandlers: [
      {
        onEvent: (m: { event: Record<string, unknown> }) => {
          metrics.onEvent(m);
          log('debug', `metric ${String(m.event?.eventName ?? '')}`);
        },
      },
    ],
  } as never);

  const flags = new AppFeatureFlags();
  // Everything the SDK client needs except caches and telemetry (shared with the
  // diagnostic client of "Check on Drive", which brings its own).
  const clientParams = {
    httpClient: httpClient as never,
    account: {
      getOwnPrimaryAddress: () => addresses.getOwnPrimaryAddress(),
      getOwnAddresses: () => addresses.getOwnAddresses(),
      getOwnAddress: (x: string) => addresses.getOwnAddress(x),
      hasProtonAccount: (e: string) => addresses.hasProtonAccount(e),
      getPublicKeys: (e: string, f?: boolean) => addresses.getPublicKeys(e, f),
    } as never,
    openPGPCryptoModule: new OpenPGPCryptoWithCryptoProxy(CryptoProxy as never),
    srpModule: { getSrp, computeKeyPassword, generateKeySalt, getRandomSrpVerifier } as never,
    config: { baseUrl, clientUid: opts.clientUid },
    featureFlagProvider: flags,
    latestEventIdProvider: { getLatestEventId: async () => latestEvent },
  };
  const sdk = new ProtonDriveClient({
    ...clientParams,
    telemetry: telemetry as never,
    entitiesCache: entitiesCache as never,
    cryptoCache: cryptoCache as never,
  } as never);

  /**
   * "Check on Drive" in single steps: a fresh client (no entity cache, a small
   * bounded key cache) and the diagnostic module's per-node checks. The app walks
   * the tree (drive-check.ts), so it can checkpoint, pause and run nodes side by side.
   */
  function openCheck(o: { content: 'peakOnly' | true; signal?: AbortSignal }): CheckSession {
    if (!credentials.isLoggedIn()) throw new DriveError('UNAUTHENTICATED', 'Proton login required');
    const keys = new LruCache<unknown>(500);
    const client = new ProtonDriveClient({ ...clientParams, telemetry: telemetry as never, entitiesCache: new NullCache() as never, cryptoCache: keys as never } as never);
    // The diagnostic asks for downloaders without a signal; give them the session's,
    // so Stop and shutdown also end a download in flight (Full check of a big file).
    if (o.signal) {
      const own = client.getFileDownloader.bind(client);
      (client as { getFileDownloader: typeof own }).getFileDownloader = (n, s) => own(n, s ?? o.signal);
    }
    // verifyNode is internal (TS private); PATCHES.md #11, the bundle test checks that it exists.
    const diag = new SDKDiagnosticBase(client as never, { verifyContent: o.content, verifyThumbnails: false } as never) as unknown as {
      verifyNode(node: unknown, expected: unknown): AsyncIterable<Record<string, any>>;
    };
    // CheckNode uid -> SDK node, counted: a folder is held by its parent's listing and
    // by its own walk at the same time, and each lets go of it on its own.
    const nodes = new Map<string, { n: unknown; refs: number }>();
    const wrap = (n: any): CheckNode => {
      const held = nodes.get(n.uid);
      if (held) {
        held.n = n;
        held.refs++;
      } else nodes.set(n.uid, { n, refs: 1 });
      return {
        uid: n.uid,
        name: n.name?.ok ? n.name.value : null,
        folder: n.type === 'folder',
        trashed: !!n.trashTime,
        parentUid: n.parentUid ?? null,
        scope: n.treeEventScopeId,
      };
    };
    const letGo = (list: CheckNode[]) => {
      for (const c of list) {
        const held = nodes.get(c.uid);
        if (held && --held.refs <= 0) nodes.delete(c.uid);
      }
    };
    const raw = (c: CheckNode) => {
      const held = nodes.get(c.uid);
      if (!held) throw new Error('check node no longer held');
      return held.n as any;
    };
    const collect = async (it: AsyncIterable<Record<string, any>>) => {
      const out: VerifyTreeResult[] = [];
      for await (const r of it) {
        const x = toCheckResult(r);
        if (x) out.push(x);
      }
      return out;
    };
    return {
      async node(uid, signal) {
        signal?.throwIfAborted();
        try {
          return wrap(await client.getNode(uid));
        } catch (e) {
          throw mapError(e);
        }
      },
      async children(folder, signal) {
        const out: CheckNode[] = [];
        try {
          for await (const c of client.iterateFolderChildren(raw(folder), undefined, signal)) out.push(wrap(c));
        } catch (e) {
          letGo(out); // a listing that fails half-way holds nothing
          throw mapError(e);
        }
        return out;
      },
      async verify(node, expected, signal) {
        signal?.throwIfAborted();
        return collect(diag.verifyNode(raw(node), expected));
      },
      release: letGo,
      dispose() {
        nodes.clear();
        void keys.clear();
      },
    };
  }

  /* ---------------- events (cache coherence, one feed for the app) ---------------- */
  // The app reads Drive's change feed itself (event-feed.ts) on the main client, so the SDK's
  // cache listeners still see every event; the deprecated subscribeToTreeEvents kept polling
  // every 30 s after dispose() (its EventManager is never stopped). The feed reads on its timer
  // only while held by Drive activity (drive.ts starts and pauses it); runs drain it before they
  // start, and a Check on Drive drains it on its own poll while it runs.
  const folderChangedCbs = new Set<(uid: string, ev?: DriveChange) => void>();
  const feed = createEventFeed(
    {
      async latest(scope, signal) {
        try {
          for await (const ev of sdk.iterateEvents(scope, undefined, signal)) if (ev.type === 'fast_forward') return ev.eventId;
        } catch (e) {
          throw mapError(e);
        }
        throw new DriveError('UNKNOWN', 'Drive gave no event cursor');
      },
      async *read(scope, cursor, signal) {
        const it = sdk.iterateEvents(scope, cursor, signal)[Symbol.asyncIterator]();
        for (;;) {
          let r: IteratorResult<Record<string, any>>;
          try {
            r = await it.next();
          } catch (e) {
            throw mapError(e);
          }
          if (r.done) return;
          yield toCheckEvent(r.value);
        }
      },
    },
    {
      // A new cursor: what the entity cache holds may be older than it (or a gap was skipped).
      reset: async (_scope, why) => {
        await entitiesCache.clear();
        if (why === 'gap') folderChangedCbs.forEach((cb) => cb('*'));
      },
      log: (m) => log('warn', m),
    },
  );
  feed.listen((_scope, ev) => {
    if (ev.kind !== 'node') return;
    latestEvent = ev.id;
    const change: DriveChange = { uid: ev.uid, parentUid: ev.parentUid, trashed: ev.trashed, deleted: ev.deleted };
    if (ev.parentUid) folderChangedCbs.forEach((cb) => cb(ev.parentUid!, change));
    folderChangedCbs.forEach((cb) => cb(ev.uid, change));
  });
  let myScope: string | null = null;
  const filesScope = async () => (myScope ??= (await sdk.getMyFilesRootFolder()).treeEventScopeId);
  /** Drive activity holds the feed (one hold; drive.ts pauses it after idle time). */
  let activity: (() => void) | null = null;
  const startEvents = async () => {
    if (activity || !credentials.isLoggedIn()) return;
    const scope = await filesScope();
    if (activity) return;
    activity = feed.hold(scope);
    await feed.drain(scope); // now, not 30 s later: the cache is current from the start
  };
  const stopEvents = () => {
    activity?.();
    activity = null;
  };
  /** Everything Drive changed up to now reaches the cache before a run reads from it. */
  const drainEvents = async () => {
    if (!credentials.isLoggedIn()) return;
    await feed.drain(await filesScope());
  };

  /* ---------------- login (browser fork flow) ---------------- */
  let loginState: LoginStatus = { state: credentials.isLoggedIn() ? 'authenticated' : 'idle' };
  let loginAbort: AbortController | null = null;
  const startLogin = async (): Promise<LoginStatus> => {
    if (loginState.state === 'awaiting' && loginAbort && !loginAbort.signal.aborted) return loginState;
    loginAbort?.abort();
    const ctrl = new AbortController();
    loginAbort = ctrl;
    loginState = { state: 'awaiting' };
    let resolveUrl!: () => void;
    const urlReady = new Promise<void>((r) => (resolveUrl = r));
    void (async () => {
      try {
        stopEvents();
        feed.reset(); // another account may sign in
        myScope = null;
        folderChangedCbs.forEach((cb) => cb('*')); // what changed while signed out is not in any feed: compare everything again
        await Promise.allSettled([entitiesCache.clear(), cryptoCache.clear()]);
        await auth.authViaWeb((url) => {
          if (ctrl.signal.aborted) throw new Error('Cancelled');
          loginState = { state: 'awaiting', signInUrl: url };
          resolveUrl();
        }, ctrl.signal);
        if (loginAbort === ctrl) loginState = { state: 'authenticated' };
        startEvents().catch((e) => log('warn', `event subscription failed: ${e instanceof Error ? e.message : e}`));
      } catch (e) {
        if (loginAbort === ctrl) {
          loginState = ctrl.signal.aborted
            ? { state: 'idle' }
            : { state: 'failed', error: /timed out/i.test(String((e as Error)?.message)) ? 'Sign-in timed out — start again.' : 'Proton sign-in failed — try again.' };
        }
        log('warn', `login failed: ${e instanceof Error ? e.message : e}`);
      } finally {
        resolveUrl();
      }
    })();
    await Promise.race([urlReady, new Promise((r) => setTimeout(r, 30_000))]);
    return loginState;
  };

  /* ---------------- account ---------------- */
  let accountCache: { at: number; value: AccountInfo } | null = null;
  const account = async (force = false): Promise<AccountInfo | null> => {
    if (!credentials.isLoggedIn()) return null;
    if (!force && accountCache && Date.now() - accountCache.at < 60_000) return accountCache.value;
    const res = await httpClient.fetchJson({ url: `${apiClient.baseUrlWithProtocol}/core/v4/users`, method: 'GET', timeoutMs: 30_000 });
    if (res.status === 401 || res.status === 403 || !credentials.isLoggedIn()) {
      // The refresh hook already tried; a 4xx refresh rejection signed us out.
      if (!credentials.isLoggedIn()) return null;
      throw mapError({ statusCode: res.status, message: `HTTP ${res.status}` });
    }
    if (!res.ok) throw mapError({ statusCode: res.status, name: res.status >= 500 ? 'ServerError' : '', message: `HTTP ${res.status}` });
    const u = ((await res.json()) as { User?: Record<string, any> }).User ?? {};
    if (typeof u.ID !== 'string') throw new DriveError('SERVER', 'Proton returned no user id');
    const value: AccountInfo = {
      userId: u.ID,
      email: u.Email ?? null,
      displayName: u.DisplayName ?? u.Name ?? null,
      maxSpace: Number(u.MaxSpace ?? 0),
      usedSpace: Number(u.UsedSpace ?? 0),
      driveUsed: Number(u.ProductUsedSpace?.Drive ?? 0),
    };
    accountCache = { at: Date.now(), value };
    return value;
  };

  /* ---------------- drive service ---------------- */
  const thumbnails = gatedThumbnails(opts.thumbnailConcurrency ?? thumbnailConcurrencyFor(os.availableParallelism()));
  const guard = async <T>(fn: () => Promise<T>, fallback?: DriveErrorCode): Promise<T> => {
    if (!credentials.isLoggedIn()) throw new DriveError('UNAUTHENTICATED', 'Proton login required');
    try {
      return await fn();
    } catch (e) {
      const mapped = mapError(e, fallback);
      if (!credentials.isLoggedIn()) throw new DriveError('UNAUTHENTICATED', 'Proton session expired', { cause: e });
      throw mapped;
    }
  };

  const metadataFor = async (file: LocalFile, o: UploadOptions) => {
    let additionalMetadata: object | undefined;
    if (o.mediaType.startsWith('image/') && o.mediaType !== 'image/svg+xml') {
      try {
        additionalMetadata = (await generateAdditionalNodeMetadata(await headerBlob(file.abs, file.size, file.mtimeMs), o.mediaType)).additionalMetadata;
      } catch {
        additionalMetadata = undefined; // metadata is optional; never fail an upload over EXIF
      }
    }
    return {
      mediaType: o.mediaType,
      expectedSize: file.size,
      modificationTime: file.mtimeMs > 0 ? new Date(Math.round(file.mtimeMs)) : undefined,
      ...(additionalMetadata && { additionalMetadata }),
      ...(o.overrideDraft && { overrideExistingDraftByOtherClient: true }),
      ...(o.expectedSha1 && { expectedSha1: o.expectedSha1 }),
    };
  };

  const thumbnailsFor = async (file: LocalFile, o: UploadOptions): Promise<Thumbnail[]> => {
    if (!o.thumbnails) return [];
    try {
      return await thumbnails(file.abs, o.mediaType);
    } catch (e) {
      log('debug', `thumbnail skipped for ${file.abs}: ${e instanceof Error ? e.message : e}`);
      return []; // a broken image still gets backed up, just without a preview
    }
  };

  const runUpload = async (
    getUploader: (meta: Awaited<ReturnType<typeof metadataFor>>, signal: AbortSignal) => Promise<{ uploadFromStream: (s: ReadableStream, t: Thumbnail[], p?: (n: number) => void) => Promise<{ completion(): Promise<{ nodeUid: string; nodeRevisionUid: string }> }> }>,
    file: LocalFile,
    o: UploadOptions,
  ): Promise<UploadResult> => {
    const meta = await metadataFor(file, o);
    const thumbs = await thumbnailsFor(file, o);
    // One short-lived signal per upload, linked to the run's signal only while the
    // upload runs. The SDK's FileUploader adds an 'abort' listener to the signal it
    // gets and never removes it: given the run's signal, every finished uploader
    // (with its buffers) stayed reachable until the run ended — a live heap growing
    // ~4 MB/min in production. Unlinked here, each upload is collectable when done.
    const local = scopedSignal(o.signal);
    // The app hashes the bytes it reads ITSELF, apart from the SDK's digest of the
    // same bytes (PATCHES.md #12): see there why this second hash must stay.
    const hash = createHash('sha1');
    const { stream, close } = fileStream(file.abs, o, hash);
    try {
      const uploader = await getUploader(meta, local.signal);
      const ctrl = await uploader.uploadFromStream(stream, thumbs);
      const done = await ctrl.completion();
      return { nodeUid: done.nodeUid, revisionUid: done.nodeRevisionUid, sha1: hash.digest('hex') };
    } finally {
      local.dispose();
      close(); // also when the SDK stopped early and still holds a reader
    }
  };

  const drive: DriveService = {
    rateLimitedAt: () => last429At,
    offlineSince: () => httpClient.offlineSince(),
    root: () => guard(async () => toRemote(await sdk.getMyFilesRootFolder())),
    async getNode(uid) {
      return guard(async () => {
        for await (const n of sdk.iterateNodes([uid])) {
          if ('missingUid' in n) return null;
          return toRemote(n as NodeEntity);
        }
        return null;
      });
    },
    /**
     * Many nodes at once, read from Drive (30 per request), each as getNode would
     * return it. Callers check identity on the result (Mirror trash and moves), so the
     * entity cache is bypassed: it is only marked stale by the event poll, which runs
     * every 30 s at best. A uid Drive reports as missing maps to null; a uid that came
     * back neither way is absent from the map (unknown).
     */
    async getNodes(uids) {
      return guard(async () => {
        const out = new Map<string, RemoteNode | null>();
        if (!uids.length) return out;
        await entitiesCache.removeEntities(uids.map((u) => `node-${u}`)).catch(() => {});
        for await (const n of sdk.iterateNodes(uids)) {
          if ('missingUid' in n) out.set(n.missingUid, null);
          else out.set(n.uid, toRemote(n as NodeEntity));
        }
        return out;
      });
    },
    async *children(folderUid, signal) {
      if (!credentials.isLoggedIn()) throw new DriveError('UNAUTHENTICATED', 'Proton login required');
      try {
        yield* listChildren(sdk, folderUid, signal);
      } catch (e) {
        throw mapError(e);
      }
    },
    createFolder: (parentUid, name) =>
      guard(async () => {
        try {
          return { ...toRemote(await sdk.createFolder(parentUid, name)), created: true };
        } catch (e) {
          const m = mapError(e);
          if (m.code !== 'NAME_CONFLICT' || !m.existingUid || m.existingIsDraft) throw m;
          await entitiesCache.removeEntities([`node-${m.existingUid}`]).catch(() => {});
          const ex = toRemote(await sdk.getNode(m.existingUid));
          if (ex.kind !== 'folder' || ex.parentUid !== parentUid || ex.trashed || ex.name !== name) throw m;
          return { ...ex, created: false };
        }
      }),
    uploadNew: (parentUid, name, file, o) =>
      guard(() => withSmallUploadFallback(flags, file.size, () => runUpload((meta, signal) => sdk.getFileUploader(parentUid, name, meta, signal) as never, file, o), (m) => noticeOnce('unsupported-feature', m))),
    uploadRevision: (nodeUid, file, o) =>
      guard(() => withSmallUploadFallback(flags, file.size, () => runUpload((meta, signal) => sdk.getFileRevisionUploader(nodeUid, meta, signal) as never, file, o), (m) => noticeOnce('unsupported-feature', m))),
    trash: (uids) =>
      guard(async () => {
        const out: { uid: string; ok: boolean; error?: string; code?: DriveErrorCode }[] = [];
        for await (const r of sdk.trashNodes(uids)) {
          if (r.ok) out.push({ uid: r.uid, ok: true });
          else {
            const m = mapError(r.error);
            out.push({ uid: r.uid, ok: false, error: m.message, code: m.code });
          }
        }
        return out;
      }),
    rename: (uid, newName) => guard(async () => toRemote(await sdk.renameNode(uid, newName))),
    revisions: (uid) =>
      guard(async () => {
        const out: { uid: string; active: boolean; size: number | null; sha1: string | null; created: number }[] = [];
        for await (const r of sdk.iterateRevisions(uid)) {
          out.push({
            uid: r.uid,
            active: r.state === 'active',
            size: r.claimedSize ?? null,
            sha1: r.claimedDigests?.sha1 ?? null,
            created: r.creationTime.getTime(),
          });
        }
        return out.sort((a, b) => b.created - a.created);
      }),
    download: (revisionUid, destPath) =>
      guard(async () => {
        const downloader = await sdk.getFileRevisionDownloader(revisionUid);
        const fh = await fs.promises.open(destPath, 'w', 0o600);
        let written = 0;
        try {
          const sink = new WritableStream<Uint8Array>({
            async write(chunk) {
              await fh.write(chunk);
              written += chunk.byteLength;
            },
          });
          await downloader.downloadToStream(sink).completion();
        } finally {
          await fh.close();
        }
        return written;
      }),
    downloadRevision: (revisionUid, write, parentSignal) =>
      guard(async () => {
        const scoped = scopedSignal(parentSignal);
        const signal = scoped.signal;
        try {
        const dl = await sdk.getFileRevisionDownloader(revisionUid, signal);
        let n = 0;
        const sink = new WritableStream<Uint8Array>({
          async write(chunk) {
            await write(chunk);
            n += chunk.byteLength;
          },
        });
        await dl.downloadToStream(sink).completion();
        return n;
        } finally {
          scoped.dispose();
        }
      }),
    restoreRevision: (revisionUid) => guard(async () => sdk.restoreRevision(revisionUid)),
    folderSize: (uid, signal) =>
      guard(async () => {
        const r = await sdk.getFolderSize(uid, signal);
        return { size: r.size, descendants: r.numberOfDescendants };
      }),
    deleteNodes: (uids) => guard(async () => nodeResults(sdk.deleteNodes(uids))),
    restoreNodes: (uids) => guard(async () => nodeResults(sdk.restoreNodes(uids))),
    moveNodes: (uids, parentUid) => guard(async () => nodeResults(sdk.moveNodes(uids, parentUid))),
    copyNodes: (items, parentUid) =>
      guard(async () => {
        const out: { uid: string; ok: boolean; newUid?: string; error?: string; code?: DriveErrorCode }[] = [];
        for await (const r of sdk.copyNodes(items.map((x) => (x.name ? { uid: x.uid, name: x.name } : x.uid)), parentUid) as AsyncIterable<{ uid: string; ok: boolean; newUid?: string; error?: unknown }>) {
          if (r.ok) out.push({ uid: r.uid, ok: true, newUid: r.newUid });
          else {
            const m = mapError(r.error);
            out.push({ uid: r.uid, ok: false, error: m.message, code: m.code });
          }
        }
        return out;
      }),
    readRange: (nodeUid, offset, length, parentSignal) =>
      guard(async () => {
        // A child signal per read (PROJECT-TRAPS: the SDK adds an 'abort' listener it
        // never removes), detached in finally.
        const scoped = scopedSignal(parentSignal);
        const signal = scoped.signal;
        try {
        // getFileDownloader takes one of the SDK's 5 download slots; it is given back
        // only when the stream ends or is cancelled. Always cancel in finally.
        const dl = await sdk.getFileDownloader(nodeUid, signal);
        let stream: ReturnType<typeof dl.getSeekableStream>;
        try {
          stream = dl.getSeekableStream();
        } catch (e) {
          // No claimed block sizes (very old revision): read it whole, keep the range.
          const out = new Uint8Array(length);
          let pos = 0;
          let got = 0;
          const sink = new WritableStream<Uint8Array>({
            write(chunk) {
              const from = Math.max(offset - pos, 0);
              const to = Math.min(chunk.byteLength, offset + length - pos);
              if (to > from) {
                out.set(chunk.subarray(from, to), got);
                got += to - from;
              }
              pos += chunk.byteLength;
            },
          });
          await dl.downloadToStream(sink).completion();
          void e;
          return out.subarray(0, got);
        }
        const reader = (stream as unknown as { reader?: ReadableStreamDefaultReader }).reader;
        try {
          await stream.seek(offset);
          const parts: Uint8Array[] = [];
          let got = 0;
          while (got < length) {
            const { value, done } = await stream.read(length - got);
            if (value?.byteLength) {
              parts.push(value);
              got += value.byteLength;
            }
            if (done) break;
          }
          if (parts.length === 1) return parts[0];
          const out = new Uint8Array(got);
          let at = 0;
          for (const p of parts) {
            out.set(p, at);
            at += p.byteLength;
          }
          return out;
        } finally {
          // The stream holds its own reader (locked), so cancel through it.
          await (reader ? reader.cancel('done') : stream.cancel('done')).catch(() => {});
        }
        } finally {
          scoped.dispose();
        }
      }),
    downloadNode: (nodeUid, write, parentSignal) =>
      guard(async () => {
        const scoped = scopedSignal(parentSignal);
        try {
          const dl = await sdk.getFileDownloader(nodeUid, scoped.signal);
          let n = 0;
          const sink = new WritableStream<Uint8Array>({
            async write(chunk) {
              await write(chunk);
              n += chunk.byteLength;
            },
          });
          await dl.downloadToStream(sink).completion();
          return n;
        } finally {
          scoped.dispose();
        }
      }),
  };

  async function nodeResults(it: AsyncIterable<{ uid: string; ok: boolean; error?: unknown }>) {
    const out: { uid: string; ok: boolean; error?: string; code?: DriveErrorCode }[] = [];
    for await (const r of it) {
      if (r.ok) out.push({ uid: r.uid, ok: true });
      else {
        const m = mapError(r.error);
        out.push({ uid: r.uid, ok: false, error: m.message, code: m.code });
      }
    }
    return out;
  }

  return {
    versions: {
      app: opts.appVersion,
      appVersionHeader: header,
      sdk: SDK_VERSION,
      sdkTag: UPSTREAM.tag,
      sdkCommit: UPSTREAM.commit,
      crypto: UPSTREAM.crypto,
    },
    drive,
    hasSession: () => credentials.isLoggedIn(),
    account,
    login: {
      start: startLogin,
      status: () => (loginState.state === 'awaiting' ? loginState : credentials.isLoggedIn() ? { state: 'authenticated' } : loginState.state === 'authenticated' ? { state: 'idle' } : loginState),
      cancel: () => {
        loginAbort?.abort();
        loginAbort = null;
        if (loginState.state === 'awaiting') loginState = { state: 'idle' };
      },
    },
    async logout() {
      loginAbort?.abort();
      stopEvents();
      feed.reset();
      myScope = null;
      accountCache = null;
      // Revoke the session server-side (best-effort), then forget it locally.
      try {
        if (credentials.isLoggedIn()) await httpClient.fetchJson({ url: `${apiClient.baseUrlWithProtocol}/auth/v4`, method: 'DELETE', timeoutMs: 10_000 });
      } catch {
        /* offline logout still removes the local session */
      }
      await auth.logout();
      await Promise.allSettled([entitiesCache.clear(), cryptoCache.clear()]);
      loginState = { state: 'idle' };
    },
    async clearCaches() {
      await Promise.allSettled([entitiesCache.clear()]);
    },
    startEvents,
    async pauseEvents() {
      // Without the event stream the entity cache could go stale: drop it too.
      stopEvents();
      await entitiesCache.clear();
    },
    cacheStats: () => ({ entities: entitiesCache.size, entitiesBytes: entitiesCache.bytes, crypto: cryptoCache.size, keys: cryptoKeyCount(), events: feed.stats().timers > 0 }),
    events: feed,
    drainEvents,
    onFolderChanged: (cb) => void folderChangedCbs.add(cb),
    onSessionLost: (cb) => void lostCbs.add(cb),
    notices: () => [...notices],
    requestStats: () => ({ total: stats.total, byEndpoint: { ...stats.byEndpoint }, byStatus: { ...stats.byStatus } }),
    sdkMetrics: () => metrics.snapshot(),
    openCheck,
    async dispose() {
      loginAbort?.abort();
      stopEvents();
    },
  };
}

function cmpSemver(a: string, b: string): number {
  const pa = a.match(/(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  const pb = b.match(/(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}
