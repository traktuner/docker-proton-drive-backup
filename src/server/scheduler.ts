import { backupSets, type BackupSet } from './db';
import { runBackupSet } from './runner';
import { writeGate, drive, uploadsBusy } from './drive';
import { refreshFolderSize, folderSizeDue } from './folder-size';
import { archiveSets } from './archive/sets';
import { archiveTick, archiveAnythingDue, reconcileArchiveInterrupted } from './archive/schedule';
import { yieldMaintenance } from './archive/runner';
import { resumeChecks } from './drive-check';

/**
 * Minimal in-process scheduler. Ticks once a minute and runs any backup set
 * whose schedule is due. Times use the container's local time - set the TZ env
 * var to control it (defaults to UTC). Started from src/instrumentation.ts.
 */
const g = globalThis as unknown as { __pdSchedulerStarted?: boolean };

export function startScheduler() {
  if (g.__pdSchedulerStarted) return;
  g.__pdSchedulerStarted = true;
  reconcileInterrupted(); // resume runs killed mid-flight by the previous shutdown
  setInterval(tick, 60_000);
  setTimeout(tick, 10_000); // first check shortly after boot (catches up missed runs)
  // "Check on Drive": continue a check that a restart or a sign-out interrupted.
  // Its own timer: a tick can run a backup for hours (the check waits for it anyway).
  const resume = () => void resumeChecks().catch((e) => console.error('[scheduler] drive check resume', e));
  setInterval(resume, 60_000);
  setTimeout(resume, 15_000);
  console.log('[scheduler] started (tz=%s)', process.env.TZ || 'UTC');
}

/**
 * A set still marked 'running' at boot was interrupted by a restart (its process
 * died). Flag it interrupted and clear its last run time so the occurrence check
 * sees the current scheduled slot as unattempted and re-runs it. Manual
 * (unscheduled) runs just show as interrupted; the user can re-run them.
 */
function reconcileInterrupted() {
  for (const s of backupSets.all()) {
    if (s.lastStatus === 'running') {
      console.log('[scheduler] marking interrupted backup set %s (%s)', s.name, s.id);
      backupSets.markInterrupted(s.id);
    }
  }
  reconcileArchiveInterrupted(); // Versioned sets: own table (src/server/archive)
}

let ticking = false;

/**
 * "On Drive: X": refresh sizes that are due (folder-size.ts), a few sets at a time,
 * never during runs. In the background: a slow answer from Proton on a huge tree
 * must never delay the scheduled runs of this tick.
 */
let sizing = false;
async function refreshStaleSizes() {
  if (sizing || uploadsBusy()) return;
  const stale = [
    ...backupSets.all().map((s) => ({ id: s.id, uid: s.folderUid })),
    ...archiveSets.all().map((s) => ({ id: s.id, uid: s.folderUid })),
  ].filter((x) => x.uid && folderSizeDue(x.id));
  if (!stale.length || (await writeGate())) return;
  sizing = true;
  try {
    const d = await drive();
    for (const x of stale.slice(0, 3)) {
      if (uploadsBusy()) break;
      await refreshFolderSize(d, x.id, x.uid);
    }
  } finally {
    sizing = false;
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    void refreshStaleSizes().catch(() => {});
    const now = new Date();
    const due = backupSets
      .all()
      .filter((s) => s.schedule !== 'off' && s.lastStatus !== 'running' && isDue(s, now));
    if (due.length === 0) {
      if (archiveAnythingDue(now) && !(await writeGate())) await archiveTick(now);
      return;
    }

    const blocked = await writeGate();
    if (blocked) {
      // Pause scheduled runs while signed out (or while the account is unconfirmed).
      // Write the skip once per set (not every tick) so we don't clobber the real
      // last-run result or churn the DB each minute. isDue() still treats the slot
      // as not attempted, so each set runs as soon as the gate opens.
      const msg = `Skipped: ${blocked}`;
      for (const s of due) {
        if (s.lastStatus === 'error' && s.lastMessage === msg) continue;
        backupSets.updateStatus(s.id, 'error', msg, false);
      }
      return;
    }
    // File-set backups come first too: a running Versioned maintenance yields.
    yieldMaintenance();
    for (const s0 of due) {
      // Re-read: an earlier run of this tick can take hours; the user may have
      // switched the schedule off, paused, or already run this set meanwhile.
      const s = backupSets.get(s0.id);
      if (!s || !isDue(s, new Date())) continue;
      console.log('[scheduler] running backup set %s (%s)', s.name, s.id);
      await runBackupSet(s.id); // runs one after the other (runner queue)
    }
    await archiveTick(new Date());
  } catch (e) {
    console.error('[scheduler] tick error', e);
  } finally {
    ticking = false;
  }
}

