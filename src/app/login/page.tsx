'use client';

import { useEffect, useRef, useState } from 'react';
import PasswordField from '@/components/PasswordField';

type Phase = 'checking' | 'ready' | 'submitting' | 'done' | 'damaged';

/** Only same-origin paths: never an open redirect. */
function nextTarget(): string {
  const n = new URLSearchParams(window.location.search).get('next');
  return n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') && !n.startsWith('/login') ? n : '/';
}

export default function Login() {
  const [phase, setPhase] = useState<Phase>('checking');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [retryIn, setRetryIn] = useState(0);
  const [shaking, setShaking] = useState(false);
  const [managedByEnv, setManagedByEnv] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch('/api/web-auth')
      .then((r) => r.json())
      .then((d) => {
        if (d.damaged) return setPhase('damaged');
        setManagedByEnv(!!d.managedByEnv);
        if (!d.enabled || d.signedIn) return window.location.replace(nextTarget());
        setPhase('ready');
      })
      .catch(() => setPhase('ready'));
  }, []);

  useEffect(() => {
    if (phase === 'ready') input.current?.focus();
  }, [phase, error]);

  useEffect(() => {
    if (retryIn <= 0) return;
    const t = setTimeout(() => setRetryIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [retryIn]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || phase === 'submitting' || retryIn > 0) return;
    setPhase('submitting');
    setError(null);
    try {
      const res = await fetch('/api/web-auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok) {
        setPhase('done');
        window.location.replace(nextTarget());
        return;
      }
      if (res.status === 409) return setPhase('damaged');
      if (res.status === 429) {
        setRetryIn(Number(d.retryAfter) || 5);
        setError('Too many attempts. Wait a moment, then try again.');
      } else {
        setError(d.error || 'That password is not correct.');
        setPassword('');
      }
      setShaking(true);
      setPhase('ready');
    } catch {
      setError('The app is not reachable. Check the connection and try again.');
      setPhase('ready');
    }
  };

  const busy = phase === 'submitting' || phase === 'done';

  return (
    <div
      className="flex min-h-[100dvh] flex-col"
      style={{ background: 'radial-gradient(#221850 15%, #191333 35%, #0e0d12)', backgroundAttachment: 'fixed' }}
    >
      <div className="h-[18vh] shrink-0" />
      <main className="flex justify-center px-4">
        <div
          onAnimationEnd={() => setShaking(false)}
          className={`w-full max-w-sm rounded-2xl border border-[color:var(--border)] bg-[color:var(--panel)] p-7 shadow-2xl sm:p-8 ${shaking ? 'pd-shake' : ''}`}
        >
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="relative mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[color:var(--accent)] shadow-[0_8px_24px_rgb(109_74_255/0.35)]">
              <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="#fff" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="4.5" y="10.5" width="15" height="10" rx="2.5" />
                <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
                <circle cx="12" cy="15.5" r="1.2" fill="#fff" stroke="none" />
              </svg>
            </div>
            <h1 className="text-lg font-semibold">Proton Drive Backup</h1>
            <p className="mt-1 text-sm text-[color:var(--muted)]">
              {phase === 'damaged' ? 'Sign-in is unavailable' : 'Enter the password to continue'}
            </p>
          </div>

          {phase === 'checking' && <p className="animate-pulse text-center text-sm text-[color:var(--muted)]">Checking…</p>}

          {phase === 'damaged' && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2.5 text-sm leading-relaxed text-red-200">
              The password file <span className="font-mono">web-auth.json</span> in the data folder is damaged. Delete it, then reload this
              page. The web interface is then open again and you can set a new password in Settings.
            </div>
          )}

          {(phase === 'ready' || busy) && (
            <form onSubmit={submit} className="space-y-4" noValidate>
              {/* Lets password managers file the entry under this app. */}
              <input type="text" name="username" autoComplete="username" value="Proton Drive Backup" readOnly hidden />
              <div>
                <label htmlFor="pw" className="sr-only">
                  Password
                </label>
                <PasswordField
                  id="pw"
                  ref={input}
                  name="password"
                  autoComplete="current-password"
                  placeholder="Password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error && retryIn <= 0) setError(null);
                  }}
                  disabled={busy}
                  invalid={!!error}
                  aria-describedby={error ? 'pw-error' : undefined}
                />
                <p id="pw-error" role="alert" className="mt-2 min-h-[1.25rem] text-[0.8125rem] text-[color:var(--signal-danger)]">
                  {error}
                  {retryIn > 0 && <span className="tnum"> ({retryIn} s)</span>}
                </p>
              </div>
              <button type="submit" disabled={busy || !password || retryIn > 0} className="pbtn pbtn--solid w-full px-4 py-3">
                {busy ? (
                  <span className="inline-flex items-center gap-2">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" aria-hidden />
                    Unlocking…
                  </span>
                ) : (
                  'Unlock'
                )}
              </button>
              <p className="text-center text-xs leading-relaxed text-[color:var(--muted)]">
                {managedByEnv ? (
                  <>
                    The password is the <span className="font-mono">WEB_PASSWORD</span> value in the container configuration.
                  </>
                ) : (
                  <>
                    Forgot it? Delete <span className="font-mono">web-auth.json</span> in the data folder, then reload this page.
                  </>
                )}
              </p>
            </form>
          )}
        </div>
      </main>
    </div>
  );
}
