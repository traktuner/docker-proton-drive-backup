'use client';

import { useEffect, useState, type RefObject } from 'react';
import Modal from '../Modal';
import { useToast } from '../Toast';
import type { VersionedSet } from './types';

interface Report {
  packs: string[];
  files: number;
  versions: number;
  affected: { snapshotId: string; time: number; paths: string[] }[];
}

/**
 * "Review" (§12.6): the files the lost data blocks held, per version, and the
 * repair steps in their order: re-upload from the sources, then remove the
 * files that stay unreadable from the old versions.
 */
export default function RepairReview({ s, onClose, onStarted, returnFocus }: { s: VersionedSet; onClose: () => void; onStarted: () => void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(true);
  const [report, setReport] = useState<Report | null | undefined>(undefined);
  const [confirmForget, setConfirmForget] = useState(false);
  useEffect(() => {
    fetch(`/api/versioned-sets/${s.id}/repair`)
      .then((r) => r.json())
      .then((d) => setReport(d.report ?? null))
      .catch(() => setReport(null));
  }, [s.id]);
  useEffect(() => {
    if (!open) {
      const t = setTimeout(onClose, 250);
      return () => clearTimeout(t);
    }
  }, [open, onClose]);

  const step = async (name: 'rebuild' | 'reupload' | 'forget') => {
    const res = await fetch(`/api/versioned-sets/${s.id}/repair?step=${name}`, { method: 'POST' });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return toast(d.error || 'Could not start the repair', 'error');
    toast(name === 'rebuild' ? `Trying to rebuild “${s.name}” again…` : name === 'reupload' ? `Re-uploading from the sources of “${s.name}”…` : `Removing unreadable files from the old versions of “${s.name}”…`, 'info');
    onStarted();
    setOpen(false);
  };

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      id={`repair-${s.id}`}
      title={`Repair “${s.name}”`}
      width="max-w-2xl"
      returnFocus={returnFocus}
      footer={
        <button onClick={() => setOpen(false)} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
          Close
        </button>
      }
    >
      <div className="space-y-4 text-sm">
        <p style={{ color: 'var(--signal-danger)' }}>{s.stateDetail}</p>
        {report === undefined ? (
          <p className="text-[color:var(--muted)]">Loading…</p>
        ) : report && report.affected.length ? (
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]">Affected files</p>
            <ul className="max-h-60 space-y-2 overflow-y-auto rounded-lg border border-[color:var(--border)] p-2">
              {report.affected.map((v) => (
                <li key={v.snapshotId}>
                  <details>
                    <summary className="cursor-pointer">
                      {v.time ? new Date(v.time).toLocaleString() : 'Version'} · {v.paths.length.toLocaleString()} file{v.paths.length === 1 ? '' : 's'}
                    </summary>
                    <ul className="mt-1 space-y-0.5 pl-4 font-mono text-xs text-[color:var(--muted)]">
                      {v.paths.slice(0, 200).map((p) => (
                        <li key={p} className="break-all">
                          {p}
                        </li>
                      ))}
                      {v.paths.length > 200 && <li>… and {v.paths.length - 200} more</li>}
                    </ul>
                  </details>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="rounded-lg border border-[color:var(--border)] p-3">
          <p className="text-[0.8125rem] text-[color:var(--muted)]">If Proton was full or unreachable during the last repair, try again first: the blocks may still be rebuilt from the extra protection.</p>
          <button onClick={() => step('rebuild')} className="pbtn pbtn--ghost mt-2 px-3 py-1.5 text-[0.8125rem]">
            Try to rebuild again
          </button>
        </div>
        <ol className="space-y-3">
          <li className="rounded-lg border border-[color:var(--border)] p-3">
            <p className="font-medium">1. Re-upload from source</p>
            <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">Reads every source file again and uploads the data that is still there. Nothing is removed.</p>
            <button onClick={() => step('reupload')} className="pbtn pbtn--solid mt-2 px-3 py-1.5 text-[0.8125rem]">
              Re-upload from source
            </button>
          </li>
          <li className="rounded-lg border border-[color:var(--border)] p-3">
            <p className="font-medium">2. Remove unreadable files from old versions</p>
            <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">Only after step 1. The files that are still unreadable are removed from the versions that hold them; everything else in those versions stays.</p>
            {confirmForget ? (
              <span className="mt-2 flex flex-wrap items-center gap-2 text-[0.8125rem]">
                Remove {report?.files ? `up to ${report.files.toLocaleString()} file(s)` : 'the unreadable files'} from {report?.versions ?? 'the'} version(s)?
                <button onClick={() => step('forget')} className="pbtn pbtn--danger px-3 py-1.5">
                  Remove
                </button>
                <button onClick={() => setConfirmForget(false)} className="pbtn pbtn--ghost px-3 py-1.5">
                  No
                </button>
              </span>
            ) : (
              <button onClick={() => setConfirmForget(true)} className="pbtn pbtn--ghost mt-2 px-3 py-1.5 text-[0.8125rem]">
                Remove unreadable files from old versions
              </button>
            )}
          </li>
        </ol>
      </div>
    </Modal>
  );
}
