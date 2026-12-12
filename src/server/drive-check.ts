import { getDb, meta, backupSets } from './db';
import { catalog } from './catalog';
import { runtime } from './drive';
import type { ExpectedNode, VerifyTreeResult } from './proton/types';

/**
 * "Check on Drive" for file-mode sets (SDK diagnostic module, runtime.verifyTree).
 * Quick: structure, signatures, extended attributes and the first block of each
 * file. Full: every byte. The expected tree is what the catalog says the set
 * uploaded (name, size, SHA-1). One check at a time, cancellable, read-only.
 */

export type CheckLevel = 'quick' | 'full';

export type Category = 'differ' | 'missing' | 'extra' | 'decrypt' | 'signature' | 'metadata' | 'content' | 'unreachable' | 'fatal';

export interface CheckResult {
  level: CheckLevel;
  at: number;
  ms: number;
  requests: number;
  checkedNodes: number;
  counts: Partial<Record<Category, number>>;
  /** A few names per category, for the dialog (never exported). */
  samples: Partial<Record<Category, string[]>>;
  messages: string[];
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

interface Job {
  setId: string;
  level: CheckLevel;
  startedAt: number;
  progress: { loadedNodes: number; checkedNodes: number; allNodesLoaded: boolean };
  ctrl: AbortController;
}

const g = globalThis as unknown as { __pdDriveCheck?: { job: Job | null } };
const st = g.__pdDriveCheck ?? (g.__pdDriveCheck = { job: null });

const key = (setId: string) => `driveCheck:${setId}`;

export function lastCheck(setId: string): CheckResult | null {
  try {
    return JSON.parse(meta.get(key(setId)) ?? 'null');
  } catch {
    return null;
  }
}

export function runningCheck(setId?: string) {
  const j = st.job;
  if (!j || (setId && j.setId !== setId)) return null;
  return { setId: j.setId, level: j.level, startedAt: j.startedAt, progress: { ...j.progress } };
}

export function cancelCheck(setId: string): boolean {
  if (st.job?.setId !== setId) return false;
  st.job.ctrl.abort();
  return true;
}

/** The set's folder as the catalog knows it: rel paths below the set's subfolder. */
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
    if (r.rel === subfolder) continue;
    if (!r.rel.startsWith(prefix)) continue;
    const rel = r.rel.slice(prefix.length);
    if (r.kind === 'dir') {
      ensureDir(rel);
      continue;
    }
    const i = rel.lastIndexOf('/');
    const parent = ensureDir(i < 0 ? '' : rel.slice(0, i));
    parent.children!.push({
      name: rel.slice(i + 1),
      ...(r.sha1 && { expectedSha1: r.sha1 }),
      ...(r.size != null && r.size >= 0 && { expectedSizeInBytes: r.size }),
    });
  }
  return root;
}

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
  if (c.extra) out.push(`${n(c.extra, 'item', 'items')} on Drive ${c.extra === 1 ? 'is' : 'are'} not in the backup record (for example files excluded later). This is not an error.`);
  return out;
}

/** Start a check; one at a time for the whole app. */
export function startCheck(setId: string, level: CheckLevel): { ok: true } | { ok: false; status: number; error: string } {
  if (st.job) return { ok: false, status: 409, error: 'A check is already running. Try again when it finishes.' };
  const set = backupSets.get(setId);
  if (!set) return { ok: false, status: 404, error: 'not found' };
  if (!set.folderUid) return { ok: false, status: 409, error: 'Run the set once first: there is nothing on Drive to check yet.' };
  const job: Job = { setId, level, startedAt: Date.now(), progress: { loadedNodes: 0, checkedNodes: 0, allNodesLoaded: false }, ctrl: new AbortController() };
  st.job = job;
  void run(job, set.folderUid, set.targetSubfolder).finally(() => {
    if (st.job === job) st.job = null;
  });
  return { ok: true };
}

async function run(job: Job, folderUid: string, subfolder: string) {
  const counts: Partial<Record<Category, number>> = {};
  const samples: Partial<Record<Category, string[]>> = {};
  let requests = 0;
  let error: string | undefined;
  // Folders continued in "<name> · part N": which part holds a file is not recorded,
  // so structure findings inside them are not meaningful.
  const split = new Set<string>();
  for (const p of catalog.partsSummary(job.setId)) {
    const dir = catalog.getDir(job.setId, p.rel);
    if (dir?.nodeUid) split.add(dir.nodeUid);
    for (const x of catalog.parts(job.setId, p.rel)) split.add(x.nodeUid);
  }
  try {
    const rt = await runtime();
    if (!rt.verifyTree) throw new Error('This build cannot check on Drive.');
    const before = rt.requestStats().total;
    try {
      for await (const r of rt.verifyTree(folderUid, {
        content: job.level === 'full' ? true : 'peakOnly',
        expected: expectedTree(job.setId, subfolder),
        signal: job.ctrl.signal,
        onProgress: (p) => (job.progress = p),
      })) {
        const cat = classify(r, split);
        if (!cat) continue;
        counts[cat] = (counts[cat] ?? 0) + 1;
        const list = (samples[cat] ??= []);
        if (list.length < 20 && r.name) list.push(r.name);
      }
    } finally {
      requests = rt.requestStats().total - before;
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const cancelled = job.ctrl.signal.aborted;
  const serious = (['differ', 'missing', 'content', 'decrypt', 'signature', 'metadata', 'fatal'] as Category[]).some((c) => counts[c]);
  const result: CheckResult = {
    level: job.level,
    at: Date.now(),
    ms: Date.now() - job.startedAt,
    requests,
    checkedNodes: job.progress.checkedNodes,
    counts,
    samples,
    messages: error ? [`The check could not run: ${error.slice(0, 200)}`] : describeCounts(counts),
    ok: !serious && !error && !cancelled,
    ...(cancelled && { cancelled: true }),
    ...(error && { error: error.slice(0, 200) }),
  };
  meta.set(key(job.setId), JSON.stringify(result));
}

function classify(r: VerifyTreeResult, split: Set<string>): Category | null {
  const cat = CATEGORY[r.type];
  if (!cat) return null;
  if ((cat === 'missing' || cat === 'extra' || cat === 'differ') && r.parentUid && split.has(r.parentUid)) return null;
  if (cat === 'extra' && r.name && / · part \d+$/.test(r.name)) return null;
  return cat;
}
