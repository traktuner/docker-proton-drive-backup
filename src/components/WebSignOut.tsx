'use client';

import { useEffect, useState } from 'react';

/** Set before signing out; read (and cleared) by the sign-in page. */
export const SIGNED_OUT_KEY = 'pdb:signed-out';

/** Fired by Settings → Security after the web password was set, changed or turned off. */
export const WEB_AUTH_CHANGED = 'pdb:web-auth-changed';

function Exit() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M14 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" />
      <path d="M10 16l-4-4 4-4M6 12h9" />
    </svg>
  );
}

/**
 * Header button next to the settings gear: signs this browser out of the web interface
 * (password or single sign-on). Shown only while this browser holds a session (HTTP
 * Basic clients have nothing to sign out of). For SSO the tooltip names the user, and
 * signing out continues at the identity provider when the server says so.
 */
export default function WebSignOut() {
  const [signedIn, setSignedIn] = useState(false);
  const [user, setUser] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const load = () =>
      fetch('/api/web-auth', { cache: 'no-store' })
        .then((r) => r.json())
        .then((d: { signedIn?: boolean; user?: string | null }) => {
          setSignedIn(!!d.signedIn);
          setUser(d.user ?? null);
        })
        .catch(() => {});
    load();
    window.addEventListener(WEB_AUTH_CHANGED, load);
    return () => window.removeEventListener(WEB_AUTH_CHANGED, load);
  }, []);

  if (!signedIn) return null;

  const signOut = async () => {
    setBusy(true);
    let d: { redirect?: unknown };
    try {
      const res = await fetch('/api/web-auth/logout', { method: 'POST' });
      if (!res.ok) throw new Error(String(res.status));
      d = await res.json();
    } catch {
      // Do not pretend: the session may still be valid on the server.
      setBusy(false);
      window.alert('Signing out did not work. Check the connection and try again.');
      return;
    }
    // Only an absolute https/http URL from our own server (the IdP's end-session endpoint).
    const next = typeof d.redirect === 'string' && /^https?:\/\//.test(d.redirect) ? d.redirect : '/login?signed_out=1';
    // The IdP sends the browser back to plain /login: remember the sign-out for the notice
    // (and so the sign-in page does not redirect straight back to the IdP).
    try {
      sessionStorage.setItem(SIGNED_OUT_KEY, '1');
    } catch {
      /* storage blocked: the notice is only cosmetic */
    }
    window.location.assign(next);
  };

  const label = user ? `Signed in as ${user}. Sign out of the web interface` : 'Sign out of the web interface';
  return (
    <button
      onClick={signOut}
      disabled={busy}
      title={label}
      aria-label={label}
      className="pbtn h-9 w-9 bg-[color:var(--panel-2)] text-[color:var(--muted)] hover:bg-[color:var(--background-strong)] hover:text-[color:var(--text)]"
    >
      <Exit />
    </button>
  );
}
