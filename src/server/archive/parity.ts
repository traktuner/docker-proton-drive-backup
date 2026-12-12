import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getDb, stmt, tx } from '../db';
import { driveErrorCode } from '../proton/types';
import { repoCatalog, type RepoFile } from './catalog';
import { archiveSets, type Protection } from './sets';
import { setDirs } from './paths';
import { coef, rebuildPlan, FIELD, MATRIX, WORKER_SOURCE } from './rs';
import type { DriveRepo } from './drive-repo';

/**
 * Parity over packs ("extra protection", docs/design/versioned-backup.md §9).
 *
 * Groups ("stripes") of k = 16 packs with m = 2 (Standard) or 4 (High) parity
 * rows, one open group per size class. A pack joins the running sums only after
 * Proton confirmed its upload, read from the spool. Running sums live in
 * /data/archive/<set>/parity/<group>.n<count>.r<row>: a new pack writes the files
 * for count + 1, then the DB switches, then the old files go — a crash leaves the
 * files that match the DB. At the end of a run every changed group is uploaded as
 * a new generation (parity files with a header + a manifest); the DB switches;
 * only then is the previous generation deleted.
 */

export const K = 16;
export const mFor = (p: Protection) => (p === 'high' ? 4 : p === 'standard' ? 2 : 0);
export const sizeClass = (n: number) => (n <= 8 << 20 ? 0 : n <= 32 << 20 ? 1 : 2);

const MAGIC = Buffer.from('PDBPAR\0\x01', 'latin1');

interface GenRef {
  gen: number;
  members: number;
  length: number;
  parity: { row: number; uid: string; name: string; sha256: string }[];
  manifest: { uid: string; name: string } | null;
}
interface GenState {
  cur: GenRef | null;
  /** Uploaded files of a generation that is not switched to yet (crash between upload and switch). */
  pending: string[];
  /** Files of a replaced generation not deleted yet. */
  old: string[];
}

export interface Stripe {
  groupId: string;
  sizeClass: number;
  k: number;
  m: number;
  members: number;
  length: number;
  generation: number;
  gen: GenState;
  state: 'open' | 'full' | 'sealed' | 'moving' | 'dissolved';
}
export interface Member {
  slot: number;
  pack: string;
  length: number;
}

const parseGen = (raw: string): GenState => {
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) return { cur: null, pending: [], old: [] };
    return { cur: v.cur ?? null, pending: v.pending ?? [], old: v.old ?? [] };
  } catch {
    return { cur: null, pending: [], old: [] };
  }
};

interface StripeRow {
  group_id: string;
  size_class: number;
  k: number;
  m: number;
  members: number;
  length: number;
  generation: number;
  gen_uids: string;
  state: Stripe['state'];
}
const toStripe = (r: StripeRow): Stripe => ({
  groupId: r.group_id,
  sizeClass: r.size_class,
  k: r.k,
  m: r.m,
  members: r.members,
  length: r.length,
  generation: r.generation,
  gen: parseGen(r.gen_uids),
  state: r.state,
});

export const stripes = {
  all(setId: string): Stripe[] {
    return (stmt(`SELECT * FROM archive_stripes WHERE set_id = ? AND state <> 'dissolved' ORDER BY created_at`).all(setId) as unknown as StripeRow[]).map(toStripe);
  },
  get(setId: string, groupId: string): Stripe | null {
    const r = stmt('SELECT * FROM archive_stripes WHERE set_id = ? AND group_id = ?').get(setId, groupId) as StripeRow | undefined;
    return r ? toStripe(r) : null;
  },
  open(setId: string, cls: number, m: number): Stripe | null {
    const r = stmt(`SELECT * FROM archive_stripes WHERE set_id = ? AND size_class = ? AND m = ? AND state = 'open' ORDER BY created_at LIMIT 1`).get(setId, cls, m) as StripeRow | undefined;
    return r ? toStripe(r) : null;
  },
  create(setId: string, cls: number, m: number, groupId = randomBytes(16).toString('hex')): Stripe {
    stmt(`INSERT INTO archive_stripes (set_id, group_id, size_class, k, m, members, length, generation, gen_uids, sealed, state, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, '{}', 0, 'open', ?)`).run(
      setId,
      groupId,
      cls,
      K,
      m,
      Date.now(),
    );
    return stripes.get(setId, groupId)!;
  },
  members(setId: string, groupId: string): Member[] {
    return stmt('SELECT slot, pack, length FROM archive_stripe_members WHERE set_id = ? AND group_id = ? ORDER BY slot').all(setId, groupId) as unknown as Member[];
  },
  groupsOf(setId: string, pack: string): Stripe[] {
    return (
      stmt(
        `SELECT s.* FROM archive_stripes s JOIN archive_stripe_members m ON m.set_id = s.set_id AND m.group_id = s.group_id
         WHERE s.set_id = ? AND m.pack = ? AND s.state <> 'dissolved' ORDER BY s.generation DESC`,
      ).all(setId, pack) as unknown as StripeRow[]
    ).map(toStripe);
  },
  setGen(setId: string, groupId: string, gen: GenState, extra: { generation?: number; state?: Stripe['state'] } = {}): void {
    const cur = stripes.get(setId, groupId)!;
    stmt('UPDATE archive_stripes SET gen_uids = ?, generation = ?, state = ?, sealed = ? WHERE set_id = ? AND group_id = ?').run(
      JSON.stringify(gen),
      extra.generation ?? cur.generation,
      extra.state ?? cur.state,
      (extra.state ?? cur.state) === 'sealed' ? 1 : 0,
      setId,
      groupId,
    );
  },
  setState(setId: string, groupId: string, state: Stripe['state']): void {
    stmt('UPDATE archive_stripes SET state = ?, sealed = ? WHERE set_id = ? AND group_id = ?').run(state, state === 'sealed' ? 1 : 0, setId, groupId);
  },
  remove(setId: string, groupId: string): void {
    tx(() => {
      stmt('DELETE FROM archive_stripe_members WHERE set_id = ? AND group_id = ?').run(setId, groupId);
      stmt('DELETE FROM archive_stripes WHERE set_id = ? AND group_id = ?').run(setId, groupId);
    });
  },
};

