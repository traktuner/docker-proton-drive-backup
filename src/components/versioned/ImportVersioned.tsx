'use client';

import { useEffect, useState, type RefObject } from 'react';
import Modal from '../Modal';
import { useToast } from '../Toast';
import { targetLabel } from '@/lib/format';

/**
 * Import an existing Versioned backup (§12.5): pick the "(versioned)" folder in
 * the Drive folder that is open on the right, give the recovery key or the
 * recovery file. Sources ticked on the left become the set's sources (optional:
 * without sources the set can still be browsed and restored).
 */
export default function ImportVersioned({ open, onClose, onImported, drivePath, sources, returnFocus }: { open: boolean; onClose: () => void; onImported: () => void; drivePath: string; sources: string[]; returnFocus?: RefObject<HTMLElement | null> }) {
  const { toast } = useToast();
  const [folders, setFolders] = useState<string[] | null>(null);
  const [folder, setFolder] = useState('');
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [foreign, setForeign] = useState(false);

  // The open Drive folder may itself be the backup folder.
  const inside = /\(versioned\)$/.test(drivePath.split('/').pop() ?? '');
  const parent = inside ? drivePath.slice(0, drivePath.lastIndexOf('/')) || '/' : drivePath;

  useEffect(() => {
    if (!open) return;
    setError(null);
    setForeign(false);
    setSecret('');
    setFileName(null);
    setFolders(null);
    fetch(`/api/drive/list?path=${encodeURIComponent(parent)}`)
      .then((r) => r.json())
      .then((d) => {
        const f = ((d.entries ?? []) as { name: string; type: string }[]).filter((e) => e.type === 'folder' && /\(versioned\)$/.test(e.name)).map((e) => e.name);
        setFolders(f);
        const pick = inside ? (drivePath.split('/').pop() ?? '') : (f[0] ?? '');
        setFolder(pick);
        setName(pick.replace(/ \(versioned\)$/, ''));
      })
      .catch(() => setFolders([]));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (takeOver = false) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/versioned-sets/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, targetPath: parent, folderName: folder, sourcePaths: sources, secret, takeOver }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.status === 409 && d.foreign) {
        setForeign(true);
        setError(d.error);
        return;
      }
      if (!res.ok) throw new Error(d.error || 'Import failed');
      toast(`“${name}” imported. Preparing the local data…`, 'success');
      onImported();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      id="import-versioned"
      title="Import existing versioned backup"
      returnFocus={returnFocus}
      footer={
        <>
          <button onClick={onClose} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
            Cancel
          </button>
          {foreign ? (
            <button onClick={() => submit(true)} disabled={busy} className="pbtn pbtn--danger px-4 py-1.5 text-sm">
              Take over
            </button>
          ) : (
            <button onClick={() => submit(false)} disabled={busy || !folder || !name.trim() || !secret.trim()} className="pbtn pbtn--solid px-4 py-1.5 text-sm">
              {busy ? 'Checking…' : 'Import'}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4 text-sm">
        <div className="space-y-1">
          <label htmlFor="imp-folder" className="block text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]">
            Backup folder in {targetLabel(parent)}
          </label>
          {folders === null ? (
            <p className="text-[color:var(--muted)]">Looking for versioned backups…</p>
          ) : folders.length === 0 && !inside ? (
            <p className="text-[color:var(--muted)]">No “(versioned)” folder here. Open the Drive folder that holds the backup on the right, then try again.</p>
          ) : (
            <select id="imp-folder" value={folder} onChange={(e) => setFolder(e.target.value)} className="w-full pfield px-2 py-1.5">
              {(inside ? [folder] : folders).map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="space-y-1">
          <label htmlFor="imp-name" className="block text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]">
            Name in this app
          </label>
          <input id="imp-name" value={name} onChange={(e) => setName(e.target.value)} className="w-full pfield px-3 py-2" />
        </div>
        <div className="space-y-1">
          <label htmlFor="imp-key" className="block text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]">
            Recovery key
          </label>
          <input id="imp-key" value={fileName ? '' : secret} disabled={!!fileName} onChange={(e) => setSecret(e.target.value)} placeholder={fileName ? `From ${fileName}` : 'abcd-efgh-…'} className="w-full pfield px-3 py-2 font-mono" autoComplete="off" spellCheck={false} />
          <label className="pbtn pbtn--ghost inline-flex cursor-pointer px-3 py-1.5 text-[0.8125rem]">
            Or choose the recovery file…
            <input
              type="file"
              accept=".txt,text/plain"
              className="sr-only"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                setSecret(await f.text());
                setFileName(f.name);
              }}
            />
          </label>
        </div>
        <p className="text-xs text-[color:var(--muted)]">
          {sources.length ? `${sources.length} source folder(s) ticked on the left become the sources of this set.` : 'No source folder is ticked on the left: you can browse and restore, and add sources later under Edit.'}
        </p>
        {error && (
          <p className="text-[0.8125rem]" style={{ color: foreign ? 'var(--signal-warning)' : 'var(--signal-danger)' }} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
