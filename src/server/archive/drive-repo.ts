import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DriveError, driveErrorCode, type DriveErrorCode, type DriveService, type RemoteNode } from '../proton/types';
import { normalizeProtonPath, PROTON_ROOT } from '../../lib/proton-path';
import { repoCatalog, type FileType, type RepoFile } from './catalog';
import { archiveSets, type ArchiveSet } from './sets';
import type { SetDirs } from './paths';

/**
 * The repository of one Versioned set on Proton Drive (docs/design/versioned-backup.md §3–§5).
 *
 * restic's files are stored one Drive file per repository file, in restic's
 * standard layout below "<set> (versioned)/backup data - do not modify/repo".
 * The catalog (archive_files) knows every file, so listing, HEAD and existence
 * checks never ask Drive. Folder uids are kept in archive_sets.layout: only the set
 * folder, the warning file and owner.json are checked once per run.
 */

export const WARNING_NAME = '! DO NOT TOUCH - READ ME.txt';
export const DATA_FOLDER = 'backup data - do not modify';
export const OWNER_NAME = 'owner.json';
export const KEY_NAME = 'recovery key.txt';
export const BLOCK = 4 << 20; // the SDK's encryption block size

export const WARNING_TEXT = `DO NOT TOUCH THIS FOLDER
========================

This folder is a versioned backup made by Proton Drive Backup.
It holds your files as encrypted, deduplicated data blocks. You cannot open
them here, and you do not need to.

Do not rename, move or delete anything in this folder. A missing block can
make files in older versions unrecoverable. If something was deleted by
mistake, restore it from the Proton Drive trash, then click "Verify" for this
backup set in the app. Emptying the Drive trash removes this safety net.

To restore files, use the app: Backup sets → this set → Versions.

Without the app (for example after a disk failure), you need the recovery key
or the recovery file of this backup set, and one of these two ways:
  1. Rescue mode: start the image with "rescue", sign in, import this folder,
     restore. See "Restore without the app" in the README.
  2. Download the folder "backup data - do not modify/repo" with the Proton
     Drive web app or desktop app, then run restic (https://restic.net) on the
     copy: restic -r ./repo --no-lock restore latest --target ./restored
     The recovery key is the password.
README: https://github.com/traktuner/docker-proton-drive-backup
`;

/** An HTTP status for restic plus a plain message. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: DriveErrorCode | 'GONE' | 'IN_USE',
  ) {
    super(message);
  }
}

const TRANSIENT = new Set<DriveErrorCode | null>(['RATE_LIMITED', 'NETWORK', 'SERVER']);

export interface RepoOptions {
  drive: DriveService;
  set: ArchiveSet;
  dirs: SetDirs;
  installationId: string;
  log?: (msg: string) => void;
  /** Upload speed limit (Settings), applied per byte read from the spool. */
  throttle?: (bytes: number) => Promise<void>;
  /** How long a request is held on transient Proton errors before 503 (default 30 min). */
  holdMs?: number;
  /** Abort a transfer after this long without a byte of progress (default 10 min). */
  stallMs?: number;
  /** First retry delay (doubles up to 60 s). */
  retryBaseMs?: number;
  /** Block cache size in bytes (default: the set's cacheLimitMb). */
  blockCacheBytes?: number;
  /** Called when a pack was uploaded and confirmed (parity), with the spool path still present. */
  onPackStored?: (name: string, spoolPath: string, size: number) => Promise<void>;
  /** Phase 3: rebuild a lost pack from parity; returns the new node or null. */
  rebuild?: (f: RepoFile) => Promise<boolean>;
}

export interface RepoCounters {
  waits: number;
  uploads: number;
  uploadBytes: number;
  downloads: number;
  downloadBytes: number;
  blockHits: number;
  restoredFromTrash: number;
  movedBack: number;
  rebuilt: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/** An AbortSignal that also fires after `ms` without touch(). */
function stallGuard(parent: AbortSignal | undefined, ms: number) {
  const ctrl = new AbortController();
  let fired = false;
  const relay = () => ctrl.abort(parent?.reason);
  if (parent?.aborted) ctrl.abort(parent.reason);
  else parent?.addEventListener('abort', relay, { once: true });
  let timer = setTimeout(fire, ms);
  function fire() {
    fired = true;
    ctrl.abort(new Error('stalled'));
  }
  return {
    signal: ctrl.signal,
    touch: () => {
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
    get fired() {
      return fired;
    },
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', relay);
    },
  };
}

/** SHA-1 of a local file (hex), streamed. */
export async function sha1Of(file: string): Promise<string> {
  const h = createHash('sha1');
  for await (const c of fs.createReadStream(/*turbopackIgnore: true*/ file)) h.update(c as Buffer);
  return h.digest('hex');
}

export class DriveRepo {
  readonly setId: string;
  readonly counters: RepoCounters = { waits: 0, uploads: 0, uploadBytes: 0, downloads: 0, downloadBytes: 0, blockHits: 0, restoredFromTrash: 0, movedBack: 0, rebuilt: 0 };
  private layout: Record<string, string>;
  private folderUid: string | null;
  private readonly holdMs: number;
  private readonly stallMs: number;
  private readonly retryBaseMs: number;
  private readonly blockCap: number;
  private blockBytes = -1;
  private readonly folderLocks = new Map<string, Promise<string>>();