/* ------------------------------------------------------------------ worker */

interface WorkerState {
  worker: Worker | null;
  seq: number;
  waiting: Map<number, { resolve: () => void; reject: (e: Error) => void }>;
  queue: Promise<unknown>;
}
const g = globalThis as unknown as { __pdParityWorker?: WorkerState };
const ws: WorkerState = g.__pdParityWorker ?? (g.__pdParityWorker = { worker: null, seq: 0, waiting: new Map(), queue: Promise.resolve() });

function worker(): Worker {
  if (ws.worker) return ws.worker;
  const w = new Worker(WORKER_SOURCE, { eval: true });
  w.unref();
  w.on('message', (m: { id: number; ok: boolean; error?: string }) => {
    const p = ws.waiting.get(m.id);
    ws.waiting.delete(m.id);
    if (m.ok) p?.resolve();
    else p?.reject(new Error(m.error));
  });
  w.on('error', (e) => {
    for (const p of ws.waiting.values()) p.reject(e as Error);
    ws.waiting.clear();
    ws.worker = null;
  });
  w.on('exit', () => (ws.worker = null));
  ws.worker = w;
  return w;
}

/** out = Σ coef·input (zero-padded to length), computed in the worker thread. */
function combine(inputs: { path: string; coef: number }[], out: string, length: number): Promise<void> {
  const run = () =>
    new Promise<void>((resolve, reject) => {
      const id = ++ws.seq;
      ws.waiting.set(id, { resolve, reject });
      worker().postMessage({ op: 'combine', id, inputs, out, length });
    });
  const p = ws.queue.then(run, run);
  ws.queue = p.catch(() => {});
  return p;
}

/* ------------------------------------------------------------ local files */

const bufName = (dir: string, groupId: string, n: number, row: number) => path.join(/*turbopackIgnore: true*/ dir, `${groupId}.n${n}.r${row}`);

/** Delete running-sum files that do not match the DB (crash in the middle of an update). */
function reconcileBuffers(setId: string) {
  const dir = setDirs(setId).parity;
  let names: string[] = [];
  try {
    names = fs.readdirSync(/*turbopackIgnore: true*/ dir);
  } catch {
    return;
  }
  const keep = new Map(stripes.all(setId).filter((s) => s.state === 'open' || s.state === 'full').map((s) => [s.groupId, s.members]));
  for (const n of names) {
    const m = /^([0-9a-f]{32})\.n(\d+)\.r\d+$/.exec(n);
    if (!m || keep.get(m[1]) !== Number(m[2])) fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, n), { force: true });
  }
}

function hasBuffers(setId: string, s: Stripe): boolean {
  if (s.members === 0) return true;
  const dir = setDirs(setId).parity;
  for (let j = 0; j < s.m; j++) if (!fs.existsSync(/*turbopackIgnore: true*/ bufName(dir, s.groupId, s.members, j))) return false;
  return true;
}

/* -------------------------------------------------------------- add a pack */

/**
 * Add a confirmed pack to the open group of its size class (§9). Called by the
 * adapter after Proton confirmed the upload, with the spool file still present.
 */
