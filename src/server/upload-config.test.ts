import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { adaptiveConcurrency, getUploadConfig, setUploadConfig } from '@/server/upload-config';

// The module persists to "<dirname(DB_PATH)>/upload-config.json" (computed at
// import from the env the test harness set up). Drive it directly to exercise the
// read/migration paths without going through the HTTP route.
const FILE = path.join(path.dirname(process.env.DB_PATH!), 'upload-config.json');
const writeRaw = (obj: unknown) => fs.writeFileSync(FILE, JSON.stringify(obj));

beforeEach(() => {
  fs.rmSync(FILE, { force: true });
});

describe('getUploadConfig', () => {
  it('returns the defaults (concurrency 5 since 2.0.0, no limit) when no file exists', () => {
    expect(getUploadConfig()).toEqual({ concurrency: 5, limitKBps: 0 });
  });

  it('reads a v2 value verbatim (clamped to 1-5) and does NOT re-migrate on the v3 bump', () => {
    writeRaw({ v: 2, concurrency: 4 });
    expect(getUploadConfig()).toEqual({ concurrency: 4, limitKBps: 0 }); // 4 kept, not remapped to 1
    writeRaw({ v: 2, concurrency: 8 });
    expect(getUploadConfig().concurrency).toBe(5); // above the SDK's own limit: capped
    writeRaw({ v: 2, concurrency: 99 });
    expect(getUploadConfig().concurrency).toBe(5);
    writeRaw({ v: 2, concurrency: -3 });
    expect(getUploadConfig().concurrency).toBe(1);
  });

  it('migrates a v1 file (no version) to its real worker count: ≤4 → 1, ≥5 → 2', () => {
    for (const old of [1, 2, 3, 4]) {
      writeRaw({ concurrency: old }); // v1 = no "v" field
      expect(getUploadConfig().concurrency).toBe(1);
    }
    for (const old of [5, 6, 7, 8]) {
      writeRaw({ concurrency: old });
      expect(getUploadConfig().concurrency).toBe(2);
    }
  });

  it('a v1 file without a concurrency value keeps the v1 result (1), not the new default', () => {
    writeRaw({ thresholdMB: 500 });
    expect(getUploadConfig().concurrency).toBe(1);
  });

  it('ignores a stale thresholdMB field left over from v1', () => {
    writeRaw({ thresholdMB: 500, concurrency: 8 });
    expect(getUploadConfig()).toEqual({ concurrency: 2, limitKBps: 0 }); // migrated, threshold dropped
  });
});

describe('setUploadConfig', () => {
  it('persists a clamped value and reads back unmigrated (now v4)', () => {
    expect(setUploadConfig({ concurrency: 5 })).toEqual({ concurrency: 5, limitKBps: 0 });
    // Written as the current version, so a re-read does NOT migrate concurrency down.
    expect(getUploadConfig().concurrency).toBe(5);
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))).toEqual({ v: 4, concurrency: 5, limitKBps: 0 });
  });

  it('clamps out-of-range concurrency input', () => {
    expect(setUploadConfig({ concurrency: 100 }).concurrency).toBe(5);
    expect(setUploadConfig({ concurrency: 0 }).concurrency).toBe(5); // 0 is falsy → default
  });
});

describe('upload speed limit (issue #23)', () => {
  it('defaults to 0 (off)', () => {
    expect(getUploadConfig().limitKBps).toBe(0);
  });

  it('persists a limit and round-trips it', () => {
    expect(setUploadConfig({ limitKBps: 500 }).limitKBps).toBe(500);
    expect(getUploadConfig().limitKBps).toBe(500);
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8')).limitKBps).toBe(500);
  });

  it('clamps: a positive value below the 50 KB/s floor is raised to 50', () => {
    expect(setUploadConfig({ limitKBps: 10 }).limitKBps).toBe(50);
    expect(setUploadConfig({ limitKBps: 1 }).limitKBps).toBe(50);
  });

  it('treats 0 / negative / NaN as OFF (not floored to 50)', () => {
    setUploadConfig({ limitKBps: 500 }); // turn it on first
    expect(setUploadConfig({ limitKBps: 0 }).limitKBps).toBe(0);
    expect(setUploadConfig({ limitKBps: -5 }).limitKBps).toBe(0);
    expect(setUploadConfig({ limitKBps: NaN }).limitKBps).toBe(0);
  });

  it('caps an absurd value at the ceiling', () => {
    expect(setUploadConfig({ limitKBps: 9_999_999_999 }).limitKBps).toBe(1_000_000);
  });

  it('changing the limit leaves concurrency untouched, and vice-versa', () => {
    setUploadConfig({ concurrency: 4 });
    expect(setUploadConfig({ limitKBps: 200 })).toEqual({ concurrency: 4, limitKBps: 200 });
    expect(setUploadConfig({ concurrency: 3 })).toEqual({ concurrency: 3, limitKBps: 200 });
  });

  it('migrates a v2 file (no limitKBps) to limit 0 without touching concurrency', () => {
    writeRaw({ v: 2, concurrency: 3 });
    expect(getUploadConfig()).toEqual({ concurrency: 3, limitKBps: 0 });
  });
});

