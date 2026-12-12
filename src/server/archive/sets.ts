import { nanoid } from 'nanoid';
import { getDb, stmt, tx, type Schedule, type SourceMark } from '../db';
import { normalizeProtonPath } from '../../lib/proton-path';
import { sanitizeSegment } from '../local';

/** "Keep versions". preset 'recommended' = 7 daily, 4 weekly, 12 monthly, 3 yearly. */
export interface Retention {
  preset: 'recommended' | 'all' | 'custom';
  hourly?: number;
  daily?: number;
  weekly?: number;
  monthly?: number;
  yearly?: number;
  last?: number;
}

export const RECOMMENDED: Required<Pick<Retention, 'daily' | 'weekly' | 'monthly' | 'yearly'>> = { daily: 7, weekly: 4, monthly: 12, yearly: 3 };

export type Protection = 'off' | 'standard' | 'high';

/** What the UI shows next to the run status (docs/design/versioned-backup.md §12.2). */
export type ArchiveState = 'new' | 'healthy' | 'preparing' | 'waiting' | 'storage-full' | 'needs-repair' | 'in-use';

export interface ArchiveStats {
  versions?: number;
  /** Bytes of all repository files on Drive (live + retired). */
  storedBytes?: number;
  /** Sum of the file sizes in the newest version. */
  sourceBytes?: number;
  /** Sum of the restored size of all versions (restic stats --mode restore-size). */
  totalRestoreBytes?: number;
  /** Bytes of retired packs still on Drive ("waiting for clean-up"). */
  retiredBytes?: number;
  parityBytes?: number;
  missingPacks?: number;
  unrecoverablePacks?: number;
  restoredFromTrash?: number;
  lastAddedBytes?: number;
  /** Maintenance that did not finish runs again after this time (next night). */
  maintRetryAt?: number;
  maintRetries?: number;
  unrecoverableChecked?: number;
}

export type ArchiveStatus = 'never' | 'running' | 'success' | 'error' | 'cancelled' | 'skipped';

export interface ArchiveSet {
  id: string;
  name: string;
  mode: 'versioned';
  sourcePaths: string[];
  targetPath: string;
  /** "<name> (versioned)": the set folder under targetPath. */
  folderName: string;
  schedule: Schedule;
  scheduleHour: number;
  scheduleMinute: number;
  scheduleDow: number;
  excludes: string[];
  includeHidden: boolean;
  pingUrl: string | null;
  retention: Retention;
  protection: Protection;
  maintDow: number;
  maintHour: number;
  maintMinute: number;
  networkShare: 'auto' | 'on' | 'off';
  cacheLimitMb: number;
  keyOnDrive: boolean;
  folderUid: string | null;
  layout: Record<string, string>;
  parentSnapshot: string | null;
  sourceMarks: Record<string, SourceMark>;
  sourceCounts: Record<string, number>;
  verifyRound: number;
  state: ArchiveState;
  stateDetail: string | null;
  stats: ArchiveStats;
  lastRunAt: number | null;
  lastStatus: ArchiveStatus;
  lastMessage: string | null;
  lastVerifiedAt: number | null;
  lastCleanupAt: number | null;
  lastMaintAt: number | null;
  retryCount: number;
  retryAt: number | null;
  createdAt: number;
}

interface Row {
  id: string;
  name: string;
  source_paths: string;
  target_path: string;
  folder_name: string;
  schedule: Schedule;
  schedule_hour: number;
  schedule_minute: number;
  schedule_dow: number;
  excludes: string;
  include_hidden: number;
  ping_url: string | null;
  retention: string;
  protection: string;
  maint_dow: number;
  maint_hour: number;
  maint_minute: number;
  network_share: string;
  cache_limit_mb: number;
  key_on_drive: number;
  folder_uid: string | null;
  layout: string;
  parent_snapshot: string | null;
  source_marks: string | null;
  source_counts: string | null;
  verify_round: number;
  state: string;
  state_detail: string | null;
  stats: string;
  last_run_at: number | null;
  last_status: string;
  last_message: string | null;
  last_verified_at: number | null;
  last_cleanup_at: number | null;
  last_maint_at: number | null;
  retry_count: number;
  retry_at: number | null;
  created_at: number;
}

