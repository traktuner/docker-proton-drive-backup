import type { Schedule } from '../db';
import { resolveLocal } from '../local';
import { checkPassword } from '../web-auth';
import { authConfig } from '../auth-config';
import { currentSession } from '../web-access';
import { STEP_UP_MS } from '../web-access-admin';
import type { CreateArchiveSet, Retention, Protection } from './sets';

/** Validation of request bodies for Versioned sets (create, edit). */

const SCHEDULES: Schedule[] = ['off', 'hourly', 'daily', 'weekly'];

const int = (v: unknown, min: number, max: number): number | undefined => {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : undefined;
};

export function parseRetention(v: unknown): Retention | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, unknown>;
  if (r.preset === 'recommended' || r.preset === 'all') return { preset: r.preset };
  if (r.preset !== 'custom') return undefined;
  const out: Retention = { preset: 'custom' };
  for (const k of ['last', 'hourly', 'daily', 'weekly', 'monthly', 'yearly'] as const) {
    const n = int(r[k], 0, 10_000);
    if (n) out[k] = n;
  }
  // "Custom" with no rule at all would keep nothing but the newest: refuse.
  if (!out.last && !out.hourly && !out.daily && !out.weekly && !out.monthly && !out.yearly) return undefined;
  return out;
}

const PROTECTIONS: Protection[] = ['off', 'standard', 'high'];

export function excludesOf(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split('\n').map((s) => s.trim()).filter(Boolean);
  return undefined;
}

export function parseSetInput(body: Record<string, unknown>, partial: boolean): { ok: true; value: Partial<CreateArchiveSet> } | { ok: false; error: string } {
  const v: Partial<CreateArchiveSet> = {};
  if (body.name !== undefined || !partial) {
    if (typeof body.name !== 'string' || !body.name.trim()) return { ok: false, error: 'name is required' };
    v.name = body.name.trim();
  }
  if (body.sourcePaths !== undefined || !partial) {
    if (!Array.isArray(body.sourcePaths) || body.sourcePaths.length === 0) return { ok: false, error: 'at least one source path is required' };
    try {
      v.sourcePaths = (body.sourcePaths as string[]).map((p) => resolveLocal(p));
    } catch {
      return { ok: false, error: 'invalid source path' };
    }
  }
  if (body.targetPath !== undefined || !partial) {
    if (typeof body.targetPath !== 'string' || !body.targetPath.trim()) return { ok: false, error: 'targetPath is required' };
    v.targetPath = body.targetPath.trim();
  }
  if (body.schedule !== undefined) {
    if (!SCHEDULES.includes(body.schedule as Schedule)) return { ok: false, error: 'invalid schedule' };
    v.schedule = body.schedule as Schedule;
  }
  v.scheduleHour = int(body.scheduleHour, 0, 23);
  v.scheduleMinute = int(body.scheduleMinute, 0, 59);
  v.scheduleDow = int(body.scheduleDow, 0, 6);
  v.maintDow = int(body.maintDow, 0, 6);
  v.maintHour = int(body.maintHour, 0, 23);
  v.maintMinute = int(body.maintMinute, 0, 59);
  v.cacheLimitMb = int(body.cacheLimitMb, 0, 1_000_000);
  v.excludes = excludesOf(body.excludes);
  if (body.includeHidden !== undefined) v.includeHidden = body.includeHidden === true;
  if (body.keyOnDrive !== undefined) v.keyOnDrive = body.keyOnDrive === true;
  if (body.retention !== undefined) {
    const r = parseRetention(body.retention);
    if (!r) return { ok: false, error: 'invalid “Keep versions” rule' };
    v.retention = r;
  }
  if (body.protection !== undefined) {
    if (!PROTECTIONS.includes(body.protection as Protection)) return { ok: false, error: 'invalid extra protection' };
    v.protection = body.protection as Protection;
  }
  if (body.networkShare !== undefined) {
    if (!['auto', 'on', 'off'].includes(String(body.networkShare))) return { ok: false, error: 'invalid network share setting' };
    v.networkShare = body.networkShare as CreateArchiveSet['networkShare'];
  }
  for (const k of Object.keys(v) as (keyof typeof v)[]) if (v[k] === undefined) delete v[k];
  return { ok: true, value: v };
}

/**
 * "Show recovery key" (§10).
 * - Web access protected: the current web password, or an interactive sign-in at most
 *   5 minutes old (a password typed at sign-in, or an SSO re-authentication with
 *   prompt=login), the same step-up as for security changes in Settings.
 * - No protection: the set name (and the UI says anyone with access to the page can read it).
 * `attempt` tells the caller whether a credential was tried (for the sign-in back-off).
 */
export function keyAccessAllowed(
  body: Record<string, unknown>,
  setName: string,
  req: Parameters<typeof currentSession>[0],
  now = Date.now(),
): { ok: true } | { ok: false; error: string; stepUp?: boolean; attempt: boolean } {
  const config = authConfig();
  if (config.status !== 'ok') return { ok: false, error: 'Web access is not configured correctly.', attempt: false };
  if (config.methods.length === 0) {
    if (typeof body.setName === 'string' && body.setName.trim() === setName) return { ok: true };
    return { ok: false, error: 'Type the name of the backup set.', attempt: typeof body.setName === 'string' && body.setName !== '' };
  }
  const hasPassword = config.methods.includes('password');
  if (hasPassword && typeof body.password === 'string' && body.password !== '') {
    return checkPassword(config, body.password) ? { ok: true } : { ok: false, error: 'Wrong password.', attempt: true };
  }
  const caller = currentSession(req, config, now);
  if (caller && now - caller.authAt < STEP_UP_MS) return { ok: true };
  if (caller?.method === 'oidc') return { ok: false, error: 'Confirm it is you: sign in again with single sign-on.', stepUp: true, attempt: false };
  return { ok: false, error: hasPassword ? 'Enter the web password.' : 'Confirm it is you: sign in again with single sign-on.', stepUp: !hasPassword, attempt: false };
}
