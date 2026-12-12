import type { NextRequest } from 'next/server';
import { COOKIE, MIN_PASSWORD_LENGTH, SESSION_DAYS, sessionRemainingMs, webAuthState } from '@/server/web-auth';

export const dynamic = 'force-dynamic';

/** Public: whether the web password is on and whether this browser is signed in. */
export async function GET(req: NextRequest) {
  const state = webAuthState();
  return Response.json({
    ...state,
    signedIn: state.enabled && sessionRemainingMs(req.cookies.get(COOKIE)?.value) > 0,
    minLength: MIN_PASSWORD_LENGTH,
    sessionDays: SESSION_DAYS,
  });
}
