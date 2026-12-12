'use client';

import { useEffect, useState } from 'react';
import Modal from './Modal';
import { useToast } from './Toast';
import { formatBytes } from '@/lib/format';

interface Revision {
  uid: string;
  active: boolean;
  size: number | null;
  created: number;
}

/**
 * "Earlier revisions" of a Drive file (Backup and Mirror keep each change as a
 * revision of the same file). Download one, or make it the current one again.
 * Nothing is asked from Proton until this dialog opens.
 */
export default function EarlierRevisions({ node, name, onClose }: { node: string; name: string; onClose: () => void }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(true);
  const [list, setList] = useState<Revision[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) {
      const t = setTimeout(onClose, 250);
      return () => clearTimeout(t);
    }
  }, [open, onClose]);
  const load = () =>
    fetch(`/api/drive/revisions?node=${encodeURIComponent(node)}`)
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'Could not load the revisions');
        setList(d.revisions ?? []);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => {
    void load();
  }, [node]); // eslint-disable-line react-hooks/exhaustive-deps

  const restore = async (revision: string) => {
    setBusy(true);
    try {
      const r = await fetch('/api/drive/revisions/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision, node }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Could not restore the revision');
      toast(`“${name}”: the earlier revision is the current one again`, 'success');
      setConfirm(null);
      setList(null);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      id={`revisions-${node.slice(0, 12)}`}
      title={`Earlier revisions of “${name}”`}
      width="max-w-xl"
      footer={
        <button onClick={() => setOpen(false)} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
          Close
        </button>
      }
    >
      {error ? (
        <p className="text-sm" style={{ color: 'var(--signal-danger)' }}>
          {error}
        </p>
      ) : list === null ? (
        <p className="text-sm text-[color:var(--muted)]" role="status">
          Loading earlier revisions…
        </p>
      ) : list.length <= 1 ? (
        <p className="text-sm text-[color:var(--muted)]">This file has no earlier revisions.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border)]/60 text-sm">
          {list.map((r) => (
            <li key={r.uid} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="tnum">
                {new Date(r.created).toLocaleString()} · {r.size != null ? formatBytes(r.size) : '?'}
                {r.active && <span className="ml-2 rounded px-1.5 py-0.5 text-xs" style={{ color: 'var(--signal-success)', background: 'color-mix(in srgb, var(--signal-success) 15%, transparent)' }}>current</span>}
              </span>
              <span className="flex flex-wrap items-center gap-2">
                <a href={`/api/drive/revisions/download?revision=${encodeURIComponent(r.uid)}&name=${encodeURIComponent(name)}`} download={name} className="pbtn pbtn--ghost px-2.5 py-1 text-[0.8125rem]">
                  Download
                </a>
                {!r.active &&
                  (confirm === r.uid ? (
                    <span className="flex flex-wrap items-center gap-1.5 text-[0.8125rem]">
                      Make this the current revision?
                      <button onClick={() => restore(r.uid)} disabled={busy} className="pbtn pbtn--solid px-2.5 py-1">
                        Restore
                      </button>
                      <button onClick={() => setConfirm(null)} className="pbtn pbtn--ghost px-2.5 py-1">
                        No
                      </button>
                    </span>
                  ) : (
                    <button onClick={() => setConfirm(r.uid)} className="pbtn pbtn--ghost px-2.5 py-1 text-[0.8125rem]">
                      Restore as current
                    </button>
                  ))}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-[color:var(--muted)]">
        Restoring keeps every revision. If this file is in a backup set and the file on your disk differs, the next run of that set uploads it again.
      </p>
    </Modal>
  );
}
