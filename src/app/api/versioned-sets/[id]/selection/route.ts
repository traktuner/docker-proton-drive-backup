import { archiveSets } from '@/server/archive/sets';
import { versions } from '@/server/archive/versions';
import { folderTotals, getEntry } from '@/server/archive/tree';
import { safeVersionPath, SNAP } from '@/server/archive/restore';

export const dynamic = 'force-dynamic';

/** POST { snapshot, paths } → { files, folders, bytes } of a selection (from the index). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  if (!archiveSets.get(id)) return Response.json({ error: 'not found' }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { snapshot?: string; paths?: unknown };
  const snap = body.snapshot ?? '';
  if (!SNAP.test(snap) || !versions.get(id, snap)?.indexed || !Array.isArray(body.paths)) return Response.json({ error: 'invalid' }, { status: 400 });
  let files = 0;
  let folders = 0;
  let bytes = 0;
  let deepFiles = 0;
  for (const raw of body.paths.slice(0, 1000)) {
    const p = safeVersionPath(String(raw));
    if (!p) continue;
    const e = p === '/' ? { kind: 'dir' as const, size: 0 } : getEntry(id, snap, p);
    if (!e) continue;
    if (e.kind === 'dir') {
      folders++;
      const t = folderTotals(id, snap, p === '/' ? '' : p);
      bytes += t.bytes;
      deepFiles += t.files;
    } else {
      files++;
      deepFiles++;
      bytes += e.size ?? 0;
    }
  }
  return Response.json({ files, folders, bytes, totalFiles: deepFiles });
}
