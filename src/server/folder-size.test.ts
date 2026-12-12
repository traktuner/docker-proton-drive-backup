import { describe, it, expect } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { refreshFolderSize, cachedFolderSize, forgetFolderSize, folderSizeDue, FOLDER_SIZE_TTL, SLOW_SIZE_TTL } from './folder-size';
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

  it('a tree Proton is slow on is asked at most daily, also after runs', async () => {
    const drive = new FakeDrive();
    const f = drive.mkdirp('Huge');
    meta.set('driveSize:s3', JSON.stringify({ size: 1, descendants: 394_086, at: Date.now() - 7 * 3600_000, ms: 95_000 }));
    expect(folderSizeDue('s3')).toBe(false); // 7 h old, but slow: 24 h
    await refreshFolderSize(drive, 's3', f.uid, true); // after a run
    expect(drive.calls.folderSize ?? 0).toBe(0);
    expect(folderSizeDue('s3', false, Date.now() + SLOW_SIZE_TTL)).toBe(true);
  });

  it('after a failure it waits 1 h, then 12 h and longer; a success ends the back-off; the whole call has a deadline', async () => {
    const drive = new FakeDrive();
    const f = drive.mkdirp('S4');
    let signal: AbortSignal | undefined;
    let fail = true;
    const orig = drive.folderSize.bind(drive);
    drive.folderSize = async (uid: string, s?: AbortSignal) => {
      signal = s;
      drive.calls.folderSize++;
      if (fail) {
        fail = false;
        throw new Error('Timeout error'); // what production saw on 394,086 files
      }
      drive.calls.folderSize--;
      return orig(uid);
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      await refreshFolderSize(drive, 's4', f.uid, true);
    } finally {
      console.warn = warn;
    }
    expect(signal).toBeInstanceOf(AbortSignal); // the cap on the whole call
    expect(cachedFolderSize('s4')).toBeNull();
    const calls = drive.calls.folderSize;
    await refreshFolderSize(drive, 's4', f.uid, true); // a run right after: no new request
    expect(drive.calls.folderSize).toBe(calls);
    expect(folderSizeDue('s4', true, Date.now() + 59 * 60_000)).toBe(false);
    expect(folderSizeDue('s4', true, Date.now() + 3600_000 + 1)).toBe(true);
    meta.set('driveSizeFail:s4', JSON.stringify({ at: Date.now(), n: 2 })); // second failure in a row: 12 h
    expect(folderSizeDue('s4', true, Date.now() + 11 * 3600_000)).toBe(false);
    expect(folderSizeDue('s4', true, Date.now() + 12 * 3600_000 + 1)).toBe(true);
    meta.set('driveSizeFail:s4', JSON.stringify({ at: Date.now(), n: 4 })); // fourth: 48 h
    expect(folderSizeDue('s4', true, Date.now() + 47 * 3600_000)).toBe(false);
    expect(folderSizeDue('s4', true, Date.now() + 48 * 3600_000 + 1)).toBe(true);
    meta.set('driveSizeFail:s4', JSON.stringify({ at: 0, n: 1 }));
    await refreshFolderSize(drive, 's4', f.uid, true);
    expect(cachedFolderSize('s4')).toMatchObject({ descendants: 0 });
    expect(meta.get('driveSizeFail:s4')).toBeNull();
    void FOLDER_SIZE_TTL;
  });

  it('a set deleted while Proton computes its size leaves nothing behind', async () => {
    const drive = new FakeDrive();
    const f = drive.mkdirp('S5');
    let answer!: () => void;
    const orig = drive.folderSize.bind(drive);
    drive.folderSize = async (uid: string) => {
      await new Promise<void>((r) => (answer = r));
      return orig(uid);
    };
    const p = refreshFolderSize(drive, 's5', f.uid, true);
    await new Promise((r) => setTimeout(r, 0));
    forgetFolderSize('s5');
    answer();
    expect(await p).toBeNull();
    expect(cachedFolderSize('s5')).toBeNull();
    expect(meta.get('driveSize:s5')).toBeNull();
    expect(meta.get('driveSizeFail:s5')).toBeNull();
  });
});
