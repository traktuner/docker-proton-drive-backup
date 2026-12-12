import { meta } from './db';
import type { DriveService } from './proton/types';

/**
 * "On Drive: X" per backup set (all modes): Proton's own size of the set's folder
 * (getFolderSize, one request, trashed items included). Cached in app_meta, which
 * older images ignore; refreshed after a run and at most every 6 hours, never when
 * the UI renders.
 */

export const FOLDER_SIZE_TTL = 6 * 3600_000;

export interface FolderSize {
  size: number;
  descendants: number;
  at: number;
}

const key = (setId: string) => `driveSize:${setId}`;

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

const g = globalThis as unknown as { __pdFolderSize?: Set<string> };
const inflight: Set<string> = g.__pdFolderSize ?? (g.__pdFolderSize = new Set());

/** Ask Proton for the folder's size and cache it. Errors leave the old value. */
export async function refreshFolderSize(drive: DriveService, setId: string, folderUid: string | null, force = false): Promise<FolderSize | null> {
  if (!folderUid || !drive.folderSize || inflight.has(setId)) return cachedFolderSize(setId);
  const cur = cachedFolderSize(setId);
  if (!force && cur && Date.now() - cur.at < FOLDER_SIZE_TTL) return cur;
  inflight.add(setId);
  try {
    const r = await drive.folderSize(folderUid);
    const v: FolderSize = { size: r.size, descendants: r.descendants, at: Date.now() };
    meta.set(key(setId), JSON.stringify(v));
    return v;
  } catch {
    return cur;
  } finally {
    inflight.delete(setId);
  }
}

export function forgetFolderSize(setId: string): void {
  meta.delete(key(setId));
}
