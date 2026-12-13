/**
 * When the sign-in page may send the browser straight to the identity provider
 * (`OIDC_AUTO_REDIRECT`, SSO only).
 */

// Session-end reasons after which the automatic redirect still runs: a live IdP
// session then signs the user in again without a click (for example after a
// container restart ended the session at its periodic check). Every other code is
// a sign-in problem or a sign-out, where the page must stay so the user sees why.
const AUTO_AFTER = new Set(['expired', 'revoked']);

export function autoRedirectAllowed(code: string | null): boolean {
  return !code || AUTO_AFTER.has(code);
}

const AUTO_KEY = 'pdb:sso-auto-at';
export const AUTO_GAP_MS = 60_000;

/**
 * True, and remembered, unless an automatic redirect already ran in the last
 * minute (stops a loop, for example when the browser drops the session cookie).
 * Pass `() => window.sessionStorage` (reading it can throw when storage is
 * blocked); a blocked storage means no automatic redirect.
 */
export function takeAutoRedirect(storage: () => Pick<Storage, 'getItem' | 'setItem'>, now = Date.now()): boolean {
  try {
    const store = storage();
    const last = Number(store.getItem(AUTO_KEY));
    if (last && now - last >= 0 && now - last < AUTO_GAP_MS) return false;
    store.setItem(AUTO_KEY, String(now));
  } catch {
    // Storage blocked: the once-a-minute guard cannot work, so no automatic redirect
    // (the sign-in button stays). Better one click than a possible loop.
    return false;
  }
  return true;
}
