'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import Modal from '../Modal';

/**
 * "Save your recovery key" (§12.1). The key is in a read-only field, selected on
 * focus. "Create set" stays disabled until "I saved the recovery key." is ticked.
 * Escape and Cancel create nothing.
 */
export default function RecoveryKeyModal({
  open,
  recoveryKey,
  fileUrl,
  keyOnDrive,
  onKeyOnDrive,
  onCancel,
  onCreate,
  busy,
  returnFocus,
}: {
  open: boolean;
  recoveryKey: string;
  fileUrl: string;
  keyOnDrive: boolean;
  onKeyOnDrive: (v: boolean) => void;
  onCancel: () => void;
  onCreate: () => void;
  busy: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState<'yes' | 'manual' | null>(null);
  // The key is selected when the dialog opens (focus starts in the field).
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => field.current === document.activeElement && field.current?.select(), 60);
    return () => clearTimeout(t);
  }, [open]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopied('yes');
    } catch {
      // http:// in the LAN: no clipboard API. Select the key for a manual copy.
      field.current?.focus();
      field.current?.select();
      setCopied('manual');
    }
  };

  return (
    <Modal
      open={open}
      onClose={onCancel}
      id="recovery-key"
      title="Save your recovery key"
      initialFocus={field}
      returnFocus={returnFocus}
      backdropCloses={false}
      footer={
        <>
          <button onClick={onCancel} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
            Cancel
          </button>
          <button onClick={onCreate} disabled={!saved || busy} className="pbtn pbtn--solid px-4 py-1.5 text-sm">
            {busy ? 'Creating…' : 'Create set'}
          </button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        <p className="font-medium">Without this key, nobody can restore this backup, not even you.</p>
        <div className="space-y-2">
          <label htmlFor="recovery-key-field" className="block text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]">
            Recovery key
          </label>
          <textarea
            id="recovery-key-field"
            ref={field}
            readOnly
            rows={2}
            value={recoveryKey}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full resize-none pfield px-3 py-2 font-mono text-[0.875rem] leading-relaxed tracking-wide"
            spellCheck={false}
          />
          <div className="flex flex-wrap gap-2">
            <button onClick={copy} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]">
              Copy
            </button>
            <a href={fileUrl} download className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]">
              Download recovery file
            </a>
          </div>
          <p className="min-h-[1.25rem] text-xs text-[color:var(--muted)]" aria-live="polite">
            {copied === 'yes' ? 'Copied.' : copied === 'manual' ? 'This browser does not allow copying here. The key is selected: copy it with Ctrl+C or ⌘C.' : ''}
          </p>
        </div>
        <label className="flex cursor-pointer items-start gap-2">
          <input type="checkbox" checked={keyOnDrive} onChange={(e) => onKeyOnDrive(e.target.checked)} className="mt-[0.2em] h-[1.1em] w-[1.1em] shrink-0 accent-[color:var(--accent)]" />
          <span>
            Also keep a copy in your Proton Drive
            <span className="block text-xs text-[color:var(--muted)]">Anyone you share this folder with can also open the backup.</span>
          </span>
        </label>
        <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-[color:var(--border)] p-2.5">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="h-[1.1em] w-[1.1em] shrink-0 accent-[color:var(--accent)]" />
          I saved the recovery key.
        </label>
      </div>
    </Modal>
  );
}