function json<T>(raw: string | null | undefined, dflt: T): T {
  if (!raw) return dflt;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as T) : dflt;
  } catch {
    return dflt;
  }
}

function toSet(r: Row): ArchiveSet {
  return {
    id: r.id,
    name: r.name,
    mode: 'versioned',
    sourcePaths: json<string[]>(r.source_paths, []),
    targetPath: r.target_path,
    folderName: r.folder_name,
    schedule: r.schedule,
    scheduleHour: r.schedule_hour,
    scheduleMinute: r.schedule_minute,
    scheduleDow: r.schedule_dow,
    excludes: json<string[]>(r.excludes, []),
    includeHidden: !!r.include_hidden,
    pingUrl: r.ping_url,
    retention: json<Retention>(r.retention, { preset: 'recommended' }),
    protection: (['off', 'standard', 'high'].includes(r.protection) ? r.protection : 'standard') as Protection,
    maintDow: r.maint_dow,
    maintHour: r.maint_hour,
    maintMinute: r.maint_minute,
    networkShare: (['auto', 'on', 'off'].includes(r.network_share) ? r.network_share : 'auto') as ArchiveSet['networkShare'],
    cacheLimitMb: r.cache_limit_mb,
    keyOnDrive: !!r.key_on_drive,
    folderUid: r.folder_uid,
    layout: json<Record<string, string>>(r.layout, {}),
    parentSnapshot: r.parent_snapshot,
    sourceMarks: json<Record<string, SourceMark>>(r.source_marks, {}),
    sourceCounts: json<Record<string, number>>(r.source_counts, {}),
    verifyRound: r.verify_round,
    state: r.state as ArchiveState,
    stateDetail: r.state_detail,
    stats: json<ArchiveStats>(r.stats, {}),
    lastRunAt: r.last_run_at,
    lastStatus: r.last_status as ArchiveStatus,
    lastMessage: r.last_message,
    lastVerifiedAt: r.last_verified_at,
    lastCleanupAt: r.last_cleanup_at,
    lastMaintAt: r.last_maint_at,
    retryCount: r.retry_count,
    retryAt: r.retry_at,
    createdAt: r.created_at,
  };
}

export interface CreateArchiveSet {
  id?: string;
  name: string;
  sourcePaths: string[];
  targetPath: string;
  folderName?: string;
  schedule?: Schedule;
  scheduleHour?: number;
  scheduleMinute?: number;
  scheduleDow?: number;
  excludes?: string[];
  includeHidden?: boolean;
  pingUrl?: string | null;
  retention?: Retention;
  protection?: Protection;
  maintDow?: number;
  maintHour?: number;
  maintMinute?: number;
  networkShare?: ArchiveSet['networkShare'];
  cacheLimitMb?: number;
  keyOnDrive?: boolean;
  folderUid?: string | null;
  state?: ArchiveState;
}

export const VERSIONED_SUFFIX = ' (versioned)';

/** "<name> (versioned)", sanitised for Drive. */
export function versionedFolderName(desired: string): string {
  const base = sanitizeSegment(desired.trim()).replace(/ \(versioned\)$/i, '');
  return `${base}${VERSIONED_SUFFIX}`;
}

const COLS: Record<keyof Omit<CreateArchiveSet, 'id'>, [string, (v: unknown) => unknown]> = {
  name: ['name', (v) => v],
  sourcePaths: ['source_paths', (v) => JSON.stringify(v)],
  targetPath: ['target_path', (v) => v],
  folderName: ['folder_name', (v) => v],
  schedule: ['schedule', (v) => v],
  scheduleHour: ['schedule_hour', (v) => v],
  scheduleMinute: ['schedule_minute', (v) => v],
  scheduleDow: ['schedule_dow', (v) => v],
  excludes: ['excludes', (v) => JSON.stringify(v)],
  includeHidden: ['include_hidden', (v) => (v ? 1 : 0)],
  pingUrl: ['ping_url', (v) => v ?? null],
  retention: ['retention', (v) => JSON.stringify(v)],
  protection: ['protection', (v) => v],
  maintDow: ['maint_dow', (v) => v],
  maintHour: ['maint_hour', (v) => v],
  maintMinute: ['maint_minute', (v) => v],
  networkShare: ['network_share', (v) => v],
  cacheLimitMb: ['cache_limit_mb', (v) => v],
  keyOnDrive: ['key_on_drive', (v) => (v ? 1 : 0)],
  folderUid: ['folder_uid', (v) => v ?? null],
  state: ['state', (v) => v],
};

