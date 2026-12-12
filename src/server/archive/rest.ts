import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { driveErrorCode } from '../proton/types';
import { getDb } from '../db';
import { repoCatalog, lockCatalog, FILE_TYPES, type FileType, type RepoFile } from './catalog';
import { HttpError, type DriveRepo } from './drive-repo';

/**
 * restic's REST backend, protocol v2 (https://restic.readthedocs.io/en/stable/REST_backend.html),
 * served from the catalog and Proton Drive (docs/design/versioned-backup.md §4).
 *
 * Only on 127.0.0.1, random port, random user and password per run; restic gets
 * them through RESTIC_REST_USERNAME / RESTIC_REST_PASSWORD (never in argv).
 */

const V2 = 'application/vnd.x.restic.rest.v2';
/**
 * Pack uploads at once. Two (measured: as fast as the file mode, 5.0 vs 4.9 MB/s
 * on 2 GB; one alone reached 4.0): the SDK admits a second upload while less than
 * 40 MiB are in flight. PDB_PACK_UPLOADS overrides (1–3).
 */
export const packUploads = () => Math.max(1, Math.min(3, Number(process.env.PDB_PACK_UPLOADS) || 2));
const HASH = /^[0-9a-f]{64}$/;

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

export interface AdapterOptions {
  repo: DriveRepo;
  /** "<boot id>:<run id>": recorded with every lock this run creates. */
  owner: string;
  log?: (msg: string) => void;
  /** Within this time after a live lock listing, lists come from the catalog (default 60 s). */
  lockListCacheMs?: number;
  /** Retired packs that are no parity member are deleted when the adapter closes. */
  isStripeMember?: (pack: string) => boolean;
  /** Called for every confirmed pack (parity worker); the spool file is removed after it returns. */
  onPackStored?: (name: string, spoolPath: string, size: number) => Promise<void>;
  /** A condition restic cannot recover from by retrying (session lost): the runner stops it. */
  onFatal?: (code: string) => void;
}

export interface AdapterStats {
  requests: number;
  byRoute: Record<string, number>;
  status: Record<string, number>;
  lastError: string | null;
  /** The adapter answered 507 (Proton storage full). */
  quota: boolean;
  /** At least one request ended in 503 after holding (Proton kept failing). */
  unavailable: boolean;
  /** A repository file is missing and could not be repaired. */
  gone: string[];
  /** Data blocks Proton reported as damaged (marked for repair). */
  damaged?: number;
}

export class RestAdapter {
  readonly username = randomBytes(9).toString('base64url');
  readonly password = randomBytes(24).toString('base64url');
  port = 0;
  readonly stats: AdapterStats = { requests: 0, byRoute: {}, status: {}, lastError: null, quota: false, unavailable: false, gone: [] };
  private server: http.Server | null = null;
  private readonly packSlot = semaphore(packUploads());
  private readonly smallSlot = semaphore(1);
  private readonly mutex = new Map<string, Promise<unknown>>();
  private readonly inflight = new Map<string, AbortController>();
  private lockListAt = 0;
  private readonly closing = new AbortController();
  /** Data blocks found damaged in this session (answered 404 from then on). */
  private readonly damagedNow = new Set<string>();
  private readonly expectedAuth: Buffer;

  constructor(private readonly o: AdapterOptions) {
    this.expectedAuth = Buffer.from(`Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`);
  }

  get url() {
    return `rest:http://127.0.0.1:${this.port}/`;
  }

  /** Environment for restic (credentials never appear in argv). */
  env(): Record<string, string> {
    return { RESTIC_REPOSITORY: this.url, RESTIC_REST_USERNAME: this.username, RESTIC_REST_PASSWORD: this.password };
  }

  private get setId() {
    return this.o.repo.setId;
  }

  private log(m: string) {
    this.o.log?.(m);
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.server.keepAliveTimeout = 120_000;
    this.server.requestTimeout = 0; // uploads of large packs over slow links
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.closing.abort();
    for (const c of this.inflight.values()) c.abort();
    const s = this.server;
    this.server = null;
    if (s) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
  }

