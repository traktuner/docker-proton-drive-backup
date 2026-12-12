import { archiveSets } from './sets';
import { runArchive, startArchiveRun, yieldMaintenance, archiveRunning, archiveShuttingDown } from './runner';
import { backupDue, maintenanceDue } from './view';
import { cleanupDrafts } from './create';

/**
 * Scheduler part for Versioned sets, called from the scheduler tick after the
 * file sets (one queue for all backup runs). Backups first; a due backup ends a
 * running verify/clean-up cleanly (§2, §7). Maintenance runs weekly at its slot.
 */
export function reconcileArchiveInterrupted(): void {
  for (const s of archiveSets.all()) if (s.lastStatus === 'running') archiveSets.markInterrupted(s.id);
  cleanupDrafts();
}

export async function archiveTick(now = new Date()): Promise<void> {
  if (archiveShuttingDown()) return;
  const sets = archiveSets.all();
  const dueBackups = sets.filter((s) => backupDue(s, now));
  if (dueBackups.length) yieldMaintenance();
  for (const s0 of dueBackups) {
    const s = archiveSets.get(s0.id);
    if (!s || !backupDue(s, new Date())) continue;
    console.log('[scheduler] running versioned set %s (%s)', s.name, s.id);
    await runArchive(s.id, 'backup', { retry: !!s.retryAt });
  }
  // Maintenance is started, not awaited: the tick goes on, and a backup that comes
  // due meanwhile ends it cleanly (yieldMaintenance); it continues the next night.
  for (const s0 of sets) {
    const s = archiveSets.get(s0.id);
    if (!s || archiveRunning(s.id) || !maintenanceDue(s, new Date())) continue;
    console.log('[scheduler] maintenance of versioned set %s (%s)', s.name, s.id);
    startArchiveRun(s.id, 'maintenance');
  }
}

/** Is anything Versioned due (so the tick checks the write gate once)? */
export function archiveAnythingDue(now = new Date()): boolean {
  return archiveSets.all().some((s) => backupDue(s, now) || maintenanceDue(s, now));
}