async function addPack(setId: string, protection: Protection, name: string, spoolPath: string, size: number, log: (m: string) => void): Promise<boolean> {
  const m = mFor(protection);
  if (!m) return false;
  if (stripes.groupsOf(setId, name).length) return false; // already protected (restic sent it again)
  const dir = setDirs(setId).parity;
  fs.mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true });
  const cls = sizeClass(size);
  let s = stripes.open(setId, cls, m);
  if (s && !hasBuffers(setId, s)) {
    // Running sums lost (e.g. /data restored from an older copy): close this group;
    // its last generation on Drive stays valid. New packs start a new group.
    log('parity: running sums of an open group are missing; starting a new group');
    stripes.setState(setId, s.groupId, s.members ? 'full' : 'dissolved');
    s = null;
  }
  s ??= stripes.create(setId, cls, m);
  const slot = s.members;
  const length = Math.max(s.length, size);
  const tmp: string[] = [];
  try {
    for (let j = 0; j < s.m; j++) {
      const out = `${bufName(dir, s.groupId, slot + 1, j)}.tmp`;
      tmp.push(out);
      const inputs = [{ path: spoolPath, coef: coef(K, j, slot) }];
      if (slot > 0) inputs.push({ path: bufName(dir, s.groupId, slot, j), coef: 1 });
      await combine(inputs, out, length);
    }
    for (const t of tmp) fs.renameSync(/*turbopackIgnore: true*/ t, t.slice(0, -4));
  } catch (e) {
    for (const t of tmp) fs.rmSync(/*turbopackIgnore: true*/ t, { force: true });
    throw e;
  }
  const groupId = s.groupId;
  tx(() => {
    stmt('INSERT OR REPLACE INTO archive_stripe_members (set_id, group_id, slot, pack, length) VALUES (?, ?, ?, ?, ?)').run(setId, groupId, slot, name, size);
    stmt('UPDATE archive_stripes SET members = ?, length = ?, state = ? WHERE set_id = ? AND group_id = ?').run(slot + 1, length, slot + 1 >= K ? 'full' : 'open', setId, groupId);
  });
  for (let j = 0; j < s.m; j++) if (slot > 0) fs.rmSync(/*turbopackIgnore: true*/ bufName(dir, groupId, slot, j), { force: true });
  return slot + 1 >= K; // full: the caller seals it now (its running sums leave /data)
}

/* ------------------------------------------------------------- generations */

function header(s: Stripe, gen: number, row: number, members: Member[]) {
  return {
    v: 1,
    group: s.groupId,
    generation: gen,
    k: s.k,
    m: s.m,
    row,
    field: FIELD,
    matrix: MATRIX,
    length: s.length,
    sizeClass: s.sizeClass,
    members: members.map((x) => ({ slot: x.slot, pack: x.pack, length: x.length })),
  };
}