  constructor(private readonly o: RepoOptions) {
    this.setId = o.set.id;
    this.layout = { ...o.set.layout };
    this.folderUid = o.set.folderUid;
    this.holdMs = o.holdMs ?? 30 * 60_000;
    this.stallMs = o.stallMs ?? 10 * 60_000;
    this.retryBaseMs = o.retryBaseMs ?? 5_000;
    this.blockCap = o.blockCacheBytes ?? o.set.cacheLimitMb * 1024 * 1024;
  }

  get drive() {
    return this.o.drive;
  }

  get dirs(): SetDirs {
    return this.o.dirs;
  }

  private log(m: string) {
    this.o.log?.(m);
  }

  private saveLayout() {
    archiveSets.setLayout(this.setId, this.layout, this.folderUid);
  }

  /** Drop everything known about the Drive folder (it belongs to another backup). */
  forgetAll(): void {
    this.layout = {};
    this.folderUid = null;
  }

  /** Bookkeeping values kept with the layout (catalogComplete, ownerWrittenAt). */
  getMark(k: string): string | undefined {
    return this.layout[k];
  }

  setMark(k: string, v: string | null): void {
    if (v === null) delete this.layout[k];
    else this.layout[k] = v;
    this.saveLayout();
  }

  /**
   * Hold the request through transient Proton errors (rate limit, network, 5xx):
   * restic ignores Retry-After and gives up after 15 minutes of its own backoff, so
   * those errors never reach it. Quota → 507, anything else is rethrown.
   */
  async hold<T>(what: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const start = Date.now();
    let delay = this.retryBaseMs;
    for (;;) {
      try {
        return await fn();
      } catch (e) {
        const code = driveErrorCode(e);
        if (code === 'QUOTA') throw new HttpError(507, 'Proton storage is full', 'QUOTA');
        if (signal?.aborted) throw e;
        if (!TRANSIENT.has(code) || Date.now() - start + delay > this.holdMs) {
          if (TRANSIENT.has(code)) throw new HttpError(503, `${what}: ${(e as Error).message}`, code!);
          throw e;
        }
        this.counters.waits++;
        this.log(`${what}: ${code}, waiting ${Math.round(delay / 1000)} s`);
        await sleep(delay, signal);
        delay = Math.min(delay * 2, 60_000);
      }
    }
  }

  /* ---------------------------------------------------------------- layout */

  private async resolveTarget(create: boolean): Promise<RemoteNode | null> {
    const d = this.o.drive;
    let node = await this.hold('root', () => d.root());
    const p = normalizeProtonPath(this.o.set.targetPath);
    const segs = p === PROTON_ROOT ? [] : p.slice(PROTON_ROOT.length + 1).split('/');
    for (const seg of segs) {
      let next: RemoteNode | null = null;
      for await (const c of d.children(node.uid)) if (c.name === seg && c.kind === 'folder') next = c;
      if (!next) {
        if (!create) return null;
        next = await this.hold('create folder', () => d.createFolder(node.uid, seg));
      }
      node = next;
    }
    return node;
  }

  /**
   * Find the set folder (by uid, else by path) and create the base layout when
   * `create`. Returns false when the set folder does not exist and create is false.
   */
  async open(create: boolean): Promise<boolean> {
    const d = this.o.drive;
    let folder: RemoteNode | null = null;
    if (this.folderUid) {
      folder = await this.hold('check set folder', () => d.getNode(this.folderUid!));
      if (folder?.trashed && d.restoreNodes) {
        this.log('the set folder was in the Drive trash: restoring it');
        await this.hold('restore set folder', () => d.restoreNodes!([folder!.uid]));
        folder = { ...folder, trashed: false };
      }
    }
    if (!folder) {
      const target = await this.resolveTarget(create);
      if (!target) return false;
      for await (const c of d.children(target.uid)) if (c.name === this.o.set.folderName && c.kind === 'folder') folder = c;
      if (!folder) {
        if (!create) return false;
        folder = await this.hold('create set folder', () => d.createFolder(target.uid, this.o.set.folderName));
      }
      if (folder.uid !== this.folderUid) this.layout = {};
      this.folderUid = folder.uid;
      this.saveLayout();
    }
    if (create) {
      for (const t of ['keys', 'locks', 'snapshots', 'index', 'data'] as const) await this.folder(t);
    }
    return true;
  }

  get setFolderUid() {
    return this.folderUid;
  }

