import { repoCatalog, type RepoFile } from './catalog';
import { archiveSets } from './sets';
import type { DriveRepo } from './drive-repo';

/**
 * Drift detection without listing folders (docs/design/versioned-backup.md §4):
 * the runtime's Drive event subscription reports changed folders; changed folders
 * of a Versioned set are remembered here and checked at the start of its next run.
 */

const g = globalThis as unknown as { __pdArchiveChanged?: Set<string> };
const changed: Set<string> = g.__pdArchiveChanged ?? (g.__pdArchiveChanged = new Set());

/** Called by the runtime's onFolderChanged (src/server/drive.ts). */
export function noteFolderChanged(uid: string): void {
  if (changed.size > 10_000) changed.clear(); // bounded; a later verify still finds everything
  changed.add(uid);
}

/** Folders of this set that Drive reported as changed. */
export function changedFolders(setId: string): string[] {
  const set = archiveSets.get(setId);
  if (!set) return [];
  const mine = new Set(Object.entries(set.layout).filter(([k]) => /^(repo|keys|snapshots|index|data|d[0-9a-f]{2})$/.test(k)).map(([, v]) => v));
  if (set.folderUid) mine.add(set.folderUid);
  return [...changed].filter((u) => mine.has(u));
}

export interface DriftResult {
  checked: number;
  repaired: number;
  missing: RepoFile[];
}

/**
 * List each changed folder once and compare it with the catalog. A file that is
 * gone from its folder walks the repair chain (move back, restore from the trash,
 * rebuild from parity); what stays lost is marked missing.
 */
export async function checkDrift(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<DriftResult> {
  const folders = changedFolders(setId);
  const out: DriftResult = { checked: 0, repaired: 0, missing: [] };
  for (const uid of folders) {
    changed.delete(uid);
    const present = new Set<string>();
    try {
      for await (const c of repo.drive.children(uid)) if (c.name) present.add(c.name);
    } catch {
      continue; // folder gone: its files are found missing on first use
    }
    const files = repoCatalog
      .byState(setId, 'ok')
      .concat(repoCatalog.byState(setId, 'retired'))
      .filter((f) => f.parentUid === uid && f.type !== 'locks');
    for (const f of files) {
      out.checked++;
      if (present.has(f.name)) continue;
      try {
        await repo.locate(f);
        out.repaired++;
      } catch {
        repoCatalog.setState(setId, f.type, f.name, 'missing');
        out.missing.push(f);
      }
    }
  }
  if (out.repaired) log(`${out.repaired} moved or deleted file(s) of the backup data were put back`);
  return out;
}
