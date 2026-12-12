import { repoCatalog, type RepoFile } from './catalog';
import { archiveSets } from './sets';
import { HttpError, type DriveRepo } from './drive-repo';
import type { RemoteNode } from '../proton/types';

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
  /** Data blocks on Drive the catalog did not know (taken in as retired). */
  orphans: number;
}

/**
 * List each changed folder once and compare it with the catalog. A file that is
 * gone from its folder walks the repair chain (move back, restore from the trash,
 * rebuild from parity); what stays lost is marked missing.
 */
export async function checkDrift(setId: string, repo: DriveRepo, log: (m: string) => void, adoptOrphans = false): Promise<DriftResult> {
  const folders = changedFolders(setId);
  const out: DriftResult = { checked: 0, repaired: 0, missing: [], orphans: 0 };
  const set = archiveSets.get(setId);
  const dataFolders = new Set(Object.entries(set?.layout ?? {}).filter(([k]) => /^d[0-9a-f]{2}$/.test(k)).map(([, v]) => v));
  for (const uid of folders) {
    changed.delete(uid);
    const present = new Set<string>();
    const unknown: RemoteNode[] = [];
    try {
      for await (const c of repo.drive.children(uid)) {
        if (!c.name) continue;
        present.add(c.name);
        if (adoptOrphans && c.kind === 'file' && dataFolders.has(uid) && /^[0-9a-f]{64}$/.test(c.name) && !repoCatalog.get(setId, 'data', c.name)) unknown.push(c);
      }
    } catch {
      continue; // folder gone: its files are found missing on first use
    }
    // An upload that reached Drive but crashed before it was recorded: restic never
    // learned of it. Taken in as retired, the run's clean-up deletes it (unless a
    // parity group needs it).
    for (const c of unknown) {
      repoCatalog.put(setId, { type: 'data', name: c.name!, size: c.size ?? 0, nodeUid: c.uid, parentUid: uid, state: 'retired' });
      out.orphans++;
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
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e; // transient: try again next run
        repoCatalog.setState(setId, f.type, f.name, 'missing');
        out.missing.push(f);
      }
    }
  }
  if (out.repaired) log(`${out.repaired} moved or deleted file(s) of the backup data were put back`);
  if (out.orphans) log(`${out.orphans} unrecorded data block(s) found; they are removed`);
  return out;
}

/**
 * Weekly (maintenance): compare every repository folder with the catalog, not only
 * those Drive events reported. Events live in memory; a block deleted while the
 * container was down would otherwise wait for its verify slot.
 */
export async function checkAllFolders(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<DriftResult> {
  const set = archiveSets.get(setId);
  if (!set) return { checked: 0, repaired: 0, missing: [], orphans: 0 };
  for (const [k, v] of Object.entries(set.layout)) if (/^(repo|keys|snapshots|index|d[0-9a-f]{2})$/.test(k)) changed.add(v);
  // Only here (the run holds the set alone; the catalog is complete): unrecorded blocks are taken in.
  return checkDrift(setId, repo, log, repo.getMark('catalogComplete') === '1');
}
