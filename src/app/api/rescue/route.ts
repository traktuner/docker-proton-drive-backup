import { restoreVolume } from '@/server/archive/view';

export const dynamic = 'force-dynamic';

/** { rescue, restoreVolume }: the UI shows the rescue flow in rescue mode (docker run … rescue). */
export async function GET() {
  return Response.json({ rescue: process.env.PDB_RESCUE === '1', restoreVolume: restoreVolume() });
}