describe('the 2.0.0 default (5) and stored values', () => {
  it('keeps a stored 2 from before 2.0.0: it may be a choice (memory), so it is never raised', () => {
    writeRaw({ v: 3, concurrency: 2, limitKBps: 0 });
    expect(getUploadConfig().concurrency).toBe(2);
    setUploadConfig({ limitKBps: 300 }); // a later change of the limit keeps it too
    expect(getUploadConfig()).toEqual({ concurrency: 2, limitKBps: 300 });
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))).toEqual({ v: 4, concurrency: 2, limitKBps: 300 });
  });

  it('changing only the speed limit does not pin the default: the file stores no concurrency', () => {
    setUploadConfig({ limitKBps: 300 });
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))).toEqual({ v: 4, limitKBps: 300 });
    expect(getUploadConfig()).toEqual({ concurrency: 5, limitKBps: 300 });
  });

  it('an explicit choice is stored, also when it equals the default', () => {
    setUploadConfig({ concurrency: 5 });
    setUploadConfig({ limitKBps: 100 });
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))).toEqual({ v: 4, concurrency: 5, limitKBps: 100 });
  });
});

describe('adaptiveConcurrency (F2): halve on a 429, one more per quiet period, never above the setting', () => {
  const sim = (ceiling = 5) => {
    const s = { t: 1_000_000, last429: 0, ceiling, changes: [] as string[] };
    const c = adaptiveConcurrency({
      ceiling: () => s.ceiling,
      rateLimitedAt: () => s.last429,
      quietMs: 60_000,
      cutGapMs: 5_000,
      now: () => s.t,
      onChange: (from, to, why) => s.changes.push(`${from}->${to} ${why}`),
    });
    return { s, c, at: (dt: number) => ((s.t += dt), c.current()), hit: () => (s.last429 = s.t) };
  };

  it('starts at the setting and stays there without a 429', () => {
    const { c, at } = sim(5);
    expect(c.current()).toBe(5);
    for (let i = 0; i < 20; i++) expect(at(60_000)).toBe(5);
  });

  it('converges down during 429 windows (floor 1) and back up after them, one step per quiet period', () => {
    const { s, at, hit } = sim(5);
    const seen: number[] = [];
    // A 429 window: a 429 every second for 30 s.
    for (let i = 0; i < 30; i++) {
      hit();
      seen.push(at(1_000));
    }
    expect(Math.min(...seen)).toBe(1); // 5 → 2 → 1
    expect(seen.slice(0, 6)).toEqual([2, 2, 2, 2, 2, 1]); // the 429s of one burst count once per 5 s
    // Quiet: +1 per 60 s, at most the setting.
    const up: number[] = [];
    for (let i = 0; i < 8; i++) up.push(at(60_000));
    expect(up).toEqual([2, 3, 4, 5, 5, 5, 5, 5]);
    expect(s.changes).toEqual(['5->2 Proton rate limit', '2->1 Proton rate limit', '1->2 no rate limit for 60 s', '2->3 no rate limit for 60 s', '3->4 no rate limit for 60 s', '4->5 no rate limit for 60 s']);
    // A second window brings it down again.
    hit();
    expect(at(1_000)).toBe(2);
  });

  it('never exceeds the setting: a lower setting applies at once, a higher one only while not throttled', () => {
    const { s, c, at, hit } = sim(5);
    s.ceiling = 3;
    expect(c.current()).toBe(3);
    s.ceiling = 2;
    for (let i = 0; i < 5; i++) expect(at(60_000)).toBeLessThanOrEqual(2);
    s.ceiling = 4; // not throttled: follows at once
    expect(c.current()).toBe(4);
    hit();
    expect(at(1_000)).toBe(2);
    s.ceiling = 5; // throttled: grows step by step
    expect(c.current()).toBe(2);
    for (let i = 0; i < 10; i++) expect(at(60_000)).toBeLessThanOrEqual(5);
    expect(c.current()).toBe(5);
    s.ceiling = 1;
    expect(c.current()).toBe(1);
  });

  it('ignores a 429 that happened before the run started', () => {
    const s = { last429: 999 };
    const c = adaptiveConcurrency({ ceiling: () => 4, rateLimitedAt: () => s.last429, quietMs: 60_000, now: () => 1_000_000 });
    expect(c.current()).toBe(4);
  });
});
