import { drive, cleanDriveError } from '@/server/drive';

export const dynamic = 'force-dynamic';

/**
 * GET ?revision=<uid>&name=<file name>: one earlier revision of a Drive file,
 * decrypted and verified by the SDK, streamed (no temp file).
 */
export async function GET(req: Request) {
  const u = new URL(req.url).searchParams;
  const rev = u.get('revision');
  const name = (u.get('name') || 'file').replace(/[\r\n"]/g, '_').slice(0, 200);
  if (!rev) return Response.json({ error: 'revision is required' }, { status: 400 });
  const d = await drive();
  if (!d.downloadRevision) return Response.json({ error: 'not supported' }, { status: 501 });
  const ctrl = new AbortController();
  req.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let started = false;
  let resolveFirst!: (r: Response) => void;
  const first = new Promise<Response>((r) => (resolveFirst = r));
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c), cancel: () => ctrl.abort() });
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' };
  void d
    .downloadRevision(
      rev,
      async (chunk) => {
        if (!started) {
          started = true;
          resolveFirst(new Response(stream, { headers }));
        }
        controller.enqueue(chunk);
        while ((controller.desiredSize ?? 1) <= 0 && !ctrl.signal.aborted) await new Promise((r) => setTimeout(r, 10));
      },
      ctrl.signal,
    )
    .then(() => {
      if (!started) resolveFirst(new Response(stream, { headers }));
      controller.close();
    })
    .catch((e) => {
      if (!started) resolveFirst(Response.json({ error: cleanDriveError(e) }, { status: 502 }));
      else controller.error(e);
    });
  return first;
}
