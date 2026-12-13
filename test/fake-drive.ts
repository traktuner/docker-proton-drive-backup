import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { DriveError, type DriveErrorCode, type DriveService, type LocalFile, type RemoteNode, type UploadOptions, type UploadResult } from '@/server/proton/types';

/**
 * In-memory Proton Drive implementing the app's DriveService contract, with the
 * semantics the engine relies on (name conflicts with existingUid, revisions,
 * trash) plus fault injection and request counters. Uploads really read the local
 * file, so "bytes read" and SHA-1 are measured, not assumed.
 */
interface FNode {
  uid: string;
  parentUid: string | null;
  name: string;
  kind: 'file' | 'folder';
  revisions: { uid: string; sha1: string; size: number; mtimeMs: number; content: Buffer }[];
  trashed: boolean;
}

export type Op =
  | 'root'
  | 'getNode'
  | 'getNodes'
  | 'children'
  | 'createFolder'
  | 'uploadNew'
  | 'uploadRevision'
  | 'trash'
  | 'rename'
  | 'deleteNodes'
  | 'restoreNodes'
  | 'moveNodes'
  | 'copyNodes'
  | 'readRange'
  | 'downloadNode'
  | 'folderSize';

export class FakeDrive implements DriveService {
  nodes = new Map<string, FNode>();
  rootUid = 'root';
  calls: Record<Op, number> = {
    root: 0,
    getNode: 0,
    getNodes: 0,
    children: 0,
    createFolder: 0,
    uploadNew: 0,
    uploadRevision: 0,
    trash: 0,
    rename: 0,
    deleteNodes: 0,
    restoreNodes: 0,
    moveNodes: 0,
    copyNodes: 0,
    readRange: 0,
    downloadNode: 0,
    folderSize: 0,
  };
  /** Every call since the last reset(), in order (request counter for "0 requests" assertions). */
  get totalCalls() {
    let n = 0;
    for (const v of Object.values(this.calls)) n += v;
    return n;
  }
  /** Change listeners (the runtime's event subscription): called with the parent folder uid. */
  changeListeners = new Set<(folderUid: string) => void>();
  private changed(folderUid: string | null) {
    if (folderUid) for (const cb of this.changeListeners) cb(folderUid);
  }
  bytesRead = 0;
  /** Fail the next N calls of an op with a code (consumed in order). */
  faults: { op: Op; code: DriveErrorCode; times: number; afterCommit?: boolean; match?: (name: string) => boolean }[] = [];
  /** Proton's per-folder item limit (error 200300 → FOLDER_FULL); Infinity = off. */
  maxChildren = Infinity;
  /** Latency of a folder listing (real listings take seconds for big folders). */
  listDelayMs = 0;
  /** Latency of an upload after the file was read (aborts with the upload's signal). */
  uploadDelayMs = 0;
  /** Account storage (trashed files count, like Proton); QUOTA when exceeded. */
  quotaBytes = Infinity;
  get usedBytes() {
    let n = 0;
    for (const x of this.nodes.values()) for (const r of x.revisions) n += r.size;
    return n;
  }

  private full(parentUid: string) {
    let n = 0;
    for (const x of this.nodes.values()) if (x.parentUid === parentUid && !x.trashed) n++;
    if (n >= this.maxChildren) throw new DriveError('FOLDER_FULL', 'Folder limit reached');
  }

  constructor() {
    this.nodes.set(this.rootUid, { uid: this.rootUid, parentUid: null, name: 'my-files', kind: 'folder', revisions: [], trashed: false });
  }

  reset() {
    for (const k of Object.keys(this.calls) as Op[]) this.calls[k] = 0;
    this.bytesRead = 0;
    this.bytesDownloaded = 0;
  }

  get revisionCount() {
    let n = 0;
    for (const x of this.nodes.values()) n += x.revisions.length;
    return n;
  }

  /** When a (simulated) 429 last happened — the runtime reports Proton's real ones. */
  last429At = 0;
  rateLimitedAt() {
    return this.last429At;
  }

  /** Simulated network outage start (the runtime's requests wait meanwhile); 0 = online. */
  offlineAt = 0;
  offlineSince() {
    return this.offlineAt;
  }

  /** Uploads running right now, and the most at once since the last resetInflight(). */
  uploadsInFlight = 0;
  maxUploadsInFlight = 0;
  /** Called when an upload starts (after the count went up): tests simulate 429s etc. here. */
  onUploadStart?: (inFlight: number) => void;
  private uploadStarted() {
    this.uploadsInFlight++;
    this.maxUploadsInFlight = Math.max(this.maxUploadsInFlight, this.uploadsInFlight);
    this.onUploadStart?.(this.uploadsInFlight);
  }