  /**
   * The repository config already in the set folder, read without creating or
   * changing anything (a new set must not touch a folder that holds another backup).
   * Null when there is none.
   */
  async peekConfig(signal?: AbortSignal): Promise<Buffer | null> {
    const d = this.o.drive;
    if (!this.folderUid || !d.downloadNode) return null;
    const child = async (parent: string, name: string) => {
      let hit: RemoteNode | null = null;
      await this.hold('list', async () => {
        hit = null;
        for await (const c of d.children(parent, signal)) if (c.name === name && !c.trashed) hit = c;
      });
      return hit as RemoteNode | null;
    };
    const bd = await child(this.folderUid, DATA_FOLDER);
    const repo = bd && (await child(bd.uid, 'repo'));
    const cfg = repo && (await child(repo.uid, 'config'));
    if (!cfg) return null;
    const chunks: Buffer[] = [];
    await this.hold('read config', () => d.downloadNode!(cfg.uid, async (c) => void chunks.push(Buffer.from(c))));
    return Buffer.concat(chunks);
  }

  private static readonly TREE: Record<string, [string, string]> = {
    bd: ['set', DATA_FOLDER],
    repo: ['bd', 'repo'],
    keys: ['repo', 'keys'],
    locks: ['repo', 'locks'],
    snapshots: ['repo', 'snapshots'],
    index: ['repo', 'index'],
    data: ['repo', 'data'],
    parity: ['bd', 'parity'],
    stripes: ['parity', 'stripes'],
    manifest: ['parity', 'manifest'],
    meta: ['parity', 'meta'],
    'meta-keys': ['meta', 'keys'],
    'meta-snapshots': ['meta', 'snapshots'],
    keydir: ['bd', 'key'],
  };

  private parentOf(key: string): [string, string] {
    const fixed = DriveRepo.TREE[key];
    if (fixed) return fixed;
    if (/^d[0-9a-f]{2}$/.test(key)) return ['data', key.slice(1)];
    if (/^s[0-9a-f]{2}$/.test(key)) return ['stripes', key.slice(1)];
    throw new Error(`unknown folder ${key}`);
  }

  /** Uid of a layout folder, created (idempotently) when unknown. */
  async folder(key: string): Promise<string> {
    if (key === 'set') {
      if (!this.folderUid) throw new HttpError(500, 'repository not opened');
      return this.folderUid;
    }
    const known = this.layout[key];
    if (known) return known;
    let p = this.folderLocks.get(key);
    if (!p) {
      p = (async () => {
        const [parentKey, name] = this.parentOf(key);
        const parent = await this.folder(parentKey);
        const node = await this.hold(`create folder ${name}`, () => this.o.drive.createFolder(parent, name));
        this.layout[key] = node.uid;
        this.saveLayout();
        return node.uid;
      })();
      this.folderLocks.set(key, p);
      p.finally(() => this.folderLocks.delete(key)).catch(() => {});
    }
    return p;
  }

  /** Forget a folder uid (and everything below it) after Drive said it is gone. */
  private forgetFolder(uid: string) {
    const gone = new Set(Object.entries(this.layout).filter(([, v]) => v === uid).map(([k]) => k));
    let grew = true;
    while (grew) {
      grew = false;
      for (const k of Object.keys(this.layout)) {
        if (gone.has(k) || k.startsWith('owner') || k.startsWith('warn') || k.startsWith('keyfile') || k === 'catalogComplete') continue;
        try {
          if (gone.has(this.parentOf(k)[0])) {
            gone.add(k);
            grew = true;
          }
        } catch {
          /* not a folder key */
        }
      }
    }
    for (const k of gone) delete this.layout[k];
    this.saveLayout();
  }

  folderKeyFor(type: FileType, name: string): string {
    if (type === 'config') return 'repo';
    if (type === 'data') return `d${name.slice(0, 2)}`;
    return type;
  }

  /* -------------------------------------------------------- small helpers */

  /** Upload (or replace) a small app file in the set folder or below backup data. */
  private async putSmall(key: 'warn' | 'owner' | 'keyfile', folderKey: string, name: string, content: string): Promise<string> {
    const d = this.o.drive;
    const tmp = path.join(/*turbopackIgnore: true*/ this.o.dirs.spool, `.${key}-${process.pid}-${Date.now()}`);
    fs.writeFileSync(/*turbopackIgnore: true*/ tmp, content, { mode: 0o600 });
    try {
      const file = { abs: tmp, size: Buffer.byteLength(content), mtimeMs: Date.now() };
      const opts = { mediaType: name.endsWith('.json') ? 'application/json' : 'text/plain', thumbnails: false };
      const existing = this.layout[key];
      if (existing) {
        const node = await this.hold('check file', () => d.getNode(existing));
        if (node && !node.trashed) {
          const r = await this.hold(`update ${name}`, () => d.uploadRevision(existing, file, opts));
          this.layout[`${key}Sha1`] = r.sha1;
          this.saveLayout();
          return existing;
        }
      }
      const parent = await this.folder(folderKey);
      let r;
      try {
        r = await this.hold(`upload ${name}`, () => d.uploadNew(parent, name, file, opts));
      } catch (e) {
        if (driveErrorCode(e) !== 'NAME_CONFLICT') throw e;
        const ex = (e as DriveError).existingUid!;
        r = await this.hold(`update ${name}`, () => d.uploadRevision(ex, file, opts));
      }
      this.layout[key] = r.nodeUid;
      this.layout[`${key}Sha1`] = r.sha1;
      this.saveLayout();
      return r.nodeUid;
    } finally {
      fs.rmSync(/*turbopackIgnore: true*/ tmp, { force: true });
    }
  }

