'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useToast } from './Toast';
import WebPassword from './WebPassword';
import PasswordField from './PasswordField';
import { WEB_AUTH_CHANGED } from './WebSignOut';

/**
 * Settings → Security → Web access. Read-only when the container configuration
 * (AUTH_METHODS, WEB_PASSWORD, OIDC_*) manages web access; otherwise the password and
 * single sign-on can be set here. Changes that could lock everybody out are saved as
 * "staged" and only take effect after a successful test sign-in
 * (docs/design/oidc-login.md, "UI configuration").
 */

type Method = 'password' | 'oidc';
interface FormOidc {
  issuer: string;
  clientId: string;
  clientSecretSet: boolean;
  publicUrl: string;
  authz: 'idp' | 'claims';
  allowedGroups?: string[];
  allowedRoles?: string[];
  groupsClaim?: string;
  rolesClaim?: string;
  scopes?: string;
  buttonLabel?: string;
  autoRedirect?: boolean;
  idpLogout?: boolean;
}
interface Access {
  source: 'env' | 'file' | 'none';
  managedByEnv: boolean;
  envFixed: string[];
  envPublicUrl: string | null;
  status: 'ok' | 'error';
  errors: string[];
  methods: Method[];
  password: { source: 'env' | 'file' } | null;
  oidc: {
    issuer: string;
    issuerHost: string;
    clientId: string;
    redirectUri: string;
    publicUrl: string;
    authz: 'idp' | 'claims';
    allowedGroups: string[];
    allowedRoles: string[];
    groupsClaim: string;
    rolesClaims: string[];
    scopes: string;
    buttonLabel: string;
    autoRedirect: boolean;
    idpLogout: boolean;
  } | null;
  sessions: { password: { idle: string; max: string }; sso: { idle: string; max: string; recheck: string } } | null;
  form: { methods: Method[]; oidc: FormOidc | null; sessions: Record<string, string> } | null;
  staged: { id: string; via: 'staged' | 'active'; expires: number; methods: Method[] } | null;
  caller: { method: Method; user: string | null; stepUpUntil: number } | null;
  warnings: string[];
  minLength: number;
}

const RESULTS: Record<string, { ok: boolean; text: string }> = {
  saved: { ok: true, text: 'Test sign-in succeeded. The new web access settings are active; other browsers must sign in again.' },
  access_denied: { ok: false, text: 'The test sign-in worked, but that account is not allowed by the new settings. Nothing was changed.' },
  idp_denied: { ok: false, text: 'The identity provider refused the test sign-in. Nothing was changed.' },
  idp_error: { ok: false, text: 'The identity provider reported an error during the test sign-in. Nothing was changed.' },
  idp_unreachable: { ok: false, text: 'The identity provider was not reachable. Nothing was changed.' },
  signin_failed: { ok: false, text: 'The test sign-in did not complete (check the client secret and the redirect URI in the identity provider). Nothing was changed.' },
  test_failed: { ok: false, text: 'The test sign-in could not be completed in this browser session. Nothing was changed.' },
  test_expired: { ok: false, text: 'The saved change expired before the test sign-in. Save it again.' },
  recheck_unsupported: {
    ok: false,
    text: 'The sign-in worked, but the identity provider did not support the periodic access check (refresh token, and an ID token on refresh when groups or roles are checked). Nothing was changed. The container log has details.',
  },
  reauthed: { ok: true, text: 'Confirmed. You can change web access for the next 5 minutes.' },
  reauth_failed: { ok: false, text: 'The confirmation did not work: sign in again at the identity provider as the same user.' },
};

/** Navigates to the IdP for a test sign-in or a confirmation (the server answers with the URL). */
async function goToIdp(url: string, body?: unknown) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || typeof d.url !== 'string' || !/^https?:\/\//.test(d.url)) throw new Error(d.error || 'Could not start the sign-in.');
  window.location.assign(d.url);
}

/* ---------------- small building blocks ---------------- */

