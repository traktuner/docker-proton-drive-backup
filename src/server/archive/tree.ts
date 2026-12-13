import { getDb, stmt } from '../db';
import { versions } from './versions';
import { withReadSession } from './runner';

/**
 * Versions index (docs/design/versioned-backup.md §5, §7): the file tree of a few
 * versions in SQLite, so browsing costs no engine call and no Proton request.
 * Built from `restic ls --json` (trees come from the engine cache). At most
 * MAX_INDEXED versions are kept: the newest and the most recently opened.
 */

export const MAX_INDEXED = () => Math.max(1, Number(process.env.PDB_INDEXED_VERSIONS) || 3);

export interface TreeEntry {
  path: string;
  name: string;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  size: number | null;
  mtime: number | null;
}

interface Job {
  done: number;
  total: number;
  error: string | null;
  promise: Promise<void>;
}

const g = globalThis as unknown as { __pdArchiveIndex?: Map<string, Job> };
const jobs: Map<string, Job> = g.__pdArchiveIndex ?? (g.__pdArchiveIndex = new Map());
const key = (setId: string, snap: string) => `${setId}:${snap}`;

export function indexJob(setId: string, snap: string): { done: number; total: number; error: string | null } | null {
  const j = jobs.get(key(setId, snap));
  return j ? { done: j.done, total: j.total, error: j.error } : null;
}

const parentOf = (p: string) => {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
};

/** Start (or join) building the index of one version. */
export function ensureIndexed(setId: string, snap: string): Job {
  const k = key(setId, snap);
  const running = jobs.get(k);
  if (running) return running;
  const v = versions.get(setId, snap);
  const job: Job = { done: 0, total: (v?.files ?? 0) + Math.round((v?.files ?? 0) * 0.1), error: null, promise: Promise.resolve() };
  job.promise = (async () => {
    const db = getDb();
    stmt('DELETE FROM archive_tree WHERE set_id = ? AND snapshot_id = ?').run(setId, snap);
    const ins = stmt('INSERT OR REPLACE INTO archive_tree (set_id, snapshot_id, path, parent, name, kind, size, mtime) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    let batch: unknown[][] = [];
    const flush = () => {
      if (!batch.length) return;
      db.exec('BEGIN');
      try {
        for (const r of batch) ins.run(...(r as never[]));
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      batch = [];
    };
    const r = await withReadSession(setId, (run) =>
      run(['ls', '--json', snap], {
        onJson: (m) => {
          if (m.message_type !== 'node' && m.struct_type !== 'node') return;
          const p = String(m.path ?? '');
          if (!p.startsWith('/')) return;
          const kind = m.type === 'file' || m.type === 'dir' || m.type === 'symlink' ? (m.type as TreeEntry['kind']) : 'other';
          batch.push([setId, snap, p, parentOf(p), String(m.name ?? p.split('/').pop()), kind, typeof m.size === 'number' ? m.size : null, m.mtime ? Date.parse(String(m.mtime)) : null]);
          job.done++;
          if (job.done > job.total) job.total = job.done;
          if (batch.length >= 5000) flush();
        },
      }),
    );
    flush();
    if (r.code !== 0) throw new Error('The file list of this version could not be read.');
    versions.setIndexed(setId, snap, true);
    job.total = job.done;
    evict(setId, snap);
  })()
    .catch((e) => {
      job.error = e instanceof Error ? e.message : String(e);
      stmt('DELETE FROM archive_tree WHERE set_id = ? AND snapshot_id = ?').run(setId, snap);
    })
    .finally(() => setTimeout(() => jobs.delete(k), job.error ? 30_000 : 0));
  jobs.set(k, job);
  return job;
}

/** Keep the newest and the most recently opened versions; drop the rest. */
function evict(setId: string, keep: string) {
  const all = versions.list(setId).filter((v) => v.indexed);
  const newest = versions.latest(setId)?.snapshotId;
  const ranked = all
    .filter((v) => v.snapshotId !== newest && v.snapshotId !== keep)
    .sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0));
  const room = MAX_INDEXED() - [newest, keep].filter((x, i, a) => x && a.indexOf(x) === i).length;
  for (const v of ranked.slice(Math.max(0, room))) {
    stmt('DELETE FROM archive_tree WHERE set_id = ? AND snapshot_id = ?').run(setId, v.snapshotId);
    versions.setIndexed(setId, v.snapshotId, false);
  }
}

