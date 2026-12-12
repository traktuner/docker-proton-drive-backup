import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE, WebAuthError, cookieOptions, isHttps, issueSession, removePassword, setPassword, webAuthState } from '@/server/web-auth';

export const dynamic = 'force-dynamic';

const fail = (e: unknown) =>
  e instanceof WebAuthError
    ? NextResponse.json({ error: e.message }, { status: e.status })
    : NextResponse.json({ error: 'Could not save the password.' }, { status: 500 });

/** Turn the web password on, or change it ({ password, current }). */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { password?: unknown; current?: unknown };
  try {
    setPassword(body.password, body.current);
  } catch (e) {
    return fail(e);
  }
  // Every old session ended with the old password; keep THIS browser signed in.
  const session = issueSession();
  const res = NextResponse.json(webAuthState());
  if (session) res.cookies.set(COOKIE, session.token, cookieOptions(isHttps(req), session.expires));
  return res;
}

/** Turn the web password off ({ current }). */
export async function DELETE(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { current?: unknown };
  try {
    removePassword(body.current);
  } catch (e) {
    return fail(e);
  }
  const res = NextResponse.json(webAuthState());
  res.cookies.set(COOKIE, '', cookieOptions(isHttps(req)));
  return res;
}
