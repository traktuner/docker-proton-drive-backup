import { stmt, tx } from '../db';

/** restic's file types (REST protocol). */
export const FILE_TYPES = ['config', 'keys', 'locks', 'snapshots', 'index', 'data'] as const;
export type FileType = (typeof FILE_TYPES)[number];

/**
 * ok       on Drive and in use
 * retired  restic deleted it; still on Drive because a parity group needs it
 * missing  not found on Drive; repair chain pending or failed
 * check    a Drive event touched it; verify before trusting
 * gone     deleted for good (kept only while a stripe member refers to it)
 */
export type FileState = 'ok' | 'retired' | 'missing' | 'check' | 'gone';

export interface RepoFile {
  type: FileType;
  name: string;
  size: number;
  nodeUid: string | null;
  parentUid: string | null;
  state: FileState;
  createdAt: number;
}

const SELECT = `SELECT type, name, size, node_uid AS nodeUid, parent_uid AS parentUid, state, created_at AS createdAt FROM archive_files`;

export const repoCatalog = {
  get(setId: string, type: FileType, name: string): RepoFile | null {
    return (stmt(`${SELECT} WHERE set_id = ? AND type = ? AND name = ?`).get(setId, type, name) as RepoFile | undefined) ?? null;
  },

  /** Files restic may see: everything but retired and gone. */
  list(setId: string, type: FileType): RepoFile[] {
    return stmt(`${SELECT} WHERE set_id = ? AND type = ? AND state NOT IN ('retired', 'gone') ORDER BY name`).all(setId, type) as unknown as RepoFile[];
  },

  byState(setId: string, state: FileState): RepoFile[] {
    return stmt(`${SELECT} WHERE set_id = ? AND state = ?`).all(setId, state) as unknown as RepoFile[];
  },

  byNode(nodeUid: string): (RepoFile & { setId: string }) | null {
    return (
      (stmt(`SELECT set_id AS setId, type, name, size, node_uid AS nodeUid, parent_uid AS parentUid, state, created_at AS createdAt FROM archive_files WHERE node_uid = ?`).get(nodeUid) as
        | (RepoFile & { setId: string })
        | undefined) ?? null
    );
  },

  put(setId: string, f: Omit<RepoFile, 'createdAt' | 'state'> & { state?: FileState }): void {
    stmt(
      `INSERT INTO archive_files (set_id, type, name, size, node_uid, parent_uid, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(set_id, type, name) DO UPDATE SET size = excluded.size, node_uid = excluded.node_uid, parent_uid = excluded.parent_uid, state = excluded.state`,
    ).run(setId, f.type, f.name, f.size, f.nodeUid, f.parentUid, f.state ?? 'ok', Date.now());
  },

  setState(setId: string, type: FileType, name: string, state: FileState): void {
    stmt('UPDATE archive_files SET state = ? WHERE set_id = ? AND type = ? AND name = ?').run(state, setId, type, name);
  },

  setNode(setId: string, type: FileType, name: string, nodeUid: string | null, parentUid: string | null): void {
    stmt('UPDATE archive_files SET node_uid = ?, parent_uid = ? WHERE set_id = ? AND type = ? AND name = ?').run(nodeUid, parentUid, setId, type, name);
  },

  remove(setId: string, type: FileType, name: string): void {
    stmt('DELETE FROM archive_files WHERE set_id = ? AND type = ? AND name = ?').run(setId, type, name);
  },

  count(setId: string): { files: number; bytes: number; byState: Record<string, { n: number; bytes: number }> } {
    const rows = stmt('SELECT state, COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM archive_files WHERE set_id = ? GROUP BY state').all(setId) as {
      state: string;
      n: number;
      bytes: number;
    }[];
    const byState: Record<string, { n: number; bytes: number }> = {};
    let files = 0;
    let bytes = 0;
    for (const r of rows) {
      byState[r.state] = { n: r.n, bytes: r.bytes };
      if (r.state !== 'gone') {
        files += r.n;
        bytes += r.bytes;
      }
    }
    return { files, bytes, byState };
  },

  isEmpty(setId: string): boolean {
    return !stmt('SELECT 1 FROM archive_files WHERE set_id = ? LIMIT 1').get(setId);
  },

  clear(setId: string): void {
    tx(() => {
      stmt('DELETE FROM archive_files WHERE set_id = ?').run(setId);
      stmt('DELETE FROM archive_locks WHERE set_id = ?').run(setId);
    });
  },
};

export const lockCatalog = {
  record(setId: string, name: string, owner: string): void {
    stmt('INSERT OR REPLACE INTO archive_locks (set_id, name, owner, created_at) VALUES (?, ?, ?, ?)').run(setId, name, owner, Date.now());
  },
  remove(setId: string, name: string): void {
    stmt('DELETE FROM archive_locks WHERE set_id = ? AND name = ?').run(setId, name);
  },
  all(setId: string): { name: string; owner: string; createdAt: number }[] {
    return stmt('SELECT name, owner, created_at AS createdAt FROM archive_locks WHERE set_id = ?').all(setId) as unknown as {
      name: string;
      owner: string;
      createdAt: number;
    }[];
  },
};
