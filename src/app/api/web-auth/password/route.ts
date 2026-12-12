import { NextResponse, type NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { failJson, readJson, setSessionCookie } from '@/server/auth-http';
import { clientAddress } from '@/server/web-auth';
import { currentSession } from '@/server/web-access';
import { accessStatus, removePassword, setPassword } from '@/server/web-access-admin';

export const dynamic = 'force-dynamic';

/** Turn the UI password on, or change it ({ password, current }). 403 when env manages web access. */
export async function POST(req: NextRequest) {
  const body = await readJson(req);
  const caller = currentSession(req, authConfig());
  let token: string | null;
  try {
    token = setPassword(body, caller, clientAddress(req));
  } catch (e) {
    return failJson(e, 'Could not save the password.');
  }
  const config = authConfig();
  const res = NextResponse.json(accessStatus(config, currentSessionAfter(token, caller)));
  if (token && config.status === 'ok') setSessionCookie(res, req, config, token, Math.max(config.sessions.password.maxMs, config.sessions.oidc.maxMs));
  return res;
}

/** Turn the UI password off ({ current }). With SSO on, this is staged until a test sign-in. */
export async function DELETE(req: NextRequest) {
  const body = await readJson(req);
  const caller = currentSession(req, authConfig());
  try {
    const r = removePassword(body, caller, clientAddress(req));
    return NextResponse.json({ ...accessStatus(authConfig(), r.committed ? null : caller), ...(r.committed ? {} : { staged: r.staged }) });
  } catch (e) {
    return failJson(e, 'Could not turn the password off.');
  }
}

const currentSessionAfter = (token: string | null, caller: ReturnType<typeof currentSession>) => (token ? null : caller);
