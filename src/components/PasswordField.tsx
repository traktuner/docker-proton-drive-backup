'use client';

import { forwardRef, useState, type InputHTMLAttributes } from 'react';

function Eye({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="h-[1.125rem] w-[1.125rem]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
      {!open && <path d="M3 3l18 18" />}
    </svg>
  );
}

/** A password input with a show/hide toggle, styled like the app's other fields. */
const PasswordField = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { invalid?: boolean }>(
  function PasswordField({ className = '', invalid, ...props }, ref) {
    const [shown, setShown] = useState(false);
    return (
      <div className="relative">
        <input
          ref={ref}
          type={shown ? 'text' : 'password'}
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          aria-invalid={invalid || undefined}
          className={`pfield w-full py-2.5 pl-3 pr-11 text-sm ${invalid ? '!border-[color:var(--signal-danger)]' : ''} ${className}`}
          {...props}
        />
        <button
          type="button"
          onClick={() => setShown((s) => !s)}
          aria-label={shown ? 'Hide password' : 'Show password'}
          aria-pressed={shown}
          className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-lg text-[color:var(--muted)] hover:text-[color:var(--text)]"
        >
          <Eye open={!shown} />
        </button>
      </div>
    );
  },
);
export default PasswordField;
