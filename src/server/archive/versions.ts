import { stmt, tx } from '../db';

export interface Version {
  snapshotId: string;
  time: number;
  addedBytes: number | null;
  files: number | null;
  bytes: number | null;
  paths: string[];
  indexed: boolean;
  openedAt: number | null;
}

interface Row {
  snapshot_id: string;
  time: number;
  added_bytes: number | null;
  files: number | null;
  bytes: number | null;
  paths: string;
  indexed: number;
  opened_at: number | null;
}

const toVersion = (r: Row): Version => ({
  snapshotId: r.snapshot_id,
  time: r.time,
  addedBytes: r.added_bytes,
  files: r.files,
  bytes: r.bytes,
  paths: (() => {
    try {
      return JSON.parse(r.paths);
    } catch {
      return [];
    }
  })(),
  indexed: r.indexed === 1,
  openedAt: r.opened_at,
});

/** restic `snapshots --json` entry (the fields we use). */
export interface SnapshotJson {
  id: string;
  short_id?: string;
  time: string;
  paths?: string[];
  tags?: string[];
  summary?: { total_files_processed?: number; total_bytes_processed?: number; data_added_packed?: number; data_added?: number };
}

export const versions = {
  list(setId: string): Version[] {
    return (stmt('SELECT * FROM archive_versions WHERE set_id = ? ORDER BY time DESC').all(setId) as unknown as Row[]).map(toVersion);
  },
  get(setId: string, snapshotId: string): Version | null {
    const r = stmt('SELECT * FROM archive_versions WHERE set_id = ? AND snapshot_id = ?').get(setId, snapshotId) as Row | undefined;
    return r ? toVersion(r) : null;
  },
  latest(setId: string): Version | null {
    const r = stmt('SELECT * FROM archive_versions WHERE set_id = ? ORDER BY time DESC LIMIT 1').get(setId) as Row | undefined;
    return r ? toVersion(r) : null;
  },
  count(setId: string): number {
    return (stmt('SELECT COUNT(*) AS n FROM archive_versions WHERE set_id = ?').get(setId) as { n: number }).n;
  },
  upsert(setId: string, v: Omit<Version, 'indexed' | 'openedAt'>): void {
    stmt(
      `INSERT INTO archive_versions (set_id, snapshot_id, time, added_bytes, files, bytes, paths) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(set_id, snapshot_id) DO UPDATE SET time = excluded.time,
         added_bytes = COALESCE(excluded.added_bytes, added_bytes), files = COALESCE(excluded.files, files),
         bytes = COALESCE(excluded.bytes, bytes), paths = excluded.paths`,
    ).run(setId, v.snapshotId, v.time, v.addedBytes, v.files, v.bytes, JSON.stringify(v.paths));
  },
  /** Make the table match the engine's list of snapshots (after forget, import, cold start). */
  sync(setId: string, snaps: SnapshotJson[]): void {
    tx(() => {
      const keep = new Set<string>();
      for (const s of snaps) {
        keep.add(s.id);
        versions.upsert(setId, {
          snapshotId: s.id,
          time: Date.parse(s.time),
          addedBytes: s.summary?.data_added_packed ?? s.summary?.data_added ?? null,
          files: s.summary?.total_files_processed ?? null,
          bytes: s.summary?.total_bytes_processed ?? null,
          paths: s.paths ?? [],
        });
      }
      for (const v of versions.list(setId)) if (!keep.has(v.snapshotId)) versions.remove(setId, v.snapshotId);
    });
  },
  remove(setId: string, snapshotId: string): void {
    tx(() => {
      stmt('DELETE FROM archive_tree WHERE set_id = ? AND snapshot_id = ?').run(setId, snapshotId);
      stmt('DELETE FROM archive_versions WHERE set_id = ? AND snapshot_id = ?').run(setId, snapshotId);
    });
  },
  markOpened(setId: string, snapshotId: string): void {
    stmt('UPDATE archive_versions SET opened_at = ? WHERE set_id = ? AND snapshot_id = ?').run(Date.now(), setId, snapshotId);
  },
  setIndexed(setId: string, snapshotId: string, indexed: boolean): void {
    stmt('UPDATE archive_versions SET indexed = ? WHERE set_id = ? AND snapshot_id = ?').run(indexed ? 1 : 0, setId, snapshotId);
  },
  /** Sum of the version sizes (for "% saved"). */
  totalBytes(setId: string): number {
    return (stmt('SELECT COALESCE(SUM(bytes), 0) AS n FROM archive_versions WHERE set_id = ?').get(setId) as { n: number }).n;
  },
};
