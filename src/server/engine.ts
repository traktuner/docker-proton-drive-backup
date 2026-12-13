import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import { walkSourceStream, relToLocalRoot, sourceMark, LOCAL_ROOT, type StatModeInfo } from './local';
import { catalog, diffFile, type CatalogEntry, type CatalogFile } from './catalog';
import { backupSets, tx, type BackupSet, type SourceMark } from './db';
import { normalizeProtonPath } from '../lib/proton-path';
import type { SkippedFile } from './runs';
import { adaptiveConcurrency, getUploadConfig } from './upload-config';
import { getMirrorSafetyConfig } from './mirror-safety';
import { mediaTypeFor } from './mime';
import { makeThrottle } from './traffic';
import { networkWait } from './network-wait';
import { DriveError, driveErrorCode, type DriveErrorCode, type DriveService, type RemoteNode, type UploadOptions } from './proton/types';

/**
 * Backup engine on the Proton Drive SDK.
 *
 * One pass over the local tree, diffed against the per-set catalog (catalog.ts).
 * Unchanged files cost a stat and an indexed SQLite lookup — no Drive request and
 * no file read. Changed and new files are read ONCE: the same read feeds the
 * encryption, the SHA-1 Drive stores as the revision digest and the speed limit.
 *
 * Modes
 *  - add:    upload files that are not on Drive yet; never updates or deletes.
 *  - backup: upload new files and a NEW REVISION of every changed file (the
 *            previous version stays restorable in Drive); never deletes.
 *  - mirror: backup + move Drive items of locally removed files to the Drive trash.
 *
 * Correctness rules (each has a regression test in engine.test.ts):
 *  1. The catalog only records what Drive confirmed (after `completion()`).
 *  2. Before uploading a revision, the remote node is checked: if Drive already
 *     holds exactly the local content (e.g. the container died after Drive
 *     confirmed the revision but before the SQLite commit) it is adopted — no
 *     second revision. The same applies when a "new" file's name already exists.
 *  3. "Not found" is only ever concluded from Drive's explicit answer; network,
 *     auth, rate-limit and decryption errors abort or retry, never delete or skip.
 *  4. Deletions (mirror) run only if every source is present AND looks like it did
 *     on the last run (an offline NAS share leaves an EMPTY mountpoint behind),
 *     no upload failed, and the share of removed items is within the safety limit.
 *     Each item is re-read from Drive and must still be our node at the expected
 *     place; a folder that contains anything we did not upload is never trashed
 *     as a whole.
 *  5. Dry run uses the very same scan, decisions and deletion planner — only the
 *     final write/trash calls are skipped.
 */


export interface DeltaResult {
  ok: boolean;
  cancelled: boolean;
  newCount: number;
  changedCount: number;
  unchangedCount: number;
  /** Files Drive already had with identical content; recorded without uploading. */
  adoptedCount: number;
  deletedCount: number;
  failedCount: number;
  failedFiles: SkippedFile[];
  uploadedBytes: number;
  /** Why the deletion pass did not run (mirror), if it was skipped. */
  deletionSkipped: string | null;
  message: string;
}

export interface EngineProgress {
  doneFiles: number;
  totalFiles: number;
  doneBytes: number;
  totalBytes: number;
  current: string;
  bytesPerSec?: number;
}

export type Mode = 'add' | 'backup' | 'mirror';

export interface RunSpec {
  setId: string;
  sourcePaths: string[];
  /** Proton path of the target folder ("/my-files/…"). */
  targetPath: string;
  subfolder: string;
  mode: Mode;
  excludes?: string[];
  skipThumbnails?: boolean;
  includeHidden?: boolean;
  /** One-shot: the user confirmed the sources' current state (emptied on purpose,
   *  mounts changed on purpose); it becomes the new reference. */
  confirmSources?: boolean;
}

/** The run specification of a stored set (the one place that maps a set to a run). */
export function specFor(set: BackupSet, extra: Pick<RunSpec, 'confirmSources'> = {}): RunSpec {
  return {
    setId: set.id,
    sourcePaths: set.sourcePaths,
    targetPath: normalizeProtonPath(set.targetPath),
    subfolder: set.targetSubfolder,
    mode: set.mode,
    excludes: set.excludes,
    skipThumbnails: set.skipThumbnails,
    includeHidden: set.includeHidden,
    ...extra,
  };
}

export interface RunHooks {
  log?: (msg: string) => void;
  onProgress?: (p: EngineProgress) => void;
  shouldCancel?: () => boolean;
  /** Aborted on cancel: interrupts in-flight transfers immediately. */
  signal?: AbortSignal;
}

const FAILED_SAMPLE_CAP = 100;
const RETRY_BASE_MS = Number(process.env.PDB_UPLOAD_RETRY_BASE_MS) || 2000;
/**
 * After 50 consecutive 429 answers the SDK refuses every request for 60 s
 * ("Too many server requests"). A rate-limited retry waits that long, so it is
 * never wasted on the SDK's own cool-down (the SDK itself already waits out each
 * 429's Retry-After before it gives up).
 */
const RATE_LIMIT_COOLDOWN_MS = Number(process.env.PDB_RATE_LIMIT_COOLDOWN_MS) || 60_000;

/** How long to wait before retry `attempt` (1-based) after a transient error. */
function retryDelay(code: string, attempt: number): number {
  const backoff = RETRY_BASE_MS * 4 ** (attempt - 1);
  return code === 'RATE_LIMITED' ? Math.max(RATE_LIMIT_COOLDOWN_MS, backoff) : backoff;
}
const SESSION_EXPIRED_MSG =
  'Proton session expired — reconnect to Proton Drive to resume. Nothing was deleted and your backup set is unchanged.';

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

/** Minimal glob → RegExp ( * within a segment, ** across, ? one char ). */
function globToRegExp(glob: string): RegExp {
  let re = glob.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&');
  re = re.replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/]');
  return new RegExp(`^${re}$`, 'i');
}

/** True if rel (or its basename, or any path segment) matches an exclude glob. */
function makeExcluder(patterns: string[]): (rel: string) => boolean {
  const res = patterns.filter((p) => p.trim()).map(globToRegExp);
  if (res.length === 0) return () => false;
  return (rel: string) => {
    const segs = rel.split('/');
    const base = segs[segs.length - 1];
    return res.some((r) => r.test(rel) || r.test(base) || segs.some((s) => r.test(s)));
  };
}

function hasAncestorIn(rel: string, set: Set<string>, includeSelf: boolean): boolean {
  if (includeSelf && set.has(rel)) return true;
  let dir = path.posix.dirname(rel);
  while (dir && dir !== '.') {
    if (set.has(dir)) return true;
    dir = path.posix.dirname(dir);
  }
  return false;
}

/** Entries with no ancestor also in the list (trashing a folder trashes its children). */
export function topMost<T extends { rel: string }>(entries: T[]): T[] {
  const all = new Set(entries.map((e) => e.rel));
  return entries.filter((e) => !hasAncestorIn(e.rel, all, false));
}

function sha1File(abs: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha1');
    const s = createReadStream(abs, { highWaterMark: 1 << 20 });
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

function makeSpeedMeter() {
  let lastT = Date.now();
  let lastB = 0;
  let rate = 0;
  return (total: number): number => {
    const now = Date.now();
    const dt = (now - lastT) / 1000;
    if (dt >= 0.5) {
      const inst = Math.max(0, (total - lastB) / dt);
      rate = rate ? rate * 0.6 + inst * 0.4 : inst;
      lastT = now;
      lastB = total;
    }
    return rate;
  };
}

/** The rel-prefix for a source: "<set-folder>/<source path relative to LOCAL_ROOT>". */
export function relBaseFor(subfolder: string, abs: string): string {
  const rel = relToLocalRoot(abs);
  return rel ? `${subfolder}/${rel}` : subfolder;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait `ms`, checking `stop` every 250 ms (cancel must never wait out a backoff). */
async function sleepUnless(ms: number, stop: () => boolean): Promise<void> {
  for (let w = 0; w < ms && !stop(); w += 250) await sleep(Math.min(250, ms - w));
}

/** FIFO with O(1) shift (Array#shift is O(n): 100k shifts took 9.5 s). */
class Fifo<T> {
  private items: T[] = [];
  private head = 0;
  get length() {
    return this.items.length - this.head;
  }
  push(x: T) {
    this.items.push(x);
  }
  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const x = this.items[this.head++];
    if (this.head > 4096 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head); // compact now and then
      this.head = 0;
    }
    return x;
  }
}
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 160);

/** Human reason for one file's failure (run summary / skipped-files panel). */
function describeUploadError(e: unknown): string {
  const code = driveErrorCode(e);
  const fsCode = code ? undefined : (e as NodeJS.ErrnoException)?.code;
  if (fsCode && /^E[A-Z]+$/.test(fsCode)) return `not readable (${fsCode})`;
  switch (code) {
    case 'UNAUTHENTICATED':
      return 'Proton session expired';
    case 'INVALID_NAME':
      return 'name not allowed by Proton Drive (at most 255 characters, no "/")';
    case 'QUOTA':
      return 'Drive storage is full';
    case 'NAME_CONFLICT':
      return 'a conflicting item already exists on Drive';
    case 'NETWORK':
      return 'network error talking to Proton';
    case 'RATE_LIMITED':
      return 'rate-limited by Proton';
    case 'INTEGRITY':
      return 'the file changed while it was being uploaded';
    case 'DECRYPTION':
      return 'Drive metadata could not be decrypted';
    case 'FOLDER_FULL':
      return 'the Drive folder has reached Proton Drive\'s limit of items per folder — files in it are skipped (exclude this folder, or split it locally)';
    case 'TOO_DEEP':
      return 'folders are nested deeper than Proton Drive allows';
    case 'FILE_TOO_LARGE':
      return 'the file is larger than the Proton plan allows';
    default:
      return errMsg(e) || 'upload failed';
  }
}

const TRANSIENT = new Set(['NETWORK', 'RATE_LIMITED', 'SERVER', 'INTEGRITY', 'UNKNOWN']);

/**
 * Name of the N-th continuation folder of a local folder ("<name> · part N", at most
 * 255 bytes). Proton refuses more than ~30,000 items per folder (API 200300); the
 * items that do not fit go to these sibling folders, recorded in drive_parts.
 */
export function partName(name: string, n: number): string {
  const suffix = ` · part ${n}`;
  const chars = [...name]; // code points: never cut a character in half
  while (chars.length && Buffer.byteLength(chars.join('') + suffix) > 255) chars.pop();
  return chars.join('') + suffix;
}

/** Refusals that no retry will change: the whole folder is affected for the rest of the run. */
function isPermanentFolderError(e: unknown): boolean {
  const c = driveErrorCode(e);
  return c === 'FOLDER_FULL' || c === 'TOO_DEEP';
}

/* ------------------------------------------------------------------ */
/* Shared context: Drive folder resolution for one run                 */
/* ------------------------------------------------------------------ */

class RunContext {
  readonly isExcluded: (rel: string) => boolean;
  /** rel dir → node uid, for this run (bounded; the catalog persists them). */
  private dirUids = new Map<string, string>();
  /** folder uid → children by name, for this run (bounded LRU). */
  private kids = new Map<string, Map<string, RemoteNode>>();
  /** Listings in progress: parallel uploads into one folder share ONE listing. */
  private listing = new Map<string, Promise<Map<string, RemoteNode>>>();
  /** Called while a large folder is being listed (progress for the UI). */
  onListing?: (folderUid: string, count: number) => void;
  /** Listings in progress, for /api/diagnostics: a stalled listing shows as idle time. */
  readonly activeListings = new Map<string, { items: number; startedAt: number; lastItemAt: number }>();
  /** Counters of the running walk, for /api/diagnostics. */
  info?: () => Record<string, number>;
  /** Folder resolutions in progress: parallel work in one new folder creates it ONCE. */
  private resolving = new Map<string, Promise<string | null>>();
  setFolderUid = '';
  targetUid = '';
  /** Folders this run created (or, when the Drive service cannot tell, got from a create call): known to be empty, no listing needed this run. */
  private created = new Set<string>();
  /** rel dir → permanent Drive refusal (folder full, too deep): skip without requests. */
  private blocked = new Map<string, DriveError>();
  /** rel dir → node uids of its continuation folders (part 2, 3, …), cached from drive_parts. */
  private partsCache = new Map<string, string[]>();
  /** Overflow in progress per rel: parallel uploads into a full folder create ONE new part. */
  private overflowing = new Map<string, Promise<string>>();

  constructor(
    readonly drive: DriveService,
    readonly spec: RunSpec,
    readonly seenAt: number,
    readonly write: boolean,
  ) {
    const ex = makeExcluder(spec.excludes ?? []);
    // Exclude globs are authored relative to LOCAL_ROOT (no subfolder prefix). The
    // prefix is read live: a run may follow a rename of the set folder.
    this.isExcluded = (rel) => {
      const prefix = this.prefix;
      return ex(rel.startsWith(prefix) ? rel.slice(prefix.length) : rel);
    };
  }

  get prefix(): string {
    return `${this.spec.subfolder}/`;
  }

  /** Called with each chunk of a folder listing while it is read (incremental adoption). */
  onChunk?: (folderUid: string, chunk: RemoteNode[]) => Promise<void>;
  /** Drive folder uid → local folder rel (the folder itself or one of its parts). */
  private uidRel = new Map<string, string>();
  private listingRel = new Map<string, Promise<void>>();

  relOf(uid: string): string | undefined {
    if (uid === this.setFolderUid) return this.spec.subfolder;
    return this.uidRel.get(uid) ?? this.partOwner(uid) ?? undefined;
  }

