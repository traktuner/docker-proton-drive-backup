import { archiveSets } from '@/server/archive/sets';
import { parseSetInput } from '@/server/archive/input';
import { archiveView } from '@/server/archive/view';
import { isArchiveBusy } from '@/server/archive/runner';
import { removeLocalState } from '@/server/archive/create';
import { deleteBackupOnDrive } from '@/server/archive/delete';
import { backupSets } from '@/server/db';
import { normalizeProtonPath } from '@/lib/proton-path';
import { forgetFolderSize } from '@/server/folder-size';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  const set = archiveSets.get((await params).id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  return Response.json({ versionedSet: archiveView(set) });
}

/**
 * Edit. Sources and target cannot change here (the repository stays where it is;
 * new sources are added to the next version). The folder name follows a rename
 * only in the app: the Drive folder is tracked by its node.
 */
export async function PATCH(req: Request, { params }: Ctx) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const parsed = parseSetInput(body, true);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  const v = parsed.value;
  if (v.targetPath && normalizeProtonPath(v.targetPath) !== normalizeProtonPath(set.targetPath)) {
    return Response.json({ error: 'The Drive folder of a versioned backup cannot be changed.' }, { status: 400 });
  }
  delete v.targetPath;
  if (v.name && v.name !== set.name && (backupSets.all().some((s) => s.name === v.name) || archiveSets.all().some((s) => s.id !== id && s.name === v.name))) {
    return Response.json({ error: `A backup set named “${v.name}” already exists.` }, { status: 409 });
  }
  if ((v.retention || v.sourcePaths) && isArchiveBusy(id)) return Response.json({ error: 'The set is running. Try again when it finishes.' }, { status: 409 });
  if (v.retention && set.state === 'needs-repair') return Response.json({ error: 'Keep versions is locked while a repair is open.' }, { status: 409 });
  const next = archiveSets.update(id, v);
  return Response.json({ versionedSet: archiveView(next!) });
}

/**
 * Delete (§12.5): { mode: 'remove' } removes the set from this app only (the key is
 * gone unless it was saved); { mode: 'delete', confirmName } also moves the backup
 * folder on Drive to the trash.
 */
export async function DELETE(req: Request, { params }: Ctx) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  if (isArchiveBusy(id)) return Response.json({ error: 'The set is running. Stop it first.' }, { status: 409 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (body.mode === 'delete') {
    if (body.confirmName !== set.name) return Response.json({ error: 'Type the name of the backup set to delete it.' }, { status: 400 });
    const r = await deleteBackupOnDrive(set);
    if (!r.ok) return Response.json({ error: r.error }, { status: 502 });
  } else if (body.mode !== 'remove') {
    return Response.json({ error: 'mode must be remove or delete' }, { status: 400 });
  }
  archiveSets.delete(id);
  removeLocalState(id);
  forgetFolderSize(id);
  return Response.json({ ok: true });
}