  /** The warning file: checked every run, recreated when missing (§3). */
  async ensureWarning(): Promise<void> {
    const uid = this.layout.warn;
    if (uid) {
      const n = await this.hold('check warning file', () => this.o.drive.getNode(uid));
      if (n && !n.trashed) return;
      delete this.layout.warn;
    }
    await this.putSmall('warn', 'set', WARNING_NAME, WARNING_TEXT);
  }

  /**
   * owner.json guards against two installations writing the same repository.
   * 'ours' when the file on Drive is the one we wrote last (by SHA-1, no download)
   * or names our installation; 'foreign' when another installation wrote it.
   */
  async checkOwner(): Promise<'ours' | 'foreign' | 'missing'> {
    const d = this.o.drive;
    const uid = this.layout.owner;
    let node: RemoteNode | null = null;
    if (uid) node = await this.hold('check owner', () => d.getNode(uid));
    if (!node || node.trashed) {
      // Lost bookkeeping (import, cold start): look it up by name, once.
      node = null;
      const bd = await this.folder('bd');
      for await (const c of d.children(bd)) if (c.name === OWNER_NAME && c.kind === 'file') node = c;
      if (!node) return 'missing';
      this.layout.owner = node.uid;
      this.saveLayout();
    }
    if (node.sha1 && node.sha1 === this.layout.ownerSha1) return 'ours';
    const owner = await this.readOwner(node.uid);
    if (owner?.installation === this.o.installationId) {
      this.layout.ownerSha1 = node.sha1 ?? '';
      this.saveLayout();
      return 'ours';
    }
    return 'foreign';
  }

  async readOwner(uid = this.layout.owner): Promise<{ installation?: string; lastRunAt?: number } | null> {
    if (!uid || !this.o.drive.downloadNode) return null;
    const chunks: Buffer[] = [];
    await this.hold('read owner', () => this.o.drive.downloadNode!(uid, async (c) => void chunks.push(Buffer.from(c))));
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return null;
    }
  }

  async writeOwner(extra: { lastRunAt?: number } = {}): Promise<void> {
    const body = JSON.stringify(
      { format: 1, app: 'proton-drive-backup', installation: this.o.installationId, setId: this.setId, writtenAt: new Date().toISOString(), ...extra },
      null,
      2,
    );
    await this.putSmall('owner', 'bd', OWNER_NAME, body + '\n');
  }

  /** The optional copy of the recovery key under key/ (§10). */
  async writeKeyCopy(text: string): Promise<void> {
    await this.putSmall('keyfile', 'keydir', KEY_NAME, text);
  }

  /* ---------------------------------------------- parity/meta/ copies (§9) */

  private static metaFolder(type: FileType): string | null {
    return type === 'config' ? 'meta' : type === 'keys' ? 'meta-keys' : type === 'snapshots' ? 'meta-snapshots' : null;
  }

  /** Copy of config, a key file or a snapshot under parity/meta/ (best-effort). */
  async copyToMeta(type: FileType, name: string, file: string): Promise<void> {
    const folder = DriveRepo.metaFolder(type);
    if (!folder) return;
    const key = `${type}/${name}`;
    if (repoCatalog.get(this.setId, 'meta' as FileType, key)) return;
    const uid = await this.uploadAux(folder, name, file);
    repoCatalog.put(this.setId, { type: 'meta' as FileType, name: key, size: fs.statSync(/*turbopackIgnore: true*/ file).size, nodeUid: uid, parentUid: this.layout[folder] ?? null });
  }

  async dropMetaCopy(type: FileType, name: string): Promise<void> {
    const row = repoCatalog.get(this.setId, 'meta' as FileType, `${type}/${name}`);
    if (!row) return;
    if (row.nodeUid) await this.trashAndDelete([row.nodeUid]);
    repoCatalog.remove(this.setId, 'meta' as FileType, row.name);
  }


  /** The meta copy of a lost small file, verified against its name; null when none. */
  async readMetaCopy(type: FileType, name: string): Promise<Buffer | null> {
    const row = repoCatalog.get(this.setId, 'meta' as FileType, `${type}/${name}`);
    if (!row?.nodeUid || !this.o.drive.downloadNode) return null;
    const chunks: Buffer[] = [];
    try {
      await this.hold('read meta copy', () => this.o.drive.downloadNode!(row.nodeUid!, async (c) => void chunks.push(Buffer.from(c))));
    } catch (e) {
      if (driveErrorCode(e) === 'NOT_FOUND') return null;
      throw e;
    }
    const buf = Buffer.concat(chunks);
    if (type !== 'config' && createHash('sha256').update(buf).digest('hex') !== name) return null;
    return buf;
  }

