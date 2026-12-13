import { repoCatalog, type RepoFile } from './catalog';
import { archiveSets } from './sets';
import { HttpError, type DriveRepo } from './drive-repo';
import { driveErrorCode, type DriveChange } from '../proton/types';

/**
 * Drift detection without listing folders (docs/design/versioned-backup.md §4):
 * the runtime's Drive event subscription reports changed folders; changed folders
 * of a Versioned set are remembered here and checked at the start of its next run.
 */

const g = globalThis as unknown as { __pdArchiveChanged?: Set<string> };
const changed: Set<string> = g.__pdArchiveChanged ?? (g.__pdArchiveChanged = new Set());

/**
 * A change the app's own runs made: an upload that is in the catalog where the event says
 * it is. Compared: the event's node uid with archive_files.node_uid, its parent with
 * archive_files.parent_uid, the catalog state ('ok'), and the event is no trash and no
 * deletion. Anything else (an unknown node, a move, a trash, a deletion) is foreign.
 */
export function ownWrite(change: DriveChange): boolean {
  if (change.trashed || change.deleted || !change.parentUid) return false;
  const f = repoCatalog.byNode(change.uid);
  return !!f && f.state === 'ok' && f.parentUid === change.parentUid;
}

/** Called by the runtime's onFolderChanged (src/server/drive.ts): for the folder and for the changed node; '*': a gap in Drive's feed. */
export function noteFolderChanged(uid: string, change?: DriveChange): void {
  if (changed.size > 10_000) changed.clear(); // bounded; a later verify still finds everything
  if (uid === '*') {
    // Anything may have changed: every folder of every Versioned set is compared at its next run.
    for (const s of archiveSets.all()) for (const [k, v] of Object.entries(s.layout)) if (LAYOUT.test(k)) changed.add(v);
    return;
  }
  if (change) {
    // Its own upload does not make the next run list the folder (a 2 TB set: thousands of folder listings).
    if (ownWrite(change)) return;
    // A catalogued file moved, trashed or deleted: its folder in the catalog lost it (the event names only the new parent).
    const f = repoCatalog.byNode(change.uid);
    if (f?.parentUid) changed.add(f.parentUid);
  }
  changed.add(uid);
}
const LAYOUT = /^(repo|keys|snapshots|index|data|d[0-9a-f]{2})$/;

/** Folders of this set that Drive reported as changed. */
export function changedFolders(setId: string): string[] {
  const set = archiveSets.get(setId);
  if (!set) return [];
  const mine = new Set(Object.entries(set.layout).filter(([k]) => LAYOUT.test(k)).map(([, v]) => v));
  if (set.folderUid) mine.add(set.folderUid);
  return [...changed].filter((u) => mine.has(u));
}

export interface DriftResult {
  checked: number;
  repaired: number;
  missing: RepoFile[];
  /** Data blocks on Drive the catalog does not know (counted, never deleted). */
  unknown: number;
}

/**
 * List each changed folder once and compare it with the catalog. A file that is
 * gone from its folder walks the repair chain (move back, restore from the trash,
 * rebuild from parity); what stays lost is marked missing.
 *
 * countUnknown: also count data blocks on Drive the catalog does not know (an
 * upload that reached Drive before the app stopped). They are left in place: the
 * app cannot prove that a block it does not know is a leftover (an older /data,
 * another installation, a second set on the folder), so it never deletes one.
 */
export async function checkDrift(setId: string, repo: DriveRepo, log: (m: string) => void, countUnknown = false): Promise<DriftResult> {
  const folders = changedFolders(setId);
  const out: DriftResult = { checked: 0, repaired: 0, missing: [], unknown: 0 };
  if (!folders.length) return out;
  const set = archiveSets.get(setId);
  const dataFolders = new Set(Object.entries(set?.layout ?? {}).filter(([k]) => /^d[0-9a-f]{2}$/.test(k)).map(([, v]) => v));
  // The catalog once, by folder (not once per folder: a set has about 260 folders).
  const byFolder = new Map<string, RepoFile[]>();
  for (const f of repoCatalog.byState(setId, 'ok').concat(repoCatalog.byState(setId, 'retired'))) {
    if (f.type === 'locks' || !f.parentUid) continue;
    const list = byFolder.get(f.parentUid);
    if (list) list.push(f);
    else byFolder.set(f.parentUid, [f]);
  }
  for (let i = 0; i < folders.length; i++) {
    const uid = folders[i];
    changed.delete(uid);
    try {
      const present = new Set<string>();
      try {
        for await (const c of repo.drive.children(uid)) {
          if (!c.name) continue;
          present.add(c.name);
          if (countUnknown && c.kind === 'file' && dataFolders.has(uid) && /^[0-9a-f]{64}$/.test(c.name) && !repoCatalog.get(setId, 'data', c.name)) out.unknown++;
        }
      } catch (e) {
        // Folder gone: its files are found missing on first use. Anything else
        // (network, Proton): look again next run.
        if (driveErrorCode(e) !== 'NOT_FOUND') changed.add(uid);
        continue;
      }
      for (const f of byFolder.get(uid) ?? []) {
        out.checked++;
        if (present.has(f.name)) continue;
        try {
          await repo.locate(f);
          out.repaired++;
        } catch (e) {
          if (!(e instanceof HttpError && e.status === 404)) throw e;
          repoCatalog.setState(setId, f.type, f.name, 'missing');
          out.missing.push(f);
        }
      }
    } catch (e) {
      // Transient (network, Proton): this folder and the rest are checked next run.
      for (const u of folders.slice(i)) changed.add(u);
      throw e;
    }
  }
  if (out.repaired) log(`${out.repaired} moved or deleted file(s) of the backup data were put back`);
  if (out.unknown) log(`${out.unknown} data block(s) on Drive are not in the catalog; they are left in place`);
  return out;
}

/**
 * Weekly (maintenance): compare every repository folder with the catalog, not only
 * those Drive events reported. Events live in memory; a block deleted while the
 * container was down would otherwise wait for its verify slot.
 */
export async function checkAllFolders(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<DriftResult> {
  const set = archiveSets.get(setId);
  if (!set) return { checked: 0, repaired: 0, missing: [], unknown: 0 };
  for (const [k, v] of Object.entries(set.layout)) if (/^(repo|keys|snapshots|index|d[0-9a-f]{2})$/.test(k)) changed.add(v);
  return checkDrift(setId, repo, log, true);
}
