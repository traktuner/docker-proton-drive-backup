import path from 'node:path';
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { runSet, relBaseFor, type RunSpec } from '@/server/engine';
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
