import { archiveSets } from '@/server/archive/sets';
import { startArchiveRun, isArchiveBusy, type RepairStep } from '@/server/archive/runner';
import { readRepairReport } from '@/server/archive/repair';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

/** The open repair: lost data blocks and the affected files per version (review dialog). */
export async function GET(_req: Request, { params }: Ctx) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  return Response.json({ state: set.state, detail: set.stateDetail, report: readRepairReport(id) });
}

/** POST ?step=rebuild (default) | reupload | forget: one step of the repair chain. */
export async function POST(req: Request, { params }: Ctx) {
  const id = (await params).id;
  if (!archiveSets.get(id)) return Response.json({ error: 'not found' }, { status: 404 });
  if (isArchiveBusy(id)) return Response.json({ error: 'already queued or running' }, { status: 409 });
  const raw = new URL(req.url).searchParams.get('step') ?? 'rebuild';
  if (!['rebuild', 'reupload', 'forget'].includes(raw)) return Response.json({ error: 'invalid step' }, { status: 400 });
  if (!startArchiveRun(id, 'repair', { step: raw as RepairStep })) return Response.json({ error: 'already queued or running' }, { status: 409 });
  return Response.json({ ok: true, status: 'queued' });
}
