'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import Modal from '../Modal';
import { useToast } from '../Toast';
import { DOW, DOW_ORDER } from '@/lib/schedule';
import { KeepVersions, ExtraProtection } from './VersionedOptions';
import type { Retention, Protection } from '@/server/archive/sets';
import type { VersionedSet } from './types';

const label = 'block text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]';

/** Edit a Versioned set (§12.4). */
export default function EditVersioned({ open, s, onClose, onSaved, returnFocus }: { open: boolean; s: VersionedSet; onClose: () => void; onSaved: () => void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { toast } = useToast();
  const [name, setName] = useState(s.name);
  const [schedule, setSchedule] = useState(s.schedule);
  const [hour, setHour] = useState(s.scheduleHour);
  const [minute, setMinute] = useState(s.scheduleMinute);
  const [dow, setDow] = useState(s.scheduleDow);
  const [retention, setRetention] = useState<Retention>(s.retention);
  const [protection, setProtection] = useState<Protection>(s.protection);
  const [maintDow, setMaintDow] = useState(s.maintDow);
  const [maintHour, setMaintHour] = useState(s.maintHour);
  const [maintMinute, setMaintMinute] = useState(s.maintMinute);
  const [excludes, setExcludes] = useState(s.excludes.join('\n'));
  const [includeHidden, setIncludeHidden] = useState(s.includeHidden);
  const [networkShare, setNetworkShare] = useState(s.networkShare);
  const [cacheMb, setCacheMb] = useState(s.cacheLimitMb);
  const [keyOnDrive, setKeyOnDrive] = useState(s.keyOnDrive);
  const [saving, setSaving] = useState(false);
  // Show recovery key / download recovery file.
  // How the recovery key is unlocked: 'open' (type the set name), 'password' (web
  // password), 'sso' (single sign-on only: a fresh SSO confirmation), null (loading).
  const [keyMode, setKeyMode] = useState<'open' | 'password' | 'sso' | null>(null);
  const [needSso, setNeedSso] = useState(false);
  const [answer, setAnswer] = useState('');
  const [shownKey, setShownKey] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const keyField = useRef<HTMLInputElement>(null);
  const fileForm = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(s.name);
    setSchedule(s.schedule);
    setHour(s.scheduleHour);
    setMinute(s.scheduleMinute);
    setDow(s.scheduleDow);
    setRetention(s.retention);
    setProtection(s.protection);
    setMaintDow(s.maintDow);
    setMaintHour(s.maintHour);
    setMaintMinute(s.maintMinute);
    setExcludes(s.excludes.join('\n'));
    setIncludeHidden(s.includeHidden);
    setNetworkShare(s.networkShare);
    setCacheMb(s.cacheLimitMb);
    setKeyOnDrive(s.keyOnDrive);
    setShownKey(null);
    setAnswer('');
    setKeyError(null);
    fetch('/api/web-auth')
      .then((r) => r.json())
      .then((d: { methods?: string[] }) => {
        const m = Array.isArray(d.methods) ? d.methods : [];
        setKeyMode(m.length === 0 ? 'open' : m.includes('password') ? 'password' : 'sso');
      })
      .catch(() => setKeyMode('password'));
    setNeedSso(false);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch(`/api/versioned-sets/${s.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          schedule,
          scheduleHour: hour,
          scheduleMinute: minute,
          scheduleDow: dow,
          ...(s.state !== 'needs-repair' && { retention }),
          protection,
          maintDow,
          maintHour,
          maintMinute,
          excludes: excludes.split('\n').map((x) => x.trim()).filter(Boolean),
          includeHidden,
          networkShare,
          cacheLimitMb: cacheMb,
          keyOnDrive,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not save');
      toast('Changes saved', 'success');
      onSaved();
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setSaving(false);
    }
  };

  const credentials = () => (keyMode === 'open' ? { setName: answer } : keyMode === 'password' ? { password: answer } : {});
  const confirmSso = async () => {
    try {
      const res = await fetch('/api/web-auth/reauth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || typeof d.url !== 'string' || !/^https?:\/\//.test(d.url)) throw new Error(d.error || 'Could not start the sign-in.');
      window.location.assign(d.url);
    } catch (e) {
      setKeyError(e instanceof Error ? e.message : String(e));
    }
  };
  const showKey = async () => {
    setKeyError(null);
    const res = await fetch(`/api/versioned-sets/${s.id}/recovery-key`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials()) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (d.code === 'step_up') setNeedSso(true);
      return setKeyError(d.error || 'Not allowed');
    }
    setShownKey(d.key);
    setTimeout(() => keyField.current?.select(), 0);
  };

  const takeOver = async () => {
    if (!window.confirm('Take over this backup? The other installation must stop using it.')) return;
    const res = await fetch(`/api/versioned-sets/${s.id}/run?takeOver=1`, { method: 'POST' });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) toast(d.error || 'Failed', 'error');
    else toast('Taking over the backup…', 'info');
    onSaved();
    onClose();
  };

  const parityChanged = protection !== s.protection;
  return (
    <Modal
      open={open}
      onClose={onClose}
      id={`edit-${s.id}`}
      title={`Edit “${s.name}”`}
      returnFocus={returnFocus}
      width="max-w-xl"
      footer={
        <>
          <button onClick={onClose} className="pbtn pbtn--ghost px-3 py-1.5 text-sm">
            Cancel
          </button>
          <button onClick={save} disabled={saving || !name.trim()} className="pbtn pbtn--solid px-4 py-1.5 text-sm">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="space-y-5 text-sm">
        {s.state === 'in-use' && (
          <div className="rounded-lg border p-3" style={{ borderColor: 'var(--signal-danger)' }}>
            <p>Another installation is using this backup.</p>
            <button onClick={takeOver} className="pbtn pbtn--danger mt-2 px-3 py-1.5 text-[0.8125rem]">
              Take over this backup
            </button>
          </div>
        )}
        <div className="space-y-1.5">
          <label htmlFor={`en-${s.id}`} className={label}>
            Name
          </label>
          <input id={`en-${s.id}`} value={name} onChange={(e) => setName(e.target.value)} className="w-full pfield px-3 py-2" />
        </div>
        <div className="space-y-2">
          <span className={label}>Schedule</span>
          <div className="flex flex-wrap items-center gap-2">
            <select value={schedule} onChange={(e) => setSchedule(e.target.value as VersionedSet['schedule'])} className="pfield px-2 py-1" aria-label="Schedule">
              <option value="off">Manual only</option>
              <option value="hourly">Hourly</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
            </select>
            {schedule === 'weekly' && (
              <select value={dow} onChange={(e) => setDow(+e.target.value)} className="pfield px-2 py-1" aria-label="Day">
                {DOW_ORDER.map((i) => (
                  <option key={i} value={i}>
                    {DOW[i]}
                  </option>
                ))}
              </select>
            )}
            {schedule !== 'off' && (
              <span className="flex items-center gap-1">
                {schedule !== 'hourly' && (
                  <>
                    <input type="number" min={0} max={23} value={hour} onChange={(e) => setHour(Math.min(23, Math.max(0, +e.target.value)))} className="w-14 pfield px-2 py-1" aria-label="Hour" />:
                  </>
                )}
                <input type="number" min={0} max={59} value={minute} onChange={(e) => setMinute(Math.min(59, Math.max(0, +e.target.value)))} className="w-14 pfield px-2 py-1" aria-label="Minute" />
              </span>
            )}
          </div>
        </div>
        <KeepVersions value={retention} onChange={setRetention} idPrefix={`e-${s.id}`} disabled={s.state === 'needs-repair' ? 'Locked while a repair is open.' : null} />
        <div>
          <ExtraProtection value={protection} onChange={setProtection} idPrefix={`e-${s.id}`} />
          {parityChanged && <p className="text-xs text-[color:var(--signal-info)]">New data gets the new protection at once. Existing data follows at the next clean-up.</p>}
        </div>
        <div className="space-y-2">
          <span className={label}>Clean up and verify</span>
          <div className="flex flex-wrap items-center gap-2">
            <select value={maintDow} onChange={(e) => setMaintDow(+e.target.value)} className="pfield px-2 py-1" aria-label="Clean-up day">
              {DOW_ORDER.map((i) => (
                <option key={i} value={i}>
                  {DOW[i]}
                </option>
              ))}
            </select>
            <input type="number" min={0} max={23} value={maintHour} onChange={(e) => setMaintHour(Math.min(23, Math.max(0, +e.target.value)))} className="w-14 pfield px-2 py-1" aria-label="Clean-up hour" />:
            <input type="number" min={0} max={59} value={maintMinute} onChange={(e) => setMaintMinute(Math.min(59, Math.max(0, +e.target.value)))} className="w-14 pfield px-2 py-1" aria-label="Clean-up minute" />
          </div>
          <p className="text-xs text-[color:var(--muted)]">
            All data is read once every 52 weeks (about {Math.max(1, Math.round(((s.stats.storedBytes ?? 0) / 52) / 1e9))} GB per week).
          </p>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`ex-${s.id}`} className={label}>
            Exclude patterns
          </label>
          <textarea id={`ex-${s.id}`} value={excludes} onChange={(e) => setExcludes(e.target.value)} rows={2} className="w-full resize-y pfield px-3 py-2 text-[0.8125rem]" placeholder="One per line, e.g. *.tmp" />
          <label className="flex cursor-pointer items-center gap-2 text-[0.8125rem] text-[color:var(--muted)]">
            <input type="checkbox" checked={includeHidden} onChange={(e) => setIncludeHidden(e.target.checked)} className="h-[1.1em] w-[1.1em] accent-[color:var(--accent)]" />
            Include hidden files (dotfiles)
          </label>
        </div>
        <details className="group rounded-lg border border-[color:var(--border)] p-3">
          <summary className="cursor-pointer select-none text-xs font-medium uppercase tracking-wide text-[color:var(--muted)]">Advanced</summary>
          <div className="mt-3 space-y-4">
            <div className="space-y-1">
              <label htmlFor={`ns-${s.id}`} className="text-[0.8125rem]">
                Source is a network share
              </label>
              <select id={`ns-${s.id}`} value={networkShare} onChange={(e) => setNetworkShare(e.target.value as VersionedSet['networkShare'])} className="w-full pfield px-2 py-1">
                <option value="auto">Automatic{s.detectedShare ? ` (detected: ${s.detectedShare})` : ' (none detected)'}</option>
                <option value="on">Yes</option>
                <option value="off">No</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor={`cs-${s.id}`} className="text-[0.8125rem]">
                Local cache size (MB)
              </label>
              <input id={`cs-${s.id}`} type="number" min={0} step={256} value={cacheMb} onChange={(e) => setCacheMb(Math.max(0, +e.target.value))} className="w-32 pfield px-2 py-1" />
            </div>
            <label className="flex cursor-pointer items-start gap-2 text-[0.8125rem]">
              <input type="checkbox" checked={keyOnDrive} onChange={(e) => setKeyOnDrive(e.target.checked)} className="mt-[0.2em] h-[1.1em] w-[1.1em] accent-[color:var(--accent)]" />
              <span>
                Keep a copy of the recovery key in your Proton Drive
                <span className="block text-xs text-[color:var(--muted)]">Anyone you share this folder with can also open the backup.</span>
              </span>
            </label>
            <div className="space-y-2 rounded-lg border border-[color:var(--border)] p-3">
              <p className="text-[0.8125rem] font-medium">Recovery key</p>
              {keyMode === 'open' && <p className="text-xs" style={{ color: 'var(--signal-warning)' }}>Web access is not protected: anyone who can open this page can read the key.</p>}
              {keyMode === 'sso' ? (
                <p className="text-xs text-[color:var(--muted)]">Showing the key needs a sign-in from the last 5 minutes. If it is older, confirm with single sign-on first.</p>
              ) : (
                <>
                  <label htmlFor={`ka-${s.id}`} className="block text-xs text-[color:var(--muted)]">
                    {keyMode === 'password' ? 'Web password' : 'Type the name of the backup set'}
                  </label>
                  <input id={`ka-${s.id}`} type={keyMode === 'password' ? 'password' : 'text'} value={answer} onChange={(e) => setAnswer(e.target.value)} className="w-full pfield px-2 py-1" autoComplete={keyMode === 'password' ? 'current-password' : 'off'} />
                </>
              )}
              {keyError && <p className="text-xs" style={{ color: 'var(--signal-danger)' }}>{keyError}</p>}
              {needSso && (
                <button onClick={confirmSso} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]">
                  Confirm with single sign-on
                </button>
              )}
              <div className="flex flex-wrap gap-2">
                <button onClick={showKey} disabled={!answer && keyMode !== 'sso'} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]">
                  Show recovery key
                </button>
                {/* A form POST, so the browser saves the file directly (no key in a URL). */}
                <form ref={fileForm} method="post" action={`/api/versioned-sets/${s.id}/recovery-key?file=1`} target="_blank">
                  {keyMode !== 'sso' && <input type="hidden" name={keyMode === 'password' ? 'password' : 'setName'} value={answer} />}
                  <button type="submit" disabled={!answer && keyMode !== 'sso'} className="pbtn pbtn--ghost px-3 py-1.5 text-[0.8125rem]">
                    Download recovery file
                  </button>
                </form>
              </div>
              {shownKey && <input ref={keyField} readOnly value={shownKey} onFocus={(e) => e.currentTarget.select()} className="w-full pfield px-2 py-1.5 font-mono text-[0.8125rem]" aria-label="Recovery key" />}
            </div>
          </div>
        </details>
      </div>
    </Modal>
  );
}
