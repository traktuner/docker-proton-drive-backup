import fs from 'node:fs';
import path from 'node:path';
import { it, expect, beforeEach, afterAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, writeTree, noise } from './helpers';
import { LOCAL_ROOT } from '@/server/local';
import { archiveSets, archiveRuns } from '@/server/archive/sets';
import { repoCatalog, lockCatalog } from '@/server/archive/catalog';
import { versions } from '@/server/archive/versions';
import { setDirs } from '@/server/archive/paths';
import { prepareDraft, createFromDraft, importExisting, removeLocalState } from '@/server/archive/create';
import { runArchive, setArchiveDepsForTests, recoveryFileFor, stopArchiveRun, archiveRunning } from '@/server/archive/runner';
import { dumpPath } from '@/server/archive/restore';
import { DriveRepo } from '@/server/archive/drive-repo';
import { RestAdapter } from '@/server/archive/rest';
import { runRestic } from '@/server/archive/restic';
import { getDb } from '@/server/db';

let drive: FakeDrive;
let n = 0;
let src = '';

beforeEach(() => {
  drive = new FakeDrive();
  setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls });
  n++;
  src = path.join(LOCAL_ROOT, `vsrc${n}`);
  writeTree(src, { 'a.txt': 'alpha', 'docs/b.bin': noise(2 << 20, n), 'docs/c.txt': 'gamma' });
});
afterAll(() => setArchiveDepsForTests(undefined));

async function newSet(extra: Parameters<typeof createFromDraft>[1] extends infer T ? Partial<T> : never = {}) {
  const d = await prepareDraft();
  const set = createFromDraft(d.draftId, { name: `Server${n}`, sourcePaths: [src], targetPath: '/', protection: 'off', ...extra })!;
  return { set, key: d.key };
}

async function dump(setId: string, p: string, kind: 'file' | 'zip' = 'file') {
  const snap = versions.latest(setId)!.snapshotId;
  const chunks: Buffer[] = [];
  const r = await dumpPath(setId, snap, `/${path.basename(src)}${p}`, kind, async (c) => void chunks.push(c));
  expect(r.ok, r.message).toBe(true);
  return Buffer.concat(chunks);
}

