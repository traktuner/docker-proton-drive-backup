import path from 'node:path';
import fs from 'node:fs';
import { describe, it, expect, beforeAll } from 'vitest';
import { FakeDrive } from '../../../../../test/fake-drive';
import { setRuntimeForTests, confirmBinding } from '@/server/drive';
import type { AccountInfo, ProtonRuntime } from '@/server/proton/types';
import { backupSets, getDb } from '@/server/db';
import { repoCatalog } from '@/server/archive/catalog';
import { runSet, specFor } from '@/server/engine';
import { LOCAL_ROOT } from '@/server/local';
import { GET as list } from './route';
import { GET as download } from './download/route';
import { POST as restore } from './restore/route';

/** "Earlier revisions" in the Drive pane: list, download, restore as current. */
const drive = new FakeDrive();
const A: AccountInfo = { userId: 'u', email: 'a@example.com', displayName: 'A', maxSpace: 1, usedSpace: 0, driveUsed: 0 };
const rt: ProtonRuntime = {
  versions: { app: 't', appVersionHeader: 't', sdk: 't', sdkTag: 't', sdkCommit: 't', crypto: 't' },
  drive,
  hasSession: () => true,
  account: async () => A,
  login: { start: async () => ({ state: 'idle' }), status: () => ({ state: 'authenticated' }), cancel() {} },
  logout: async () => {},
  clearCaches: async () => {},
  startEvents: async () => {},
  pauseEvents: async () => {},
  cacheStats: () => ({ entities: 0, crypto: 0, events: false }),
  onFolderChanged() {},
  onSessionLost() {},
  notices: () => [],
  requestStats: () => ({ total: 0, byEndpoint: {} }),
  dispose: async () => {},
};

beforeAll(() => {
  getDb().exec('DELETE FROM backup_sets; DELETE FROM backup_catalog; DELETE FROM app_meta;');
  setRuntimeForTests(rt);
  confirmBinding(A, false);
});

const post = (body: unknown) => new Request('http://x/', { method: 'POST', body: JSON.stringify(body) });

describe('Earlier revisions', () => {
  it('lists, downloads and restores a revision; the backup set looks at the file again', async () => {
    const src = path.join(LOCAL_ROOT, 'rev');
    fs.mkdirSync(src, { recursive: true });
    const file = path.join(src, 'doc.txt');
    fs.writeFileSync(file, 'version one');
    const set = backupSets.create({ name: 'Rev', sourcePaths: [src], targetPath: '/', mode: 'backup' });
    expect((await runSet(drive, specFor(set))).ok).toBe(true);
    fs.writeFileSync(file, 'version two!');
    expect((await runSet(drive, specFor(backupSets.get(set.id)!))).ok).toBe(true);
    const node = [...drive.nodes.values()].find((n) => n.name === 'doc.txt')!;
    expect(node.revisions).toHaveLength(2);

    drive.reset();
    const r = await (await list(new Request(`http://x/?node=${node.uid}`))).json();
    expect(r.revisions).toHaveLength(2);
    const older = r.revisions.find((x: { active: boolean }) => !x.active);
    const res = await download(new Request(`http://x/?revision=${older.uid}&name=doc.txt`));
    expect(res.headers.get('content-disposition')).toContain('doc.txt');
    expect(await res.text()).toBe('version one');

    const ok = await restore(post({ revision: older.uid, node: node.uid }));
    expect(ok.status).toBe(200);
    expect(node.revisions[node.revisions.length - 1].content.toString()).toBe('version one');
    const row = getDb().prepare('SELECT size, sha1 FROM backup_catalog WHERE node_uid = ?').get(node.uid) as { size: number; sha1: string | null };
    expect(row).toEqual({ size: -1, sha1: null }); // the next run looks at the file again
    // The next run compares again and uploads the local file (it differs from Drive now).
    drive.reset();
    expect((await runSet(drive, specFor(backupSets.get(set.id)!))).ok).toBe(true);
    expect(drive.calls.uploadRevision).toBe(1);
    expect(node.revisions[node.revisions.length - 1].content.toString()).toBe('version two!');
  });

  it('refuses to change files of a versioned backup', async () => {
    const f = drive.putFile('V (versioned)/backup data - do not modify/repo/data/aa/aa11', 'pack');
    getDb().prepare("INSERT INTO archive_sets (id, name, target_path, folder_name, created_at) VALUES ('vset', 'V', '/', 'V (versioned)', 1)").run();
    repoCatalog.put('vset', { type: 'data', name: 'aa11', size: 4, nodeUid: f.uid, parentUid: f.parentUid });
    const res = await restore(post({ revision: f.revisions[0].uid, node: f.uid }));
    expect(res.status).toBe(409);
  });
});
