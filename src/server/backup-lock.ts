/**
 * Backup-set operation lock.
 *
 * A run claims its set before it waits for the process-wide run queue. An async
 * edit holds the same claim until every Drive and database mutation completes.
 * This closes the gap where the database still shows a terminal status although
 * a run is queued or an edit is still in flight.
 *
 * Stored on globalThis because Next.js can instantiate route modules more than
 * once inside the same server process.
 */
const g = globalThis as unknown as { __pdBusyBackupSets?: Set<string> };
const busyBackupSets = g.__pdBusyBackupSets ?? (g.__pdBusyBackupSets = new Set<string>());
const fg = globalThis as unknown as { __pdForeground?: { n: number } };
const foreground = fg.__pdForeground ?? (fg.__pdForeground = { n: 0 });

export function claimBackupSet(id: string): boolean {
  if (busyBackupSets.has(id)) return false;
  busyBackupSets.add(id);
  return true;
}

export function releaseBackupSet(id: string): void {
  busyBackupSets.delete(id);
}

export function isBackupSetBusy(id: string): boolean {
  return busyBackupSets.has(id);
}

/**
 * Work the user waits for that does not lock a set (a test restore, a download of
 * a Versioned set). Returns the release function; call it exactly once.
 */
export function holdForeground(): () => void {
  foreground.n++;
  let done = false;
  return () => {
    if (!done) (done = true), foreground.n--;
  };
}

/** Any set running, restoring or being edited, or other foreground Drive work ("Check on Drive" waits for these). */
export function anyBackupSetBusy(): boolean {
  return busyBackupSets.size > 0 || foreground.n > 0;
}
