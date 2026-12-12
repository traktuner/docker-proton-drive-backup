import { drive, resolvePath, cleanDriveError } from '@/server/drive';
import { driveErrorCode } from '@/server/proton/types';

export const dynamic = 'force-dynamic';

/**
 * Revisions of a Drive file (newest first) with the size and SHA-1 Drive stores.
 * Read-only. Used by "Earlier revisions" in the Drive pane, the live round-trip
 * test and diagnostics.
 */
export async function GET(req: Request) {
  const u = new URL(req.url).searchParams;
  const p = u.get('path');
  const uid = u.get('node');
  if (!p && !uid) return Response.json({ error: 'path or node is required' }, { status: 400 });
  try {
    // ?node=<uid>: "Earlier revisions" in the Drive pane (no path walk).
    const node = uid ? await (await drive()).getNode(uid) : await resolvePath(p!, true);
    if (!node || node.kind !== 'file') return Response.json({ error: 'Not found on Drive.' }, { status: 404 });
    const d = await drive();
    return Response.json({ node, revisions: d.revisions ? await d.revisions(node.uid) : [] });
  } catch (e) {
    return Response.json({ error: cleanDriveError(e) }, { status: driveErrorCode(e) === 'UNAUTHENTICATED' ? 401 : 502 });
  }
}
