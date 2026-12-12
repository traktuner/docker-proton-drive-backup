import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE, checkPassword, clientAddress, cookieOptions, isHttps, issueSession, loginRetryAfterMs, recordLoginResult, webAuthState } from '@/server/web-auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const state = webAuthState();
  if (!state.enabled) return NextResponse.json({ ok: true, enabled: false });
  if (state.damaged) return NextResponse.json({ error: 'damaged' }, { status: 409 });

  const client = clientAddress(req);
  const wait = loginRetryAfterMs(client);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    return NextResponse.json({ error: 'Too many attempts.', retryAfter: seconds }, { status: 429, headers: { 'retry-after': String(seconds) } });
  }
  const body = (await req.json().catch(() => ({}))) as { password?: unknown };
  const ok = typeof body.password === 'string' && checkPassword(body.password);
  recordLoginResult(client, ok);
  if (!ok) return NextResponse.json({ error: 'That password is not correct.' }, { status: 401 });

  const session = issueSession();
  const res = NextResponse.json({ ok: true });
  if (session) res.cookies.set(COOKIE, session.token, cookieOptions(isHttps(req), session.expires));
  return res;
}
