import { describe, it, expect } from 'vitest';
import { AUTO_GAP_MS, autoRedirectAllowed, takeAutoRedirect } from '@/lib/sso-auto';

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('autoRedirectAllowed', () => {
  it('redirects on a plain visit and after a session ended', () => {
    expect(autoRedirectAllowed(null)).toBe(true);
    expect(autoRedirectAllowed('expired')).toBe(true);
    expect(autoRedirectAllowed('revoked')).toBe(true);
  });
  it('stays on the page after a sign-in problem or a sign-out', () => {
    for (const c of ['signed_out', 'access_denied', 'idp_denied', 'idp_error', 'idp_unreachable', 'signin_failed', 'recheck_unsupported', 'sso_off', 'config', 'unknown'])
      expect(autoRedirectAllowed(c)).toBe(false);
  });
});

describe('takeAutoRedirect', () => {
  it('allows one redirect per minute', () => {
    const s = mem();
    expect(takeAutoRedirect(() => s, 1_000_000)).toBe(true);
    expect(takeAutoRedirect(() => s, 1_000_000 + AUTO_GAP_MS - 1)).toBe(false);
    expect(takeAutoRedirect(() => s, 1_000_000 + AUTO_GAP_MS)).toBe(true);
  });
  it('a clock that went back does not block forever', () => {
    const s = mem();
    expect(takeAutoRedirect(() => s, 2_000_000)).toBe(true);
    expect(takeAutoRedirect(() => s, 1_000_000)).toBe(true);
  });
  it('blocked storage does not redirect (the loop guard could not work)', () => {
    expect(takeAutoRedirect(() => { throw new Error('SecurityError'); }, 1)).toBe(false);
    const s = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(takeAutoRedirect(() => s, 1)).toBe(false);
  });
});
