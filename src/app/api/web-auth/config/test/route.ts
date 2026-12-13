import { NextResponse, type NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { failJson, readJson } from '@/server/auth-http';
import { IdpUnreachable } from '@/server/oidc';
import { beginFlow, jsonUrl } from '@/server/oidc-flow';
import { currentSession } from '@/server/web-access';
import { stagedForTest } from '@/server/web-access-admin';

export const dynamic = 'force-dynamic';

/**
 * Starts the test sign-in for a staged change (behind the gate, CSRF-checked). Only
 * the browser session that saved the change can start it. Answers with the IdP URL
 * to navigate to; the pre-login cookie records which change and which base state the
 * test is for, so the callback commits exactly that.
 */
export async function POST(req: NextRequest) {
  const config = authConfig();
  const caller = currentSession(req, config);
  const body = await readJson(req);
  try {
    const t = stagedForTest(typeof body.id === 'string' ? body.id : '', caller?.id ?? null);
    const { res } = await beginFlow(req, config, t.settings, jsonUrl, {
      kind: 'test',
      returnTo: '/files',
      by: caller?.id ?? null,
      stagedId: t.staged.id,
      stagedHash: t.stagedHash,
      baseHash: t.baseHash,
    });
    return res;
  } catch (e) {
    if (e instanceof IdpUnreachable) return NextResponse.json({ error: 'The identity provider is not reachable.' }, { status: 502 });
    return failJson(e, 'Could not start the test sign-in.');
  }
}
