import { startRestore, SNAP } from '@/server/archive/restore';
import { versions } from '@/server/archive/versions';

export const dynamic = 'force-dynamic';

/** POST { snapshot, paths } → restore into /restore/<set>/<date-time>/ (needs the /restore volume). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const body = (await req.json().catch(() => ({}))) as { snapshot?: string; paths?: unknown };
  const snap = body.snapshot ?? '';
  if (!SNAP.test(snap) || !versions.get(id, snap) || !Array.isArray(body.paths)) return Response.json({ error: 'invalid version or selection' }, { status: 400 });
  const r = startRestore(id, snap, body.paths.slice(0, 1000).map(String));
  if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
  return Response.json({ ok: true, target: r.target });
}