  /**
   * List every Drive folder of local folder `rel` once (shared by parallel uploads),
   * adopting already-uploaded files chunk by chunk while it reads (onChunk), then
   * remember that it was listed: a restart never repeats a completed listing.
   */
  ensureListed(rel: string): Promise<void> {
    const pending = this.listingRel.get(rel);
    if (pending) return pending;
    const p = (async () => {
      for (const uid of await this.folders(rel, false)) await this.childMap(uid);
      if (this.write) catalog.markListed(this.spec.setId, rel);
    })();
    this.listingRel.set(rel, p);
    return p.finally(() => this.listingRel.delete(rel));
  }

  /** Item `name` of `rel` from listings already in memory (no request). */
  cachedFind(rel: string, name: string, folders: string[]): RemoteNode | undefined {
    for (const uid of folders) {
      const hit = this.kids.get(uid)?.get(name);
      if (hit) return hit;
    }
    return undefined;
  }

  async childMap(folderUid: string, fresh = false): Promise<Map<string, RemoteNode>> {
    let m = this.kids.get(folderUid);
    if (m && !fresh) {
      this.kids.delete(folderUid);
      this.kids.set(folderUid, m);
      return m;
    }
    const pending = this.listing.get(folderUid);
    if (pending && !fresh) return pending;
    const p = (async () => {
      const map = new Map<string, RemoteNode>();
      let chunk: RemoteNode[] = [];
      const act = { items: 0, startedAt: Date.now(), lastItemAt: Date.now() };
      this.activeListings.set(folderUid, act);
      try {
        for await (const n of this.drive.children(folderUid)) {
          act.items++;
          act.lastItemAt = Date.now();
          if (n.name === null) continue;
          // Only what decisions need: keeps a 100k-entry folder at a few MiB.
          const slim: RemoteNode = { uid: n.uid, parentUid: n.parentUid, name: n.name, kind: n.kind, size: n.size, mtimeMs: n.mtimeMs, sha1: n.sha1, mediaType: null, trashed: false };
          map.set(n.name, slim);
          if (this.onChunk) {
            chunk.push(slim);
            if (chunk.length >= 500) {
              await this.onChunk(folderUid, chunk);
              chunk = [];
            }
          }
          if (map.size % 1000 === 0) this.onListing?.(folderUid, map.size);
        }
        if (chunk.length) await this.onChunk?.(folderUid, chunk);
      } finally {
        this.activeListings.delete(folderUid);
      }
      this.rememberKids(folderUid, map);
      return map;
    })();
    this.listing.set(folderUid, p);
    try {
      return await p;
    } finally {
      if (this.listing.get(folderUid) === p) this.listing.delete(folderUid);
    }
  }

  /** Cache a folder's children for this run (LRU, 256 folders). */
  private rememberKids(uid: string, map: Map<string, RemoteNode>) {
    this.kids.set(uid, map);
    while (this.kids.size > 256) this.kids.delete(this.kids.keys().next().value!);
  }

  /** Node uids of the continuation folders of local folder `rel`, in part order. */
  partUids(rel: string): string[] {
    let p = this.partsCache.get(rel);
    if (!p) {
      p = catalog.parts(this.spec.setId, rel).map((x) => x.nodeUid);
      this.partsCache.set(rel, p);
    }
    return p;
  }

  /** Every Drive folder holding local folder `rel`: the folder itself, then its parts. */
  async folders(rel: string, create: boolean): Promise<string[]> {
    const primary = await this.dirUid(rel, create);
    return primary ? [primary, ...this.partUids(rel)] : [];
  }

  /** Item `name` of local folder `rel`, looked up across all of its Drive folders. */
  async findIn(rel: string, name: string): Promise<RemoteNode | undefined> {
    for (const uid of await this.folders(rel, false)) {
      const hit = (await this.childMap(uid)).get(name);
      if (hit) return hit;
    }
    return undefined;
  }

  /**
   * Like findIn, but never lists a folder that was fully listed before (listed_dirs):
   * what that listing found is in the catalog, so an item that is neither there nor
   * in this run's memory did not exist. A create that collides with an item made on
   * Drive since then is resolved by the name-conflict handling (adopt, not duplicate).
   */
  async lookup(rel: string, name: string): Promise<RemoteNode | undefined> {
    if (!catalog.isListed(this.spec.setId, rel)) return this.findIn(rel, name);
    return this.cachedFind(rel, name, await this.folders(rel, false));
  }

  /** Create folder `name` in local folder `rel`'s current Drive folder, overflowing when full. */
  async createIn(rel: string, name: string): Promise<RemoteNode & { created?: boolean }> {
    for (let i = 0; i < 64; i++) {
      const fl = await this.folders(rel, true);
      const into = fl[fl.length - 1];
      try {
        const n = await this.drive.createFolder(into, name);
        this.kids.get(into)?.set(name, n);
        // An existing folder that was returned instead (created: false) is NOT empty:
        // it is listed before files go in, like any folder found on Drive.
        if (n.created !== false) {
          this.created.add(n.uid);
          this.rememberKids(n.uid, new Map());
        }
        return n;
      } catch (e) {
        if (driveErrorCode(e) !== 'FOLDER_FULL') throw e;
        await this.overflow(rel, into);
      }
    }
    throw new DriveError('FOLDER_FULL', `too many continuation folders for ${rel}`);
  }

  /**
   * Local folder `rel`'s Drive folder `fullUid` was refused as full: return the next
   * continuation folder, creating (or, if the index was lost, rediscovering by name)
   * "<name> · part N" next to it. Shared by all parallel uploads into that folder.
   */
  overflow(rel: string, fullUid: string): Promise<string> {
    const pending = this.overflowing.get(rel);
    if (pending) return pending;
    const p = (async () => {
      const fl = await this.folders(rel, true);
      const last = fl[fl.length - 1];
      if (last !== fullUid) return last; // another upload already moved on
      if (!this.write) throw new DriveError('FOLDER_FULL', 'folder full (dry run)');
      const isSetFolder = rel === this.spec.subfolder;
      const parentRel = isSetFolder ? null : path.posix.dirname(rel) === '.' ? this.spec.subfolder : path.posix.dirname(rel);
      const base = path.posix.basename(rel);
      const stored = catalog.parts(this.spec.setId, rel);
      for (let n = (stored.length ? stored[stored.length - 1].part : 1) + 1; n < 10_000; n++) {
        const name = partName(base, n);
        const sibling = parentRel === null ? `${name}` : `${parentRel}/${name}`;
        const ex = parentRel === null ? (await this.childMap(this.targetUid)).get(name) : await this.findIn(parentRel, name);
        if (ex) {
          // A real local folder of that name is in the catalog: not ours, skip the number.
          if (ex.kind !== 'folder' || catalog.getDir(this.spec.setId, sibling)) continue;
          this.addPart(rel, n, ex.uid); // a part from an earlier run (index rebuilt)
          // Its contents are not known: `rel` no longer counts as listed.
          if (this.write) catalog.unmarkListed(this.spec.setId, rel);
          return ex.uid;
        }
        const made = parentRel === null ? await this.drive.createFolder(this.targetUid, name) : await this.createIn(parentRel, name);
        // A new part is empty, so whether `rel` counts as listed does not change. An
        // existing folder returned instead (created: false) is listed like one found,
        // and `rel` no longer counts as listed.
        if (made.created !== false) {
          this.created.add(made.uid);
          this.rememberKids(made.uid, new Map());
        } else if (this.write) catalog.unmarkListed(this.spec.setId, rel);
        this.addPart(rel, n, made.uid);
        return made.uid;
      }
      throw new DriveError('FOLDER_FULL', `too many continuation folders for ${rel}`);
    })();
    this.overflowing.set(rel, p);
    return p.finally(() => this.overflowing.delete(rel));
  }

  private addPart(rel: string, n: number, uid: string) {
    catalog.addPart(this.spec.setId, rel, n, uid);
    this.partsCache.delete(rel);
    this.uidRel.set(uid, rel);
  }

  /** If `uid` is a continuation folder: the local folder it belongs to. */
  partOwner(uid: string): string | null {
    return catalog.partOwner(this.spec.setId, uid)?.rel ?? null;
  }

  /** The permanent refusal recorded for `rel` or one of its ancestors, if any. */
  blockedError(rel: string): DriveError | null {
    for (let d = rel; d && d !== '.'; d = path.posix.dirname(d)) {
      const e = this.blocked.get(d);
      if (e) return e;
    }
    return null;
  }

  block(rel: string, e: DriveError) {
    this.blocked.set(rel, e);
  }

  wasCreated(uid: string): boolean {
    return this.created.has(uid);
  }

  /** Record a node we just uploaded in the cached listing of its folder. */
  noteChild(folderUid: string, node: RemoteNode) {
    this.kids.get(folderUid)?.set(node.name ?? '', node);
  }

  /**
   * Drive answered "not found" for folder `rel`. If the folder really is gone
   * (deleted, or in the Drive trash), nothing recorded below it is on Drive any
   * more: drop those rows (and its listed/parts records), so this run re-creates
   * what it meets and the next run uploads the rest — instead of calling them
   * "unchanged" forever.
   */
  async forgetDir(rel: string) {
    const uid = this.dirUids.get(rel) ?? catalog.getDir(this.spec.setId, rel)?.nodeUid ?? null;
    this.dirUids.delete(rel);
    if (uid) this.kids.delete(uid);
    if (!this.write) return;
    const node = uid ? await this.drive.getNode(uid).catch(() => undefined) : null;
    if (node === undefined || (node && !node.trashed)) {
      catalog.setNodeUid(this.spec.setId, rel, null); // could not tell, or it still exists: resolve again
      // The folder is there — maybe one of its continuation folders is not.
      if (node && (await this.pruneParts(rel))) await this.reconcileFolder(rel);
      return;
    }
    catalog.removeTree(this.spec.setId, rel);
    const below = rel + '/';
    for (const k of [...this.dirUids.keys()]) if (k.startsWith(below)) this.dirUids.delete(k);
    for (const k of [...this.partsCache.keys()]) if (k === rel || k.startsWith(below)) this.partsCache.delete(k);
  }

  /**
   * Forget continuation folders of `rel` that are gone from Drive (deleted or in
   * the trash). Returns whether any was dropped. A part that cannot be checked
   * (network) is kept.
   */
  async pruneParts(rel: string): Promise<boolean> {
    let dropped = false;
    for (const { part, nodeUid } of catalog.parts(this.spec.setId, rel)) {
      const node = await this.drive.getNode(nodeUid).catch(() => undefined);
      if (node === undefined || (node && !node.trashed)) continue;
      if (this.write) catalog.removePart(this.spec.setId, rel, part);
      this.kids.delete(nodeUid);
      dropped = true;
    }
    if (dropped) {
      this.partsCache.delete(rel);
      const below = rel + '/';
      for (const k of [...this.dirUids.keys()]) if (k.startsWith(below)) this.dirUids.delete(k);
    }
    return dropped;
  }

  /**
   * A Drive folder of `rel` vanished: whatever the catalog records below `rel` that
   * is not in its remaining Drive folders is no longer backed up — forget it, so it
   * is uploaded again (this run if the walk has not passed it, else the next run).
   */
  async reconcileFolder(rel: string): Promise<void> {
    const present = new Map<string, RemoteNode>();
    for (const uid of await this.folders(rel, false)) for (const [k, v] of await this.childMap(uid, true)) if (!present.has(k)) present.set(k, v);
    if (!this.write) return;
    for (const row of catalog.children(this.spec.setId, rel)) {
      const r = present.get(path.posix.basename(row.rel));
      if (row.kind === 'dir') {
        if (r?.kind !== 'folder') catalog.removeTree(this.spec.setId, row.rel);
      } else if (r?.kind !== 'file' || (row.nodeUid && row.nodeUid !== r.uid)) {
        catalog.remove(this.spec.setId, [row.rel]);
      }
    }
  }

  /**
   * Node uid of the Drive folder for catalog dir `rel`, resolving (and with
   * `create`, creating) the chain below the set folder. Returns null if it does
   * not exist and `create` is false (or this is a dry run).
   */
  async dirUid(rel: string, create: boolean): Promise<string | null> {
    if (rel === this.spec.subfolder) return this.setFolderUid;
    const hit = this.dirUids.get(rel);
    if (hit) return hit;
    const key = `${create ? '+' : '?'}${rel}`;
    const pending = this.resolving.get(key);
    if (pending) return pending;
    const p = this.resolveDir(rel, create);
    this.resolving.set(key, p);
    try {
      return await p;
    } finally {
      this.resolving.delete(key);
    }
  }

