import { getDb, meta, backupSets, tx } from './db';
import { runtime } from './drive';
import { anyBackupSetBusy, claimCount } from './backup-lock';
import { normalizeProtonPath } from '@/lib/proton-path';
import { archiveSets } from './archive/sets';
import { DriveError, type CheckNode, type CheckSession, type ExpectedNode, type VerifyTreeResult } from './proton/types';

/**
 * "Check on Drive" for file-mode sets, as a background job.
 *
 * The app walks the set's folder on Drive itself and uses the SDK diagnostic
 * module's per-node checks (runtime.openCheck): structure against the catalog
 * (name, size, SHA-1), signatures, extended attributes and, at Quick, the first
 * block of each file; at Full, every byte. Read-only.
 *
 * - Background: the job lives in the server process; the UI only shows it.
 * - Checkpoints: every folder of the walk is a row in drive_check_folders, with
 *   how far its children got (`after`, by sort key). Findings and progress are
 *   written in the same transaction, so a restart continues at the last
 *   checkpoint and never counts a finding twice. The job (app_meta
 *   `driveCheckJob:<set>`) stays until the check completes or the user stops it;
 *   the scheduler resumes it after a restart. Only a complete walk gives a result.
 * - Lower priority: while any set runs, restores or is edited, no new node starts
 *   (nodes in flight finish). New 429 or 5xx answers pause the check with a
 *   growing back-off and drop it to one node at a time for 5 minutes.
 * - Speed: NODE_PARALLEL nodes at a time on one fresh SDK client (measured on the
 *   test account, docs/design/versioned-backup.md §15).
 * - One check at a time for the whole app (also while one waits to continue).
 */

export type CheckLevel = 'quick' | 'full';

export type Category = 'differ' | 'missing' | 'extra' | 'decrypt' | 'signature' | 'metadata' | 'content' | 'unreachable' | 'fatal';

export interface CheckResult {
  level: CheckLevel;
  at: number;
  /** Time spent checking (pauses not counted). */
  ms: number;
  requests: number;
  checkedNodes: number;
  /** Items the backup record had when the check started (+1 for the set's folder). */
  total?: number;
  counts: Partial<Record<Category, number>>;
  /** A few paths per category, for the dialog (never exported). */
  samples: Partial<Record<Category, string[]>>;
  messages: string[];
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  /** How often the check continued after a restart. */
  resumed?: number;
}

/** A running or interrupted check (app_meta, survives restarts). */
interface Job {
  setId: string;
  level: CheckLevel;
  startedAt: number;
  total: number;
  checked: number;
  counts: Partial<Record<Category, number>>;
  samples: Partial<Record<Category, string[]>>;
  requests: number;
  activeMs: number;
  resumed: number;
  /** The set as it was when the check started (a later change ends the check). */
  folderUid?: string;
  sub?: string;
}

export type PauseReason = 'backup' | 'proton';

interface Live {
  job: Job;
  ctrl: AbortController;
  paused: PauseReason | null;
  pausedSince: number | null;
  pausedMs: number;
  /** activeMs of the job when this worker started, and when. */
  base: { activeMs: number; at: number; requests: number };
  done: Promise<void>;
  /** Finished, stopped or deleted: nothing may write to the job any more. */
  closed: boolean;
}

export const NODE_PARALLEL = Math.max(1, Math.min(8, Number(process.env.PDB_CHECK_PARALLEL) || 4));
const FOLDER_PARALLEL = 3;
const COMMIT_EVERY = 25; // nodes
const COMMIT_MS = 5_000;
const BACKOFF_MIN = 30_000;
const BACKOFF_MAX = 10 * 60_000;
const SLOW_FOR = 5 * 60_000;
const FOLDER_TRIES = 5;

const g = globalThis as unknown as {
  __pdDriveCheck?: {
    live: Live | null;
    backoff: {
      until: number;
      ms: number;
      slowUntil: number;
      lastBad: number;
      seen: number;
    };
    sleep: (ms: number, signal: AbortSignal) => Promise<void>;
    now: () => number;
  };
};
const st =
  g.__pdDriveCheck ??
  (g.__pdDriveCheck = {
    live: null,
    backoff: { until: 0, ms: 0, slowUntil: 0, lastBad: 0, seen: -1 },
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(done, ms);
        function done() {
          clearTimeout(t);
          signal.removeEventListener('abort', done);
          resolve();
        }
        signal.addEventListener('abort', done, { once: true });
      }),
  });

const resultKey = (setId: string) => `driveCheck:${setId}`;
const jobKey = (setId: string) => `driveCheckJob:${setId}`;
const RATE_KEY = 'driveCheckRate';

/* ---------------- persisted state ---------------- */

export function lastCheck(setId: string): CheckResult | null {
  try {
    return JSON.parse(meta.get(resultKey(setId)) ?? 'null');
  } catch {
    return null;
  }
}

function readJob(setId: string): Job | null {
  try {
    return JSON.parse(meta.get(jobKey(setId)) ?? 'null');
  } catch {
    return null;
  }
}

/** The one persisted job (running here, or waiting to continue after a restart). */
function persistedJob(): Job | null {
  const r = getDb().prepare("SELECT key FROM app_meta WHERE key LIKE 'driveCheckJob:%' LIMIT 1").get() as { key: string } | undefined;
  return r ? readJob(r.key.slice('driveCheckJob:'.length)) : null;
}

function dropJob(setId: string) {
  tx(() => {
    getDb().prepare('DELETE FROM drive_check_folders WHERE set_id = ?').run(setId);
    meta.delete(jobKey(setId));
  });
}

/** The set is deleted: its check and its last result go with it. */
export function forgetCheck(setId: string) {
  if (st.live?.job.setId === setId) {
    st.live.closed = true; // also after a Stop whose result is not written yet
    st.live.ctrl.abort('deleted');
  }
  dropJob(setId);
  meta.delete(resultKey(setId));
}

/* ---------------- views ---------------- */

export interface CheckProgress {
  setId: string;
  level: CheckLevel;
  startedAt: number;
  checked: number;
  total: number;
  /** Items per second while not paused (null until there is enough to measure). */
  rate: number | null;
  etaSec: number | null;
  paused: PauseReason | null;
  /** True after a restart until the job continues. */
  waiting: boolean;
  resumed: number;
}

function activeMs(l: Live, now = Date.now()) {
  const pausedNow = l.pausedSince ? now - l.pausedSince : 0;
  return l.base.activeMs + (now - l.base.at) - l.pausedMs - pausedNow;
}

export function checkProgress(setId?: string): CheckProgress | null {
  const l = st.live;
  const job = l && (!setId || l.job.setId === setId) ? l.job : setId ? readJob(setId) : persistedJob();
  if (!job) return null;
  const live = l?.job === job;
  const ms = live ? activeMs(l!) : job.activeMs;
  const rate = job.checked >= 10 && ms > 5_000 ? job.checked / (ms / 1000) : null;
  const total = Math.max(job.total, job.checked);
  return {
    setId: job.setId,
    level: job.level,
    startedAt: job.startedAt,
    checked: job.checked,
    total,
    rate: rate && +rate.toFixed(2),
    etaSec: rate ? Math.round((total - job.checked) / rate) : null,
    paused: live ? l!.paused : null,
    waiting: !live,
    resumed: job.resumed,
  };
}

/** Back-compat for callers that only ask "is a check running?". */
export const runningCheck = (setId?: string) => checkProgress(setId);

