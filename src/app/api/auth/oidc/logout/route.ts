import { authConfig } from '@/server/auth-config';
import { redirectTo } from '@/server/auth-http';
import { endSessionUrl } from '@/server/oidc';

export const dynamic = 'force-dynamic';

/**
 * "Sign out of the identity provider" on the access-denied page (the user has no
 * session here). Redirects to the IdP's end-session endpoint with client_id and the
 * post-logout URI only; the IdP asks the user to confirm.
 */
export async function GET() {
  const config = authConfig();
  const url = config.status === 'ok' && config.oidc ? await endSessionUrl({ ...config.oidc, idpLogout: true }) : null;
  return redirectTo(url ?? '/login?signed_out=1');
}
