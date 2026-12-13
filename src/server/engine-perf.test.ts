import path from 'node:path';
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { runSet, previewSet, relBaseFor, engineActivity, type RunSpec } from '@/server/engine';
import { catalog } from '@/server/catalog';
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

const ENV = ['PDB_NETWORK_TICK_MS', 'PDB_IDENTITY_WINDOW_MS'];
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

describe('F5: Mirror deletions and moves read nodes in batches', () => {
  /** n files uploaded by a Mirror run (Mirror safety off unless asked), then removed locally. */
  const removedSet = async (count: number, opts: { keep?: number; safety?: boolean } = {}) => {
    setMirrorSafetyConfig({ enabled: !!opts.safety, deleteSafetyPct: 0.3 });
    for (let i = 0; i < count; i++) write(`d/f${String(i).padStart(3, '0')}.txt`, `content ${i}`);
    for (let i = 0; i < (opts.keep ?? 1); i++) write(`keep${i}.txt`, `keep ${i}`);
    const spec = makeSet('mirror');
    expect((await runSet(drive, spec)).ok).toBe(true);
    for (let i = 0; i < count; i++) fs.rmSync(path.join(src, `d/f${String(i).padStart(3, '0')}.txt`));
    drive.reset();
    return spec;
  };
  const rel = (spec: RunSpec, i: number) => remote(spec, `d/f${String(i).padStart(3, '0')}.txt`);
  const trashCalls = () => {
    const calls: string[][] = [];
    const orig = drive.trash.bind(drive);
    drive.trash = async (uids: string[]) => {
      calls.push([...uids]);
      return orig(uids);
    };
    return calls;
  };

  // Chunks of 90: 3 node requests (30 each) + 1 trash request (the SDK trashes up to 100 per request).
  for (const count of [89, 90, 91]) {
    it(`${count} removed files: ${Math.ceil(count / 90)} batched read(s), one per trash call, each read before its trash`, async () => {
      const spec = await removedSet(count);
      const order: string[] = [];
      const origGet = drive.getNodes.bind(drive);
      drive.getNodes = async (uids: string[]) => {
        order.push(`read ${uids.length}`);
        return origGet(uids);
      };
      const origTrash = drive.trash.bind(drive);
      drive.trash = async (uids: string[]) => {
        order.push(`trash ${uids.length}`);
        return origTrash(uids);
      };
      const r = await runSet(drive, spec);
      expect(r.ok).toBe(true);
      expect(r.deletedCount).toBe(count);
      const expected = count <= 90 ? [`read ${count}`, `trash ${count}`] : ['read 90', 'trash 90', `read ${count - 90}`, `trash ${count - 90}`];
      expect(order).toEqual(expected);
      expect(drive.calls.getNode).toBe(1); // only the set folder's identity check (before: 1 + one per removed file)
      for (let i = 0; i < count; i++) expect(drive.at(rel(spec, i))).toBeUndefined(); // in the trash (at() skips trashed)
    });
  }

  it('a node Drive does not return (unknown) is never trashed and its row is kept; one reported missing is forgotten', async () => {
    const spec = await removedSet(5);
    const unknown = drive.at(rel(spec, 1))!;
    const gone = drive.at(rel(spec, 3))!;
    drive.hideFromGetNodes.add(unknown.uid);
    drive.nodes.delete(gone.uid); // deleted on Drive meanwhile: Drive answers "missing"
    const logs: string[] = [];
    const r = await runSet(drive, spec, { log: (m) => logs.push(m) });
    expect(r.deletedCount).toBe(3);
    expect(unknown.trashed).toBe(false);
    expect(catalog.getFile(spec.setId, `${relBaseFor(spec.subfolder, src)}/d/f001.txt`)).toBeTruthy(); // checked again next run
    expect(catalog.getFile(spec.setId, `${relBaseFor(spec.subfolder, src)}/d/f003.txt`)).toBeFalsy();
    expect(logs.some((l) => l.includes('f001.txt: Drive did not return it'))).toBe(true);
  });

  it('a node renamed or moved on Drive is kept, not trashed; the order of the batch result does not matter', async () => {
    const spec = await removedSet(6);
    const renamed = drive.at(rel(spec, 2))!;
    const moved = drive.at(rel(spec, 4))!;
    drive.nodes.get(renamed.uid)!.name = 'renamed by someone.txt';
    drive.nodes.get(moved.uid)!.parentUid = drive.mkdirp(remote(spec, 'elsewhere')).uid;
    const origGet = drive.getNodes.bind(drive);
    drive.getNodes = async (uids: string[]) => new Map([...(await origGet(uids))].reverse()); // any order
    const calls = trashCalls();
    const r = await runSet(drive, spec);
    expect(r.deletedCount).toBe(4);
    expect(renamed.trashed).toBe(false);
    expect(moved.trashed).toBe(false);
    // Trashed in the order of the removed entries, without the two that changed.
    const expected = [0, 1, 3, 5].map((i) => [...drive.nodes.values()].find((x) => x.name === `f00${i}.txt`)!.uid);
    expect(calls).toEqual([expected]);
  });

  it('the Mirror safety gate still counts the removed files and stops before any read', async () => {
    const spec = await removedSet(4, { keep: 6, safety: true }); // 4 of 11 entries (dir + files) > 30 %
    const r = await runSet(drive, spec);
    expect(r.deletionSkipped).toMatch(/would be removed/);
    expect(drive.calls.getNodes + drive.calls.trash).toBe(0);
  });

  it('the dry run counts the same deletions with batched reads', async () => {
    const spec = await removedSet(91);
    const pv = await previewSet(drive, spec);
    expect(pv.wouldDeleteCount).toBe(91);
    expect(drive.calls.getNodes).toBe(2);
    expect(drive.calls.getNode).toBe(0);
    expect(drive.calls.trash).toBe(0);
  });

  it('a check older than the identity window is read again before the trash call; a change in between is caught', async () => {
    process.env.PDB_IDENTITY_WINDOW_MS = '1';
    const spec = await removedSet(3);
    const target = drive.at(rel(spec, 1))!;
    let reads = 0;
    drive.afterGetNodes = () => {
      if (++reads === 1) {
        drive.nodes.get(target.uid)!.name = 'changed after the first read.txt';
        const until = Date.now() + 5;
        while (Date.now() < until); // the window (1 ms) passes
      }
    };
    const r = await runSet(drive, spec);
    expect(reads).toBe(2);
    expect(target.trashed).toBe(false);
    expect(r.deletedCount).toBe(2);
  });

  it('within the window there is no second read', async () => {
    const spec = await removedSet(3);
    await runSet(drive, spec);
    expect(drive.calls.getNodes).toBe(1);
  });

  it('if Drive is too slow to confirm within the window, nothing of the batch is trashed this run', async () => {
    process.env.PDB_IDENTITY_WINDOW_MS = '40';
    const spec = await removedSet(3);
    const origGet = drive.getNodes.bind(drive);
    drive.getNodes = async (uids: string[]) => {
      await new Promise((res) => setTimeout(res, 60));
      return origGet(uids);
    };
    const r = await runSet(drive, spec);
    expect(r.deletedCount).toBe(0);
    expect(drive.calls.trash).toBe(0);
    expect(catalog.getFile(spec.setId, `${relBaseFor(spec.subfolder, src)}/d/f000.txt`)).toBeTruthy();
  });

  it('Mirror moves read the moved nodes in batches too', async () => {
    setMirrorSafetyConfig({ enabled: false, deleteSafetyPct: 0.3 });
    // Distinct sizes: move detection only considers a few candidates of one size and time.
    for (let i = 0; i < 95; i++) write(`m/a${String(i).padStart(2, '0')}.bin`, Buffer.alloc(2_000 + i, i));
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    for (let i = 0; i < 95; i++) fs.renameSync(path.join(src, `m/a${String(i).padStart(2, '0')}.bin`), path.join(src, `m/b${String(i).padStart(2, '0')}.bin`));
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect(drive.calls.uploadNew).toBe(0);
    expect(drive.calls.rename).toBe(95);
    expect(drive.calls.getNodes).toBe(2); // 90 + 5 (before: one getNode per moved file)
    expect(drive.calls.getNode).toBe(1);
  });
});

