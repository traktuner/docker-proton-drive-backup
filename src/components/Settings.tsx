'use client';

import type { UploadConfig } from '@/server/upload-config';
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatBytes } from '@/lib/format';
import WebPassword from './WebPassword';
import { TEXT_SIZES, TEXT_SIZE_KEY, DEFAULT_TEXT_SIZE, applyTextSize, type TextSize } from '@/lib/text-size';

interface Info {
  app: string;
  imageTag: string;
  build: string;
  sdk: { version: string; tag: string; commit: string; crypto: string; appVersionHeader: string };
  tz: string;
  localRoot: string;
  dataDir: string;
  account: { email: string | null; displayName: string | null };
  quota: { maxSpace: number; usedSpace: number; driveUsed: number } | null;
  productUsed: Record<string, number>;
  uploads: UploadsCfg;
  mirrorSafety: MirrorSafetyCfg;
}
type UploadsCfg = UploadConfig;
interface MirrorSafetyCfg {
  /** Percentage gate only; missing sources and upload failures always block deletion. */
  enabled: boolean;
  /** Fraction in the range 0.01-0.99. */
  deleteSafetyPct: number;
}
interface Updates {
  sdk: { current: string; notices: { kind: string; message: string }[] };
  container: { current: string; latest: string | null; updateAvailable: boolean; releaseUrl?: string | null };
}


function Gear() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1 text-sm">
      <span className="text-[color:var(--muted)]">{label}</span>
      <span className="clip text-right" title={typeof children === 'string' ? children : undefined}>
        {children}
      </span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-t border-white/[0.07] px-5 py-4 first:border-t-0">
      <h3 className="mb-2 text-[0.8125rem] font-semibold uppercase tracking-wide text-[color:var(--muted)]">{title}</h3>
      {children}
    </div>
  );
}

/** Settings → System → Versioned backups (§12.7). */
function VersionedSystem() {
  const [v, setV] = useState<{ engine: string; sets: number; cacheBytes: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => {
    fetch('/api/settings/versioned')
      .then((r) => r.json())
      .then(setV)
      .catch(() => {});
  }, []);
  useEffect(load, [load]);
  if (!v || v.sets === 0) return null;
  return (
    <Section title="Versioned backups">
      <Row label="Local cache">{formatBytes(v.cacheBytes)}</Row>
      <Row label="Backup engine">
        <span className="font-mono">{v.engine}</span>
      </Row>
      <button
        onClick={async () => {
          setBusy(true);
          setMsg(null);
          const r = await fetch('/api/settings/versioned', { method: 'DELETE' });
          const d = await r.json().catch(() => ({}));
          setMsg(r.ok ? 'Cleared. The next run rebuilds it.' : d.error || 'Could not clear the cache.');
          setBusy(false);
          load();
        }}
        disabled={busy}
        className="pbtn pbtn--ghost mt-2 px-3 py-1.5 text-[0.8125rem] text-[color:var(--muted)] hover:text-[color:var(--text)]"
      >
        {busy ? 'Clearing…' : 'Clear cache'}
      </button>
      <p className="mt-1 text-xs text-[color:var(--muted)]">{msg ?? 'The next run rebuilds the cache from Drive. Nothing is lost.'}</p>
    </Section>
  );
}

