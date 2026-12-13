'use client';

import { useEffect, useRef, useState } from 'react';
import PasswordField from '@/components/PasswordField';
import { safeReturnTo } from '@/lib/return-to';
import { SIGNED_OUT_KEY } from '@/components/WebSignOut';
import { autoRedirectAllowed, takeAutoRedirect } from '@/lib/sso-auto';

type Phase = 'checking' | 'ready' | 'submitting' | 'done' | 'config' | 'damaged' | 'redirecting' | 'unreachable';

interface Status {
  configError: boolean;
  damaged: boolean;
  methods: string[];
  password: boolean;
  sso: { label: string; autoRedirect: boolean } | null;
  signedIn: boolean;
  managedByEnv: boolean;
}

/** Where to go after signing in (same-origin paths only; the server applies the same rule). */
const nextTarget = () => safeReturnTo(new URLSearchParams(window.location.search).get('next'), window.location.origin);

/** Fixed messages for the `error` codes the server sends (nothing from the URL is shown). */
const NOTICES: Record<string, { tone: 'danger' | 'warning' | 'info'; text: string }> = {
  access_denied: { tone: 'danger', text: 'Your account is not allowed to use this app. Ask the administrator to add you to the right group, or sign in with another account.' },
  idp_denied: { tone: 'danger', text: 'The identity provider refused the sign-in.' },
  idp_error: { tone: 'danger', text: 'The identity provider reported an error. Try again.' },
  idp_unreachable: { tone: 'warning', text: 'The identity provider is not reachable right now. Try again in a moment.' },
  signin_failed: { tone: 'warning', text: 'The sign-in did not complete: it took too long or was opened twice. Try again.' },
  recheck_unsupported: { tone: 'danger', text: 'The identity provider does not support the periodic access check this app needs (refresh tokens with ID tokens). The container log has details.' },
  expired: { tone: 'info', text: 'Your session has ended. Sign in again.' },
  revoked: { tone: 'info', text: 'Your single sign-on session has ended. Sign in again.' },
  sso_off: { tone: 'warning', text: 'Single sign-on is turned off.' },
  signed_out: { tone: 'info', text: 'You are signed out.' },
};
const TONE = {
  danger: 'border-red-500/40 bg-red-500/10 text-red-200',
  warning: 'border-amber-500/40 bg-amber-500/10 text-amber-100',
  info: 'border-[color:var(--border-strong)] bg-[color:var(--background-weak)] text-[color:var(--text)]',
};

function Key() {
  return (
    <svg viewBox="0 0 24 24" className="h-[1.125rem] w-[1.125rem]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="8" cy="15" r="4" />
      <path d="M10.85 12.15L19 4M16 7l2.5 2.5M14 9l2 2" />
    </svg>
  );
}