/** Short state for the set's row. */
export function checkView(setId: string) {
  const last = lastCheck(setId);
  return {
    progress: checkProgress(setId),
    last: last && {
      level: last.level,
      at: last.at,
      ok: last.ok,
      cancelled: !!last.cancelled,
      failed: !!last.error,
      problems: last.ok ? 0 : last.messages.length,
      checkedNodes: last.checkedNodes,
      total: last.total ?? null,
    },
  };
}

/* ---------------- estimate ---------------- */

interface Rates {
  quick: number; // seconds per item (without its download)
  fullBps: number; // bytes per second of content beyond the per-item cost
}
/** A Quick check downloads the first block of each file (the SDK reads 1 KiB of a seekable stream, which fetches the whole block). */
export const QUICK_BLOCK = 4 * 1024 * 1024;
// Defaults from the live measurement with NODE_PARALLEL nodes at a time; replaced
// by what this installation measures.
const DEFAULT_RATES: Rates = { quick: 0.2, fullBps: 4_000_000 };

function rates(): Rates {
  try {
    return { ...DEFAULT_RATES, ...JSON.parse(meta.get(RATE_KEY) ?? '{}') };
  } catch {
    return DEFAULT_RATES;
  }
}

function subtree(setId: string): { items: number; bytes: number; quickBytes: number } | null {
  const set = backupSets.get(setId);
  if (!set) return null;
  const sub = set.targetSubfolder;
  const r = getDb()
    .prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN kind = 'file' AND size > 0 THEN size ELSE 0 END), 0) AS b, COALESCE(SUM(CASE WHEN kind = 'file' AND size > 0 THEN MIN(size, ?) ELSE 0 END), 0) AS q FROM backup_catalog WHERE set_id = ? AND rel >= ? AND rel < ?",
    )
    .get(QUICK_BLOCK, setId, `${sub}/`, `${sub}0`) as { n: number; b: number; q: number };
  return { items: r.n + 1, bytes: r.b, quickBytes: r.q };
}

const estimates = new Map<string, { at: number; v: { items: number; bytes: number; quickBytes: number } | null }>();

/** The duration estimate for the dialog (the catalog count is cached for a minute). */
export function checkEstimate(setId: string, fresh = false) {
  let e = estimates.get(setId);
  if (!e || fresh || Date.now() - e.at > 60_000) estimates.set(setId, (e = { at: Date.now(), v: subtree(setId) }));
  const t = e.v;
  if (!t) return null;
  const r = rates();
  const perItem = t.items * r.quick;
  return {
    items: t.items,
    bytes: t.bytes,
    /** What a Quick check downloads: up to the first 4 MiB of every file (most of a set of small files). */
    quickBytes: t.quickBytes,
    quickSec: Math.round(perItem + t.quickBytes / r.fullBps),
    fullSec: Math.round(perItem + t.bytes / r.fullBps),
    confirmAbove: 10_000,
  };
}

function learnRate(job: Job) {
  const secs = job.activeMs / 1000;
  if (job.checked < 200 || secs <= 0) return;
  const r = rates();
  const t = subtree(job.setId);
  if (job.level === 'quick') {
    // The time per item without the first-block downloads (those are estimated from the bytes).
    const own = Math.max(0.02, (secs - (t?.quickBytes ?? 0) / r.fullBps) / job.checked);
    r.quick = +(0.5 * r.quick + 0.5 * own).toFixed(4);
  } else {
    const content = secs - job.checked * r.quick;
    if (t && t.bytes > 50_000_000 && content > 0) r.fullBps = Math.round(0.5 * r.fullBps + 0.5 * Math.min(100e6, Math.max(250e3, t.bytes / content)));
  }
  meta.set(RATE_KEY, JSON.stringify(r));
}

/* ---------------- expected structure ---------------- */

/** The set's folder as the catalog knows it: rel paths below the set's subfolder (whole tree). */
export function expectedTree(setId: string, subfolder: string): ExpectedNode {
  const root: ExpectedNode = { name: subfolder, children: [] };
  const index = new Map<string, ExpectedNode>([['', root]]);
  const ensureDir = (rel: string): ExpectedNode => {
    let n = index.get(rel);
    if (n) return n;
    const i = rel.lastIndexOf('/');
    const parent = ensureDir(i < 0 ? '' : rel.slice(0, i));
    n = { name: rel.slice(i + 1), children: [] };
    parent.children!.push(n);
    index.set(rel, n);
    return n;
  };
  const rows = getDb().prepare('SELECT rel, kind, size, sha1 FROM backup_catalog WHERE set_id = ?').all(setId) as {
    rel: string;
    kind: 'file' | 'dir';
    size: number | null;
    sha1: string | null;
  }[];
  const prefix = `${subfolder}/`;
  for (const r of rows) {
    if (!r.rel.startsWith(prefix)) continue;
    const rel = r.rel.slice(prefix.length);
    if (r.kind === 'dir') {
      ensureDir(rel);
      continue;
    }
    const i = rel.lastIndexOf('/');
    const parent = ensureDir(i < 0 ? '' : rel.slice(0, i));
    parent.children!.push(fileNode(rel.slice(i + 1), r));
  }
  return root;
}

const fileNode = (name: string, r: { size: number | null; sha1: string | null }): ExpectedNode => ({
  name,
  ...(r.sha1 && { expectedSha1: r.sha1 }),
  ...(r.size != null && r.size >= 0 && { expectedSizeInBytes: r.size }),
});

/**
 * One folder's direct children as the catalog knows them (subfolders without their
 * content). The filtering runs in SQLite: on a set with 400,000 items no row object
 * is built for anything deeper than the folder's own children.
 */
/** Whether the record still has the folder (its own row, or anything inside it). */
function inRecord(setId: string, subfolder: string, rel: string): boolean {
  const path = `${subfolder}/${rel}`;
  return !!getDb().prepare('SELECT 1 FROM backup_catalog WHERE set_id = ? AND (rel = ? OR (rel >= ? AND rel < ?)) LIMIT 1').get(setId, path, `${path}/`, `${path}0`);
}

export function expectedFolder(setId: string, subfolder: string, rel: string): ExpectedNode {
  const prefix = `${subfolder}/${rel ? `${rel}/` : ''}`;
  const node: ExpectedNode = { name: rel ? rel.slice(rel.lastIndexOf('/') + 1) : subfolder, children: [] };
  const db = getDb();
  // substr counts characters (code points), not UTF-16 units: an emoji is one.
  const from = [...prefix].length + 1;
  const range = [setId, prefix, `${prefix.slice(0, -1)}0`, from] as const;
  const files = db
    .prepare("SELECT substr(rel, ?4) AS name, size, sha1 FROM backup_catalog WHERE set_id = ?1 AND rel >= ?2 AND rel < ?3 AND kind = 'file' AND instr(substr(rel, ?4), '/') = 0")
    .all(...range) as { name: string; size: number | null; sha1: string | null }[];
  for (const f of files) node.children!.push(fileNode(f.name, f));
  // Subfolders: their own rows, and the first segment of anything deeper (a folder
  // without its own row still exists on Drive).
  const dirs = db
    .prepare(
      "SELECT DISTINCT CASE WHEN instr(substr(rel, ?4), '/') = 0 THEN substr(rel, ?4) ELSE substr(rel, ?4, instr(substr(rel, ?4), '/') - 1) END AS name FROM backup_catalog WHERE set_id = ?1 AND rel >= ?2 AND rel < ?3 AND (kind = 'dir' OR instr(substr(rel, ?4), '/') > 0)",
    )
    .all(...range) as { name: string }[];
  for (const d of dirs) node.children!.push({ name: d.name, children: [] });
  return node;
}

