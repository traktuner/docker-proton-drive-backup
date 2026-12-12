import fs from 'node:fs';
import { lastOccurrence, computeNextRun } from '../scheduler';
import type { BackupSet } from '../db';
import { archiveSets, archiveRuns, type ArchiveSet } from './sets';
import { archiveProgress, archiveQueueState, archiveRunning, detectNetworkShare } from './runner';
import { readPasswordFile } from './keys';
import { setDirs } from './paths';
import { cachedFolderSize } from '../folder-size';

/** The optional writable volume for "Restore to folder" (§7, decision 8). */
export const RESTORE_DIR = () => process.env.RESTORE_DIR || '/restore';

export function restoreVolume(): boolean {
  try {
    fs.accessSync(/*turbopackIgnore: true*/ RESTORE_DIR(), fs.constants.W_OK);
    return fs.statSync(/*turbopackIgnore: true*/ RESTORE_DIR()).isDirectory();
  } catch {
    return false;
  }
}

const asSchedule = (s: ArchiveSet) => s as unknown as BackupSet;

/** The weekly maintenance slot (verify + clean up) as a weekly schedule. */
function maintSchedule(s: ArchiveSet): BackupSet {
  return { ...asSchedule(s), schedule: 'weekly', scheduleDow: s.maintDow, scheduleHour: s.maintHour, scheduleMinute: s.maintMinute } as BackupSet;
}

export function backupDue(s: ArchiveSet, now: Date): boolean {
  if (s.lastStatus === 'running') return false;
  if (s.retryAt && s.retryAt <= now.getTime()) return true;
  if (s.schedule === 'off') return false;
  const occ = lastOccurrence(asSchedule(s), now);
  return occ != null && (s.lastRunAt ?? 0) < occ;
}

export function maintenanceDue(s: ArchiveSet, now: Date): boolean {
  if (s.lastStatus === 'running' || !s.stats.versions) return false;
  if (s.stats.maintRetryAt && s.stats.maintRetryAt <= now.getTime()) return true;
  const occ = lastOccurrence(maintSchedule(s), now);
  return occ != null && (s.lastMaintAt ?? s.createdAt) < occ;
}

/** A verify older than 14 days shows "Verify due" (§12.2). */
export const VERIFY_DUE_MS = 14 * 86400_000;

/** What the set list and the row need, without secrets. */
export function archiveView(s: ArchiveSet) {
  const now = Date.now();
  const running = archiveRunning(s.id);
  const verifyDue = !!s.stats.versions && now - (s.lastVerifiedAt ?? s.createdAt) > VERIFY_DUE_MS;
  return {
    id: s.id,
    name: s.name,
    mode: 'versioned' as const,
    sourcePaths: s.sourcePaths,
    targetPath: s.targetPath,
    targetSubfolder: s.folderName,
    folderName: s.folderName,
    schedule: s.schedule,
    scheduleHour: s.scheduleHour,
    scheduleMinute: s.scheduleMinute,
    scheduleDow: s.scheduleDow,
    excludes: s.excludes,
    includeHidden: s.includeHidden,
    skipThumbnails: false,
    retention: s.retention,
    protection: s.protection,
    maintDow: s.maintDow,
    maintHour: s.maintHour,
    maintMinute: s.maintMinute,
    networkShare: s.networkShare,
    detectedShare: detectNetworkShare(s),
    cacheLimitMb: s.cacheLimitMb,
    keyOnDrive: s.keyOnDrive,
    hasKey: !!readPasswordFile(setDirs(s.id).password),
    state: s.state,
    stateDetail: s.stateDetail,
    verifyDue,
    stats: s.stats,
    lastRunAt: s.lastRunAt,
    lastStatus: s.lastStatus,
    lastMessage: s.lastMessage,
    lastVerifiedAt: s.lastVerifiedAt,
    lastCleanupAt: s.lastCleanupAt,
    running,
    /** Waiting behind another run: 'queued' (Stop), 'stopped' (Run re-arms it), or null. */
    queue: running ? null : archiveQueueState(s.id),
    progress: archiveProgress(s.id),
    nextRunAt: computeNextRun(asSchedule(s)),
    nextMaintAt: computeNextRun(maintSchedule(s)),
    retryAt: s.retryAt,
    recentRuns: archiveRuns.recent(s.id, 8),
    lastSuccessAt: archiveRuns.lastSuccessAt(s.id),
    createdAt: s.createdAt,
    driveSize: cachedFolderSize(s.id),
  };
}

export const allArchiveViews = () => archiveSets.all().map(archiveView);