  private fault(op: Op, name = '', afterCommit = false) {
    const f = this.faults.find((x) => x.op === op && !!x.afterCommit === afterCommit && (!x.match || x.match(name)));
    if (!f) return;
    if (--f.times <= 0) this.faults.splice(this.faults.indexOf(f), 1);
    if (f.code === 'RATE_LIMITED') this.last429At = Date.now();
    throw new DriveError(f.code, `injected ${f.code} on ${op}`);
  }

  async revisions(uid: string) {
    const n = this.nodes.get(uid);
    if (!n || n.kind !== 'file') throw new DriveError('NOT_FOUND', 'file not found');
    return n.revisions
      .map((r, i) => ({ uid: r.uid, active: i === n.revisions.length - 1, size: r.size, sha1: r.sha1, created: i }))
      .reverse();
  }

  /** Writes the stored bytes of a revision ("decrypted download"); `corrupt` flips a byte for tests. */
  corrupt = new Set<string>();
  async download(revisionUid: string, destPath: string) {
    for (const n of this.nodes.values()) {
      const r = n.revisions.find((x) => x.uid === revisionUid);
      if (!r) continue;
      const buf = Buffer.from(r.content);
      if (this.corrupt.has(n.name) && buf.length) buf[0] ^= 0xff;
      (await import('node:fs')).writeFileSync(destPath, buf);
      return buf.length;
    }
    throw new DriveError('NOT_FOUND', 'revision not found');
  }

  private view(n: FNode): RemoteNode {
    const rev = n.revisions[n.revisions.length - 1];
    return {
      uid: n.uid,
      parentUid: n.parentUid,
      name: n.name,
      kind: n.kind,
      size: n.kind === 'file' ? (rev?.size ?? null) : null,
      mtimeMs: n.kind === 'file' ? (rev?.mtimeMs ?? null) : null,
      sha1: n.kind === 'file' ? (rev?.sha1 ?? null) : null,
      mediaType: null,
      trashed: n.trashed,
    };
  }

  childNamed(parentUid: string, name: string): FNode | undefined {
    for (const n of this.nodes.values()) if (n.parentUid === parentUid && n.name === name && !n.trashed) return n;
    return undefined;
  }

  /** Test helper: path ("a/b/c") → node, below root. */
  at(path: string): FNode | undefined {
    let cur = this.nodes.get(this.rootUid)!;
    for (const seg of path.split('/').filter(Boolean)) {
      const next = this.childNamed(cur.uid, seg);
      if (!next) return undefined;
      cur = next;
    }
    return cur;
  }

  /** Test helper: create a folder chain / a file with content directly ("remote" state). */
  mkdirp(path: string): FNode {
    let cur = this.nodes.get(this.rootUid)!;
    for (const seg of path.split('/').filter(Boolean)) {
      cur = this.childNamed(cur.uid, seg) ?? this.add(cur.uid, seg, 'folder');
    }
    return cur;
  }

  putFile(path: string, content: Buffer | string, mtimeMs = Date.now()): FNode {
    const parts = path.split('/');
    const name = parts.pop()!;
    const parent = this.mkdirp(parts.join('/'));
    const buf = Buffer.from(content);
    const node = this.childNamed(parent.uid, name) ?? this.add(parent.uid, name, 'file');
    node.revisions.push({ uid: randomUUID(), sha1: createHash('sha1').update(buf).digest('hex'), size: buf.length, mtimeMs, content: buf });
    return node;
  }

  private add(parentUid: string, name: string, kind: 'file' | 'folder'): FNode {
    const n: FNode = { uid: randomUUID(), parentUid, name, kind, revisions: [], trashed: false };
    this.nodes.set(n.uid, n);
    return n;
  }

  async root() {
    this.calls.root++;
    this.fault('root');
    return this.view(this.nodes.get(this.rootUid)!);
  }

  async getNode(uid: string) {
    this.calls.getNode++;
    this.fault('getNode');
    const n = this.nodes.get(uid);
    return n ? this.view(n) : null;
  }

  /** Batched read (the runtime reads 30 per request): uid → node, null = Drive says it does not exist. */
  async getNodes(uids: string[]) {
    this.calls.getNodes++;
    this.fault('getNodes');
    const out = new Map<string, RemoteNode | null>();
    for (const uid of uids) {
      if (this.hideFromGetNodes.has(uid)) continue; // neither node nor "missing": unknown
      const n = this.nodes.get(uid);
      out.set(uid, n ? this.view(n) : null);
    }
    this.afterGetNodes?.(uids);
    return out;
  }
  /** uids getNodes answers neither with a node nor as missing. */
  hideFromGetNodes = new Set<string>();
  /** Runs after each getNodes (tests change Drive between the read and the trash here). */
  afterGetNodes?: (uids: string[]) => void;