  private async resolveDir(rel: string, create: boolean): Promise<string | null> {
    const row = catalog.getDir(this.spec.setId, rel);
    if (row?.nodeUid) {
      this.remember(rel, row.nodeUid);
      return row.nodeUid;
    }
    const parentRel0 = path.posix.dirname(rel);
    const parentRel = parentRel0 === '.' ? this.spec.subfolder : parentRel0;
    const parent = await this.dirUid(parentRel, create);
    if (!parent) return null;
    const name = path.posix.basename(rel);
    // A recorded folder whose node must be resolved again (forgetDir, CLI-era rows) is
    // looked up in a real listing: a listed parent's memory may simply not hold it,
    // and "not there" would make it look deleted on Drive.
    let n = row ? await this.findIn(parentRel, name) : await this.lookup(parentRel, name);
    let madeEmpty = false;
    for (let round = 0; ; round++) {
      if (n && n.kind !== 'folder' && create && this.write && this.spec.mode === 'mirror' && catalog.getFile(this.spec.setId, rel)?.nodeUid === n.uid) {
        // Mirror: our own file was replaced locally by a folder of the same name. The
        // file is gone locally (Mirror trashes it anyway); trash it now so the folder fits.
        // Identity read again right before the trash call (the listing it came from may
        // be old, for example from before a network outage): still our file, still here.
        const fresh = await this.drive.getNode(n.uid);
        const parents = await this.folders(parentRel, false);
        if (!fresh || fresh.trashed || fresh.name !== name || fresh.kind === 'folder' || !parents.includes(fresh.parentUid ?? '')) {
          throw new DriveError('NAME_CONFLICT', `a file named "${name}" is where a folder belongs (it changed on Drive, so it was not moved to the trash)`);
        }
        const [res] = await this.drive.trash([n.uid]);
        if (!res?.ok) throw new DriveError('NAME_CONFLICT', `a file named "${name}" is where a folder belongs (could not move it to the trash: ${res?.error ?? 'unknown'})`);
        catalog.remove(this.spec.setId, [rel]);
        for (const uid of await this.folders(parentRel, false)) this.kids.get(uid)?.delete(name);
        n = undefined;
      }
      if (n && n.kind !== 'folder') throw new DriveError('NAME_CONFLICT', `a file named "${name}" is where a folder belongs`);
      if (n && this.partOwner(n.uid)) throw new DriveError('NAME_CONFLICT', `"${name}" is the name of a continuation folder of this backup`);
      if (n) break;
      if (!create || !this.write) return null;
      try {
        const made = await this.createIn(parentRel, name);
        madeEmpty = made.created === true;
        n = made;
        break;
      } catch (e) {
        // The name is taken by a file (a listed parent's memory did not show it): decide
        // with that node exactly as if the lookup had found it.
        const c = e as DriveError;
        if (round === 0 && driveErrorCode(e) === 'NAME_CONFLICT' && c.existingUid) {
          const ex = await this.drive.getNode(c.existingUid);
          if (ex && !ex.trashed && ex.name === name) {
            n = ex;
            continue;
          }
        }
        if (isPermanentFolderError(e)) this.blocked.set(rel, e as DriveError);
        throw e;
      }
    }
    if (this.write) catalog.upsertDir(this.spec.setId, rel, this.seenAt, n.uid);
    // A folder this call really created is empty: its full contents are known (none),
    // so it counts as listed in later runs too (what this backup puts in it is
    // recorded as it goes). Never for a folder that was found or adopted.
    if (madeEmpty) catalog.markListed(this.spec.setId, rel);
    this.remember(rel, n.uid);
    return n.uid;
  }

  private remember(rel: string, uid: string) {
    this.uidRel.set(uid, rel);
    if (this.uidRel.size > 40_000) this.uidRel.delete(this.uidRel.keys().next().value!);
    this.dirUids.set(rel, uid);
    if (this.dirUids.size > 20_000) this.dirUids.delete(this.dirUids.keys().next().value!);
  }

  /** Resolve an absolute Proton path ("/my-files/a/b") from the root. */
  async resolvePath(p: string): Promise<RemoteNode | null> {
    let node = await this.drive.root();
    const segs = p.replace(/^\/my-files\/?/, '').split('/').filter(Boolean);
    for (const s of segs) {
      const next = (await this.childMap(node.uid, true)).get(s);
      if (!next) return null;
      node = next;
    }
    return node;
  }
}

/**
 * Find (or create) the set's own folder and check it is still the one the set
 * wrote to before. Returns an error message when the run must not write.
 */
async function bindSetFolder(ctx: RunContext, log: (m: string) => void): Promise<string | null> {
  const { spec, drive } = ctx;
  const set = backupSets.get(spec.setId);
  const known = set?.folderUid ?? null;
  const hasCatalog = catalog.count(spec.setId) > 0;
  const where = `"${spec.targetPath.replace(/^\/my-files/, '') || '/'}/${spec.subfolder}"`;

  if (known) {
    const n = await drive.getNode(known);
    if (n && !n.trashed && n.kind === 'folder' && n.parentUid === ctx.targetUid) {
      if (n.name && n.name !== spec.subfolder) {
        // Same node, renamed on Drive: follow it (the identity is the node, not the name).
        log(`The set's Drive folder was renamed to "${n.name}" — following it.`);
        if (ctx.write) backupSets.renameSubfolder(spec.setId, spec.subfolder, n.name);
        spec.subfolder = n.name;
      }
      ctx.setFolderUid = n.uid;
      return null;
    }
    if (hasCatalog) {
      return n?.trashed
        ? `The set's Drive folder ${where} is in the Drive trash — nothing was uploaded. Restore it from the trash, or run Verify to start this set over.`
        : `The set's Drive folder ${where} was deleted or moved on Drive — nothing was uploaded. Run Verify to re-check this set; it will re-upload what Drive is missing.`;
    }
    if (ctx.write) backupSets.setFolderUid(spec.setId, null);
  }

  const existing = (await ctx.childMap(ctx.targetUid, true)).get(spec.subfolder);
  if (existing && existing.kind !== 'folder') return `A file named "${spec.subfolder}" is in the way of the set's Drive folder.`;
  if (existing) {
    ctx.setFolderUid = existing.uid;
    if (ctx.write) backupSets.setFolderUid(spec.setId, existing.uid);
    return null;
  }
  if (hasCatalog) {
    return `The set's Drive folder ${where} was not found (renamed or deleted on Drive?) — nothing was uploaded. Run Verify to re-check this set.`;
  }
  if (!ctx.write) return null; // dry run of a brand-new set: the folder would be created
  const created = await drive.createFolder(ctx.targetUid, spec.subfolder);
  ctx.setFolderUid = created.uid;
  backupSets.setFolderUid(spec.setId, created.uid);
  // A new, empty set folder: nothing to list in later runs (see resolveDir).
  if (created.created === true) catalog.markListed(spec.setId, spec.subfolder);
  return null;
}

/* ------------------------------------------------------------------ */
/* Deletion planner (shared by mirror runs and the dry run)            */
/* ------------------------------------------------------------------ */

interface DeletionOutcome {
  deleted: number;
  wouldDelete: string[];
  wouldDeleteCount: number;
  kept: { rel: string; reason: string }[];
  failed: number;
  sessionDead: boolean;
}

/**
 * Removed items per chunk: read in one batch, then trashed in one call. The SDK
 * loads 30 nodes per request (nodesAccess BATCH_LOADING_SIZE) and trashes up to 100
 * per request (trash_multiple, API_NODES_BATCH_SIZE): 90 = 3 reads + 1 trash request,
 * the fewest requests per item with one trash request per chunk (100 would need 4
 * reads). Continuation folders of a removed folder may add a few more uids.
 */
const READ_BATCH = 90;
/**
 * A node read is relied on for at most this long: a trash or move call is never sent
 * on an identity check older than this (read again, or not sent this run).
 */
const identityWindowMs = () => Number(process.env.PDB_IDENTITY_WINDOW_MS) || 30_000;

/** Nodes by uid, in few requests where the service can (getNodes). A uid absent from the map is unknown. */
async function readNodes(drive: DriveService, uids: string[]): Promise<Map<string, RemoteNode | null>> {
  if (drive.getNodes) return drive.getNodes(uids);
  const out = new Map<string, RemoteNode | null>();
  for (const uid of uids) out.set(uid, await drive.getNode(uid));
  return out;
}

async function planAndDelete(ctx: RunContext, stale: CatalogEntry[], cancelled: () => boolean, log: (m: string) => void): Promise<DeletionOutcome> {
  const out: DeletionOutcome = { deleted: 0, wouldDelete: [], wouldDeleteCount: 0, kept: [], failed: 0, sessionDead: false };
  const { spec, drive } = ctx;
  const dropRows = (rel: string) => {
    if (ctx.write) catalog.removeTree(spec.setId, rel);
  };
  const keep = (rel: string, reason: string, line: string) => {
    out.kept.push({ rel, reason });
    log(line);
  };
  /** One node to trash: `main` is the removed item itself, the others its continuation folders. */
  interface Item {
    uid: string;
    rel: string;
    main: boolean;
    /** The identity check it passed (still ours, at the expected place). */
    ok: (n: RemoteNode) => boolean;
  }
  let batch: Item[] = [];
  let readAt = Infinity; // when the oldest read the batch relies on started

  /** Trash the batch, unless its identity checks are older than the window: then check again first. */
  const flush = async () => {
    if (batch.length === 0) return;
    let items = batch;
    const at = readAt;
    batch = [];
    readAt = Infinity;
    if (Date.now() - at > identityWindowMs()) {
      const t0 = Date.now();
      const fresh = await readNodes(drive, items.map((i) => i.uid));
      if (Date.now() - t0 > identityWindowMs()) {
        // Drive too slow to confirm in time: nothing of this batch is trashed now.
        for (const i of items) if (i.main) keep(i.rel, 'could not be checked again in time', `  not trashed this run: ${i.rel} (Drive was too slow to confirm it; the next run tries again)`);
        return;
      }
      const dropRel = new Set<string>();
      for (const i of items) {
        const n = fresh.get(i.uid);
        if (n !== undefined && n !== null && !n.trashed && i.ok(n)) continue;
        if (!i.main) {
          dropRel.add(`${i.rel}\u0000${i.uid}`); // a continuation folder that changed: just not this one
          continue;
        }
        dropRel.add(i.rel);
        if (n === undefined) keep(i.rel, 'could not be read from Drive', `  kept ${i.rel}: Drive did not return it; the next run checks again`);
        else if (n === null || n.trashed) dropRows(i.rel); // already gone — nothing to do
        else {
          keep(i.rel, 'changed on Drive by someone else', `  kept ${i.rel}: it was moved, renamed or replaced on Drive`);
          dropRows(i.rel); // no longer ours to manage
        }
      }
      items = items.filter((i) => !dropRel.has(i.rel) && !dropRel.has(`${i.rel}\u0000${i.uid}`));
      if (!items.length) return;
    }
    const res = await drive.trash(items.map((b) => b.uid));
    for (const r of res) {
      const item = items.find((b) => b.uid === r.uid);
      if (!item) continue;
      if (r.ok) {
        out.deleted++;
        dropRows(item.rel);
      } else if (r.code === 'UNAUTHENTICATED') {
        out.sessionDead = true;
      } else {
        out.failed++;
        log(`  could not trash ${item.rel}: ${r.error ?? 'error'}`);
      }
    }
  };

  /** Does any Drive folder of local folder `dirRel` contain anything not in our catalog? */
  const hasForeign = async (dirRel: string, uids: string[]): Promise<boolean> => {
    for (const dirUid of uids) {
      for (const child of (await ctx.childMap(dirUid, true)).values()) {
        // Continuation folders of a subfolder are ours; they are checked with it.
        if (child.kind === 'folder' && ctx.partOwner(child.uid)) continue;
        const rel = `${dirRel}/${child.name}`;
        const kind = child.kind === 'folder' ? 'dir' : 'file';
        const known = kind === 'dir' ? catalog.getDir(spec.setId, rel) : catalog.getFile(spec.setId, rel);
        if (!known) return true;
        if (child.kind === 'folder' && (await hasForeign(rel, [child.uid, ...ctx.partUids(rel)]))) return true;
      }
    }
    return false;
  };

  /**
   * Entries in chunks of READ_BATCH: find each one's node uid, read the chunk's nodes
   * in one batch, decide each exactly as before (identity, foreign content), then
   * trash the chunk right away. The items of a folder that holds foreign content are
   * visited after the chunk, the same way.
   */
  const visitAll = async (entries: CatalogEntry[]): Promise<void> => {
    for (let i = 0; i < entries.length; i += READ_BATCH) {
      if (cancelled() || out.sessionDead) return;
      const plans: { e: CatalogEntry; name: string; parentFolders: string[]; uid: string }[] = [];
      for (const e of entries.slice(i, i + READ_BATCH)) {
        if (cancelled() || out.sessionDead) return;
        if (e.rel === spec.subfolder) continue; // never the set folder itself
        const parentRel0 = path.posix.dirname(e.rel);
        const parentRel = parentRel0 === '.' ? spec.subfolder : parentRel0;
        const parentFolders = await ctx.folders(parentRel, false);
        const name = path.posix.basename(e.rel);
        if (!parentFolders.length) {
          dropRows(e.rel); // the parent is already gone on Drive
          continue;
        }
        const uid = e.nodeUid ?? (await ctx.findIn(parentRel, name))?.uid ?? null;
        if (!uid) {
          dropRows(e.rel); // already gone — nothing to do
          continue;
        }
        plans.push({ e, name, parentFolders, uid });
      }
      if (!plans.length) continue;
      const at = Date.now();
      const nodes = await readNodes(drive, plans.map((p) => p.uid));
      const later: CatalogEntry[][] = [];
      for (const { e, name, parentFolders, uid } of plans) {
        if (cancelled() || out.sessionDead) return;
        const node = nodes.get(uid);
        if (node === undefined) {
          // Neither returned nor reported missing: unknown, so never trashed and never forgotten.
          keep(e.rel, 'could not be read from Drive', `  kept ${e.rel}: Drive did not return it; the next run checks again`);
          continue;
        }
        if (!node || node.trashed) {
          dropRows(e.rel); // already gone — nothing to do
          continue;
        }
        const isOurs = (n: RemoteNode) => parentFolders.includes(n.parentUid ?? '') && n.name === name && (n.kind === 'folder') === (e.kind === 'dir');
        if (!isOurs(node)) {
          keep(e.rel, 'changed on Drive by someone else', `  kept ${e.rel}: it was moved, renamed or replaced on Drive`);
          dropRows(e.rel); // no longer ours to manage
          continue;
        }
        const parts = e.kind === 'dir' ? ctx.partUids(e.rel) : [];
        if (e.kind === 'dir' && (await hasForeign(e.rel, [node.uid, ...parts]))) {
          keep(e.rel, 'contains files this backup did not upload', `  kept folder ${e.rel}: it contains items this backup did not upload; trashing only ours`);
          // Only the items we uploaded go, one by one. The removed folder's own
          // catalog children ARE what this backup uploaded there.
          later.push(catalog.children(spec.setId, e.rel).map((c) => ({ rel: c.rel, kind: c.kind, nodeUid: c.nodeUid })));
          if (ctx.write) catalog.upsertDir(spec.setId, e.rel, ctx.seenAt, node.uid); // the folder stays
          continue;
        }
        out.wouldDeleteCount++;
        if (out.wouldDelete.length < 500) out.wouldDelete.push(e.rel);
        if (!ctx.write) continue;
        // A removed folder's continuation folders go with it, each identity-checked
        // (still where it was created, still named "<name> · part N").
        const partRows = e.kind === 'dir' ? catalog.parts(spec.setId, e.rel) : [];
        if (partRows.length) {
          readAt = Math.min(readAt, Date.now());
          const pns = await readNodes(drive, partRows.map((x) => x.nodeUid));
          for (const { part, nodeUid: partUid } of partRows) {
            const partOk = (pn: RemoteNode) => parentFolders.includes(pn.parentUid ?? '') && pn.name === partName(name, part);
            const pn = pns.get(partUid);
            if (pn && !pn.trashed && partOk(pn)) batch.push({ uid: partUid, rel: e.rel, main: false, ok: partOk });
          }
        }
        batch.push({ uid: node.uid, rel: e.rel, main: true, ok: isOurs });
        readAt = Math.min(readAt, at);
      }
      if (cancelled() || out.sessionDead) return;
      await flush();
      for (const l of later) await visitAll(l);
    }
  };

  try {
    await visitAll(topMost(stale));
  } catch (err) {
    if (driveErrorCode(err) === 'UNAUTHENTICATED') out.sessionDead = true;
    else throw err;
  }
  return out;
}

