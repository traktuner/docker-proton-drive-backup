'use client';

import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import Modal from '../Modal';
import FilePane, { type PaneEntry, type SelectionApi } from '../FilePane';
import { useToast } from '../Toast';
import { fmtBytes, type VersionedSet } from './types';

interface Version {
  snapshotId: string;
  time: number;
  addedBytes: number | null;
  files: number | null;
  bytes: number | null;
  indexed: boolean;
}
interface TreeEntry {
  path: string;
  name: string;
  kind: string;
  size: number | null;
}

const toPane = (e: TreeEntry): PaneEntry => ({ id: e.path, name: e.name, type: e.kind === 'dir' ? 'folder' : 'file', size: e.size ?? undefined });
const BLOB_LIMIT = 1e9; // larger downloads go straight to the browser (no progress, no cancel)

/** Versions (§12.3): version list on the left, the file tree on the right. */
export default function VersionsBrowser({ s, onClose, returnFocus }: { s: VersionedSet; onClose: () => void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(true);
  const [list, setList] = useState<Version[] | null>(null);
  const [restoreVolume, setRestoreVolume] = useState(false);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [snap, setSnap] = useState<string | null>(null);
  const [preparing, setPreparing] = useState<{ done: number; total: number } | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<Map<string, 'file' | 'folder'>>(new Map());
  const [summary, setSummary] = useState<{ files: number; folders: number; bytes: number; totalFiles: number } | null>(null);
  const [download, setDownload] = useState<{ ctrl: AbortController; got: number } | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [fileVersions, setFileVersions] = useState<{ path: string; rows: { snapshotId: string; time: number; size: number | null }[] | null; error?: string } | null>(null);

  const close = () => setOpen(false);
  useEffect(() => {
    if (!open) {
      const t = setTimeout(onClose, 250);
      return () => clearTimeout(t);
    }
  }, [open, onClose]);

  useEffect(() => {
    fetch(`/api/versioned-sets/${s.id}/versions`)
      .then((r) => r.json())
      .then((d) => {
        setList(d.versions ?? []);
        setRestoreVolume(!!d.restoreVolume);
        setCleaningUp(!!d.cleaningUp);
        if (d.versions?.length) setSnap(d.versions[0].snapshotId);
      })
      .catch(() => setList([]));
  }, [s.id]);

  // Wait for the versions index of the chosen version.
  useEffect(() => {
    if (!snap) return;
    let live = true;
    setReady(false);
    setPreparing(null);
    setIndexError(null);
    setSelected(new Map());
    const poll = async () => {
      const r = await fetch(`/api/versioned-sets/${s.id}/tree?snapshot=${snap}&path=/`);
      const d = await r.json().catch(() => ({}));
      if (!live) return;
      if (r.status === 202) {
        setPreparing(d.preparing);
        setTimeout(poll, 1000);
      } else if (!r.ok) setIndexError(d.error || 'The file list could not be prepared.');
      else {
        setPreparing(null);
        setReady(true);
      }
    };
    void poll();
    return () => {
      live = false;
    };
  }, [snap, s.id]);

  const load = useCallback(
    async (p: string) => {
      const d = await fetch(`/api/versioned-sets/${s.id}/tree?snapshot=${snap}&path=${encodeURIComponent(p)}`).then((r) => r.json());
      if (d.error) throw new Error(d.error);
      return { entries: (d.entries as TreeEntry[]).map(toPane) };
    },
    [s.id, snap],
  );
  const search = useCallback(
    async (q: string) => {
      const d = await fetch(`/api/versioned-sets/${s.id}/tree?snapshot=${snap}&q=${encodeURIComponent(q)}`).then((r) => r.json());
      return ((d.entries ?? []) as TreeEntry[]).map(toPane);
    },
    [s.id, snap],
  );

  const selection = useMemo<SelectionApi>(
    () => ({
      getState: (p) => (selected.has(p) ? 'checked' : 'unchecked'),
      toggle: (p, isFolder) =>
        setSelected((prev) => {
          const n = new Map(prev);
          if (n.has(p)) n.delete(p);
          else n.set(p, isFolder ? 'folder' : 'file');
          return n;
        }),
    }),
    [selected],
  );

  useEffect(() => {
    if (!snap || selected.size === 0) return setSummary(null);
    let live = true;
    fetch(`/api/versioned-sets/${s.id}/selection`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snapshot: snap, paths: [...selected.keys()] }) })
      .then((r) => r.json())
      .then((d) => live && !d.error && setSummary(d))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [selected, snap, s.id]);

  const one = selected.size === 1 ? [...selected.entries()][0] : null;
  const downloadUrl = one && snap ? `/api/versioned-sets/${s.id}/download?snapshot=${snap}&path=${encodeURIComponent(one[0])}&kind=${one[1] === 'folder' ? 'zip' : 'file'}` : null;

  const startDownload = async () => {
    if (!downloadUrl || !one) return;
    const name = (one[0].split('/').pop() || s.name) + (one[1] === 'folder' ? '.zip' : '');
    if ((summary?.bytes ?? 0) > BLOB_LIMIT) {
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = name;
      a.click();
      return;
    }
    const ctrl = new AbortController();
    setDownload({ ctrl, got: 0 });
    try {
      const res = await fetch(downloadUrl, { signal: ctrl.signal });
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || 'Download failed');
      const reader = res.body.getReader();
      const parts: Uint8Array[] = [];
      let got = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.byteLength;
        setDownload({ ctrl, got });
      }
      const url = URL.createObjectURL(new Blob(parts as BlobPart[]));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      if (!ctrl.signal.aborted) toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setDownload(null);
    }
  };

  const restore = async () => {
    setConfirmRestore(false);
    const res = await fetch(`/api/versioned-sets/${s.id}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snapshot: snap, paths: [...selected.keys()] }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return toast(d.error || 'Restore failed', 'error');
    toast(`Restoring into ${d.target}`, 'info', { label: 'Copy path', onClick: () => void navigator.clipboard?.writeText(d.target).catch(() => {}) });
    close();
  };

  const showFileVersions = async (p: string) => {
    setFileVersions({ path: p, rows: null });
    const r = await fetch(`/api/versioned-sets/${s.id}/file-versions?path=${encodeURIComponent(p)}`);
    const d = await r.json().catch(() => ({}));
    setFileVersions({ path: p, rows: r.ok ? d.versions : [], error: r.ok ? undefined : d.error });
  };

  const byMonth = useMemo(() => {
    const m = new Map<string, Version[]>();
    for (const v of list ?? []) {
      const k = new Date(v.time).toLocaleDateString([], { year: 'numeric', month: 'long' });
      m.set(k, [...(m.get(k) ?? []), v]);
    }
    return [...m.entries()];
  }, [list]);

  const vLabel = (v: Version) => `${new Date(v.time).toLocaleDateString([], { day: 'numeric', month: 'short' })} ${new Date(v.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const selText = summary
    ? `${summary.files ? `${summary.files} file${summary.files === 1 ? '' : 's'}` : ''}${summary.files && summary.folders ? ', ' : ''}${summary.folders ? `${summary.folders} folder${summary.folders === 1 ? '' : 's'}` : ''} · ${fmtBytes(summary.bytes)}`
    : selected.size
      ? `${selected.size} selected`
      : 'Nothing selected';
  const blocked = cleaningUp ? 'Clean-up is running. Download and restore are available when it finishes.' : null;

  return (
    <Modal
      open={open}
      onClose={close}
      id={`versions-${s.id}`}
      title={`Versions of “${s.name}”`}
      width="max-w-6xl"
      tall
      returnFocus={returnFocus}
      footer={
        list?.length ? (
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className="tnum text-[0.8125rem] text-[color:var(--muted)]" aria-live="polite">
              {selText}
            </span>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {download ? (
                <>
                  <span className="text-[0.8125rem] text-[color:var(--muted)]">Preparing download… {download.got ? fmtBytes(download.got) : ''}</span>
                  <button onClick={() => download.ctrl.abort()} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  {selected.size > 1 && <span className="text-xs text-[color:var(--muted)]">Select one file or one folder to download.</span>}
                  {one?.[1] === 'folder' && (summary?.bytes ?? 0) > 2e9 && <span className="text-xs text-[color:var(--signal-warning)]">Large folder: “Restore to folder” is faster.</span>}
                  <button onClick={startDownload} disabled={!one || !!blocked || !ready} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
                    Download
                  </button>
                  {confirmRestore ? (
                    <span className="flex items-center gap-2 text-[0.8125rem]">
                      Restore {summary?.totalFiles?.toLocaleString() ?? ''} file(s) into a new folder under /restore?
                      <button onClick={restore} className="pbtn pbtn--solid px-3 py-1.5 text-sm">
                        Restore
                      </button>
                      <button onClick={() => setConfirmRestore(false)} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
                        No
                      </button>
                    </span>
                  ) : (
                    <button
                      onClick={() => setConfirmRestore(true)}
                      disabled={!restoreVolume || selected.size === 0 || !!blocked || !ready}
                      title={!restoreVolume ? 'Add a /restore volume to restore into a folder. Download works without it.' : undefined}
                      className="pbtn pbtn--solid px-3 py-1.5 text-sm"
                    >
                      Restore to folder…
                    </button>
                  )}
                </>
              )}
            </div>
            {!restoreVolume && <p className="w-full text-xs text-[color:var(--muted)] sm:hidden">Add a /restore volume to restore into a folder. Download works without it.</p>}
          </div>
        ) : undefined
      }
    >
      {list === null ? (
        <p className="text-sm text-[color:var(--muted)]">Loading…</p>
      ) : list.length === 0 ? (
        <p className="text-sm text-[color:var(--muted)]">No versions yet.</p>
      ) : (
        <div className="flex h-full min-h-0 flex-col gap-3 md:flex-row">
          {/* Phone: a select above the tree. */}
          <select value={snap ?? ''} onChange={(e) => setSnap(e.target.value)} className="pfield px-2 py-1.5 text-sm md:hidden" aria-label="Version">
            {list.map((v) => (
              <option key={v.snapshotId} value={v.snapshotId}>
                {vLabel(v)} · +{fmtBytes(v.addedBytes)}
              </option>
            ))}
          </select>
          <nav aria-label="Versions" className="hidden min-h-0 w-60 shrink-0 overflow-y-auto rounded-xl border border-[color:var(--border)] md:block">
            {byMonth.map(([month, vs]) => (
              <div key={month}>
                <h3 className="sticky top-0 bg-[color:var(--panel)] px-3 py-1.5 text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]">{month}</h3>
                <ul>
                  {vs.map((v) => (
                    <li key={v.snapshotId}>
                      <button
                        onClick={() => setSnap(v.snapshotId)}
                        aria-current={snap === v.snapshotId ? 'true' : undefined}
                        className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm ${snap === v.snapshotId ? 'bg-[color:var(--accent)]/15' : 'hover:bg-[color:var(--interaction-default-hover)]'}`}
                      >
                        <span>{vLabel(v)}</span>
                        <span className="tnum text-xs text-[color:var(--muted)]">+{fmtBytes(v.addedBytes)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
          <div className="flex min-h-[18rem] min-w-0 flex-1 flex-col gap-2">
            {blocked && <p className="text-[0.8125rem]" style={{ color: 'var(--signal-warning)' }}>{blocked}</p>}
            {indexError ? (
              <p className="text-sm" style={{ color: 'var(--signal-danger)' }}>{indexError}</p>
            ) : !ready ? (
              <div className="flex flex-1 items-center justify-center rounded-xl border border-[color:var(--border)] p-6 text-center text-sm text-[color:var(--muted)]" role="status">
                Preparing the file list for this version…{preparing && preparing.done > 0 ? ` ${preparing.done.toLocaleString()} of ${Math.max(preparing.total, preparing.done).toLocaleString()}` : ''}
              </div>
            ) : (
              <div className="min-h-0 flex-1">
                <FilePane
                  key={snap}
                  title="Files"
                  badge="Version"
                  rootLabel={s.name}
                  load={load}
                  selection={selection}
                  search={search}
                  searchPlaceholder="Search in this version"
                  fill
                  bare
                  entryExtra={(e) =>
                    e.type === 'file' ? (
                      <button onClick={() => showFileVersions(e.id)} className="shrink-0 text-xs text-[color:var(--muted)] underline-offset-2 hover:text-[color:var(--text)] hover:underline" title="Versions of this file">
                        Versions
                      </button>
                    ) : null
                  }
                />
              </div>
            )}
            {fileVersions && (
              <div className="rounded-xl border border-[color:var(--border)] p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="clip font-medium" title={fileVersions.path}>
                    Versions of {fileVersions.path.split('/').pop()}
                  </span>
                  <button onClick={() => setFileVersions(null)} aria-label="Close" className="text-[color:var(--muted)] hover:text-[color:var(--text)]">
                    ✕
                  </button>
                </div>
                {fileVersions.rows === null ? (
                  <p className="mt-1 text-[color:var(--muted)]" role="status">
                    Searching versions…
                  </p>
                ) : fileVersions.error ? (
                  <p className="mt-1" style={{ color: 'var(--signal-danger)' }}>{fileVersions.error}</p>
                ) : (
                  <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto">
                    {fileVersions.rows.map((r) => (
                      <li key={r.snapshotId} className="flex items-center justify-between gap-2">
                        <span className="tnum">
                          {new Date(r.time).toLocaleString()} · {fmtBytes(r.size)}
                        </span>
                        <a href={`/api/versioned-sets/${s.id}/download?snapshot=${r.snapshotId}&path=${encodeURIComponent(fileVersions.path)}&kind=file`} className="text-xs underline" style={{ color: 'var(--accent-2)' }} download>
                          Download
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