  async *children(folderUid: string) {
    this.calls.children++;
    this.fault('children');
    const p = this.nodes.get(folderUid);
    if (!p || p.kind !== 'folder') throw new DriveError('NOT_FOUND', 'folder not found');
    if (this.listDelayMs) await new Promise((r) => setTimeout(r, this.listDelayMs));
    for (const n of [...this.nodes.values()]) if (n.parentUid === folderUid && !n.trashed) yield this.view(n);
  }

  async createFolder(parentUid: string, name: string) {
    this.calls.createFolder++;
    this.fault('createFolder', name);
    const p = this.nodes.get(parentUid);
    if (!p || p.trashed) throw new DriveError('NOT_FOUND', 'parent not found');
    const ex = this.childNamed(parentUid, name);
    if (ex) {
      if (ex.kind === 'folder') return { ...this.view(ex), created: false };
      throw new DriveError('NAME_CONFLICT', 'exists', { existingUid: ex.uid });
    }
    this.full(parentUid);
    return { ...this.view(this.add(parentUid, name, 'folder')), created: true };
  }

  private async read(file: LocalFile, o: UploadOptions) {
    const buf = fs.readFileSync(file.abs);
    this.bytesRead += buf.length;
    if (o.throttle) await o.throttle(buf.length);
    o.onProgress?.(buf.length);
    if (buf.length !== file.size) throw new DriveError('INTEGRITY', 'size changed during upload');
    if (o.expectedSha1 && createHash('sha1').update(buf).digest('hex') !== o.expectedSha1) throw new DriveError('INTEGRITY', 'content does not match the expected SHA-1');
    this.sha1Pinned += o.expectedSha1 ? 1 : 0;
    return buf;
  }

