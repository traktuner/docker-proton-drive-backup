import fs from 'node:fs';
import path from 'node:path';

/**
 * Global upload tuning (persisted as JSON next to the DB). The engine re-reads it
 * about once a second, so a change applies during a running backup.
 *  - concurrency: files uploaded in parallel (1-5), the ceiling of the adaptive
 *    level (adaptiveConcurrency below).
 *  - limitKBps: read-speed cap for uploads (traffic.ts); 0 = off.
 *
 * A stored concurrency is the user's: it is kept as it is. Until 2.0.0 the file
 * always stored one (also when only the speed limit was changed), so a stored 2 can
 * be a choice or the old default; it is kept either way (the safe reading: 2 may
 * have been chosen to save memory). From version 4 on, the file stores concurrency
 * only once the user set it; without one, the current default applies.
 */
const FILE = path.join(path.dirname(process.env.DB_PATH || '/data/backup.db'), 'upload-config.json');

export interface UploadConfig {
  concurrency: number;
  /** Upload speed cap in KB/s. 0 = unlimited (off). Enforced in-app (traffic.ts). */
  limitKBps: number;
}

const MIN = 1;
// The SDK itself never runs more than 5 file uploads (and 40 MiB of file data) at
// once (internal/upload/queue.ts), so higher values would only queue in memory.
const MAX = 5;
// Speed-cap floor: a very low cap makes block uploads time out at Proton, so
// anything above 0 is clamped up to this.
const MIN_KBPS = 50;
const MAX_KBPS = 1_000_000; // ~8 Gbps — a sanity ceiling, effectively unlimited
// 5 since 2.0.0 (was 2): small files take one request each, so they gain most.
const DEFAULTS: UploadConfig = { concurrency: 5, limitKBps: 0 };
const CONFIG_VERSION = 4;

const clamp = (n: unknown): number =>
  Math.min(MAX, Math.max(MIN, Math.round(Number(n)) || DEFAULTS.concurrency));

/** 0 (off) or clamped to [MIN_KBPS, MAX_KBPS]. */
const clampLimit = (n: unknown): number => {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.min(MAX_KBPS, Math.max(MIN_KBPS, v));
};

type Raw = { concurrency?: number; limitKBps?: number; v?: number };
function readRaw(): Raw | null {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function getUploadConfig(): UploadConfig {
  const raw = readRaw();
  if (!raw) return { ...DEFAULTS }; // no file yet → defaults (no migration needed)
  let concurrency = typeof raw.concurrency === 'number' ? raw.concurrency : DEFAULTS.concurrency;
  // v1 (no version field) used a 1-8 slider that only ever resolved to 1 or 2 worker
  // processes (≤4 → 1, ≥5 → 2). v2 makes the number the literal count of parallel
  // uploads, so map an old value to its real equivalent — keeping each existing
  // install's throughput unchanged until the user adjusts it. v2+ values are verbatim
  // (a version-aware check, so bumping to v3 does NOT re-migrate a v2 concurrency).
  // A v1 file without a value meant the v1 default (≤4 → 1), not today's default.
  if (raw.v == null || raw.v < 2) concurrency = typeof raw.concurrency === 'number' && raw.concurrency >= 5 ? 2 : 1;
  const limitKBps = typeof raw.limitKBps === 'number' ? raw.limitKBps : DEFAULTS.limitKBps;
  return { concurrency: clamp(concurrency), limitKBps: clampLimit(limitKBps) };
}

export function setUploadConfig(patch: Partial<UploadConfig>): UploadConfig {
  const cur = getUploadConfig();
  const next: UploadConfig = {
    concurrency: clamp(patch.concurrency ?? cur.concurrency),
    // `??` (not `||`) so an explicit 0 turns the limit OFF instead of falling back.
    limitKBps: clampLimit(patch.limitKBps ?? cur.limitKBps),
  };
  // Concurrency is stored only when the user set it now or it was stored before:
  // changing the speed limit alone does not pin today's default for good.
  const keepConcurrency = patch.concurrency != null || typeof readRaw()?.concurrency === 'number';
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ v: CONFIG_VERSION, ...(keepConcurrency && { concurrency: next.concurrency }), limitKBps: next.limitKBps }));
  } catch {
    /* best-effort */
  }
  return next;
}

/* ---------------- adaptive upload concurrency (F2) ---------------- */

export interface AdaptiveConcurrency {
  /** Uploads that may run now: between 1 and the ceiling. Cheap; call it as often as needed. */
  current(): number;
  /** The current level and the ceiling without updating them (diagnostics). */
  snapshot(): { level: number; ceiling: number };
}

/**
 * Parallel uploads that back off when Proton rate-limits (HTTP 429) and recover
 * afterwards, like TCP: halve on a 429 (at most once per `cutGapMs`, so the 429s of
 * requests that were already in flight count as one), floor 1; one more after every
 * `quietMs` without a 429; never above the ceiling (the user's setting, read live).
 * Without any 429 the level is the ceiling, and a raised setting applies at once.
 * A 429 from before the start does not count. In-flight uploads are never stopped:
 * a lower level only holds back the next ones.
 */
export function adaptiveConcurrency(o: {
  ceiling: () => number;
  rateLimitedAt: () => number;
  quietMs: number;
  cutGapMs?: number;
  now?: () => number;
  onChange?: (from: number, to: number, why: string) => void;
}): AdaptiveConcurrency {
  const now = o.now ?? Date.now;
  const cutGapMs = o.cutGapMs ?? 5_000;
  const ceil = () => Math.max(1, Math.floor(o.ceiling()) || 1);
  let ceiling = ceil();
  let level = ceiling;
  let seen429 = o.rateLimitedAt();
  let lastCut = -Infinity;
  let calmSince = now();
  const set = (to: number, why: string) => {
    if (to === level) return;
    const from = level;
    level = to;
    o.onChange?.(from, to, why);
  };
  return {
    current() {
      const t = now();
      const c = ceil();
      if (c !== ceiling) {
        const wasFull = level >= ceiling;
        ceiling = c;
        if (level > c || wasFull) set(c, 'setting changed');
      }
      const last = o.rateLimitedAt();
      if (last > seen429) {
        seen429 = last;
        calmSince = Math.max(calmSince, last);
        if (t - lastCut >= cutGapMs) {
          lastCut = t;
          set(Math.max(1, Math.floor(level / 2)), 'Proton rate limit');
        }
      } else if (level < ceiling && t - calmSince >= o.quietMs) {
        calmSince = t;
        set(level + 1, `no rate limit for ${Math.round(o.quietMs / 1000)} s`);
      }
      return level;
    },
    snapshot: () => ({ level, ceiling }),
  };
}
