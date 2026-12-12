import path from 'node:path';
import fs from 'node:fs';
import { describe, it, expect, beforeEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { runSet, relBaseFor, type RunSpec } from '@/server/engine';
import { catalog } from '@/server/catalog';
import { LOCAL_ROOT } from '@/server/local';
import { backupSets, getDb } from '@/server/db';
import { setMirrorSafetyConfig } from '@/server/mirror-safety';

/** Moved or renamed locally → moved (Mirror) or copied (Backup, Add) on Drive, no upload. */
let drive: FakeDrive;
let src = '';
let n = 0;

beforeEach(() => {
  n++;
  drive = new FakeDrive();
  src = path.join(LOCAL_ROOT, `mv${n}`);
  fs.mkdirSync(src, { recursive: true });
  getDb().exec('DELETE FROM backup_catalog; DELETE FROM backup_sets;');
  setMirrorSafetyConfig({ enabled: true, deleteSafetyPct: 0.3 });
  delete process.env.PDB_DETECT_MOVES;
});

const T = new Date('2024-05-01T12:00:00Z');
function write(rel: string, content: string | Buffer) {
  const abs = path.join(src, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  fs.utimesSync(abs, T, T);
}
function move(from: string, to: string) {
  fs.mkdirSync(path.dirname(path.join(src, to)), { recursive: true });
  fs.renameSync(path.join(src, from), path.join(src, to)); // keeps the modification time
}
function makeSet(mode: 'add' | 'backup' | 'mirror'): RunSpec {
  const s = backupSets.create({ name: `Mv${n}`, sourcePaths: [src], targetPath: '/', mode });
  return { setId: s.id, sourcePaths: [src], targetPath: '/my-files', subfolder: s.targetSubfolder, mode, skipThumbnails: true };
}
const remote = (spec: RunSpec, rel: string) => `${relBaseFor(spec.subfolder, src)}/${rel}`;
const big = (seed: number) => Buffer.alloc(200_000, seed);

describe('moved or renamed locally', () => {
  it('Mirror: a renamed file is moved and renamed on Drive, nothing uploaded or trashed', async () => {
    write('a.bin', big(1));
    write('keep1.txt', 'k1');
    write('keep2.txt', 'k2');
    write('keep3.txt', 'k3');
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    const uid = drive.at(remote(spec, 'a.bin'))!.uid;
    move('a.bin', 'sub/b.bin');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok, r.message).toBe(true);
    expect(drive.calls.uploadNew + drive.calls.uploadRevision).toBe(0);
    expect(drive.calls.trash).toBe(0);
    expect(drive.calls.moveNodes).toBe(1);
    expect(drive.at(remote(spec, 'sub/b.bin'))?.uid).toBe(uid);
    expect(drive.at(remote(spec, 'a.bin'))).toBeUndefined();
    expect(r.message).toContain('1 moved on Drive');
    expect(catalog.getFile(spec.setId, `${relBaseFor(spec.subfolder, src)}/a.bin`)).toBeUndefined();
    expect(catalog.getFile(spec.setId, `${relBaseFor(spec.subfolder, src)}/sub/b.bin`)?.nodeUid).toBe(uid);
    // A further run changes nothing.
    drive.reset();
    const r3 = await runSet(drive, spec);
    expect(drive.calls.uploadNew + drive.calls.moveNodes + drive.calls.trash).toBe(0);
    expect(r3.ok).toBe(true);
  });

  it('Mirror: a folder whose files all moved is moved as a whole (one move + rename)', async () => {
    for (let i = 0; i < 5; i++) write(`photos/2024/p${i}.jpg`, big(10 + i));
    write('photos/2024/raw/r1.raw', big(20));
    for (let i = 0; i < 20; i++) write(`other/o${i}.txt`, `o${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    const folderUid = drive.at(remote(spec, 'photos/2024'))!.uid;
    move('photos/2024', 'archive/2024-old');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok, r.message).toBe(true);
    expect(drive.calls.uploadNew).toBe(0);
    expect(drive.calls.moveNodes).toBe(1);
    expect(drive.calls.rename).toBe(1);
    expect(drive.calls.trash).toBe(0);
    expect(drive.at(remote(spec, 'archive/2024-old'))?.uid).toBe(folderUid);
    expect(drive.at(remote(spec, 'archive/2024-old/raw/r1.raw'))).toBeTruthy();
    drive.reset();
    await runSet(drive, spec);
    expect(drive.calls.uploadNew + drive.calls.moveNodes + drive.calls.trash).toBe(0);
  });

  it('an ambiguous match (two equal files gone) is uploaded normally', async () => {
    write('a1.bin', big(3));
    write('a2.bin', big(3));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    fs.rmSync(path.join(src, 'a1.bin'));
    move('a2.bin', 'b.bin');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok, r.message).toBe(true);
    expect(drive.calls.moveNodes).toBe(0);
    expect(drive.calls.uploadNew).toBe(1);
  });

  it('a move plus a content change is an upload', async () => {
    write('a.bin', big(4));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    move('a.bin', 'b.bin');
    write('b.bin', big(5)); // same size and time, other content
    drive.reset();
    await runSet(drive, spec);
    expect(drive.calls.moveNodes).toBe(0);
    expect(drive.calls.uploadNew).toBe(1);
  });

  it.each(['backup', 'add'] as const)('%s: a moved file is copied on Drive; the old one stays', async (mode) => {
    write('a.bin', big(6));
    const spec = makeSet(mode);
    await runSet(drive, spec);
    const oldUid = drive.at(remote(spec, 'a.bin'))!.uid;
    move('a.bin', 'new/b.bin');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok, r.message).toBe(true);
    expect(drive.calls.uploadNew).toBe(0);
    expect(drive.calls.copyNodes).toBe(1);
    expect(drive.at(remote(spec, 'a.bin'))?.uid).toBe(oldUid);
    const copy = drive.at(remote(spec, 'new/b.bin'))!;
    expect(copy.uid).not.toBe(oldUid);
    expect(copy.revisions[copy.revisions.length - 1].content.equals(big(6))).toBe(true);
    expect(r.message).toContain('1 copied on Drive');
  });

  it('Mirror: moves count in the safety gate; when it blocks, the files are uploaded instead', async () => {
    for (let i = 0; i < 6; i++) write(`a${i}.bin`, big(30 + i));
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    for (let i = 0; i < 6; i++) move(`a${i}.bin`, `moved/a${i}.bin`); // 100 % of the catalog
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.deletionSkipped).toBeTruthy();
    expect(drive.calls.moveNodes).toBe(0);
    expect(drive.calls.uploadNew).toBe(6);
    expect(drive.at(remote(spec, 'a0.bin'))).toBeTruthy(); // old copies kept
  });

  it('PDB_DETECT_MOVES=0 turns it off', async () => {
    write('a.bin', big(7));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    move('a.bin', 'b.bin');
    process.env.PDB_DETECT_MOVES = '0';
    drive.reset();
    await runSet(drive, spec);
    expect(drive.calls.moveNodes).toBe(0);
    expect(drive.calls.uploadNew).toBe(1);
    expect(drive.calls.trash).toBe(1);
  });

  it('Mirror: a move that fails and an upload that fails too: nothing is trashed', async () => {
    write('a.bin', big(40));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    const a = drive.at(remote(spec, 'a.bin'))!;
    move('a.bin', 'x/b.bin');
    drive.faults.push({ op: 'moveNodes', code: 'INVALID_NAME', times: 5 });
    drive.faults.push({ op: 'uploadNew', code: 'INVALID_NAME', times: 5, match: (n) => n === 'b.bin' });
    const r = await runSet(drive, spec);
    expect(r.deletionSkipped).toBeTruthy();
    expect(drive.nodes.get(a.uid)!.trashed).toBe(false);
  });

  it('Mirror: a move that fails and an upload that meets an expired session: nothing is trashed, the run says so', async () => {
    write('a.bin', big(41));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    const a = drive.at(remote(spec, 'a.bin'))!;
    move('a.bin', 'x/b.bin');
    drive.faults.push({ op: 'moveNodes', code: 'INVALID_NAME', times: 5 });
    drive.faults.push({ op: 'uploadNew', code: 'UNAUTHENTICATED', times: 5, match: (n) => n === 'b.bin' });
    const r = await runSet(drive, spec);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/session expired/);
    expect(drive.nodes.get(a.uid)!.trashed).toBe(false);
  });

  it('a recorded file that is in the Drive trash is never moved: the new file is uploaded', async () => {
    write('a.bin', big(41));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    const a = drive.at(remote(spec, 'a.bin'))!;
    await drive.trash([a.uid]);
    move('a.bin', 'b.bin');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok, r.message).toBe(true);
    expect(drive.calls.moveNodes + drive.calls.rename).toBe(0);
    expect(drive.calls.uploadNew).toBe(1);
  });

  it('a rename in the same folder is one rename request', async () => {
    write('a.bin', big(42));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    const uid = drive.at(remote(spec, 'a.bin'))!.uid;
    move('a.bin', 'b.bin');
    drive.reset();
    const r = await runSet(drive, spec);
    expect(r.ok, r.message).toBe(true);
    expect(drive.calls.moveNodes).toBe(0);
    expect(drive.calls.rename).toBe(1);
    expect(drive.calls.uploadNew + drive.calls.trash).toBe(0);
    expect(drive.at(remote(spec, 'b.bin'))?.uid).toBe(uid);
  });

  it('folders whose names differ only in case are told apart', async () => {
    write('top/Docs/x.bin', big(43));
    write('top/docs/y.bin', big(44));
    for (let i = 0; i < 20; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    move('top/Docs/x.bin', 'all/x.bin');
    move('top/docs/y.bin', 'all/y.bin');
    fs.rmSync(path.join(src, 'top'), { recursive: true });
    const r = await runSet(drive, spec);
    expect(r.ok, r.message).toBe(true);
    for (const f of ['x.bin', 'y.bin']) expect(drive.at(remote(spec, `all/${f}`))).toBeTruthy();
    drive.reset();
    await runSet(drive, spec);
    expect(drive.calls.uploadNew + drive.calls.moveNodes + drive.calls.trash).toBe(0);
  });

  it('a taken target name on Drive is never overwritten by a move', async () => {
    write('a.bin', big(45));
    for (let i = 0; i < 10; i++) write(`k${i}.txt`, `k${i}`);
    const spec = makeSet('mirror');
    await runSet(drive, spec);
    drive.putFile(remote(spec, 'sub/b.bin'), 'someone else'); // made on Drive, not by us
    move('a.bin', 'sub/b.bin');
    drive.reset();
    await runSet(drive, spec);
    expect(drive.calls.moveNodes).toBe(0);
  });
});
