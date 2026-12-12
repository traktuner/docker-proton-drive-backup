'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

/**
 * The shared dialog (docs/design/versioned-backup.md §12): role="dialog",
 * aria-modal, a focus trap, Escape, focus returns to where it was (or to
 * `returnFocus`), background scroll locked, and the Proton scale-in/out animation
 * (proton-modal / proton-dialog in globals.css).
 */
export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** id prefix for aria-labelledby. */
  id: string;
  children: ReactNode;
  footer?: ReactNode;
  /** Element focused when the dialog opens (default: the first focusable). */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Element focused when the dialog closes (default: the element focused before). */
  returnFocus?: RefObject<HTMLElement | null>;
  /** Tailwind max-width class of the dialog. */
  width?: string;
  /** Fixed height (large dialogs such as the versions browser). */
  tall?: boolean;
  /** Clicking the backdrop closes (default true). */
  backdropCloses?: boolean;
  /** Classes of the body (default: padded, scrolling). */
  bodyClass?: string;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function Modal({
  open,
  onClose,
  title,
  id,
  children,
  footer,
  initialFocus,
  returnFocus,
  width = 'max-w-lg',
  tall = false,
  backdropCloses = true,
  bodyClass = 'min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5',
}: ModalProps) {
  const [mounted, setMounted] = useState(false);
  const [shown, setShown] = useState(open);
  const [closing, setClosing] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const before = useRef<HTMLElement | null>(null);
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (open) {
      before.current = (document.activeElement as HTMLElement) ?? null;
      setShown(true);
      setClosing(false);
    } else if (shown) {
      setClosing(true);
      const t = setTimeout(() => finish(), 400); // fallback when animationend never fires
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const finish = useCallback(() => {
    setShown(false);
    setClosing(false);
    const target = returnFocus?.current ?? before.current;
    if (target && document.contains(target)) target.focus();
  }, [returnFocus]);

  // Initial focus once the dialog is in the DOM (the portal renders after mount).
  useEffect(() => {
    if (!mounted || !shown || closing) return;
    const t = setTimeout(() => {
      const el = initialFocus?.current ?? dialog.current?.querySelector<HTMLElement>(FOCUSABLE);
      el?.focus();
    }, 0);
    return () => clearTimeout(t);
  }, [mounted, shown, closing, initialFocus]);

  // Unmounted while open (the parent dropped it): still give the focus back.
  const returnRef = useRef(returnFocus);
  returnRef.current = returnFocus;
  useEffect(
    () => () => {
      const target = returnRef.current?.current ?? before.current;
      if (target && document.contains(target) && !document.activeElement?.closest?.('[role=dialog]')) setTimeout(() => target.focus(), 0);
    },
    [],
  );

  // Scroll lock.
  useEffect(() => {
    if (!shown) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [shown]);

  // Keys anywhere on the page while the dialog is open (a click on dialog text moves
  // the focus to <body>): Escape closes, Tab goes back into the dialog.
  useEffect(() => {
    if (!shown || closing) return;
    const onDoc = (e: KeyboardEvent) => {
      if (dialog.current?.contains(document.activeElement)) return; // handled below
      if (e.key === 'Escape') onClose();
      else if (e.key === 'Tab') {
        e.preventDefault();
        dialog.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
      }
    };
    document.addEventListener('keydown', onDoc);
    return () => document.removeEventListener('keydown', onDoc);
  }, [shown, closing, onClose]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab' || !dialog.current) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null || x === document.activeElement);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  if (!mounted || !shown) return null;
  return createPortal(
    <div
      className={`proton-modal ${closing ? 'proton-modal--out' : ''} fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto p-3 sm:items-center sm:p-4`}
      style={{ background: 'var(--backdrop-norm)', backdropFilter: 'blur(0.5rem)', WebkitBackdropFilter: 'blur(0.5rem)' }}
      onMouseDown={(e) => {
        if (backdropCloses && e.target === e.currentTarget) onClose();
      }}
      onKeyDown={onKeyDown}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        className={`proton-dialog ${closing ? 'proton-dialog--out' : ''} my-auto flex w-full ${width} ${tall ? 'h-[min(46rem,calc(100dvh-1.5rem))]' : 'max-h-[calc(100dvh-1.5rem)]'} flex-col overflow-hidden rounded-xl border border-[color:var(--border)] bg-[color:var(--panel)] text-[color:var(--text)]`}
        style={{ boxShadow: 'var(--shadow-lifted)' }}
        onAnimationEnd={(e) => {
          if (closing && e.animationName.endsWith('-out')) finish();
        }}
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.07] px-4 py-3 sm:px-5 sm:py-4">
          <h2 id={`${id}-title`} className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">
            {title}
          </h2>
          <button onClick={onClose} aria-label="Close" className="pbtn pbtn--ghost shrink-0 p-1.5 text-[color:var(--muted)] hover:text-[color:var(--text)]">
            ✕
          </button>
        </div>
        <div className={bodyClass}>{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/[0.07] px-4 py-3 sm:px-5">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
