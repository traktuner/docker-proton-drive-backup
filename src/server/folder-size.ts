import { meta } from './db';
import type { DriveService } from './proton/types';

/**
 * "On Drive: X" per backup set (all modes): Proton's own size of the set's folder
 * (getFolderSize, one request, trashed items included). Cached in app_meta, which
 * older images ignore; refreshed after a run and at most every 6 hours, never when
 * the UI renders. Never in a run's way: in the background, with a cap on the whole
 * call, a back-off after failures, and at most daily for trees Proton is slow on.
 */

export const FOLDER_SIZE_TTL = 6 * 3600_000;
/** A tree whose size took longer than this to compute is refreshed at most daily (runs included). */
export const SLOW_SIZE_MS = 20_000;
export const SLOW_SIZE_TTL = 24 * 3600_000;
/** The whole call, the SDK's own retries included. */
export const FOLDER_SIZE_DEADLINE_MS = 6 * 60_000;
const FAIL_BACKOFF_FIRST = 3600_000;
const FAIL_BACKOFF = 12 * 3600_000;
const FAIL_BACKOFF_MAX = 7 * 24 * 3600_000;
/** After the n-th failure in a row: 1 h (a passing problem), then 12 h, 24 h, … at most 7 days. */
const failWait = (n: number) => (n <= 1 ? FAIL_BACKOFF_FIRST : Math.min(FAIL_BACKOFF_MAX, FAIL_BACKOFF * 2 ** (n - 2)));

export interface FolderSize {
  size: number;
  descendants: number;
  at: number;
  /** How long Proton took to answer. */
  ms?: number;
}

const key = (setId: string) => `driveSize:${setId}`;
const failKey = (setId: string) => `driveSizeFail:${setId}`;

export function cachedFolderSize(setId: string): FolderSize | null {
  const raw = meta.get(key(setId));
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return typeof v.size === 'number' ? v : null;
  } catch {
    return null;
  }
}

function lastFailure(setId: string): { at: number; n: number } | null {
  try {
    return JSON.parse(meta.get(failKey(setId)) ?? 'null');
  } catch {
    return null;
  }
}

/**
 * Whether the size may be asked for now: after 6 h (24 h for a tree Proton is slow
 * on), always after a run (`force`) unless the tree is slow, and never within the
 * back-off after a failure (1 h, then 12 h doubling up to 7 days).
 */
export function folderSizeDue(setId: string, force = false, now = Date.now()): boolean {
  const fail = lastFailure(setId);
  if (fail && now < fail.at + failWait(fail.n)) return false;
  const cur = cachedFolderSize(setId);
  if (!cur) return true;
  const slow = (cur.ms ?? 0) > SLOW_SIZE_MS;
  if (force && !slow) return true;
  return now - cur.at >= (slow ? SLOW_SIZE_TTL : FOLDER_SIZE_TTL);
}

const g = globalThis as unknown as { __pdFolderSize?: Set<string>; __pdFolderSizeGen?: Map<string, number> };
const inflight: Set<string> = g.__pdFolderSize ?? (g.__pdFolderSize = new Set());
/** Bumped when a set is deleted: an answer that arrives later is dropped. */
const generation: Map<string, number> = g.__pdFolderSizeGen ?? (g.__pdFolderSizeGen = new Map());

/** Ask Proton for the folder's size and cache it. Errors leave the old value and start a back-off. */
export async function refreshFolderSize(drive: DriveService, setId: string, folderUid: string | null, force = false): Promise<FolderSize | null> {
  const cur = cachedFolderSize(setId);
  if (!folderUid || !drive.folderSize || inflight.has(setId) || !folderSizeDue(setId, force)) return cur;
  inflight.add(setId);
  const t0 = Date.now();
  const gen = generation.get(setId) ?? 0;
  const forgotten = () => (generation.get(setId) ?? 0) !== gen;
  try {
    const r = await drive.folderSize(folderUid, AbortSignal.timeout(FOLDER_SIZE_DEADLINE_MS));
    if (forgotten()) return null;
    const v: FolderSize = { size: r.size, descendants: r.descendants, at: Date.now(), ms: Date.now() - t0 };
    meta.set(key(setId), JSON.stringify(v));
    meta.delete(failKey(setId));
    return v;
  } catch (e) {
    if (forgotten()) return null;
    const n = (lastFailure(setId)?.n ?? 0) + 1;
    meta.set(failKey(setId), JSON.stringify({ at: Date.now(), n }));
    const next = failWait(n) / 3600_000;
    console.warn(`[folder-size] Proton did not return the size of set ${setId} after ${Math.round((Date.now() - t0) / 1000)} s (${e instanceof Error ? e.message.slice(0, 120) : 'error'}); next try in ${next} h`);
    return cur;
  } finally {
    inflight.delete(setId);
  }
}

export function forgetFolderSize(setId: string): void {
  generation.set(setId, (generation.get(setId) ?? 0) + 1);
  meta.delete(key(setId));
  meta.delete(failKey(setId));
}
