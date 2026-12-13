'use client';

import type { BackupSet as StoredSet } from '@/server/db';
import type { Progress } from '@/server/progress';
import type { RunRow } from '@/server/runs';
import type { PreviewResult as EnginePreview } from '@/server/engine';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { useToast } from './Toast';
import { useAuth } from './AuthProvider';
import { formatBytes, sanitizeSegment, sourcesLabel, targetLabel } from '@/lib/format';
import { DOW, DOW_ORDER, pad } from '@/lib/schedule';
import VersionedRow from './versioned/VersionedRow';
import DriveCheck, { checkProgressLine, type CheckProgress } from './DriveCheck';
import type { VersionedSet } from './versioned/types';

/** A set as GET /api/backup-sets returns it: the stored set plus live status. */
interface FileSet extends Omit<StoredSet, 'folderUid' | 'sourceMarks'> {
  nextRunAt?: number | null;
  recentRuns?: RunRow[];
  lastSuccessAt?: number | null;
  /** Local folders continued in "<name> · part N" on Drive (parts = highest part number). */
  splitFolders?: { rel: string; parts: number }[];
  progress?: Progress | null;
  /** Proton's size of the set's folder (cached, trashed items included). */
  driveSize?: { size: number; descendants: number; at: number } | null;
  /** "Check on Drive" (background job on the server): progress, or the last result. */
  check?: {
    progress: CheckProgress | null;
    last: { level: 'quick' | 'full'; at: number; ok: boolean; cancelled: boolean; failed?: boolean; changed?: boolean; problems: number; checkedNodes: number; total: number | null } | null;
  };
}

/** The list also holds Versioned sets (mode 'versioned', own table); they render in VersionedRow. */
type BackupSet = FileSet;
type ListedSet = FileSet | VersionedSet;
const isVersioned = (s: ListedSet): s is VersionedSet => s.mode === 'versioned';

/** “Server” saved a new version: 1.2 GB new, 98 % unchanged · “Server”: no changes, no new version */
function versionedToast(n: VersionedSet): string {
  if (n.lastMessage === 'No changes, no new version') return `“${n.name}”: no changes, no new version`;
  const m = /^Saved a new version(.*)$/.exec(n.lastMessage ?? '');
  if (m) return `“${n.name}” saved a new version${m[1]}`;
  return `“${n.name}” finished — ${n.lastMessage ?? 'done'}`;
}

type PreviewResult = Omit<EnginePreview, 'ok' | 'newCount' | 'changedCount'>;

