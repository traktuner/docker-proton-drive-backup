import path from 'node:path';
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { runSet, relBaseFor, engineActivity, type RunSpec } from '@/server/engine';
import { setUploadConfig } from '@/server/upload-config';
import { backupSets, getDb } from '@/server/db';
import { setMirrorSafetyConfig } from '@/server/mirror-safety';
import { LOCAL_ROOT } from '@/server/local';

/**
 * Throughput and request-count changes of the engine (2.0.0 performance work):
 * each test pins the saving AND the guarantee it must keep.
 */
let n = 0;
let src = '';
let drive: FakeDrive;

function write(rel: string, content: string | Buffer, mtimeMs?: number) {
  const abs = path.join(src, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  if (mtimeMs) fs.utimesSync(abs, mtimeMs / 1000, mtimeMs / 1000);
  return abs;
}

function makeSet(mode: 'add' | 'backup' | 'mirror', extra: Partial<RunSpec> = {}): RunSpec {
  const s = backupSets.create({ name: `Perf${n}`, sourcePaths: [src], targetPath: '/', mode });
  return { setId: s.id, sourcePaths: [src], targetPath: '/my-files', subfolder: s.targetSubfolder, mode, skipThumbnails: true, ...extra };
}

/** Remote path of a local file of the set (relative to the Drive root). */
const remote = (spec: RunSpec, rel: string) => `${relBaseFor(spec.subfolder, src)}/${rel}`;

const ENV = ['PDB_NETWORK_TICK_MS'];
beforeEach(() => {
  n++;
  src = path.join(LOCAL_ROOT, `perf${n}`);
  fs.mkdirSync(src, { recursive: true });
  drive = new FakeDrive();
  getDb().exec('DELETE FROM backup_catalog; DELETE FROM backup_sets; DELETE FROM listed_dirs;');
  setMirrorSafetyConfig({ enabled: true, deleteSafetyPct: 0.3 });
});
afterEach(() => {
  for (const k of ENV) delete process.env[k];
  fs.rmSync(path.join(path.dirname(process.env.DB_PATH!), 'upload-config.json'), { force: true });
});

describe('F9: network outage during a run', () => {
  it('shows "waiting for the network" while Proton is unreachable, logs start and end, and the upload is not restarted', async () => {
    process.env.PDB_NETWORK_TICK_MS = '40';
    write('a.txt', 'alpha');
    const spec = makeSet('backup');
    drive.uploadDelayMs = 700;
    // The runtime's requests wait while offline (http-client.ts); here the upload just takes longer.
    drive.onUploadStart = () => {
      drive.offlineAt = Date.now();
      setTimeout(() => (drive.offlineAt = 0), 400);
    };
    const logs: string[] = [];
    const statuses: string[] = [];
    const r = await runSet(drive, spec, { log: (m) => logs.push(m), onProgress: (p) => statuses.push(p.current) });
    expect(r.ok).toBe(true);
    expect(statuses.some((s) => /waiting for the network \(Proton unreachable for \d+ s\)/.test(s))).toBe(true);
    expect(logs).toContain('Proton is unreachable — waiting for the network; uploads continue where they stopped.');
    expect(logs.some((l) => /^Network back after \d+ s\.$/.test(l))).toBe(true);
    expect(drive.calls.uploadNew).toBe(1);
    expect(drive.at(remote(spec, 'a.txt'))?.revisions).toHaveLength(1);
  });
});

describe('F2: parallel uploads (default 5, adaptive on 429)', () => {
  const smallFiles = (count: number) => {
    for (let i = 0; i < count; i++) write(`f${String(i).padStart(3, '0')}.txt`, `file ${i}`);
  };
  const timed = async (spec: RunSpec) => {
    const t0 = performance.now();
    const r = await runSet(drive, spec);
    return { r, ms: performance.now() - t0 };
  };

  it('uploads small files 5 at a time by default: about 2.5 x the files/s of 2 (fake Drive, 60 ms per upload)', async () => {
    smallFiles(40);
    drive.uploadDelayMs = 60;
    setUploadConfig({ concurrency: 2 });
    const two = await timed(makeSet('backup'));
    expect(two.r.newCount).toBe(40);
    expect(drive.maxUploadsInFlight).toBe(2);

    fs.rmSync(path.join(path.dirname(process.env.DB_PATH!), 'upload-config.json'), { force: true }); // the default
    drive.maxUploadsInFlight = 0;
    const five = await timed(makeSet('backup'));
    expect(five.r.newCount).toBe(40);
    expect(drive.maxUploadsInFlight).toBe(5);
    const fps = (x: { ms: number }) => (40 / x.ms) * 1000;
    // 40 uploads of 60 ms: 20 rounds (1.2 s) at 2, 8 rounds (0.48 s) at 5.
    expect(fps(five) / fps(two)).toBeGreaterThan(1.8);
  });

  it('halves on a 429 and recovers afterwards, never above the setting', async () => {
    smallFiles(60);
    drive.uploadDelayMs = 25;
    const logs: string[] = [];
    let started = 0;
    const seen: { inFlight: number; level: number; setting: number }[] = [];
    drive.onUploadStart = (inFlight) => {
      started++;
      if (started >= 10 && started <= 14) drive.last429At = Date.now(); // a 429 window
      const a = engineActivity()[0] as unknown as { parallelUploads: number; parallelUploadsSetting: number };
      seen.push({ inFlight, level: a.parallelUploads, setting: a.parallelUploadsSetting });
    };
    // Quiet period 20 ms in tests (PDB_RATE_LIMIT_COOLDOWN_MS), so it recovers within the run.
    const r = await runSet(drive, makeSet('backup'), { log: (m) => logs.push(m) });
    expect(r.ok).toBe(true);
    expect(logs).toContain('Parallel uploads 5 → 2 (Proton rate limit).');
    expect(logs.some((l) => /^Parallel uploads [1-4] → [2-5] \(no rate limit for 0 s\)\.$/.test(l))).toBe(true);
    expect(Math.max(...seen.map((x) => x.inFlight))).toBeLessThanOrEqual(5);
    for (const x of seen) expect(x.level).toBeLessThanOrEqual(x.setting);
    expect(Math.min(...seen.map((x) => x.level))).toBeLessThan(5);
  });

  it('never runs more uploads than the user set, also with no 429 at all', async () => {
    smallFiles(20);
    drive.uploadDelayMs = 20;
    setUploadConfig({ concurrency: 3 });
    await runSet(drive, makeSet('backup'));
    expect(drive.maxUploadsInFlight).toBe(3);
  });
});

describe('F4: folders this backup created count as listed in later runs', () => {
  it('run 2 adds files to folders run 1 created (set folder, subfolders) with zero listings', async () => {
    write('root.txt', 'r');
    write('sub/a.txt', 'a');
    write('sub/deep/b.txt', 'b');
    const spec = makeSet('mirror');
    expect((await runSet(drive, spec)).ok).toBe(true);
    write('new-root.txt', 'nr');
    write('sub/new.txt', 'n');
    write('sub/deep/new2.txt', 'n2');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect(r.newCount).toBe(3);
    expect(drive.calls.children).toBe(0); // before: one listing per folder (3), decrypting every node in it
    expect(drive.calls.uploadNew).toBe(3);
    for (const f of ['new-root.txt', 'sub/new.txt', 'sub/deep/new2.txt']) expect(drive.at(remote(spec, f))?.revisions).toHaveLength(1);
  });

  it('a folder that already existed on Drive (adopted by the create call) is still listed, and what is in it is adopted', async () => {
    write('root.txt', 'r');
    const spec = makeSet('backup');
    await runSet(drive, spec);
    // Another client (or a run that died before recording it) made "sub" with a file
    // that is exactly the local one.
    const t = Date.now() - 60_000;
    drive.putFile(remote(spec, 'sub/dup.txt'), 'same', t);
    drive.putFile(remote(spec, 'sub/foreign.txt'), 'theirs');
    write('sub/dup.txt', 'same', t);
    write('sub/mine.txt', 'mine');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect(drive.calls.children).toBeGreaterThanOrEqual(1); // "sub" was listed
    expect(r.adoptedCount).toBe(1); // dup.txt found by the listing: no upload
    expect(drive.calls.uploadNew).toBe(1); // only mine.txt (a folder trusted as empty would try dup.txt too)
    expect(drive.at(remote(spec, 'sub/foreign.txt'))?.revisions.map((x) => x.content.toString())).toEqual(['theirs']);
  });

  it('a name taken by another client in a folder this backup created is resolved, never duplicated', async () => {
    write('sub/a.txt', 'a');
    const spec = makeSet('backup');
    await runSet(drive, spec);
    const theirs = drive.putFile(remote(spec, 'sub/new.txt'), 'their version');
    write('sub/new.txt', 'my version');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect(drive.calls.children).toBe(0);
    // Backup writes a new revision of the node that has the name (Drive keeps theirs as the older one).
    expect(drive.at(remote(spec, 'sub/new.txt'))!.uid).toBe(theirs.uid);
    expect(theirs.revisions.map((x) => x.content.toString())).toEqual(['their version', 'my version']);
    const sub = drive.at(remote(spec, 'sub'))!;
    expect([...drive.nodes.values()].filter((x) => x.parentUid === sub.uid && x.name === 'new.txt')).toHaveLength(1);
  });
});