/**
 * Missing and unexpected children of a folder (the SDK's verifyExpectedNodeChildren,
 * which compares in O(n²): a folder with 30,000 items would block the server).
 * A child whose name cannot be decrypted is always unexpected.
 */
export function compareFolder(folderUid: string, kids: CheckNode[], expected: ExpectedNode): VerifyTreeResult[] {
  const out: VerifyTreeResult[] = [];
  const actual = new Set(kids.map((k) => k.name).filter((x): x is string => x != null));
  const wanted = new Set((expected.children ?? []).map((c) => c.name));
  for (const name of wanted) if (!actual.has(name)) out.push({ type: 'expected_structure_missing_node', name, parentUid: folderUid });
  for (const k of kids)
    if (k.name == null || !wanted.has(k.name)) out.push({ type: 'expected_structure_unexpected_node', name: k.name ?? undefined, nodeUid: k.uid, parentUid: folderUid });
  return out;
}

/* ---------------- findings ---------------- */

const CATEGORY: Record<string, Category> = {
  expected_structure_integrity_error: 'differ',
  expected_structure_missing_node: 'missing',
  expected_structure_unexpected_node: 'extra',
  degraded_node: 'decrypt',
  unverified_author: 'signature',
  extended_attributes_error: 'metadata',
  extended_attributes_missing_field: 'metadata',
  content_integrity_error: 'content',
  content_download_error: 'content',
  content_file_missing_revision: 'content',
  http_error: 'unreachable',
  sdk_error: 'unreachable',
  fatal_error: 'fatal',
};
const SERIOUS: Category[] = ['differ', 'missing', 'content', 'decrypt', 'signature', 'metadata', 'fatal', 'unreachable'];
/** Results that can come from a passing network problem: the node is checked once more. */
const TRANSIENT = new Set(['sdk_error', 'http_error', 'content_download_error']);

const n = (x: number, one: string, many: string) => `${x.toLocaleString('en')} ${x === 1 ? one : many}`;

/** Plain-words lines for the dialog and the run message. */
export function describeCounts(c: Partial<Record<Category, number>>): string[] {
  const out: string[] = [];
  if (c.differ) out.push(`${n(c.differ, 'file differs', 'files differ')} from the backup record.`);
  if (c.missing) out.push(`${n(c.missing, 'item', 'items')} of the backup record ${c.missing === 1 ? 'is' : 'are'} missing on Drive.`);
  if (c.content) out.push(`${n(c.content, 'file', 'files')} could not be read back correctly.`);
  if (c.decrypt) out.push(`${n(c.decrypt, 'item', 'items')} cannot be decrypted.`);
  if (c.signature) out.push(`${n(c.signature, 'item has', 'items have')} a signature that could not be verified.`);
  if (c.metadata) out.push(`${n(c.metadata, 'file has', 'files have')} damaged or missing checksum metadata.`);
  if (c.unreachable) out.push(`Proton could not be reached for ${n(c.unreachable, 'item', 'items')}. Check again later.`);
  if (c.fatal) out.push('The check stopped early. Details are in the diagnostics export.');
  if (c.extra)
    out.push(`${n(c.extra, 'item', 'items')} on Drive ${c.extra === 1 ? 'is' : 'are'} not in the backup record (for example files excluded later). This is not an error.`);
  return out;
}

interface Folder {
  rel: string;
  node_uid: string;
  state: 'pending' | 'listed' | 'done';
  after: string | null;
  expected: number;
  split: number;
}

type Tally = {
  counts: Partial<Record<Category, number>>;
  samples: Partial<Record<Category, string[]>>;
};

function tally(t: Tally, rs: VerifyTreeResult[], f: Folder) {
  for (const r of rs) {
    const cat = CATEGORY[r.type];
    if (!cat) continue;
    // Folders continued in "<name> · part N": which part holds a file is not
    // recorded, so structure findings inside them are not meaningful.
    if (f.split && (cat === 'missing' || cat === 'extra' || cat === 'differ')) continue;
    if (cat === 'extra' && r.name && / · part \d+$/.test(r.name)) continue;
    t.counts[cat] = (t.counts[cat] ?? 0) + 1;
    const list = (t.samples[cat] ??= []);
    if (list.length < 20 && r.name) list.push(f.rel ? `${f.rel}/${r.name}` : r.name);
  }
}

function merge(job: Job, t: Tally) {
  for (const [k, v] of Object.entries(t.counts) as [Category, number][]) job.counts[k] = (job.counts[k] ?? 0) + v;
  for (const [k, v] of Object.entries(t.samples) as [Category, string[]][]) {
    const list = (job.samples[k] ??= []);
    for (const x of v) if (list.length < 20) list.push(x);
  }
}

/* ---------------- start / stop / resume ---------------- */

export type StartResult = { ok: true; resumed?: boolean } | { ok: false; status: number; error: string };

/** Start a check, or continue this set's interrupted one. One at a time for the app. */
export function startCheck(setId: string, level: CheckLevel): StartResult {
  const set = backupSets.get(setId);
  if (!set) return { ok: false, status: 404, error: 'not found' };
  if (st.live?.job.setId === setId) return { ok: false, status: 409, error: 'This set is already being checked.' };
  if (st.live) return { ok: false, status: 409, error: 'Another set is being checked. Start this one when it finishes.' };
  const other = persistedJob();
  if (other && other.setId !== setId) return { ok: false, status: 409, error: 'The check of another set continues after the restart. Stop it first or wait until it finishes.' };
  if (other) {
    launch(other, true);
    return { ok: true, resumed: true };
  }
  if (!set.folderUid) return { ok: false, status: 409, error: 'Run the set once first: there is nothing on Drive to check yet.' };
  const job: Job = {
    setId,
    level,
    startedAt: Date.now(),
    total: subtree(setId)?.items ?? 1,
    checked: 0,
    counts: {},
    samples: {},
    requests: 0,
    activeMs: 0,
    resumed: 0,
    folderUid: set.folderUid,
    sub: set.targetSubfolder,
  };
  const split = splitUids(setId);
  tx(() => {
    getDb().prepare('DELETE FROM drive_check_folders WHERE set_id = ?').run(setId);
    getDb()
      .prepare("INSERT INTO drive_check_folders (set_id, rel, node_uid, state, after, expected, split) VALUES (?, '', ?, 'pending', NULL, 1, ?)")
      .run(setId, set.folderUid, split.has(set.folderUid!) ? 1 : 0);
    meta.set(jobKey(setId), JSON.stringify(job));
  });
  launch(job, false);
  return { ok: true };
}

/** Stop: the check ends now and keeps what it found as a stopped result. */
export function cancelCheck(setId: string): boolean {
  if (st.live?.job.setId === setId) {
    st.live.ctrl.abort('user');
    return true;
  }
  const job = readJob(setId);
  if (!job) return false;
  finish(job, { cancelled: true });
  return true;
}

/** Container stop: end the worker, keep the job for the next start. */
export async function suspendChecks(waitMs = 5_000) {
  const l = st.live;
  if (!l) return;
  l.ctrl.abort('shutdown');
  await Promise.race([l.done, new Promise((r) => setTimeout(r, waitMs))]);
}

