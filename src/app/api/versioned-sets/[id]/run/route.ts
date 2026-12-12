import { archiveSets } from '@/server/archive/sets';
import { startArchiveRun, rearmQueued } from '@/server/archive/runner';

export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  const u = new URL(req.url).searchParams;
  const opts = { confirmSources: u.get('confirmSources') === '1', takeOver: u.get('takeOver') === '1' };
  // Stopped while it waited, then Run: it runs after all, with this click's options added.
  if (rearmQueued(id, 'backup', opts)) return Response.json({ ok: true, status: 'queued' });
  const ok = startArchiveRun(id, 'backup', opts);
  if (!ok) return Response.json({ error: 'already queued or running' }, { status: 409 });
  return Response.json({ ok: true, status: 'queued' });
}
