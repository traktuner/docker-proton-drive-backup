import { importExisting } from '@/server/archive/create';
import { archiveSets } from '@/server/archive/sets';
import { parseSetInput } from '@/server/archive/input';
import { archiveView } from '@/server/archive/view';
import { startArchiveRun } from '@/server/archive/runner';
import { drive, writeGate } from '@/server/drive';
import { backupSets } from '@/server/db';
import { normalizeProtonPath } from '@/lib/proton-path';

export const dynamic = 'force-dynamic';

/**
 * Import an existing Versioned backup: { name, sourcePaths, targetPath, folderName,
 * secret (recovery key or recovery file text), takeOver? }.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  // Sources are optional on import: without them the set can be browsed and restored.
  const parsed = parseSetInput({ ...body, sourcePaths: Array.isArray(body.sourcePaths) && body.sourcePaths.length ? body.sourcePaths : undefined }, true);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  const v = parsed.value;
  if (!v.name) return Response.json({ error: 'name is required' }, { status: 400 });
  if (!v.targetPath) return Response.json({ error: 'targetPath is required' }, { status: 400 });
  if (backupSets.all().some((s) => s.name === v.name) || archiveSets.all().some((s) => s.name === v.name)) {
    return Response.json({ error: `A backup set named “${v.name}” already exists.` }, { status: 409 });
  }
  if (typeof body.folderName !== 'string' || !body.folderName.trim()) return Response.json({ error: 'Choose the backup folder.' }, { status: 400 });
  if (typeof body.secret !== 'string' || !body.secret.trim() || body.secret.length > 64 * 1024) {
    return Response.json({ error: 'Enter the recovery key or choose the recovery file.' }, { status: 400 });
  }
  const blocked = await writeGate();
  if (blocked) return Response.json({ error: blocked }, { status: 409 });
  const r = await importExisting(await drive(), {
    name: v.name!,
    targetPath: normalizeProtonPath(v.targetPath!),
    folderName: body.folderName.trim(),
    sourcePaths: v.sourcePaths ?? [],
    secret: body.secret,
    takeOver: body.takeOver === true,
    extra: { ...v, name: undefined, sourcePaths: undefined, targetPath: undefined },
  });
  if (!r.ok) return Response.json({ error: r.error, foreign: r.foreign ?? false }, { status: r.status });
  startArchiveRun(r.set.id, 'prepare', { takeOver: true });
  return Response.json({ versionedSet: archiveView(r.set) }, { status: 201 });
}
