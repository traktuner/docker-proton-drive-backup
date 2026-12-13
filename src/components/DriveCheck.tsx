'use client';

import { useCallback, useEffect, useState, type RefObject } from 'react';
import Modal from './Modal';
import { useToast } from './Toast';
import { formatBytes, formatDuration } from '@/lib/format';

type Level = 'quick' | 'full';

interface CheckResult {
  level: Level;
  at: number;
  ms: number;
  requests: number;
  checkedNodes: number;
  total?: number;
  samples: Record<string, string[]>;
  messages: string[];
  ok: boolean;
  cancelled?: boolean;
  changed?: boolean;
  resumed?: number;
}
export interface CheckProgress {
  setId: string;
  level: Level;
  startedAt: number;
  checked: number;
  total: number;
  rate: number | null;
  etaSec: number | null;
  paused: 'backup' | 'proton' | null;
  waiting: boolean;
  resumed: number;
}
interface Estimate {
  items: number;
  bytes: number;
  quickBytes?: number;
  quickSec: number;
  fullSec: number;
  confirmAbove: number;
}
interface State {
  progress: CheckProgress | null;
  other: { name: string | null } | null;
  last: CheckResult | null;
  estimate: Estimate | null;
}

/** One line for a running check, shared by the dialog and the set's row. */
export function checkProgressLine(p: CheckProgress): string {
  const parts = [`${p.level === 'full' ? 'Full' : 'Quick'} check on Drive`, `${p.checked.toLocaleString('en')} of ${p.total.toLocaleString('en')} items`];
  if (p.waiting) parts.push('interrupted, continues automatically');
  else if (p.paused === 'backup') parts.push('paused while a backup or restore runs');
  else if (p.paused === 'proton') parts.push('paused: Proton asked to slow down');
  else {
    if (p.rate) parts.push(`${p.rate < 10 ? p.rate.toFixed(1) : Math.round(p.rate)} items/s`);
    if (p.etaSec) parts.push(`about ${formatDuration(p.etaSec)} left`);
  }
  return parts.join(' · ');
}

/**
 * "Check on Drive" for a file-mode set: Quick (structure, signatures, metadata,
 * the first block of every file), Full (every byte), or the classic test restore
 * of 20 random files. Read-only. The check is a background job on the server:
 * closing this dialog or the browser does not stop it, and it continues after a
 * restart. It pauses while any set runs or restores.
 */