export async function indexVersionInBackground(setId: string, snap: string): Promise<void> {
  await ensureIndexed(setId, snap).promise;
}

export function listDir(setId: string, snap: string, dir: string): TreeEntry[] {
  return stmt(
    `SELECT path, name, kind, size, mtime FROM archive_tree WHERE set_id = ? AND snapshot_id = ? AND parent = ?
     ORDER BY CASE kind WHEN 'dir' THEN 0 ELSE 1 END, name COLLATE NOCASE`,
  ).all(setId, snap, dir) as unknown as TreeEntry[];
}

export function getEntry(setId: string, snap: string, p: string): TreeEntry | null {
  return (stmt('SELECT path, name, kind, size, mtime FROM archive_tree WHERE set_id = ? AND snapshot_id = ? AND path = ?').get(setId, snap, p) as TreeEntry | undefined) ?? null;
}

/** "Search in this version": names containing q (case-insensitive), at most `limit`. */
export function searchVersion(setId: string, snap: string, q: string, limit = 500): TreeEntry[] {
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return stmt(
    `SELECT path, name, kind, size, mtime FROM archive_tree WHERE set_id = ? AND snapshot_id = ? AND name LIKE ? ESCAPE '\\'
     ORDER BY CASE kind WHEN 'dir' THEN 0 ELSE 1 END, length(path), path LIMIT ?`,
  ).all(setId, snap, like, limit) as unknown as TreeEntry[];
}

/** Size and file count below a folder (selection footer, "over 2 GB" hint). */
export function folderTotals(setId: string, snap: string, dir: string): { bytes: number; files: number } {
  const like = `${dir.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`;
  const r = stmt(
    `SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM archive_tree WHERE set_id = ? AND snapshot_id = ? AND kind = 'file' AND path LIKE ? ESCAPE '\\'`,
  ).get(setId, snap, like) as { bytes: number; files: number };
  return r;
}

/**
 * All versions of one file (§7): `restic find` over the engine cache (trees only,
 * no Proton request for data). Returns one row per version that has the file.
 */
export async function fileVersions(setId: string, p: string): Promise<{ snapshotId: string; time: number; size: number | null; mtime: number | null }[]> {
  const base = p.split('/').pop() ?? '';
  const pattern = base.replace(/[[\]*?\\]/g, (c) => `\\${c}`);
  const out: { snapshotId: string; time: number; size: number | null; mtime: number | null }[] = [];
  const times = new Map(versions.list(setId).map((v) => [v.snapshotId, v.time]));
  const r = await withReadSession(setId, (run) =>
    run(['find', '--json', '--', pattern], {
      onJson: (m) => {
        const rows = Array.isArray(m.array) ? (m.array as Record<string, unknown>[]) : [m];
        for (const row of rows) {
          const snap = String(row.snapshot ?? '');
          for (const hit of (row.matches as Record<string, unknown>[] | undefined) ?? []) {
            if (hit.path !== p) continue;
            const full = [...times.keys()].find((id) => id.startsWith(snap)) ?? snap;
            out.push({ snapshotId: full, time: times.get(full) ?? 0, size: typeof hit.size === 'number' ? hit.size : null, mtime: hit.mtime ? Date.parse(String(hit.mtime)) : null });
          }
        }
      },
    }),
  );
  if (r.code !== 0) throw new Error('Could not search the versions of this file.');
  return out.sort((a, b) => b.time - a.time);
}
