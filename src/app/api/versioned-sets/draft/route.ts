import { prepareDraft } from '@/server/archive/create';

export const dynamic = 'force-dynamic';

/** A new recovery key with a locally initialised repository (nothing on Drive yet). */
export async function POST() {
  try {
    const d = await prepareDraft();
    return Response.json({ draftId: d.draftId, key: d.key });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
