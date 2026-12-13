import { getDb, meta, backupSets, tx } from './db';
import { runtime } from './drive';
import { anyBackupSetBusy, claimCount, isBackupSetBusy } from './backup-lock';
import { normalizeProtonPath } from '@/lib/proton-path';
import { archiveSets } from './archive/sets';
import { catalog } from './catalog';
import type { EventFeed } from './proton/event-feed';
import { DriveError, type CheckEvent, type CheckNode, type CheckSession, type ExpectedNode, type VerifyTreeResult } from './proton/types';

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
 * - Changes on Drive: the job keeps a cursor in Drive's change feed (the SDK's
 *   iterateEvents), taken before the first listing. Every node it lists is in
 *   drive_check_nodes; an event that names one of them (or a folder of the walk, the
 *   set's folder or one of its parents) sends that folder back to be listed again and
 *   the changed item to be checked again. Before a result the feed is read up to now
 *   until a read brings nothing about the set; a feed the check cannot follow (a
 *   refresh, an unknown cursor) or one that keeps changing ends as "Drive changed".
 * - Folders continued in "<name> · part N": the folder and its parts are listed
 *   together and compared with the record as one folder.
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
  /** Drive changed during the check in a way it could not follow to the end: check again. */
  changed?: boolean;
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
  /** Drive's change feed of the set's folder: where the check has read it to, and the folder's parents. */
  events?: { scope: string; cursor: string; ancestors: string[] };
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
    /** How often the change feed is read while the walk runs. */
    pollMs: number;
  };
};
const st =
  g.__pdDriveCheck ??
  (g.__pdDriveCheck = {
    live: null,
    backoff: { until: 0, ms: 0, slowUntil: 0, lastBad: 0, seen: -1 },
    now: () => Date.now(),
    pollMs: 30_000,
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

function clearRows(setId: string) {
  getDb().prepare('DELETE FROM drive_check_folders WHERE set_id = ?').run(setId);
  getDb().prepare('DELETE FROM drive_check_nodes WHERE set_id = ?').run(setId);
}

function dropJob(setId: string) {
  tx(() => {
    clearRows(setId);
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
      changed: !!last.changed,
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
  /** Bumped when the row is sent back (a change on Drive): a walk that started before loses it. */
  gen: number;
  /** Its "· part N" folders found next to it when its parent was listed (JSON uids). */
  parts: string | null;
}
const FOLDER_COLS = 'rel, node_uid, state, after, expected, gen, parts';
const PART_NAME = / · part \d+$/;

type Tally = {
  counts: Partial<Record<Category, number>>;
  samples: Partial<Record<Category, string[]>>;
};

function tally(t: Tally, rs: VerifyTreeResult[], f: { rel: string }) {
  for (const r of rs) {
    const cat = CATEGORY[r.type];
    if (!cat) continue;
    // A continuation folder next to its folder is not "not in the record" (its content is compared with the folder's).
    if (cat === 'extra' && r.name && PART_NAME.test(r.name)) continue;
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

/** Take findings back out (a folder or item that is checked again, or no longer there). */
function unmerge(job: Job, t: Tally | null) {
  if (!t) return;
  for (const [k, v] of Object.entries(t.counts) as [Category, number][]) {
    const left = (job.counts[k] ?? 0) - v;
    if (left > 0) job.counts[k] = left;
    else delete job.counts[k];
  }
  for (const [k, v] of Object.entries(t.samples) as [Category, string[]][]) {
    const list = job.samples[k];
    if (!list) continue;
    for (const x of v) {
      const i = list.indexOf(x);
      if (i >= 0) list.splice(i, 1);
    }
    if (!list.length) delete job.samples[k];
  }
}

const readFound = (s: string | null | undefined): Tally | null => {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const saveFound = (t: Tally) => (Object.keys(t.counts).length ? JSON.stringify(t) : null);

/** Rows below `rel` and every node listed in `rel` or below go, with their findings. */
function dropBelow(job: Job, rel: string) {
  const db = getDb();
  const lo = rel ? `${rel}/` : '';
  const hi = rel ? `${rel}0` : '\u{10FFFF}\u{10FFFF}';
  const rows = db.prepare("SELECT found FROM drive_check_folders WHERE set_id = ? AND rel >= ? AND rel < ? AND rel != '' AND found IS NOT NULL").all(job.setId, lo, hi) as { found: string }[];
  for (const r of rows) unmerge(job, readFound(r.found));
  db.prepare("DELETE FROM drive_check_folders WHERE set_id = ? AND rel >= ? AND rel < ? AND rel != ''").run(job.setId, lo, hi);
  const nodes = db
    .prepare('SELECT found FROM drive_check_nodes WHERE set_id = ? AND (parent = ? OR (parent >= ? AND parent < ?)) AND found IS NOT NULL')
    .all(job.setId, rel, lo, hi) as { found: string }[];
  for (const r of nodes) unmerge(job, readFound(r.found));
  // Items checked there are checked again where the walk meets them next: they count again (progress never steps back).
  const done = db.prepare('SELECT COUNT(*) AS n FROM drive_check_nodes WHERE set_id = ? AND (parent = ? OR (parent >= ? AND parent < ?)) AND done = 1').get(job.setId, rel, lo, hi) as { n: number };
  job.total += done.n;
  db.prepare('DELETE FROM drive_check_nodes WHERE set_id = ? AND (parent = ? OR (parent >= ? AND parent < ?))').run(job.setId, rel, lo, hi);
}

/** A row goes (with everything below it). */
function dropRow(job: Job, rel: string) {
  const db = getDb();
  dropBelow(job, rel);
  const row = db.prepare('SELECT found FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(job.setId, rel) as { found: string | null } | undefined;
  unmerge(job, readFound(row?.found));
  db.prepare('DELETE FROM drive_check_folders WHERE set_id = ? AND rel = ?').run(job.setId, rel);
}

/**
 * Send a folder row back: it is listed and compared again (a walk in flight loses it), the
 * items it checked stay checked unless an event named them. Its own findings come out.
 */
function requeue(job: Job, rel: string): boolean {
  const db = getDb();
  const row = db.prepare('SELECT state, found FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(job.setId, rel) as { state: string; found: string | null } | undefined;
  if (!row) return false;
  unmerge(job, readFound(row.found));
  if (rel === '' && row.state !== 'pending') job.total++; // the set's folder itself is checked again
  db.prepare("UPDATE drive_check_folders SET state = 'pending', gen = gen + 1, found = NULL WHERE set_id = ? AND rel = ?").run(job.setId, rel);
  return true;
}

/** An item is checked again (its old findings are replaced when it is). */
function redo(job: Job, uid: string): boolean {
  if (!getDb().prepare('UPDATE drive_check_nodes SET done = 0 WHERE set_id = ? AND uid = ? AND done = 1').run(job.setId, uid).changes) return false;
  job.total++; // counts again, not a step back
  return true;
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
  tx(() => {
    clearRows(setId);
    insertRoot(setId, set.folderUid!);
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

function insertRoot(setId: string, folderUid: string) {
  getDb().prepare("INSERT INTO drive_check_folders (set_id, rel, node_uid, state, after, expected, split) VALUES (?, '', ?, 'pending', NULL, 1, 0)").run(setId, folderUid);
}

export const CHANGED_MESSAGE = 'Drive changed during the check (outside this app, or more than the check could follow), so this result would not be reliable. Check again.';

function finish(job: Job, o: { cancelled?: boolean; error?: string; changed?: boolean }) {
  const serious = SERIOUS.some((c) => job.counts[c]);
  const done = !o.cancelled && !o.error && !o.changed;
  const messages = o.error ? [`The check could not run: ${o.error.slice(0, 200)}`] : o.changed ? [CHANGED_MESSAGE] : describeCounts(job.counts);
  if (o.cancelled)
    messages.unshift(`Stopped after ${job.checked.toLocaleString('en')} of ${Math.max(job.total, job.checked).toLocaleString('en')} items. Nothing is known about the rest.`);
  const result: CheckResult = {
    level: job.level,
    at: Date.now(),
    ms: job.activeMs,
    requests: job.requests,
    checkedNodes: job.checked,
    // Through: every item it checked (some more than once, after changes); else how far it got of how many.
    total: done ? job.checked : Math.max(job.total, job.checked),
    counts: job.counts,
    samples: job.samples,
    messages,
    ok: done && !serious,
    ...(o.cancelled && { cancelled: true }),
    ...(o.error && { error: o.error.slice(0, 200) }),
    ...(job.resumed && { resumed: job.resumed }),
    ...(o.changed && { changed: true }),
  };
  tx(() => {
    clearRows(job.setId);
    meta.delete(jobKey(job.setId));
    meta.set(resultKey(job.setId), JSON.stringify(result));
  });
  if (done) learnRate(job);
}

/** The record's rel (with the set's subfolder) of a walk rel. */
const catalogRel = (sub: string, rel: string) => (rel ? `${sub}/${rel}` : sub);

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
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let unlisten = () => {};
  try {
    if (!rt.openCheck) throw new Error('This build cannot check on Drive.');
    if (!rt.events) throw new Error('This build cannot follow changes on Drive.');
    const inbox: Ctx['inbox'] = [];
    let me: Ctx | null = null;
    unlisten = rt.events.listen((scope, ev) => {
      inbox.push({ scope, ev });
      if (inbox.length > inboxPeak) inboxPeak = inbox.length;
      if (!me) return;
      if (me.draining) {
        if (inbox.length >= 200) flushInbox(me);
      } else if (inbox.length > INBOX_MAX) {
        // Another reader of the feed (a big run while the check waits): drop it, read it again from the job's cursor.
        inbox.length = 0;
        me.fromSaved = true;
      }
    });
    session = rt.openCheck({ content: job.level === 'full' ? true : 'peakOnly', signal });
    let wake = () => {};
    let drained: Promise<unknown> | null = null;
    let drainOver = false;
    signal.addEventListener('abort', () => wake(), { once: true }); // the loop may be waiting on folders that hang
    const ctx: Ctx = {
      l,
      s: session,
      set: { id: set.id, sub: job.sub ?? set.targetSubfolder, folderUid: job.folderUid ?? rootUid(job.setId) ?? set.folderUid },
      save,
      gone,
      rt,
      feed: rt.events,
      inbox,
      fromSaved: !!job.events,
      feedGen: rt.events.generation(),
      draining: false,
      relevant: 0,
      applyError: null,
      prunedTo: 0,
      slots: { active: 0, waiting: [] },
      listed: () => wake(),
      dropped: new Map(),
      relatedEver: new Set(relatedSets(job.setId)),
      startClaims: 0,
      valid: new Map(),
      parents: new Map(),
      reading: Promise.resolve(),
      cursorClaims: 0,
      cursorBusy: false,
      seq: 0,
      named: new Map(),
      listing: new Set(),
      churn: new Map(),
    };
    me = ctx;
    ctx.startClaims = ctx.cursorClaims = claimCount([...ctx.relatedEver]);
    ctx.cursorBusy = [...ctx.relatedEver].some(isBackupSetBusy);
    // Drive's change feed: a new job takes its cursor before anything is listed; a job that
    // continues (restart, sign-in) first reads what changed while it waited.
    try {
      if (!job.events) await followFrom(ctx);
      else await catchUp(ctx);
    } catch (e) {
      // Proton unreachable for hours before anything could be listed: like a walk that cannot read the set's folder, one item it could not give us.
      if (!(e instanceof DriveError) || !TRANSIENT_CODES.has(e.code) || signal.aborted || l.closed) throw e;
      const t: Tally = { counts: {}, samples: {} };
      tally(t, [{ type: 'sdk_error', name: ctx.set.sub }], { rel: '' });
      merge(job, t);
      close();
      return finish(job, {});
    }
    // A pool of folders: a new one starts as soon as one ends (a subfolder is
    // pending as soon as its parent's listing is committed). The first failure
    // stops everything (siblings via the abort); all folders in work end before
    // the job is closed, so none writes after that.
    const inWork = new Map<string, Promise<void>>();
    const next = getDb().prepare(`SELECT ${FOLDER_COLS} FROM drive_check_folders WHERE set_id = ? AND state != 'done' ORDER BY rel LIMIT ?`);
    const fail = (e: unknown) => {
      failure ??= { e };
      if (!signal.aborted) ctrl.abort('error');
    };
    let polling: Promise<void> | null = null;
    let lastPoll = Date.now();
    /** Walk until no folder is left; meanwhile read the change feed every st.pollMs. */
    const walk = async () => {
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
                .catch(fail)
                .finally(() => inWork.delete(f.rel)),
            );
          }
        }
        if (!failure && !polling && inWork.size && Date.now() - lastPoll >= (st.pollMs ?? 30_000)) {
          polling = catchUp(ctx)
            .then(() => undefined, fail)
            .finally(() => {
              polling = null;
              lastPoll = Date.now();
              wake();
            });
        }
        if (!inWork.size && !polling) break;
        // Once stopped, wait a few seconds for the folders in work (they save what is
        // done), not for SDK calls that may hang until their timeouts: a closed job
        // takes no late writes.
        if (signal.aborted && !drained) {
          // At a container stop shorter than suspendChecks waits, so the last save still happens.
          const ms = signal.reason === 'shutdown' ? DRAIN_MS / 2 : DRAIN_MS;
          drained = new Promise<void>((r) => (drainTimer = setTimeout(r, ms))).then(() => (drainOver = true));
        }
        const waits: Promise<unknown>[] = [...inWork.values(), new Promise<void>((r) => (wake = r))];
        if (polling) waits.push(polling);
        if (drained) waits.push(drained);
        clearTimeout(pollTimer);
        if (!polling && !failure) pollTimer = setTimeout(() => wake(), Math.max(0, (st.pollMs ?? 30_000) - (Date.now() - lastPoll)));
        await Promise.race(waits);
        if (drainOver) break;
      }
      if (failure) throw failure.e;
    };
    // Before a result: read the change feed up to now, walk again what it names, until a read
    // brings nothing about the set. Changes that the app's own runs make (seen as a claim of a
    // related set) only cost time; others end the check as "Drive changed" after PASSES reads.
    for (let passes = 0, own = 0; ; ) {
      await walk();
      checkSet(ctx);
      const r = await catchUp(ctx);
      if (!r.relevant) break;
      if (r.own ? ++own > OWN_PASSES : ++passes >= PASSES) throw new DriveChanged();
    }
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
      // Its parents as they are now (one may have moved since the job noted them): Proton marks only the trashed folder itself.
      for (let p = root.parentUid ?? null, depth = 0; p && depth < 64; depth++) {
        const at: string = p;
        const a = await retry(ctx, () => session!.node(at, signal)).catch((e) => {
          if (e instanceof DriveError && e.code === 'NOT_FOUND') return null;
          throw e;
        });
        if (!a) break;
        session.release([a]);
        if (a.trashed) {
          checkSet(ctx);
          throw new FolderTrashed();
        }
        p = a.parentUid ?? null;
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
    if (!rows.n || !rows.root || rows.d !== rows.n || !job.events) return finish(job, { error: 'The check lost track of its progress. Start it again.' });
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
    if (e instanceof DriveChanged) return finish(job, { changed: true });
    if (e instanceof EventsUnreachable) return finish(job, { error: `Proton could not say what changed on Drive during the check (${e.message}). Check again later.` });
    if (e instanceof Stopped) return finish(job, { error: 'The check stopped unexpectedly. Start it again.' });
    finish(job, { error: e instanceof Error ? e.message : String(e) });
  } finally {
    unlisten();
    clearTimeout(drainTimer);
    clearTimeout(pollTimer);
    session?.dispose();
  }
}

/** Reads of the change feed before a result that may bring changes on Drive (not the app's own runs) before the check gives up. */
const PASSES = 3;
/** The same for reads that the app's own runs crossed (they only cost time; this only stops a check that never ends). */
const OWN_PASSES = 50;

/** Listings of one folder that a change on Drive made stale before the check could use them: more means Drive keeps changing it. */
const CHURN = 100;

/** Drive changed during the check in a way it cannot follow (a refresh of the feed, a cursor Proton no longer knows, changes that do not stop). */
class DriveChanged extends Error {}
/** The change feed could not be read while Proton was unreachable (after the outage retries). */
class EventsUnreachable extends Error {}

/**
 * Take the change feed's cursor before anything is listed, and the set folder's parents
 * (their trash is the folder's trash). A job saved before the check followed changes starts
 * over: what it checked may have changed unseen (its items count again, nothing counts twice).
 */
async function followFrom(ctx: Ctx) {
  const { l, s } = ctx;
  const job = l.job;
  const signal = l.ctrl.signal;
  const uid = ctx.set.folderUid;
  if (!uid) throw new Error('The check lost track of its progress. Start it again.');
  const trashed = () => {
    checkSet(ctx);
    return new FolderTrashed();
  };
  const notFound = (e: unknown) => e instanceof DriveError && e.code === 'NOT_FOUND';
  const root = await retry(ctx, () => s.node(uid, signal)).catch((e) => {
    throw notFound(e) ? trashed() : e;
  });
  const { scope, parentUid, trashed: inTrash } = root;
  s.release([root]);
  if (inTrash) throw trashed();
  if (!scope) throw new Error('This build cannot follow changes on Drive.');
  // Read the app's feed up to now: its cursor is where this check starts (what came before is in the listings).
  const gen = ctx.feed.generation();
  const cursor = await retry(ctx, () => ctx.feed.drain(scope, { signal }));
  ctx.inbox.length = 0;
  ctx.feedGen = gen;
  const ancestors: string[] = [];
  for (let p = parentUid ?? null; p && ancestors.length < 64; ) {
    const at: string = p;
    ancestors.push(at);
    try {
      const n = await retry(ctx, () => s.node(at, signal));
      p = n.parentUid ?? null;
      s.release([n]);
    } catch (e) {
      if (!notFound(e)) throw e;
      break;
    }
  }
  if (ctx.gone()) return;
  tx(() => {
    const db = getDb();
    const begun = job.checked > 0 || !!db.prepare("SELECT 1 FROM drive_check_folders WHERE set_id = ? AND NOT (rel = '' AND state = 'pending') LIMIT 1").get(job.setId);
    if (begun) {
      clearRows(job.setId);
      insertRoot(job.setId, uid);
      job.total += job.checked;
      job.counts = {};
      job.samples = {};
    }
    db.prepare("INSERT OR REPLACE INTO drive_check_nodes (set_id, uid, parent, holds, done) VALUES (?, ?, NULL, '', 0)").run(job.setId, uid);
    job.events = { scope, cursor, ancestors };
    ctx.save();
  });
}

/**
 * Read the change feed from the job's cursor up to now. Events about the walk send folders
 * back (applyEvents); the cursor moves in the same transaction. Returns how many folders went
 * back and whether a run of a related set crossed the read (its changes are the app's own).
 * A feed the check cannot follow is DriveChanged; an outage takes the usual retries first.
 */
async function catchUp(ctx: Ctx): Promise<{ relevant: number; own: boolean }> {
  const before = ctx.reading;
  let release!: () => void;
  ctx.reading = new Promise<void>((r) => (release = r));
  await before; // one read at a time
  try {
    const job = ctx.l.job;
    const signal = ctx.l.ctrl.signal;
    const ids = [...ctx.relatedEver];
    const claims = claimCount(ids);
    const busy = ids.some(isBackupSetBusy);
    const own = claims !== ctx.cursorClaims || busy || ctx.cursorBusy;
    ctx.relevant = 0;
    ctx.applyError = null;
    try {
      const ev = job.events;
      if (!ev) throw new DriveChanged();
      // The feed delivers to every listener, this check's inbox too (also what other readers of the feed read meanwhile).
      // From the job's own cursor when the feed may have moved on without the check: after a restart, an inbox that
      // overflowed, a reset of the feed (sign-in), or a feed without a cursor.
      for (;;) {
        const gen = ctx.feed.generation();
        const replay = ctx.fromSaved || gen !== ctx.feedGen || ctx.feed.cursor(ev.scope) == null;
        ctx.fromSaved = false;
        ctx.draining = true;
        try {
          await retry(ctx, () => ctx.feed.drain(ev.scope, { from: replay ? ev.cursor : undefined, signal }));
        } finally {
          ctx.draining = false;
        }
        flushInbox(ctx);
        if (ctx.applyError) throw ctx.applyError;
        ctx.feedGen = gen;
        if (ctx.feed.generation() === gen && !ctx.fromSaved) break;
      }
    } catch (e) {
      if (e instanceof Stopped || e instanceof DriveChanged || e instanceof FolderTrashed || e instanceof SetChanged || (e instanceof DriveError && e.code === 'UNAUTHENTICATED')) throw e;
      if (ctx.l.ctrl.signal.aborted) throw new Stopped();
      // Not an outage (the cursor is unknown, the feed is gone, it keeps failing while Proton answers): the gap cannot be closed.
      if (transientError(e) && !(await protonAnswers(ctx))) throw new EventsUnreachable(e instanceof Error ? e.message : String(e));
      throw new DriveChanged();
    }
    ctx.cursorClaims = claims;
    ctx.cursorBusy = busy;
    const relevant = ctx.relevant;
    if (relevant) ctx.listed();
    return { relevant, own };
  } finally {
    release();
  }
}

/** Events waiting in the check's inbox (and delivered while it is unread at most this many). */
const INBOX_MAX = 20_000;

/** Apply what the inbox holds (the error, if any, is thrown when the read ends: the feed must not swallow it). */
function flushInbox(ctx: Ctx) {
  const scope = ctx.l.job.events?.scope;
  const mine = ctx.inbox.splice(0).filter((x) => x.scope === scope).map((x) => x.ev);
  if (ctx.applyError || !mine.length) return;
  try {
    if (mine.some((e) => e.kind === 'gap')) throw new DriveChanged();
    for (let i = 0; i < mine.length; i += 200) ctx.relevant += applyEvents(ctx, mine.slice(i, i + 200));
  } catch (e) {
    ctx.applyError = e;
  }
}

/** Events that name a node of the walk send its folder back (and the node to be checked again). */
function applyEvents(ctx: Ctx, batch: CheckEvent[]): number {
  const job = ctx.l.job;
  if (!batch.length || ctx.gone() || !job.events) return 0;
  const look = getDb().prepare('SELECT parent, holds FROM drive_check_nodes WHERE set_id = ? AND uid = ?');
  return tx(() => {
    let n = 0;
    for (const e of batch) {
      if (e.kind === 'node') {
        ctx.seq++;
        ctx.named.set(e.uid, ctx.seq);
        if (e.parentUid) ctx.named.set(e.parentUid, ctx.seq);
        const away = !!(e.deleted || e.trashed);
        if (job.events!.ancestors.includes(e.uid)) {
          if (away) {
            checkSet(ctx);
            throw new FolderTrashed();
          }
          n += +requeue(job, ''); // moved or renamed: nothing in the set changed, but look again
        }
        const a = look.get(job.setId, e.uid) as { parent: string | null; holds: string | null } | undefined;
        if (a) {
          if (e.uid === ctx.set.folderUid && away) {
            checkSet(ctx);
            throw new FolderTrashed();
          }
          if (a.parent != null) {
            redo(job, e.uid);
            n += +requeue(job, a.parent);
          }
          if (a.holds != null) n += +requeue(job, a.holds);
        }
        if (e.parentUid) {
          const p = look.get(job.setId, e.parentUid) as { holds: string | null } | undefined;
          if (p?.holds != null) n += +requeue(job, p.holds);
        }
      }
      job.events!.cursor = e.id;
    }
    ctx.save();
    // Keep only what a listing in flight may still ask about.
    if (ctx.named.size > 50_000) {
      let oldest = ctx.seq;
      for (const x of ctx.listing) oldest = Math.min(oldest, x.at);
      if (oldest > ctx.prunedTo) {
        for (const [uid, at] of ctx.named) if (at <= oldest) ctx.named.delete(uid);
        ctx.prunedTo = oldest;
      }
    }
    return n;
  });
}

/** An event applied since `since` named one of these nodes: a listing read before it may be stale (its nodes were not known yet). */
function namedSince(ctx: Ctx, since: number, uids: Iterable<string>): boolean {
  if (ctx.seq === since) return false;
  for (const u of uids) if ((ctx.named.get(u) ?? 0) > since) return true;
  return false;
}

/** Another listing of a folder that Drive changed meanwhile; past CHURN Drive keeps changing it. */
function churned(ctx: Ctx, rel: string) {
  const n = (ctx.churn.get(rel) ?? 0) + 1;
  ctx.churn.set(rel, n);
  if (n > CHURN) throw new DriveChanged();
}

interface Ctx {
  l: Live;
  s: CheckSession;
  set: { id: string; sub: string; folderUid: string | null };
  save: () => void;
  gone: () => boolean;
  rt: { requestStats(): { byStatus?: Record<string, number> }; hasSession(): boolean };
  /** The app's change feed (one cursor for the app; the check keeps its own position in the job). */
  feed: EventFeed;
  /** Events the feed delivered (to every listener) since the check last applied them. */
  inbox: { scope: string; ev: CheckEvent }[];
  /** The next read starts at the job's own cursor (a check that continues, an inbox that overflowed: the feed may have moved on without it). */
  fromSaved: boolean;
  /** The feed's generation at the last read (a reset in between, such as a sign-in, means: read again from the job's cursor). */
  feedGen: number;
  /** The check's own read is in flight: what arrives is applied at once (memory stays small); else it waits in the inbox. */
  draining: boolean;
  /** Folders sent back by the read in flight, and the first error applying it (thrown when the read ends). */
  relevant: number;
  applyError: unknown;
  /** `named` was pruned up to this seq. */
  prunedTo: number;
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
  /** The change feed is read by one caller at a time. */
  reading: Promise<void>;
  /** Claims of the related sets, and whether one was busy, when the feed was last read (a run since then made the changes it brings). */
  cursorClaims: number;
  cursorBusy: boolean;
  /** Events applied so far, and per node uid the last one that named it (as node or parent): a listing in flight compares. */
  seq: number;
  named: Map<string, number>;
  /** The `seq` each listing in flight started at (the oldest bounds what `named` keeps). */
  listing: Set<{ at: number }>;
  /** How often a folder had to be listed again because Drive changed it: past CHURN, Drive keeps changing. */
  churn: Map<string, number>;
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
const partsOf = (parts: string | null | undefined): string[] => {
  try {
    return parts ? JSON.parse(parts) : [];
  } catch {
    return [];
  }
};
/** The Drive folders of the folder row's parent row (where the folder was listed): its node and its "· part N" folders. */
const parentFolders = (setId: string, rel: string): string[] => {
  const row = getDb().prepare('SELECT node_uid, parts FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(setId, parentRel(rel)) as
    | { node_uid: string; parts: string | null }
    | undefined;
  return row ? [row.node_uid, ...partsOf(row.parts)] : [];
};
/** The node is no longer where its row says (its parent is none of the parent row's folders). */
const movedAway = (setId: string, rel: string, parentUid: string | null | undefined) => {
  if (parentUid == null) return false;
  const at = parentFolders(setId, rel);
  return at.length > 0 && !at.includes(parentUid);
};

/** Find the folder by its name in its parent's current listing; null if it is not there. */
async function relocate(ctx: Ctx, rel: string, oldUid: string, claims: number): Promise<string | null> {
  const name = baseName(rel);
  if (name === `#${oldUid}`) return null; // a name that could not be decrypted
  const folders = parentFolders(ctx.l.job.setId, rel);
  const parent = folders[0];
  if (!parent) return null;
  let names = ctx.parents.get(parent);
  if (!names || names.at !== claims) {
    const signal = ctx.l.ctrl.signal;
    try {
      const byName = new Map<string, string>();
      // The parent and its "· part N" folders (a subfolder may live in any of them).
      for (const [i, uid] of folders.entries()) {
        const p = await retry(ctx, () => ctx.s.node(uid, signal)).catch((e) => {
          if (i > 0 && e instanceof DriveError && e.code === 'NOT_FOUND') return null; // a part that is gone holds nothing
          throw e;
        });
        if (!p) continue;
        try {
          if (!p.trashed) {
            const kids = await retry(ctx, () => ctx.s.children(p, signal));
            ctx.s.release(kids);
            for (const k of kids) if (k.folder && !k.trashed && k.name != null && !byName.has(k.name)) byName.set(k.name, k.uid);
          }
        } finally {
          ctx.s.release([p]);
        }
      }
      ctx.parents.set(parent, (names = { at: claims, byName }));
    } catch (e) {
      if (e instanceof Stopped || (e instanceof DriveError && e.code === 'UNAUTHENTICATED')) throw e;
      return null; // the parent cannot be read: treated like a folder that is gone
    }
  }
  const uid = names.byName.get(name);
  return uid && uid !== oldUid ? uid : null;
}

const baseName = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1);

/** The row is still being walked under this node and by this walk (not started over, not sent back, not closed). */
const owns = (setId: string, f: { rel: string; node_uid: string; gen: number }) =>
  !!getDb().prepare("SELECT 1 FROM drive_check_folders WHERE set_id = ? AND rel = ? AND node_uid = ? AND gen = ? AND state != 'done'").get(setId, f.rel, f.node_uid, f.gen);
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
    if (!owns(job.setId, by) || !holds(job.setId, rel, oldUid)) return false;
    dropBelow(job, rel);
    const old = db.prepare('SELECT found FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(job.setId, rel) as { found: string | null };
    unmerge(job, readFound(old.found));
    if (uid) {
      db.prepare("UPDATE drive_check_folders SET node_uid = ?, state = 'pending', after = NULL, found = NULL WHERE set_id = ? AND rel = ?").run(uid, job.setId, rel);
      db.prepare('INSERT OR REPLACE INTO drive_check_nodes (set_id, uid, parent, holds, done) VALUES (?, ?, ?, ?, 0)').run(job.setId, uid, parentRel(rel), rel);
    } else {
      const t: Tally = { counts: {}, samples: {} };
      if (finding) tally(t, [{ type: 'sdk_error', name: rel }], { rel: '' });
      merge(job, t);
      db.prepare("UPDATE drive_check_folders SET state = 'done', found = ? WHERE set_id = ? AND rel = ?").run(saveFound(t), job.setId, rel);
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
      if (!ctx.gone())
        tx(() => {
          if (!holds(job.setId, f.rel, f.node_uid)) return;
          dropRow(job, f.rel);
          ctx.save();
        });
      return false;
    }
    const key = `${row.node_uid}@${rel}`; // a node is checked at its place: a moved one is valid only where it is now
    if (ctx.valid.get(key) !== claims) {
      let stale = false;
      let unreadable = false;
      try {
        const n = await retry(ctx, () => ctx.s.node(row.node_uid, signal));
        ctx.s.release([n]);
        stale = !!n.trashed || (rel !== '' && n.name != null && n.name !== baseName(rel)) || (rel !== '' && movedAway(job.setId, rel, n.parentUid));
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
      if (e instanceof DriveChanged || e instanceof FolderTrashed || e instanceof SetChanged || e instanceof Stopped) throw e;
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

/** A folder row's name is a "· part N" folder that no folder next to it claimed (its content is compared with nothing). */
const strayPart = (rel: string) => rel.split('/').some((n) => PART_NAME.test(n));

/**
 * List a folder with its "· part N" folders (the record's, and those found next to it by
 * name): together they hold the local folder. A part that is gone, in the trash or no longer
 * next to the folder holds nothing (what the record has there is missing).
 */
async function listAll(ctx: Ctx, f: Folder, n: CheckNode): Promise<{ kids: CheckNode[]; parts: string[] }> {
  const { s } = ctx;
  const signal = ctx.l.ctrl.signal;
  const kids = await retry(ctx, () => s.children(n, signal));
  const parts: string[] = [];
  try {
    const known = [...new Set([...partsOf(f.parts), ...catalog.parts(ctx.set.id, catalogRel(ctx.set.sub, f.rel)).map((p) => p.nodeUid)])];
    for (const uid of known) {
      if (uid === n.uid) continue;
      const p = await retry(ctx, () => s.node(uid, signal)).catch((e) => {
        if (e instanceof DriveError && e.code === 'NOT_FOUND') return null;
        throw e;
      });
      if (!p) continue;
      try {
        if (p.trashed || (n.parentUid != null && p.parentUid != null && p.parentUid !== n.parentUid)) continue;
        parts.push(uid);
        kids.push(...(await retry(ctx, () => s.children(p, signal))));
      } finally {
        s.release([p]);
      }
    }
  } catch (e) {
    s.release(kids);
    throw e;
  }
  return { kids, parts };
}

/** `relocatedAt`: the claim count of the look-up that found this folder's node (set only right after that look-up). */
async function folder(ctx: Ctx, f: Folder, relocatedAt: number | null = null): Promise<void> {
  const job = ctx.l.job;
  checkSet(ctx);
  // A run (or edit) of this set, or of a set nested with it (looked up now: sets
  // change), that starts after the listing may change the folder: then it is
  // listed again (from its checkpoint).
  // Sets that stop being related (deleted, retargeted) stay counted, so the sum only grows.
  for (const id of relatedSets(job.setId)) ctx.relatedEver.add(id);
  const related = [...ctx.relatedEver];
  let epoch = claimCount(related);
  const changed = () => claimCount(related) !== epoch;
  // Events applied from here on that name this folder or what it lists make the listing stale.
  const reading = { at: ctx.seq };
  ctx.listing.add(reading);
  try {
    return await walkFolder(ctx, f, relocatedAt, related, (v) => (epoch = v), changed, reading);
  } finally {
    ctx.listing.delete(reading);
  }
}

async function walkFolder(
  ctx: Ctx,
  f: Folder,
  relocatedAt: number | null,
  related: string[],
  setEpoch: (v: number) => void,
  changed: () => boolean,
  reading: { at: number },
): Promise<void> {
  const relocated = relocatedAt != null;
  const { l, s } = ctx;
  const job = l.job;
  const db = getDb();
  let node: CheckNode | null = null;
  let kids: CheckNode[];
  let parts: string[];
  try {
    const n = (node = await retry(ctx, () => {
      setEpoch(claimCount(related)); // when the gate opened: claims during a pause cost no listing
      reading.at = ctx.seq;
      return s.node(f.node_uid, l.ctrl.signal);
    }));
    if (f.rel === '') {
      if (n.trashed) {
        checkSet(ctx);
        throw new FolderTrashed();
      }
    } else if (n.trashed || (n.name != null && n.name !== baseName(f.rel)) || movedAway(job.setId, f.rel, n.parentUid)) throw new StaleFolder();
    else if ((job.resumed || claimCount(related) !== ctx.startClaims) && !(await ancestorsLive(ctx, f, claimCount(related)))) {
      s.release([n]);
      node = null;
      return; // an ancestor was replaced: its rows start over
    }
    ({ kids, parts } = await listAll(ctx, f, n));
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
    if (!removed) tally(t, [{ type: 'sdk_error', name: f.rel || ctx.set.sub }], { rel: '' });
    if (ctx.gone()) return;
    tx(() => {
      const row = db.prepare("SELECT found FROM drive_check_folders WHERE set_id = ? AND rel = ? AND node_uid = ? AND gen = ? AND state != 'done'").get(job.setId, f.rel, f.node_uid, f.gen) as
        | { found: string | null }
        | undefined;
      if (!row) return;
      // Moved away or trashed: what was listed below it is not walked (it is no longer under this path).
      if (stale) dropBelow(job, f.rel);
      unmerge(job, readFound(row.found));
      db.prepare("UPDATE drive_check_folders SET state = 'done', found = ? WHERE set_id = ? AND rel = ?").run(saveFound(t), job.setId, f.rel);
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
    // (then it is compared with the record like any other). A "· part N" folder no folder claimed is compared with nothing.
    const knownNow = !!f.expected || (f.rel !== '' && !strayPart(f.rel) && inRecord(ctx.set.id, ctx.set.sub, f.rel));
    const expected = knownNow ? expectedFolder(ctx.set.id, ctx.set.sub, f.rel) : undefined;
    const byName = new Map((expected?.children ?? []).map((c) => [c.name, c]));
    const upNode = db.prepare(
      'INSERT INTO drive_check_nodes (set_id, uid, parent, holds, done) VALUES (?, ?, ?, ?, 0) ON CONFLICT (set_id, uid) DO UPDATE SET holds = excluded.holds, done = CASE WHEN parent IS excluded.parent THEN done ELSE 0 END, parent = excluded.parent',
    );
    /** The subfolders to walk (rows that exist already stay as they are) and the nodes listed here (for the change feed). */
    const addSubfolders = () => {
      // "<name> · part N" next to folder <name>: part of it (the record's parts, or by name when the record lost them).
      const partOf = new Map<string, string>(); // part uid -> the rel of its folder
      const names = new Set(kids.filter((c) => c.folder && c.name != null).map((c) => c.name!));
      const owner = db.prepare('SELECT rel FROM drive_parts WHERE set_id = ? AND node_uid = ?');
      for (const c of kids) {
        if (!c.folder || c.name == null || !PART_NAME.test(c.name)) continue;
        const rec = owner.get(ctx.set.id, c.uid) as { rel: string } | undefined;
        const prefix = `${ctx.set.sub}/`;
        let of: string | null = null;
        if (rec && rec.rel.startsWith(prefix) && parentRel(rec.rel.slice(prefix.length)) === f.rel) of = rec.rel.slice(prefix.length);
        else if (!rec) {
          const base = c.name.replace(PART_NAME, '');
          const rel = f.rel ? `${f.rel}/${c.name}` : c.name;
          // Not a part when the record has it as a folder of its own (also one without its own row, only files below it).
          if (names.has(base) && !inRecord(ctx.set.id, ctx.set.sub, rel)) of = f.rel ? `${f.rel}/${base}` : base;
        }
        if (of) partOf.set(c.uid, of);
      }
      const partsFor = new Map<string, string[]>();
      for (const [uid, of] of partOf) partsFor.set(of, [...(partsFor.get(of) ?? []), uid]);
      // A row that waits takes the newest listing (a folder replaced under the same name, an expectation that is new).
      const ins = db.prepare(
        "INSERT INTO drive_check_folders (set_id, rel, node_uid, state, after, expected, split, parts) VALUES (?, ?, ?, 'pending', NULL, ?, ?, ?) ON CONFLICT (set_id, rel) DO UPDATE SET node_uid = excluded.node_uid, expected = excluded.expected, split = excluded.split, parts = excluded.parts WHERE state = 'pending'",
      );
      const cur = db.prepare('SELECT node_uid, state, parts FROM drive_check_folders WHERE set_id = ? AND rel = ?');
      const was = db.prepare('SELECT parent, holds FROM drive_check_nodes WHERE set_id = ? AND uid = ?');
      for (const c of kids) {
        const holds = partOf.get(c.uid) ?? (c.folder ? childRel(f, c) : null);
        // Listed elsewhere before: it moved here. The folder it left lost it (its own event may come later and
        // name only this place, so this listing is the one that knows): that folder is listed again.
        const before = was.get(job.setId, c.uid) as { parent: string | null; holds: string | null } | undefined;
        if (before && before.parent != null && before.parent !== f.rel) requeue(job, before.parent);
        if (before && before.holds != null && before.holds !== '' && before.holds !== holds) requeue(job, before.holds);
        upNode.run(job.setId, c.uid, f.rel, holds);
        if (!c.folder || partOf.has(c.uid)) continue;
        const known = !!(expected && c.name != null && byName.get(c.name)?.children);
        const rel = childRel(f, c);
        const mine = partsFor.get(rel) ?? [];
        const json = mine.length ? JSON.stringify(mine.sort()) : null;
        const row = cur.get(job.setId, rel) as { node_uid: string; state: string; parts: string | null } | undefined;
        if (row && row.node_uid !== c.uid && row.state !== 'pending') {
          // Replaced by a run after it was walked (or while): the new folder is walked from the start.
          dropBelow(job, rel);
          const old = db.prepare('SELECT found FROM drive_check_folders WHERE set_id = ? AND rel = ?').get(job.setId, rel) as { found: string | null };
          unmerge(job, readFound(old.found));
          db.prepare(
            "UPDATE drive_check_folders SET node_uid = ?, state = 'pending', after = NULL, expected = ?, split = ?, parts = ?, found = NULL WHERE set_id = ? AND rel = ?",
          ).run(c.uid, known ? 1 : 0, mine.length ? 1 : 0, json, job.setId, rel);
          continue;
        }
        // A "· part N" folder that is new since it was listed (a run continued it): listed and compared again.
        const had = partsOf(row?.parts);
        if (row && row.state !== 'pending' && mine.some((u) => !had.includes(u))) {
          requeue(job, rel);
          db.prepare('UPDATE drive_check_folders SET parts = ? WHERE set_id = ? AND rel = ?').run(JSON.stringify([...new Set([...had, ...mine])].sort()), job.setId, rel);
          continue;
        }
        ins.run(job.setId, rel, c.uid, known ? 1 : 0, mine.length ? 1 : 0, json);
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
      if (namedSince(ctx, reading.at, [f.node_uid, ...parts, ...kids.map((c) => c.uid)])) {
        churned(ctx, f.rel);
        relist = true; // Drive changed it while it was listed (before its nodes were known): list it again
        return;
      }
      const owned = tx(() => {
        // The row may have started over under another node, or been sent back, meanwhile: then this listing does not count.
        const row = db.prepare("SELECT found FROM drive_check_folders WHERE set_id = ? AND rel = ? AND node_uid = ? AND gen = ? AND state != 'done'").get(job.setId, f.rel, f.node_uid, f.gen) as
          | { found: string | null }
          | undefined;
        if (!row) return false;
        unmerge(job, readFound(row.found));
        db.prepare("UPDATE drive_check_folders SET state = 'listed', found = ?, parts = ? WHERE set_id = ? AND rel = ?").run(
          saveFound(t),
          parts.length || f.parts ? JSON.stringify([...new Set([...partsOf(f.parts), ...parts])].sort()) : null,
          job.setId,
          f.rel,
        );
        // Children that are no longer here: their rows, nodes and findings go (they are compared above).
        const here = new Set(kids.map((c) => c.uid));
        const prefix = f.rel ? `${f.rel}/` : '';
        // The set folder's children: no upper bound (names beyond U+FFFF, such as emoji, sort above any bound as UTF-8).
        const sub = (
          f.rel
            ? db
                .prepare("SELECT rel, node_uid FROM drive_check_folders WHERE set_id = ?1 AND rel >= ?2 AND rel < ?3 AND instr(substr(rel, ?4), '/') = 0")
                .all(job.setId, prefix, `${f.rel}0`, [...prefix].length + 1)
            : db.prepare("SELECT rel, node_uid FROM drive_check_folders WHERE set_id = ? AND rel != '' AND instr(rel, '/') = 0").all(job.setId)
        ) as { rel: string; node_uid: string }[];
        for (const r of sub) if (!here.has(r.node_uid)) dropRow(job, r.rel);
        const listed = db.prepare('SELECT uid, found FROM drive_check_nodes WHERE set_id = ? AND parent = ?').all(job.setId, f.rel) as { uid: string; found: string | null }[];
        const del = db.prepare('DELETE FROM drive_check_nodes WHERE set_id = ? AND uid = ?');
        for (const r of listed)
          if (!here.has(r.uid)) {
            unmerge(job, readFound(r.found));
            del.run(job.setId, r.uid);
          }
        addSubfolders();
        for (const uid of parts) upNode.run(job.setId, uid, f.rel === '' ? null : parentRel(f.rel), f.rel);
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
      if (namedSince(ctx, reading.at, [f.node_uid, ...parts, ...kids.map((c) => c.uid)])) {
        churned(ctx, f.rel);
        relist = true;
        return;
      }
      // Listed before (restart, or again after a backup): a subfolder that is new since then is walked too.
      // Its structure was compared with the first listing; that is not repeated.
      if (
        !tx(() => {
          if (!owns(job.setId, f)) return false;
          addSubfolders();
          for (const uid of parts) upNode.run(job.setId, uid, f.rel === '' ? null : parentRel(f.rel), f.rel);
          return true;
        })
      )
        return; // another walk owns it now (or closed it)
      ctx.listed();
    }

    // The children not checked yet (new ones, and those a change on Drive named), NODE_PARALLEL at a time (shared over folders).
    const checkedHere = new Set((db.prepare('SELECT uid FROM drive_check_nodes WHERE set_id = ? AND parent = ? AND done = 1').all(job.setId, f.rel) as { uid: string }[]).map((r) => r.uid));
    const todo = kids.filter((c) => !checkedHere.has(c.uid));
    const results: (VerifyTreeResult[] | undefined)[] = new Array(todo.length);
    let next = 0; // first child not yet committed
    let lost = false;
    let lastCommit = Date.now();
    const oldFound = db.prepare('SELECT found FROM drive_check_nodes WHERE set_id = ? AND uid = ?');
    const doneNode = db.prepare(
      'INSERT INTO drive_check_nodes (set_id, uid, parent, done, found) VALUES (?, ?, ?, 1, ?) ON CONFLICT (set_id, uid) DO UPDATE SET done = 1, found = excluded.found',
    );
    /** 'some': when enough is ready; 'flush': everything ready (on the way out); 'all': the folder is through. */
    const commit = (mode: 'some' | 'flush' | 'all') => {
      let end = next;
      while (end < todo.length && results[end]) end++;
      const finished = mode === 'all' && end === todo.length;
      if (end === next && !finished) return;
      if (mode === 'some' && end - next < COMMIT_EVERY && Date.now() - lastCommit < COMMIT_MS) return;
      if (ctx.gone()) return;
      const last = end > 0 ? sortKey(todo[end - 1]) : null;
      const after = f.after != null && (last == null || f.after > last) ? f.after : last;
      tx(() => {
        if (
          !db
            .prepare("UPDATE drive_check_folders SET after = ?, state = ? WHERE set_id = ? AND rel = ? AND node_uid = ? AND gen = ? AND state != 'done'")
            .run(after, finished ? 'done' : 'listed', job.setId, f.rel, f.node_uid, f.gen).changes
        ) {
          lost = true; // the row started over under another node, or was sent back: this walk stops
          return;
        }
        for (let i = next; i < end; i++) {
          // An item checked again replaces what it found before.
          const t: Tally = { counts: {}, samples: {} };
          tally(t, results[i]!, f);
          unmerge(job, readFound((oldFound.get(job.setId, todo[i].uid) as { found: string | null } | undefined)?.found));
          doneNode.run(job.setId, todo[i].uid, f.rel, saveFound(t));
          merge(job, t);
        }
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
    const row = db.prepare(`SELECT ${FOLDER_COLS} FROM drive_check_folders WHERE set_id = ? AND rel = ?`).get(job.setId, f.rel) as unknown as Folder | undefined;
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
export function setCheckClockForTests(c: { sleep: (ms: number, signal: AbortSignal) => Promise<void>; now: () => number; pollMs?: number }) {
  st.sleep = c.sleep;
  st.now = c.now;
  st.pollMs = c.pollMs ?? 30_000;
  st.backoff = { until: 0, ms: 0, slowUntil: 0, lastBad: 0, seen: -1 };
}

let inboxPeak = 0;
/** For tests: the most events the check's inbox held at once (reset by the call). */
export function inboxPeakForTests() {
  const n = inboxPeak;
  inboxPeak = 0;
  return n;
}

/** For tests: the worker of the running check. */
export const checkWorkerForTests = () => st.live?.done ?? null;
