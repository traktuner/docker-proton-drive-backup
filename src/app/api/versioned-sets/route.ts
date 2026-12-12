import { archiveSets } from '@/server/archive/sets';
import { createFromDraft } from '@/server/archive/create';
import { parseSetInput } from '@/server/archive/input';
import { archiveView, allArchiveViews } from '@/server/archive/view';
import { backupSets } from '@/server/db';
import { normalizeProtonPath } from '@/lib/proton-path';

export const dynamic = 'force-dynamic';

export async function GET() {
  return Response.json({ versionedSets: allArchiveViews() });
}

/** Create a Versioned set from a draft (POST /draft first: key + recovery file). */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const parsed = parseSetInput(body, false);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  const v = parsed.value;
  if (backupSets.all().some((s) => s.name === v.name) || archiveSets.all().some((s) => s.name === v.name)) {
    return Response.json({ error: `A backup set named “${v.name}” already exists.` }, { status: 409 });
  }
  if (typeof body.draftId !== 'string') return Response.json({ error: 'draftId is required' }, { status: 400 });
  const folder = typeof body.targetFolder === 'string' && body.targetFolder.trim() ? body.targetFolder.trim() : v.name!;
  const set = createFromDraft(body.draftId, {
    ...(v as Required<Pick<typeof v, 'name' | 'sourcePaths' | 'targetPath'>>),
    ...v,
    targetPath: normalizeProtonPath(v.targetPath!),
    folderName: archiveSets.uniqueFolderName(folder, v.targetPath!),
  });
  if (!set) return Response.json({ error: 'The recovery key expired. Open “Create backup set” again.' }, { status: 410 });
  return Response.json({ versionedSet: archiveView(set) }, { status: 201 });
}
