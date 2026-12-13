import { NextResponse, type NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { failJson, readJson, setSessionCookie } from '@/server/auth-http';
import { clientAddress } from '@/server/web-auth';
import { currentSession } from '@/server/web-access';
import { accessStatus, cancelStaged, saveConfig } from '@/server/web-access-admin';

export const dynamic = 'force-dynamic';

/**
 * Save the web access settings from the form ({ methods, oidc, sessions, currentPassword }).
 * Changes that could lock everybody out come back as `staged` and need a test sign-in.
 */
export async function POST(req: NextRequest) {
  const body = await readJson(req);
  const caller = currentSession(req, authConfig());
  try {
    const r = saveConfig(body, caller, clientAddress(req), req.headers.get('origin'));
    const config = authConfig();
    if (!r.committed) return NextResponse.json({ ...accessStatus(config, caller), staged: r.staged });
    const res = NextResponse.json({ ...accessStatus(config, r.token ? null : currentSession(req, config)), committed: true });
    if (r.token && config.status === 'ok') setSessionCookie(res, req, config, r.token, Math.max(config.sessions.password.maxMs, config.sessions.oidc.maxMs));
    return res;
  } catch (e) {
    return failJson(e, 'Could not save the settings.');
  }
}

/** Discard a staged change. */
export async function DELETE(req: NextRequest) {
  try {
    const config = authConfig();
    const caller = currentSession(req, config);
    cancelStaged(caller);
    return NextResponse.json(accessStatus(config, caller));
  } catch (e) {
    return failJson(e, 'Could not discard the change.');
  }
}