/** Scheduler tick: continue a check that a restart (or a lost session) interrupted. */
export async function resumeChecks(): Promise<boolean> {
  if (st.live) return false;
  const first = persistedJob();
  if (!first) return false;
  if (!backupSets.get(first.setId)) {
    dropJob(first.setId);
    return false;
  }
  const rt = await runtime().catch(() => null);
  if (!rt?.hasSession() || st.live) return false;
  // Read it again: the user may have stopped it while the runtime started.
  const job = readJob(first.setId);
  if (!job) return false;
  launch(job, true);
  return true;
}

function launch(job: Job, resumed: boolean) {
  if (resumed) {
    job.resumed++;
    meta.set(jobKey(job.setId), JSON.stringify(job));
  }
  const live: Live = {
    job,
    ctrl: new AbortController(),
    paused: null,
    pausedSince: null,
    pausedMs: 0,
    base: { activeMs: job.activeMs, at: Date.now(), requests: job.requests },
    done: Promise.resolve(),
    closed: false,
  };
  st.live = live;
  st.backoff.seen = -1; // count Proton's answers from now on, not from before this check
  live.done = work(live)
    .catch((e) => console.error('[drive-check]', e))
    .finally(() => {
      if (st.live === live) st.live = null;
    });
}

function finish(job: Job, o: { cancelled?: boolean; error?: string }) {
  const serious = SERIOUS.some((c) => job.counts[c]);
  const done = !o.cancelled && !o.error;
  const messages = o.error ? [`The check could not run: ${o.error.slice(0, 200)}`] : describeCounts(job.counts);
  if (o.cancelled)
    messages.unshift(`Stopped after ${job.checked.toLocaleString('en')} of ${Math.max(job.total, job.checked).toLocaleString('en')} items. Nothing is known about the rest.`);
  const result: CheckResult = {
    level: job.level,
    at: Date.now(),
    ms: job.activeMs,
    requests: job.requests,
    checkedNodes: job.checked,
    total: job.total,
    counts: job.counts,
    samples: job.samples,
    messages,
    ok: done && !serious,
    ...(o.cancelled && { cancelled: true }),
    ...(o.error && { error: o.error.slice(0, 200) }),
    ...(job.resumed && { resumed: job.resumed }),
  };
  tx(() => {
    getDb().prepare('DELETE FROM drive_check_folders WHERE set_id = ?').run(job.setId);
    meta.delete(jobKey(job.setId));
    meta.set(resultKey(job.setId), JSON.stringify(result));
  });
  if (done) learnRate(job);
}

/** Folders continued in "<name> · part N" and their parts (all of them, no display limit). */
function splitUids(setId: string): Set<string> {
  const split = new Set<string>();
  const rows = getDb()
    .prepare('SELECT p.node_uid AS part, c.node_uid AS dir FROM drive_parts p LEFT JOIN backup_catalog c ON c.set_id = p.set_id AND c.rel = p.rel WHERE p.set_id = ?')
    .all(setId) as { part: string | null; dir: string | null }[];
  for (const r of rows) {
    if (r.part) split.add(r.part);
    if (r.dir) split.add(r.dir);
  }
  return split;
}

/* ---------------- the worker ---------------- */

/** The folder the check walks from (for jobs saved before the job kept the set's folder). */
const rootUid = (setId: string) =>
  (getDb().prepare("SELECT node_uid FROM drive_check_folders WHERE set_id = ? AND rel = ''").get(setId) as { node_uid: string } | undefined)?.node_uid ?? null;

class Stopped extends Error {}
/** The set's target or folder changed during the check: what was expected no longer applies. */
class SetChanged extends Error {}

const TRANSIENT_CODES = new Set(['NETWORK', 'SERVER', 'RATE_LIMITED', 'UNKNOWN', 'CANCELLED']);
const transientError = (e: unknown) => !(e instanceof DriveError) || TRANSIENT_CODES.has(e.code);
/** How long a stopped check waits for the folders in work. */
const DRAIN_MS = 5_000;
/** Retries while Proton seems unreachable, each after a growing back-off (≈ 2 h in all), before an item counts as unreachable. */
const OUTAGE_TRIES = 20;

async function work(l: Live) {
  const { job, ctrl } = l;
  const signal = ctrl.signal;
  const set = backupSets.get(job.setId);
  if (!set) return dropJob(job.setId);
  let session: CheckSession | null = null;
  const rt = await runtime();
  const reqAtStart = rt.requestStats().total;
  // Nothing is written once the job is closed (finished, stopped, deleted).
  const gone = () => l.closed || signal.reason === 'deleted';
  const save = () => {
    if (gone()) return;
    job.activeMs = Math.max(0, activeMs(l));
    job.requests = l.base.requests + (rt.requestStats().total - reqAtStart);
    meta.set(jobKey(job.setId), JSON.stringify(job));
  };
  const close = () => {
    save();
    l.closed = true;
  };
  let failure: { e: unknown } | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!rt.openCheck) throw new Error('This build cannot check on Drive.');
    session = rt.openCheck({ content: job.level === 'full' ? true : 'peakOnly', signal });
    let wake = () => {};
    let drained: Promise<unknown> | null = null;
    let drainOver = false;
    signal.addEventListener('abort', () => wake(), { once: true }); // the loop may be waiting on folders that hang
    const ctx: Ctx = {
      l,
      s: session,
      set: { id: set.id, sub: job.sub ?? set.targetSubfolder, folderUid: job.folderUid ?? rootUid(job.setId) ?? set.folderUid },
      split: splitUids(job.setId),
      save,
      gone,
      rt,
      slots: { active: 0, waiting: [] },
      listed: () => wake(),
      dropped: new Map(),
      relatedEver: new Set(relatedSets(job.setId)),
      startClaims: 0,
      valid: new Map(),
      parents: new Map(),
    };
    ctx.startClaims = claimCount([...ctx.relatedEver]);
    // A pool of folders: a new one starts as soon as one ends (a subfolder is
    // pending as soon as its parent's listing is committed). The first failure
    // stops everything (siblings via the abort); all folders in work end before
    // the job is closed, so none writes after that.
    const inWork = new Map<string, Promise<void>>();
    const next = getDb().prepare("SELECT rel, node_uid, state, after, expected, split FROM drive_check_folders WHERE set_id = ? AND state != 'done' ORDER BY rel LIMIT ?");
    for (;;) {
      if (!failure && signal.aborted) failure = { e: new Stopped() };
      if (!failure) {
        const rows = next.all(job.setId, FOLDER_PARALLEL + inWork.size) as unknown as Folder[];
        for (const f of rows) {
          if (inWork.size >= FOLDER_PARALLEL) break;
          if (inWork.has(f.rel)) continue;
          inWork.set(
            f.rel,
            folder(ctx, f)
              .catch((e) => {
                failure ??= { e };
                if (!signal.aborted) ctrl.abort('error');
              })
              .finally(() => inWork.delete(f.rel)),
          );
        }
      }
      if (!inWork.size) break;
      // Once stopped, wait a few seconds for the folders in work (they save what is
      // done), not for SDK calls that may hang until their timeouts: a closed job
      // takes no late writes.
      if (signal.aborted && !drained) {
        // At a container stop shorter than suspendChecks waits, so the last save still happens.
        const ms = signal.reason === 'shutdown' ? DRAIN_MS / 2 : DRAIN_MS;
        drained = new Promise<void>((r) => (drainTimer = setTimeout(r, ms))).then(() => (drainOver = true));
      }
      const waits: Promise<unknown>[] = [...inWork.values(), new Promise<void>((r) => (wake = r))];
      if (drained) waits.push(drained);
      await Promise.race(waits);
      if (drainOver) break;
    }
    if (failure) throw failure.e;
    checkSet(ctx);
    if (ctx.set.folderUid) {
      // The set's folder may have gone to the trash after its own row was done.
      const root = await retry(ctx, () => session!.node(ctx.set.folderUid!, signal)).catch((e) => {
        if (e instanceof DriveError && e.code === 'NOT_FOUND') {
          checkSet(ctx);
          throw new FolderTrashed();
        }
        throw e;
      });
      session.release([root]);
      if (root.trashed) {
        checkSet(ctx);
        throw new FolderTrashed();
      }
      checkSet(ctx); // the set may have been edited while that read waited
    }
    // Complete only if the walk really covered the set: the folder table must hold
    // the set's folder and nothing may be left. An empty table is never "ok".
    const rows = getDb().prepare("SELECT COUNT(*) AS n, SUM(state = 'done') AS d, SUM(rel = '') AS root FROM drive_check_folders WHERE set_id = ?").get(job.setId) as {
      n: number;
      d: number | null;
      root: number | null;
    };
    if (l.closed) return; // deleted meanwhile
    close();
    if (!rows.n || !rows.root || rows.d !== rows.n) return finish(job, { error: 'The check lost track of its progress. Start it again.' });
    finish(job, {});
  } catch (e) {
    const why = signal.reason;
    if (!signal.aborted) ctrl.abort('error'); // nothing in work may go on
    if (why === 'deleted' || l.closed) return; // deleted (also after a Stop): nothing is written
    close();
    if (why === 'user') return finish(job, { cancelled: true });
    if (why === 'shutdown') return; // the job stays for the next start
    if (e instanceof DriveError && e.code === 'UNAUTHENTICATED') return; // continues after the next sign-in
    if (e instanceof FolderTrashed) return finish(job, { error: "The set's folder on Drive is in the trash or gone. Restore it or run the set, then check again." });
    if (e instanceof RootUnreachable) return finish(job, { error: `Proton could not read the set's folder on Drive (${e.message}). Check again later.` });
    if (e instanceof SetChanged) return finish(job, { error: 'The set was changed during the check (its folder on Drive or its target). Start the check again.' });
    if (e instanceof Stopped) return finish(job, { error: 'The check stopped unexpectedly. Start it again.' });
    finish(job, { error: e instanceof Error ? e.message : String(e) });
  } finally {
    clearTimeout(drainTimer);
    session?.dispose();
  }
}