function fmtWhen(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

/** Compact relative time: "just now", "5m ago", "2h ago", "3d ago". */
function relTime(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 7 ? `${d}d ago` : `${Math.round(d / 7)}w ago`;
}

// Proton signal tokens (see storybook): success → green, error/cancelled → the
// danger red. A run that didn't complete successfully reads as the failure colour.
const RUN_DOT: Record<RunRow['status'], string> = {
  success: 'var(--signal-success)',
  error: 'var(--signal-danger)',
  cancelled: 'var(--signal-danger)',
};

const STATUS_SIGNAL: Record<BackupSet['lastStatus'], string | null> = {
  never: null,
  running: '--signal-warning',
  success: '--signal-success',
  error: '--signal-danger',
  cancelled: null,
  paused: '--signal-warning',
};
function statusStyle(s: BackupSet['lastStatus']): CSSProperties {
  const v = STATUS_SIGNAL[s];
  if (!v) return { color: 'var(--text-weak)', background: 'rgb(255 255 255 / 0.05)' };
  return { color: `var(${v})`, background: `color-mix(in srgb, var(${v}) 15%, transparent)` };
}

const MODE_LABEL = { add: 'add new', backup: 'backup', mirror: 'mirror' } as const;

function scheduleLabel(s: BackupSet): string {
  const t = `${pad(s.scheduleHour)}:${pad(s.scheduleMinute)}`;
  return s.schedule === 'hourly'
    ? `hourly :${pad(s.scheduleMinute)}`
    : s.schedule === 'daily'
      ? `daily ${t}`
      : s.schedule === 'weekly'
        ? `${DOW[s.scheduleDow]} ${t}`
        : 'manual';
}

function cleanPath(value: string): string {
  const clean = value.replace(/\/+/g, '/').replace(/\/$/, '');
  return clean || '/';
}

function selectedAbsolute(value: string, localRoot: string): string {
  const root = cleanPath(localRoot);
  const selected = cleanPath(value);
  if (selected === root || selected.startsWith(`${root}/`)) return selected;
  return selected === '/' ? root : `${root}${selected.startsWith('/') ? '' : '/'}${selected}`;
}

function pathsOverlap(a: string, b: string): boolean {
  const left = cleanPath(a);
  const right = cleanPath(b);
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function sourceLabel(value: string, localRoot: string): string {
  const source = cleanPath(value);
  const root = cleanPath(localRoot);
  if (source === root) return '/';
  return source.startsWith(`${root}/`) ? source.slice(root.length) : source;
}

function excludesForSources(excludes: string[], sources: string[]): string[] {
  const prefixes = sources.map((source) => cleanPath(source).replace(/^\//, ''));
  return excludes.filter((pattern) =>
    prefixes.some((prefix) => prefix === '' || pattern === prefix || pattern.startsWith(`${prefix}/`)),
  );
}

/** Live preview of the Drive folder name — mirrors the server's sanitizeSegment. */

export default function BackupSets({
  refreshKey,
  selectedSources,
  selectedSourceExcludes,
  localRoot,
  onSourcesAdded,
}: {
  refreshKey: number;
  selectedSources: string[];
  selectedSourceExcludes: string[];
  localRoot: string;
  onSourcesAdded: (sources: string[]) => void;
}) {
  const { toast } = useToast();
  const { reportAuthError } = useAuth();
  const [allSets, setAllSets] = useState<ListedSet[]>([]);
  const sets = allSets.filter((x): x is FileSet => !isVersioned(x));
  const setSets = (fn: (prev: FileSet[]) => FileSet[]) => setAllSets((prev) => {
    const files = fn(prev.filter((x): x is FileSet => !isVersioned(x)));
    const byId = new Map(files.map((f) => [f.id, f]));
    return prev.map((x) => (isVersioned(x) ? x : byId.get(x.id) ?? x));
  });
  const [loading, setLoading] = useState(true);
  const [editId, setEditId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Partial<BackupSet>>({});
  // Ids the user just hit Cancel on — show immediate feedback until the run
  // actually stops (the backend may take a moment to kill the transfer).
  const [cancelling, setCancelling] = useState<Set<string>>(new Set());
  const [pausing, setPausing] = useState<Set<string>>(new Set());
  const [verifying, setVerifying] = useState<Set<string>>(new Set());
  const [previewing, setPreviewing] = useState<Set<string>>(new Set());
  const [previews, setPreviews] = useState<Record<string, PreviewResult>>({});
  // Which sets have their "skipped files" panel expanded.
  const [openSkips, setOpenSkips] = useState<Record<string, boolean>>({});
  const [openSplits, setOpenSplits] = useState<Record<string, boolean>>({});
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [addingSources, setAddingSources] = useState(false);

  // Only the newest answer counts: a slower, older answer (a poll started before a delete or a
  // run) must not bring back a set that is gone or hide one that just started.
  const loadSeq = useRef(0);
  // After an action (run, delete, create) the list is polled for a while even when nothing
  // shows "running" yet: the server marks a run a moment after the request came back.
  const [burstUntil, setBurstUntil] = useState(0);
  const [, endTick] = useState(0);
  const burst = () => setBurstUntil(Date.now() + 20_000);

  const load = () => {
    const seq = ++loadSeq.current;
    return fetch('/api/backup-sets')
      .then((r) => r.json())
      .then((d) => {
        if (seq !== loadSeq.current) return;
        const next: ListedSet[] = d.backupSets ?? [];
        // Toast when a run finishes (running → terminal).
        for (const n of next) {
          const prev = allSets.find((s) => s.id === n.id);
          // "Check on Drive" finished (progress → result).
          if (prev && !isVersioned(prev) && !isVersioned(n) && prev.check?.progress && !n.check?.progress && n.check?.last) {
            const l = n.check.last;
            if (l.ok) toast(`“${n.name}” checked on Drive: everything matches`, 'success');
            else if (l.cancelled) toast(`Check of “${n.name}” stopped`, 'info');
            else if (l.failed) toast(`Check of “${n.name}” could not run. Open Check on Drive for details.`, 'error');
            else if (l.changed) toast(`Drive changed during the check of “${n.name}”. Check again.`, 'info');
            else toast(`Check of “${n.name}” found problems. Open Check on Drive for details.`, 'error');
          }
          if (prev?.lastStatus === 'running' && n.lastStatus !== 'running') {
            if (n.lastStatus === 'success') toast(isVersioned(n) ? versionedToast(n) : `“${n.name}” finished — ${n.lastMessage ?? 'done'}`, 'success');
            else if (n.lastStatus === 'error') {
              toast(`“${n.name}” failed — ${n.lastMessage ?? 'error'}`, 'error');
              reportAuthError(n.lastMessage ?? undefined); // raise the banner if it was a session expiry
            } else if (n.lastStatus === 'cancelled') toast(isVersioned(n) ? `“${n.name}” stopped` : `“${n.name}” cancelled`, 'info');
            else if (n.lastStatus === 'paused') toast(`“${n.name}” paused`, 'info');
          }
        }
        setAllSets(next);
        // Drop the cancelling/pausing flags once a set is no longer running.
        const stillRunning = (id: string) => next.find((s) => s.id === id)?.lastStatus === 'running';
        const prune = (prev: Set<string>) => {
          if (prev.size === 0) return prev;
          const still = new Set([...prev].filter(stillRunning));
          return still.size === prev.size ? prev : still;
        };
        setCancelling(prune);
        setPausing(prune);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    burst(); // a new set or an import (refreshKey) may start running right away
    load();
  }, [refreshKey]);

  useEffect(() => {
    const busy = allSets.some((s) => s.lastStatus === 'running' || (isVersioned(s) && s.state === 'preparing') || (!isVersioned(s) && s.check?.progress));
    const bursting = Date.now() < burstUntil;
    if (!busy && !bursting) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, 1500);
    // End the burst by itself: render again when it is over so the interval can stop.
    const end = bursting ? setTimeout(() => endTick((n) => n + 1), Math.max(0, burstUntil - Date.now()) + 50) : undefined;
    return () => {
      clearInterval(t);
      if (end) clearTimeout(end);
    };
  }, [allSets, burstUntil]);

  const run = async (id: string) => {
    const cur = sets.find((s) => s.id === id);
    const verb = cur?.lastStatus === 'paused' ? 'Resuming' : 'Running';
    setSets((prev) => prev.map((s) => (s.id === id ? { ...s, lastStatus: 'running' } : s)));
    closePreview(id); // a fresh run makes any open preview stale
    toast(`${verb}${cur?.name ? ` “${cur.name}”` : ''}…`, 'info');
    await fetch(`/api/backup-sets/${id}/run`, { method: 'POST' });
    // The server marks the run "running" a moment after this answer; an immediate reload would
    // still say "idle" and undo the optimistic state. The burst polls until it shows.
    burst();
  };
  const cancel = async (id: string) => {
    setCancelling((prev) => new Set(prev).add(id)); // immediate feedback
    await fetch(`/api/backup-sets/${id}/cancel`, { method: 'POST' });
    load();
  };
  const pause = async (id: string) => {
    setPausing((prev) => new Set(prev).add(id)); // immediate feedback
    await fetch(`/api/backup-sets/${id}/pause`, { method: 'POST' });
    load();
  };
  const verify = async (id: string, content = false) => {
    const name = sets.find((s) => s.id === id)?.name;
    setVerifying((prev) => new Set(prev).add(id));
    toast(`Verifying${content ? ' content of' : ''}${name ? ` “${name}”` : ''} against Drive…`, 'info');
    try {
      const res = await fetch(`/api/backup-sets/${id}/verify${content ? '?content=1' : ''}`, { method: 'POST' });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Verify failed');
      toast(
        d.repaired > 0 ? `Verify: ${d.message}` : `Verify: all ${d.checked} item(s) match Drive${d.foreign ? ` (${d.foreign} other item(s) on Drive)` : ''}`,
        d.repaired > 0 ? 'info' : 'success',
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast(msg, 'error');
      reportAuthError(msg); // raise the reconnect banner if verify failed on a dead session
    } finally {
      setVerifying((prev) => {
        const n = new Set(prev);
        n.delete(id);
        return n;
      });
      load();
    }
  };
  // Restore test: download a sample of backed-up files and compare them with the originals.
  const [restoring, setRestoring] = useState<Set<string>>(new Set());
  const [checking, setChecking] = useState<{ id: string; name: string } | null>(null);
  const stopCheck = async (id: string) => {
    await fetch(`/api/backup-sets/${id}/drive-check`, { method: 'DELETE' });
    load();
  };

  const testRestore = async (id: string) => {
    const name = sets.find((s) => s.id === id)?.name;
    setRestoring((prev) => new Set(prev).add(id));
    toast(`Restore test${name ? ` for “${name}”` : ''}: downloading 5 random files from Drive…`, 'info');
    try {
      const res = await fetch(`/api/backup-sets/${id}/restore-test?files=5`, { method: 'POST' });
      const d = await res.json();
      if (d.error) throw new Error(d.error);
      toast(d.message, d.ok ? 'success' : d.tested === 0 ? 'info' : 'error');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast(msg, 'error');
      reportAuthError(msg);
    } finally {
      setRestoring((prev) => {
        const n = new Set(prev);
        n.delete(id);
        return n;
      });
    }
  };
  const closePreview = (id: string) =>
    setPreviews((prev) => {
      if (!prev[id]) return prev;
      const n = { ...prev };
      delete n[id];
      return n;
    });
  const preview = async (id: string) => {
    setPreviewing((prev) => new Set(prev).add(id));
    try {
      const res = await fetch(`/api/backup-sets/${id}/dry-run`, { method: 'POST' });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Preview failed');
      setPreviews((prev) => ({ ...prev, [id]: d as PreviewResult }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast(msg, 'error');
      reportAuthError(msg); // a dead session surfaces here too
    } finally {
      setPreviewing((prev) => {
        const n = new Set(prev);
        n.delete(id);
        return n;
      });
    }
  };
  const remove = async (id: string) => {
    const name = sets.find((s) => s.id === id)?.name;
    const res = await fetch(`/api/backup-sets/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      toast(data.error || 'Failed to delete backup set', 'error');
      load();
      return;
    }
    toast(`Backup set${name ? ` “${name}”` : ''} deleted`, 'info');
    setAllSets((prev) => prev.filter((s) => s.id !== id)); // gone at once, whatever an older answer says
    burst();
    load();
  };
  const startEdit = (s: BackupSet) => {
    setEditId(s.id);
    setDraft({ ...s });
  };
  const addSources = async (set: BackupSet, additions: string[], extraExcludes: string[]) => {
    if (additions.length === 0 || addingSources) return;
    setAddingSources(true);
    try {
      const res = await fetch(`/api/backup-sets/${set.id}/source-paths`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePaths: additions, excludes: extraExcludes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to add sources');
      const updated = data.backupSet as BackupSet;
      setSets((prev) => prev.map((item) => (item.id === set.id ? { ...item, ...updated } : item)));
      setDraft((prev) => ({ ...prev, sourcePaths: updated.sourcePaths, excludes: updated.excludes }));
      onSourcesAdded(additions);
      toast(
        `${data.added} source${data.added === 1 ? '' : 's'} added — existing backup data was unchanged`,
        'success',
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error');
      load();
    } finally {
      setAddingSources(false);
    }
  };
  const saveEdit = async () => {
    if (!editId) return;
    // Send only the ordinary editable fields. Sources use the additive endpoint
    // above, which cannot replace roots and never clears the upload catalog.
    const payload = {
      name: draft.name,
      mode: draft.mode,
      schedule: draft.schedule,
      scheduleHour: draft.scheduleHour,
      scheduleMinute: draft.scheduleMinute,
      scheduleDow: draft.scheduleDow,
      excludes: draft.excludes,
      skipThumbnails: draft.skipThumbnails,
      includeHidden: draft.includeHidden,
      // Changing this renames the Drive folder + rewrites catalog keys server-side.
      targetSubfolder: draft.targetSubfolder,
    };
    const res = await fetch(`/api/backup-sets/${editId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error || 'Failed to save changes', 'error');
      return;
    }
    setEditId(null);
    toast('Changes saved', 'success');
    load();
  };

  if (loading) return <p className="text-sm text-[color:var(--muted)]">Loading backup sets…</p>;
  if (allSets.length === 0)
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[color:var(--border)] px-6 py-10 text-center">
        <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[color:var(--panel-2)]">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="var(--muted)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M7 18a4.6 4.4 0 0 1 0 -9a5 4.5 0 0 1 11 2h1a3.5 3.5 0 0 1 0 7h-1" />
            <path d="M9 15l3 -3l3 3" />
            <path d="M12 12l0 9" />
          </svg>
        </span>
        <p className="text-sm font-medium text-[color:var(--text)]">No backup sets yet</p>
        <p className="mt-1 max-w-xs text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">
          Tick folders in <span className="text-[color:var(--text)]">Local files</span>, choose a target in{' '}
          <span className="text-[color:var(--text)]">Proton Drive</span>, then create your first set above.
        </p>
      </div>
    );

  return (
    <>
    {checking && <DriveCheck setId={checking.id} name={checking.name} onClose={() => {
          setChecking(null);
          load(); // a check started in the dialog shows its progress in the row
        }} onTestRestore={() => testRestore(checking.id)} />}
    <ul className="grid grid-cols-1 items-start gap-2 xl:grid-cols-2">
      {allSets.map((s) => {
        if (isVersioned(s))
          return (
            <li key={s.id} className="min-w-0 rounded-xl border border-[color:var(--border)] bg-[color:var(--panel-2)]/40 p-3 transition hover:border-[color:var(--border-strong)]">
              <VersionedRow s={s} reload={() => { burst(); return load(); }} />
            </li>
          );
        const editing = editId === s.id;
        return (
          <li
            key={s.id}
            className={`min-w-0 rounded-xl border border-[color:var(--border)] bg-[color:var(--panel-2)]/40 p-3 transition hover:border-[color:var(--border-strong)] ${editing ? 'xl:col-span-2' : ''}`}
          >
            {editing ? (
              <div className="space-y-2">
                <input
                  value={draft.name ?? ''}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  className="w-full pfield px-2 py-1 text-sm"
                />
                <div className="space-y-1">
                  <label className="block text-[0.6875rem] font-medium uppercase tracking-wide text-[color:var(--muted)]">
                    Drive folder
                  </label>
                  <input
                    value={draft.targetSubfolder ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, targetSubfolder: e.target.value }))}
                    placeholder="Drive subfolder"
                    className="w-full pfield px-2 py-1 text-sm"
                  />
                  <p className="clip text-xs text-[color:var(--muted)]">
                    Files go to{' '}
                    <span className="text-[color:var(--accent-2)]">
                      {targetLabel(draft.targetPath ?? s.targetPath)}/{sanitizeSegment(draft.targetSubfolder ?? '')}/…
                    </span>
                    {sanitizeSegment(draft.targetSubfolder ?? '') !== s.targetSubfolder && (
                      <span className="text-[color:var(--signal-warning)]"> · renames the Drive folder on save</span>
                    )}
                  </p>
                </div>
                {(() => {
                  const existing = draft.sourcePaths ?? s.sourcePaths;
                  const additions = selectedSources.filter((candidate) => {
                    const absolute = selectedAbsolute(candidate, localRoot);
                    return !existing.some((source) => pathsOverlap(source, absolute));
                  });
                  const blocked = selectedSources.length - additions.length;
                  const extraExcludes = excludesForSources(selectedSourceExcludes, additions);
                  return (
                    <div className="space-y-2 rounded-lg border border-[color:var(--border)] bg-[color:var(--panel-2)]/50 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-[0.6875rem] font-medium uppercase tracking-wide text-[color:var(--muted)]">
                          Sources
                        </label>
                        <span className="text-[0.6875rem] text-[color:var(--signal-success)]">no existing re-uploads</span>
                      </div>
                      <ul className="max-h-24 space-y-1 overflow-y-auto font-mono text-xs text-[color:var(--text)]">
                        {existing.map((source) => (
                          <li key={source} className="break-all rounded bg-black/10 px-2 py-1">
                            {sourceLabel(source, localRoot)}
                          </li>
                        ))}
                      </ul>
                      <p className="text-xs leading-relaxed text-[color:var(--muted)]">
                        Existing sources stay attached and cannot be removed here. Select separate folders in Local files,
                        then add them below. Unchanged files will not be re-uploaded.
                      </p>
                      {selectedSources.length === 0 ? (
                        <p className="text-xs text-[color:var(--muted)]">No new source selected in Local files.</p>
                      ) : (
                        <div className="space-y-1.5">
                          <p className="text-xs text-[color:var(--muted)]">
                            {additions.length} new source{additions.length === 1 ? '' : 's'} selected
                            {extraExcludes.length > 0 ? ` · ${extraExcludes.length} exclusion patterns` : ''}
                          </p>
                          {blocked > 0 && (
                            <p className="text-xs" style={{ color: 'var(--signal-warning)' }}>
                              {blocked} selection{blocked === 1 ? '' : 's'} already belong to or overlap this set.
                            </p>
                          )}
                          <button
                            type="button"
                            onClick={() => addSources(s, additions, extraExcludes)}
                            disabled={addingSources || additions.length === 0}
                            className="pbtn pbtn--ghost inline-flex items-center gap-1.5 px-3 py-1.5 text-[0.8125rem]"
                          >
                            {addingSources && (
                              <span className="h-3 w-3 animate-spin rounded-full border-2 border-[color:var(--border)] border-t-[color:var(--accent)]" />
                            )}
                            {addingSources
                              ? 'Checking sources…'
                              : `Add ${additions.length || ''} selected source${additions.length === 1 ? '' : 's'} now`}
                          </button>
                          <p className="text-[0.6875rem] leading-relaxed text-[color:var(--muted)]">
                            This action applies immediately. Cancel below only discards the other form changes.
                          </p>
                        </div>
                      )}
                    </div>
                  );
                })()}
                <div className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
                  <select
                    value={draft.mode}
                    onChange={(e) => setDraft((d) => ({ ...d, mode: e.target.value as BackupSet['mode'] }))}
                    className="pfield px-2 py-1"
                  >
                    <option value="add">add new</option>
                    <option value="backup">backup</option>
                    <option value="mirror">mirror</option>
                  </select>
                  <select
                    value={draft.schedule}
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, schedule: e.target.value as BackupSet['schedule'] }))
                    }
                    className="pfield px-2 py-1"
                  >
                    <option value="off">manual</option>
                    <option value="hourly">hourly</option>
                    <option value="daily">daily</option>
                    <option value="weekly">weekly</option>
                  </select>
                  {draft.schedule === 'weekly' && (
                    <select
                      value={draft.scheduleDow}
                      onChange={(e) => setDraft((d) => ({ ...d, scheduleDow: +e.target.value }))}
                      className="pfield px-2 py-1"
                    >
                      {DOW_ORDER.map((i) => (
                        <option key={i} value={i}>
                          {DOW[i]}
                        </option>
                      ))}
                    </select>
                  )}
                  {draft.schedule === 'hourly' && (
                    <span className="flex items-center gap-1">
                      <span className="text-[color:var(--muted)]">at :</span>
                      <input
                        type="number"
                        min={0}
                        max={59}
                        value={draft.scheduleMinute}
                        onChange={(e) => setDraft((d) => ({ ...d, scheduleMinute: +e.target.value }))}
                        className="w-12 pfield px-1.5 py-1"
                      />
                    </span>
                  )}
                  {(draft.schedule === 'daily' || draft.schedule === 'weekly') && (
                    <span className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={23}
                        value={draft.scheduleHour}
                        onChange={(e) => setDraft((d) => ({ ...d, scheduleHour: +e.target.value }))}
                        className="w-12 pfield px-1.5 py-1"
                      />
                      :
                      <input
                        type="number"
                        min={0}
                        max={59}
                        value={draft.scheduleMinute}
                        onChange={(e) => setDraft((d) => ({ ...d, scheduleMinute: +e.target.value }))}
                        className="w-12 pfield px-1.5 py-1"
                      />
                    </span>
                  )}
                </div>
                {draft.mode !== 'add' && (
                  <textarea
                    value={(draft.excludes ?? []).join('\n')}
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, excludes: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean) }))
                    }
                    rows={2}
                    placeholder="Exclude patterns, one per line"
                    className="w-full resize-y pfield px-2 py-1 text-[0.8125rem]"
                  />
                )}
                <label className="flex cursor-pointer items-center gap-2 text-[0.8125rem] text-[color:var(--muted)]">
                  <input
                    type="checkbox"
                    checked={!!draft.skipThumbnails}
                    onChange={(e) => setDraft((d) => ({ ...d, skipThumbnails: e.target.checked }))}
                    className="h-[1.1em] w-[1.1em] shrink-0 accent-[color:var(--accent)]"
                  />
                  Skip thumbnails on Drive
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-[0.8125rem] text-[color:var(--muted)]">
                  <input
                    type="checkbox"
                    checked={!!draft.includeHidden}
                    onChange={(e) => setDraft((d) => ({ ...d, includeHidden: e.target.checked }))}
                    className="h-[1.1em] w-[1.1em] shrink-0 accent-[color:var(--accent)]"
                  />
                  Include hidden files (dotfiles)
                </label>
                <div className="flex gap-2">
                  <button onClick={saveEdit} className="pbtn pbtn--solid px-3 py-1.5 text-[0.8125rem]">
                    Save
                  </button>
                  <button onClick={() => setEditId(null)} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]">
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
              {/* Name + status and the buttons share the first row; every detail line
                  below spans the full card width (the buttons no longer squeeze them). */}
              <div>
                <div>
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                  <div className="flex min-w-[min(100%,12rem)] flex-1 items-start gap-2">
                    <span className="line-clamp-2 min-w-0 font-medium [overflow-wrap:anywhere]" title={s.name}>{s.name}</span>
                    <span className="mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-xs" style={statusStyle(s.lastStatus)}>
                      {s.lastStatus}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                  {confirmDel === s.id ? (
                    <span className="flex items-center gap-1.5 text-[0.8125rem]">
                      <span className="text-[color:var(--muted)]">Delete?</span>
                      <button
                        onClick={() => {
                          setConfirmDel(null);
                          remove(s.id);
                        }}
                        className="pbtn rounded px-2.5 py-1 text-white"
                        style={{ background: 'var(--signal-danger)' }}
                      >
                        Yes
                      </button>
                      <button onClick={() => setConfirmDel(null)} className="pbtn pbtn--ghost px-2.5 py-1">
                        No
                      </button>
                    </span>
                  ) : (
                    <>
                      {s.lastStatus === 'running' ? (
                        <>
                          <button
                            onClick={() => pause(s.id)}
                            disabled={pausing.has(s.id) || cancelling.has(s.id)}
                            className="pbtn pbtn--ghost inline-flex items-center gap-1.5 px-3 py-1.5 text-[0.8125rem]"
                            style={{ color: 'var(--signal-warning)' }}
                            title="Pause now and resume later (continues from where it left off)"
                          >
                            {pausing.has(s.id) && (
                              <span className="h-3 w-3 animate-spin rounded-full border-2 border-[color:var(--border)] border-t-[color:var(--signal-warning)]" />
                            )}
                            {pausing.has(s.id) ? 'Pausing…' : 'Pause'}
                          </button>
                          <button
                            onClick={() => cancel(s.id)}
                            disabled={cancelling.has(s.id) || pausing.has(s.id)}
                            className="pbtn pbtn--ghost inline-flex items-center gap-1.5 px-3 py-1.5 text-[0.8125rem]"
                            style={{ color: 'var(--signal-danger)' }}
                          >
                            {cancelling.has(s.id) && (
                              <span className="h-3 w-3 animate-spin rounded-full border-2 border-[color:var(--border)] border-t-[color:var(--signal-danger)]" />
                            )}
                            {cancelling.has(s.id) ? 'Cancelling…' : 'Cancel'}
                          </button>
                        </>
                      ) : (
                        <button onClick={() => run(s.id)} className="pbtn pbtn--solid px-3 py-1.5 text-[0.8125rem]">
                          {s.lastStatus === 'paused' ? 'Resume' : 'Run'}
                        </button>
                      )}
                      <button
                        onClick={() => startEdit(s)}
                        disabled={s.lastStatus === 'running'}
                        className="pbtn pbtn--ghost px-2.5 py-1.5 text-[0.8125rem]"
                        title={s.lastStatus === 'running' ? 'Pause or cancel this backup before editing it' : 'Edit backup set'}
                      >
                        Edit
                      </button>
                      {s.mode !== 'add' && (
                        <button
                          onClick={() => preview(s.id)}
                          disabled={s.lastStatus === 'running' || previewing.has(s.id)}
                          className="pbtn pbtn--ghost px-2.5 py-1.5 text-[0.8125rem]"
                          title="Dry run — show what the next backup would upload, and (mirror) which Drive files it would delete, without changing anything"
                        >
                          {previewing.has(s.id) ? 'Previewing…' : 'Preview'}
                        </button>
                      )}
                      <button
                        onClick={(e) => verify(s.id, e.shiftKey)}
                        disabled={s.lastStatus === 'running' || verifying.has(s.id)}
                        className="pbtn pbtn--ghost px-2.5 py-1.5 text-[0.8125rem]"
                        title="Reconcile the catalog against Drive — re-upload anything deleted or changed there. Shift-click: also compare every file's content (SHA-1) with Drive (reads all files)."
                      >
                        {verifying.has(s.id) ? 'Verifying…' : 'Verify'}
                      </button>
                      <button
                        onClick={() => setChecking({ id: s.id, name: s.name })}
                        disabled={restoring.has(s.id)}
                        className="pbtn pbtn--ghost px-2.5 py-1.5 text-[0.8125rem]"
                        title="Check this backup on Drive (quick or full), or run a test restore of 5 random files. Changes nothing; works during a backup."
                      >
                        {restoring.has(s.id) ? 'Testing…' : 'Check on Drive'}
                      </button>
                      {s.mode === 'mirror' && s.lastStatus === 'error' && /confirm (the deletion )?in the set's row/.test(s.lastMessage ?? '') && (
                        <button
                          onClick={() => {
                            if (window.confirm('A source is empty or no longer a mounted share. Apply the deletions this causes (items go to the Drive trash)? Only do this if you changed the folder on purpose — not if a NAS share is offline.'))
                              void fetch(`/api/backup-sets/${s.id}/run?confirmSources=1`, { method: 'POST' }).then(load);
                          }}
                          className="pbtn pbtn--danger px-2.5 py-1.5 text-[0.8125rem]"
                          title="Confirm that the empty source was emptied on purpose and apply the deletions once"
                        >
                          Apply deletions
                        </button>
                      )}
                      <button
                        onClick={() => setConfirmDel(s.id)}
                        disabled={s.lastStatus === 'running'}
                        className="pbtn pbtn--danger px-2.5 py-1.5 text-[0.8125rem]"
                      >
                        Delete
                      </button>
                    </>
                  )}
                </div>
                  </div>
                  <p
                    className="clip mt-1 text-[0.8125rem] text-[color:var(--muted)]"
                    title={`${s.sourcePaths.join('\n')}\n→ ${targetLabel(s.targetPath)}/${s.targetSubfolder}`}
                  >
                    {sourcesLabel(s.sourcePaths)} →{' '}
                    <span className="text-[color:var(--accent-2)]">
                      {targetLabel(s.targetPath)}/{s.targetSubfolder}
                    </span>
                  </p>
                  <p className="mt-0.5 text-[0.8125rem] text-[color:var(--muted)]">
                    {MODE_LABEL[s.mode]} · {scheduleLabel(s)}
                    {s.driveSize && (
                      <span title={`Size of the set's folder as Proton Drive counts it, including items in the Drive trash. Updated ${new Date(s.driveSize.at).toLocaleString()}.`}>
                        {' '}
                        · on Drive: {formatBytes(s.driveSize.size)}
                      </span>
                    )}
                    {s.schedule !== 'off' &&
                      s.nextRunAt &&
                      s.lastStatus !== 'running' &&
                      s.lastStatus !== 'paused' && (
                        <span className="text-[color:var(--muted)]"> · next {fmtWhen(s.nextRunAt)}</span>
                      )}
                  </p>

                  {/* Trust signal: one dot for the LAST run (colour = its outcome,
                      hover for status/time/message) + whether a success ever happened. */}
                  {(() => {
                    if (s.lastStatus === 'running') return null;
                    const last = s.recentRuns?.[0];
                    const status =
                      last?.status ??
                      (s.lastStatus === 'success' || s.lastStatus === 'error' || s.lastStatus === 'cancelled'
                        ? s.lastStatus
                        : null);
                    if (!status) return null; // never run yet → nothing to show
                    const when = last?.finishedAt ?? s.lastRunAt ?? undefined;
                    const message = last?.message ?? s.lastMessage ?? undefined;
                    const tip = `${status}${when ? ` · ${relTime(when)}` : ''}${message ? ` · ${message}` : ''}`;
                    return (
                      <div className="mt-1.5 flex items-center gap-1.5 text-xs text-[color:var(--muted)]">
                        <span
                          className="h-1.5 w-1.5 shrink-0 cursor-help rounded-full"
                          style={{ background: RUN_DOT[status] }}
                          title={tip}
                        />
                        <span>
                          {s.lastSuccessAt ? `Last success ${relTime(s.lastSuccessAt)}` : 'No successful run yet'}
                        </span>
                      </div>
                    );
                  })()}

                  {s.lastStatus === 'running' && s.progress ? (
                    <div className="mt-1.5">
                      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-[color:var(--panel-2)]">
                        {s.progress.totalBytes ? (
                          <div
                            className="h-full rounded-full bg-[color:var(--accent)] transition-all"
                            style={{ width: `${Math.min(100, (s.progress.doneBytes / s.progress.totalBytes) * 100)}%` }}
                          />
                        ) : (
                          // Streaming catalog engine: total isn't known up front, so a
                          // sliding indeterminate bar signals activity (no fake %).
                          <div className="pd-indeterminate" />
                        )}
                      </div>
                      <p className="clip tnum mt-1 text-xs text-[color:var(--muted)]" title={s.progress.current}>
                        {s.progress.totalBytes
                          ? `${s.progress.doneFiles}/${s.progress.totalFiles} files · ${formatBytes(s.progress.doneBytes)}/${formatBytes(s.progress.totalBytes)}`
                          : `${s.progress.doneFiles.toLocaleString()} uploaded · ${formatBytes(s.progress.doneBytes)}`}
                        {s.progress.bytesPerSec ? ` · ${formatBytes(s.progress.bytesPerSec)}/s` : ''}
                        {' · '}
                        {s.progress.current}
                      </p>
                    </div>
                  ) : (
                    s.lastMessage && (
                      <p className="clip mt-1 text-[0.8125rem] text-[color:var(--muted)]" title={s.lastMessage}>
                        {s.lastMessage}
                      </p>
                    )
                  )}

                  {/* "Check on Drive": a background job on the server; shown like a run. */}
                  {s.check?.progress ? (
                    <div className="mt-1.5" role="status">
                      <div className="relative h-1 w-full overflow-hidden rounded-full bg-[color:var(--panel-2)]">
                        <div
                          className="h-full rounded-full bg-[color:var(--signal-info)] transition-all"
                          style={{ width: `${Math.min(100, (s.check.progress.checked / Math.max(1, s.check.progress.total)) * 100)}%`, opacity: s.check.progress.paused || s.check.progress.waiting ? 0.5 : 1 }}
                        />
                      </div>
                      <p className="tnum mt-1 flex flex-wrap items-center gap-x-2 text-xs text-[color:var(--muted)]">
                        <button type="button" className="hover:underline" onClick={() => setChecking({ id: s.id, name: s.name })}>
                          {checkProgressLine(s.check.progress)}
                        </button>
                        <button type="button" className="hover:underline" style={{ color: 'var(--signal-danger)' }} onClick={() => stopCheck(s.id)}>
                          Stop check
                        </button>
                      </p>
                    </div>
                  ) : (
                    s.check?.last && (
                      <p className="mt-1 text-xs">
                        <button
                          type="button"
                          className="hover:underline"
                          style={{ color: s.check.last.ok || s.check.last.cancelled || s.check.last.changed ? 'var(--muted)' : 'var(--signal-danger)' }}
                          onClick={() => setChecking({ id: s.id, name: s.name })}
                        >
                          {s.check.last.ok
                            ? `Checked on Drive ${relTime(s.check.last.at)}: everything matches`
                            : s.check.last.cancelled
                              ? `Check on Drive stopped ${relTime(s.check.last.at)} after ${s.check.last.checkedNodes.toLocaleString('en')} of ${(s.check.last.total ?? s.check.last.checkedNodes).toLocaleString('en')} items`
                              : s.check.last.failed
                                ? `Check on Drive ${relTime(s.check.last.at)} could not run. Show details`
                                : s.check.last.changed
                                  ? `Drive changed during the check ${relTime(s.check.last.at)}. Check again`
                                  : `Check on Drive ${relTime(s.check.last.at)} found problems. Show details`}
                        </button>
                      </p>
                    )
                  )}

                  {/* Proton allows a limited number of items per Drive folder; bigger
                      local folders continue in "<name> · part N" next to it. Nothing is
                      skipped — this only explains the extra folders on Drive. */}
                  {(() => {
                    const sp = s.splitFolders ?? [];
                    if (sp.length === 0) return null;
                    const open = !!openSplits[s.id];
                    const shown = (rel: string) => (rel.startsWith(`${s.targetSubfolder}/`) ? rel.slice(s.targetSubfolder.length + 1) : rel);
                    return (
                      <div className="mt-1.5">
                        <button
                          type="button"
                          onClick={() => setOpenSplits((o) => ({ ...o, [s.id]: !o[s.id] }))}
                          className="inline-flex items-center gap-1 text-xs text-[color:var(--muted)] hover:underline"
                          aria-expanded={open}
                        >
                          <span aria-hidden>{open ? '▾' : '▸'}</span>
                          {sp.length}
                          {sp.length >= 50 ? '+' : ''} large folder{sp.length === 1 ? '' : 's'} split on Drive
                        </button>
                        {open && (
                          <div className="mt-1 rounded-lg border border-[color:var(--border)] bg-[color:var(--panel-2)]/50 p-2 text-xs">
                            <p className="text-[color:var(--muted)]">
                              Proton Drive allows a limited number of items per folder (about 30,000). Everything is backed up: what does not fit
                              continues in “&lt;folder&gt; · part 2”, “· part 3”, … right next to it. A restore needs all parts.
                            </p>
                            <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto pr-1">
                              {sp.map((f) => (
                                <li key={f.rel} className="min-w-0 break-all">
                                  <span className="font-mono text-[color:var(--text)]">{shown(f.rel)}</span>
                                  <span className="text-[color:var(--muted)]"> → {f.parts} parts</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Skipped-files panel: files the last run couldn't back up (name
                      unsupported / unreadable). Skipping is never fatal — the rest
                      still uploads — so this is informational, tucked behind a toggle.
                      Paths wrap (not truncate) so they're fully readable on any device. */}
                  {(() => {
                    if (s.lastStatus === 'running') return null;
                    const sk = s.recentRuns?.[0]?.skipped ?? [];
                    if (sk.length === 0) return null;
                    const open = !!openSkips[s.id];
                    const more = sk.length >= 100; // the engine caps the sample at 100
                    return (
                      <div className="mt-1.5">
                        <button
                          type="button"
                          onClick={() => setOpenSkips((o) => ({ ...o, [s.id]: !o[s.id] }))}
                          className="inline-flex items-center gap-1 text-xs hover:underline"
                          style={{ color: 'var(--signal-warning)' }}
                          aria-expanded={open}
                        >
                          <span aria-hidden>{open ? '▾' : '▸'}</span>
                          {sk.length}
                          {more ? '+' : ''} file{sk.length === 1 ? '' : 's'} skipped
                        </button>
                        {open && (
                          <div className="mt-1 rounded-lg border border-[color:var(--border)] bg-[color:var(--panel-2)]/50 p-2 text-xs">
                            <p className="text-[color:var(--muted)]">
                              Skipped — everything else was backed up, and a backup is never paused or stopped for these:
                            </p>
                            <ul className="mt-1.5 max-h-40 space-y-1.5 overflow-y-auto pr-1">
                              {sk.map((f) => (
                                <li key={f.rel} className="min-w-0">
                                  <div className="break-all font-mono text-[color:var(--text)]">{f.rel}</div>
                                  <div className="break-all text-[color:var(--muted)]">{f.reason}</div>
                                </li>
                              ))}
                              {more && (
                                <li className="text-[color:var(--muted)]">… and more (showing the first {sk.length})</li>
                              )}
                            </ul>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>
              {previews[s.id] &&
                (() => {
                  const p = previews[s.id];
                  return (
                    <div className="mt-2 rounded-lg border border-[color:var(--border)] bg-[color:var(--panel-2)]/50 p-2.5 text-[0.8125rem]">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-[color:var(--text)]">Preview · nothing was changed</span>
                        <button
                          onClick={() => closePreview(s.id)}
                          className="text-[color:var(--muted)] hover:text-[color:var(--text)]"
                          aria-label="Close preview"
                        >
                          ✕
                        </button>
                      </div>
                      <p className="tnum mt-1 text-[color:var(--muted)]">
                        <strong className="text-[color:var(--text)]">{p.wouldUploadCount.toLocaleString()}</strong> to
                        upload ({formatBytes(p.wouldUploadBytes)}) ·{' '}
                        {p.unchangedCount.toLocaleString()} unchanged
                      </p>
                      {p.mode === 'mirror' &&
                        (p.deletionWouldSkip ? (
                          <p className="mt-1" style={{ color: 'var(--signal-warning)' }}>
                            Deletion would be skipped for safety: {p.deletionWouldSkip}
                          </p>
                        ) : p.wouldDeleteCount > 0 ? (
                          <div className="mt-1.5">
                            <p style={{ color: 'var(--signal-danger)' }}>
                              {p.wouldDeleteCount.toLocaleString()} item{p.wouldDeleteCount === 1 ? '' : 's'} on Drive
                              would be deleted (gone locally):
                            </p>
                            <ul className="mt-1 max-h-32 space-y-0.5 overflow-auto pr-1 font-mono text-xs text-[color:var(--muted)]">
                              {p.wouldDelete.map((r) => (
                                <li key={r} className="clip" title={r}>
                                  {r}
                                </li>
                              ))}
                              {p.wouldDeleteTruncated && (
                                <li className="text-[color:var(--muted)]">
                                  … and {(p.wouldDeleteCount - p.wouldDelete.length).toLocaleString()} more
                                </li>
                              )}
                            </ul>
                          </div>
                        ) : (
                          <p className="mt-1 text-[color:var(--muted)]">Nothing on Drive would be deleted.</p>
                        ))}
                    </div>
                  );
                })()}
              </>
            )}
          </li>
        );
      })}
    </ul>
    </>
  );
}
