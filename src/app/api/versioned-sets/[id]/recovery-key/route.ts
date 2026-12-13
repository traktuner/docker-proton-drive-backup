import { archiveSets } from '@/server/archive/sets';
import { keyAccessAllowed } from '@/server/archive/input';
import { readPasswordFile } from '@/server/archive/keys';
import { setDirs } from '@/server/archive/paths';
import { recoveryFileFor } from '@/server/archive/runner';
import { recoveryFileName } from '@/server/archive/download-names';
import { clientAddress, loginRetryAfterMs, recordLoginResult } from '@/server/web-auth';

import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Show the recovery key or download the recovery file (§10): { password }, or a
 * sign-in at most 5 minutes old, when web access is protected; else { setName }.
 * ?file=1 returns the recovery file. Wrong answers count toward the sign-in back-off.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;
  const set = archiveSets.get(id);
  if (!set) return Response.json({ error: 'not found' }, { status: 404 });
  const client = `key:${clientAddress(req)}`;
  const wait = loginRetryAfterMs(client);
  if (wait > 0) return Response.json({ error: 'Too many tries. Wait a moment.' }, { status: 429, headers: { 'Retry-After': String(Math.ceil(wait / 1000)) } });
  const ct = req.headers.get('content-type') ?? '';
  const body = ct.includes('application/x-www-form-urlencoded')
    ? Object.fromEntries(new URLSearchParams(await req.text()))
    : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
  const ok = keyAccessAllowed(body, set.name, req);
  if (ok.ok || ok.attempt) recordLoginResult(client, ok.ok);
  if (!ok.ok) return Response.json({ error: ok.error, ...(ok.stepUp && { code: 'step_up' }) }, { status: 403 });
  if (new URL(req.url).searchParams.get('file') === '1') {
    const text = recoveryFileFor(set);
    if (!text) return Response.json({ error: 'The recovery key of this set is not on this installation.' }, { status: 404 });
    return new Response(text, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${recoveryFileName(set.name)}"`, 'Cache-Control': 'no-store' },
    });
  }
  const key = readPasswordFile(setDirs(id).password);
  if (!key) return Response.json({ error: 'The recovery key of this set is not on this installation.' }, { status: 404 });
  return Response.json({ key }, { headers: { 'Cache-Control': 'no-store' } });
}
