import { drive } from '../drive';
import { archiveSets, type ArchiveSet } from './sets';

/**
 * "Delete the backup and all versions" (§12.5): the set folder goes to the Drive
 * trash as a whole (restorable until the trash is emptied).
 */
export async function deleteBackupOnDrive(set: ArchiveSet): Promise<{ ok: true } | { ok: false; error: string }> {
  const uid = archiveSets.get(set.id)?.folderUid;
  if (!uid) return { ok: true }; // never ran: nothing on Drive
  try {
    const d = await drive();
    const node = await d.getNode(uid);
    if (!node || node.trashed) return { ok: true };
    const [r] = await d.trash([uid]);
    if (!r.ok && r.code !== 'NOT_FOUND') return { ok: false, error: `Could not move the backup to the Drive trash: ${r.error ?? 'unknown error'}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Could not reach Proton: ${(e as Error).message.slice(0, 200)}` };
  }
}