  /** Uid of an existing key copy (key/recovery key.txt), found by listing; null if none. */
  async findKeyCopy(): Promise<string | null> {
    const d = this.o.drive;
    const bd = await this.folder('bd');
    let keyDir: string | null = null;
    for await (const c of d.children(bd)) if (c.kind === 'folder' && c.name === 'key') keyDir = c.uid;
    if (!keyDir) return null;
    this.layout.keydir = keyDir;
    this.saveLayout();
    for await (const c of d.children(keyDir)) if (c.kind === 'file' && c.name === KEY_NAME) return c.uid;
    return null;
  }

  async removeKeyCopy(): Promise<void> {
    const uid = this.layout.keyfile;
    if (!uid) return;
    await this.trashAndDelete([uid]);
    delete this.layout.keyfile;
    delete this.layout.keyfileSha1;
    this.saveLayout();
  }

  /* ------------------------------------------------------------- uploads */

  /**
   * Upload a spooled repository file. The catalog row is written only after
   * Proton confirmed the upload. A name that already exists on Drive (a crash
   * between confirmation and record) is adopted when the size matches: names are
   * SHA-256 hashes of the content.
   */
  async upload(type: FileType, name: string, spoolPath: string, size: number, signal?: AbortSignal, sha1?: string): Promise<RepoFile> {
    const d = this.o.drive;
    // The SDK checks the uploaded content against this SHA-1 (computed while spooling).
    const expectedSha1 = sha1 ?? (await sha1Of(spoolPath));
    const key = this.folderKeyFor(type, name);
    let overrideDraft = false;
    let attempt = 0;
    const result = await this.hold(
      `upload ${type}/${name.slice(0, 8)}`,
      async (): Promise<{ nodeUid: string; parentUid: string }> => {
        const parentUid = await this.folder(key);
        const guard = stallGuard(signal, this.stallMs);
        try {
          const r = await d.uploadNew(parentUid, name, { abs: spoolPath, size, mtimeMs: Date.now() }, {
            mediaType: 'application/octet-stream',
            thumbnails: false,
            signal: guard.signal,
            onProgress: () => guard.touch(),
            throttle: this.o.throttle,
            overrideDraft,
            expectedSha1,
          });
          return { nodeUid: r.nodeUid, parentUid };
        } catch (e) {
          const code = driveErrorCode(e);
          if (code === 'NAME_CONFLICT') {
            const de = e as DriveError;
            if (de.existingIsDraft && !overrideDraft) {
              overrideDraft = true;
              throw new DriveError('NETWORK', 'replacing an unfinished upload');
            }
            const ex = de.existingUid ? await d.getNode(de.existingUid) : null;
            // Adopt only what is provably the same content (names are SHA-256 of it):
            // same size, and the SHA-1 Drive stores when it has one.
            if (ex && !ex.trashed && ex.kind === 'file' && ex.size === size && (!ex.sha1 || ex.sha1 === expectedSha1)) return { nodeUid: ex.uid, parentUid };
            if (ex && attempt++ < 1) {
              await this.trashAndDelete([ex.uid]);
              throw new DriveError('NETWORK', 'replaced a damaged copy');
            }
            throw e;
          }
          if (code === 'NOT_FOUND' && attempt++ < 2) {
            // The target folder was deleted on Drive: forget it and create it again.
            this.forgetFolder(parentUid);
            throw new DriveError('NETWORK', 'target folder recreated');
          }
          if (guard.fired && !signal?.aborted) throw new DriveError('NETWORK', 'no progress for 10 minutes');
          throw e;
        } finally {
          guard.dispose();
        }
      },
      signal,
    );
    this.counters.uploads++;
    this.counters.uploadBytes += size;
    const f: RepoFile = { type, name, size, nodeUid: result.nodeUid, parentUid: result.parentUid, state: 'ok', createdAt: Date.now() };
    repoCatalog.put(this.setId, f);
    return f;
  }

