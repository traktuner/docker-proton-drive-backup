import { archiveSets } from '@/server/archive/sets';
import { startArchiveRun, rearmQueued } from '@/server/archive/runner';

export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  const u = new URL(req.url).searchParams;
  // Stopped while it waited, then Run: it runs after all, with its own options.
  if (rearmQueued(id, 'backup')) return Response.json({ ok: true, status: 'queued' });
  const ok = startArchiveRun(id, 'backup', { confirmSources: u.get('confirmSources') === '1', takeOver: u.get('takeOver') === '1' });
  if (!ok) return Response.json({ error: 'already queued or running' }, { status: 409 });
  return Response.json({ ok: true, status: 'queued' });
}