export default function Login() {
  const [phase, setPhase] = useState<Phase>('checking');
  const [status, setStatus] = useState<Status | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [retryIn, setRetryIn] = useState(0);
  const [shaking, setShaking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    let signedOut = !!params.get('signed_out');
    try {
      signedOut ||= sessionStorage.getItem(SIGNED_OUT_KEY) === '1';
      sessionStorage.removeItem(SIGNED_OUT_KEY);
    } catch {
      /* storage blocked */
    }
    const code = signedOut ? 'signed_out' : params.get('error');
    if (code && NOTICES[code]) setNotice(code);
    fetch('/api/web-auth', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d: Status) => {
        setStatus(d);
        if (d.damaged) return setPhase('damaged');
        if (d.configError) return setPhase('config');
        if (d.methods.length === 0 || d.signedIn) return window.location.replace(nextTarget());
        // SSO-only with automatic redirect: straight to the IdP. Also when the session
        // just ended (idle, maximum, or the periodic check after a container restart),
        // so a live IdP session signs the user in again without a click. Not after a
        // sign-in problem or a sign-out, and not twice within a minute (no loop).
        if (d.sso?.autoRedirect && !d.password && autoRedirectAllowed(code) && takeAutoRedirect(() => window.sessionStorage)) {
          setPhase('redirecting');
          return window.location.assign(ssoHref());
        }
        setPhase('ready');
      })
      .catch(() => setPhase('unreachable'));
  }, []);

  useEffect(() => {
    if (phase === 'ready') input.current?.focus();
  }, [phase, error]);

  useEffect(() => {
    if (retryIn <= 0) return;
    const t = setTimeout(() => setRetryIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [retryIn]);

  const ssoHref = () => {
    const n = nextTarget();
    return `/api/auth/oidc/login${n !== '/' ? `?next=${encodeURIComponent(n)}` : ''}`;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || phase === 'submitting' || retryIn > 0) return;
    setPhase('submitting');
    setError(null);
    setNotice(null);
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
      if (res.status === 503) return setPhase('config');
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
  const showPassword = !!status?.password && (phase === 'ready' || busy);
  const showSso = !!status?.sso && (phase === 'ready' || busy);
  const n = notice ? NOTICES[notice] : null;

  const subtitle =
    phase === 'damaged' || phase === 'config' || phase === 'unreachable'
      ? 'Sign-in is unavailable'
      : phase === 'redirecting'
        ? 'Redirecting to single sign-on…'
        : status?.password
          ? 'Enter the password to continue'
          : 'Sign in to continue';

  return (
    <div
      className="flex min-h-[100dvh] flex-col"
      style={{ background: 'radial-gradient(#221850 15%, #191333 35%, var(--background-lowered))', backgroundAttachment: 'fixed' }}
    >
      <div className="h-[14vh] shrink-0 sm:h-[18vh]" />
      <main className="flex justify-center px-4 pb-10">
        <div
          onAnimationEnd={() => setShaking(false)}
          className={`w-full max-w-sm rounded-2xl border border-[color:var(--border)] bg-[color:var(--panel)] p-6 shadow-2xl sm:p-8 ${shaking ? 'pd-shake' : ''}`}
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
            <p className="mt-1 text-sm text-[color:var(--muted)]">{subtitle}</p>
          </div>

          {(phase === 'checking' || phase === 'redirecting') && <p className="animate-pulse text-center text-sm text-[color:var(--muted)]">{phase === 'checking' ? 'Checking…' : 'One moment…'}</p>}

          {phase === 'damaged' && (
            <div role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2.5 text-sm leading-relaxed text-red-200">
              The web access file is damaged, so nobody can sign in. The README section “Web access” explains how to reset it.
            </div>
          )}
          {phase === 'unreachable' && (
            <div role="alert" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm leading-relaxed text-amber-100">
              The app is not reachable. Check the connection, then{' '}
              <button onClick={() => window.location.reload()} className="font-medium underline underline-offset-2">
                reload
              </button>
              .
            </div>
          )}
          {phase === 'config' && (
            <div role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2.5 text-sm leading-relaxed text-red-200">
              Sign-in is not configured correctly, so nobody can sign in. The container log names the setting to fix. See “Web access” in the README.
            </div>
          )}

          {n && (phase === 'ready' || busy) && (
            <div role="status" className={`mb-4 rounded-lg border px-3 py-2.5 text-[0.8125rem] leading-relaxed ${TONE[n.tone]}`}>
              {n.text}
              {notice === 'access_denied' && (
                <a href="/api/auth/oidc/logout" className="mt-2 block font-medium text-[color:var(--primary)] underline-offset-2 hover:underline">
                  Sign out of the identity provider
                </a>
              )}
              {notice === 'idp_unreachable' && status?.password && <span className="block pt-1">You can sign in with the password instead.</span>}
            </div>
          )}

          {showPassword && (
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
              {status?.managedByEnv && (
                <p className="text-center text-xs leading-relaxed text-[color:var(--muted)]">The password is set in the container configuration.</p>
              )}
            </form>
          )}

          {showPassword && showSso && (
            <div className="my-5 flex items-center gap-3 text-xs uppercase tracking-wide text-[color:var(--text-hint)]" aria-hidden>
              <span className="h-px flex-1 bg-[color:var(--border)]" />
              or
              <span className="h-px flex-1 bg-[color:var(--border)]" />
            </div>
          )}

          {showSso && (
            <a
              href={ssoHref()}
              aria-disabled={busy || undefined}
              className={`pbtn w-full gap-2 px-4 py-3 ${showPassword ? 'bg-[color:var(--panel-2)] hover:bg-[color:var(--background-strong)]' : 'pbtn--solid'} ${busy ? 'pointer-events-none opacity-60' : ''}`}
            >
              <Key />
              {status!.sso!.label}
            </a>
          )}
        </div>
      </main>
    </div>
  );
}
