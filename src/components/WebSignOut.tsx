'use client';

import { useEffect, useState } from 'react';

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
 * Header button next to the settings gear: signs this browser out of the web interface.
 * Shown only while the web password is on and this browser holds a session cookie
 * (HTTP Basic clients have nothing to sign out of).
 */
export default function WebSignOut() {
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const load = () =>
      fetch('/api/web-auth')
        .then((r) => r.json())
        .then((d: { enabled?: boolean; signedIn?: boolean }) => setSignedIn(!!d.enabled && !!d.signedIn))
        .catch(() => {});
    load();
    window.addEventListener(WEB_AUTH_CHANGED, load);
    return () => window.removeEventListener(WEB_AUTH_CHANGED, load);
  }, []);

  if (!signedIn) return null;

  const signOut = async () => {
    setBusy(true);
    await fetch('/api/web-auth/logout', { method: 'POST' }).catch(() => {});
    window.location.assign('/login');
  };

  return (
    <button
      onClick={signOut}
      disabled={busy}
      title="Sign out of the web interface"
      aria-label="Sign out of the web interface"
      className="pbtn h-9 w-9 bg-[color:var(--panel-2)] text-[color:var(--muted)] hover:bg-[color:var(--background-strong)] hover:text-[color:var(--text)]"
    >
      <Exit />
    </button>
  );
}