  async uploadNew(parentUid: string, name: string, file: LocalFile, o: UploadOptions): Promise<UploadResult> {
    this.calls.uploadNew++;
    this.fault('uploadNew', name);
    const p = this.nodes.get(parentUid);
    if (!p || p.trashed) throw new DriveError('NOT_FOUND', 'parent not found');
    const ex = this.childNamed(parentUid, name);
    if (ex) throw new DriveError('NAME_CONFLICT', 'exists', { existingUid: ex.uid });
    this.full(parentUid);
    const buf = await this.read(file, o);
    this.uploadStarted();
    try {
      if (this.uploadDelayMs) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, this.uploadDelayMs);
          o.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DriveError('CANCELLED', 'aborted'));
          });
        });
      }
    } finally {
      this.uploadsInFlight--;
    }
    if (o.signal?.aborted) throw new DriveError('CANCELLED', 'aborted');
    if (this.usedBytes + buf.length > this.quotaBytes) throw new DriveError('QUOTA', 'Storage full');
    const n = this.add(parentUid, name, 'file');
    const sha1 = createHash('sha1').update(buf).digest('hex');
    const rev = { uid: randomUUID(), sha1, size: buf.length, mtimeMs: Math.round(file.mtimeMs), content: buf };
    n.revisions.push(rev);
    this.fault('uploadNew', name, true); // "Drive confirmed, then the client died"
    return { nodeUid: n.uid, revisionUid: rev.uid, sha1 };
  }

  async uploadRevision(nodeUid: string, file: LocalFile, o: UploadOptions): Promise<UploadResult> {
    this.calls.uploadRevision++;
    const n = this.nodes.get(nodeUid);
    this.fault('uploadRevision', n?.name ?? '');
    if (!n || n.trashed) throw new DriveError('NOT_FOUND', 'node not found');
    const buf = await this.read(file, o);
    const sha1 = createHash('sha1').update(buf).digest('hex');
    const rev = { uid: randomUUID(), sha1, size: buf.length, mtimeMs: Math.round(file.mtimeMs), content: buf };
    n.revisions.push(rev);
    this.fault('uploadRevision', n.name, true);
    return { nodeUid, revisionUid: rev.uid, sha1 };
  }

  async trash(uids: string[]) {
    this.calls.trash++;
    this.fault('trash');
    return uids.map((uid) => {
      const n = this.nodes.get(uid);
      if (!n) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' as const };
      n.trashed = true;
      this.changed(n.parentUid);
      return { uid, ok: true };
    });
  }

  async downloadRevision(revisionUid: string, write: (chunk: Uint8Array) => Promise<void>) {
    for (const n of this.nodes.values()) {
      const r = n.revisions.find((x) => x.uid === revisionUid);
      if (!r) continue;
      await write(new Uint8Array(r.content));
      return r.content.length;
    }
    throw new DriveError('NOT_FOUND', 'revision not found');
  }

  /** The revision becomes the active (last) one again. */
  async restoreRevision(revisionUid: string) {
    for (const n of this.nodes.values()) {
      const i = n.revisions.findIndex((x) => x.uid === revisionUid);
      if (i < 0) continue;
      const [r] = n.revisions.splice(i, 1);
      n.revisions.push(r);
      return;
    }
    throw new DriveError('NOT_FOUND', 'revision not found');
  }

  /** Everything below a folder, trashed items included (like Proton's getFolderSize). */
  async folderSize(uid: string) {
    this.calls.folderSize++;
    if (!this.nodes.get(uid)) throw new DriveError('NOT_FOUND', 'folder not found');
    let size = 0;
    const ids = this.descendants(uid);
    for (const d of ids) {
      const n = this.nodes.get(d)!;
      size += n.revisions.reduce((a, r) => a + r.size, 0);
    }
    return { size, descendants: ids.length };
  }

  /** Permanent deletion: only for trashed nodes (like Proton). */
  async deleteNodes(uids: string[]) {
    this.calls.deleteNodes++;
    this.fault('deleteNodes');
    return uids.map((uid) => {
      const n = this.nodes.get(uid);
      if (!n) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' as const };
      if (!n.trashed) return { uid, ok: false, error: 'not in trash', code: 'UNKNOWN' as const };
      for (const d of this.descendants(uid)) this.nodes.delete(d);
      this.nodes.delete(uid);
      return { uid, ok: true };
    });
  }

  async restoreNodes(uids: string[]) {
    this.calls.restoreNodes++;
    this.fault('restoreNodes');
    return uids.map((uid) => {
      const n = this.nodes.get(uid);
      if (!n) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' as const };
      n.trashed = false;
      this.changed(n.parentUid);
      return { uid, ok: true };
    });
  }

  async moveNodes(uids: string[], parentUid: string) {
    this.calls.moveNodes++;
    this.fault('moveNodes');
    return uids.map((uid) => {
      const n = this.nodes.get(uid);
      if (!n) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' as const };
      if (this.childNamed(parentUid, n.name)) return { uid, ok: false, error: 'exists', code: 'NAME_CONFLICT' as const };
      const from = n.parentUid;
      n.parentUid = parentUid;
      this.changed(from);
      this.changed(parentUid);
      return { uid, ok: true };
    });
  }

  async copyNodes(items: { uid: string; name?: string }[], parentUid: string) {
    this.calls.copyNodes++;
    this.fault('copyNodes');
    const copy = (src: FNode, parent: string, name: string): FNode => {
      const n: FNode = { uid: randomUUID(), parentUid: parent, name, kind: src.kind, revisions: src.revisions.slice(-1).map((r) => ({ ...r, uid: randomUUID() })), trashed: false };
      this.nodes.set(n.uid, n);
      for (const c of [...this.nodes.values()]) if (c.parentUid === src.uid && !c.trashed) copy(c, n.uid, c.name);
      return n;
    };
    return items.map(({ uid, name }) => {
      const src = this.nodes.get(uid);
      if (!src) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' as const };
      const target = name ?? src.name;
      if (this.childNamed(parentUid, target)) return { uid, ok: false, error: 'exists', code: 'NAME_CONFLICT' as const };
      const n = copy(src, parentUid, target);
      this.changed(parentUid);
      return { uid, ok: true, newUid: n.uid };
    });
  }

  private descendants(uid: string): string[] {
    const out: string[] = [];
    for (const n of this.nodes.values()) if (n.parentUid === uid) out.push(n.uid, ...this.descendants(n.uid));
    return out;
  }

  private content(uid: string): Buffer {
    const n = this.nodes.get(uid);
    if (!n || n.kind !== 'file' || !n.revisions.length) throw new DriveError('NOT_FOUND', 'file not found');
    const buf = Buffer.from(n.revisions[n.revisions.length - 1].content);
    if (this.corrupt.has(n.name) && buf.length) buf[0] ^= 0xff;
    return buf;
  }

  /** Uploads that carried an expected SHA-1. */
  sha1Pinned = 0;
  /** Bytes read through readRange/downloadNode (download volume). */
  bytesDownloaded = 0;

  async readRange(uid: string, offset: number, length: number) {
    this.calls.readRange++;
    this.fault('readRange', this.nodes.get(uid)?.name ?? '');
    const out = this.content(uid).subarray(offset, offset + length);
    this.bytesDownloaded += out.length;
    return new Uint8Array(out);
  }

  async downloadNode(uid: string, write: (chunk: Uint8Array) => Promise<void>) {
    this.calls.downloadNode++;
    this.fault('downloadNode', this.nodes.get(uid)?.name ?? '');
    const buf = this.content(uid);
    for (let i = 0; i < buf.length; i += 4 << 20) await write(new Uint8Array(buf.subarray(i, i + (4 << 20))));
    this.bytesDownloaded += buf.length;
    return buf.length;
  }

  async rename(uid: string, newName: string) {
    this.calls.rename++;
    const n = this.nodes.get(uid);
    if (!n) throw new DriveError('NOT_FOUND', 'not found');
    n.name = newName;
    this.changed(n.parentUid);
    return this.view(n);
  }
}