export default function DriveCheck({
  setId,
  name,
  onClose,
  onTestRestore,
  returnFocus,
}: {
  setId: string;
  name: string;
  onClose: () => void;
  onTestRestore: () => void;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const { toast } = useToast();
  const [open, setOpen] = useState(true);
  const [state, setState] = useState<State | null>(null);
  const [confirm, setConfirm] = useState<Level | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const d = await fetch(`/api/backup-sets/${setId}/drive-check`)
      .then((r) => r.json())
      .catch(() => null);
    if (d && !d.error) setState(d);
  }, [setId]);
  useEffect(() => {
    void load();
  }, [load]);
  const otherBusy = !!state?.other;
  useEffect(() => {
    // Also while another set is being checked: Start becomes possible when that check ends.
    if (!state?.progress && !otherBusy) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 2000);
    return () => clearInterval(t);
  }, [state?.progress, otherBusy, load]);
  useEffect(() => {
    if (!open) {
      const t = setTimeout(onClose, 250);
      return () => clearTimeout(t);
    }
  }, [open, onClose]);

  const est = state?.estimate;
  const secs = (level: Level) => (est ? (level === 'full' ? est.fullSec : est.quickSec) : 0);
  // Quick downloads the first block (up to 4 MiB) of every file: for small files that is nearly all of them.
  const dl = (level: Level) => (est ? (level === 'full' ? est.bytes : (est.quickBytes ?? 0)) : 0);
  const start = async (level: Level, confirmed = false) => {
    if (!confirmed && est && est.items > est.confirmAbove) return setConfirm(level);
    setConfirm(null);
    setBusy(true);
    const r = await fetch(`/api/backup-sets/${setId}/drive-check?level=${level}`, { method: 'POST' });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) return toast(d.error || 'Could not start the check', 'error');
    toast(d.resumed ? `The check of “${name}” continues` : `Check of “${name}” started. It runs in the background.`, 'info');
    void load();
  };
  const stop = async () => {
    setBusy(true);
    await fetch(`/api/backup-sets/${setId}/drive-check`, { method: 'DELETE' });
    setBusy(false);
    void load();
  };

  const p = state?.progress;
  const last = state?.last;
  const about = (level: Level) =>
    est ? `About ${formatDuration(secs(level))} for ${est.items.toLocaleString('en')} items${dl(level) ? ` (${formatBytes(dl(level))} to download)` : ''}.` : '';
  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      id={`check-${setId}`}
      title={`Check “${name}” on Drive`}
      width="max-w-xl"
      returnFocus={returnFocus}
      footer={
        <button onClick={() => setOpen(false)} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
          Close
        </button>
      }
    >
      <div className="space-y-4 text-sm">
        {p ? (
          <div className="space-y-2" role="status" aria-live="polite">
            <p className="tnum">{checkProgressLine(p)}</p>
            <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-[color:var(--panel-2)]">
              <div
                className="h-full rounded-full bg-[color:var(--accent)]"
                style={{
                  width: `${Math.min(100, (p.checked / Math.max(1, p.total)) * 100)}%`,
                  opacity: p.paused || p.waiting ? 0.5 : 1,
                }}
              />
            </div>
            <p className="text-[0.8125rem] text-[color:var(--muted)]">
              The check runs on the server: you can close this window or the browser. It pauses while a backup or restore runs, and after a restart it continues where it stopped.
            </p>
            <div className="flex gap-2">
              {p.waiting && (
                <button onClick={() => start(p.level, true)} disabled={busy} className="pbtn pbtn--solid px-3 py-1.5 text-[0.8125rem]">
                  Continue now
                </button>
              )}
              <button onClick={stop} disabled={busy} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]" style={{ color: 'var(--signal-danger)' }}>
                Stop check
              </button>
            </div>
          </div>
        ) : confirm && est ? (
          <div className="space-y-3 rounded-lg border p-3" style={{ borderColor: 'var(--signal-warning)' }} role="alertdialog" aria-labelledby={`check-confirm-${setId}`}>
            <p id={`check-confirm-${setId}`} className="font-medium">
              This {confirm === 'full' ? 'full' : 'quick'} check takes about {formatDuration(secs(confirm))}.
            </p>
            <p className="text-[0.8125rem] text-[color:var(--muted)]">
              “{name}” has {est.items.toLocaleString('en')} items
              {dl(confirm) ? ` (${formatBytes(dl(confirm))} to download)` : ''}. The check runs in the background, pauses while backups run, continues after a
              restart, and you can stop it at any time. Only one set is checked at a time.
            </p>
            <div className="flex gap-2">
              <button onClick={() => start(confirm, true)} disabled={busy} className="pbtn pbtn--solid px-3 py-1.5 text-[0.8125rem]">
                Start the {confirm === 'full' ? 'full' : 'quick'} check
              </button>
              <button onClick={() => setConfirm(null)} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]">
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {state?.other && (
              <p className="text-[0.8125rem]" style={{ color: 'var(--signal-warning)' }}>
                {state.other.name ? `“${state.other.name}”` : 'Another set'} is being checked. Start this one when that check finishes or after you stop it.
              </p>
            )}
            <div className="rounded-lg border border-[color:var(--border)] p-3">
              <p className="font-medium">Quick check</p>
              <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">
                Compares every file on Drive with the backup record, checks signatures and metadata, and reads the first block of each file. {about('quick')}
              </p>
              <button onClick={() => start('quick')} disabled={!state || !!state.other || busy} className="pbtn pbtn--solid mt-2 px-3 py-1.5 text-[0.8125rem]">
                Quick check
              </button>
            </div>
            <div className="rounded-lg border border-[color:var(--border)] p-3">
              <p className="font-medium">Full check</p>
              <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">The same, and downloads and verifies every byte. {about('full')}</p>
              <button onClick={() => start('full')} disabled={!state || !!state.other || busy} className="pbtn pbtn--ghost mt-2 px-3 py-1.5 text-[0.8125rem]">
                Full check
              </button>
            </div>
            <div className="rounded-lg border border-[color:var(--border)] p-3">
              <p className="font-medium">Test restore</p>
              <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">Downloads 20 random files and compares them byte for byte with the files on your disk.</p>
              <button
                onClick={() => {
                  onTestRestore();
                  setOpen(false);
                }}
                className="pbtn pbtn--ghost mt-2 px-3 py-1.5 text-[0.8125rem]"
              >
                Test restore
              </button>
            </div>
          </div>
        )}
        {last && <LastResult last={last} />}
      </div>
    </Modal>
  );
}

function LastResult({ last }: { last: CheckResult }) {
  const examples = Object.entries(last.samples).filter(([k, v]) => k !== 'extra' && v.length);
  return (
    <div
      className="rounded-lg border p-3"
      style={{
        borderColor: last.ok ? 'var(--signal-success)' : last.cancelled || last.changed ? 'var(--border)' : 'var(--signal-danger)',
      }}
    >
      <p className="font-medium">
        Last {last.level === 'full' ? 'full' : 'quick'} check · {new Date(last.at).toLocaleString()}
        {last.cancelled ? ' · stopped' : ''}
      </p>
      {last.ok && !last.messages.length ? (
        <p className="mt-1 text-[color:var(--muted)]">Everything matches the backup record ({last.checkedNodes.toLocaleString('en')} items).</p>
      ) : null}
      <ul className="mt-1 space-y-1">
        {last.messages.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
      {examples.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-[0.8125rem] text-[color:var(--muted)]">Examples</summary>
          <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto font-mono text-xs text-[color:var(--muted)]">
            {examples.flatMap(([k, v]) =>
              v.map((x) => (
                <li key={`${k}:${x}`} className="break-all">
                  {x}
                </li>
              )),
            )}
          </ul>
        </details>
      )}
      <p className="mt-1 text-xs text-[color:var(--muted)]">
        {formatDuration(last.ms / 1000)} of checking · {last.requests.toLocaleString('en')} Proton requests
        {last.resumed ? ` · continued after ${last.resumed === 1 ? 'a restart' : `${last.resumed} interruptions`}` : ''}
      </p>
    </div>
  );
}
