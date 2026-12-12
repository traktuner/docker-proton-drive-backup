import { stopArchiveRun } from '@/server/archive/runner';

export const dynamic = 'force-dynamic';

/** Stop (Versioned sets cannot pause): uploaded data is kept, no version is created. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  return stopArchiveRun(id) ? Response.json({ ok: true }) : Response.json({ error: 'not running' }, { status: 409 });
}