  /**
   * Upload a file that is not a repository file (parity, manifest) into a layout
   * folder; returns its node uid. A leftover with the same name (an interrupted
   * update) is replaced.
   */
  async uploadAux(folderKey: string, name: string, file: string, signal?: AbortSignal): Promise<string> {
    const d = this.o.drive;
    const size = fs.statSync(/*turbopackIgnore: true*/ file).size;
    const expectedSha1 = await sha1Of(file);
    let replaced = false;
    const r = await this.hold(
      `upload ${name.slice(0, 12)}`,
      async () => {
        const parent = await this.folder(folderKey);
        try {
          return await d.uploadNew(parent, name, { abs: file, size, mtimeMs: Date.now() }, { mediaType: 'application/octet-stream', thumbnails: false, signal, throttle: this.o.throttle, expectedSha1 });
        } catch (e) {
          if (driveErrorCode(e) === 'NAME_CONFLICT' && !replaced && (e as DriveError).existingUid) {
            replaced = true;
            await this.trashAndDelete([(e as DriveError).existingUid!]);
            throw new DriveError('NETWORK', 'replaced a leftover');
          }
          if (driveErrorCode(e) === 'NOT_FOUND') {
            this.forgetFolder(parent);
            throw new DriveError('NETWORK', 'target folder recreated');
          }
          throw e;
        }
      },
      signal,
    );
    this.counters.uploads++;
    this.counters.uploadBytes += size;
    return r.nodeUid;
  }

  /* ------------------------------------------------------------ deletion */

  /** Trash, then delete permanently (§4). NOT_FOUND counts as done. */
  async trashAndDelete(uids: string[]): Promise<void> {
    const d = this.o.drive;
    for (let i = 0; i < uids.length; i += 100) {
      const batch = uids.slice(i, i + 100);
      const res = await this.hold('trash', () => d.trash(batch));
      const trashed = res.filter((r) => r.ok || r.code === 'NOT_FOUND').map((r) => r.uid);
      const failed = res.filter((r) => !r.ok && r.code !== 'NOT_FOUND');
      if (failed.length) throw new DriveError(failed[0].code ?? 'UNKNOWN', failed[0].error ?? 'trash failed');
      if (d.deleteNodes && trashed.length) {
        const del = await this.hold('delete', () => d.deleteNodes!(trashed));
        const bad = del.filter((r) => !r.ok && r.code !== 'NOT_FOUND');
        if (bad.length) this.log(`permanent delete failed for ${bad.length} item(s): ${bad[0].error}; they stay in the Drive trash`);
      }
    }
  }

  /* ----------------------------------------------------------- downloads */

  /**
   * Make sure a catalogued file is where we left it. Repair chain steps 1–3
   * (§9): moved → move back; trashed → restore; gone → rebuild from parity.
   * Returns the (possibly new) file row, or throws HttpError 404 when lost.
   */
  async locate(f: RepoFile): Promise<RepoFile> {
    const d = this.o.drive;
    const node = f.nodeUid ? await this.hold('check file', () => d.getNode(f.nodeUid!)) : null;
    if (node) {
      // Per-node results: a refused restore or move is not a repair.
      const ok = (r: { ok: boolean; code?: DriveErrorCode; error?: string }[] | undefined, what: string) => {
        const x = r?.[0];
        if (x?.ok) return;
        if (x?.code === 'QUOTA') throw new HttpError(507, 'Proton storage is full', 'QUOTA');
        throw new HttpError(503, `${what} of ${f.type}/${f.name.slice(0, 8)} failed: ${x?.error ?? 'no result'}`, x?.code ?? 'SERVER');
      };
      if (node.trashed && d.restoreNodes) {
        ok(await this.hold('restore from trash', () => d.restoreNodes!([node.uid])), 'restore from the trash');
        this.counters.restoredFromTrash++;
        this.log(`${f.type}/${f.name.slice(0, 8)} was in the Drive trash and has been restored`);
      }
      if (f.parentUid && node.parentUid !== f.parentUid && d.moveNodes) {
        ok(await this.hold('move back', () => d.moveNodes!([node.uid], f.parentUid!)), 'move back');
        this.counters.movedBack++;
        this.log(`${f.type}/${f.name.slice(0, 8)} was moved on Drive and has been moved back`);
      }
      if (f.state === 'missing') repoCatalog.setState(this.setId, f.type, f.name, 'ok');
      return { ...f, state: f.state === 'missing' ? 'ok' : f.state };
    }
    if (f.state !== 'retired') repoCatalog.setState(this.setId, f.type, f.name, 'missing');
    if (f.type === 'data' && this.o.rebuild && (await this.o.rebuild(f))) {
      this.counters.rebuilt++;
      const again = repoCatalog.get(this.setId, f.type, f.name);
      if (again?.nodeUid) return again;
    }
    throw new HttpError(404, `${f.type}/${f.name} is missing on Drive`, 'GONE');
  }

