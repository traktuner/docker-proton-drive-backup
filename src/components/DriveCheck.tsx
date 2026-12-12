'use client';

import { useCallback, useEffect, useState, type RefObject } from 'react';
import Modal from './Modal';
import { useToast } from './Toast';

interface CheckResult {
  level: 'quick' | 'full';
  at: number;
  ms: number;
  requests: number;
  checkedNodes: number;
  samples: Record<string, string[]>;
  messages: string[];
  ok: boolean;
  cancelled?: boolean;
}
interface State {
  running: { level: string; startedAt: number; progress: { loadedNodes: number; checkedNodes: number; allNodesLoaded: boolean } } | null;
  busy: boolean;
  last: CheckResult | null;
}

/**
 * "Check on Drive" for a file-mode set: Quick (structure, signatures, metadata,
 * the first block of every file), Full (every byte), or the classic test restore
 * of 20 random files. Read-only; it can run during a backup.
 */
export default function DriveCheck({ setId, name, onClose, onTestRestore, returnFocus }: { setId: string; name: string; onClose: () => void; onTestRestore: () => void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(true);
  const [state, setState] = useState<State | null>(null);
  const load = useCallback(async () => {
    const d = await fetch(`/api/backup-sets/${setId}/drive-check`).then((r) => r.json()).catch(() => null);
    if (d && !d.error) setState(d);
  }, [setId]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!state?.running) return;
    const t = setInterval(load, 1000);
    return () => clearInterval(t);
  }, [state?.running, load]);
  useEffect(() => {
    if (!open) {
      const t = setTimeout(onClose, 250);
      return () => clearTimeout(t);
    }
  }, [open, onClose]);

  const start = async (level: 'quick' | 'full') => {
    const r = await fetch(`/api/backup-sets/${setId}/drive-check?level=${level}`, { method: 'POST' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return toast(d.error || 'Could not start the check', 'error');
    void load();
  };
  const cancel = async () => {
    await fetch(`/api/backup-sets/${setId}/drive-check`, { method: 'DELETE' });
    void load();
  };

  const run = state?.running;
  const last = state?.last;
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
        {run ? (
          <div className="space-y-2" role="status" aria-live="polite">
            <p>
              {run.level === 'full' ? 'Full check' : 'Quick check'} running · {run.progress.checkedNodes.toLocaleString()} of {run.progress.loadedNodes.toLocaleString()}
              {run.progress.allNodesLoaded ? '' : '+'} items checked
            </p>
            <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-[color:var(--panel-2)]">
              {run.progress.allNodesLoaded && run.progress.loadedNodes ? (
                <div className="h-full rounded-full bg-[color:var(--accent)]" style={{ width: `${Math.min(100, (run.progress.checkedNodes / run.progress.loadedNodes) * 100)}%` }} />
              ) : (
                <div className="pd-indeterminate" />
              )}
            </div>
            <button onClick={cancel} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]" style={{ color: 'var(--signal-danger)' }}>
              Cancel
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {state?.busy && <p className="text-[0.8125rem]" style={{ color: 'var(--signal-warning)' }}>Another set is being checked. Start this one when it finishes.</p>}
            <div className="rounded-lg border border-[color:var(--border)] p-3">
              <p className="font-medium">Quick check</p>
              <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">Compares every file on Drive with the backup record, checks signatures and metadata, and reads the first block of each file. Few downloads.</p>
              <button onClick={() => start('quick')} disabled={state?.busy} className="pbtn pbtn--solid mt-2 px-3 py-1.5 text-[0.8125rem]">
                Quick check
              </button>
            </div>
            <div className="rounded-lg border border-[color:var(--border)] p-3">
              <p className="font-medium">Full check</p>
              <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">The same, and downloads and verifies every byte. Takes as long as downloading the whole set.</p>
              <button onClick={() => start('full')} disabled={state?.busy} className="pbtn pbtn--ghost mt-2 px-3 py-1.5 text-[0.8125rem]">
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
        {last && (
          <div className="rounded-lg border p-3" style={{ borderColor: last.ok ? 'var(--signal-success)' : last.cancelled ? 'var(--border)' : 'var(--signal-danger)' }}>
            <p className="font-medium">
              Last {last.level === 'full' ? 'full' : 'quick'} check · {new Date(last.at).toLocaleString()}
              {last.cancelled ? ' · cancelled' : ''}
            </p>
            {last.ok && !last.messages.length ? <p className="mt-1 text-[color:var(--muted)]">Everything matches the backup record ({last.checkedNodes.toLocaleString()} items).</p> : null}
            <ul className="mt-1 space-y-1">
              {last.messages.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
            {Object.entries(last.samples).some(([k, v]) => k !== 'extra' && v.length) && (
              <details className="mt-2">
                <summary className="cursor-pointer text-[0.8125rem] text-[color:var(--muted)]">Examples</summary>
                <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto font-mono text-xs text-[color:var(--muted)]">
                  {Object.entries(last.samples)
                    .filter(([k]) => k !== 'extra')
                    .flatMap(([k, v]) => v.map((x) => <li key={`${k}:${x}`} className="break-all">{x}</li>))}
                </ul>
              </details>
            )}
            <p className="mt-1 text-xs text-[color:var(--muted)]">
              {Math.round(last.ms / 1000)} s · {last.requests.toLocaleString()} Proton requests
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}
