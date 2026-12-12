import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { it, expect, beforeAll, afterAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, testDir, noise } from './helpers';
import { LOCAL_ROOT } from '@/server/local';
import { archiveSets } from '@/server/archive/sets';
import { versions } from '@/server/archive/versions';
import { prepareDraft, createFromDraft } from '@/server/archive/create';
import { runArchive, setArchiveDepsForTests, archiveRunning } from '@/server/archive/runner';
import { startRestore } from '@/server/archive/restore';
import { ensureIndexed } from '@/server/archive/tree';
import { isBackupSetBusy } from '@/server/backup-lock';

const drive = new FakeDrive();
let src = '';
let restoreDir = '';
let setId = '';

beforeAll(() => {
  setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls });
  restoreDir = path.join(testDir(), 'restore-volume');
  fs.mkdirSync(restoreDir, { recursive: true });
  process.env.RESTORE_DIR = restoreDir;
  src = path.join(LOCAL_ROOT, 'many');
  // 5,000 files in 50 folders: empty, tiny, a few KB and some larger ones, with duplicates.
  for (let i = 0; i < 5000; i++) {
    const dir = path.join(src, `d${String(i % 50).padStart(2, '0')}`, i % 7 === 0 ? 'sub dir ü' : '');
    fs.mkdirSync(dir, { recursive: true });
    const size = i % 97 === 0 ? 0 : i % 500 === 0 ? 300_000 + i : 50 + ((i * 7919) % 6000);
    const content = i % 11 === 0 ? Buffer.from('duplicate content\n') : noise(size, i + 1);
    fs.writeFileSync(path.join(dir, `file ${i}.bin`), content);
  }
});
afterAll(() => {
  setArchiveDepsForTests(undefined);
  delete process.env.RESTORE_DIR;
});

function walk(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const go = (p: string) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) go(full);
      else out.set(path.relative(root, full), createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  go(root);
  return out;
}

describeRestic('Restore and the versions browser', () => {
  it('backs up 5,000 files and restores them complete and byte-identical into /restore', async () => {
    const d = await prepareDraft();
    const set = createFromDraft(d.draftId, { name: 'Many', sourcePaths: [src], targetPath: '/', protection: 'off' })!;
    setId = set.id;
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    const snap = versions.latest(set.id)!.snapshotId;
    const r = startRestore(set.id, snap, ['/many']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (let i = 0; i < 600 && (isBackupSetBusy(set.id) || archiveRunning(set.id)); i++) await new Promise((x) => setTimeout(x, 100));
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    expect(s.lastMessage).toMatch(/^Restored 5,101 files and folders to /); // 5,000 files + 101 folders
    expect(r.target.startsWith(path.join(restoreDir, 'Many'))).toBe(true);
    const want = walk(src);
    const got = walk(path.join(r.target, 'many'));
    expect(got.size).toBe(5000);
    expect(got).toEqual(want);
  }, 300_000);

  it('a second restore goes into a new folder and overwrites nothing', async () => {
    const snap = versions.latest(setId)!.snapshotId;
    await new Promise((x) => setTimeout(x, 1100)); // the folder name has second resolution
    const r = startRestore(setId, snap, ['/many/d01']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (let i = 0; i < 600 && isBackupSetBusy(setId); i++) await new Promise((x) => setTimeout(x, 100));
    expect(fs.readdirSync(path.join(restoreDir, 'Many')).length).toBe(2);
    expect(fs.readdirSync(path.join(r.target, 'many'))).toEqual(['d01']);
  }, 120_000);

  it('browsing, search and selection make no Proton request', async () => {
    const snap = versions.latest(setId)!.snapshotId;
    await ensureIndexed(setId, snap).promise;
    const tree = await import('@/app/api/versioned-sets/[id]/tree/route');
    const list = await import('@/app/api/versioned-sets/[id]/versions/route');
    const sel = await import('@/app/api/versioned-sets/[id]/selection/route');
    const params = Promise.resolve({ id: setId });
    drive.reset();
    const before = drive.totalCalls;
    const t0 = Date.now();
    const v = await (await list.GET(new Request('http://x/'), { params })).json();
    expect(v.versions).toHaveLength(1);
    const root = await (await tree.GET(new Request(`http://x/?snapshot=${snap}&path=/many`), { params })).json();
    expect(root.entries.length).toBe(50);
    const sub = await (await tree.GET(new Request(`http://x/?snapshot=${snap}&path=${encodeURIComponent('/many/d07/sub dir ü')}`), { params })).json();
    expect(sub.entries.length).toBeGreaterThan(0);
    const found = await (await tree.GET(new Request(`http://x/?snapshot=${snap}&q=${encodeURIComponent('file 4242')}`), { params })).json();
    expect(found.entries.map((e: { name: string }) => e.name)).toEqual(['file 4242.bin']);
    const total = await (
      await sel.POST(new Request('http://x/', { method: 'POST', body: JSON.stringify({ snapshot: snap, paths: ['/many/d00', '/many/d01/file 1.bin'] }) }), { params })
    ).json();
    expect(total.folders).toBe(1);
    expect(total.files).toBe(1);
    const ms = Date.now() - t0;
    expect(drive.totalCalls - before).toBe(0);
    expect(ms / 5).toBeLessThan(100); // < 100 ms per click on average
  }, 60_000);
});
