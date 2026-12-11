'use client';

import { useCallback, useEffect, useState } from 'react';
import PasswordField from './PasswordField';
import { useToast } from './Toast';

interface State {
  enabled: boolean;
  managedByEnv: boolean;
  signedIn: boolean;
  minLength: number;
  sessionDays: number;
}
type Mode = 'view' | 'set' | 'change' | 'off';

function Shield({ on }: { on: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3l7 3v5.5c0 4.4-3 8.2-7 9.5-4-1.3-7-5.1-7-9.5V6l7-3z" />
      {on ? <path d="M9 12l2 2 4-4" /> : <path d="M12 8.5v4M12 15.5h.01" />}
    </svg>
  );
}

/** 0 = too short, 1..4 = weak..strong. A hint, not a rule: only the length is enforced. */
export function passwordStrength(pw: string, minLength: number): 0 | 1 | 2 | 3 | 4 {
  if (pw.length < minLength) return 0;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  const score = 1 + (pw.length >= 12 ? 1 : 0) + (pw.length >= 16 ? 1 : 0) + (classes >= 3 ? 1 : 0);
  return Math.min(4, score) as 1 | 2 | 3 | 4;
}
const STRENGTH = [
  { label: 'Too short', color: 'var(--signal-danger)' },
  { label: 'Weak', color: 'var(--signal-danger)' },
  { label: 'Fair', color: 'var(--signal-warning)' },
  { label: 'Good', color: 'var(--signal-success)' },
  { label: 'Strong', color: 'var(--signal-success)' },
];

function Strength({ pw, minLength }: { pw: string; minLength: number }) {
  const s = passwordStrength(pw, minLength);
  return (
    <div className="mt-2 flex items-center gap-2" aria-live="polite">
      <div className="grid flex-1 grid-cols-4 gap-1" aria-hidden>
        {[1, 2, 3, 4].map((i) => (
          <span key={i} className="h-1 rounded-full transition-colors" style={{ background: pw && i <= Math.max(1, s) ? STRENGTH[s].color : 'var(--background-strong)' }} />
        ))}
      </div>
      <span className="w-16 text-right text-xs" style={{ color: pw ? STRENGTH[s].color : 'var(--text-hint)' }}>
        {pw ? STRENGTH[s].label : `${minLength}+ chars`}
      </span>
    </div>
  );
}

async function send(method: 'POST' | 'DELETE', body: unknown) {
  const res = await fetch('/api/web-auth/password', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || 'Could not save the password.');
}

