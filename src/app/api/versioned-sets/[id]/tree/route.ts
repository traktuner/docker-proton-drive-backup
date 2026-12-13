import { archiveSets } from '@/server/archive/sets';
import { versions } from '@/server/archive/versions';
import { ensureIndexed, indexJob, listDir, searchVersion } from '@/server/archive/tree';
import { safeVersionPath, SNAP } from '@/server/archive/restore';

export const dynamic = 'force-dynamic';

/**
 * GET ?snapshot=&path=/a  → { entries } from the versions index (no engine, no Proton);
 * GET ?snapshot=&q=text   → { entries } search in this version;
 * while the index is built → 202 { preparing: { done, total } }.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  if (!archiveSets.get(id)) return Response.json({ error: 'not found' }, { status: 404 });
  const u = new URL(req.url).searchParams;
  const snap = u.get('snapshot') ?? '';
  const v = SNAP.test(snap) ? versions.get(id, snap) : null;
  if (!v) return Response.json({ error: 'unknown version' }, { status: 404 });
  if (!v.indexed) {
    const job = indexJob(id, snap);
    if (job?.error) return Response.json({ error: job.error }, { status: 502 });
    const j = job ?? ensureIndexed(id, snap);
    return Response.json({ preparing: { done: j.done, total: j.total } }, { status: 202 });
  }
  versions.markOpened(id, snap);
  const q = (u.get('q') ?? '').trim();
  if (q) return Response.json({ entries: searchVersion(id, snap, q.slice(0, 200)) });
  const dir = safeVersionPath(u.get('path') ?? '/');
  if (!dir) return Response.json({ error: 'invalid path' }, { status: 400 });
  return Response.json({ entries: listDir(id, snap, dir) });
}
