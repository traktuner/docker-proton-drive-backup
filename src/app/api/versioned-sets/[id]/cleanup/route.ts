import { archiveSets } from '@/server/archive/sets';
import { startArchiveRun, isArchiveBusy } from '@/server/archive/runner';

export const dynamic = 'force-dynamic';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  if (isArchiveBusy(id)) return Response.json({ error: 'already queued or running' }, { status: 409 });
  if (set.state === 'needs-repair') return Response.json({ error: 'Clean up is locked while a repair is open.' }, { status: 409 });
  const u = new URL(req.url).searchParams;
  const ok = startArchiveRun(id, 'cleanup', { confirmSources: u.get('confirmSources') === '1', takeOver: u.get('takeOver') === '1' });
  if (!ok) return Response.json({ error: 'already queued or running' }, { status: 409 });
  return Response.json({ ok: true, status: 'queued' });
}