  /** Delete retired packs that no parity group needs (no protection, or never a member). */
  async flushRetired(): Promise<number> {
    const retired = repoCatalog.byState(this.setId, 'retired').filter((f) => f.type === 'data' && !this.o.isStripeMember?.(f.name));
    if (!retired.length) return 0;
    const uids = retired.map((f) => f.nodeUid).filter((u): u is string => !!u);
    await this.o.repo.trashAndDelete(uids);
    const db = getDb();
    db.exec('BEGIN');
    try {
      for (const f of retired) repoCatalog.remove(this.setId, f.type, f.name);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return retired.length;
  }

  /** Serialise requests for the same file (POST, DELETE, repeated POST). */
  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.mutex.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chain = prev.then(() => mine);
    this.mutex.set(key, chain);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.mutex.get(key) === chain) this.mutex.delete(key);
    }
  }

  private authorised(req: http.IncomingMessage): boolean {
    const got = Buffer.from(req.headers.authorization ?? '');
    return got.length === this.expectedAuth.length && timingSafeEqual(got, this.expectedAuth);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    this.stats.requests++;
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    const route = `${method} ${parts[0] ?? '/'}${parts.length > 1 ? '/:name' : parts[0] && parts[0] !== 'config' ? '/' : ''}`;
    this.stats.byRoute[route] = (this.stats.byRoute[route] ?? 0) + 1;
    const send = (status: number, body?: string | Buffer, headers: Record<string, string | number> = {}) => {
      this.stats.status[status] = (this.stats.status[status] ?? 0) + 1;
      if (res.headersSent) return void res.end();
      res.writeHead(status, { 'Content-Length': body ? Buffer.byteLength(body) : 0, ...headers });
      res.end(body);
    };
    try {
      if (!this.authorised(req)) {
        req.resume();
        return send(401, undefined, { 'WWW-Authenticate': 'Basic realm="restic"' });
      }
      if (parts.length === 0) {
        if (method === 'POST' && url.searchParams.get('create') === 'true') {
          req.resume();
          await this.o.repo.open(true);
          return send(200);
        }
        req.resume();
        return send(405);
      }
      const type = parts[0] as FileType;
      if (!FILE_TYPES.includes(type)) {
        req.resume();
        return send(404);
      }
      if (type === 'config') {
        if (parts.length !== 1) return (req.resume(), send(404));
        return await this.file(req, res, send, 'config', 'config');
      }
      if (parts.length === 1) {
        req.resume();
        if (method !== 'GET') return send(405);
        return await this.list(req, type, send);
      }
      const name = parts[1];
      if (parts.length !== 2 || !HASH.test(name)) {
        req.resume();
        return send(404);
      }
      return await this.file(req, res, send, type, name);
    } catch (e) {
      const he = e instanceof HttpError ? e : null;
      const code = driveErrorCode(e);
      const status = he?.status ?? (code === 'QUOTA' ? 507 : code === 'UNAUTHENTICATED' || code === 'RATE_LIMITED' || code === 'NETWORK' || code === 'SERVER' ? 503 : 500);
      if (status === 507) this.stats.quota = true;
      if (code === 'UNAUTHENTICATED' || code === 'ACCOUNT_MISMATCH') this.o.onFatal?.(code);
      if (status === 503) this.stats.unavailable = true;
      if (he?.code === 'GONE') this.stats.gone.push(he.message);
      this.stats.lastError = `${code ?? he?.code ?? ''} ${(e as Error).message}`.trim().slice(0, 300);
      this.log(`${method} ${url.pathname.slice(0, 24)}: ${status} ${this.stats.lastError}`);
      req.resume();
      if (res.headersSent) res.destroy();
      else send(status, (e as Error).message.slice(0, 200));
    }
  }

  private async list(req: http.IncomingMessage, type: FileType, send: (s: number, b?: string, h?: Record<string, string | number>) => void) {
    let files: { name: string; size: number }[];
    if (type === 'locks' && Date.now() - this.lockListAt > (this.o.lockListCacheMs ?? 60_000)) {
      files = await this.liveLocks();
      this.lockListAt = Date.now();
    } else {
      files = repoCatalog.list(this.setId, type).map((f) => ({ name: f.name, size: f.size }));
    }
    const v2 = (req.headers.accept ?? '').includes(V2);
    const body = JSON.stringify(v2 ? files : files.map((f) => f.name));
    send(200, body, { 'Content-Type': v2 ? V2 : 'application/vnd.x.restic.rest.v1' });
  }

  /** Locks come live from Drive, so a lock of another installation is visible. */
  private async liveLocks(): Promise<{ name: string; size: number }[]> {
    const live = await this.o.repo.listLive('locks');
    const known = new Map(repoCatalog.list(this.setId, 'locks').map((f) => [f.name, f]));
    const out: { name: string; size: number }[] = [];
    const parent = live.length ? live[0].parentUid : null;
    for (const n of live) {
      if (!n.name || !HASH.test(n.name)) continue;
      out.push({ name: n.name, size: n.size ?? 0 });
      if (!known.has(n.name)) repoCatalog.put(this.setId, { type: 'locks', name: n.name, size: n.size ?? 0, nodeUid: n.uid, parentUid: parent });
      known.delete(n.name);
    }
    // Catalogued locks that are gone from Drive were removed elsewhere.
    for (const f of known.values()) {
      repoCatalog.remove(this.setId, 'locks', f.name);
      lockCatalog.remove(this.setId, f.name);
    }
    return out;
  }

  private async file(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    send: (s: number, b?: string | Buffer, h?: Record<string, string | number>) => void,
    type: FileType,
    name: string,
  ) {
    const method = req.method ?? 'GET';
    const key = `${type}/${name}`;
    if (method === 'HEAD') {
      req.resume();
      const f = repoCatalog.get(this.setId, type, name);
      if (!f || f.state === 'retired' || f.state === 'gone') return send(404);
      this.stats.status[200] = (this.stats.status[200] ?? 0) + 1;
      res.writeHead(200, { 'Content-Length': f.size });
      return void res.end();
    }
    if (method === 'GET') {
      req.resume();
      const f = repoCatalog.get(this.setId, type, name);
      if (!f || f.state === 'retired' || f.state === 'gone') return send(404);
      return await this.get(req, res, send, f);
    }
    if (method === 'POST') return await this.locked(key, () => this.post(req, send, type, name));
    if (method === 'DELETE') {
      req.resume();
      this.inflight.get(key)?.abort(); // DELETE aborts a running upload of the same name
      return await this.locked(key, () => this.remove(send, type, name));
    }
    req.resume();
    send(405);
  }

  private async get(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    send: (s: number, b?: string | Buffer, h?: Record<string, string | number>) => void,
    f: RepoFile,
  ) {
    // Found damaged earlier in this session: restic's retries get the answer at once
    // instead of downloading the block again.
    if (f.type === 'data' && this.damagedNow.has(f.name)) return send(404);
    try {
      return await this.getInner(req, res, send, f);
    } catch (e) {
      // Proton says the block is damaged (integrity, decryption): retrying for 15
      // minutes cannot help. Mark it for repair (read again, then rebuild) and let
      // restic see it as unreadable now.
      // From Proton (DriveError) or from the adapter's own check (size, SHA-256 of the name).
      const code = driveErrorCode(e) ?? (e instanceof HttpError ? e.code : null);
      // A request restic gave up on (or the adapter closing) may end in a short read:
      // never a sign of damage.
      const aborted = this.closing.signal.aborted || res.destroyed; // (req.destroyed is true for any fully read GET)
      if (f.type === 'data' && !aborted && (code === 'INTEGRITY' || code === 'DECRYPTION')) {
        this.damagedNow.add(f.name);
        repoCatalog.setState(this.setId, 'data', f.name, 'check');
        this.stats.damaged = (this.stats.damaged ?? 0) + 1;
        throw new HttpError(404, `data/${f.name}: damaged on Drive`, code);
      }
      throw e;
    }
  }

  private async getInner(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    send: (s: number, b?: string | Buffer, h?: Record<string, string | number>) => void,
    f: RepoFile,
  ) {
    // Aborted when restic closes the connection (Stop, timeout) or the adapter closes:
    // a whole-block download must then give its SDK download slot back.
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    const signal = AbortSignal.any([this.closing.signal, gone.signal]);
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (f.type !== 'data') {
      let buf = await this.o.repo.readSmall(f, signal);
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), f.size - 1) : f.size - 1;
        buf = buf.subarray(start, end + 1);
        return send(206, buf, { 'Content-Range': `bytes ${start}-${end}/${f.size}` });
      }
      return send(200, buf);
    }
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), f.size - 1) : f.size - 1;
      if (start >= f.size || end < start) return send(416, undefined, { 'Content-Range': `bytes */${f.size}` });
      // A range from 0 to the end is a whole pack: verified download instead.
      if (!(start === 0 && end === f.size - 1)) {
        const buf = await this.o.repo.readRange(f, start, end - start + 1, signal);
        return send(206, buf, { 'Content-Range': `bytes ${start}-${end}/${f.size}` });
      }
    }
    // Whole pack: downloadToStream (block hashes + manifest checked by the SDK).
    let headers = false;
    await this.o.repo.downloadWhole(
      f,
      async (chunk) => {
        if (!headers) {
          res.writeHead(range ? 206 : 200, { 'Content-Length': f.size, ...(range && { 'Content-Range': `bytes 0-${f.size - 1}/${f.size}` }) });
          headers = true;
          this.stats.status[range ? 206 : 200] = (this.stats.status[range ? 206 : 200] ?? 0) + 1;
        }
        if (signal.aborted) throw new Error('client closed the connection');
        if (!res.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            const done = () => {
              res.off('close', closed);
              resolve();
            };
            const closed = () => {
              res.off('drain', done);
              reject(new Error('client closed the connection'));
            };
            res.once('drain', done);
            res.once('close', closed);
          });
        }
      },
      signal,
    );
    if (!headers) send(200);
    else res.end();
  }

  private async post(req: http.IncomingMessage, send: (s: number, b?: string, h?: Record<string, string | number>) => void, type: FileType, name: string) {
    const existing = repoCatalog.get(this.setId, type, name);
    // A pack that is on Drive but not yet in a parity group (its first POST failed
    // after the upload): take the body again for the parity sum, skip the upload.
    const needsParity = !!existing && existing.state !== 'gone' && type === 'data' && !!this.o.onPackStored && !this.o.isStripeMember?.(name);
    if (existing && existing.state !== 'gone' && !needsParity) {
      // Sent again after a finished upload: nothing to do. A retired pack that
      // restic writes again becomes live again (same content, same name).
      req.resume();
      await new Promise((r) => req.on('end', r));
      if (existing.state === 'retired') repoCatalog.setState(this.setId, type, name, 'ok');
      return send(200);
    }
    const spoolDir = this.o.repo.dirs.spool;
    fs.mkdirSync(/*turbopackIgnore: true*/ spoolDir, { recursive: true });
    const spool = path.join(/*turbopackIgnore: true*/ spoolDir, `${type}-${name}-${randomBytes(4).toString('hex')}`);
    const ctrl = new AbortController();
    const key = `${type}/${name}`;
    this.inflight.set(key, ctrl);
    let keep = false;
    try {
      const hash = createHash('sha256');
      const sha1 = createHash('sha1'); // for the SDK's upload check (expectedSha1)
      let size = 0;
      const fh = await fs.promises.open(/*turbopackIgnore: true*/ spool, 'w', 0o600);
      try {
        for await (const chunk of req as AsyncIterable<Buffer>) {
          hash.update(chunk);
          sha1.update(chunk);
          size += chunk.length;
          await fh.write(chunk);
        }
      } finally {
        await fh.close();
      }
      const declared = Number(req.headers['content-length'] ?? size);
      if (declared !== size) return send(400, 'incomplete body');
      if (type !== 'config' && hash.digest('hex') !== name) return send(400, 'content does not match its name');
      if (ctrl.signal.aborted) return send(500, 'deleted during upload');
      if (needsParity) {
        if (existing!.state === 'retired') repoCatalog.setState(this.setId, type, name, 'ok');
      } else {
        const slot = type === 'data' ? this.packSlot : this.smallSlot;
        await slot(async () => {
          await this.o.repo.upload(type, name, spool, size, AbortSignal.any([ctrl.signal, this.closing.signal]), sha1.digest('hex'));
        });
      }
      if (type === 'locks') lockCatalog.record(this.setId, name, this.o.owner);
      if (type === 'data') {
        if (this.o.onPackStored) await this.o.onPackStored(name, spool, size);
      } else {
        // A copy under parity/meta/ protects config, key files and versions (§9).
        if (type === 'config' || type === 'keys' || type === 'snapshots') {
          await this.o.repo.copyToMeta(type, name, spool).catch((e) => this.log(`meta copy deferred: ${(e as Error).message}`));
        }
        this.o.repo.keepMeta(type, name, spool);
        keep = true;
      }
      send(200);
    } finally {
      this.inflight.delete(key);
      if (!keep) fs.rmSync(/*turbopackIgnore: true*/ spool, { force: true });
    }
  }

  private async remove(send: (s: number) => void, type: FileType, name: string) {
    const f = repoCatalog.get(this.setId, type, name);
    if (!f || f.state === 'retired' || f.state === 'gone') return send(404);
    if (type === 'data') {
      // No Proton request: the pack stays on Drive for its parity group (§4, §9).
      repoCatalog.setState(this.setId, type, name, 'retired');
      return send(200);
    }
    // The copy under parity/meta/ first: Drive never keeps a copy of a version restic
    // deleted (a cold start would put it back). If that fails, so does this DELETE,
    // and the version stays whole (file and copy) until restic deletes it again.
    if (type === 'snapshots') await this.o.repo.dropMetaCopy(type, name);
    if (f.nodeUid) await this.o.repo.trashAndDelete([f.nodeUid]);
    repoCatalog.remove(this.setId, type, name);
    if (type === 'locks') lockCatalog.remove(this.setId, name);
    this.o.repo.dropMeta(type, name);
    send(200);
  }
}