type MarksNow = Record<string, { exists: boolean; mounted: boolean; nonEmpty: boolean }>;

/**
 * Do the sources look like they did after the last good run? Returns why not, or
 * null. An offline NAS share typically leaves its mountpoint behind as an EMPTY
 * directory of the parent filesystem: "was a mount, is not" and "had files, is
 * empty" both block deletion until the user confirms the new state once
 * (`confirmSources`). The reference state is only updated after a run whose
 * sources passed this check (or were confirmed) — never from an offline state.
 */
function sourceProblem(spec: RunSpec, marksNow: MarksNow): string | null {
  const before = backupSets.get(spec.setId)?.sourceMarks ?? {};
  for (const abs of spec.sourcePaths) {
    const now = marksNow[abs];
    const name = relToLocalRoot(abs) || abs;
    if (!now?.exists) return `source "${name}" is missing on disk (mount offline?)`;
    if (spec.confirmSources) continue;
    const prev: SourceMark | undefined = before[abs];
    if (prev?.mounted && !now.mounted) return `source "${name}" is no longer a mounted share (NAS offline?) — if you changed the mounts on purpose, confirm in the set's row`;
    if (!now.nonEmpty && (prev?.nonEmpty ?? true)) return `source "${name}" is empty — if you emptied it on purpose, confirm the deletion in the set's row`;
  }
  return null;
}

/** Gates that must ALL pass before anything is deleted. Returns the reason to skip, or null. */
/**
 * How many catalog entries a deletion would remove: a removed FOLDER counts with
 * everything recorded below it (a vanished nested share or a moved top folder is
 * most of the set, not "one entry").
 */
function staleWeight(setId: string, stale: CatalogEntry[]): number {
  let n = 0;
  for (const e of stale) n += 1 + (e.kind === 'dir' ? catalog.countBelow(setId, e.rel) : 0);
  return n;
}

function deletionGate(spec: RunSpec, marksNow: MarksNow, failedCount: number, staleCount: number, total: number, pct: number | null): string | null {
  const src = sourceProblem(spec, marksNow);
  if (src) return src;
  if (failedCount > 0) return `${failedCount} file(s) failed to upload — "gone locally" can't be trusted until uploads succeed`;
  if (pct !== null && total > 0 && staleCount / total > pct) {
    return `${staleCount}/${total} entries (>${Math.round(pct * 100)}%) would be removed`;
  }
  return null;
}

/**
 * Finds what was removed locally, one folder at a time, WITHOUT writing anything:
 * when the scan enters a folder it reports the folder's subfolder names, then its
 * files; when the next folder starts, the previous folder's catalog children
 * (parent index) are compared with what was seen. Memory is one folder's names.
 * Excluded entries are still walked and therefore count as present (= kept);
 * unreadable ones count as present too (and block deletion via the failure gate).
 * The same collector feeds the live run and the dry run.
 */
class RemovedCollector {
  readonly removed: CatalogEntry[] = [];
  private cur: { rel: string; files: Set<string>; dirs: Set<string> } | null = null;
  /**
   * includeHidden=false: the walk does not see dot-entries at all, so they are
   * never "gone" — switching the option off must not trash them on Drive.
   */
  constructor(
    private readonly setId: string,
    private readonly includeHidden = false,
  ) {}
  enter(rel: string, subdirs: string[] | null) {
    this.finish();
    // An unreadable folder (null) is never diffed: nothing below it is "gone".
    this.cur = subdirs === null ? null : { rel, files: new Set(), dirs: new Set(subdirs) };
  }
  /** Name of `rel` if it is a direct child of the current folder (hot path: no path.* calls). */
  private child(rel: string): string | null {
    const c = this.cur;
    if (!c) return null;
    const n = c.rel.length;
    if (rel.length <= n + 1 || rel.charCodeAt(n) !== 47 || !rel.startsWith(c.rel)) return null;
    return rel.indexOf('/', n + 1) === -1 ? rel.slice(n + 1) : null;
  }
  seen(rel: string) {
    const name = this.child(rel);
    if (name !== null) this.cur!.files.add(name);
  }
  unreadable(rel: string) {
    const name = this.child(rel);
    if (name !== null) {
      this.cur!.files.add(name);
      this.cur!.dirs.add(name);
    }
  }
  finish() {
    const c = this.cur;
    this.cur = null;
    if (!c) return;
    const cut = c.rel.length + 1;
    for (const row of catalog.childNames(this.setId, c.rel)) {
      const name = row.rel.slice(cut);
      if (!this.includeHidden && name.startsWith('.')) continue;
      if (!(row.kind === 'file' ? c.files.has(name) : c.dirs.has(name))) this.removed.push({ rel: row.rel, kind: row.kind, nodeUid: row.node_uid });
    }
  }
}

/* ------------------------------------------------------------------ */
/* The run                                                              */
/* ------------------------------------------------------------------ */

/**
 * Contexts of the runs in progress, per set (diagnostics only). On globalThis:
 * Next.js can instantiate this module once per route bundle (see backup-lock.ts).
 */
const gRuns = globalThis as unknown as { __pdActiveRuns?: Map<string, RunContext> };
const activeRuns = (gRuns.__pdActiveRuns ??= new Map<string, RunContext>());

/** What running backups are doing on Drive right now (for /api/diagnostics). */
export function engineActivity() {
  const now = Date.now();
  return [...activeRuns.entries()].map(([setId, ctx]) => ({
    setId,
    ...ctx.info?.(),
    listings: [...ctx.activeListings.entries()].map(([uid, a]) => ({
      folder: ctx.relOf(uid) ?? uid,
      items: a.items,
      runningS: Math.round((now - a.startedAt) / 1000),
      idleS: Math.round((now - a.lastItemAt) / 1000),
    })),
  }));
}

export async function runSet(drive: DriveService, specIn: RunSpec, hooks: RunHooks = {}): Promise<DeltaResult> {
  const cleanups: (() => void)[] = [];
  try {
    // Requests of this run may wait out a network outage (bounded); a cancel ends the wait.
    return await networkWait.run({ signal: hooks.signal }, () => runSetImpl(drive, specIn, hooks, cleanups));
  } finally {
    for (const c of cleanups) c();
    activeRuns.delete(specIn.setId);
  }
}

/** "40 s", "3 min" */
const shortDuration = (ms: number) => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

