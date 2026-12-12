import fs from 'node:fs';
import path from 'node:path';
import { it, expect, beforeAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, testDir, writeTree, noise } from './helpers';
import { archiveSets } from '@/server/archive/sets';
import { setDirs, ensureDirs } from '@/server/archive/paths';
import { DriveRepo } from '@/server/archive/drive-repo';
import { RestAdapter } from '@/server/archive/rest';
import { runRestic } from '@/server/archive/restic';
import { generateRecoveryKey, initLocal } from '@/server/archive/keys';
import { repoCatalog } from '@/server/archive/catalog';

describeRestic('restic against the REST adapter on the fake Drive', () => {
  const drive = new FakeDrive();
  let src = '';
  let setId = '';

  beforeAll(() => {
    src = path.join(testDir(), 'adapter-src');
    writeTree(src, { 'a.txt': 'alpha', 'sub/b.bin': noise(3 << 20, 7), 'sub/c.txt': 'gamma' });
  });

  async function withAdapter<T>(fn: (a: RestAdapter, repo: DriveRepo) => Promise<T>): Promise<T> {
    const set = archiveSets.get(setId)!;
    const dirs = setDirs(set.id);
    const repo = new DriveRepo({ drive, set, dirs, installationId: 'inst-1', retryBaseMs: 1 });
    await repo.open(true);
    const a = new RestAdapter({ repo, owner: 'boot:run' });
    await a.start();
    try {
      return await fn(a, repo);
    } finally {
      await a.close();
    }
  }

  it('initialises locally, uploads config and key, backs up, lists and restores byte-identically', async () => {
    const set = archiveSets.create({ name: 'Server', sourcePaths: [src], targetPath: '/' });
    setId = set.id;
    const dirs = setDirs(set.id);
    ensureDirs(dirs);
    const files = await initLocal(dirs, generateRecoveryKey());
    await withAdapter(async (a, repo) => {
      const cfg = path.join(dirs.spool, 'cfg');
      fs.writeFileSync(cfg, files.config);
      await repo.upload('config', 'config', cfg, files.config.length);
      for (const k of files.keys) {
        const p = path.join(dirs.spool, k.name);
        fs.writeFileSync(p, k.data);
        await repo.upload('keys', k.name, p, k.data.length);
      }
      const b = await runRestic(['backup', '--json', '--host', 'pdb', '--tag', `set=${set.id}`, '.'], { dirs, adapterEnv: a.env(), cwd: src });
      expect(b.code, b.stderr).toBe(0);
      expect(b.last?.message_type).toBe('summary');
      expect(typeof b.last?.snapshot_id).toBe('string');

      const snaps = await runRestic(['snapshots', '--json'], { dirs, adapterEnv: a.env() });
      expect(snaps.code, snaps.stderr).toBe(0);
      expect((snaps.last?.array as unknown[]).length).toBe(1);

      const target = path.join(testDir(), 'adapter-restore');
      const r = await runRestic(['restore', 'latest', '--target', target, '--json'], { dirs, adapterEnv: a.env() });
      expect(r.code, r.stderr).toBe(0);
      expect(fs.readFileSync(path.join(target, 'sub/b.bin')).equals(fs.readFileSync(path.join(src, 'sub/b.bin')))).toBe(true);
      expect(fs.readFileSync(path.join(target, 'a.txt'), 'utf8')).toBe('alpha');
    });
    // Drive holds the standard layout under the set folder.
    expect(drive.at('Server (versioned)/backup data - do not modify/repo/config')).toBeTruthy();
    expect(repoCatalog.list(setId, 'snapshots')).toHaveLength(1);
    expect(repoCatalog.list(setId, 'locks')).toHaveLength(0);
    // Every upload carried the SHA-1 computed while spooling (SDK expectedSha1).
    expect(drive.sha1Pinned).toBe(drive.calls.uploadNew);
  }, 60_000);

  it('check --read-data reads every pack through the adapter', async () => {
    await withAdapter(async (a) => {
      const dirs = setDirs(setId);
      const c = await runRestic(['check', '--read-data', '--json'], { dirs, adapterEnv: a.env() });
      expect(c.code, c.stderr).toBe(0);
    });
  }, 60_000);

  it('an unchanged backup with --skip-if-unchanged creates no version and no pack', async () => {
    const before = repoCatalog.count(setId).files;
    await withAdapter(async (a) => {
      const dirs = setDirs(setId);
      const b = await runRestic(['backup', '--json', '--skip-if-unchanged', '--host', 'pdb', '--tag', `set=${setId}`, '.'], { dirs, adapterEnv: a.env(), cwd: src });
      expect(b.code, b.stderr).toBe(0);
      expect(b.last?.snapshot_id).toBeUndefined();
    });
    expect(repoCatalog.count(setId).files).toBe(before);
  }, 60_000);

  it('forget + prune retire packs instead of deleting them on Drive', async () => {
    fs.rmSync(path.join(src, 'sub/b.bin'));
    await withAdapter(async (a) => {
      const dirs = setDirs(setId);
      const b = await runRestic(['backup', '--json', '--host', 'pdb', '--tag', `set=${setId}`, '.'], { dirs, adapterEnv: a.env(), cwd: src });
      expect(b.code, b.stderr).toBe(0);
      const f = await runRestic(['forget', '--keep-last', '1', '--prune', '--json'], { dirs, adapterEnv: a.env() });
      expect(f.code, f.stderr).toBe(0);
    });
    const retired = repoCatalog.byState(setId, 'retired');
    expect(retired.length).toBeGreaterThan(0);
    for (const r of retired) expect(drive.nodes.get(r.nodeUid!)?.trashed).toBe(false);
  }, 60_000);
});
