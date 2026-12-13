import path from 'node:path';
import fs from 'node:fs';
import { describe, it, expect, beforeEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { runSet, type RunSpec } from '@/server/engine';
import { LOCAL_ROOT } from '@/server/local';
import { backupSets, getDb } from '@/server/db';

/** expectedSha1 (SDK 0.25): the SHA-1 the change check computed pins the upload. */
let drive: FakeDrive;
let src = '';
let n = 0;

beforeEach(() => {
  n++;
  drive = new FakeDrive();
  src = path.join(LOCAL_ROOT, `sha${n}`);
  fs.mkdirSync(src, { recursive: true });
  getDb().exec('DELETE FROM backup_catalog; DELETE FROM backup_sets;');
});

function spec(): RunSpec {
  const s = backupSets.create({ name: `Sha${n}`, sourcePaths: [src], targetPath: '/', mode: 'backup' });
  return { setId: s.id, sourcePaths: [src], targetPath: '/my-files', subfolder: s.targetSubfolder, mode: 'backup', skipThumbnails: true };
}

describe('expectedSha1 on upload', () => {
  it('a same-size change found by the checksum is uploaded with that SHA-1 pinned', async () => {
    const f = path.join(src, 'a.txt');
    fs.writeFileSync(f, 'aaaa');
    const sp = spec();
    expect((await runSet(drive, sp)).ok).toBe(true);
    fs.writeFileSync(f, 'bbbb'); // same size
    fs.utimesSync(f, new Date(), new Date(Date.now() + 60_000)); // mtime drifted → checksum path
    drive.reset();
    const r = await runSet(drive, sp);
    expect(r.ok).toBe(true);
    expect(drive.calls.uploadRevision).toBe(1);
    expect(drive.sha1Pinned).toBe(1);
  });

  it('a file that changed after hashing is uploaded once more without the pin, not as a failure', async () => {
    const f = path.join(src, 'b.txt');
    fs.writeFileSync(f, 'xxxx');
    const sp = spec();
    await runSet(drive, sp);
    fs.writeFileSync(f, 'yyyy');
    fs.utimesSync(f, new Date(), new Date(Date.now() + 60_000));
    drive.faults.push({ op: 'uploadRevision', code: 'INTEGRITY', times: 1 });
    const r = await runSet(drive, sp);
    expect(r.ok).toBe(true);
    expect(r.failedFiles).toHaveLength(0);
    expect(drive.calls.uploadRevision).toBeGreaterThanOrEqual(2);
  });

  it('new files are not pinned (no hash before the upload)', async () => {
    fs.writeFileSync(path.join(src, 'c.txt'), 'new');
    await runSet(drive, spec());
    expect(drive.sha1Pinned).toBe(0);
  });
});