/**
 * The most recent scheduled slot at or before `now` (epoch ms), or null if none
 * has occurred yet. This is what makes catch-up robust: a set is due whenever it
 * hasn't run since its last slot, no matter how long the container was off.
 *  - hourly: the top of the current clock hour.
 *  - daily:  today at HH:MM if reached, else yesterday at HH:MM.
 *  - weekly: the most recent matching weekday at HH:MM (up to 7 days back).
 */
export function lastOccurrence(s: BackupSet, now: Date): number | null {
  if (s.schedule === 'hourly') {
    const d = new Date(now);
    d.setMinutes(s.scheduleMinute, 0, 0);
    if (d.getTime() > now.getTime()) d.setHours(d.getHours() - 1); // this hour's slot not reached yet
    return d.getTime();
  }
  if (s.schedule === 'daily') {
    const t = atTime(now, s.scheduleHour, s.scheduleMinute);
    if (t.getTime() <= now.getTime()) return t.getTime();
    t.setDate(t.getDate() - 1);
    return t.getTime();
  }
  if (s.schedule === 'weekly') {
    for (let i = 0; i <= 7; i++) {
      const t = atTime(now, s.scheduleHour, s.scheduleMinute);
      t.setDate(t.getDate() - i);
      if (t.getDay() === s.scheduleDow && t.getTime() <= now.getTime()) return t.getTime();
    }
  }
  return null;
}

/**
 * Due if the set has NOT started a run since its most recent scheduled slot.
 * Using the run-start time (not success) keeps this loop-free: a cancelled or
 * failed attempt still counts as "attempted this slot", so it won't re-fire every
 * tick - it waits for the next slot. Interrupted (zombie 'running') runs are
 * handled separately at startup via reconcileInterrupted().
 */
export function isDue(s: BackupSet, now: Date): boolean {
  // A manually paused set stays paused until the user resumes it - the scheduler
  // must not auto-resume it at the next slot.
  if (s.schedule === 'off' || s.lastStatus === 'running' || s.lastStatus === 'paused') return false;
  const occ = lastOccurrence(s, now);
  if (occ == null) return false;
  return (s.lastRunAt ?? 0) < occ;
}

function atTime(now: Date, h: number, m: number): Date {
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  return d;
}

/** Next scheduled run time in epoch ms, or null if not scheduled. */
export function computeNextRun(s: BackupSet, now = new Date()): number | null {
  if (s.schedule === 'off') return null;
  if (s.schedule === 'hourly') {
    const d = new Date(now);
    d.setMinutes(s.scheduleMinute, 0, 0);
    if (d.getTime() <= now.getTime()) d.setHours(d.getHours() + 1); // next :MM slot
    return d.getTime();
  }
  // daily / weekly: next occurrence of hour:minute (on the right weekday).
  const d = atTime(now, s.scheduleHour, s.scheduleMinute);
  if (s.schedule === 'daily') {
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  // weekly
  let delta = (s.scheduleDow - now.getDay() + 7) % 7;
  if (delta === 0 && d.getTime() <= now.getTime()) delta = 7;
  d.setDate(d.getDate() + delta);
  return d.getTime();
}