describe('mtime-drifted files are compared in a small pool, off the walk', () => {
  it('same results as before: unchanged ones get the new time, changed ones a new revision', async () => {
    const t1 = Date.now() - 3_600_000;
    for (let i = 0; i < 12; i++) write(`h/f${String(i).padStart(2, '0')}.txt`, `same size ${i % 10}`, t1);
    const spec = makeSet('backup');
    await runSet(drive, spec);
    // New time for all; new content (same size) for every third one.
    const t2 = Date.now() - 60_000;
    for (let i = 0; i < 12; i++) write(`h/f${String(i).padStart(2, '0')}.txt`, i % 3 === 0 ? `SAME SIZE ${i % 10}` : `same size ${i % 10}`, t2);
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect([r.unchangedCount, r.changedCount]).toEqual([8, 4]);
    expect(drive.calls.uploadRevision).toBe(4);
    expect(drive.calls.uploadNew).toBe(0);
    const base = relBaseFor(spec.subfolder, src);
    for (let i = 0; i < 12; i++) expect(Math.abs(catalog.getFile(spec.setId, `${base}/h/f${String(i).padStart(2, '0')}.txt`)!.mtimeMs - t2)).toBeLessThan(2000);
    drive.reset();
    const r3 = await runSet(drive, spec); // the new times are recorded: nothing to hash or upload
    expect([r3.unchangedCount, r3.changedCount, drive.calls.uploadRevision]).toEqual([12, 0, 0]);
  });

  it('the walk goes on while a drifted file is still being compared (a slow Drive read for a CLI-era row)', async () => {
    write('a-slow.txt', 'cli era', Date.now() - 3_600_000);
    const spec = makeSet('backup');
    await runSet(drive, spec);
    const slow = drive.at(remote(spec, 'a-slow.txt'))!;
    // A CLI-era row: no digest recorded, so Drive's digest is read for the comparison.
    getDb().prepare('UPDATE backup_catalog SET sha1 = NULL WHERE set_id = ? AND rel = ?').run(spec.setId, `${relBaseFor(spec.subfolder, src)}/a-slow.txt`);
    write('a-slow.txt', 'cli era', Date.now() - 60_000); // same content, new time
    write('z-new.txt', 'new file after it in the walk');
    const events: string[] = [];
    const g = drive.getNode.bind(drive);
    drive.getNode = async (uid: string) => {
      if (uid !== slow.uid) return g(uid);
      events.push('slow read starts');
      await new Promise((res) => setTimeout(res, 300));
      events.push('slow read ends');
      return g(uid);
    };
    drive.onUploadStart = () => events.push('upload z-new');
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect(events).toEqual(['slow read starts', 'upload z-new', 'slow read ends']);
    expect([r.unchangedCount, r.newCount, r.changedCount]).toEqual([1, 1, 0]);
  });
});

