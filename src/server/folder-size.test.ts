import { describe, it, expect } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { refreshFolderSize, cachedFolderSize, forgetFolderSize, FOLDER_SIZE_TTL } from './folder-size';
import { meta } from './db';

describe('"On Drive" size (getFolderSize)', () => {
  it('asks Proton once, caches, refreshes only after 6 h or when forced, and counts trashed items', async () => {
    const drive = new FakeDrive();
    drive.putFile('Set/a.bin', Buffer.alloc(1000));
    const b = drive.putFile('Set/sub/b.bin', Buffer.alloc(500));
    const folder = drive.at('Set')!;
    await drive.trash([b.uid]);
    const r = await refreshFolderSize(drive, 's1', folder.uid);
    expect(r).toMatchObject({ size: 1500, descendants: 3 });
    expect(drive.calls.folderSize).toBe(1);
    await refreshFolderSize(drive, 's1', folder.uid); // fresh: no request
    expect(drive.calls.folderSize).toBe(1);
    await refreshFolderSize(drive, 's1', folder.uid, true); // after a run
    expect(drive.calls.folderSize).toBe(2);
    meta.set('driveSize:s1', JSON.stringify({ ...cachedFolderSize('s1'), at: Date.now() - FOLDER_SIZE_TTL - 1 }));
    await refreshFolderSize(drive, 's1', folder.uid);
    expect(drive.calls.folderSize).toBe(3);
  });

  it('keeps the last value on errors and forgets it with the set', async () => {
    const drive = new FakeDrive();
    const f = drive.mkdirp('S2');
    await refreshFolderSize(drive, 's2', f.uid, true);
    drive.faults.push({ op: 'folderSize' as never, code: 'NETWORK', times: 1 });
    const before = cachedFolderSize('s2');
    expect(await refreshFolderSize(drive, 's2', 'missing-uid', true)).toEqual(before);
    forgetFolderSize('s2');
    expect(cachedFolderSize('s2')).toBeNull();
  });
});
