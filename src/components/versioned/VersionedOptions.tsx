'use client';

import type { Retention, Protection } from '@/server/archive/sets';

/** "Keep versions" and "Extra protection" (§12.1), shared by create and edit. */

export const PROTECTION_TEXT: Record<Protection, string> = {
  off: 'Off: lost data blocks cannot be rebuilt. Proton keeps your data safe; this protects against blocks you delete by mistake.',
  standard: 'Standard: any 2 of 16 lost data blocks can be rebuilt. About 13 % more space once enough data is stored, more for small backups.',
  high: 'High: any 4 of 16 lost data blocks can be rebuilt. About 25 % more space once enough data is stored, more for small backups.',
};

const label = 'block text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]';

export function KeepVersions({ value, onChange, disabled, idPrefix }: { value: Retention; onChange: (r: Retention) => void; disabled?: string | null; idPrefix: string }) {
  const custom = value.preset === 'custom';
  const num = (k: 'last' | 'daily' | 'weekly' | 'monthly' | 'yearly', text: string) => (
    <label className="flex items-center gap-1.5 text-[0.8125rem] text-[color:var(--muted)]">
      <input
        type="number"
        min={0}
        max={9999}
        value={value[k] ?? 0}
        disabled={!!disabled}
        onChange={(e) => onChange({ ...value, [k]: Math.max(0, Math.min(9999, +e.target.value || 0)) })}
        className="w-16 pfield px-2 py-1 text-sm"
      />
      {text}
    </label>
  );
  return (
    <div className="space-y-2">
      <label htmlFor={`${idPrefix}-keep`} className={label}>
        Keep versions
      </label>
      <select
        id={`${idPrefix}-keep`}
        value={value.preset}
        disabled={!!disabled}
        title={disabled ?? undefined}
        onChange={(e) => {
          const p = e.target.value as Retention['preset'];
          onChange(p === 'custom' ? { preset: 'custom', daily: 7, weekly: 4, monthly: 12, yearly: 3 } : { preset: p });
        }}
        className="w-full pfield px-2 py-1.5 text-sm"
      >
        <option value="recommended">Recommended (7 daily, 4 weekly, 12 monthly, 3 yearly)</option>
        <option value="all">Keep every version</option>
        <option value="custom">Custom…</option>
      </select>
      {custom && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {num('last', 'latest')}
          {num('daily', 'daily')}
          {num('weekly', 'weekly')}
          {num('monthly', 'monthly')}
          {num('yearly', 'yearly')}
        </div>
      )}
      {disabled && <p className="text-xs text-[color:var(--signal-warning)]">{disabled}</p>}
    </div>
  );
}

export function ExtraProtection({ value, onChange, idPrefix }: { value: Protection; onChange: (p: Protection) => void; idPrefix: string }) {
  return (
    <fieldset className="space-y-2">
      <legend className={label}>Extra protection</legend>
      <div className="grid grid-cols-3 gap-2" role="radiogroup">
        {(['off', 'standard', 'high'] as Protection[]).map((p) => (
          <label
            key={p}
            className={`cursor-pointer rounded-lg border px-3 py-1.5 text-center text-[0.8125rem] font-medium transition focus-within:ring-2 focus-within:ring-[color:var(--focus-ring)] ${
              value === p ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10 text-[color:var(--text)]' : 'border-[color:var(--border)] text-[color:var(--muted)] hover:bg-[color:var(--panel-2)]'
            }`}
          >
            <input type="radio" name={`${idPrefix}-protection`} value={p} checked={value === p} onChange={() => onChange(p)} className="sr-only" />
            {p === 'off' ? 'Off' : p === 'standard' ? 'Standard' : 'High'}
          </label>
        ))}
      </div>
      <p className="min-h-[3.75rem] text-[0.8125rem] leading-relaxed text-[color:var(--muted)]">{PROTECTION_TEXT[value]}</p>
    </fieldset>
  );
}