/** Settings → Security: the optional password for the web interface. */
export default function WebPassword() {
  const { toast } = useToast();
  const [state, setState] = useState<State | null>(null);
  const [mode, setMode] = useState<Mode>('view');
  const [current, setCurrent] = useState('');
  const [pw, setPw] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    fetch('/api/web-auth')
      .then((r) => r.json())
      .then(setState)
      .catch(() => {});
  }, []);
  useEffect(load, [load]);

  const open = (m: Mode) => {
    setMode(m);
    setCurrent('');
    setPw('');
    setConfirm('');
    setError(null);
  };

  if (!state) return <p className="animate-pulse text-sm text-[color:var(--muted)]">Loading…</p>;

  const min = state.minLength;
  const needsNew = mode === 'set' || mode === 'change';
  const needsCurrent = mode === 'change' || mode === 'off';
  const mismatch = needsNew && confirm.length > 0 && confirm !== pw;
  const canSubmit =
    !busy && (!needsCurrent || current.length > 0) && (!needsNew || (pw.length >= min && pw === confirm && pw.trim() === pw));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === 'off') await send('DELETE', { current });
      else await send('POST', { password: pw, current: mode === 'change' ? current : undefined });
      toast(
        mode === 'set' ? 'Password protection is on' : mode === 'change' ? 'Password changed. Other browsers must sign in again.' : 'Password protection is off',
        'success',
      );
      open('view');
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    await fetch('/api/web-auth/logout', { method: 'POST' }).catch(() => {});
    window.location.assign('/login');
  };

  const on = state.enabled;

  return (
    <div className="space-y-3">
      {/* Status card */}
      <div
        className={`flex gap-3 rounded-xl border p-3.5 ${
          on ? 'border-emerald-500/25 bg-emerald-500/[0.07]' : 'border-amber-500/25 bg-amber-500/[0.06]'
        }`}
      >
        <span
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${on ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300'}`}
        >
          <Shield on={on} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-semibold">{on ? 'Password protection is on' : 'Password protection is off'}</span>
            {state.managedByEnv && (
              <span className="rounded-full bg-white/[0.08] px-2 py-0.5 font-mono text-[0.6875rem] text-[color:var(--muted)]">WEB_PASSWORD</span>
            )}
          </div>
          <p className="mt-1 text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">
            {!on
              ? 'Anyone who can open this page can browse your files, run or delete backups and sign out your Proton account. Set a password if other people or devices can reach it.'
              : state.managedByEnv
                ? 'The password comes from the container configuration. Change or remove it there and restart the container.'
                : `Browsers stay signed in for ${state.sessionDays} days and renew while in use. Scripts can use HTTP Basic auth with any user name.`}
          </p>
        </div>
      </div>

      {/* Actions */}
      {mode === 'view' && (
        <div className="flex flex-wrap gap-2">
          {!on && (
            <button onClick={() => open('set')} className="pbtn pbtn--solid px-4 py-2 text-sm">
              Set a password
            </button>
          )}
          {on && !state.managedByEnv && (
            <button onClick={() => open('change')} className="pbtn bg-[color:var(--panel-2)] px-4 py-2 text-sm hover:bg-[color:var(--background-strong)]">
              Change password
            </button>
          )}
          {on && state.signedIn && (
            <button onClick={signOut} className="pbtn pbtn--ghost px-4 py-2 text-sm">
              Sign out of this browser
            </button>
          )}
          {on && !state.managedByEnv && (
            <button onClick={() => open('off')} className="pbtn pbtn--danger ml-auto px-3 py-2 text-sm">
              Turn off
            </button>
          )}
        </div>
      )}

      {mode !== 'view' && (
        <form onSubmit={submit} className="space-y-3 rounded-xl border border-[color:var(--border)] bg-[color:var(--panel-2)]/40 p-3.5" noValidate>
          <input type="text" name="username" autoComplete="username" value="Proton Drive Backup" readOnly hidden />
          {needsCurrent && (
            <label className="block">
              <span className="mb-1.5 block text-[0.8125rem] text-[color:var(--muted)]">{mode === 'off' ? 'Enter your password to turn protection off' : 'Current password'}</span>
              <PasswordField autoFocus autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} disabled={busy} />
            </label>
          )}
          {needsNew && (
            <>
              <label className="block">
                <span className="mb-1.5 block text-[0.8125rem] text-[color:var(--muted)]">{mode === 'change' ? 'New password' : 'Password'}</span>
                <PasswordField autoFocus={mode === 'set'} autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} disabled={busy} />
                <Strength pw={pw} minLength={min} />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[0.8125rem] text-[color:var(--muted)]">Repeat password</span>
                <PasswordField autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} disabled={busy} invalid={mismatch} />
                {mismatch && <span className="mt-1.5 block text-xs text-[color:var(--signal-danger)]">The passwords do not match.</span>}
                {pw && pw.trim() !== pw && <span className="mt-1.5 block text-xs text-[color:var(--signal-danger)]">The password cannot start or end with a space.</span>}
              </label>
            </>
          )}
          {mode === 'set' && (
            <p className="text-xs leading-relaxed text-[color:var(--muted)]">
              This browser stays signed in. If you forget the password, delete <span className="font-mono">web-auth.json</span> in the data folder.
            </p>
          )}
          {mode === 'change' && <p className="text-xs leading-relaxed text-[color:var(--muted)]">Other browsers and devices must sign in again.</p>}
          {error && (
            <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[0.8125rem] text-red-200">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => open('view')} disabled={busy} className="pbtn pbtn--ghost px-4 py-2 text-sm">
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className={`pbtn px-4 py-2 text-sm ${mode === 'off' ? 'bg-[color:var(--signal-danger)] text-white hover:brightness-110' : 'pbtn--solid'}`}
            >
              {busy ? 'Saving…' : mode === 'set' ? 'Turn on protection' : mode === 'change' ? 'Change password' : 'Turn off protection'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