  /** Run a download; on NOT_FOUND walk the repair chain once and retry. */
  private async withNode<T>(f: RepoFile, what: string, fn: (uid: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let cur = f;
    for (let pass = 0; ; pass++) {
      if (!cur.nodeUid || cur.state === 'missing') cur = await this.locate(cur);
      try {
        return await this.hold(what, () => fn(cur.nodeUid!), signal);
      } catch (e) {
        if (driveErrorCode(e) !== 'NOT_FOUND' || pass > 0) throw e;
        cur = await this.locate(cur);
      }
    }
  }

  private metaPath(f: RepoFile) {
    return path.join(/*turbopackIgnore: true*/ this.o.dirs.meta, f.type, f.name);
  }

  /** Keep a local copy of a small file that was just uploaded (served without Proton). */
  keepMeta(type: FileType, name: string, spoolPath: string): void {
    const dest = path.join(/*turbopackIgnore: true*/ this.o.dirs.meta, type, name);
    fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ dest), { recursive: true });
    fs.renameSync(/*turbopackIgnore: true*/ spoolPath, dest);
  }

  dropMeta(type: FileType, name: string): void {
    fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ this.o.dirs.meta, type, name), { force: true });
  }

  /** Whole small file (config, keys, snapshots, index, locks): local copy first. */
  async readSmall(f: RepoFile, signal?: AbortSignal): Promise<Buffer> {
    const p = this.metaPath(f);
    try {
      const b = fs.readFileSync(/*turbopackIgnore: true*/ p);
      if (b.length === f.size) return b;
    } catch {
      /* not cached */
    }
    const chunks: Buffer[] = [];
    await this.withNode(
      f,
      `download ${f.type}/${f.name.slice(0, 8)}`,
      async (uid) => {
        chunks.length = 0;
        await this.o.drive.downloadNode!(uid, async (c) => void chunks.push(Buffer.from(c)), signal);
      },
      signal,
    );
    const buf = Buffer.concat(chunks);
    this.counters.downloads++;
    this.counters.downloadBytes += buf.length;
    if (buf.length !== f.size) throw new HttpError(500, `${f.type}/${f.name}: size mismatch`, 'INTEGRITY');
    if (f.type !== 'config' && f.type !== 'locks' && createHash('sha256').update(buf).digest('hex') !== f.name) {
      throw new HttpError(500, `${f.type}/${f.name}: content does not match its name`, 'INTEGRITY');
    }
    if (f.type !== 'locks') {
      fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ p), { recursive: true });
      fs.writeFileSync(/*turbopackIgnore: true*/ `${p}.tmp`, buf);
      fs.renameSync(/*turbopackIgnore: true*/ `${p}.tmp`, p);
    }
    return buf;
  }

  /** A whole pack, verified by the SDK, streamed chunk by chunk. */
  async downloadWhole(f: RepoFile, write: (c: Uint8Array) => Promise<void>, signal?: AbortSignal): Promise<number> {
    let started = false;
    const n = await this.withNode(
      f,
      `download data/${f.name.slice(0, 8)}`,
      async (uid) => {
        if (started) throw new DriveError('UNKNOWN', 'download failed after the first byte');
        return this.o.drive.downloadNode!(
          uid,
          async (c) => {
            started = true;
            await write(c);
          },
          signal,
        );
      },
      signal,
    );
    this.counters.downloads++;
    this.counters.downloadBytes += n;
    return n;
  }

  private blockPath(name: string, i: number) {
    return path.join(/*turbopackIgnore: true*/ this.o.dirs.blocks, name.slice(0, 2), `${name}.${i}`);
  }

  private evictBlocks() {
    if (this.blockBytes < 0) {
      this.blockBytes = 0;
      for (const f of this.listBlocks()) this.blockBytes += f.size;
    }
    if (this.blockBytes <= this.blockCap) return;
    const files = this.listBlocks().sort((a, b) => a.atime - b.atime);
    for (const f of files) {
      if (this.blockBytes <= this.blockCap * 0.9) break;
      fs.rmSync(/*turbopackIgnore: true*/ f.path, { force: true });
      this.blockBytes -= f.size;
    }
  }

  private listBlocks(): { path: string; size: number; atime: number }[] {
    const out: { path: string; size: number; atime: number }[] = [];
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(/*turbopackIgnore: true*/ this.o.dirs.blocks);
    } catch {
      return out;
    }
    for (const d of dirs) {
      const full = path.join(/*turbopackIgnore: true*/ this.o.dirs.blocks, d);
      let names: string[] = [];
      try {
        names = fs.readdirSync(/*turbopackIgnore: true*/ full);
      } catch {
        continue;
      }
      for (const n of names) {
        try {
          const st = fs.statSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ full, n));
          out.push({ path: path.join(/*turbopackIgnore: true*/ full, n), size: st.size, atime: st.mtimeMs });
        } catch {
          /* raced */
        }
      }
    }
    return out;
  }

  /** One 4 MiB block of a pack, from the block cache or through the seekable stream. */
  async block(f: RepoFile, i: number, signal?: AbortSignal): Promise<Buffer> {
    const p = this.blockPath(f.name, i);
    const want = Math.min(BLOCK, f.size - i * BLOCK);
    try {
      const b = fs.readFileSync(/*turbopackIgnore: true*/ p);
      if (b.length === want) {
        const now = new Date();
        fs.utimesSync(/*turbopackIgnore: true*/ p, now, now);
        this.counters.blockHits++;
        return b;
      }
    } catch {
      /* miss */
    }
    const data = await this.withNode(f, `read data/${f.name.slice(0, 8)}`, (uid) => this.o.drive.readRange!(uid, i * BLOCK, want, signal), signal);
    if (data.byteLength !== want) throw new HttpError(500, `data/${f.name}: short read`, 'INTEGRITY');
    this.counters.downloadBytes += want;
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (this.blockCap > 0) {
      fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ p), { recursive: true });
      fs.writeFileSync(/*turbopackIgnore: true*/ `${p}.tmp`, buf);
      fs.renameSync(/*turbopackIgnore: true*/ `${p}.tmp`, p);
      if (this.blockBytes >= 0) this.blockBytes += want;
      this.evictBlocks();
    }
    return buf;
  }

  /** Bytes [offset, offset+length) of a pack, through the block cache. */
  async readRange(f: RepoFile, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
    const end = Math.min(offset + length, f.size);
    const parts: Buffer[] = [];
    for (let i = Math.floor(offset / BLOCK); i * BLOCK < end; i++) {
      const b = await this.block(f, i, signal);
      const from = Math.max(offset - i * BLOCK, 0);
      const to = Math.min(end - i * BLOCK, b.length);
      parts.push(b.subarray(from, to));
    }
    this.counters.downloads++;
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }

  /* -------------------------------------------------------------- listing */

  /** Live listing of a repository folder (locks: foreign locks must be visible). */
  async listLive(type: FileType): Promise<RemoteNode[]> {
    const uid = await this.folder(type);
    const out: RemoteNode[] = [];
    await this.hold(`list ${type}`, async () => {
      out.length = 0;
      for await (const c of this.o.drive.children(uid)) if (c.kind === 'file' && c.name) out.push(c);
    });
    return out;
  }

  /**
   * Cold start: rebuild the catalog from the Drive folders (§5). Lists repo/,
   * its type folders and every data/xx folder. Progress is (done, total) folders.
   */
  async rebuildCatalog(onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<{ files: number }> {
    const d = this.o.drive;
    const repoUid = await this.folder('repo');
    const list = async (uid: string) => {
      const out: RemoteNode[] = [];
      await this.hold('list', async () => {
        out.length = 0;
        for await (const c of d.children(uid, signal)) out.push(c);
      });
      return out;
    };
    const top = await list(repoUid);
    let files = 0;
    const put = (type: FileType, n: RemoteNode, parentUid: string) => {
      if (n.kind !== 'file' || !n.name) return;
      repoCatalog.put(this.setId, { type, name: n.name, size: n.size ?? 0, nodeUid: n.uid, parentUid });
      files++;
    };
    const folders: [string, string][] = [];
    for (const n of top) {
      if (n.kind === 'file' && n.name === 'config') put('config', n, repoUid);
      if (n.kind === 'folder' && n.name && ['keys', 'locks', 'snapshots', 'index', 'data'].includes(n.name)) {
        this.layout[n.name] = n.uid;
        folders.push([n.name, n.uid]);
      }
    }
    const dataUid = this.layout.data;
    const sub: [string, string][] = [];
    if (dataUid) {
      for (const n of await list(dataUid)) {
        if (n.kind === 'folder' && n.name && /^[0-9a-f]{2}$/.test(n.name)) {
          this.layout[`d${n.name}`] = n.uid;
          sub.push([n.name, n.uid]);
        }
      }
    }
    this.saveLayout();
    const total = folders.length + sub.length;
    let done = 0;
    for (const [type, uid] of folders) {
      if (type === 'data') {
        done++;
        continue;
      }
      for (const n of await list(uid)) put(type as FileType, n, uid);
      onProgress?.(++done, total);
    }
    for (const [, uid] of sub) {
      for (const n of await list(uid)) put('data', n, uid);
      onProgress?.(++done, total);
    }
    // parity/meta/: the copies of config, key files and snapshots.
    const bd = await this.folder('bd');
    const parityUid = (await list(bd)).find((n) => n.kind === 'folder' && n.name === 'parity')?.uid;
    const metaUid = parityUid ? (await list(parityUid)).find((n) => n.kind === 'folder' && n.name === 'meta')?.uid : undefined;
    if (metaUid) {
      this.layout.parity = parityUid!;
      this.layout.meta = metaUid;
      for (const n of await list(metaUid)) {
        if (n.kind === 'file' && n.name === 'config') repoCatalog.put(this.setId, { type: 'meta' as FileType, name: 'config/config', size: n.size ?? 0, nodeUid: n.uid, parentUid: metaUid });
        if (n.kind === 'folder' && (n.name === 'keys' || n.name === 'snapshots')) {
          this.layout[`meta-${n.name}`] = n.uid;
          for (const c of await list(n.uid)) if (c.kind === 'file' && c.name) repoCatalog.put(this.setId, { type: 'meta' as FileType, name: `${n.name}/${c.name}`, size: c.size ?? 0, nodeUid: c.uid, parentUid: n.uid });
        }
      }
    }
    this.setMark('catalogComplete', '1');
    return { files };
  }
}
