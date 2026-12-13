import { archiveSets } from '@/server/archive/sets';
import { versions } from '@/server/archive/versions';
import { restoreVolume } from '@/server/archive/view';
import { archiveRunning, archiveProgress } from '@/server/archive/runner';

export const dynamic = 'force-dynamic';

/** The list of versions, from the DB (no engine, no Proton request). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  const p = archiveProgress(id);
  return Response.json({
    versions: versions.list(id),
    restoreVolume: restoreVolume(),
    cleaningUp: archiveRunning(id) !== null && p?.phase === 'cleaning',
  });
}