describe('review follow-ups', () => {
  it('F9: uploads run in the network-wait scope with the run signal; the Mirror deletion pass runs outside it', async () => {
    const { networkWait } = await import('@/server/network-wait');
    setMirrorSafetyConfig({ enabled: false, deleteSafetyPct: 0.3 });
    write('gone.txt', 'g');
    write('keep.txt', 'k');
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    fs.rmSync(path.join(src, 'gone.txt'));
    write('new.txt', 'n');
    const ctrl = new AbortController();
    const seen: string[] = [];
    drive.onUploadStart = () => seen.push(`upload ${networkWait.getStore()?.signal === ctrl.signal ? 'in run scope' : 'NOT in scope'}`);
    const gn = drive.getNodes.bind(drive);
    drive.getNodes = async (u: string[]) => {
      seen.push(`read ${networkWait.getStore() ? 'WAITS' : 'no wait'}`);
      return gn(u);
    };
    const tr = drive.trash.bind(drive);
    drive.trash = async (u: string[]) => {
      seen.push(`trash ${networkWait.getStore() ? 'WAITS' : 'no wait'}`);
      return tr(u);
    };
    const r = await runSet(drive, spec, { signal: ctrl.signal });
    expect(r.deletedCount).toBe(1);
    expect(seen).toEqual(['upload in run scope', 'read no wait', 'trash no wait']);
  });

  it('F9: Mirror moves and Backup copies are sent outside the network-wait scope (never long after their check)', async () => {
    const { networkWait } = await import('@/server/network-wait');
    setMirrorSafetyConfig({ enabled: false, deleteSafetyPct: 0.3 });
    const seen: string[] = [];
    const watch = <K extends 'rename' | 'copyNodes'>(k: K) => {
      const f = (drive[k] as (...a: unknown[]) => Promise<unknown>).bind(drive);
      (drive as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => {
        seen.push(`${k} ${networkWait.getStore() ? 'WAITS' : 'no wait'}`);
        return f(...a);
      };
    };
    watch('rename');
    watch('copyNodes');
    write('m/a.bin', Buffer.alloc(3_000, 1));
    write('keep.txt', 'k');
    const mirror = makeSet('mirror');
    await runSet(drive, mirror);
    fs.renameSync(path.join(src, 'm/a.bin'), path.join(src, 'm/b.bin'));
    await runSet(drive, mirror); // a rename on Drive
    const backup = makeSet('backup');
    await runSet(drive, backup);
    fs.renameSync(path.join(src, 'm/b.bin'), path.join(src, 'm/c.bin'));
    await runSet(drive, backup); // a server-side copy
    expect(seen).toEqual(['rename no wait', 'copyNodes no wait']);
  });

  it('F5: a move whose check is older than the window is checked again right before it is sent', async () => {
    setMirrorSafetyConfig({ enabled: false, deleteSafetyPct: 0.3 });
    write('m/a.bin', Buffer.alloc(3_000, 1));
    write('keep.txt', 'k');
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    const node = drive.at(remote(spec, 'm/a.bin'))!;
    fs.renameSync(path.join(src, 'm/a.bin'), path.join(src, 'm/b.bin'));
    process.env.PDB_IDENTITY_WINDOW_MS = '1';
    let reads = 0;
    drive.afterGetNodes = () => {
      if (++reads !== 1) return;
      drive.nodes.get(node.uid)!.name = 'renamed-by-someone.bin'; // after the batched read
      const until = Date.now() + 5;
      while (Date.now() < until); // the window passes
    };
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect(drive.calls.moveNodes + drive.calls.rename).toBe(0); // not moved on an old check
    expect(drive.calls.uploadNew).toBe(1); // b.bin uploaded instead
    expect(node.name).toBe('renamed-by-someone.bin');
    expect(node.trashed).toBe(false);
  });

  it('F4: a new continuation folder keeps its folder listed: run 2 adds a file with zero listings', async () => {
    drive.maxChildren = 10;
    for (let i = 0; i < 25; i++) write(`big/f${String(i).padStart(2, '0')}.jpg`, `p${i}`);
    const spec = makeSet('backup');
    expect((await runSet(drive, spec)).ok).toBe(true);
    expect(drive.at(remote(spec, 'big · part 3'))).toBeDefined();
    expect(catalog.isListed(spec.setId, `${relBaseFor(spec.subfolder, src)}/big`)).toBe(true);
    write('big/new.jpg', 'n');
    drive.reset();
    expect((await runSet(drive, spec)).ok).toBe(true);
    expect(drive.calls.children).toBe(0);
    expect([...drive.nodes.values()].filter((x) => x.name === 'new.jpg')).toHaveLength(1);
  });

  it('F4: a continuation folder that already existed (adopted) is listed before files go in', async () => {
    drive.maxChildren = 10;
    for (let i = 0; i < 10; i++) write(`big/f${String(i).padStart(2, '0')}.jpg`, `p${i}`);
    const spec = makeSet('backup');
    await runSet(drive, spec);
    const t = Date.now() - 60_000;
    write('big/dup.jpg', 'same', t);
    // Another client creates "big · part 2" with this very file just before our create.
    const cf = drive.createFolder.bind(drive);
    drive.createFolder = async (parent: string, name: string) => {
      if (name === 'big · part 2' && !drive.at(remote(spec, name))) drive.putFile(remote(spec, `${name}/dup.jpg`), 'same', t);
      return cf(parent, name);
    };
    const listed: string[] = [];
    const ch = drive.children.bind(drive);
    drive.children = (uid: string) => {
      listed.push(drive.nodes.get(uid)!.name);
      return ch(uid);
    };
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(true);
    expect(listed).toContain('big · part 2');
    expect(r.adoptedCount).toBe(1); // found by that listing, not uploaded twice
    expect([...drive.nodes.values()].filter((x) => x.name === 'dup.jpg')).toHaveLength(1);
  });

  it('hash pool: at most 4 drifted files are compared at once', async () => {
    for (let i = 0; i < 12; i++) write(`h/f${String(i).padStart(2, '0')}.txt`, `x${i}`, Date.now() - 3_600_000);
    const spec = makeSet('backup');
    await runSet(drive, spec);
    // CLI-era rows (no digest): each comparison reads Drive's digest, slowly.
    getDb().prepare('UPDATE backup_catalog SET sha1 = NULL WHERE set_id = ?').run(spec.setId);
    for (let i = 0; i < 12; i++) write(`h/f${String(i).padStart(2, '0')}.txt`, `x${i}`, Date.now() - 60_000);
    let now = 0;
    let max = 0;
    const g = drive.getNode.bind(drive);
    drive.getNode = async (uid: string) => {
      max = Math.max(max, ++now);
      await new Promise((res) => setTimeout(res, 40));
      now--;
      return g(uid);
    };
    const r = await runSet(drive, spec);
    expect(r.unchangedCount).toBe(12);
    expect(max).toBe(4);
  });
});
