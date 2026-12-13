import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { backupSets, getDb, meta } from '@/server/db';
import { initAccountOrigin, setRuntimeForTests } from '@/server/drive';
import { LOCAL_ROOT } from '@/server/local';
import { runBackupSet } from '@/server/runner';
import type { ProtonRuntime } from '@/server/proton/types';

describe('a run and Drive’s change feed', () => {
  it('reads the change feed up to now before its first Drive call (the cache is current)', async () => {
    getDb().exec('DELETE FROM backup_sets; DELETE FROM backup_catalog; DELETE FROM app_meta;');
    const order: string[] = [];
    const fake = new FakeDrive();
    const drive = new Proxy(fake, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r);
        return typeof v === 'function' ? (...a: unknown[]) => (order.push(`drive.${String(k)}`), v.apply(t, a)) : v;
      },
    });
    const rt = {
      versions: { app: 't', appVersionHeader: 't', sdk: 't', sdkTag: 't', sdkCommit: 't', crypto: 't' },
      drive,
      hasSession: () => true,
      account: async () => ({ userId: 'u', email: 'u@example.com', displayName: 'U', maxSpace: 1e12, usedSpace: 0, driveUsed: 0 }),
      login: { start: async () => ({ state: 'idle' }), status: () => ({ state: 'idle' }), cancel() {} },
      logout: async () => {},
      clearCaches: async () => {},
      startEvents: async () => {},
      pauseEvents: async () => {},
      drainEvents: async () => void order.push('drain'),
      cacheStats: () => ({ entities: 0, crypto: 0, events: false }),
      onFolderChanged() {},
      onSessionLost() {},
      notices: () => [],
      requestStats: () => ({ total: 0, byEndpoint: {} }),
      dispose: async () => {},
    } as unknown as ProtonRuntime;
    meta.set('upgrade.fromCli', '1');
    initAccountOrigin(true);
    setRuntimeForTests(rt);
    const src = path.join(LOCAL_ROOT, 'drain-src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'a.txt'), 'a');
    const set = backupSets.create({ name: 'Drain', sourcePaths: [src], targetPath: '/', mode: 'backup' });
    await runBackupSet(set.id);
    expect(backupSets.get(set.id)!.lastStatus).toBe('success');
    const first = order.findIndex((x) => x.startsWith('drive.') && x !== 'drive.rateLimitedAt');
    expect(order.indexOf('drain')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('drain')).toBeLessThan(first);
  });
});
