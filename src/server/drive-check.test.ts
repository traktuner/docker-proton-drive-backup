import { describe, it, expect, beforeEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { setRuntimeForTests } from './drive';
import type { ProtonRuntime, VerifyTreeOptions, VerifyTreeResult } from './proton/types';
import { backupSets, getDb } from './db';
import { catalog } from './catalog';
import { expectedTree, startCheck, lastCheck, runningCheck, describeCounts } from './drive-check';

let script: VerifyTreeResult[] = [];
let seen: VerifyTreeOptions | null = null;
let gate: Promise<void> = Promise.resolve();

const rt = {
  versions: { app: 't', appVersionHeader: 't', sdk: 't', sdkTag: 't', sdkCommit: 't', crypto: 't' },
  drive: new FakeDrive(),
  hasSession: () => true,
  account: async () => null,
  login: { start: async () => ({ state: 'idle' }), status: () => ({ state: 'idle' }), cancel() {} },
  logout: async () => {},
  clearCaches: async () => {},
  startEvents: async () => {},
  pauseEvents: async () => {},
  cacheStats: () => ({ entities: 0, crypto: 0, events: false }),
  onFolderChanged() {},
  onSessionLost() {},
  notices: () => [],
  requestStats: () => ({ total: 42, byEndpoint: {} }),
  dispose: async () => {},
  async *verifyTree(_uid: string, o: VerifyTreeOptions) {
    seen = o;
    await gate;
    o.onProgress?.({ allNodesLoaded: true, loadedNodes: 5, checkedNodes: 5 });
    for (const r of script) yield r;
  },
} as unknown as ProtonRuntime;

beforeEach(() => {
  getDb().exec('DELETE FROM backup_sets; DELETE FROM backup_catalog; DELETE FROM drive_parts; DELETE FROM app_meta;');
  setRuntimeForTests(rt);
  script = [];
  seen = null;
  gate = Promise.resolve();
});

function makeSet() {
  const s = backupSets.create({ name: 'Chk', sourcePaths: ['/x'], targetPath: '/', mode: 'backup' });
  backupSets.setFolderUid(s.id, 'folder-uid');
  const t = Date.now();
  catalog.upsertDir(s.id, 'Chk', t);
  catalog.upsertDir(s.id, 'Chk/docs', t, 'docs-uid');
  catalog.upsertFile(s.id, 'Chk/docs/a.txt', 5, t, 'a'.repeat(40), t, 'n1');
  catalog.upsertFile(s.id, 'Chk/top.bin', 9, t, null, t, 'n2');
  return backupSets.get(s.id)!;
}

const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('Check on Drive', () => {
  it('builds the expected tree from the catalog (name, size, SHA-1)', () => {
    const s = makeSet();
    expect(expectedTree(s.id, 'Chk')).toEqual({
      name: 'Chk',
      children: [
        { name: 'docs', children: [{ name: 'a.txt', expectedSha1: 'a'.repeat(40), expectedSizeInBytes: 5 }] },
        { name: 'top.bin', expectedSizeInBytes: 9 },
      ],
    });
  });

  it('runs quick by default, counts findings in plain words and keeps the result', async () => {
    const s = makeSet();
    script = [
      { type: 'expected_structure_integrity_error', name: 'a.txt', parentUid: 'docs-uid' },
      { type: 'expected_structure_missing_node', name: 'top.bin', parentUid: 'folder-uid' },
      { type: 'degraded_node', name: 'x' },
      { type: 'expected_structure_unexpected_node', name: 'later-excluded.tmp', parentUid: 'folder-uid' },
      { type: 'metric' },
    ];
    expect(startCheck(s.id, 'quick')).toEqual({ ok: true });
    await until(() => !runningCheck());
    expect(seen?.content).toBe('peakOnly');
    const r = lastCheck(s.id)!;
    expect(r.ok).toBe(false);
    expect(r.counts).toEqual({ differ: 1, missing: 1, decrypt: 1, extra: 1 });
    expect(r.messages).toEqual([
      '1 file differs from the backup record.',
      '1 item of the backup record is missing on Drive.',
      '1 item cannot be decrypted.',
      '1 item on Drive is not in the backup record (for example files excluded later). This is not an error.',
    ]);
    expect(r.samples.differ).toEqual(['a.txt']);
  });

  it('ignores structure findings inside folders split into "· part N"', async () => {
    const s = makeSet();
    catalog.addPart(s.id, 'Chk/docs', 2, 'part2-uid');
    script = [
      { type: 'expected_structure_missing_node', name: 'a.txt', parentUid: 'docs-uid' },
      { type: 'expected_structure_unexpected_node', name: 'a.txt', parentUid: 'part2-uid' },
      { type: 'expected_structure_unexpected_node', name: 'docs · part 2', parentUid: 'folder-uid' },
    ];
    startCheck(s.id, 'full');
    await until(() => !runningCheck());
    expect(seen?.content).toBe(true);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
  });

  it('one check at a time; a set that never ran has nothing to check', async () => {
    const s = makeSet();
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    expect(startCheck(s.id, 'quick').ok).toBe(true);
    expect(startCheck(s.id, 'quick')).toMatchObject({ ok: false, status: 409 });
    open();
    await until(() => !runningCheck());
    const fresh = backupSets.create({ name: 'Fresh', sourcePaths: ['/y'], targetPath: '/', mode: 'add' });
    expect(startCheck(fresh.id, 'quick')).toMatchObject({ ok: false, status: 409 });
  });

  it('describes every category', () => {
    expect(describeCounts({ content: 2, signature: 1, metadata: 3, unreachable: 1, fatal: 1 })).toHaveLength(5);
  });
});
