import { archiveSets } from '@/server/archive/sets';
import { dumpPath, safeVersionPath, SNAP } from '@/server/archive/restore';
import { versions } from '@/server/archive/versions';

export const dynamic = 'force-dynamic';

/**
 * GET ?snapshot=<id>&path=/a/b&kind=file|zip: one file as is or one folder as ZIP,
 * streamed while the engine produces it.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  const u = new URL(req.url).searchParams;
  const snap = u.get('snapshot') ?? '';
  const p = safeVersionPath(u.get('path') ?? '');
  const kind = u.get('kind') === 'zip' ? 'zip' : 'file';
  if (!SNAP.test(snap) || !versions.get(id, snap) || !p) return Response.json({ error: 'invalid version or path' }, { status: 400 });
  const base = p === '/' ? set.name : p.split('/').pop()!;
  const fileName = kind === 'zip' ? `${base}.zip` : base;
  const ctrl = new AbortController();
  req.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  let resolveStart!: (r: Response) => void;
  const started = new Promise<Response>((r) => (resolveStart = r));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => void (controller = c),
    cancel: () => ctrl.abort(),
  });
  const headers = {
    'Content-Type': kind === 'zip' ? 'application/zip' : 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    'Cache-Control': 'no-store',
  };
  void dumpPath(
    id,
    snap,
    p,
    kind,
    async (chunk) => {
      if (!sent) {
        sent = true;
        resolveStart(new Response(stream, { headers }));
      }
      if (ctrl.signal.aborted) return; // client went away; drop the chunk, restic is being stopped
      controller.enqueue(new Uint8Array(chunk));
      while ((controller.desiredSize ?? 1) <= 0 && !ctrl.signal.aborted) await new Promise((r) => setTimeout(r, 10));
    },
    ctrl.signal,
  )
    .then((r) => {
      if (!sent) resolveStart(r.ok ? new Response(stream, { headers }) : Response.json({ error: r.message }, { status: 502 }));
      if (r.ok) controller.close();
      else if (sent) controller.error(new Error(r.message));
    })
    .catch((e) => {
      const status = (e as { status?: number }).status ?? 500;
      if (!sent) resolveStart(Response.json({ error: (e as Error).message }, { status }));
      else controller.error(e);
    });
  return started;
}
