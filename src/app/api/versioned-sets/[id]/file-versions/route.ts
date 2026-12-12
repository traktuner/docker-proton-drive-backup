import { archiveSets } from '@/server/archive/sets';
import { fileVersions } from '@/server/archive/tree';
import { safeVersionPath } from '@/server/archive/restore';

export const dynamic = 'force-dynamic';

/** GET ?path=/a/b.txt → every version that holds this file (engine cache, no data download). */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  if (!archiveSets.get(id)) return Response.json({ error: 'not found' }, { status: 404 });
  const p = safeVersionPath(new URL(req.url).searchParams.get('path') ?? '');
  if (!p || p === '/') return Response.json({ error: 'invalid path' }, { status: 400 });
  try {
    return Response.json({ versions: await fileVersions(id, p) });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: (e as { status?: number }).status ?? 502 });
  }
}
