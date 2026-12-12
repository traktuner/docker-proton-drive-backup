import { backupSets } from '@/server/db';
import { startCheck, runningCheck, lastCheck, cancelCheck, type CheckLevel } from '@/server/drive-check';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

/** "Check on Drive": state of the running check (progress) and the last result. */
export async function GET(_req: Request, { params }: Ctx) {
  const id = (await params).id;
  if (!backupSets.get(id)) return Response.json({ error: 'not found' }, { status: 404 });
  return Response.json({ running: runningCheck(id), busy: !!runningCheck() && !runningCheck(id), last: lastCheck(id) });
}

/** POST ?level=quick|full: start a check (one at a time). */
export async function POST(req: Request, { params }: Ctx) {
  const id = (await params).id;
  const level = (new URL(req.url).searchParams.get('level') ?? 'quick') as CheckLevel;
  if (level !== 'quick' && level !== 'full') return Response.json({ error: 'level must be quick or full' }, { status: 400 });
  const r = startCheck(id, level);
  if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
  return Response.json({ ok: true });
}

/** Cancel the running check of this set. */
export async function DELETE(_req: Request, { params }: Ctx) {
  const id = (await params).id;
  return cancelCheck(id) ? Response.json({ ok: true }) : Response.json({ error: 'not running' }, { status: 409 });
}