const TABS = [
  { id: 'backup', label: 'Backup', hint: 'Uploads, Mirror safety' },
  { id: 'display', label: 'Display', hint: 'Text size' },
  { id: 'account', label: 'Account', hint: 'Sign-in, storage' },
  { id: 'security', label: 'Security', hint: 'Web password' },
  { id: 'system', label: 'System', hint: 'Updates, paths, about' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export default function Settings() {
  const [textSize, setTextSize] = useState<TextSize>(DEFAULT_TEXT_SIZE);
  useEffect(() => {
    const v = document.documentElement.dataset.textSize as TextSize | undefined;
    if (v && TEXT_SIZES.some((t) => t.id === v)) setTextSize(v);
  }, []);
  const chooseTextSize = (id: TextSize) => {
    setTextSize(id);
    applyTextSize(id);
    try {
      localStorage.setItem(TEXT_SIZE_KEY, id);
    } catch {
      /* private mode: applies for this visit only */
    }
  };
  const [tab, setTab] = useState<TabId>('backup');
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [info, setInfo] = useState<Info | null>(null);
  const [updates, setUpdates] = useState<Updates | null>(null);
  const [checking, setChecking] = useState(false);
  const [uploads, setUploads] = useState<UploadsCfg | null>(null);
  const [mirrorSafety, setMirrorSafety] = useState<MirrorSafetyCfg | null>(null);
  const [mirrorSafetyError, setMirrorSafetyError] = useState<string | null>(null);

  const saveUploads = (patch: Partial<UploadsCfg>) => {
    setUploads((u) => (u ? { ...u, ...patch } : u));
    fetch('/api/settings/uploads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
      .then((r) => r.json())
      .then(setUploads)
      .catch(() => {});
  };

  const saveMirrorSafety = (patch: Partial<MirrorSafetyCfg>) => {
    if (!mirrorSafety) return;
    setMirrorSafety({ ...mirrorSafety, ...patch });
    setMirrorSafetyError(null);
    fetch('/api/settings/mirror-safety', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'Could not save Mirror safety settings.');
        return body as MirrorSafetyCfg;
      })
      .then(setMirrorSafety)
      .catch((error) => {
        setMirrorSafetyError(error instanceof Error ? error.message : 'Could not save Mirror safety settings.');
        // Re-read the last persisted value. This also correctly rolls back an
        // unsaved number-field edit, whose optimistic state is already rendered.
        fetch('/api/settings/mirror-safety')
          .then((response) => response.json())
          .then(setMirrorSafety)
          .catch(() => {});
      });
  };

  useEffect(() => setMounted(true), []);

  const loadSettings = useCallback(() => {
    fetch('/api/settings')
      .then((r) => r.json())
      .then((d) => {
        setInfo(d);
        setUploads(d.uploads);
        setMirrorSafety(d.mirrorSafety);
        setMirrorSafetyError(null);
      })
      .catch(() => {});
  }, []);
  // Prefetch on mount (the first open renders at full size), refresh on every open.
  useEffect(loadSettings, [loadSettings]);

  // Animate the exit (Proton dialog scale-out) before unmounting. We unmount on
  // the dialog's animationend (see onAnimationEnd below) rather than a fixed
  // timer: on slower mobile devices a 200ms timer can fire before the animation
  // is even applied, so the close looked instant. A longer timer is a fallback in
  // case animationend never fires.
  const finishClose = useCallback(() => {
    setOpen(false);
    setClosing(false);
  }, []);
  const requestClose = useCallback(() => {
    setClosing(true);
    setTimeout(finishClose, 400);
  }, [finishClose]);

  // Lock background scroll while the modal is open.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  const checkUpdates = useCallback(() => {
    setChecking(true);
    setUpdates(null);
    fetch('/api/settings/check-updates')
      .then((r) => r.json())
      .then(setUpdates)
      .catch(() => {})
      .finally(() => setChecking(false));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadSettings();
    checkUpdates();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && requestClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, loadSettings, checkUpdates, requestClose]);

  const logout = async () => {
    if (
      !window.confirm(
        'Log out of Proton Drive? A running backup stops (it resumes where it left off when you run it again), and scheduled backups wait until you sign in again.',
      )
    )
      return;
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/onboarding';
  };

  const products = info
    ? Object.entries(info.productUsed)
        .filter(([, v]) => v > 0)
        .sort(([, a], [, b]) => b - a)
    : [];

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        title="Settings"
        className="pbtn h-9 w-9 bg-[color:var(--panel-2)] text-[color:var(--muted)] hover:bg-[color:var(--background-strong)] hover:text-[color:var(--text)]"
      >
        <Gear />
      </button>

      {mounted &&
        open &&
        createPortal(
          <div
            className={`proton-modal ${closing ? 'proton-modal--out' : ''} fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto p-4 sm:items-center`}
            style={{ background: 'var(--backdrop-norm)', backdropFilter: 'blur(0.5rem)', WebkitBackdropFilter: 'blur(0.5rem)' }}
            onClick={requestClose}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="settings-title"
              className={`proton-dialog ${closing ? 'proton-dialog--out' : ''} my-auto flex h-[min(42rem,calc(100dvh-2rem))] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[color:var(--border)] bg-[color:var(--panel)] text-[color:var(--text)]`}
              style={{ boxShadow: 'var(--shadow-lifted)' }}
              onAnimationEnd={(e) => {
                // Matches both the normal scale-out and the reduce-motion fade-out.
                if (closing && e.animationName.endsWith('-out')) finishClose();
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-white/[0.07] px-5 py-4">
                <h2 id="settings-title" className="text-base font-semibold">Settings</h2>
                <button
                  onClick={requestClose}
                  aria-label="Close settings"
                  className="pbtn pbtn--ghost p-1.5 text-[color:var(--muted)] hover:text-[color:var(--text)]"
                >
                  ✕
                </button>
              </div>
              {/* Tabs: a row on phones, a side list from tablet width up. The dialog keeps
                  one height so switching tabs never makes it jump. */}
              <div className="flex min-h-0 flex-1 flex-col md:flex-row">
                <div
                  role="tablist"
                  aria-label="Settings sections"
                  aria-orientation="vertical"
                  className="flex shrink-0 gap-1 overflow-x-auto border-b border-white/[0.07] px-3 py-2 md:w-48 md:flex-col md:overflow-visible md:border-b-0 md:border-r md:py-3"
                  onKeyDown={(e) => {
                    const i = TABS.findIndex((t) => t.id === tab);
                    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
                    if (!step) return;
                    e.preventDefault();
                    const next = TABS[(i + step + TABS.length) % TABS.length].id;
                    setTab(next);
                    document.getElementById(`settings-tab-${next}`)?.focus();
                  }}
                >
                  {TABS.map((t) => (
                    <button
                      key={t.id}
                      id={`settings-tab-${t.id}`}
                      role="tab"
                      aria-selected={tab === t.id}
                      aria-controls="settings-panel"
                      tabIndex={tab === t.id ? 0 : -1}
                      onClick={() => setTab(t.id)}
                      className={`shrink-0 rounded-lg px-3 py-2 text-left text-sm font-medium transition ${
                        tab === t.id
                          ? 'bg-[color:var(--accent)]/15 text-[color:var(--text)]'
                          : 'text-[color:var(--muted)] hover:bg-[color:var(--interaction-default-hover)] hover:text-[color:var(--text)]'
                      }`}
                    >
                      {t.label}
                      <span className="hidden text-xs font-normal text-[color:var(--muted)] md:block">{t.hint}</span>
                    </button>
                  ))}
                </div>
                <div
                  id="settings-panel"
                  role="tabpanel"
                  aria-labelledby={`settings-tab-${tab}`}
                  className="settings-panel min-h-0 flex-1 overflow-y-auto overscroll-contain"
                >
                  {tab === 'backup' && (
                    <>
            {/* Uploads */}
            {uploads && (
              <Section title="Uploads">
                <div className="py-1">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-[color:var(--muted)]">Parallel uploads</span>
                    <span>
                      {uploads.concurrency} at once
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={5}
                    value={uploads.concurrency}
                    onChange={(e) => saveUploads({ concurrency: +e.target.value })}
                    className="prange mt-2 w-full"
                  />
                  <p className="mt-1 text-xs leading-relaxed text-[color:var(--muted)]">
                    How many files upload at the same time (at most 5 — the Proton SDK&apos;s own limit, which
                    also caps the data in flight at 40 MiB). Small files profit most from more. Takes effect
                    during a running backup.
                  </p>
                </div>

                <div className="mt-3 border-t border-white/[0.05] py-1 pt-3">
                  <div className="flex items-center justify-between gap-3 text-sm">
                    <span className="text-[color:var(--muted)]">Limit upload speed</span>
                    <div className="flex items-center gap-2">
                      {uploads.limitKBps > 0 && (
                        <>
                          <input
                            type="number"
                            min={50}
                            step={50}
                            value={uploads.limitKBps}
                            onChange={(e) => saveUploads({ limitKBps: Math.max(50, Math.round(+e.target.value) || 50) })}
                            className="w-24 rounded bg-white/[0.06] px-2 py-1 text-right text-sm tabular-nums outline-none focus:bg-white/[0.09]"
                            aria-label="Upload speed limit in KB/s"
                          />
                          <span className="text-[0.8125rem] text-[color:var(--muted)]">KB/s</span>
                        </>
                      )}
                      <input
                        type="checkbox"
                        className="h-4 w-4"
                        checked={uploads.limitKBps > 0}
                        onChange={(e) => saveUploads({ limitKBps: e.target.checked ? 1024 : 0 })}
                        aria-label="Enable upload speed limit"
                      />
                    </div>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[color:var(--muted)]">
                    Caps how fast backups read files for upload, shared by all parallel uploads. Only
                    backup traffic is limited, never the web UI. Changes apply within a second, also
                    during a running backup.
                  </p>
                </div>
              </Section>
            )}

            {/* Mirror deletion safety */}
            {mirrorSafety && (
              <Section title="Mirror safety">
                <div className="py-1">
                  <div className="flex items-center justify-between gap-3 text-sm">
                    <span className="text-[color:var(--muted)]">Prevent large deletions</span>
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      checked={mirrorSafety.enabled}
                      onChange={(e) => saveMirrorSafety({ enabled: e.target.checked })}
                      aria-label="Enable large Mirror deletion protection"
                    />
                  </div>

                  {mirrorSafety.enabled ? (
                    <div className="mt-2 flex items-center justify-between gap-3 text-sm">
                      <span className="text-[color:var(--muted)]">Maximum catalog deletion</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={1}
                          max={99}
                          step={1}
                          value={Math.round(mirrorSafety.deleteSafetyPct * 100)}
                          onChange={(e) => {
                            const percentage = Math.min(99, Math.max(1, Math.round(+e.target.value) || 1));
                            setMirrorSafety((current) =>
                              current ? { ...current, deleteSafetyPct: percentage / 100 } : current,
                            );
                          }}
                          onBlur={(e) => {
                            const percentage = Math.min(99, Math.max(1, Math.round(+e.target.value) || 1));
                            saveMirrorSafety({ deleteSafetyPct: percentage / 100 });
                          }}
                          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                          className="w-20 rounded bg-white/[0.06] px-2 py-1 text-right text-sm tabular-nums outline-none focus:bg-white/[0.09]"
                          aria-label="Maximum Mirror deletion percentage"
                        />
                        <span className="text-[0.8125rem] text-[color:var(--muted)]">%</span>
                      </div>
                    </div>
                  ) : (
                    <p className="mt-2 text-xs leading-relaxed text-amber-400/80">
                      The percentage guard is disabled. Intentional large Mirror deletions can proceed.
                    </p>
                  )}

                  <p className="mt-1 text-xs leading-relaxed text-[color:var(--muted)]">
                    A Mirror run skips deletion when more than this share of its catalog disappears. The default is
                    30%. Missing sources and failed uploads always block deletion. Changes apply to the next run and
                    its preview.
                  </p>
                  {mirrorSafetyError && (
                    <p className="mt-1 text-xs leading-relaxed text-[color:var(--signal-danger)]">
                      {mirrorSafetyError}
                    </p>
                  )}
                </div>
              </Section>
            )}

                    </>
                  )}
                  {tab === 'display' && (
                    <>
            {/* Display (accessibility) */}
            <Section title="Display">
              <div className="space-y-1.5">
                <span className="block text-sm">Text size</span>
                <div role="radiogroup" aria-label="Text size" className="grid grid-cols-4 gap-1.5">
                  {TEXT_SIZES.map((t) => (
                    <button
                      key={t.id}
                      role="radio"
                      aria-checked={textSize === t.id}
                      onClick={() => chooseTextSize(t.id)}
                      className={`rounded-lg border px-2 py-2 text-center text-[0.8125rem] font-medium transition ${
                        textSize === t.id
                          ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10 text-[color:var(--text)]'
                          : 'border-[color:var(--border)] text-[color:var(--muted)] hover:bg-[color:var(--panel-2)]'
                      }`}
                    >
                      <span aria-hidden className="block leading-none" style={{ fontSize: `${t.pct / 100}em` }}>
                        Aa
                      </span>
                      <span className="mt-1 block">{t.label}</span>
                    </button>
                  ))}
                </div>
                <p className="text-[0.8125rem] text-[color:var(--muted)]">Applies to this browser. Builds on your browser&apos;s own font size.</p>
              </div>
            </Section>

                    </>
                  )}
                  {tab === 'account' && (
                    <>
            {/* Account */}
            <Section title="Account">
              <Row label="Signed in as">
                {info?.account.email ?? <span className="text-[color:var(--muted)]">…</span>}
              </Row>
              <button onClick={logout} className="pbtn pbtn--danger mt-2 w-full px-4 py-2 text-sm">
                Log out
              </button>
            </Section>

            {/* Storage */}
            {info?.quota && (
              <Section title="Storage">
                <div className="mb-2 h-2 w-full overflow-hidden rounded-full bg-[color:var(--panel-2)]">
                  <div
                    className="h-full rounded-full bg-[color:var(--accent)]"
                    style={{ width: `${Math.min(100, (info.quota.usedSpace / info.quota.maxSpace) * 100)}%` }}
                  />
                </div>
                <Row label="Total used">
                  {formatBytes(info.quota.usedSpace, 'precise')} / {formatBytes(info.quota.maxSpace, 'precise')}
                </Row>
                {products.map(([k, v]) => (
                  <Row key={k} label={k}>
                    {formatBytes(v, 'precise')}
                  </Row>
                ))}
              </Section>
            )}

                    </>
                  )}
                  {tab === 'security' && (
                    <Section title="Web password">
                      <WebPassword />
                    </Section>
                  )}
                  {tab === 'system' && (
                    <>
            <VersionedSystem />
            {/* Updates */}
            <Section title="Updates">
              <Row label="Proton Drive SDK">
                <span className="font-mono" title={info ? `${info.sdk.tag} @ ${info.sdk.commit.slice(0, 12)} · crypto ${info.sdk.crypto}` : ''}>
                  {info?.sdk.version ?? '…'}
                </span>
              </Row>
              {updates?.sdk.notices.map((n) => (
                <p key={n.message} className={`text-xs ${n.kind === 'required' ? 'text-red-300' : 'text-amber-300'}`}>
                  {n.message} Update the container image.
                </p>
              ))}
              <Row label="Container image">
                {!updates ? (
                  <span className="text-[color:var(--muted)]">{checking ? 'checking…' : '-'}</span>
                ) : updates.container.updateAvailable ? (
                  <span className="text-amber-300">
                    update available - {updates.container.latest}
                    {updates.container.releaseUrl && (
                      <>
                        {' · '}
                        <a href={updates.container.releaseUrl} target="_blank" rel="noreferrer" className="underline">
                          what&apos;s new
                        </a>
                      </>
                    )}
                  </span>
                ) : updates.container.latest ? (
                  <span className="text-emerald-300">{updates.container.current} · up to date</span>
                ) : (
                  <span className="text-[color:var(--muted)]">{updates.container.current}</span>
                )}
              </Row>
              <button
                onClick={checkUpdates}
                disabled={checking}
                className="pbtn pbtn--ghost mt-2 px-3 py-1.5 text-[0.8125rem] text-[color:var(--muted)] hover:text-[color:var(--text)]"
              >
                {checking ? 'Checking…' : 'Check again'}
              </button>
            </Section>

            {/* Environment */}
            <Section title="Environment">
              <Row label="Timezone">{info?.tz ?? '-'}</Row>
              <Row label="Sources mount">{info?.localRoot ?? '-'}</Row>
              <Row label="Data dir">{info?.dataDir ?? '-'}</Row>
            </Section>

            {/* About — versions live in the Updates section above to avoid duplication. */}
            <Section title="About">
              <div className="flex gap-3 text-[0.8125rem]">
                <a
                  href="https://github.com/traktuner/docker-proton-drive-backup"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[color:var(--accent-2)] hover:underline"
                >
                  GitHub repo
                </a>
                <a
                  href="https://github.com/ProtonDriveApps/sdk"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[color:var(--accent-2)] hover:underline"
                >
                  Proton Drive SDK
                </a>
              </div>
            </Section>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