/** Write a parity file: magic, header length, header JSON, SHA-256 of the header, row data. */
function writeParityFile(out: string, hdr: object, rowFile: string, length: number): string {
  const json = Buffer.from(JSON.stringify(hdr));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length);
  const sum = createHash('sha256').update(json).digest();
  const fd = fs.openSync(/*turbopackIgnore: true*/ out, 'w', 0o600);
  const hash = createHash('sha256');
  try {
    for (const b of [MAGIC, len, json, sum]) {
      fs.writeSync(fd, b);
      hash.update(b);
    }
    const rfd = fs.openSync(/*turbopackIgnore: true*/ rowFile, 'r');
    const buf = Buffer.alloc(4 << 20);
    try {
      for (let off = 0; off < length; off += buf.length) {
        const n = Math.min(buf.length, length - off);
        buf.fill(0, 0, n);
        fs.readSync(rfd, buf, 0, n, off);
        fs.writeSync(fd, buf, 0, n);
        hash.update(buf.subarray(0, n));
      }
    } finally {
      fs.closeSync(rfd);
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Parse the header of a parity file; null if it is damaged. */
export function readParityHeader(file: string): { header: ReturnType<typeof header>; dataOffset: number } | null {
  const fd = fs.openSync(/*turbopackIgnore: true*/ file, 'r');
  try {
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) < 12 || !head.subarray(0, 8).equals(MAGIC)) return null;
    const n = head.readUInt32BE(8);
    if (n > 1 << 20) return null;
    const rest = Buffer.alloc(n + 32);
    if (fs.readSync(fd, rest, 0, n + 32, 12) < n + 32) return null;
    const json = rest.subarray(0, n);
    if (!createHash('sha256').update(json).digest().equals(rest.subarray(n))) return null;
    return { header: JSON.parse(json.toString('utf8')), dataOffset: 12 + n + 32 };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

async function deleteUids(repo: DriveRepo, uids: string[]) {
  if (uids.length) await repo.trashAndDelete(uids);
}

/**
 * Upload every group whose running sums are ahead of its last generation (§9,
 * crash safety): generation n+1 under new names, switch in the DB, then remove
 * generation n. Full groups get their final generation and their local files go.
 */
async function seal(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<void> {
  reconcileBuffers(setId);
  const dir = setDirs(setId).parity;
  for (const s of stripes.all(setId)) {
    // Leftovers of an interrupted update: best-effort, they stay recorded until gone.
    if (s.gen.pending.length || s.gen.old.length) {
      try {
        await deleteUids(repo, [...s.gen.pending, ...s.gen.old]);
        stripes.setGen(setId, s.groupId, { ...s.gen, pending: [], old: [] });
        s.gen.pending = [];
        s.gen.old = [];
      } catch (e) {
        log(`parity: leftovers of an earlier update stay for now (${(e as Error).message})`);
      }
    }
    if (s.state !== 'open' && s.state !== 'full') continue;
    if (s.members === 0 || (s.gen.cur?.members ?? 0) === s.members) {
      if (s.state === 'full' && s.gen.cur?.members === s.members) stripes.setState(setId, s.groupId, 'sealed');
      continue;
    }
    if (!hasBuffers(setId, s)) {
      log('parity: running sums missing for a group; it keeps its last generation');
      stripes.setState(setId, s.groupId, 'full');
      continue;
    }
    const members = stripes.members(setId, s.groupId);
    const gen = s.generation + 1;
    const files: GenRef['parity'] = [];
    const folderKey = `s${s.groupId.slice(0, 2)}`;
    const pending: string[] = [];
    // A unique suffix per attempt: a leftover of an interrupted attempt that could
    // not be deleted yet never blocks the name (the manifest records exact names).
    const attempt = randomBytes(3).toString('hex');
    for (let j = 0; j < s.m; j++) {
      const name = `${s.groupId}-g${gen}-p${j}-${attempt}`;
      const out = path.join(/*turbopackIgnore: true*/ repo.dirs.spool, `parity-${name}`);
      try {
        const sha = writeParityFile(out, header(s, gen, j, members), bufName(dir, s.groupId, s.members, j), s.length);
        const node = await repo.uploadAux(folderKey, name, out);
        pending.push(node);
        // Leftovers of earlier attempts stay recorded next to this attempt's uploads.
        stripes.setGen(setId, s.groupId, { ...s.gen, pending: [...s.gen.pending, ...pending] });
        files.push({ row: j, uid: node, name, sha256: sha });
      } finally {
        fs.rmSync(/*turbopackIgnore: true*/ out, { force: true });
      }
    }
    const manifest = {
      v: 1,
      group: s.groupId,
      generation: gen,
      k: s.k,
      m: s.m,
      field: FIELD,
      matrix: MATRIX,
      length: s.length,
      sizeClass: s.sizeClass,
      members: members.map((x) => ({ slot: x.slot, pack: x.pack, length: x.length })),
      parity: files,
      sealed: s.state === 'full',
    };
    const mname = `${s.groupId}-g${gen}-${attempt}.json`;
    const mpath = path.join(/*turbopackIgnore: true*/ repo.dirs.spool, `manifest-${mname}`);
    fs.writeFileSync(/*turbopackIgnore: true*/ mpath, JSON.stringify(manifest));
    let muid: string;
    try {
      muid = await repo.uploadAux('manifest', mname, mpath);
    } finally {
      fs.rmSync(/*turbopackIgnore: true*/ mpath, { force: true });
    }
    pending.push(muid);
    const previous = [...s.gen.old, ...(s.gen.cur ? [...s.gen.cur.parity.map((p) => p.uid), ...(s.gen.cur.manifest ? [s.gen.cur.manifest.uid] : [])] : [])];
    // The switch: from here on generation `gen` is the valid one. Leftover uploads of
    // an interrupted earlier attempt (pending) are garbage now too.
    const cur: GenRef = { gen, members: s.members, length: s.length, parity: files, manifest: { uid: muid, name: mname } };
    const garbage = [...previous, ...s.gen.pending];
    stripes.setGen(setId, s.groupId, { cur, pending: [], old: garbage }, { generation: gen, state: s.state === 'full' ? 'sealed' : s.state });
    try {
      await deleteUids(repo, garbage);
      stripes.setGen(setId, s.groupId, { cur, pending: [], old: [] });
    } catch (e) {
      log(`parity: the previous generation stays for now (${(e as Error).message})`);
    }
    if (s.state === 'full') for (let j = 0; j < s.m; j++) fs.rmSync(/*turbopackIgnore: true*/ bufName(dir, s.groupId, s.members, j), { force: true });
  }
}

/* ------------------------------------------------------------------ rebuild */

/** Download a pack to a local file, verified (SHA-256 against its name). Null when it is lost. */
async function fetchPack(repo: DriveRepo, f: RepoFile, out: string): Promise<boolean> {
  const hash = createHash('sha256');
  const fd = fs.openSync(/*turbopackIgnore: true*/ out, 'w', 0o600);
  try {
    await repo.downloadWhole(f, async (c) => {
      hash.update(c);
      fs.writeSync(fd, c);
    });
  } catch (e) {
    if (driveErrorCode(e) === 'NOT_FOUND' || (e as { status?: number }).status === 404) return false;
    throw e;
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex') === f.name;
}

/** Marks code running inside a rebuild (its own downloads must not start another one). */
// On globalThis (Next.js may load this module more than once per process).
const gp = globalThis as unknown as { __pdParity?: { inRebuild: AsyncLocalStorage<boolean>; current: Promise<unknown>; locks: Map<string, Promise<unknown>> } };
const ps = gp.__pdParity ?? (gp.__pdParity = { inRebuild: new AsyncLocalStorage<boolean>(), current: Promise.resolve(), locks: new Map() });
const inRebuild = ps.inRebuild;

/**
 * Rebuild lost packs of the group that holds `f` (repair chain step 3): download
 * the other members and parity rows, solve, check SHA-256 against the name, and
 * upload. Rebuilds every lost member of that group in one pass. Concurrent
 * callers wait for the running rebuild and then look again.
 */
async function rebuild(setId: string, repo: DriveRepo, f: RepoFile, keepAt?: string): Promise<boolean> {
  if (inRebuild.getStore()) return false;
  const run = ps.current.catch(() => {}).then(async () => {
    // Rebuilt meanwhile by the rebuild another request started?
    const now = repoCatalog.get(setId, 'data', f.name);
    if (!keepAt && now?.nodeUid && now.nodeUid !== f.nodeUid && now.state !== 'missing') {
      const node = await repo.drive.getNode(now.nodeUid).catch(() => null);
      if (node && !node.trashed) return true;
    }
    return inRebuild.run(true, () => rebuildNow(setId, repo, f, keepAt));
  });
  ps.current = run;
  return run;
}

/**
 * keepAt: the target is not uploaded but left at this path (verified against its
 * name), so the caller can replace a damaged copy only once a good one exists.
 */
async function rebuildNow(setId: string, repo: DriveRepo, f: RepoFile, keepAt?: string): Promise<boolean> {
  const work = path.join(/*turbopackIgnore: true*/ repo.dirs.tmp, `rebuild-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(/*turbopackIgnore: true*/ work, { recursive: true });
  try {
    for (const s of stripes.groupsOf(setId, f.name)) {
      const members = stripes.members(setId, s.groupId);
      const slot = members.find((x) => x.pack === f.name)!.slot;
      // Which parity covers the slot: the local running sums (newest) or the last generation on Drive.
      const local = (s.state === 'open' || s.state === 'full') && hasBuffers(setId, s) && slot < s.members;
      const covered = local ? s.members : (s.gen.cur?.members ?? 0);
      if (slot >= covered) continue;
      const rowFiles: { row: number; path: string }[] = [];
      if (local) {
        for (let j = 0; j < s.m; j++) rowFiles.push({ row: j, path: bufName(setDirs(setId).parity, s.groupId, s.members, j) });
      } else {
        for (const p of s.gen.cur!.parity) {
          const raw = path.join(/*turbopackIgnore: true*/ work, `p${p.row}.raw`);
          const fd = fs.openSync(/*turbopackIgnore: true*/ raw, 'w', 0o600);
          try {
            await repo.hold('download parity', () => repo.drive.downloadNode!(p.uid, async (c) => void fs.writeSync(fd, c)));
          } catch (e) {
            // A lost parity row: use the others. Anything else (storage full, network)
            // fails the rebuild, so it is tried again instead of being called lost.
            if (driveErrorCode(e) !== 'NOT_FOUND' && driveErrorCode(e) !== 'INTEGRITY' && driveErrorCode(e) !== 'DECRYPTION') throw e;
            continue;
          } finally {
            fs.closeSync(fd);
          }
          const h = readParityHeader(raw);
          if (!h || h.header.group !== s.groupId || h.header.generation !== s.gen.cur!.gen) continue;
          const data = path.join(/*turbopackIgnore: true*/ work, `p${p.row}`);
          const src = fs.readFileSync(/*turbopackIgnore: true*/ raw);
          fs.writeFileSync(/*turbopackIgnore: true*/ data, src.subarray(h.dataOffset));
          fs.rmSync(/*turbopackIgnore: true*/ raw, { force: true });
          rowFiles.push({ row: p.row, path: data });
        }
      }
      // The other members: present (downloaded, verified) or lost.
      const present: { slot: number; path: string }[] = [];
      const lost: Member[] = [];
      for (const mem of members.filter((x) => x.slot < covered)) {
        const row = repoCatalog.get(setId, 'data', mem.pack);
        const p = path.join(/*turbopackIgnore: true*/ work, `m${mem.slot}`);
        let ok = false;
        if (mem.pack !== f.name && row?.nodeUid && row.state !== 'gone' && row.state !== 'missing') {
          try {
            ok = await fetchPack(repo, row, p);
          } catch (e) {
            const code = driveErrorCode(e);
            if (code !== 'INTEGRITY' && code !== 'DECRYPTION') throw e; // transient: try again later
            ok = false;
          }
        }
        if (ok) present.push({ slot: mem.slot, path: p });
        else lost.push(mem);
      }
      if (lost.length > rowFiles.length) continue;
      const plan = rebuildPlan(K, lost.map((x) => x.slot), rowFiles.map((r) => r.row));
      const length = local ? s.length : s.gen.cur!.length;
      // Syndromes: s_j = parity_j + Σ c(j,i)·d_i over the present members.
      const syn: string[] = [];
      for (const j of plan.rows) {
        const out = path.join(/*turbopackIgnore: true*/ work, `s${j}`);
        const rowPath = rowFiles.find((r) => r.row === j)!.path;
        await combine([{ path: rowPath, coef: 1 }, ...present.map((x) => ({ path: x.path, coef: coef(K, j, x.slot) }))], out, length);
        syn.push(out);
      }
      let rebuiltTarget = false;
      for (let e = 0; e < lost.length; e++) {
        const mem = lost[e];
        const out = path.join(/*turbopackIgnore: true*/ work, `r${mem.slot}`);
        await combine(syn.map((p, r) => ({ path: p, coef: plan.solve[e][r] })), out, length);
        fs.truncateSync(/*turbopackIgnore: true*/ out, mem.length);
        const sha = createHash('sha256').update(fs.readFileSync(/*turbopackIgnore: true*/ out)).digest('hex');
        if (sha !== mem.pack) continue; // never upload a wrongly rebuilt pack
        const before = repoCatalog.get(setId, 'data', mem.pack);
        if (!before) continue; // deleted for good meanwhile
        if (keepAt && mem.pack === f.name) {
          fs.renameSync(/*turbopackIgnore: true*/ out, keepAt);
          rebuiltTarget = true;
          continue;
        }
        // Another member that is damaged but still on Drive: its own repair item
        // replaces it (an upload here would adopt the damaged copy by name).
        if (mem.pack !== f.name && before.nodeUid && before.state === 'check') continue;
        await repo.upload('data', mem.pack, out, mem.length);
        if (before.state === 'retired') repoCatalog.setState(setId, 'data', mem.pack, 'retired');
        if (mem.pack === f.name) rebuiltTarget = true;
      }
      if (rebuiltTarget) return true;
    }
    return false;
  } finally {
    fs.rmSync(/*turbopackIgnore: true*/ work, { recursive: true, force: true });
  }
}

/* --------------------------------------------------------------- clean-up */

/** Groups whose members are all retired go to the trash as a whole (§9). */
async function dissolveRetired(setId: string, repo: DriveRepo, log: (m: string) => void) {
  for (const s of stripes.all(setId)) {
    if (s.state === 'open') continue;
    const members = stripes.members(setId, s.groupId);
    const rows = members.map((x) => repoCatalog.get(setId, 'data', x.pack));
    if (rows.some((r) => r && r.state !== 'retired' && r.state !== 'gone')) continue;
    // Packs still needed by another group stay.
    const packUids = rows.filter((r): r is RepoFile => !!r && !!r.nodeUid && stripes.groupsOf(setId, r.name).length <= 1).map((r) => r.nodeUid!);
    const parityUids = s.gen.cur ? [...s.gen.cur.parity.map((p) => p.uid), ...(s.gen.cur.manifest ? [s.gen.cur.manifest.uid] : [])] : [];
    await deleteUids(repo, [...packUids, ...parityUids]);
    tx(() => {
      for (const r of rows) if (r && stripes.groupsOf(setId, r.name).length <= 1) repoCatalog.remove(setId, 'data', r.name);
      stripes.remove(setId, s.groupId);
    });
    log(`parity: removed a group whose ${members.length} data blocks were all deleted`);
  }
}

/**
 * Weekly compaction (§9): re-encode the groups with the most retired packs (and
 * groups of another protection level), within a download budget of 4 GiB (8 GiB
 * when retired data exceeds 15 %). Live members join the open groups; after the
 * new generations are on Drive, the old groups dissolve.
 */
async function compact(setId: string, repo: DriveRepo, log: (m: string) => void, signal: AbortSignal): Promise<void> {
  const set = archiveSets.get(setId);
  if (!set) return;
  await dissolveRetired(setId, repo, log);
  const want = mFor(set.protection);
  const c = repoCatalog.count(setId);
  const retiredShare = (c.byState.retired?.bytes ?? 0) / Math.max(1, c.bytes);
  let budget = (Number(process.env.PDB_COMPACT_BUDGET) || 4 * 2 ** 30) * (retiredShare > 0.15 ? 2 : 1);
  const candidates = stripes
    .all(setId)
    // Open groups count too: their live members move to a new group like any other.
    .filter((s) => s.state === 'sealed' || s.state === 'moving' || s.state === 'full' || (s.state === 'open' && s.members > 0))
    .map((s) => {
      const members = stripes.members(setId, s.groupId);
      const rows = members.map((x) => repoCatalog.get(setId, 'data', x.pack));
      const retired = rows.reduce((n, r, i) => n + (r?.state === 'retired' ? members[i].length : 0), 0);
      const total = members.reduce((n, x) => n + x.length, 0);
      return { s, members, rows, share: s.m !== want ? 2 : retired / Math.max(1, total), liveBytes: total - retired };
    })
    .filter((x) => x.share > (Number(process.env.PDB_COMPACT_MIN_SHARE) || 0.25) || x.s.state === 'moving')
    .sort((a, b) => b.share - a.share);
  // Live blocks no generation on Drive protects: never grouped (protection switched
  // on later, a crash between upload and parity) or beyond the last generation of a
  // group whose running sums are gone. They join the open groups, within the budget.
  if (want) {
    const protectedNow = (name: string) =>
      stripes.groupsOf(setId, name).some((g2) => {
        const slot = stripes.members(setId, g2.groupId).find((x) => x.pack === name)?.slot ?? Infinity;
        const live = (g2.state === 'open' || g2.state === 'full') && hasBuffers(setId, g2);
        return live || slot < (g2.gen.cur?.members ?? 0);
      });
    for (const f of repoCatalog.list(setId, 'data')) {
      if (signal.aborted || budget <= 0) break;
      if (f.state !== 'ok' || protectedNow(f.name)) continue;
      const p = path.join(/*turbopackIgnore: true*/ repo.dirs.spool, `protect-${f.name}`);
      try {
        if (!(await fetchPack(repo, f, p))) {
          log(`parity: data block ${f.name.slice(0, 8)} could not be read; verify will look at it`);
          continue;
        }
        await addToNewGroup(setId, set.protection, f.name, p, f.size);
        budget -= f.size;
      } finally {
        fs.rmSync(/*turbopackIgnore: true*/ p, { force: true });
      }
    }
  }
  const moved: string[] = [];
  for (const cand of candidates) {
    if (signal.aborted) break;
    if (cand.liveBytes > budget && cand.s.state !== 'moving') continue;
    stripes.setState(setId, cand.s.groupId, 'moving');
    try {
    for (let i = 0; i < cand.members.length; i++) {
      const row = cand.rows[i];
      if (!row || row.state === 'retired' || row.state === 'gone') continue;
      if (stripes.groupsOf(setId, row.name).length > 1) continue; // already moved in an earlier, interrupted pass
      if (!want) continue;
      const p = path.join(/*turbopackIgnore: true*/ repo.dirs.spool, `move-${row.name}`);
      try {
        if (!(await fetchPack(repo, row, p))) {
          // Unreadable: leave this group as it is (verify and repair handle the block).
          log(`parity: data block ${row.name.slice(0, 8)} could not be read; its group stays`);
          stripes.setState(setId, cand.s.groupId, cand.s.state === 'moving' ? 'sealed' : cand.s.state);
          throw new SkipGroup();
        }
        await addToNewGroup(setId, set.protection, row.name, p, row.size);
      } finally {
        fs.rmSync(/*turbopackIgnore: true*/ p, { force: true });
      }
      budget -= row.size;
    }
    } catch (e) {
      if (e instanceof SkipGroup) continue;
      throw e;
    }
    moved.push(cand.s.groupId);
  }
  if (!moved.length) return;
  await seal(setId, repo, log);
  // New generations are on Drive: the old groups go (retired packs, parity, manifest).
  for (const groupId of moved) {
    const s = stripes.get(setId, groupId);
    if (!s) continue;
    const members = stripes.members(setId, groupId);
    const retiredUids: string[] = [];
    const retiredNames: string[] = [];
    for (const mem of members) {
      const r = repoCatalog.get(setId, 'data', mem.pack);
      if (r?.state === 'retired' && stripes.groupsOf(setId, mem.pack).length <= 1 && r.nodeUid) {
        retiredUids.push(r.nodeUid);
        retiredNames.push(r.name);
      }
    }
    const parityUids = s.gen.cur ? [...s.gen.cur.parity.map((p) => p.uid), ...(s.gen.cur.manifest ? [s.gen.cur.manifest.uid] : [])] : [];
    await deleteUids(repo, [...retiredUids, ...parityUids]);
    tx(() => {
      for (const n of retiredNames) repoCatalog.remove(setId, 'data', n);
      stripes.remove(setId, groupId);
    });
  }
  log(`parity: re-encoded ${moved.length} group(s)`);
}

class SkipGroup extends Error {}

/** Like addPack, for a pack that is already a member of an older group (compaction). */
async function addToNewGroup(setId: string, protection: Protection, name: string, p: string, size: number) {
  const before = getDb().prepare('SELECT COUNT(*) AS n FROM archive_stripe_members WHERE set_id = ? AND pack = ?').get(setId, name) as { n: number };
  if (before.n >= 2) return;
  const m = mFor(protection);
  const cls = sizeClass(size);
  let s = stripes.open(setId, cls, m) ?? stripes.create(setId, cls, m);
  if (!hasBuffers(setId, s)) {
    stripes.setState(setId, s.groupId, s.members ? 'full' : 'dissolved');
    s = stripes.create(setId, cls, m);
  }
  const dir = setDirs(setId).parity;
  const slot = s.members;
  const length = Math.max(s.length, size);
  const tmp: string[] = [];
  for (let j = 0; j < s.m; j++) {
    const out = `${bufName(dir, s.groupId, slot + 1, j)}.tmp`;
    tmp.push(out);
    const inputs = [{ path: p, coef: coef(K, j, slot) }];
    if (slot > 0) inputs.push({ path: bufName(dir, s.groupId, slot, j), coef: 1 });
    await combine(inputs, out, length);
  }
  for (const t of tmp) fs.renameSync(/*turbopackIgnore: true*/ t, t.slice(0, -4));
  const groupId = s.groupId;
  tx(() => {
    stmt('INSERT OR REPLACE INTO archive_stripe_members (set_id, group_id, slot, pack, length) VALUES (?, ?, ?, ?, ?)').run(setId, groupId, slot, name, size);
    stmt('UPDATE archive_stripes SET members = ?, length = ?, state = ? WHERE set_id = ? AND group_id = ?').run(slot + 1, length, slot + 1 >= K ? 'full' : 'open', setId, groupId);
  });
  for (let j = 0; j < s.m; j++) if (slot > 0) fs.rmSync(/*turbopackIgnore: true*/ bufName(dir, groupId, slot, j), { force: true });
}

/* ---------------------------------------------------------------- recovery */

/**
 * After losing /data (cold start): the bookkeeping comes back from the manifests
 * on Drive (§9). Per group the newest generation whose parity files all exist
 * wins; recovered groups are closed (their running sums are gone), new packs
 * start new groups.
 */
async function recover(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<void> {
  reconcileBuffers(setId);
  if (stripes.all(setId).length) return;
  let manifestUid: string | undefined;
  try {
    const bd = await repo.folder('bd');
    let parityUid: string | undefined;
    for await (const c of repo.drive.children(bd)) if (c.kind === 'folder' && c.name === 'parity') parityUid = c.uid;
    if (!parityUid) return;
    for await (const c of repo.drive.children(parityUid)) if (c.kind === 'folder' && c.name === 'manifest') manifestUid = c.uid;
  } catch {
    return;
  }
  if (!manifestUid) return;
  const best = new Map<string, { gen: number; m: Record<string, unknown>; uid: string; name: string }[]>();
  for await (const c of repo.drive.children(manifestUid)) {
    const mm = c.name ? /^([0-9a-f]{32})-g(\d+)(?:-[0-9a-f]+)?\.json$/.exec(c.name) : null;
    if (!mm || c.kind !== 'file') continue;
    const chunks: Buffer[] = [];
    try {
      await repo.hold('read manifest', () => repo.drive.downloadNode!(c.uid, async (x) => void chunks.push(Buffer.from(x))));
      const m = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (m.v !== 1 || m.group !== mm[1]) continue;
      best.set(mm[1], [...(best.get(mm[1]) ?? []), { gen: Number(mm[2]), m, uid: c.uid, name: c.name! }]);
    } catch {
      /* damaged manifest: skip */
    }
  }
  let groups = 0;
  for (const [groupId, list] of best) {
    list.sort((a, b) => b.gen - a.gen);
    for (const cand of list) {
      const parity = cand.m.parity as GenRef['parity'];
      const alive = await Promise.all(parity.map((p) => repo.drive.getNode(p.uid).catch(() => null)));
      if (alive.some((n) => !n || n.trashed)) continue;
      const members = cand.m.members as Member[];
      tx(() => {
        stripes.create(setId, Number(cand.m.sizeClass ?? 1), Number(cand.m.m), groupId);
        for (const x of members) stmt('INSERT OR REPLACE INTO archive_stripe_members (set_id, group_id, slot, pack, length) VALUES (?, ?, ?, ?, ?)').run(setId, groupId, x.slot, x.pack, x.length);
        stmt('UPDATE archive_stripes SET members = ?, length = ? WHERE set_id = ? AND group_id = ?').run(members.length, Number(cand.m.length), setId, groupId);
      });
      const cur: GenRef = { gen: cand.gen, members: members.length, length: Number(cand.m.length), parity, manifest: { uid: cand.uid, name: cand.name } };
      stripes.setGen(setId, groupId, { cur, pending: [], old: list.filter((x) => x.gen !== cand.gen).map((x) => x.uid) }, { generation: cand.gen, state: 'sealed' });
      groups++;
      break;
    }
  }
  if (groups) log(`parity: bookkeeping of ${groups} group(s) restored from Drive`);
}

/* ------------------------------------------------------------------- facts */

function isMember(setId: string, pack: string): boolean {
  return stripes.groupsOf(setId, pack).length > 0;
}

function bytes(setId: string): number {
  let n = 0;
  for (const s of stripes.all(setId)) if (s.gen.cur) n += s.gen.cur.length * s.gen.cur.parity.length;
  return n;
}

function summary(setId: string): Record<string, number> {
  const all = stripes.all(setId);
  return {
    groups: all.length,
    open: all.filter((s) => s.state === 'open').length,
    sealed: all.filter((s) => s.state === 'sealed').length,
    members: all.reduce((n, s) => n + s.members, 0),
    unprotectedMembers: all.reduce((n, s) => n + (s.members - (s.gen.cur?.members ?? 0)), 0),
  };
}

/** Parity changes of one set run one at a time (two pack uploads can finish together). */
const locks = ps.locks;
function serial<A extends unknown[], R>(fn: (setId: string, ...a: A) => Promise<R>) {
  return (setId: string, ...a: A): Promise<R> => {
    const prev = locks.get(setId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => fn(setId, ...a));
    const tail = next.catch(() => {});
    locks.set(setId, tail);
    void tail.then(() => locks.get(setId) === tail && locks.delete(setId));
    return next;
  };
}

export const parityImpl = {
  addPack: serial(addPack),
  seal: serial(seal),
  compact: serial(compact),
  recover: serial(recover),
  // Not serialised: it reads other members, whose repair chain may ask for a rebuild
  // again (the in-process guard answers false then); it changes no parity state.
  rebuild,
  isMember,
  bytes,
  summary,
};
