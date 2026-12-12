import type { AdapterStats } from './rest';
import type { ArchiveState } from './sets';

/**
 * Plain-words outcome of an engine command (docs/design/versioned-backup.md §12.6).
 * Raw engine output never reaches the UI or lastMessage: only these texts do.
 * The full stderr tail goes to the diagnostics export only.
 */
export interface Outcome {
  ok: boolean;
  /** A transient Proton problem: retry after 15 minutes (at most four times). */
  retry: boolean;
  state: ArchiveState | null;
  message: string;
}

export const MSG = {
  unknown: 'The backup engine stopped with an error. Details are in the diagnostics export.',
  waiting: 'Proton is limiting requests. The run continues automatically.',
  storageFull: 'Proton storage is full. Free space or change ‘Keep versions’.',
  inUse: 'Another installation is using this backup. Take it over under Edit, or stop the other one.',
  wrongKey: 'This recovery key does not match the backup.',
  locked: 'The backup data is locked by another run. The next run tries again.',
  noRepo: 'The backup data was not found on Drive. Check the folder, or import it again.',
  stopped: 'Stopped. Uploaded data is kept; the next run uploads only what is missing.',
  session: 'Proton session expired — reconnect to Proton Drive to resume backups. Your backup set is unchanged.',
  gone: 'Data blocks are missing on Drive. Open the set to repair it.',
  existing: 'This Drive folder already holds a versioned backup with another recovery key. Nothing was changed. To use it, delete this set and choose Import → Import existing versioned backup.',
} as const;

/** Map an engine exit code plus what the adapter saw. */
export function outcomeOf(code: number, stats: AdapterStats | null, stderr: string, opts: { stopped?: boolean; sessionLost?: boolean } = {}): Outcome {
  if (opts.sessionLost) return { ok: false, retry: false, state: null, message: MSG.session };
  if (opts.stopped || code === 130) return { ok: false, retry: false, state: null, message: MSG.stopped };
  if (stats?.quota) return { ok: false, retry: false, state: 'storage-full', message: MSG.storageFull };
  if (stats?.gone.length) return { ok: false, retry: false, state: 'needs-repair', message: MSG.gone };
  if (code === 0) return { ok: true, retry: false, state: null, message: 'ok' };
  if (code === 3) return { ok: true, retry: false, state: null, message: 'Some files could not be read and are not in this version.' };
  if (code === 12 || /wrong password|no key found/i.test(stderr)) return { ok: false, retry: false, state: null, message: MSG.wrongKey };
  if (code === 10 || /repository does not exist|unable to open config file/i.test(stderr)) return { ok: false, retry: false, state: null, message: MSG.noRepo };
  if (code === 11 || /repository is already locked/i.test(stderr)) return { ok: false, retry: true, state: null, message: MSG.locked };
  if (stats?.unavailable || /503|service unavailable|connection refused|timeout/i.test(stderr)) return { ok: false, retry: true, state: 'waiting', message: MSG.waiting };
  return { ok: false, retry: false, state: null, message: MSG.unknown };
}

/** Remove anything that could be a secret or a file name before it goes into diagnostics. */
export function scrub(text: string, secrets: string[] = []): string {
  let t = text;
  for (const s of secrets) if (s && s.length >= 6) t = t.split(s).join('***');
  return t.replace(/(https?:\/\/)[^@\s/]+@/g, '$1***@');
}