interface Ctx {
  l: Live;
  s: CheckSession;
  set: { id: string; sub: string; folderUid: string | null };
  split: Set<string>;
  save: () => void;
  gone: () => boolean;
  rt: { requestStats(): { byStatus?: Record<string, number> }; hasSession(): boolean };
  slots: { active: number; waiting: (() => void)[] };
  /** A folder's listing is committed: its subfolders can start. */
  listed: () => void;
  /** How often an item's result was dropped because a run of a related set crossed it. */
  dropped: Map<string, number>;
  /** Every set that was related at some point of this worker (never shrinks, so claim sums only grow). */
  relatedEver: Set<string>;
  /** Claims of the related sets when this worker started: a difference means a run crossed the check. */
  startClaims: number;
  /** Folder nodes found not trashed, with the claim count at the time (valid until the next run). */
  valid: Map<string, number>;
  /** Current folder names in a parent, with the claim count at the time (relocation without a listing per child). */
  parents: Map<string, { at: number; byName: Map<string, string> }>;
}

/** This set and every set (Versioned ones too) whose Drive folder contains or lies inside its folder. */
function relatedSets(setId: string): string[] {
  const folderOf = (targetPath: string, name: string) => `${normalizeProtonPath(targetPath).replace(/\/+$/, '')}/${name}/`;
  const me = backupSets.get(setId);
  if (!me) return [setId];
  const mine = folderOf(me.targetPath, me.targetSubfolder);
  const near = (f: string) => f.startsWith(mine) || mine.startsWith(f);
  return [
    ...backupSets
      .all()
      .filter((s) => s.id === setId || near(folderOf(s.targetPath, s.targetSubfolder)))
      .map((s) => s.id),
    ...archiveSets
      .all()
      .filter((a) => near(folderOf(a.targetPath, a.folderName)))
      .map((a) => a.id),
  ];
}

/** The folder row's node moved or went to the trash since it was listed (a run of the set). */
class StaleFolder extends Error {}
/** The set's own folder is in the Drive trash. */
class FolderTrashed extends Error {}
/** The set's own folder cannot be read (after the outage retries): the check ends instead of writing off folder by folder. */
class RootUnreachable extends Error {}