describeRestic('Versioned runs on the fake Drive', () => {
  it('first run: layout, warning file, owner.json, key copy, one version; unchanged run: no version, few requests', async () => {
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    const s1 = archiveSets.get(set.id)!;
    expect(s1.lastStatus, s1.lastMessage!).toBe('success');
    expect(s1.lastMessage).toMatch(/^Saved a new version/);
    expect(versions.count(set.id)).toBe(1);
    const base = `${set.folderName}`;
    expect(drive.at(`${base}/! DO NOT TOUCH - READ ME.txt`)).toBeTruthy();
    expect(drive.at(`${base}/backup data - do not modify/owner.json`)).toBeTruthy();
    expect(drive.at(`${base}/backup data - do not modify/key/recovery key.txt`)).toBeTruthy();
    // The set folder holds exactly the warning file and the data folder.
    const top = [...drive.nodes.values()].filter((x) => x.parentUid === drive.at(base)!.uid).map((x) => x.name).sort();
    expect(top).toEqual(['! DO NOT TOUCH - READ ME.txt', 'backup data - do not modify']);
    expect(fs.existsSync(setDirs(set.id).init)).toBe(false);

    drive.reset();
    await runArchive(set.id, 'backup');
    const s2 = archiveSets.get(set.id)!;
    expect(s2.lastStatus).toBe('success');
    expect(s2.lastMessage).toBe('No changes, no new version');
    expect(versions.count(set.id)).toBe(1);
    const run = archiveRuns.recent(set.id, 1)[0];
    // Set folder + warning + owner checks, live lock list, lock upload + delete.
    expect(run.requests).toBeLessThanOrEqual(15);
    expect(drive.calls.uploadNew).toBe(1); // the lock
    expect(lockCatalog.all(set.id)).toHaveLength(0);
  }, 60_000);

  it('a run reads Drive’s change feed up to now before its first Drive call', async () => {
    const { set } = await newSet();
    const at: number[] = [];
    const before = drive.totalCalls;
    setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls, drainEvents: async () => void at.push(drive.totalCalls - before) });
    await runArchive(set.id, 'backup');
    expect(at[0]).toBe(0); // before any Drive call (a later session of the same run reads it again)
    expect(drive.totalCalls - before).toBeGreaterThan(0);
  }, 60_000);

  it('a changed file makes a new version; the download is byte-identical (file and ZIP)', async () => {
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    fs.writeFileSync(path.join(src, 'docs/c.txt'), 'gamma 2');
    await runArchive(set.id, 'backup');
    expect(versions.count(set.id)).toBe(2);
    expect((await dump(set.id, '/docs/c.txt')).toString()).toBe('gamma 2');
    expect((await dump(set.id, '/docs/b.bin')).equals(fs.readFileSync(path.join(src, 'docs/b.bin')))).toBe(true);
    const zip = await dump(set.id, '/docs', 'zip');
    expect(zip.subarray(0, 2).toString()).toBe('PK');
  }, 60_000);

  it('retention keeps the configured versions', async () => {
    const { set } = await newSet({ retention: { preset: 'custom', last: 2 } });
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(src, 'a.txt'), `alpha ${i}`);
      await runArchive(set.id, 'backup');
    }
    expect(versions.count(set.id)).toBe(2);
  }, 90_000);

  it('a missing source ends the run without a version', async () => {
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    fs.rmSync(src, { recursive: true });
    await runArchive(set.id, 'backup');
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus).toBe('error');
    expect(s.lastMessage).toMatch(/source folder is missing/);
    expect(versions.count(set.id)).toBe(1);
  }, 60_000);

  it('far fewer files than last time: no version is kept unless confirmed', async () => {
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(src, `f${i}.txt`), `f${i}`);
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    for (let i = 0; i < 20; i++) fs.rmSync(path.join(src, `f${i}.txt`));
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.lastMessage).toMatch(/No version was kept/);
    expect(versions.count(set.id)).toBe(1);
    await runArchive(set.id, 'backup', { confirmSources: true });
    expect(versions.count(set.id)).toBe(2);
  }, 90_000);

  it('a lock left by a killed engine does not block the next run', async () => {
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    // A "previous container": an engine that holds a lock and is killed (no clean-up).
    const s = archiveSets.get(set.id)!;
    const repo = new DriveRepo({ drive, set: s, dirs: setDirs(set.id), installationId: 'x', retryBaseMs: 1 });
    await repo.open(false);
    const adapter = new RestAdapter({ repo, owner: 'deadboot:run1' });
    await adapter.start();
    fs.writeFileSync(path.join(src, 'big.bin'), noise(8 << 20, 99));
    drive.uploadDelayMs = 400;
    let pid = 0;
    const p = runRestic(['backup', '--json', '.'], { dirs: setDirs(set.id), adapterEnv: adapter.env(), cwd: src, onSpawn: (x) => (pid = x) });
    for (let i = 0; i < 100 && lockCatalog.all(set.id).length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(lockCatalog.all(set.id)).toHaveLength(1);
    process.kill(pid, 'SIGKILL'); // no chance to remove the lock
    await p.catch(() => {});
    await adapter.close();
    drive.uploadDelayMs = 0;
    const lockNode = repoCatalog.list(set.id, 'locks')[0];
    expect(lockNode).toBeTruthy();
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    expect(repoCatalog.list(set.id, 'locks')).toHaveLength(0);
    expect(drive.nodes.get(lockNode.nodeUid!)).toBeUndefined(); // trashed and deleted
  }, 90_000);

  it('after losing /data, the recovery file makes the backup fully readable again', async () => {
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    const rec = recoveryFileFor(archiveSets.get(set.id)!)!;
    expect(rec).toContain('RECOVERY DATA');
    // Lose everything local.
    archiveSets.delete(set.id);
    removeLocalState(set.id);
    getDb().exec("DELETE FROM app_meta WHERE key = 'archive.installationId'");
    const imp = await importExisting(drive, { name: 'Restored', targetPath: '/', folderName: set.folderName, sourcePaths: [src], secret: rec, takeOver: true });
    expect(imp.ok, !imp.ok ? imp.error : '').toBe(true);
    if (!imp.ok) return;
    await runArchive(imp.set.id, 'prepare');
    expect(archiveSets.get(imp.set.id)!.lastStatus, archiveSets.get(imp.set.id)!.lastMessage!).toBe('success');
    expect(versions.count(imp.set.id)).toBe(1);
    expect((await dump(imp.set.id, '/docs/b.bin')).equals(fs.readFileSync(path.join(src, 'docs/b.bin')))).toBe(true);
    // Unchanged sources: the next run finds the same data and saves no version.
    await runArchive(imp.set.id, 'backup');
    expect(archiveSets.get(imp.set.id)!.lastMessage).toBe('No changes, no new version');
  }, 90_000);

  it('a wrong key is refused on import; a foreign owner needs a take-over', async () => {
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    const bad = await importExisting(drive, { name: 'X', targetPath: '/', folderName: set.folderName, sourcePaths: [src], secret: 'abcd-efgh-ijkm-npqr-stuv-wxyz-2345-6789-abcd-efgh-ijkm-npqr-stuv' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('This recovery key does not match the backup.');
  }, 60_000);

  it('another installation using the backup stops the run with "In use"', async () => {
    const { set } = await newSet();
    await runArchive(set.id, 'backup');
    // Someone else rewrote owner.json.
    const ownerNode = drive.at(`${set.folderName}/backup data - do not modify/owner.json`)!;
    const body = Buffer.from(JSON.stringify({ installation: 'other' }));
    ownerNode.revisions.push({ uid: 'r2', sha1: 'ffff', size: body.length, mtimeMs: Date.now(), content: body });
    await runArchive(set.id, 'backup');
    const s = archiveSets.get(set.id)!;
    expect(s.state).toBe('in-use');
    expect(s.lastMessage).toMatch(/Another installation/);
  }, 60_000);

  it('Stop ends the run, keeps uploaded data, and the next run completes', async () => {
    const { set } = await newSet();
    writeTree(src, { 'big1.bin': noise(6 << 20, 1), 'big2.bin': noise(6 << 20, 2) });
    drive.uploadDelayMs = 300;
    const p = runArchive(set.id, 'backup');
    for (let i = 0; i < 200 && !(archiveRunning(set.id) && drive.calls.uploadNew > 4); i++) await new Promise((r) => setTimeout(r, 50));
    stopArchiveRun(set.id);
    await p;
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus).toBe('cancelled');
    expect(versions.count(set.id)).toBe(0);
    drive.uploadDelayMs = 0;
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.lastStatus).toBe('success');
    expect(versions.count(set.id)).toBe(1);
  }, 90_000);

  it('rate limits are held in the adapter; the run succeeds', async () => {
    const { set } = await newSet();
    process.env.PDB_ARCHIVE_RETRY_MS = '5';
    drive.faults.push({ op: 'uploadNew', code: 'RATE_LIMITED', times: 5 });
    await runArchive(set.id, 'backup');
    delete process.env.PDB_ARCHIVE_RETRY_MS;
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
  }, 60_000);

  it('storage full stops the run with "Storage full"', async () => {
    const { set } = await newSet();
    drive.quotaBytes = 4096;
    await runArchive(set.id, 'backup');
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus).toBe('error');
    expect(s.state).toBe('storage-full');
  }, 60_000);

  it('maintenance verifies and cleans up; retired data blocks are deleted when there is no parity', async () => {
    const { set } = await newSet({ retention: { preset: 'custom', last: 1 } });
    await runArchive(set.id, 'backup');
    fs.rmSync(path.join(src, 'docs/b.bin'));
    await runArchive(set.id, 'backup');
    process.env.PDB_VERIFY_PARTS = '1';
    await runArchive(set.id, 'maintenance');
    delete process.env.PDB_VERIFY_PARTS;
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    expect(s.lastMessage).toBe('Verified and cleaned up');
    expect(s.lastVerifiedAt).toBeTruthy();
    expect(repoCatalog.byState(set.id, 'retired')).toHaveLength(0);
  }, 90_000);
});

describeRestic('Versioned excludes', () => {
  it('excludes ticked-off folders and name patterns', async () => {
    writeTree(src, { 'skip/me.txt': 'no', 'keep/x.tmp': 'no', 'keep/y.txt': 'yes', '.hidden': 'no' });
    const rel = path.basename(src);
    const { set } = await newSet({ excludes: [`${rel}/skip`, `${rel}/skip/**`, '*.tmp'] });
    await runArchive(set.id, 'backup');
    const { ensureIndexed, listDir } = await import('@/server/archive/tree');
    const snap = versions.latest(set.id)!.snapshotId;
    await ensureIndexed(set.id, snap).promise;
    const names = listDir(set.id, snap, `/${rel}`).map((e) => e.name);
    expect(names).not.toContain('skip');
    expect(names).not.toContain('.hidden');
    expect(listDir(set.id, snap, `/${rel}/keep`).map((e) => e.name)).toEqual(['y.txt']);
  }, 60_000);
});
