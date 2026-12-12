import { drive, cleanDriveError, writeGate, invalidateFolder } from '@/server/drive';
import { driveErrorCode } from '@/server/proton/types';
import { catalog } from '@/server/catalog';
import { repoCatalog } from '@/server/archive/catalog';

export const dynamic = 'force-dynamic';

/**
 * POST { revision, node }: make an earlier revision the current one again. A
 * backup set that holds this file compares it with Drive again on its next run
 * (and uploads the local file when it differs). Not for Versioned backup data.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { revision?: unknown; node?: unknown };
  if (typeof body.revision !== 'string' || !body.revision) return Response.json({ error: 'revision is required' }, { status: 400 });
  if (typeof body.node !== 'string' || !body.node) return Response.json({ error: 'node is required' }, { status: 400 });
  if (repoCatalog.byNode(body.node)) return Response.json({ error: 'This file belongs to a versioned backup and must not be changed.' }, { status: 409 });
  const blocked = await writeGate();
  if (blocked) return Response.json({ error: blocked }, { status: 409 });
  try {
    const d = await drive();
    if (!d.restoreRevision) return Response.json({ error: 'not supported' }, { status: 501 });
    await d.restoreRevision(body.revision);
    catalog.markNodeChanged(body.node);
    invalidateFolder();
    return Response.json({ ok: true });
  } catch (e) {
    return Response.json({ error: cleanDriveError(e) }, { status: driveErrorCode(e) === 'NOT_FOUND' ? 404 : 502 });
  }
}
