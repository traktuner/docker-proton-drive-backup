import path from 'node:path';
import fs from 'node:fs';
import { describe, it, beforeEach } from 'vitest';
import { FakeDrive } from '../../fake-drive';
import { runSet, relBaseFor, type RunSpec } from '@/server/engine';
import { backupSets, getDb } from '@/server/db';
import { setMirrorSafetyConfig } from '@/server/mirror-safety';
import { setUploadConfig } from '@/server/upload-config';
import { LOCAL_ROOT } from '@/server/local';

/**
 * Before/after numbers of the 2.0.0 engine performance work, on the fake Drive
 * (request counts are exact; times are this machine's). Skipped in `npm test`:
 *
 *   PDB_BENCH=1 npx vitest run test/bench/perf/engine-bench.test.ts
 *
 * For "before", run it with the engine of the base commit in place
 * (git show <base>:src/server/engine.ts > src/server/engine.ts, then restore).
 * PDB_BENCH_ONLY=f2|f4|f5|hash runs one part.
 */
const on = !!process.env.PDB_BENCH;
const only = process.env.PDB_BENCH_ONLY;
const part = (k: string) => on && (!only || only === k);

let n = 0;
let src = '';
let drive: FakeDrive;
const write = (rel: string, content: string | Buffer) => {
  const abs = path.join(src, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
};
const makeSet = (mode: 'backup' | 'mirror'): RunSpec => {
  const s = backupSets.create({ name: `Bench${n}`, sourcePaths: [src], targetPath: '/', mode });
  return { setId: s.id, sourcePaths: [src], targetPath: '/my-files', subfolder: s.targetSubfolder, mode, skipThumbnails: true };
};
const pad = (i: number) => String(i).padStart(5, '0');
/** Count getNode/getNodes the way the runtime turns them into requests (the SDK loads 30 nodes per request). */
const countNodeRequests = () => {
  let requests = 0;
  const g1 = drive.getNode.bind(drive);
  drive.getNode = async (uid: string) => {
    requests++;
    return g1(uid);
  };
  const g2 = drive.getNodes.bind(drive);
  drive.getNodes = async (uids: string[]) => {
    requests += Math.ceil(uids.length / 30);
    return g2(uids);
  };
  return () => requests;
};

beforeEach(() => {
  n++;
  src = path.join(LOCAL_ROOT, `bench${n}`);
  fs.mkdirSync(src, { recursive: true });
  drive = new FakeDrive();
  getDb().exec('DELETE FROM backup_catalog; DELETE FROM backup_sets; DELETE FROM listed_dirs;');
  setMirrorSafetyConfig({ enabled: false, deleteSafetyPct: 0.3 });
  fs.rmSync(path.join(path.dirname(process.env.DB_PATH!), 'upload-config.json'), { force: true });
});

describe.skipIf(!on)('engine performance (fake Drive)', () => {
  it.skipIf(!part('f2'))('F2: small files at 0.4 s per upload, 2 vs 5 in parallel', async () => {
    for (let i = 0; i < 60; i++) write(`s/${pad(i)}.txt`, `small ${i}`);
    drive.uploadDelayMs = 400;
    for (const c of [2, 5]) {
      setUploadConfig({ concurrency: c });
      const t0 = performance.now();
      await runSet(drive, makeSet('backup'));
      const s = (performance.now() - t0) / 1000;
      console.log(`F2 concurrency ${c}: 60 files in ${s.toFixed(1)} s = ${(60 / s).toFixed(1)} files/s`);
    }
  }, 120_000);

  it.skipIf(!part('f4'))('F4: a 5,000-file folder this backup created, one new file in the next run', async () => {
    for (let i = 0; i < 5000; i++) write(`big/${pad(i)}.txt`, `f${i}`);
    const spec = makeSet('backup');
    await runSet(drive, spec);
    write('big/new.txt', 'new');
    drive.reset();
    let listed = 0;
    const ch = drive.children.bind(drive);
    drive.children = async function* (uid: string) {
      for await (const x of ch(uid)) {
        listed++;
        yield x;
      }
    };
    await runSet(drive, spec);
    // Real cost of a listing: one page of child uids per ~150 and one node load per 30 (decrypting each).
    console.log(`F4 run 2: ${drive.calls.children} listing(s), ${listed} nodes listed and decrypted, ~${Math.ceil(listed / 30) + (listed ? 1 : 0)} node requests`);
  }, 300_000);

  it.skipIf(!part('f5'))('F5: 10,000 Mirror deletions', async () => {
    for (let i = 0; i < 10_000; i++) write(`gone/${pad(i)}.txt`, `g${i}`);
    write('keep.txt', 'k');
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    fs.rmSync(path.join(src, 'gone'), { recursive: true });
    // Remove the folder's files one by one locally but keep the folder, so each file is an entry.
    fs.mkdirSync(path.join(src, 'gone'));
    write('gone/still-here.txt', 's');
    drive.reset();
    const requests = countNodeRequests();
    let trashRequests = 0; // the SDK sends up to 100 uids per trash_multiple request
    const tr = drive.trash.bind(drive);
    drive.trash = async (uids: string[]) => {
      trashRequests += Math.ceil(uids.length / 100);
      return tr(uids);
    };
    const t0 = performance.now();
    const r = await runSet(drive, spec);
    console.log(`F5: ${r.deletedCount} trashed, getNode ${drive.calls.getNode}, getNodes ${drive.calls.getNodes}, ~${requests()} node requests, ${trashRequests} trash requests, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  }, 300_000);

  it.skipIf(!part('hash'))('nit: 1,000 files with a drifted modification time (256 KiB each)', async () => {
    const body = Buffer.alloc(256 * 1024, 7);
    for (let i = 0; i < 1000; i++) write(`h/${pad(i)}.bin`, Buffer.concat([body, Buffer.from(String(i))]));
    const spec = makeSet('backup');
    await runSet(drive, spec);
    const later = Date.now() / 1000 + 3600;
    for (let i = 0; i < 1000; i++) fs.utimesSync(path.join(src, `h/${pad(i)}.bin`), later, later);
    const times: number[] = [];
    for (let k = 0; k < 3; k++) {
      // Drift again for each round, so every round hashes all 1,000 files.
      const t = later + 3600 * (k + 1);
      for (let i = 0; i < 1000; i++) fs.utimesSync(path.join(src, `h/${pad(i)}.bin`), t, t);
      const t0 = performance.now();
      const r = await runSet(drive, spec);
      times.push(performance.now() - t0);
      if (r.unchangedCount !== 1000 || r.changedCount !== 0) throw new Error(`unexpected: ${r.message}`);
    }
    const rss = (process.memoryUsage().rss / 1048576).toFixed(0);
    console.log(`hash: 1,000 drifted files (250 MiB) hashed in ${times.map((t) => (t / 1000).toFixed(2)).join(' / ')} s (rss ${rss} MiB), remote path ${relBaseFor(spec.subfolder, src)}`);
  }, 300_000);
});
