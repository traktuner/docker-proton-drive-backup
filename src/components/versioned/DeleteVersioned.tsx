'use client';

import { useEffect, useState, type RefObject } from 'react';
import Modal from '../Modal';
import { useToast } from '../Toast';
import type { VersionedSet } from './types';

/** Delete a Versioned set (§12.5): remove from this app, or delete the backup too. */
export default function DeleteVersioned({ open, s, onClose, onDeleted, returnFocus }: { open: boolean; s: VersionedSet; onClose: () => void; onDeleted: () => void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { toast } = useToast();
  const [mode, setMode] = useState<'remove' | 'delete'>('remove');
  const [confirmed, setConfirmed] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setMode('remove');
      setConfirmed(false);
      setTyped('');
    }
  }, [open]);

  const needsCheck = mode === 'remove' && !s.keyOnDrive;
  const can = mode === 'remove' ? !needsCheck || confirmed : typed === s.name;
  const go = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/versioned-sets/${s.id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, confirmName: typed }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not delete');
      toast(mode === 'delete' ? `“${s.name}” deleted; the backup is in the Drive trash` : `“${s.name}” removed from this app`, 'info');
      onDeleted();
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const opt = (value: 'remove' | 'delete', title: string, text: string) => (
    <label className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 ${mode === value ? 'border-[color:var(--accent)]' : 'border-[color:var(--border)]'}`}>
      <input type="radio" name={`del-${s.id}`} checked={mode === value} onChange={() => setMode(value)} className="mt-[0.25em] accent-[color:var(--accent)]" />
      <span>
        <span className="font-medium">{title}</span>
        <span className="block text-[0.8125rem] text-[color:var(--muted)]">{text}</span>
      </span>
    </label>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      id={`del-${s.id}`}
      title={`Delete “${s.name}”`}
      returnFocus={returnFocus}
      footer={
        <>
          <button onClick={onClose} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
            Cancel
          </button>
          <button onClick={go} disabled={!can || busy} className="pbtn pbtn--danger px-4 py-1.5 text-sm">
            {busy ? 'Working…' : mode === 'delete' ? 'Delete backup' : 'Remove'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {opt('remove', 'Remove from this app', 'You need the recovery key to use this backup again. The backup stays on Drive.')}
        {opt('delete', 'Delete the backup and all versions', 'Everything moves to the Drive trash.')}
        {needsCheck && (
          <label className="flex cursor-pointer items-start gap-2">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-[0.2em] h-[1.1em] w-[1.1em] accent-[color:var(--accent)]" />
            There is no copy of the recovery key on Drive. I saved the recovery key, or I do not need this backup again.
          </label>
        )}
        {mode === 'delete' && (
          <div className="space-y-1">
            <label htmlFor={`dt-${s.id}`} className="text-[0.8125rem] text-[color:var(--muted)]">
              Type <span className="font-medium text-[color:var(--text)]">{s.name}</span> to confirm
            </label>
            <input id={`dt-${s.id}`} value={typed} onChange={(e) => setTyped(e.target.value)} className="w-full pfield px-3 py-2" autoComplete="off" />
          </div>
        )}
      </div>
    </Modal>
  );
}