export const archiveSets = {
  all(): ArchiveSet[] {
    return (getDb().prepare('SELECT * FROM archive_sets ORDER BY created_at DESC').all() as unknown as Row[]).map(toSet);
  },

  get(id: string): ArchiveSet | null {
    const r = stmt('SELECT * FROM archive_sets WHERE id = ?').get(id) as Row | undefined;
    return r ? toSet(r) : null;
  },

  /** A folder name not used by another Versioned set under the same target. */
  uniqueFolderName(desired: string, targetPath: string, exceptId?: string): string {
    const t = normalizeProtonPath(targetPath);
    const taken = new Set(this.all().filter((s) => s.id !== exceptId && normalizeProtonPath(s.targetPath) === t).map((s) => s.folderName));
    const base = versionedFolderName(desired);
    if (!taken.has(base)) return base;
    const stem = base.slice(0, -VERSIONED_SUFFIX.length);
    for (let i = 2; ; i++) {
      const c = `${stem}-${i}${VERSIONED_SUFFIX}`;
      if (!taken.has(c)) return c;
    }
  },

  create(input: CreateArchiveSet): ArchiveSet {
    const id = input.id ?? nanoid(12);
    const folderName = input.folderName ?? this.uniqueFolderName(input.name, input.targetPath);
    const fields: [string, unknown][] = [
      ['id', id],
      ['created_at', Date.now()],
      ['folder_name', folderName],
    ];
    for (const [k, [col, conv]] of Object.entries(COLS)) {
      if (k === 'folderName') continue;
      const v = (input as unknown as Record<string, unknown>)[k];
      if (v !== undefined) fields.push([col, conv(v)]);
    }
    getDb()
      .prepare(`INSERT INTO archive_sets (${fields.map((f) => f[0]).join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`)
      .run(...(fields.map((f) => f[1]) as never[]));
    return this.get(id)!;
  },

  update(id: string, patch: Partial<CreateArchiveSet>): ArchiveSet | null {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, [col, conv]] of Object.entries(COLS)) {
      const v = (patch as Record<string, unknown>)[k];
      if (v === undefined) continue;
      sets.push(`${col} = ?`);
      vals.push(conv(v));
    }
    if (sets.length) getDb().prepare(`UPDATE archive_sets SET ${sets.join(', ')} WHERE id = ?`).run(...(vals as never[]), id);
    return this.get(id);
  },

  delete(id: string): void {
    tx(() => {
      for (const t of ['archive_files', 'archive_locks', 'archive_versions', 'archive_tree', 'archive_stripes', 'archive_stripe_members', 'archive_runs']) {
        getDb().prepare(`DELETE FROM ${t} WHERE set_id = ?`).run(id);
      }
      getDb().prepare('DELETE FROM archive_sets WHERE id = ?').run(id);
    });
  },

  updateStatus(id: string, status: ArchiveStatus, message: string | null, ran = false): void {
    stmt(
      `UPDATE archive_sets SET last_status = ?, last_message = ?, last_run_at = COALESCE(?, last_run_at) WHERE id = ?`,
    ).run(status, message, ran ? Date.now() : null, id);
  },

  setState(id: string, state: ArchiveState, detail: string | null = null): void {
    stmt('UPDATE archive_sets SET state = ?, state_detail = ? WHERE id = ?').run(state, detail, id);
  },

  setLayout(id: string, layout: Record<string, string>, folderUid: string | null): void {
    stmt('UPDATE archive_sets SET layout = ?, folder_uid = ? WHERE id = ?').run(JSON.stringify(layout), folderUid, id);
  },

  setParent(id: string, snapshotId: string | null): void {
    stmt('UPDATE archive_sets SET parent_snapshot = ? WHERE id = ?').run(snapshotId, id);
  },

  setSourceMarks(id: string, marks: Record<string, SourceMark>, counts: Record<string, number>): void {
    stmt('UPDATE archive_sets SET source_marks = ?, source_counts = ? WHERE id = ?').run(JSON.stringify(marks), JSON.stringify(counts), id);
  },

  mergeStats(id: string, patch: ArchiveStats): void {
    const cur = this.get(id);
    if (!cur) return;
    stmt('UPDATE archive_sets SET stats = ? WHERE id = ?').run(JSON.stringify({ ...cur.stats, ...patch }), id);
  },

  markMaintenance(id: string, what: { verified?: boolean; cleaned?: boolean; round?: number }): void {
    const now = Date.now();
    if (what.verified) stmt('UPDATE archive_sets SET last_verified_at = ? WHERE id = ?').run(now, id);
    if (what.cleaned) stmt('UPDATE archive_sets SET last_cleanup_at = ? WHERE id = ?').run(now, id);
    if (what.round !== undefined) stmt('UPDATE archive_sets SET verify_round = ? WHERE id = ?').run(what.round, id);
    stmt('UPDATE archive_sets SET last_maint_at = ? WHERE id = ?').run(now, id);
  },

  /** A scheduled maintenance started: its weekly slot counts as taken (§7). */
  noteMaintenanceAttempt(id: string): void {
    stmt('UPDATE archive_sets SET last_maint_at = ? WHERE id = ?').run(Date.now(), id);
  },

  setRetry(id: string, count: number, at: number | null): void {
    stmt('UPDATE archive_sets SET retry_count = ?, retry_at = ? WHERE id = ?').run(count, at, id);
  },

  markInterrupted(id: string): void {
    stmt(`UPDATE archive_sets SET last_status = 'cancelled', last_message = 'Interrupted by a restart', last_run_at = NULL WHERE id = ?`).run(id);
  },
};

