import { NextResponse, type NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { IdpUnreachable } from '@/server/oidc';
import { beginFlow, jsonUrl } from '@/server/oidc-flow';
import { currentSession } from '@/server/web-access';

export const dynamic = 'force-dynamic';

/**
 * Step-up for an SSO session: a fresh sign-in at the IdP (prompt=login, max_age=0)
 * by the same user. Afterwards security changes in Settings are allowed for 5 minutes.
 */
export async function POST(req: NextRequest) {
  const config = authConfig();
  const caller = currentSession(req, config);
  if (config.status !== 'ok' || !config.oidc || caller?.method !== 'oidc') {
    return NextResponse.json({ error: 'Only a single sign-on session can confirm with single sign-on.' }, { status: 409 });
  }
  try {
    const { res } = await beginFlow(req, config, config.oidc, jsonUrl, {
      kind: 'reauth',
      returnTo: '/files',
      by: caller.id,
      stagedId: null,
      stagedHash: null,
      baseHash: null,
    });
    return res;
  } catch (e) {
    if (e instanceof IdpUnreachable) return NextResponse.json({ error: 'The identity provider is not reachable.' }, { status: 502 });
    throw e;
  }
}