function Block({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl border border-[color:var(--border)] p-3.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{title}</h4>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Field({ label, help, children, htmlFor }: { label: string; help?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="block">
      <label htmlFor={htmlFor} className="mb-1.5 block text-[0.8125rem] text-[color:var(--muted)]">
        {label}
      </label>
      {children}
      {help && <p className="mt-1.5 text-xs leading-relaxed text-[color:var(--text-hint)]">{help}</p>}
    </div>
  );
}

function Row({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 py-1.5 sm:flex-row sm:gap-3">
      <dt className="w-40 shrink-0 text-[0.8125rem] text-[color:var(--muted)]">{k}</dt>
      <dd className="min-w-0 break-words text-[0.8125rem]">{v}</dd>
    </div>
  );
}

function Check({ checked, onChange, children, disabled }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; disabled?: boolean }) {
  return (
    <label className={`flex items-start gap-2.5 text-[0.8125rem] leading-relaxed ${disabled ? 'opacity-50' : ''}`}>
      <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[color:var(--accent)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

const Chip = ({ children }: { children: ReactNode }) => (
  <span className="rounded-full bg-white/[0.08] px-2 py-0.5 font-mono text-[0.6875rem] text-[color:var(--muted)]">{children}</span>
);

const input = 'pfield w-full px-3 py-2.5 text-sm';
const methodText = (m: Method[]) =>
  m.length === 0 ? 'Off: anyone who can reach the app can use it' : m.map((x) => (x === 'oidc' ? 'Single sign-on' : 'Password')).join(' + ');
const list = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/* ---------------- read-only view (env) ---------------- */

function ReadOnly({ a }: { a: Access }) {
  return (
    <div className="space-y-3">
      <div className="flex gap-3 rounded-xl border border-[color:var(--border)] bg-[color:var(--panel-2)]/40 p-3.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{methodText(a.methods)}</span>
            <Chip>env</Chip>
          </div>
          <p className="mt-1 text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">
            Set in the container configuration. Change it there (AUTH_METHODS, WEB_PASSWORD, OIDC_*) and restart the container.
          </p>
          {a.warnings.map((w) => (
            <p key={w} className="mt-2 text-xs leading-relaxed text-[color:var(--signal-warning)]">
              {w}
            </p>
          ))}
        </div>
      </div>
      <dl className="divide-y divide-white/[0.06] rounded-xl border border-[color:var(--border)] px-3.5 py-1">
        {a.caller && <Row k="Signed in" v={a.caller.method === 'oidc' ? `${a.caller.user ?? 'Single sign-on user'} (single sign-on)` : 'With the password'} />}
        {a.oidc && (
          <>
            <Row k="Identity provider" v={a.oidc.issuerHost} />
            <Row k="Client ID" v={<span className="font-mono">{a.oidc.clientId}</span>} />
            <Row k="Access check" v={a.oidc.authz === 'idp' ? 'The identity provider decides' : 'The app checks groups or roles'} />
            {a.oidc.allowedGroups.length > 0 && <Row k="Allowed groups" v={a.oidc.allowedGroups.join(', ')} />}
            {a.oidc.allowedRoles.length > 0 && <Row k="Allowed roles" v={a.oidc.allowedRoles.join(', ')} />}
            <Row k="Redirect URI" v={<span className="font-mono text-xs">{a.oidc.redirectUri}</span>} />
          </>
        )}
        {a.sessions && a.methods.includes('password') && <Row k="Password sessions" v={`${a.sessions.password.idle} idle, ${a.sessions.password.max} at most`} />}
        {a.sessions && a.methods.includes('oidc') && (
          <Row k="SSO sessions" v={`${a.sessions.sso.idle} idle, ${a.sessions.sso.max} at most, checked every ${a.sessions.sso.recheck}`} />
        )}
      </dl>
    </div>
  );
}

/* ---------------- editable view ---------------- */

interface Draft {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  publicUrlConfirmed: boolean;
  authz: 'idp' | 'claims';
  groups: string;
  roles: string;
  groupsClaim: string;
  rolesClaim: string;
  scopes: string;
  buttonLabel: string;
  autoRedirect: boolean;
  idpLogout: boolean;
}

function draftFrom(a: Access): Draft {
  const o = a.form?.oidc;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return {
    enabled: (a.form?.methods ?? a.methods).includes('oidc'),
    issuer: o?.issuer ?? '',
    clientId: o?.clientId ?? '',
    clientSecret: '',
    publicUrl: a.envPublicUrl ?? o?.publicUrl ?? origin,
    publicUrlConfirmed: !!(a.envPublicUrl || o?.publicUrl),
    authz: o?.authz ?? 'idp',
    groups: (o?.allowedGroups ?? []).join(', '),
    roles: (o?.allowedRoles ?? []).join(', '),
    groupsClaim: o?.groupsClaim ?? '',
    rolesClaim: o?.rolesClaim ?? '',
    scopes: o?.scopes ?? '',
    buttonLabel: o?.buttonLabel ?? '',
    autoRedirect: !!o?.autoRedirect,
    idpLogout: o?.idpLogout ?? true,
  };
}

type Conn = { state: 'idle' | 'testing' } | { state: 'ok'; text: string; warn?: string } | { state: 'error'; text: string };

async function post(url: string, method: 'POST' | 'DELETE', body?: unknown) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || 'Could not save.');
  return d;
}

function Editable({ a, reload }: { a: Access; reload: () => void }) {
  const { toast } = useToast();
  const [d, setD] = useState<Draft>(() => draftFrom(a));
  const [conn, setConn] = useState<Conn>({ state: 'idle' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentPw, setCurrentPw] = useState('');
  const [sess, setSess] = useState<Record<string, string>>(a.form?.sessions ?? {});
  useEffect(() => setD(draftFrom(a)), [a]);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));

  const hasPassword = a.methods.includes('password');
  const ssoActive = a.methods.includes('oidc');
  const fixedPublic = !!a.envPublicUrl;
  const redirectUri = `${d.publicUrl.replace(/\/+$/, '')}/api/auth/oidc/callback`;
  // Turning SSO off: with a password left, prove it; without, it ends protection (test sign-in).
  const disablingSso = ssoActive && !d.enabled;

  const testConnection = async () => {
    setConn({ state: 'testing' });
    try {
      const r = await post('/api/web-auth/oidc/discover', 'POST', { issuer: d.issuer, ...(currentPw ? { currentPassword: currentPw } : {}) });
      const warn = !r.pkceS256 ? 'The provider does not announce PKCE S256.' : !r.algSupported ? 'The provider does not announce RS256 ID tokens.' : !r.endSession ? 'No end-session endpoint: signing out will not sign out of the provider.' : undefined;
      setConn({ state: 'ok', text: `Reached ${r.issuer}: ${r.keys} signing key${r.keys === 1 ? '' : 's'}.`, warn });
    } catch (e) {
      setConn({ state: 'error', text: e instanceof Error ? e.message : String(e) });
    }
  };

  const methodsAfter = (): Method[] => [...(hasPassword ? (['password'] as Method[]) : []), ...(d.enabled ? (['oidc'] as Method[]) : [])];

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { methods: methodsAfter(), sessions: sess };
      if (d.enabled) {
        body.oidc = {
          issuer: d.issuer,
          clientId: d.clientId,
          clientSecret: d.clientSecret,
          publicUrl: d.publicUrl,
          authz: d.authz,
          allowedGroups: list(d.groups),
          allowedRoles: list(d.roles),
          groupsClaim: d.groupsClaim,
          rolesClaim: d.rolesClaim,
          scopes: d.scopes,
          buttonLabel: d.buttonLabel,
          autoRedirect: d.autoRedirect && !hasPassword,
          idpLogout: d.idpLogout,
        };
      }
      if (hasPassword && currentPw) body.currentPassword = currentPw;
      const r = await post('/api/web-auth/config', 'POST', body);
      if (r.staged) toast('Saved. Finish with a test sign-in to make it active.', 'info');
      else toast('Web access saved', 'success');
      setCurrentPw('');
      reload();
      window.dispatchEvent(new Event(WEB_AUTH_CHANGED));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const discard = async () => {
    try {
      await post('/api/web-auth/config', 'DELETE');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    reload();
  };

  const ssoValid =
    !d.enabled ||
    (d.issuer.trim() !== '' && d.clientId.trim() !== '' && (d.clientSecret !== '' || a.form?.oidc?.clientSecretSet) && d.publicUrl.trim() !== '' && d.publicUrlConfirmed && (d.authz === 'idp' || list(d.groups).length + list(d.roles).length > 0));
  const canSave = !busy && ssoValid && (!disablingSso || !hasPassword || currentPw.length > 0);
  // Step-up: security changes need the current password or a fresh SSO sign-in (5 min).
  const protectedNow = a.methods.length > 0;
  const fresh = !!a.caller && a.caller.stepUpUntil > Date.now();
  const confirmSso = protectedNow && !hasPassword && ssoActive && a.caller?.method === 'oidc' && !fresh;

  return (
    <div className="space-y-3">
      {/* Status */}
      <div className={`rounded-xl border p-3.5 ${a.methods.length ? 'border-emerald-500/25 bg-emerald-500/[0.07]' : 'border-amber-500/25 bg-amber-500/[0.06]'}`}>
        <div className="text-sm font-semibold">{methodText(a.methods)}</div>
        <p className="mt-1 text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">
          {a.caller?.method === 'oidc' && a.caller.user ? `Signed in as ${a.caller.user}. ` : ''}
          {a.methods.length === 0
            ? 'Set a password or single sign-on below. You can also set them in the container configuration instead.'
            : 'Set here and stored in web-auth.json. If you lock yourself out, delete that file (see “Web access” in the README). Everyone who can sign in can change these settings.'}
        </p>
        {a.warnings.map((w) => (
          <p key={w} className="mt-2 text-xs leading-relaxed text-[color:var(--signal-warning)]">
            {w}
          </p>
        ))}
      </div>

      {a.staged && (
        <div role="status" className="space-y-2.5 rounded-xl border border-[color:var(--accent)]/50 bg-[color:var(--accent)]/10 p-3.5">
          <div className="text-sm font-semibold">One step left: test sign-in</div>
          <p className="text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">
            The change ({methodText(a.staged.methods)}) takes effect only after you sign in successfully{' '}
            {a.staged.via === 'staged' ? 'through the new single sign-on settings' : 'through single sign-on'} with an account they allow. Until then nothing changes. Expires at{' '}
            {new Date(a.staged.expires).toLocaleTimeString()}.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => goToIdp('/api/web-auth/config/test', { id: a.staged!.id }).catch((e) => setError(e instanceof Error ? e.message : String(e)))}
              className="pbtn pbtn--solid px-4 py-2 text-sm"
            >
              Test sign-in
            </button>
            <button onClick={discard} className="pbtn pbtn--ghost px-4 py-2 text-sm">
              Discard change
            </button>
          </div>
        </div>
      )}

      <Block title="Password">
        <WebPassword
          enabled={hasPassword}
          ssoOn={ssoActive}
          minLength={a.minLength}
          sessionNote={a.sessions ? `up to ${a.sessions.password.max} (${a.sessions.password.idle} without use)` : 'a while'}
          onChanged={() => reload()}
        />
      </Block>

      <Block
        title="Single sign-on (OpenID Connect)"
        aside={
          <label className="flex items-center gap-2 text-[0.8125rem]">
            <input type="checkbox" className="h-4 w-4 accent-[color:var(--accent)]" checked={d.enabled} onChange={(e) => set('enabled', e.target.checked)} />
            Use
          </label>
        }
      >
        {!d.enabled && !disablingSso && (
          <p className="text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">
            Sign in through Keycloak or another OpenID Connect provider. The README section “Single sign-on (Keycloak)” walks through the client setup.
          </p>
        )}
        {disablingSso && (
          <div className="space-y-2.5">
            <p className="text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">
              {hasPassword
                ? 'Single sign-on will be turned off and only the password will work. Enter the password to confirm.'
                : 'Without a password this turns web access protection off. You confirm it with a single sign-on test sign-in.'}
            </p>

          </div>
        )}
        {d.enabled && (
          <div className="space-y-4">
            <fieldset className="space-y-3">
              <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-[color:var(--text-hint)]">Identity provider</legend>
              <Field
                label="Issuer URL"
                htmlFor="oidc-issuer"
                help={
                  <>
                    Keycloak: <span className="font-mono">https://&lt;keycloak-host&gt;/realms/&lt;realm&gt;</span> (Realm settings → General → Endpoints → OpenID Endpoint
                    Configuration, without the <span className="font-mono">/.well-known/…</span> part).
                  </>
                }
              >
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input id="oidc-issuer" className={input} value={d.issuer} onChange={(e) => set('issuer', e.target.value)} placeholder="https://sso.example.com/realms/home" spellCheck={false} autoCapitalize="none" />
                  <button type="button" onClick={testConnection} disabled={!d.issuer || conn.state === 'testing'} className="pbtn shrink-0 bg-[color:var(--panel-2)] px-3 py-2 text-sm hover:bg-[color:var(--background-strong)]">
                    {conn.state === 'testing' ? 'Testing…' : 'Test connection'}
                  </button>
                </div>
              </Field>
              {conn.state === 'ok' && (
                <p className="text-xs leading-relaxed text-[color:var(--signal-success)]">
                  {conn.text}
                  {conn.warn && <span className="block text-[color:var(--signal-warning)]">{conn.warn}</span>}
                </p>
              )}
              {conn.state === 'error' && <p className="text-xs leading-relaxed text-[color:var(--signal-danger)]">{conn.text}</p>}
            </fieldset>

            <fieldset className="space-y-3">
              <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-[color:var(--text-hint)]">Client</legend>
              <Field label="Client ID" htmlFor="oidc-client" help="Keycloak: Clients → your client → Settings → Client ID.">
                <input id="oidc-client" className={input} value={d.clientId} onChange={(e) => set('clientId', e.target.value)} spellCheck={false} autoCapitalize="none" />
              </Field>
              <Field
                label="Client secret"
                help={
                  a.form?.oidc?.clientSecretSet
                    ? 'Stored. Leave empty to keep it (a new issuer or client ID needs the secret again). Keycloak: Clients → your client → Credentials.'
                    : 'Keycloak: Clients → your client → Credentials → Client secret (needs “Client authentication” on).'
                }
              >
                <PasswordField autoComplete="off" value={d.clientSecret} onChange={(e) => set('clientSecret', e.target.value)} placeholder={a.form?.oidc?.clientSecretSet ? '•••••••• (stored)' : ''} />
              </Field>
              <Field
                label="Public URL of this app"
                htmlFor="oidc-public"
                help={
                  fixedPublic ? (
                    'Set by PUBLIC_URL in the container configuration.'
                  ) : (
                    'The address you type into the browser to open this app. Behind a reverse proxy: the external https:// address.'
                  )
                }
              >
                <input
                  id="oidc-public"
                  className={input}
                  value={d.publicUrl}
                  disabled={fixedPublic}
                  onChange={(e) => {
                    set('publicUrl', e.target.value);
                    set('publicUrlConfirmed', false);
                  }}
                  spellCheck={false}
                  autoCapitalize="none"
                />
              </Field>
              {!fixedPublic && (
                <Check checked={d.publicUrlConfirmed} onChange={(v) => set('publicUrlConfirmed', v)}>
                  This is the address I use to open the app.
                </Check>
              )}
              <div className="rounded-lg bg-[color:var(--background-lowered)] px-3 py-2 text-xs leading-relaxed">
                <span className="text-[color:var(--muted)]">Add this to Keycloak → Clients → your client → Valid redirect URIs:</span>
                <span className="mt-1 block break-all font-mono">{redirectUri}</span>
                <span className="mt-1.5 block text-[color:var(--muted)]">and this to Valid post logout redirect URIs:</span>
                <span className="mt-1 block break-all font-mono">{d.publicUrl.replace(/\/+$/, '')}/login</span>
              </div>
            </fieldset>

            <fieldset className="space-y-3">
              <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-[color:var(--text-hint)]">Who gets in</legend>
              <label className="flex items-start gap-2.5 text-[0.8125rem] leading-relaxed">
                <input type="radio" name="authz" className="mt-0.5 h-4 w-4 accent-[color:var(--accent)]" checked={d.authz === 'idp'} onChange={() => set('authz', 'idp')} />
                <span>
                  <span className="font-medium">Keycloak decides.</span>{' '}
                  <span className="text-[color:var(--muted)]">
                    Everyone Keycloak lets sign in to this client gets in. Keycloak lets every realm user in unless you add the “deny non-members” flow from the README.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2.5 text-[0.8125rem] leading-relaxed">
                <input type="radio" name="authz" className="mt-0.5 h-4 w-4 accent-[color:var(--accent)]" checked={d.authz === 'claims'} onChange={() => set('authz', 'claims')} />
                <span>
                  <span className="font-medium">The app checks groups or roles.</span>{' '}
                  <span className="text-[color:var(--muted)]">Only members of the groups or holders of the roles below get in, re-checked every few minutes.</span>
                </span>
              </label>
              <Field
                label={d.authz === 'idp' ? 'Allowed groups (optional, extra safety)' : 'Allowed groups'}
                htmlFor="oidc-groups"
                help="Comma-separated, e.g. backup-admins. A leading “/” (Keycloak full path) does not matter. Needs a “Group Membership” mapper with “Add to ID token” on."
              >
                <input id="oidc-groups" className={input} value={d.groups} onChange={(e) => set('groups', e.target.value)} spellCheck={false} autoCapitalize="none" />
              </Field>
              <Field
                label={d.authz === 'idp' ? 'Allowed roles (optional)' : 'Allowed roles'}
                htmlFor="oidc-roles"
                help="Comma-separated realm or client roles. Needs the role mappers with “Add to ID token” on."
              >
                <input id="oidc-roles" className={input} value={d.roles} onChange={(e) => set('roles', e.target.value)} spellCheck={false} autoCapitalize="none" />
              </Field>
            </fieldset>

            <fieldset className="space-y-3">
              <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-[color:var(--text-hint)]">Sign-in page</legend>
              <Field label="Button label" htmlFor="oidc-label">
                <input id="oidc-label" className={input} value={d.buttonLabel} onChange={(e) => set('buttonLabel', e.target.value)} placeholder="Sign in with single sign-on" maxLength={60} />
              </Field>
              <Check checked={d.autoRedirect && !hasPassword} onChange={(v) => set('autoRedirect', v)} disabled={hasPassword}>
                Go straight to the identity provider (only without a password).
              </Check>
              <Check checked={d.idpLogout} onChange={(v) => set('idpLogout', v)}>
                Signing out also signs out of the identity provider.
              </Check>
            </fieldset>

            <details className="group">
              <summary className="cursor-pointer text-[0.8125rem] text-[color:var(--muted)] hover:text-[color:var(--text)]">Advanced</summary>
              <div className="mt-3 space-y-3">
                <Field label="Groups claim" htmlFor="oidc-gc" help="Default: groups">
                  <input id="oidc-gc" className={input} value={d.groupsClaim} onChange={(e) => set('groupsClaim', e.target.value)} placeholder="groups" spellCheck={false} />
                </Field>
                <Field label="Roles claims" htmlFor="oidc-rc" help="Comma-separated claim paths. Default: realm_access.roles and resource_access.<client ID>.roles">
                  <input id="oidc-rc" className={input} value={d.rolesClaim} onChange={(e) => set('rolesClaim', e.target.value)} placeholder="realm_access.roles" spellCheck={false} />
                </Field>
                <Field label="Scopes" htmlFor="oidc-sc" help="Default: openid profile email">
                  <input id="oidc-sc" className={input} value={d.scopes} onChange={(e) => set('scopes', e.target.value)} placeholder="openid profile email" spellCheck={false} />
                </Field>
              </div>
            </details>
          </div>
        )}
      </Block>

      <Block title="Sessions">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(
            [
              ['WEB_SESSION_PASSWORD_IDLE', 'Password: sign out after no use for', '24h'],
              ['WEB_SESSION_PASSWORD_MAX', 'Password: sign out after at most', '7d'],
              ['WEB_SESSION_SSO_IDLE', 'Single sign-on: no use for', '1h'],
              ['WEB_SESSION_SSO_MAX', 'Single sign-on: at most', '12h'],
              ['WEB_SESSION_SSO_RECHECK', 'Single sign-on: re-check access every', '5m'],
            ] as const
          ).map(([k, label, dflt]) => (
            <Field key={k} label={label} htmlFor={k}>
              <input
                id={k}
                className={input}
                value={a.envFixed.includes(k) ? '' : (sess[k] ?? '')}
                placeholder={a.envFixed.includes(k) ? 'set by the container configuration' : dflt}
                disabled={a.envFixed.includes(k)}
                onChange={(e) => setSess((s) => ({ ...s, [k]: e.target.value }))}
                spellCheck={false}
              />
            </Field>
          ))}
        </div>
        <p className="text-xs leading-relaxed text-[color:var(--text-hint)]">Durations like 30m, 12h or 7d. At least 5m without use, at most 30d in total. Empty: the default.</p>
      </Block>

      {protectedNow && hasPassword && (
        <Field label="Current password" help="Needed to save changes to sign-in methods, single sign-on or sessions (not for the button label).">
          <PasswordField autoComplete="current-password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} />
        </Field>
      )}
      {confirmSso && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[color:var(--border)] p-3 text-[0.8125rem] text-[color:var(--muted)]">
          <span className="flex-1">To change web access, confirm it is you with a fresh sign-in (valid for 5 minutes).</span>
          <button
            onClick={() => goToIdp('/api/web-auth/reauth').catch((e) => setError(e instanceof Error ? e.message : String(e)))}
            className="pbtn bg-[color:var(--panel-2)] px-3 py-2 text-sm hover:bg-[color:var(--background-strong)]"
          >
            Confirm with single sign-on
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[0.8125rem] text-red-200">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {d.enabled && (!ssoActive || a.staged) && <span className="mr-auto text-xs text-[color:var(--muted)]">Saving asks for a test sign-in before anything changes.</span>}
        <button onClick={save} disabled={!canSave} className="pbtn pbtn--solid px-4 py-2 text-sm">
          {busy ? 'Saving…' : 'Save web access'}
        </button>
      </div>
    </div>
  );
}