export interface ArchiveRun {
  id: number;
  kind: 'backup' | 'verify' | 'cleanup' | 'restore' | 'repair' | 'prepare';
  startedAt: number;
  finishedAt: number;
  status: 'success' | 'error' | 'cancelled' | 'skipped';
  message: string | null;
  exitCode: number | null;
  snapshotId: string | null;
  addedBytes: number | null;
  files: number | null;
  bytes: number | null;
  requests: number | null;
}

export const archiveRuns = {
  record(setId: string, r: Omit<ArchiveRun, 'id'>): void {
    stmt(
      `INSERT INTO archive_runs (set_id, kind, started_at, finished_at, status, message, exit_code, snapshot_id, added_bytes, files, bytes, requests)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(setId, r.kind, r.startedAt, r.finishedAt, r.status, r.message, r.exitCode, r.snapshotId, r.addedBytes, r.files, r.bytes, r.requests);
    stmt(
      `DELETE FROM archive_runs WHERE set_id = ? AND id NOT IN (SELECT id FROM archive_runs WHERE set_id = ? ORDER BY started_at DESC LIMIT 100)`,
    ).run(setId, setId);
  },
  recent(setId: string, limit = 8): ArchiveRun[] {
    return stmt(
      `SELECT id, kind, started_at AS startedAt, finished_at AS finishedAt, status, message, exit_code AS exitCode,
              snapshot_id AS snapshotId, added_bytes AS addedBytes, files, bytes, requests
       FROM archive_runs WHERE set_id = ? ORDER BY started_at DESC LIMIT ?`,
    ).all(setId, limit) as unknown as ArchiveRun[];
  },
  lastSuccessAt(setId: string): number | null {
    const r = stmt(`SELECT finished_at AS t FROM archive_runs WHERE set_id = ? AND kind = 'backup' AND status = 'success' ORDER BY started_at DESC LIMIT 1`).get(setId) as
      | { t: number }
      | undefined;
    return r?.t ?? null;
  },
};