async function runSetImpl(drive: DriveService, specIn: RunSpec, hooks: RunHooks, cleanups: (() => void)[]): Promise<DeltaResult> {
  const spec = { ...specIn };
  const log = hooks.log ?? (() => {});
  const shouldCancel = hooks.shouldCancel ?? (() => false);
  const mirrorCfg = getMirrorSafetyConfig();
  const DELETE_SAFETY_PCT = mirrorCfg.enabled ? mirrorCfg.deleteSafetyPct : null;
  const seenAt = Math.max(Date.now(), catalog.maxSeenAt(spec.setId) + 1);
  const ctx = new RunContext(drive, spec, seenAt, true);
  activeRuns.set(spec.setId, ctx);

  let newCount = 0;
  let changedCount = 0;
  let unchangedCount = 0;
  let adoptedCount = 0;
  let failedCount = 0;
  let doneFiles = 0;
  let doneBytes = 0;
  let cancelled = false;
  let sessionDead = false;
  const failedFiles: SkippedFile[] = [];
  const speed = makeSpeedMeter();
  let lastReport = 0;
  let scanned = 0;
  let emptyDirsMade = 0;
  let symlinkCount = 0;
  let movedCount = 0;
  const pendingDirs = new Fifo<string>(); // empty local folders still to create on Drive
  // While an existing Drive folder is listed: adopt every entry that matches the
  // local file (same size and modification time), in transactions of one chunk —
  // so even an interrupted listing keeps what it found.
  ctx.onChunk = async (uid, chunk) => {
    const rel = ctx.relOf(uid);
    if (!rel) return;
    // Also remembered: the node of every row that has none yet (CLI-era rows) and of
    // every local folder found on Drive — so no later lookup has to list this again.
    const cands = chunk.filter((n) => n.name && (spec.includeHidden || !n.name.startsWith('.')));
    const attach: { rel: string; kind: 'file' | 'dir'; n: RemoteNode }[] = [];
    const dirs: { rel: string; n: RemoteNode }[] = [];
    const stats = await Promise.all(
      cands.map(async (n) => {
        const childRel = `${rel}/${n.name}`;
        if (ctx.isExcluded(childRel)) return null;
        if (n.kind === 'folder') {
          const row = catalog.getDir(spec.setId, childRel);
          if (row) {
            if (!row.nodeUid) attach.push({ rel: childRel, kind: 'dir', n });
            return null;
          }
          if (ctx.partOwner(n.uid)) return null; // a continuation folder, not a local one
          const abs = localAbsFor(spec, childRel);
          const st = abs ? await fsp.stat(/*turbopackIgnore: true*/ abs).catch(() => null) : null;
          if (st?.isDirectory()) dirs.push({ rel: childRel, n });
          return null;
        }
        const row = catalog.getFile(spec.setId, childRel);
        if (row) {
          if (!row.nodeUid) attach.push({ rel: childRel, kind: 'file', n });
          return null;
        }
        const abs = localAbsFor(spec, childRel);
        const st = abs ? await fsp.stat(/*turbopackIgnore: true*/ abs).catch(() => null) : null;
        return st && st.isFile() && st.size === n.size && n.mtimeMs !== null && Math.abs(st.mtimeMs - n.mtimeMs) <= 2000
          ? { fileRel: childRel, size: st.size, mtimeMs: st.mtimeMs, n }
          : null;
      }),
    );
    catalog.batch(() => {
      for (const x of stats) {
        if (!x) continue;
        record(x.fileRel, x.size, x.mtimeMs, x.n.sha1, x.n.uid);
        adoptedCount++;
      }
      for (const a of attach) catalog.attachNode(spec.setId, a.rel, a.kind, a.n.uid, a.kind === 'file' ? a.n.sha1 : null);
      for (const d of dirs) catalog.upsertDir(spec.setId, d.rel, seenAt, d.n.uid);
    });
  };
  ctx.onListing = (uid, count) => {
    const rel = ctx.relOf(uid);
    const name = rel && rel !== ctx.spec.subfolder ? ` "${rel.startsWith(ctx.prefix) ? rel.slice(ctx.prefix.length) : rel}"` : '';
    report(`reading Drive folder${name} (${count.toLocaleString('en')} items so far)`);
  };
  // Upload pool: bounded files in flight, shared speed limit. The user's setting
  // (read about once a second, so a change applies to a running backup) is the
  // ceiling; a 429 from Proton halves the level, a quiet period adds one again.
  let capAt = 0;
  let cap = getUploadConfig().concurrency;
  const uploads = adaptiveConcurrency({
    ceiling: () => {
      if (Date.now() - capAt > 1000) {
        cap = getUploadConfig().concurrency;
        capAt = Date.now();
      }
      return cap;
    },
    rateLimitedAt: () => drive.rateLimitedAt?.() ?? 0,
    quietMs: RATE_LIMIT_COOLDOWN_MS,
    cutGapMs: Math.min(5_000, RATE_LIMIT_COOLDOWN_MS),
    onChange: (from, to, why) => log(`Parallel uploads ${from} → ${to} (${why}).`),
  });
  const maxInflight = () => uploads.current();
  const report = (where: string, force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 250) return;
    lastReport = now;
    // The UI prefixes "<n> uploaded · <bytes>"; the scan counters make a long walk
    // over an unchanged (or already uploaded) tree visibly progress.
    const parts = [`${scanned.toLocaleString('en')} checked`, `${unchangedCount.toLocaleString('en')} unchanged`];
    if (adoptedCount) parts.push(`${adoptedCount.toLocaleString('en')} already on Drive`);
    if (emptyDirsMade) parts.push(`${emptyDirsMade.toLocaleString('en')} empty folders created`);
    if (pendingDirs.length) parts.push(`${pendingDirs.length.toLocaleString('en')} queued`);
    if (failedCount) parts.push(`${failedCount.toLocaleString('en')} skipped`);
    const u = uploads.snapshot();
    if (u.level < u.ceiling) parts.push(`${u.level} of ${u.ceiling} parallel uploads (Proton rate limit)`);
    if (where) parts.push(where);
    hooks.onProgress?.({ doneFiles, totalFiles: 0, doneBytes, totalBytes: 0, current: parts.join(' · '), bytesPerSec: speed(doneBytes) });
  };
  // Network outage: the SDK's requests wait for the network (proton/http-client.ts,
  // bounded), so uploads keep their drafts and continue. Nothing progresses meanwhile:
  // say why in the status, and log when it starts and ends.
  let offlineLogged = 0;
  const netTimer = setInterval(() => {
    const since = drive.offlineSince?.() ?? 0;
    if (since && since !== offlineLogged) {
      offlineLogged = since;
      log('Proton is unreachable — waiting for the network; uploads continue where they stopped.');
    } else if (!since && offlineLogged) {
      log(`Network back after ${shortDuration(Date.now() - offlineLogged)}.`);
      offlineLogged = 0;
    }
    if (since) report(`waiting for the network (Proton unreachable for ${shortDuration(Date.now() - since)})`, true);
  }, Number(process.env.PDB_NETWORK_TICK_MS) || 2000);
  netTimer.unref?.();
  cleanups.push(() => clearInterval(netTimer));
  const noteFailed = (rel: string, reason: string) => {
    failedCount++;
    if (failedFiles.length < FAILED_SAMPLE_CAP) failedFiles.push({ rel, reason });
    log(`  skipped: ${rel} — ${reason}`);
  };
  const result = (message: string, extra: Partial<DeltaResult> = {}): DeltaResult => ({
    ok: false,
    cancelled,
    newCount,
    changedCount,
    unchangedCount,
    adoptedCount,
    deletedCount: 0,
    failedCount,
    failedFiles,
    uploadedBytes: doneBytes,
    deletionSkipped: null,
    message,
    ...extra,
  });

  // 1. Target and set folder.
  log('Checking the Drive target…');
  const target = await ctx.resolvePath(spec.targetPath);
  if (!target || target.kind !== 'folder') {
    const shown = spec.targetPath.replace(/^\/my-files/, '') || '/';
    return result(`Target "Drive${shown}" no longer exists on Drive - backup did NOT run. Recreate the folder or change the target.`);
  }
  ctx.targetUid = target.uid;
  const bindErr = await bindSetFolder(ctx, log);
  if (bindErr) return result(bindErr);

  // 2. Sources (also the mount marks the mirror gate compares against next time).
  const marksNow: MarksNow = {};
  for (const abs of spec.sourcePaths) marksNow[abs] = await sourceMark(abs);
  // A missing source must never look like a successful "0 uploaded" run.
  const missingSources = spec.sourcePaths.filter((abs) => !marksNow[abs].exists);

  // 3. Upload pool (the adaptive level is set up at the start of the run).
  const throttle = makeThrottle(() => getUploadConfig().limitKBps);
  const inflight = new Set<Promise<void>>();
  const schedule = async (task: () => Promise<void>) => {
    while (inflight.size >= maxInflight()) await Promise.race(inflight);
    const p = task().finally(() => inflight.delete(p));
    inflight.add(p);
  };

  const record = (rel: string, size: number, mtimeMs: number, sha1: string | null, uid: string | null) => {
    catalog.upsertFile(spec.setId, rel, size, mtimeMs, sha1, seenAt, uid);
  };

  /** Same content on Drive as on disk? Reads the local file only when size (and, if asked, mtime) already match. */
  const sameContent = async (remote: RemoteNode, abs: string, size: number, mtimeMs: number, requireMtime: boolean) => {
    if (remote.kind !== 'file' || remote.size !== size) return false;
    const sameTime = remote.mtimeMs !== null && Math.abs(remote.mtimeMs - mtimeMs) <= 2000;
    if (requireMtime && !sameTime) return false;
    // Size + modification time equal: the same evidence the delta itself trusts
    // (diffFile), so no full read — Drive stores the time the uploader claimed from
    // this very file. Only a same-size file with a different time is hashed.
    if (sameTime && !requireMtime) return true;
    if (!remote.sha1) return false;
    return (await sha1File(abs)) === remote.sha1;
  };

  /** Upload one file (new or changed), with reconciliation and retries. */
  const processFile = async (f: { abs: string; rel: string; size: number; mtimeMs: number }, verdict: 'new' | 'changed', cat?: CatalogFile, localSha1?: string) => {
    const relDir = path.posix.dirname(f.rel);
    const name = path.posix.basename(f.rel);
    const opts: UploadOptions = {
      // The SHA-1 the change check computed: the SDK verifies the upload against it.
      ...(localSha1 && { expectedSha1: localSha1 }),
      mediaType: mediaTypeFor(name),
      thumbnails: !spec.skipThumbnails,
      signal: hooks.signal,
      throttle,
      onProgress: (() => {
        let last = 0;
        return (b: number) => {
          doneBytes += b - last;
          last = b;
          report('/' + relDir);
        };
      })(),
    };
    const done = (how: 'adopted' | 'kept') => {
      if (verdict === 'new') newCount--;
      else changedCount--;
      unchangedCount++;
      if (how === 'adopted') adoptedCount++;
      report('/' + relDir);
    };
    /**
     * Drive already has a file with this name. Same size and modification time as
     * on disk → it is this file (the same evidence the delta uses; e.g. uploaded by
     * the CLI release or by a run that died before recording it): record, no read,
     * no upload. Same size only → compare SHA-1 (one local read). Otherwise Add
     * keeps Drive's copy and Backup/Mirror write a new revision of that node.
     */
    const handleExisting = async (ex: RemoteNode, parentUid: string): Promise<boolean> => {
      if (ex.kind !== 'file') throw new DriveError('NAME_CONFLICT', `a folder named "${name}" already exists on Drive`);
      if (await sameContent(ex, f.abs, f.size, f.mtimeMs, false)) {
        record(f.rel, f.size, f.mtimeMs, ex.sha1, ex.uid);
        done('adopted');
        return true;
      }
      if (spec.mode === 'add') {
        // Add never updates. Record what Drive has (NOT the local stat), so a
        // later switch to Backup still sees the difference and uploads it.
        record(f.rel, ex.size ?? -1, ex.mtimeMs ?? 0, ex.sha1, ex.uid);
        done('kept');
        return true;
      }
      const res = await drive.uploadRevision(ex.uid, f, opts);
      finish(res, parentUid);
      return true;
    };
    const finish = (res: { nodeUid: string; sha1: string }, parentUid: string) => {
      record(f.rel, f.size, f.mtimeMs, res.sha1, res.nodeUid);
      ctx.noteChild(parentUid, { uid: res.nodeUid, parentUid, name, kind: 'file', size: f.size, mtimeMs: f.mtimeMs, sha1: res.sha1, mediaType: null, trashed: false });
      doneFiles++;
    };

    let overflows = 0;
    for (let attempt = 1; ; attempt++) {
      try {
        const refused = ctx.blockedError(relDir);
        if (refused) throw refused;
        const folders = await ctx.folders(relDir, true);
        if (!folders.length) throw new DriveError('NOT_FOUND', 'parent folder missing');
        const parentUid = folders[folders.length - 1]; // where new files go (the current part)
        let nodeUid = cat?.nodeUid ?? null;
        if (verdict === 'changed' && !nodeUid) nodeUid = (await ctx.lookup(relDir, name))?.uid ?? null;

        if (verdict === 'changed' && nodeUid) {
          const remote = await drive.getNode(nodeUid);
          if (!remote || remote.trashed || !folders.includes(remote.parentUid ?? '') || remote.kind !== 'file' || remote.name !== name) {
            nodeUid = null; // gone or no longer ours where it was: upload as a new file
          } else if (await sameContent(remote, f.abs, f.size, f.mtimeMs, true)) {
            record(f.rel, f.size, f.mtimeMs, remote.sha1, remote.uid);
            done('adopted');
            return;
          }
        }

        if (nodeUid) {
          finish(await drive.uploadRevision(nodeUid, f, opts), parentUid);
        } else {
          // One listing per folder (cached) instead of one failed upload per file:
          // decisive after a CLI-era first upload that died before it was recorded.
          if (!folders.every((uid) => ctx.wasCreated(uid))) {
            // Existing Drive folder: list it ONCE (ever), adopting what is already there.
            if (!catalog.isListed(spec.setId, relDir)) await ctx.ensureListed(relDir);
            const now = catalog.getFile(spec.setId, f.rel);
            if (now?.nodeUid && now.size === f.size && Math.abs(now.mtimeMs - f.mtimeMs) <= 2000) {
              done('kept'); // adopted by the listing meanwhile
              return;
            }
            const ex = ctx.cachedFind(relDir, name, folders);
            if (ex && (await handleExisting(ex, parentUid))) return;
          }
          try {
            finish(await drive.uploadNew(parentUid, name, f, opts), parentUid);
          } catch (e) {
            if (driveErrorCode(e) === 'FOLDER_FULL' && overflows++ < 64) {
              // Proton's per-folder limit: continue in "<folder> · part N" (not a retry).
              const next = await ctx.overflow(relDir, parentUid);
              log(`  ${relDir}: Drive folder full — continuing in a continuation folder`);
              void next;
              attempt--;
              continue;
            }
            if (!(e instanceof Error) || driveErrorCode(e) !== 'NAME_CONFLICT') throw e;
            const c = e as DriveError;
            if (c.existingIsDraft) {
              finish(await drive.uploadNew(parentUid, name, f, { ...opts, overrideDraft: true }), parentUid);
            } else {
              const ex = c.existingUid ? await drive.getNode(c.existingUid) : null;
              if (!ex) throw e;
              await handleExisting(ex, parentUid);
              return;
            }
          }
        }
        // Changed while we read it? The catalog holds the digest of what was really
        // uploaded, so the next run sees the new mtime, hashes, and uploads again.
        const after = await fsp.stat(f.abs).catch(() => null);
        if (after && (after.size !== f.size || Math.abs(after.mtimeMs - f.mtimeMs) > 1)) {
          log(`  note: ${f.rel} changed during upload; the next run uploads the newer version`);
        }
        return;
      } catch (e) {
        const code = driveErrorCode(e);
        if (code === 'UNAUTHENTICATED') {
          sessionDead = true;
          return;
        }
        if (code === 'CANCELLED' || shouldCancel()) return;
        if (isPermanentFolderError(e)) {
          // Never retried, and every other file of this folder is skipped at once.
          if (!ctx.blockedError(relDir)) {
            ctx.block(relDir, e as DriveError);
            log(`  ${relDir}: ${describeUploadError(e)}`);
          }
          noteFailed(f.rel, describeUploadError(e));
          return;
        }
        if (code === 'INTEGRITY' && opts.expectedSha1) {
          // Changed after we hashed it: upload what is there now, once, without the pin.
          log(`  note: ${f.rel} changed during upload; uploading the current content`);
          delete opts.expectedSha1;
          continue;
        }
        if (code === 'NOT_FOUND' && attempt === 1) {
          // A cached folder uid went stale (folder deleted on Drive): resolve again.
          await ctx.forgetDir(relDir);
          continue;
        }
        const fsCode = code ? undefined : (e as NodeJS.ErrnoException)?.code; // DriveError has .code too
        if (fsCode === 'ENOENT') return; // deleted locally since the walk — not a failure
        if (code && TRANSIENT.has(code) && attempt < 4 && !fsCode) {
          const wait = retryDelay(code, attempt);
          log(`  ${f.rel}: ${describeUploadError(e)} — retry ${attempt}/3 in ${Math.round(wait / 1000)}s`);
          await sleepUnless(wait, shouldCancel);
          continue;
        }
        noteFailed(f.rel, describeUploadError(e));
        return;
      }
    }
  };

  /* ---- Moved or renamed locally (server-side move/copy instead of an upload) ---- */
  // A new file B whose content equals a recorded file A that is gone from disk:
  // same size, modification time (±2 s) and SHA-1. Backup and Add copy A's node on
  // Drive (A stays, as these modes keep deleted files); Mirror moves it, after the
  // walk, through the same safety gate as deletions, and only with exactly one match.
  const detectMoves = process.env.PDB_DETECT_MOVES !== '0' && !!drive.moveNodes && !!drive.copyNodes;
  const MOVE_CAP = Math.max(0, Number(process.env.PDB_MOVE_CAP) || 20_000); // deferred moves held in memory
  const claimed = new Set<string>(); // A rels already used by a move this run
  interface PendingMove {
    file: { abs: string; rel: string; size: number; mtimeMs: number };
    from: { rel: string; nodeUid: string; sha1: string };
  }
  const pendingMoves: PendingMove[] = [];
  const subPrefix = spec.subfolder + '/';
  const absOfRel = (rel: string) => (rel.startsWith(subPrefix) ? path.join(LOCAL_ROOT, rel.slice(subPrefix.length)) : null);
  /** Gone for sure: ENOENT/ENOTDIR only (EACCES, EIO, ESTALE are not "gone"); lstat, so a dangling link is present. */
  const goneLocally = async (abs: string) => {
    try {
      await fsp.lstat(/*turbopackIgnore: true*/ abs);
      return false;
    } catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      return c === 'ENOENT' || c === 'ENOTDIR';
    }
  };
  const moveSource = async (f: { abs: string; rel: string; size: number; mtimeMs: number }) => {
    if (!detectMoves || f.size === 0) return null;
    if (spec.mode === 'mirror' && pendingMoves.length >= MOVE_CAP) return null; // over the cap: upload as before
    const rows = catalog.byShape(spec.setId, f.size, f.mtimeMs).filter((r) => r.rel !== f.rel && !claimed.has(r.rel));
    if (!rows.length || rows.length > 8) return null;
    const gone: typeof rows = [];
    for (const r of rows) {
      const a = absOfRel(r.rel);
      if (a && (await goneLocally(a))) gone.push(r);
    }
    const sha1 = gone.length ? await sha1File(f.abs).catch(() => null) : null;
    const match = gone.filter((r) => r.sha1 === sha1 && !claimed.has(r.rel));
    // Mirror moves A away, so A must be unambiguous; a copy may come from any match.
    if (!match.length || (spec.mode === 'mirror' && match.length !== 1)) return null;
    claimed.add(match[0].rel);
    return { rel: match[0].rel, nodeUid: match[0].nodeUid, sha1: match[0].sha1 };
  };
  /** A's node is still what the catalog says: same place, name, kind, size and SHA-1, not trashed. */
  /** `read`: the node from a batched read (undefined: read it now). */
  const nodeIsRecorded = async (from: PendingMove['from'], size: number, read?: RemoteNode | null): Promise<RemoteNode | null> => {
    // A fresh read (not the SDK cache): a move or copy relies on it.
    const node = read !== undefined ? read : ((await readNodes(drive, [from.nodeUid])).get(from.nodeUid) ?? null);
    if (!node || node.trashed || node.kind !== 'file' || node.name !== path.posix.basename(from.rel) || node.size !== size) return null;
    if (node.sha1 && node.sha1 !== from.sha1) return null;
    const parents = await ctx.folders(path.posix.dirname(from.rel), false);
    return parents.includes(node.parentUid ?? '') ? node : null;
  };
  /** Transient Proton errors are retried (as uploads are), not answered with a full upload. */
  const retrying = async <T,>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const c = driveErrorCode(e);
        if (c && c !== 'INTEGRITY' && TRANSIENT.has(c) && attempt < 4 && !shouldCancel()) {
          await sleepUnless(retryDelay(c, attempt), shouldCancel);
          continue;
        }
        throw e;
      }
    }
  };
  const opOk = (r: { ok: boolean; code?: DriveErrorCode; error?: string } | undefined, what: string) => {
    if (!r?.ok) throw new DriveError(r?.code ?? 'UNKNOWN', `${what}: ${r?.error ?? 'no result'}`);
  };
  /**
   * Move node (file or folder) from `fromRel` to `toRel`. The target name must be
   * free; same folder = rename only. If the rename after a move fails, the node goes
   * back where it was, so no untracked item is left behind. `readAt`: when `node`
   * was read; if that is older than the identity window when the move is about to be
   * sent (the target folder may have needed a listing or a create), it is read again
   * and must be unchanged.
   */
  const moveNode = async (node: RemoteNode, fromRel: string, toRel: string, readAt: number) => {
    const toDir = path.posix.dirname(toRel);
    const toName = path.posix.basename(toRel);
    // The target folder first: resolving it decides whether it is one this backup
    // created (listed) or one found on Drive, which the name check must list.
    const folders = await ctx.folders(toDir, true);
    if (await ctx.lookup(toDir, toName)) throw new DriveError('NAME_CONFLICT', `${toRel} already exists on Drive`);
    const parentUid = folders[folders.length - 1];
    if (Date.now() - readAt > identityWindowMs()) {
      const now = (await readNodes(drive, [node.uid])).get(node.uid);
      if (!now || now.trashed || now.parentUid !== node.parentUid || now.name !== node.name || now.kind !== node.kind || now.sha1 !== node.sha1) {
        throw new DriveError('UNKNOWN', `${fromRel} changed on Drive since it was checked`);
      }
    }
    const moved = node.parentUid !== parentUid;
    if (moved) opOk((await retrying(() => drive.moveNodes!([node.uid], parentUid)))[0], 'move');
    if (toName !== path.posix.basename(fromRel)) {
      try {
        await retrying(() => drive.rename(node.uid, toName));
      } catch (e) {
        if (moved && node.parentUid) await drive.moveNodes!([node.uid], node.parentUid).catch(() => {});
        throw e;
      }
    }
    ctx.noteChild(parentUid, { ...node, parentUid, name: toName, trashed: false });
  };
  /**
   * Backup/Add: copy A's node to B on the server. False: upload B instead. Outside
   * the network-wait scope: in an outage the check fails at once and B is uploaded
   * (that upload waits), so the copy is never sent long after its check.
   */
  const copyInstead = (f: PendingMove['file'], from: PendingMove['from']): Promise<boolean> => networkWait.exit(() => copyInsteadNow(f, from));
  const copyInsteadNow = async (f: PendingMove['file'], from: PendingMove['from']): Promise<boolean> => {
    const relDir = path.posix.dirname(f.rel);
    const name = path.posix.basename(f.rel);
    try {
      if (!(await nodeIsRecorded(from, f.size))) return false;
      if (await ctx.lookup(relDir, name)) return false; // something is there: the upload path decides
      const folders = await ctx.folders(relDir, true);
      const parentUid = folders[folders.length - 1];
      const [r] = await retrying(() => drive.copyNodes!([{ uid: from.nodeUid, name }], parentUid));
      if (!r?.ok || !r.newUid) return false;
      record(f.rel, f.size, f.mtimeMs, from.sha1, r.newUid);
      ctx.noteChild(parentUid, { uid: r.newUid, parentUid, name, kind: 'file', size: f.size, mtimeMs: f.mtimeMs, sha1: from.sha1, mediaType: null, trashed: false });
      newCount--;
      movedCount++;
      return true;
    } catch (e) {
      if (driveErrorCode(e) === 'UNAUTHENTICATED') sessionDead = true;
      return false;
    }
  };

  /**
   * Mirror, after the gate allowed deletions: carry out the moves. Only an A that the
   * walk reported as removed (itself or a folder above it) is moved, so the gate
   * counted it. A removed folder whose recorded files ALL moved, with the same
   * layout, into one folder that did not exist before is moved as a whole; the rest
   * moves file by file. Moved items leave `stale`; anything else is uploaded instead.
   */
  const applyMoves = async (moves: PendingMove[], staleIn: CatalogEntry[], logf: (m: string) => void) => {
    const staleRels = new Set(staleIn.map((e) => e.rel));
    const inStale = (rel: string) => {
      for (let r = rel; r.includes('/'); r = r.slice(0, r.lastIndexOf('/'))) if (staleRels.has(r)) return true;
      return staleRels.has(rel);
    };
    const leaveStale = new Set<CatalogEntry>();
    let moved = 0;
    let dead = false;
    let stopped = false;
    const fallback: PendingMove['file'][] = [];
    const byFrom = new Map<string, PendingMove>();
    for (const m of moves) {
      if (inStale(m.from.rel)) byFrom.set(m.from.rel, m);
      else fallback.push(m.file); // not counted by the gate: never moved
    }
    // Whole folders.
    for (const d of staleIn.filter((e) => e.kind === 'dir' && e.nodeUid)) {
      if (shouldCancel()) {
        stopped = true;
        break;
      }
      const files = catalog.filesBelow(spec.setId, d.rel);
      if (!files.length || !files.every((f) => byFrom.has(f))) continue;
      if (catalog.parts(spec.setId, d.rel).length) continue; // continuation folders: file by file
      const targets = new Set(
        files.map((f) => {
          const m = byFrom.get(f)!;
          const suffix = f.slice(d.rel.length);
          return m.file.rel.endsWith(suffix) ? m.file.rel.slice(0, m.file.rel.length - suffix.length) : '';
        }),
      );
      const to = targets.size === 1 ? [...targets][0] : '';
      if (!to || catalog.hasDir(spec.setId, to) || catalog.getFile(spec.setId, to)) continue;
      try {
        const readAt = Date.now();
        const node = (await readNodes(drive, [d.nodeUid!])).get(d.nodeUid!) ?? null;
        const parents = await ctx.folders(path.posix.dirname(d.rel), false);
        if (!node || node.trashed || node.kind !== 'folder' || node.name !== path.posix.basename(d.rel) || !parents.includes(node.parentUid ?? '')) continue;
        await moveNode(node, d.rel, to, readAt);
      } catch (e) {
        if (driveErrorCode(e) === 'UNAUTHENTICATED') {
          dead = true;
          break;
        }
        logf(`  could not move folder ${d.rel} on Drive (${describeUploadError(e)}); moving its files one by one`);
        continue;
      }
      try {
        tx(() => {
          catalog.movePrefix(spec.setId, d.rel, to);
          for (const f of files) {
            const m = byFrom.get(f)!;
            record(m.file.rel, m.file.size, m.file.mtimeMs, m.from.sha1, m.from.nodeUid);
          }
        });
      } catch (e) {
        // Drive moved, the records did not: the next run adopts what it finds there.
        logf(`  ${d.rel} → ${to}: moved on Drive, records not updated (${errMsg(e)})`);
      }
      for (const f of files) byFrom.delete(f);
      leaveStale.add(d);
      moved += files.length;
      logf(`  ${d.rel} → ${to}: moved on Drive as a whole`);
    }
    // Single files. Their nodes are read READ_BATCH at a time, again once a read is
    // older than the identity window (a move never relies on an older check).
    const movedRels = new Set<string>();
    const singles = [...byFrom.values()];
    let pre = new Map<string, RemoteNode | null>();
    let preAt = 0;
    for (let i = 0; i < singles.length; i++) {
      const m = singles[i];
      if (dead || stopped || shouldCancel()) {
        stopped ||= !dead;
        if (dead) fallback.push(m.file);
        continue;
      }
      try {
        if (!pre.has(m.from.nodeUid) || Date.now() - preAt > identityWindowMs()) {
          preAt = Date.now();
          pre = await readNodes(drive, singles.slice(i, i + READ_BATCH).map((x) => x.from.nodeUid));
        }
        const batched = pre.get(m.from.nodeUid);
        const readAt = batched !== undefined ? preAt : Date.now(); // else nodeIsRecorded reads it now
        const node = await nodeIsRecorded(m.from, m.file.size, batched);
        if (!node) {
          fallback.push(m.file);
          continue;
        }
        await moveNode(node, m.from.rel, m.file.rel, readAt);
        tx(() => {
          catalog.remove(spec.setId, [m.from.rel]);
          record(m.file.rel, m.file.size, m.file.mtimeMs, m.from.sha1, m.from.nodeUid);
        });
        movedRels.add(m.from.rel);
        moved++;
        report('/' + path.posix.dirname(m.file.rel));
      } catch (e) {
        if (driveErrorCode(e) === 'UNAUTHENTICATED') dead = true;
        else logf(`  could not move ${m.from.rel} on Drive (${describeUploadError(e)}); uploading ${m.file.rel} instead`);
        fallback.push(m.file);
      }
    }
    const stale = staleIn.filter((e) => !leaveStale.has(e) && !movedRels.has(e.rel));
    return { moved, stale, fallback, sessionDead: dead, stopped };
  };

  // 4. Walk + diff. Mirror finds local removals per folder (no per-file writes).
  const removed = spec.mode === 'mirror' ? new RemovedCollector(spec.setId, !!spec.includeHidden) : null;
  let dirsWalked = 0;
  // How the scan reads file metadata (local.ts: serial on a disk, parallel on a share;
  // re-probed during the walk): in /api/diagnostics, and a log line on every change.
  let statMode: StatModeInfo | null = null;
  ctx.info = () => {
    const u = uploads.snapshot();
    return {
      filesChecked: scanned,
      foldersWalked: dirsWalked,
      emptyFoldersQueued: pendingDirs.length,
      emptyFoldersCreated: emptyDirsMade,
      uploadsInFlight: inflight.size,
      parallelUploads: u.level,
      parallelUploadsSetting: u.ceiling,
      ...(statMode && { statParallel: statMode.parallel ? 1 : 0, statSwitches: statMode.switches, statProbeUs: statMode.probeUs }),
    };
  };
  // Empty folders are created in their own background lane while the scan and the
  // uploads go on: thousands of them (a photo library's internals) take a while at
  // ~0.5 s per request, and nothing else depends on them. The scan only waits when
  // the backlog gets very large (memory bound).
  const DIR_LANE = 4;
  // ~10 MiB per 100k queued paths (measured); a photo library alone had 66k+.
  const DIR_BACKLOG_CAP = Number(process.env.PDB_DIR_BACKLOG_CAP) || 100_000;
  const dirLane = new Set<Promise<void>>();
  const laneSlots = new Set<number>(); // worker 0 keeps going while Proton throttles
  let laneStop = false; // set when the run ends early: no worker outlives the run
  // Proton answered 429 (rate limit) recently: the lane shrinks to one worker
  // until a full cool-down passed without one, then opens up again.
  const throttled = () => Date.now() - (drive.rateLimitedAt?.() ?? 0) < RATE_LIMIT_COOLDOWN_MS;
  const laneOpen = () => !laneStop && !sessionDead && !shouldCancel();
  const dirWorker = async (index: number) => {
    while (pendingDirs.length && laneOpen()) {
      if (index > 0 && throttled()) {
        await sleep(1000);
        continue;
      }
      const rel = pendingDirs.shift()!;
      for (let attempt = 1; ; attempt++) {
        try {
          await ctx.dirUid(rel, true);
          emptyDirsMade++;
          report('');
          break;
        } catch (e) {
          const code = driveErrorCode(e);
          if (code === 'UNAUTHENTICATED') {
            sessionDead = true;
            break;
          }
          if (code === 'CANCELLED' || !laneOpen()) break;
          // Rate limit, network, server hiccup: wait and try the same folder again —
          // a transient answer never turns into a skipped folder on the first try.
          if (code && TRANSIENT.has(code) && attempt < 4) {
            const wait = retryDelay(code, attempt);
            log(`  ${rel}: ${describeUploadError(e)} — retry ${attempt}/3 in ${Math.round(wait / 1000)}s`);
            await sleepUnless(wait, () => !laneOpen());
            continue;
          }
          noteFailed(rel, describeUploadError(e));
          break;
        }
      }
    }
  };
  const drainDirs = async (all = false) => {
    while (dirLane.size < DIR_LANE && pendingDirs.length && laneOpen()) {
      let slot = 0;
      while (laneSlots.has(slot)) slot++;
      laneSlots.add(slot);
      const w: Promise<void> = dirWorker(slot).finally(() => {
        dirLane.delete(w);
        laneSlots.delete(slot);
      });
      dirLane.add(w);
    }
    while (pendingDirs.length > (all ? 0 : DIR_BACKLOG_CAP) && dirLane.size) await Promise.race(dirLane);
    if (all) await Promise.all(dirLane);
  };

  /**
   * A file with the recorded size but another modification time: the same content?
   * Against our recorded digest, or (catalog rows from CLI-era releases have none)
   * against Drive's. Same → only the time is recorded; otherwise it is uploaded.
   */
  const HASH_POOL = 4;
  const hashing = new Set<Promise<void>>();
  let hashError: unknown = null;
  const checkDrifted = async (f: { abs: string; rel: string; size: number; mtimeMs: number }, cat: CatalogFile) => {
    let known = cat.sha1;
    let uid = cat.nodeUid ?? null;
    let localSha1: string | undefined;
    try {
      if (!known) {
        uid ??= (await ctx.lookup(path.posix.dirname(f.rel), path.posix.basename(f.rel)))?.uid ?? null;
        const remote = uid ? await drive.getNode(uid) : null;
        known = remote && !remote.trashed ? remote.sha1 : null;
      }
      const local = known ? await sha1File(f.abs) : null;
      localSha1 = local ?? undefined;
      if (known && local === known) {
        unchangedCount++;
        record(f.rel, f.size, f.mtimeMs, local, uid); // refresh mtime: no hashing next time
        return;
      }
    } catch (e) {
      if (driveErrorCode(e) === 'UNAUTHENTICATED') {
        sessionDead = true;
        return;
      }
      // Could not compare (unreadable/remote error): upload it.
    }
    // The walk has stopped meanwhile (cancel, expired session): start no upload.
    if (sessionDead || shouldCancel() || hashError) return;
    changedCount++;
    await schedule(() => processFile(f, 'changed', cat, localSha1));
  };

  log('Comparing against catalog…');
  report('scanning', true);
  let walkError: unknown = null;
  try {
  outer: for (const abs of spec.sourcePaths) {
    const relBase = relBaseFor(spec.subfolder, abs);
    for await (const file of walkSourceStream(abs, relBase, {
      includeHidden: spec.includeHidden,
      onStatMode: (m) => {
        if (m.windows > 0 && m.parallel !== (statMode?.parallel ?? false)) log(`  Scan: file metadata read ${m.parallel ? 'in parallel (slow source, ' + m.probeUs + ' µs per stat)' : 'one by one (fast source, ' + m.probeUs + ' µs per stat)'}`);
        statMode = m;
      },
      onSkip: (rel, reason) => {
        removed?.unreadable(rel);
        noteFailed(rel, reason);
      },
      onDir: (rel, subdirs) => {
        dirsWalked++;
        removed?.enter(rel, subdirs);
      },
      onSymlink: (rel) => {
        removed?.unreadable(rel); // present: never trash what a link replaced
        if (ctx.isExcluded(rel)) return;
        symlinkCount++;
        if (failedFiles.length < FAILED_SAMPLE_CAP) failedFiles.push({ rel, reason: 'symbolic link — not followed; add its target as a source to back it up' });
      },
      // Folders are created on demand for the files in them; only truly EMPTY local
      // folders are created explicitly, so they are mirrored too.
      onEmptyDir: (rel) => {
        if (ctx.isExcluded(rel) && rel !== relBase) return;
        if (!catalog.getDir(spec.setId, rel)) pendingDirs.push(rel);
        report('scanning'); // a stretch of folders without files still shows progress
      },
    })) {
      if (shouldCancel()) {
        cancelled = true;
        break outer;
      }
      if (sessionDead) break outer;
      scanned++;
      report('scanning');
      if (pendingDirs.length) await drainDirs(); // starts the lane; waits only over the cap
      removed?.seen(file.rel);
      if (ctx.isExcluded(file.rel)) continue; // excluded = left alone (and kept on Drive)
      const cat = catalog.getFile(spec.setId, file.rel);
      let verdict = diffFile(file, cat);
      let localSha1: string | undefined;
      if (spec.mode === 'add' && cat) verdict = 'unchanged'; // add never updates
      if (verdict === 'hash') {
        // Same size, mtime drifted: compare the content off the walk, HASH_POOL files
        // at a time (each holds one 1 MiB read buffer), so the walk goes on meanwhile.
        while (hashing.size >= HASH_POOL) await Promise.race(hashing);
        if (sessionDead || hashError) break outer;
        const f = { abs: file.abs, rel: file.rel, size: file.size, mtimeMs: file.mtimeMs };
        const p: Promise<void> = checkDrifted(f, cat!)
          .catch((e) => {
            hashError ??= e; // a database failure: stops the walk like any other
          })
          .finally(() => hashing.delete(p));
        hashing.add(p);
        continue;
      }
      if (verdict === 'new' && spec.mode === 'add') {
        // Add mode: "exists on Drive" decides, never content. One listing per folder
        // (cached) instead of one request — or a full local read — per file. This is
        // also what CLI-era Add sets need after the upgrade: they had no catalog.
        try {
          const ex = await ctx.lookup(path.posix.dirname(file.rel), path.posix.basename(file.rel));
          if (ex && ex.kind === 'file') {
            // Record what Drive has (not the local stat): Backup would still see a difference.
            record(file.rel, ex.size ?? -1, ex.mtimeMs ?? 0, ex.sha1, ex.uid);
            unchangedCount++;
            continue;
          }
        } catch (e) {
          if (driveErrorCode(e) === 'UNAUTHENTICATED') {
            sessionDead = true;
            break outer;
          }
          // Listing failed (network…): fall through — the upload's own name-conflict
          // handling still decides "exists" correctly, file by file.
        }
      }
      if (verdict === 'unchanged') {
        unchangedCount++;
        continue;
      }
      if (verdict === 'new') newCount++;
      else changedCount++;
      if (verdict === 'new' && detectMoves) {
        const f = { abs: file.abs, rel: file.rel, size: file.size, mtimeMs: file.mtimeMs };
        await schedule(async () => {
          const from = await moveSource(f);
          if (from && spec.mode === 'mirror') {
            pendingMoves.push({ file: f, from }); // after the walk, through the deletion gate
            return;
          }
          if (from && (await copyInstead(f, from))) return;
          await processFile(f, 'new', cat, localSha1);
        });
        continue;
      }
      await schedule(() => processFile(file, verdict as 'new' | 'changed', cat, localSha1));
    }
    if (cancelled || sessionDead) break;
    removed?.finish();
    await drainDirs(true);
  }
  // Drifted files still being compared may schedule uploads: before anything waits on those.
  await Promise.allSettled([...hashing]);
  if (hashError) throw hashError;
  } catch (e) {
    walkError = e; // scanner or database failure: stop, but let in-flight work settle first
  }
  // Nothing this run started may outlive it (a cancelled run's folder lane once kept
  // creating folders after the run had returned and the lock was released).
  if (walkError || cancelled || sessionDead) laneStop = true;
  await Promise.allSettled([...hashing]);
  await Promise.allSettled([...dirLane]);
  await Promise.allSettled([...inflight]);
  if (walkError) throw walkError;
  if (shouldCancel()) cancelled = true;
  report('', true);

  if (sessionDead) return result(SESSION_EXPIRED_MSG);

  // 5. Mirror deletions (never on cancel). Pending moves are part of them: their
  // old paths are in `stale`, so the gate counts them like deletions.
  let deletedCount = 0;
  let deletionSkipped: string | null = null;
  const uploadPending = async () => {
    // The gate (or a cancel) said no: the moved files are uploaded like new ones.
    for (const m of pendingMoves.splice(0)) await schedule(() => processFile(m.file, 'new'));
    await Promise.allSettled([...inflight]);
  };
  if (spec.mode === 'mirror' && !cancelled) {
    let stale = removed!.removed;
    if (stale.length || missingSources.length) {
      deletionSkipped = deletionGate(spec, marksNow, failedCount, staleWeight(spec.setId, stale), catalog.count(spec.setId), DELETE_SAFETY_PCT);
      if (deletionSkipped) {
        log(`Safety: ${deletionSkipped} — deletion skipped.`);
        await uploadPending();
        if (sessionDead) return result(SESSION_EXPIRED_MSG);
      } else {
        const failedBefore = failedCount;
        if (pendingMoves.length) {
          // Moves and deletions act on identity checks: outside the network-wait scope,
          // so in an outage they fail at once (nothing is moved or trashed) instead of
          // being sent long after their check.
          const m = await networkWait.exit(() => applyMoves(pendingMoves.splice(0), stale, log));
          movedCount += m.moved;
          newCount -= m.moved;
          stale = m.stale;
          if (m.sessionDead) return result(SESSION_EXPIRED_MSG);
          if (m.stopped) cancelled = true;
          for (const f of m.fallback) if (!cancelled) await schedule(() => processFile(f, 'new'));
          await Promise.allSettled([...inflight]);
          // A fallback upload that met an expired session is not a failed upload, and
          // its old copy must not be trashed either: stop here.
          if (sessionDead) return result(SESSION_EXPIRED_MSG);
        }
        // A move fell back to an upload that failed: "gone locally" cannot be trusted
        // for its old copy, so nothing is deleted this run (as for any failed upload).
        if (failedCount > failedBefore) {
          deletionSkipped = `${failedCount - failedBefore} file(s) failed to upload — "gone locally" can't be trusted until uploads succeed`;
          log(`Safety: ${deletionSkipped} — deletion skipped.`);
        }
        const d = deletionSkipped || cancelled ? { deleted: 0, failed: 0, sessionDead: false } : await networkWait.exit(() => planAndDelete(ctx, stale, shouldCancel, log));
        deletedCount = d.deleted;
        failedCount += d.failed;
        if (d.sessionDead) return result(SESSION_EXPIRED_MSG, { deletedCount });
        if (d.deleted) log(`Moved ${d.deleted} item(s) no longer present locally to the Drive trash`);
      }
    }
  }

  // Not applied (no deletion step ran): upload them like new files, unless cancelled.
  if (pendingMoves.length && !cancelled) await uploadPending();
  pendingMoves.length = 0;
  if (sessionDead) return result(SESSION_EXPIRED_MSG);

  // Remember how the sources looked, for the next run's mount check — but only after
  // a run that saw them intact (or a confirmed change), so an offline share can
  // never become the reference.
  if (!cancelled && sourceProblem(spec, marksNow) === null) {
    const marks: Record<string, SourceMark> = {};
    for (const [abs, m] of Object.entries(marksNow)) marks[abs] = { mounted: m.mounted, nonEmpty: m.nonEmpty };
    backupSets.setSourceMarks(spec.setId, marks);
  }

  for (const abs of missingSources) noteFailed(relToLocalRoot(abs) || abs, 'source folder is missing on disk (NAS share offline?) — nothing from it was backed up');
  const parts = [`${doneFiles} uploaded`, `${unchangedCount} unchanged`];
  if (adoptedCount) parts.push(`${adoptedCount} already on Drive`);
  if (movedCount) parts.push(`${movedCount} ${spec.mode === 'mirror' ? 'moved' : 'copied'} on Drive (moved or renamed locally)`);
  if (spec.mode === 'mirror' && !cancelled && !deletionSkipped) parts.push(`${deletedCount} removed`);
  if (deletionSkipped) parts.push(`deletion skipped for safety (${deletionSkipped})`);
  if (symlinkCount) parts.push(`${symlinkCount} symbolic link${symlinkCount === 1 ? '' : 's'} not followed`);
  if (failedCount) {
    const ex = failedFiles.find((f) => !f.reason.startsWith('symbolic link'));
    parts.push(ex ? `${failedCount} failed (e.g. “${path.basename(ex.rel)}” — ${ex.reason})` : `${failedCount} failed`);
  }
  return {
    ok: failedCount === 0 && !cancelled && !deletionSkipped,
    cancelled,
    newCount,
    changedCount,
    unchangedCount,
    adoptedCount,
    deletedCount,
    failedCount,
    failedFiles,
    uploadedBytes: doneBytes,
    deletionSkipped,
    message: cancelled ? `Cancelled - ${parts.join(', ')}` : parts.join(', '),
  };
}