/* ---------------- container ---------------- */

export default function WebAccess() {
  const [a, setA] = useState<Access | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch('/api/web-auth/access', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: Access) => {
        setA(d);
        setLoadError(false);
      })
      .catch(() => setLoadError(true));
  }, []);
  useEffect(load, [load]);

  // Result of a test sign-in (?webAccess=<code>), shown once; the URL is cleaned.
  useEffect(() => {
    const u = new URL(window.location.href);
    const code = u.searchParams.get('webAccess');
    if (!code) return;
    if (RESULTS[code]) setResult(code);
    u.searchParams.delete('webAccess');
    window.history.replaceState(null, '', u.pathname + u.search + u.hash);
  }, []);

  if (loadError) return <p className="text-sm text-[color:var(--signal-danger)]">Could not load the web access settings.</p>;
  if (!a) return <p className="animate-pulse text-sm text-[color:var(--muted)]">Loading…</p>;
  const r = result ? RESULTS[result] : null;

  return (
    <div className="space-y-3">
      {r && (
        <div role="status" className={`rounded-lg border px-3 py-2.5 text-[0.8125rem] leading-relaxed ${r.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-100' : 'border-red-500/40 bg-red-500/10 text-red-200'}`}>
          {r.text}
        </div>
      )}
      {a.managedByEnv ? <ReadOnly a={a} /> : <Editable a={a} reload={load} />}
    </div>
  );
}
