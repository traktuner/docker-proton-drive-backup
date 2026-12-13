import { backupSets } from '@/server/db';
import { runtime } from '@/server/drive';
import { startCheck, checkProgress, lastCheck, cancelCheck, checkEstimate, type CheckLevel } from '@/server/drive-check';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

/** "Check on Drive": the running (or interrupted) check, the last result, and the duration estimate. */
export async function GET(_req: Request, { params }: Ctx) {
  const id = (await params).id;
  if (!backupSets.get(id)) return Response.json({ error: 'not found' }, { status: 404 });
  const any = checkProgress();
  const other = any && any.setId !== id ? { name: backupSets.get(any.setId)?.name ?? null } : null;
  return Response.json({
    progress: checkProgress(id),
    other,
    last: lastCheck(id),
    estimate: checkEstimate(id),
  });
}

/** POST ?level=quick|full: start a check (one at a time), or continue this set's interrupted one. */
export async function POST(req: Request, { params }: Ctx) {
  const id = (await params).id;
  const level = (new URL(req.url).searchParams.get('level') ?? 'quick') as CheckLevel;
  if (level !== 'quick' && level !== 'full') return Response.json({ error: 'level must be quick or full' }, { status: 400 });
  const rt = await runtime().catch(() => null);
  if (!rt?.hasSession()) return Response.json({ error: 'Sign in to Proton first.' }, { status: 409 });
  const r = startCheck(id, level);
  if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
  return Response.json({ ok: true, resumed: !!r.resumed });
}

/** Stop the check of this set (running or waiting to continue). */
export async function DELETE(_req: Request, { params }: Ctx) {
  const id = (await params).id;
  return cancelCheck(id) ? Response.json({ ok: true }) : Response.json({ error: 'not running' }, { status: 409 });
}