/* ------------------------------------------------------------------ */
/* Dry run                                                              */
/* ------------------------------------------------------------------ */

export interface PreviewResult {
  ok: boolean;
  mode: Mode;
  newCount: number;
  changedCount: number;
  unchangedCount: number;
  wouldUploadCount: number;
  wouldUploadBytes: number;
  wouldDelete: string[];
  wouldDeleteCount: number;
  wouldDeleteTruncated: boolean;
  deletionWouldSkip: string | null;
  message: string;
}

/**
 * What a run would do — the SAME scan, exclusions, verdicts and deletion planner
 * as runSet (including the per-folder removal diff), with every write replaced by
 * counting. It reads from Drive only for the items a mirror run would delete
 * (identity and foreign-content checks, same as the live run).
 */
export async function previewSet(drive: DriveService, spec: RunSpec, shouldCancel: () => boolean = () => false): Promise<PreviewResult> {
  const mirrorCfg = getMirrorSafetyConfig();
  const DELETE_SAFETY_PCT = mirrorCfg.enabled ? mirrorCfg.deleteSafetyPct : null;
  const ctx = new RunContext(drive, { ...spec }, 0, false);
  const removed = spec.mode === 'mirror' ? new RemovedCollector(spec.setId, !!spec.includeHidden) : null;
  let unreadable = 0;
  let newCount = 0;
  let changedCount = 0;
  let unchangedCount = 0;
  let wouldUploadBytes = 0;
  for (const abs of spec.sourcePaths) {
    const relBase = relBaseFor(spec.subfolder, abs);
    for await (const file of walkSourceStream(abs, relBase, {
      includeHidden: spec.includeHidden,
      onDir: (rel, subdirs) => removed?.enter(rel, subdirs),
      onSkip: (rel) => {
        unreadable++;
        removed?.unreadable(rel);
      },
      onSymlink: (rel) => removed?.unreadable(rel),
    })) {
      if (shouldCancel()) break;
      removed?.seen(file.rel);
      if (ctx.isExcluded(file.rel)) continue;
      const cat = catalog.getFile(spec.setId, file.rel);
      let verdict = diffFile(file, cat);
      if (spec.mode === 'add' && cat) verdict = 'unchanged';
      if (verdict === 'hash') {
        const local = cat!.sha1 ? await sha1File(file.abs).catch(() => null) : null;
        verdict = local && local === cat!.sha1 ? 'unchanged' : 'changed';
      }
      if (verdict === 'unchanged') unchangedCount++;
      else {
        if (verdict === 'new') newCount++;
        else changedCount++;
        wouldUploadBytes += file.size;
      }
    }
    removed?.finish();
  }

  let wouldDelete: string[] = [];
  let wouldDeleteCount = 0;
  let deletionWouldSkip: string | null = null;
  if (removed && removed.removed.length) {
    const stale = removed.removed;
    const marksNow: MarksNow = {};
    for (const abs of spec.sourcePaths) marksNow[abs] = await sourceMark(abs);
    // Same gates as the live run; an unreadable entry counts like a failed upload.
    deletionWouldSkip = deletionGate(spec, marksNow, unreadable, staleWeight(spec.setId, stale), catalog.count(spec.setId), DELETE_SAFETY_PCT);
    if (!deletionWouldSkip) {
      const target = await ctx.resolvePath(spec.targetPath);
      const set = backupSets.get(spec.setId);
      ctx.targetUid = target?.uid ?? '';
      ctx.setFolderUid = set?.folderUid ?? (target ? ((await ctx.childMap(target.uid)).get(spec.subfolder)?.uid ?? '') : '');
      if (ctx.setFolderUid) {
        const plan = await planAndDelete(ctx, stale, shouldCancel, () => {});
        wouldDelete = plan.wouldDelete;
        wouldDeleteCount = plan.wouldDeleteCount;
      }
    }
  }

  const wouldUploadCount = newCount + changedCount;
  const parts = [`${wouldUploadCount} to upload`, `${unchangedCount} unchanged`];
  if (spec.mode === 'mirror') parts.push(deletionWouldSkip ? `deletion skipped for safety (${deletionWouldSkip})` : `${wouldDeleteCount} to remove`);
  return {
    ok: true,
    mode: spec.mode,
    newCount,
    changedCount,
    unchangedCount,
    wouldUploadCount,
    wouldUploadBytes,
    wouldDelete,
    wouldDeleteCount,
    wouldDeleteTruncated: wouldDeleteCount > wouldDelete.length,
    deletionWouldSkip,
    message: parts.join(' · '),
  };
}

