import { NextResponse, type NextRequest } from 'next/server';
import { authConfig, credentialFingerprint } from '@/server/auth-config';
import { readJson, setSessionCookie } from '@/server/auth-http';
import { checkPassword, clientAddress, loginRetryAfterMs, recordLoginResult } from '@/server/web-auth';
import { sessionCookie } from '@/server/web-access';
import { createSession } from '@/server/web-session';

export const dynamic = 'force-dynamic';

/** Password sign-in. Refused when the password method is off (e.g. AUTH_METHODS=oidc). */
export async function POST(req: NextRequest) {
  const config = authConfig();
  if (config.status !== 'ok') return NextResponse.json({ error: 'config' }, { status: 503, headers: { 'x-web-auth': 'config' } });
  if (config.methods.length === 0) return NextResponse.json({ ok: true, enabled: false });
  if (!config.methods.includes('password')) return NextResponse.json({ error: 'Password sign-in is turned off.' }, { status: 403 });

  // Body first: the throttle check, the (synchronous) verification and the recording
  // must happen with no await in between, or parallel requests all pass the check.
  const body = await readJson(req);
  const client = clientAddress(req);
  const wait = loginRetryAfterMs(client);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    return NextResponse.json({ error: 'Too many attempts.', retryAfter: seconds }, { status: 429, headers: { 'retry-after': String(seconds) } });
  }
  const ok = checkPassword(config, body.password);
  recordLoginResult(client, ok);
  if (!ok) return NextResponse.json({ error: 'That password is not correct.' }, { status: 401 });

  // A new session ID at every sign-in; the browser's previous session is deleted.
  const token = createSession({
    method: 'password',
    cred: credentialFingerprint(config, 'password')!,
    replaces: sessionCookie(req, config),
    maxAgeMs: config.sessions.password.maxMs,
  });
  const res = NextResponse.json({ ok: true });
  setSessionCookie(res, req, config, token, config.sessions.password.maxMs);
  return res;
}
