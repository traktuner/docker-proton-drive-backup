'use client';

import { useEffect, useRef, useState } from 'react';
import { useToast } from '../Toast';
import { targetLabel } from '@/lib/format';
import { DOW, pad } from '@/lib/schedule';
import { PHASE_LABEL, fmtBytes, fmtEta, stateChip, figures, type VersionedSet } from './types';
import EditVersioned from './EditVersioned';
import DeleteVersioned from './DeleteVersioned';
import VersionsBrowser from './VersionsBrowser';
import RepairReview from './RepairReview';

function scheduleLabel(s: VersionedSet): string {
  const t = `${pad(s.scheduleHour)}:${pad(s.scheduleMinute)}`;
  return s.schedule === 'hourly' ? `Hourly :${pad(s.scheduleMinute)}` : s.schedule === 'daily' ? `Daily ${t}` : s.schedule === 'weekly' ? `${DOW[s.scheduleDow]} ${t}` : 'Manual';
}

const btn = 'pbtn pbtn--ghost px-2.5 py-1.5 text-[0.8125rem]';

/** One Versioned set in the list (§12.2). */
export default function VersionedRow({ s, reload }: { s: VersionedSet; reload: () => void }) {
  const { toast } = useToast();
  const [editOpen, setEditOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const reviewBtn = useRef<HTMLButtonElement>(null);
  const [stopping, setStopping] = useState(false);
  const editBtn = useRef<HTMLButtonElement>(null);
  const delBtn = useRef<HTMLButtonElement>(null);
  const verBtn = useRef<HTMLButtonElement>(null);
  const running = s.lastStatus === 'running';
  const queued = !running && s.queue === 'queued';
  const repairOpen = s.state === 'needs-repair';
  const chip = stateChip(s);
  const fig = figures(s);
  const p = s.progress;
  // Announce a phase change once (aria-live), not every progress tick.
  const [phase, setPhase] = useState<string | null>(null);
  useEffect(() => {
    setPhase(running && p ? PHASE_LABEL[p.phase] ?? p.phase : null);
    if (!running && !queued) setStopping(false);
  }, [running, queued, p?.phase]); // eslint-disable-line react-hooks/exhaustive-deps

  const post = async (path: string, ok: string) => {
    const res = await fetch(`/api/versioned-sets/${s.id}/${path}`, { method: 'POST' });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast(d.error || 'Failed', 'error');
    else if (ok) toast(ok, 'info');
    reload();
  };

  const stateText = !running ? chip.text : null;
  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-[min(100%,12rem)] flex-1 flex-wrap items-start gap-2">
          <span className="line-clamp-2 min-w-0 font-medium [overflow-wrap:anywhere]" title={s.name}>
            {s.name}
          </span>
          <span
            className="mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-xs"
            style={
              running || queued
                ? { color: 'var(--signal-warning)', background: 'color-mix(in srgb, var(--signal-warning) 15%, transparent)' }
                : s.lastStatus === 'success'
                  ? { color: 'var(--signal-success)', background: 'color-mix(in srgb, var(--signal-success) 15%, transparent)' }
                  : s.lastStatus === 'error'
                    ? { color: 'var(--signal-danger)', background: 'color-mix(in srgb, var(--signal-danger) 15%, transparent)' }
                    : { color: 'var(--text-weak)', background: 'rgb(255 255 255 / 0.05)' }
            }
          >
            {queued ? 'queued' : s.queue === 'stopped' || s.lastStatus === 'cancelled' ? 'stopped' : s.lastStatus}
          </span>
          {chip.chip && (
            <span className="mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-xs" style={{ color: `var(${chip.signal})`, background: `color-mix(in srgb, var(${chip.signal}) 15%, transparent)` }}>
              {chip.chip}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {running || queued ? (
            <button
              onClick={() => {
                setStopping(true);
                void post('stop', '');
              }}
              disabled={stopping}
              className={`${btn} inline-flex items-center gap-1.5`}
              style={{ color: 'var(--signal-danger)' }}
              title={queued ? 'Waiting for another backup to finish. Stop: this run does not start.' : 'Uploaded data is kept. The next run uploads only what is missing.'}
            >
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          ) : (
            <button onClick={() => post('run', `Running “${s.name}”…`)} className="pbtn pbtn--solid px-3 py-1.5 text-[0.8125rem]">
              Run
            </button>
          )}
          <button ref={verBtn} onClick={() => setVersionsOpen(true)} className={btn}>
            Versions
          </button>
          <button ref={editBtn} onClick={() => setEditOpen(true)} className={btn}>
            Edit
          </button>
          <button onClick={() => post('verify', `Verifying “${s.name}”…`)} disabled={running} className={btn} title="Check the backup data and read a part of it (all of it once in 52 weeks)">
            Verify
          </button>
          <button
            onClick={() => post('cleanup', `Cleaning up “${s.name}”…`)}
            disabled={running || repairOpen}
            className={btn}
            title={repairOpen ? 'Locked while a repair is open' : 'Remove versions that “Keep versions” no longer keeps, and free their space'}
          >
            Clean up
          </button>
          {repairOpen &&
            ((s.stats.unrecoverablePacks ?? 0) > 0 ? (
              <button ref={reviewBtn} onClick={() => setReviewOpen(true)} disabled={running} className="pbtn pbtn--solid px-2.5 py-1.5 text-[0.8125rem]">
                Review
              </button>
            ) : (
              <button onClick={() => post('repair', `Repairing “${s.name}”…`)} disabled={running} className="pbtn pbtn--solid px-2.5 py-1.5 text-[0.8125rem]">
                Repair
              </button>
            ))}
          <button ref={delBtn} onClick={() => setDelOpen(true)} disabled={running} className="pbtn pbtn--danger px-2.5 py-1.5 text-[0.8125rem]">
            Delete
          </button>
        </div>
      </div>
      <p className="clip mt-1 text-[0.8125rem] text-[color:var(--muted)]" title={`${s.sourcePaths.join('\n')}\n→ ${targetLabel(s.targetPath)}/${s.folderName}`}>
        {s.sourcePaths.length} source{s.sourcePaths.length === 1 ? '' : 's'} → <span className="text-[color:var(--accent-2)]">{targetLabel(s.targetPath)}/{s.folderName}</span>
      </p>
      <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">
        Versioned · {scheduleLabel(s)}
        {s.driveSize && (
          <span title={`Size of the set's folder as Proton Drive counts it, including items in the Drive trash. Updated ${new Date(s.driveSize.at).toLocaleString()}.`}> · on Drive: {fmtBytes(s.driveSize.size)}</span>
        )}
        {s.schedule !== 'off' && s.nextRunAt && !running && <span> · next {new Date(s.nextRunAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>}
      </p>
      {fig && <p className="tnum mt-0.5 text-[0.8125rem] text-[color:var(--text)]">{fig}</p>}
      {(s.stats.retiredBytes ?? 0) > 0 && <p className="tnum text-xs text-[color:var(--muted)]">{fmtBytes(s.stats.retiredBytes)} waiting for clean-up</p>}
      <span className="sr-only" aria-live="polite">
        {phase ? `${s.name}: ${phase}` : ''}
      </span>
      {running && p ? (
        <div className="mt-1.5">
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-[color:var(--panel-2)]">
            {p.percent != null && p.phase === 'uploading' ? (
              <div className="h-full rounded-full bg-[color:var(--accent)] transition-all" style={{ width: `${Math.min(100, p.percent)}%` }} />
            ) : (
              <div className="pd-indeterminate" />
            )}
          </div>
          <p className="clip tnum mt-1 text-xs text-[color:var(--muted)]">
            <strong className="font-medium text-[color:var(--text)]">{PHASE_LABEL[p.phase] ?? p.phase}</strong>
            {p.phase === 'uploading' && (
              <>
                {` · ${fmtBytes(p.bytesDone)} of ${fmtBytes(p.bytesTotal)}`}
                {fmtEta(p.etaSec) && ` · ${fmtEta(p.etaSec)}`}
                {p.bytesDone > p.uploadedBytes && ` · ${fmtBytes(p.bytesDone - p.uploadedBytes)} already stored`}
              </>
            )}
            {p.phase === 'scanning' && p.filesDone > 0 && ` · ${p.filesDone.toLocaleString()} files`}
            {p.detail && ` · ${p.detail}`}
          </p>
        </div>
      ) : (
        <>
          {stateText && <p className="mt-1 text-[0.8125rem]" style={{ color: chip.chip && chip.chip !== 'Healthy' ? `var(${chip.signal})` : 'var(--muted)' }}>{stateText}</p>}
          {s.lastMessage && s.lastMessage !== stateText && (
            <p className="clip mt-1 text-[0.8125rem] text-[color:var(--muted)]" title={s.lastMessage}>
              {s.lastMessage}
            </p>
          )}
          {repairOpen && (s.stats.missingPacks ?? 0) > 0 && !(s.stats.unrecoverablePacks ?? 0) && s.protection !== 'off' && (
            <p className="mt-1 text-[0.8125rem]" style={{ color: 'var(--signal-warning)' }}>
              {s.stats.missingPacks} data block{s.stats.missingPacks === 1 ? ' is' : 's are'} missing on Drive. {s.stats.missingPacks === 1 ? 'It' : 'They'} can be rebuilt from the extra protection. No files are lost yet.
            </p>
          )}
          {!repairOpen && (s.stats.restoredFromTrash ?? 0) > 0 && (
            <p className="mt-1 text-[0.8125rem] text-[color:var(--muted)]">
              {s.stats.restoredFromTrash} data block{s.stats.restoredFromTrash === 1 ? ' was' : 's were'} moved or in the Drive trash and {s.stats.restoredFromTrash === 1 ? 'has' : 'have'} been put back automatically.
            </p>
          )}
          {s.lastStatus === 'error' && /confirm sources/.test(s.lastMessage ?? '') && (
            <button
              className="pbtn pbtn--ghost mt-1 px-2.5 py-1 text-[0.8125rem]"
              onClick={() => {
                if (window.confirm('Save a version although files are missing compared with the last version? Only do this if you removed them on purpose — not if a share is offline.')) void post('run?confirmSources=1', 'Running…');
              }}
            >
              Run with “confirm sources”
            </button>
          )}
        </>
      )}
      <EditVersioned open={editOpen} s={s} onClose={() => setEditOpen(false)} onSaved={reload} returnFocus={editBtn} />
      <DeleteVersioned open={delOpen} s={s} onClose={() => setDelOpen(false)} onDeleted={reload} returnFocus={delBtn} />
      {versionsOpen && <VersionsBrowser s={s} onClose={() => setVersionsOpen(false)} returnFocus={verBtn} />}
      {reviewOpen && <RepairReview s={s} onClose={() => setReviewOpen(false)} onStarted={reload} returnFocus={reviewBtn} />}
    </div>
  );
}