/* ------------------------------------------------------------------ */
/* Verify                                                               */
/* ------------------------------------------------------------------ */

export interface VerifyResult {
  ok: boolean;
  checked: number;
  /** Catalog entries dropped (missing or different on Drive) → re-uploaded next run. */
  repaired: number;
  /** Content verify only: files whose local SHA-1 differs from Drive's. */
  contentMismatches: number;
  /** Items on Drive inside the set's folder that this backup did not upload. */
  foreign: number;
  message: string;
}

/**
 * Reconcile the catalog with Drive (opt-in; this is the full remote scan the
 * catalog otherwise avoids). Walks the set's Drive folder one folder at a time —
 * memory is bounded by one folder listing, not by the set size — and:
 *  - drops catalog entries Drive does not have (or has with another size), so the
 *    next run re-uploads them; never deletes anything on Drive;
 *  - fills in Drive node ids for catalog rows written by CLI-era releases;
 *  - with `content`, also reads every local file and compares its SHA-1 with the
 *    digest Drive stores for the revision. This is the full content check that
 *    detects changes the fast delta cannot see (same size AND same mtime).
 * Any listing error other than Drive's explicit "not found" aborts without
 * touching the catalog.
 */
export async function verifySet(
  drive: DriveService,
  spec: RunSpec,
  opts: { content?: boolean; log?: (m: string) => void; shouldCancel?: () => boolean } = {},
): Promise<VerifyResult> {
  const log = opts.log ?? (() => {});
  const cancelled = opts.shouldCancel ?? (() => false);
  const ctx = new RunContext(drive, { ...spec }, Date.now(), true);
  const empty = (message: string, ok = false): VerifyResult => ({ ok, checked: 0, repaired: 0, contentMismatches: 0, foreign: 0, message });

  const target = await ctx.resolvePath(spec.targetPath);
  if (!target) return empty('Verify aborted: the target folder does not exist on Drive.');
  const set = backupSets.get(spec.setId);
  let folder: RemoteNode | null = set?.folderUid ? await drive.getNode(set.folderUid) : null;
  if (folder && (folder.trashed || folder.parentUid !== target.uid)) folder = null;
  folder ??= (await ctx.childMap(target.uid, true)).get(spec.subfolder) ?? null;
  if (!folder || folder.kind !== 'folder') {
    // The set's folder is gone: the whole catalog is void. Reset it so the next
    // run creates the folder and uploads everything again (explicit user action).
    const n = catalog.count(spec.setId);
    catalog.clear(spec.setId);
    backupSets.setFolderUid(spec.setId, null);
    return { ok: true, checked: n, repaired: n, contentMismatches: 0, foreign: 0, message: `The set's Drive folder is missing — ${n} entries reset; the next run uploads everything again.` };
  }
  backupSets.setFolderUid(spec.setId, folder.uid);
  catalog.upsertDir(spec.setId, spec.subfolder, catalog.maxSeenAt(spec.setId), folder.uid);

  let checked = 0;
  let repaired = 0;
  let contentMismatches = 0;
  let foreign = 0;
  const drop: string[] = [];
  const flushDrop = () => {
    if (drop.length) catalog.remove(spec.setId, drop.splice(0));
  };

  // Depth-first over catalog dirs that exist on Drive.
  const stack: { rel: string; uid: string }[] = [{ rel: spec.subfolder, uid: folder.uid }];
  log('Scanning Drive…');
  while (stack.length && !cancelled()) {
    const { rel, uid } = stack.pop()!;
    // The folder and its continuation folders ("· part N") together hold `rel`.
    const remote = new Map<string, RemoteNode>();
    if (await ctx.pruneParts(rel)) repaired++; // a continuation folder deleted on Drive
    for (const u of [uid, ...ctx.partUids(rel)]) for (const [k, v] of await ctx.childMap(u, true)) if (!remote.has(k)) remote.set(k, v);
    const seen = new Set<string>();
    for (const row of catalog.children(spec.setId, rel)) {
      if (cancelled()) break;
      const name = path.posix.basename(row.rel);
      seen.add(name);
      const r = remote.get(name);
      if (row.kind === 'dir') {
        if (r && r.kind === 'folder') {
          if (row.nodeUid !== r.uid) catalog.setNodeUid(spec.setId, row.rel, r.uid);
          stack.push({ rel: row.rel, uid: r.uid });
        } else {
          // Folder gone on Drive: everything below it must be uploaded again.
          catalog.removeTree(spec.setId, row.rel);
          repaired++;
        }
        continue;
      }
      checked++;
      if (!r || r.kind !== 'file' || (r.size !== null && r.size !== row.size)) {
        drop.push(row.rel);
        repaired++;
        continue;
      }
      if (row.nodeUid !== r.uid) catalog.setNodeUid(spec.setId, row.rel, r.uid);
      if (opts.content) {
        const abs = localAbsFor(spec, row.rel);
        const local = abs ? await sha1File(abs).catch(() => null) : null;
        if (local && r.sha1 && local !== r.sha1) {
          contentMismatches++;
          repaired++;
          // Not dropped: size and time still match Drive, so a dropped row would be
          // re-adopted. An impossible mtime forces the next run to compare SHA-1 and
          // write a new revision of this node.
          catalog.upsertFile(spec.setId, row.rel, row.size ?? 0, -1, r.sha1, catalog.maxSeenAt(spec.setId), r.uid);
          log(`  content differs: ${row.rel}`);
        }
      }
      if (drop.length >= 1000) flushDrop();
    }
    for (const [name, n] of remote) if (!seen.has(name) && !(n.kind === 'folder' && ctx.partOwner(n.uid))) foreign++;
    if (cancelled()) break;
  }
  if (cancelled()) return empty('Cancelled');
  flushDrop();
  const message =
    `${checked} checked · ${repaired} to re-upload on next run` +
    (opts.content ? ` · ${contentMismatches} content mismatch(es)` : '') +
    (foreign ? ` · ${foreign} item(s) on Drive not uploaded by this set` : '');
  log(message);
  return { ok: true, checked, repaired, contentMismatches, foreign, message };
}

