import { draftRecoveryFile } from '@/server/archive/create';
import { recoveryFileName } from '@/server/archive/download-names';

export const dynamic = 'force-dynamic';

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const u = new URL(req.url);
  const name = u.searchParams.get('name') || 'Versioned';
  const text = draftRecoveryFile(id, name, u.searchParams.get('target') || '/', u.searchParams.get('folder') || undefined);
  if (!text) return Response.json({ error: 'not found' }, { status: 404 });
  return new Response(text, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${recoveryFileName(name)}"`, 'Cache-Control': 'no-store' },
  });
}