const parentRel = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
/** The node of the folder row's parent row (where the folder was listed). */
const parentNode = (setId: string, rel: string) =>
  (getDb().prepare('SELECT node_uid FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(setId, parentRel(rel)) as { node_uid: string } | undefined)?.node_uid ?? null;

/** Find the folder by its name in its parent's current listing; null if it is not there. */
async function relocate(ctx: Ctx, rel: string, oldUid: string, claims: number): Promise<string | null> {
  const name = baseName(rel);
  if (name === `#${oldUid}`) return null; // a name that could not be decrypted
  const parent = parentNode(ctx.l.job.setId, rel);
  if (!parent) return null;
  let names = ctx.parents.get(parent);
  if (!names || names.at !== claims) {
    const signal = ctx.l.ctrl.signal;
    try {
      const p = await retry(ctx, () => ctx.s.node(parent, signal));
      try {
        const byName = new Map<string, string>();
        if (!p.trashed) {
          const kids = await retry(ctx, () => ctx.s.children(p, signal));
          ctx.s.release(kids);
          for (const k of kids) if (k.folder && !k.trashed && k.name != null) byName.set(k.name, k.uid);
        }
        ctx.parents.set(parent, (names = { at: claims, byName }));
      } finally {
        ctx.s.release([p]);
      }
    } catch (e) {
      if (e instanceof Stopped || (e instanceof DriveError && e.code === 'UNAUTHENTICATED')) throw e;
      return null; // the parent cannot be read: treated like a folder that is gone
    }
  }
  const uid = names.byName.get(name);
  return uid && uid !== oldUid ? uid : null;
}

const baseName = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1);

/** The row is still being walked under this node (not started over, not closed). */
const owns = (setId: string, rel: string, uid: string) =>
  !!getDb().prepare("SELECT 1 FROM drive_check_folders WHERE set_id = ? AND rel = ? AND node_uid = ? AND state != 'done'").get(setId, rel, uid);
const holds = (setId: string, rel: string, uid: string) =>
  !!getDb().prepare('SELECT 1 FROM drive_check_folders WHERE set_id = ? AND rel = ? AND node_uid = ?').get(setId, rel, uid);

/**
 * Start a folder row over under a new node (or close it when gone): its rows below
 * go, its walk starts again. Only if the row still has the node the caller saw and
 * the caller's own row still exists — another walk may have done it already.
 */
function restartRow(ctx: Ctx, rel: string, oldUid: string, uid: string | null, finding: boolean, by: Folder): boolean {
  if (ctx.gone()) return false;
  const db = getDb();
  const job = ctx.l.job;
  return tx(() => {
    if (!owns(job.setId, by.rel, by.node_uid) || !holds(job.setId, rel, oldUid)) return false;
    db.prepare('DELETE FROM drive_check_folders WHERE set_id = ? AND rel >= ? AND rel < ?').run(job.setId, `${rel}/`, `${rel}0`);
    if (uid) db.prepare("UPDATE drive_check_folders SET node_uid = ?, state = 'pending', after = NULL WHERE set_id = ? AND rel = ?").run(uid, job.setId, rel);
    else {
      if (finding) {
        const t: Tally = { counts: {}, samples: {} };
        tally(t, [{ type: 'sdk_error', name: rel }], { rel: '' } as Folder);
        merge(job, t);
      }
      db.prepare("UPDATE drive_check_folders SET state = 'done' WHERE set_id = ? AND rel = ?").run(job.setId, rel);
    }
    ctx.save();
    ctx.listed();
    return true;
  });
}

/**
 * After a run crossed the check: a folder inside a trashed (or replaced) folder must
 * not be walked. Each ancestor row's node is read once per run; a trashed one is
 * looked up again by name and its rows start over. Returns false when this folder's
 * row was dropped that way.
 */
async function ancestorsLive(ctx: Ctx, f: Folder, claims: number): Promise<boolean> {
  const db = getDb();
  const job = ctx.l.job;
  const signal = ctx.l.ctrl.signal;
  // From the set's folder down: a folder is looked up again only in a parent that was checked first
  // (a parent replaced too starts over, and this folder with it).
  const rels: string[] = [];
  for (let rel = parentRel(f.rel); ; rel = parentRel(rel)) {
    rels.unshift(rel);
    if (rel === '') break;
  }
  for (const rel of rels) {
    const row = db.prepare('SELECT node_uid FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(job.setId, rel) as { node_uid: string } | undefined;
    if (!row) {
      // An ancestor's rows were dropped meanwhile: this row is an orphan and goes too.
      if (!ctx.gone()) db.prepare('DELETE FROM drive_check_folders WHERE set_id = ? AND rel = ? AND node_uid = ?').run(job.setId, f.rel, f.node_uid);
      return false;
    }
    const key = `${row.node_uid}@${rel}`; // a node is checked at its place: a moved one is valid only where it is now
    if (ctx.valid.get(key) !== claims) {
      let stale = false;
      let unreadable = false;
      try {
        const n = await retry(ctx, () => ctx.s.node(row.node_uid, signal));
        ctx.s.release([n]);
        stale =
          !!n.trashed ||
          (rel !== '' && n.name != null && n.name !== baseName(rel)) ||
          (rel !== '' && n.parentUid != null && n.parentUid !== (parentNode(job.setId, rel) ?? n.parentUid));
      } catch (e) {
        if (e instanceof Stopped || (e instanceof DriveError && e.code === 'UNAUTHENTICATED')) throw e;
        const gone = e instanceof DriveError && e.code === 'NOT_FOUND';
        if (rel === '' && !gone) throw new RootUnreachable(e instanceof Error ? e.message : String(e)); // unreachable, not gone
        stale = true;
        unreadable = !gone; // it exists but cannot be read: whatever is below is unchecked
      }
      if (stale) {
        if (rel === '') {
          checkSet(ctx); // a retargeted set is "changed", not "in the trash"
          throw new FolderTrashed();
        }
        const uid = await relocate(ctx, rel, row.node_uid, claims);
        // Not found, but a run started meanwhile (it may have created it again): decide after that run; this walk is picked up again.
        if (!uid && claimCount([...ctx.relatedEver]) !== claims) return false;
        restartRow(ctx, rel, row.node_uid, uid, unreadable || (!uid && inRecord(ctx.set.id, ctx.set.sub, rel)), f);
        return false;
      }
      ctx.valid.set(key, claims);
    }
  }
  return true;
}

const sortKey = (c: CheckNode) => (c.name != null ? `0${c.name}` : `1${c.uid}`);
const childRel = (f: Folder, c: CheckNode) => {
  const name = c.name ?? `#${c.uid}`;
  return f.rel ? `${f.rel}/${name}` : name;
};

/** Pause while any set runs, restores or downloads, or Proton pushes back; returns when the check may start a node. */
async function gate(ctx: Ctx) {
  const l = ctx.l;
  for (;;) {
    if (l.ctrl.signal.aborted) throw new Stopped();
    noteErrors(ctx);
    const reason: PauseReason | null = anyBackupSetBusy() ? 'backup' : st.now() < st.backoff.until ? 'proton' : null;
    if (!reason) {
      if (l.pausedSince) {
        l.pausedMs += Date.now() - l.pausedSince;
        l.pausedSince = null;
      }
      l.paused = null;
      return;
    }
    if (!l.pausedSince) l.pausedSince = Date.now();
    l.paused = reason;
    await st.sleep(1_000, l.ctrl.signal);
  }
}

/** Start or extend a back-off: once per back-off window, so a burst of errors doubles it only once. */
function backOff() {
  const b = st.backoff;
  const now = st.now();
  if (now < b.until) return;
  b.ms = Math.min(BACKOFF_MAX, Math.max(BACKOFF_MIN, b.ms * 2));
  b.until = now + b.ms;
  b.slowUntil = b.until + SLOW_FOR;
  b.lastBad = now;
}

/** New 429 or 5xx answers since the last look: back off, then one node at a time for a while. */
function noteErrors(ctx: Ctx) {
  const by = ctx.rt.requestStats().byStatus ?? {};
  let bad = 0;
  for (const [code, v] of Object.entries(by)) if (code === '429' || code.startsWith('5')) bad += v;
  const b = st.backoff;
  if (b.seen >= 0 && bad > b.seen) backOff();
  else if (b.ms && st.now() > b.slowUntil + SLOW_FOR) b.ms = 0; // calm for a while after the slow phase: start the ladder again
  b.seen = bad;
}

const limit = () => (st.now() < st.backoff.slowUntil ? 1 : NODE_PARALLEL);

/** A place among the NODE_PARALLEL items in work; waiters keep their order (the commit point moves in that order). */
async function slot(ctx: Ctx) {
  let woken = false;
  for (;;) {
    try {
      await gate(ctx);
    } catch (e) {
      ctx.slots.waiting.shift()?.(); // pass the wake-up on, or the next waiter never leaves
      throw e;
    }
    if (ctx.slots.active < limit()) {
      ctx.slots.active++;
      return;
    }
    await new Promise<void>((r) => (woken ? ctx.slots.waiting.unshift(r) : ctx.slots.waiting.push(r)));
    woken = true;
  }
}

function free(ctx: Ctx) {
  ctx.slots.active--;
  // Wake as many as may run now (after a slow phase, more than one).
  for (let n = limit() - ctx.slots.active; n > 0 && ctx.slots.waiting.length; n--) ctx.slots.waiting.shift()!();
}

/**
 * A Drive call with retries. Stop and sign-out end it, a node that is gone ends it.
 * Passing errors back off (growing); while Proton seems unreachable the folder
 * waits (≈ 2 h in all) instead of being written off.
 */
async function retry<T>(ctx: Ctx, fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    do await gate(ctx);
    while (anyBackupSetBusy()); // a run claimed between the gate and here: wait for it too
    try {
      return await fn();
    } catch (e) {
      if (ctx.l.ctrl.signal.aborted) throw new Stopped();
      if (e instanceof DriveError && (e.code === 'UNAUTHENTICATED' || e.code === 'NOT_FOUND')) throw e;
      if (!ctx.rt.hasSession()) throw new DriveError('UNAUTHENTICATED', 'Proton login required');
      if (!transientError(e) && i >= FOLDER_TRIES) throw e;
      if (i >= OUTAGE_TRIES) throw e;
      noteErrors(ctx);
      if (i < FOLDER_TRIES) await st.sleep(Math.min(60_000, 2_000 * 2 ** i), ctx.l.ctrl.signal);
      else if (await protonAnswers(ctx))
        throw e; // only this folder fails: not an outage
      else backOff();
    }
  }
}

/** Whether Proton answers at all (the set's folder can be read). */
async function protonAnswers(ctx: Ctx): Promise<boolean> {
  const signal = ctx.l.ctrl.signal;
  const ok = await ctx.s
    .node(ctx.set.folderUid ?? '', signal)
    .then((n) => (ctx.s.release([n]), true))
    .catch((e) => {
      if (e instanceof DriveError && e.code === 'UNAUTHENTICATED') throw e; // continues after the next sign-in
      return !transientError(e);
    });
  if (signal.aborted) throw new Stopped();
  return ok;
}

/** The set must still be the one the check started with. */
function checkSet(ctx: Ctx) {
  const cur = backupSets.get(ctx.set.id);
  if (!cur) {
    ctx.l.ctrl.abort('deleted');
    throw new Stopped();
  }
  if (cur.targetSubfolder !== ctx.set.sub || cur.folderUid !== ctx.set.folderUid) throw new SetChanged();
}

/** `relocatedAt`: the claim count of the look-up that found this folder's node (set only right after that look-up). */
async function folder(ctx: Ctx, f: Folder, relocatedAt: number | null = null): Promise<void> {
  const relocated = relocatedAt != null;
  const { l, s } = ctx;
  const job = l.job;
  const db = getDb();
  checkSet(ctx);
  // A run (or edit) of this set, or of a set nested with it (looked up now: sets
  // change), that starts after the listing may change the folder: then it is
  // listed again (from its checkpoint).
  // Sets that stop being related (deleted, retargeted) stay counted, so the sum only grows.
  for (const id of relatedSets(job.setId)) ctx.relatedEver.add(id);
  const related = [...ctx.relatedEver];
  let epoch = claimCount(related);
  const changed = () => claimCount(related) !== epoch;
  let node: CheckNode | null = null;
  let kids: CheckNode[];
  try {
    const n = (node = await retry(ctx, () => {
      epoch = claimCount(related); // when the gate opened: claims during a pause cost no listing
      return s.node(f.node_uid, l.ctrl.signal);
    }));
    if (f.rel === '') {
      if (n.trashed) {
        checkSet(ctx);
        throw new FolderTrashed();
      }
    } else if (n.trashed || (n.name != null && n.name !== baseName(f.rel)) || (n.parentUid != null && n.parentUid !== (parentNode(job.setId, f.rel) ?? n.parentUid)))
      throw new StaleFolder();
    else if ((job.resumed || claimCount(related) !== ctx.startClaims) && !(await ancestorsLive(ctx, f, claimCount(related)))) {
      s.release([n]);
      node = null;
      return; // an ancestor was replaced: its rows start over
    }
    kids = await retry(ctx, () => s.children(n, l.ctrl.signal));
  } catch (err) {
    let e = err;
    let stale = false;
    if (node) s.release([node]);
    if (e instanceof Stopped || e instanceof FolderTrashed || e instanceof RootUnreachable || e instanceof SetChanged || (e instanceof DriveError && e.code === 'UNAUTHENTICATED'))
      throw e;
    if (e instanceof StaleFolder) {
      // Trashed or moved by a run since the parent listed it. An ancestor may have been replaced
      // too: then that one starts over (and this row with it). Else look for the folder under its name again.
      const at = claimCount(related);
      if (relocated && at !== relocatedAt) return; // a run since the look-up: look it up again (the row is picked up again)
      if (!relocated && (job.resumed || at !== ctx.startClaims) && !(await ancestorsLive(ctx, f, at))) return;
      const uid = relocated ? null : await relocate(ctx, f.rel, f.node_uid, at);
      if (uid && !ctx.gone()) {
        // Another folder now: everything below it and its checkpoint start over (unless another walk did it already).
        if (!restartRow(ctx, f.rel, f.node_uid, uid, false, f)) return;
        return folder(ctx, { ...f, node_uid: uid, state: 'pending', after: null }, at);
      }
      // A run that started during these reads may have changed the folder or its parents: decide after it (the row is picked up again).
      if (claimCount(related) !== at) return;
      e = new DriveError('NOT_FOUND', 'moved or trashed since it was listed');
      stale = true;
    }
    // Gone since it was listed and no longer in the record: a backup removed it, nothing to report.
    // Otherwise (gone although expected, or unreachable for hours) it counts as one item Proton could not give us.
    const removed = f.rel !== '' && e instanceof DriveError && e.code === 'NOT_FOUND' && !inRecord(ctx.set.id, ctx.set.sub, f.rel);
    const t: Tally = { counts: {}, samples: {} };
    if (!removed) tally(t, [{ type: 'sdk_error', name: f.rel || ctx.set.sub }], { ...f, rel: '' });
    if (ctx.gone()) return;
    tx(() => {
      if (!db.prepare("UPDATE drive_check_folders SET state = 'done' WHERE set_id = ? AND rel = ? AND node_uid = ? AND state != 'done'").run(job.setId, f.rel, f.node_uid).changes)
        return;
      // Moved away or trashed: what was listed below it is not walked (it is no longer under this path).
      if (stale) db.prepare('DELETE FROM drive_check_folders WHERE set_id = ? AND rel >= ? AND rel < ?').run(job.setId, `${f.rel}/`, `${f.rel}0`);
      merge(job, t);
      ctx.save();
    });
    return;
  }
  let relist = false;
  try {
    checkSet(ctx);
    kids.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
    // Known to the record now, not only when the parent was listed: a run may have added the folder to the record since
    // (then it is compared with the record like any other). Folders split into "· part N" keep their own rules.
    const knownNow = !!f.expected || (f.rel !== '' && !f.split && !f.rel.split('/').some((n) => / · part \d+$/.test(n)) && inRecord(ctx.set.id, ctx.set.sub, f.rel));
    const expected = knownNow ? expectedFolder(ctx.set.id, ctx.set.sub, f.rel) : undefined;
    const byName = new Map((expected?.children ?? []).map((c) => [c.name, c]));
    /** The subfolders to walk (rows that exist already stay as they are). */
    const addSubfolders = () => {
      // A row that waits takes the newest listing (a folder replaced under the same name, an expectation that is new).
      const ins = db.prepare(
        "INSERT INTO drive_check_folders (set_id, rel, node_uid, state, after, expected, split) VALUES (?, ?, ?, 'pending', NULL, ?, ?) ON CONFLICT (set_id, rel) DO UPDATE SET node_uid = excluded.node_uid, expected = excluded.expected, split = excluded.split WHERE state = 'pending'",
      );
      const cur = db.prepare('SELECT node_uid, state FROM drive_check_folders WHERE set_id = ? AND rel = ?');
      for (const c of kids) {
        if (!c.folder) continue;
        const part = c.name != null && / · part \d+$/.test(c.name);
        const known = !!(expected && c.name != null && byName.get(c.name)?.children && !part);
        const rel = childRel(f, c);
        const row = cur.get(job.setId, rel) as { node_uid: string; state: string } | undefined;
        if (row && row.node_uid !== c.uid && row.state !== 'pending') {
          // Replaced by a run after it was walked (or while): the new folder is walked from the start.
          db.prepare('DELETE FROM drive_check_folders WHERE set_id = ? AND rel >= ? AND rel < ?').run(job.setId, `${rel}/`, `${rel}0`);
          db.prepare("UPDATE drive_check_folders SET node_uid = ?, state = 'pending', after = NULL, expected = ?, split = ? WHERE set_id = ? AND rel = ?").run(
            c.uid,
            known ? 1 : 0,
            part || ctx.split.has(c.uid) ? 1 : 0,
            job.setId,
            rel,
          );
          continue;
        }
        ins.run(job.setId, rel, c.uid, known ? 1 : 0, part || ctx.split.has(c.uid) ? 1 : 0);
      }
    };

    if (f.state === 'pending') {
      // The listing step: missing and unexpected children, the subfolders to walk,
      // and (for the set's folder) the folder node itself — one transaction.
      const t: Tally = { counts: {}, samples: {} };
      let checked = 0;
      if (expected) tally(t, compareFolder(node.uid, kids, expected), f);
      if (f.rel === '') {
        await slot(ctx);
        try {
          tally(t, await verifyOnce(ctx, node!, undefined, node!.uid), f);
          checked = 1;
        } finally {
          free(ctx);
        }
      }
      if (ctx.gone()) throw new Stopped();
      if (changed()) {
        relist = true; // a backup ran while the folder was listed: list it again
        return;
      }
      const owned = tx(() => {
        // The row may have started over under another node meanwhile: then this listing does not count.
        if (
          !db.prepare("UPDATE drive_check_folders SET state = 'listed' WHERE set_id = ? AND rel = ? AND node_uid = ? AND state != 'done'").run(job.setId, f.rel, f.node_uid).changes
        )
          return false;
        addSubfolders();
        merge(job, t);
        job.checked += checked;
        ctx.save();
        return true;
      });
      if (!owned) return; // another walk owns this folder now
      ctx.listed();
    } else if (!ctx.gone()) {
      if (changed()) {
        relist = true; // the listing may be from before a change: list again before trusting it
        return;
      }
      // Listed before (restart, or again after a backup): a subfolder that is new since then is walked too.
      // Its structure was compared with the first listing; that is not repeated.
      if (!tx(() => owns(job.setId, f.rel, f.node_uid) && (addSubfolders(), true))) return; // another walk owns it now (or closed it)
      ctx.listed();
    }

    // The children after the checkpoint, NODE_PARALLEL at a time (shared over folders).
    const todo = f.after == null ? kids : kids.filter((c) => sortKey(c) > f.after!);
    const results: (VerifyTreeResult[] | undefined)[] = new Array(todo.length);
    let next = 0; // first child not yet committed
    let lost = false;
    let lastCommit = Date.now();
    /** 'some': when enough is ready; 'flush': everything ready (on the way out); 'all': the folder is through. */
    const commit = (mode: 'some' | 'flush' | 'all') => {
      let end = next;
      while (end < todo.length && results[end]) end++;
      const finished = mode === 'all' && end === todo.length;
      if (end === next && !finished) return;
      if (mode === 'some' && end - next < COMMIT_EVERY && Date.now() - lastCommit < COMMIT_MS) return;
      if (ctx.gone()) return;
      const t: Tally = { counts: {}, samples: {} };
      for (let i = next; i < end; i++) tally(t, results[i]!, f);
      const after = end > 0 ? sortKey(todo[end - 1]) : f.after;
      tx(() => {
        if (
          !db
            .prepare("UPDATE drive_check_folders SET after = ?, state = ? WHERE set_id = ? AND rel = ? AND node_uid = ? AND state != 'done'")
            .run(after, finished ? 'done' : 'listed', job.setId, f.rel, f.node_uid).changes
        ) {
          lost = true; // the row started over under another node: this walk stops
          return;
        }
        merge(job, t);
        job.checked += end - next;
        ctx.save();
      });
      for (let i = next; i < end; i++) results[i] = []; // keep memory small
      next = end;
      lastCommit = Date.now();
    };
    let failure: unknown = null;
    await Promise.all(
      todo.map(async (c, i) => {
        if (failure || relist || lost) return;
        try {
          await slot(ctx);
        } catch (e) {
          failure ??= e;
          return;
        }
        try {
          if (failure || relist || lost) return;
          if (changed()) {
            relist = true; // a backup ran: list again from the checkpoint
            return;
          }
          const r = await verifyOnce(ctx, c, c.name != null ? byName.get(c.name) : undefined, node!.uid);
          if (changed()) {
            relist = true; // a run crossed this check: the result may be from before the change
            // Once per item: a check that takes longer than the gap between runs (a Full check of a huge file) still ends.
            // A result with findings is checked again a few times more: the run may have replaced the item.
            const drops = ctx.dropped.get(c.uid) ?? 0;
            if (drops < (r.length ? 3 : 1)) {
              ctx.dropped.set(c.uid, drops + 1);
              return;
            }
          }
          results[i] = r;
          commit('some');
        } catch (e) {
          failure ??= e;
        } finally {
          free(ctx);
        }
      }),
    );
    if (failure || relist) {
      commit('flush');
      if (failure) throw failure;
    } else commit('all');
  } finally {
    s.release([node, ...kids]);
  }
  if (relist) {
    const row = db.prepare('SELECT rel, node_uid, state, after, expected, split FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(job.setId, f.rel) as unknown as
      Folder | undefined;
    if (row && row.state !== 'done') return folder(ctx, row);
  }
}

/**
 * Check one node. A result that may come from a passing problem is checked again;
 * if Proton itself is unreachable (the parent folder cannot be read either), the
 * check backs off and tries again rather than counting the item. Only an item that
 * fails while Proton answers counts as a finding.
 */
async function verifyOnce(ctx: Ctx, c: CheckNode, expected: ExpectedNode | undefined, parentUid: string): Promise<VerifyTreeResult[]> {
  const signal = ctx.l.ctrl.signal;
  const attempt = async (): Promise<VerifyTreeResult[]> => {
    try {
      return await ctx.s.verify(c, expected, signal);
    } catch (e) {
      if (signal.aborted) throw new Stopped();
      if (e instanceof DriveError && e.code === 'UNAUTHENTICATED') throw e;
      return [{ type: 'sdk_error', name: c.name ?? undefined, nodeUid: c.uid, detail: e instanceof Error ? e.message.slice(0, 100) : 'error' }];
    }
  };
  let answers = false; // Proton answered just before this attempt
  for (let i = 1; ; i++) {
    const r = await attempt();
    if (signal.aborted) throw new Stopped();
    if (!r.some((x) => TRANSIENT.has(x.type))) return r;
    if (!ctx.rt.hasSession()) throw new DriveError('UNAUTHENTICATED', 'Proton login required');
    if (answers || i >= OUTAGE_TRIES) return r;
    noteErrors(ctx);
    if (i > 1) {
      // Failed twice: is Proton there at all? If it is, one more try decides.
      answers = await ctx.s
        .node(parentUid, signal)
        .then((n) => (ctx.s.release([n]), true))
        .catch((e) => {
          if (e instanceof DriveError && e.code === 'UNAUTHENTICATED') throw e;
          return !transientError(e);
        });
      if (signal.aborted) throw new Stopped();
      if (!answers) backOff();
    }
    await gate(ctx);
  }
}

/** For tests: replace the pause clock and the back-off clock, reset the back-off. */
export function setCheckClockForTests(c: { sleep: (ms: number, signal: AbortSignal) => Promise<void>; now: () => number }) {
  st.sleep = c.sleep;
  st.now = c.now;
  st.backoff = { until: 0, ms: 0, slowUntil: 0, lastBad: 0, seen: -1 };
}

/** For tests: the worker of the running check. */
export const checkWorkerForTests = () => st.live?.done ?? null;