/** Local path of a catalog rel, if it lies inside one of the set's sources. */
function localAbsFor(spec: RunSpec, rel: string): string | null {
  for (const abs of spec.sourcePaths) {
    const base = relBaseFor(spec.subfolder, abs);
    if (rel === base) return abs;
    if (rel.startsWith(base + '/')) return path.join(abs, rel.slice(base.length + 1));
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Restore test                                                         */
/* ------------------------------------------------------------------ */

export interface RestoreTestResult {
  ok: boolean;
  /** Files downloaded and compared. */
  tested: number;
  /** Downloaded bytes identical to the local file (and to the digest recorded at upload). */
  identical: number;
  /** Downloaded content differs: this is a real problem. */
  mismatched: { rel: string; reason: string }[];
  /** Not comparable: the local file changed or is gone since the backup. */
  skipped: number;
  bytes: number;
  message: string;
}

/**
 * Proves that backups can be restored: downloads a random sample of backed-up
 * files from Drive (decrypting them exactly as a restore would), and compares the
 * bytes with the local file. Read-only on Drive and on the catalog; the download
 * goes to a private temp file that is deleted right away.
 */
export async function restoreTest(
  drive: DriveService,
  spec: RunSpec,
  opts: { files?: number; maxFileBytes?: number; tmpDir?: string; shouldCancel?: () => boolean } = {},
): Promise<RestoreTestResult> {
  const n = Math.min(200, Math.max(1, opts.files ?? 5));
  const maxFileBytes = opts.maxFileBytes ?? 512 * 1024 * 1024;
  const res: RestoreTestResult = { ok: false, tested: 0, identical: 0, mismatched: [], skipped: 0, bytes: 0, message: '' };
  if (!drive.download || !drive.revisions) {
    res.message = 'This build cannot download from Drive.';
    return res;
  }
  const os = await import('node:os');
  const dir = await fsp.mkdtemp(path.join(opts.tmpDir ?? os.tmpdir(), 'pdb-restore-'));
  try {
    for (const row of catalog.sampleFiles(spec.setId, n, maxFileBytes)) {
      if (opts.shouldCancel?.()) break;
      const abs = localAbsFor(spec, row.rel);
      const st = abs ? await fsp.stat(/*turbopackIgnore: true*/ abs).catch(() => null) : null;
      // Only a local file that still matches the catalog can be compared byte for byte.
      if (!st || !st.isFile() || st.size !== row.size || Math.abs(st.mtimeMs - row.mtimeMs) > 2000) {
        res.skipped++;
        continue;
      }
      res.tested++;
      try {
        const revs = await drive.revisions(row.nodeUid);
        const active = revs.find((r) => r.active);
        if (!active) throw new Error('no active revision on Drive');
        const tmp = path.join(dir, 'file');
        const written = await drive.download(active.uid, tmp);
        res.bytes += written;
        const [got, local] = await Promise.all([sha1File(tmp), sha1File(abs!)]);
        await fsp.rm(tmp, { force: true });
        if (got !== local) res.mismatched.push({ rel: row.rel, reason: 'downloaded content differs from the local file' });
        else if (row.sha1 && got !== row.sha1) res.mismatched.push({ rel: row.rel, reason: 'downloaded content differs from what was uploaded' });
        else res.identical++;
      } catch (e) {
        res.mismatched.push({ rel: row.rel, reason: e instanceof Error ? e.message : String(e) });
      }
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
  res.ok = res.tested > 0 && res.mismatched.length === 0;
  res.message =
    res.tested === 0
      ? 'Nothing to test yet (no backed-up file that is still unchanged locally).'
      : res.mismatched.length === 0
        ? `Restore test passed: ${res.identical} of ${res.tested} files downloaded and byte-identical to the originals.`
        : `Restore test FAILED for ${res.mismatched.length} of ${res.tested} files (e.g. “${path.basename(res.mismatched[0].rel)}” — ${res.mismatched[0].reason}).`;
  return res;
}
