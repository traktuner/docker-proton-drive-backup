import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, writeTree, noise, testDir } from './helpers';
import { LOCAL_ROOT } from '@/server/local';
import { archiveSets } from '@/server/archive/sets';
import { repoCatalog } from '@/server/archive/catalog';
import { versions } from '@/server/archive/versions';
import { setDirs } from '@/server/archive/paths';
import { prepareDraft, createFromDraft, importExisting, removeLocalState } from '@/server/archive/create';
import { runArchive, setArchiveDepsForTests, recoveryFileFor, startArchiveRun, stopArchiveRun, archiveQueueState, rearmQueued, archiveRunning, stopAllArchiveRuns } from '@/server/archive/runner';
import { maintenanceDue, backupDue } from '@/server/archive/view';
import { startRestore, dumpPath } from '@/server/archive/restore';
import { DriveRepo } from '@/server/archive/drive-repo';
import { RestAdapter } from '@/server/archive/rest';
import { stripes } from '@/server/archive/parity';
import { MSG } from '@/server/archive/errors';
import { isBackupSetBusy } from '@/server/backup-lock';
import { getDb } from '@/server/db';
import { DriveError } from '@/server/proton/types';
import type { FileType } from '@/server/archive/catalog';

/** Regression tests for the phase 1–3 review findings. */
let drive: FakeDrive;
let n = 0;
let src = '';

beforeAll(() => {
  process.env.PDB_PACK_SIZE_MIB = '4';
  process.env.PDB_ARCHIVE_RETRY_MS = '5';
  process.env.PDB_VERIFY_PARTS = '1';
});
afterAll(() => {
  for (const k of ['PDB_PACK_SIZE_MIB', 'PDB_ARCHIVE_RETRY_MS', 'PDB_VERIFY_PARTS', 'RESTORE_DIR', 'PDB_ARCHIVE_HOLD_MS']) delete process.env[k];
  setArchiveDepsForTests(undefined);
});
beforeEach(() => {
  drive = new FakeDrive();
  setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls });
  n++;
  src = path.join(LOCAL_ROOT, `fx${n}`);
  writeTree(src, { 'a.bin': noise(5 << 20, n), 'b.bin': noise(5 << 20, n + 70), 'c.txt': 'small' });
});

async function newSet(extra: Partial<Parameters<typeof createFromDraft>[1]> = {}) {
  const d = await prepareDraft();
  return createFromDraft(d.draftId, { name: `Fx${n}`, sourcePaths: [src], targetPath: '/', protection: 'off', ...extra })!;
}

describeRestic('Review fixes', () => {
  it('a new set over an existing backup folder changes nothing there and forgets the folder', async () => {
    const first = await newSet();
    await runArchive(first.id, 'backup');
    const keyFile = drive.at(`${first.folderName}/backup data - do not modify/key/recovery key.txt`)!;
    const before = keyFile.revisions.length;
    const keysBefore = repoCatalog.list(first.id, 'keys').length;
    archiveSets.delete(first.id); // "Remove from this app"
    removeLocalState(first.id);
    const again = await newSet({ name: first.name });
    expect(again.folderName).toBe(first.folderName);
    // Something missing there that a normal run would create (a type folder): still untouched.
    const locks = drive.at(`${first.folderName}/backup data - do not modify/repo/locks`)!;
    drive.nodes.delete(locks.uid);
    const nodesBefore = drive.nodes.size;
    const revsBefore = [...drive.nodes.values()].reduce((a, x) => a + (x.revisions?.length ?? 0), 0);
    await runArchive(again.id, 'backup');
    expect(drive.nodes.size).toBe(nodesBefore);
    expect([...drive.nodes.values()].reduce((a, x) => a + (x.revisions?.length ?? 0), 0)).toBe(revsBefore);
    const s = archiveSets.get(again.id)!;
    expect(s.lastMessage).toBe(MSG.existing);
    expect(s.folderUid).toBeNull();
    expect(keyFile.revisions).toHaveLength(before);
    const keyFolder = drive.at(`${first.folderName}/backup data - do not modify/repo/keys`)!;
    expect([...drive.nodes.values()].filter((x) => x.parentUid === keyFolder.uid)).toHaveLength(keysBefore);
  }, 90_000);

  it('a client that closes a whole-block download gives the download back', async () => {
    const set = await newSet();
    await runArchive(set.id, 'backup');
    let active = 0;
    const orig = drive.downloadNode.bind(drive);
    drive.downloadNode = async (uid, write) => {
      active++;
      try {
        return await orig(uid, async (c) => {
          await write(c);
          await new Promise((r) => setTimeout(r, 20));
        });
      } finally {
        active--;
      }
    };
    const s = archiveSets.get(set.id)!;
    const repo = new DriveRepo({ drive, set: s, dirs: setDirs(set.id), installationId: 'x', retryBaseMs: 1 });
    const adapter = new RestAdapter({ repo, owner: 'b:r' });
    await adapter.start();
    const pack = repoCatalog.list(set.id, 'data').sort((a, b) => b.size - a.size)[0];
    await new Promise<void>((resolve) => {
      const req = http.get(
        { host: '127.0.0.1', port: adapter.port, path: `/data/${pack.name}`, headers: { authorization: `Basic ${Buffer.from(`${adapter.username}:${adapter.password}`).toString('base64')}` } },
        (res) => {
          res.once('data', () => {
            req.destroy(); // restic stopped
            resolve();
          });
        },
      );
      req.on('error', () => resolve());
    });
    for (let i = 0; i < 100 && active > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(active).toBe(0);
    await adapter.close();
  }, 60_000);

  it('a failed maintenance is not due again at once; it retries the next night; other runs keep the backup slot', async () => {
    const set = await newSet({ schedule: 'daily', scheduleHour: 3 });
    await runArchive(set.id, 'backup');
    const slot = archiveSets.get(set.id)!.lastRunAt;
    // Damaged on Drive: Proton refuses it (integrity); verify must not hang on it.
    drive.faults.push({ op: 'downloadNode', code: 'INTEGRITY', times: 50 });
    const t0 = Date.now();
    await runArchive(set.id, 'maintenance');
    drive.faults.length = 0;
    expect(Date.now() - t0).toBeLessThan(60_000);
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus).toBe('error');
    expect(maintenanceDue(s, new Date())).toBe(false);
    expect(s.stats.maintRetryAt! - Date.now()).toBeGreaterThan(19 * 3600_000);
    expect(maintenanceDue(s, new Date(Date.now() + 21 * 3600_000))).toBe(true);
    expect(s.lastRunAt).toBe(slot); // a verify does not take the backup slot
  }, 90_000);

  it('restore to folder takes names with [ ] literally', async () => {
    writeTree(src, { 'Movie [1080p]/x.txt': 'film' });
    const set = await newSet();
    await runArchive(set.id, 'backup');
    const dir = path.join(testDir(), `restore-${n}`);
    fs.mkdirSync(dir, { recursive: true });
    process.env.RESTORE_DIR = dir;
    const r = startRestore(set.id, versions.latest(set.id)!.snapshotId, [`/${path.basename(src)}/Movie [1080p]`]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (let i = 0; i < 300 && isBackupSetBusy(set.id); i++) await new Promise((x) => setTimeout(x, 100));
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    expect(fs.readFileSync(path.join(r.target, path.basename(src), 'Movie [1080p]', 'x.txt'), 'utf8')).toBe('film');
  }, 90_000);

  it('a block verify reports damaged is read again; still damaged, it is rebuilt from parity; a backup never clears the repair', async () => {
    const set = await newSet({ protection: 'standard' });
    await runArchive(set.id, 'backup');
    const victim = repoCatalog.list(set.id, 'data').sort((a, b) => b.size - a.size)[0];
    const node = drive.nodes.get(victim.nodeUid!)!;
    drive.corrupt.add(node.name);
    await runArchive(set.id, 'verify');
    let s = archiveSets.get(set.id)!;
    expect(s.state).toBe('needs-repair');
    expect(repoCatalog.get(set.id, 'data', victim.name)!.state).toBe('check');
    writeTree(src, { 'd.txt': 'more' });
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.state).toBe('needs-repair'); // only a repair clears it
    await runArchive(set.id, 'repair');
    s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    expect(s.state).toBe('healthy');
    expect(repoCatalog.get(set.id, 'data', victim.name)!.nodeUid).not.toBe(victim.nodeUid);
    // The fake corrupts by name; the rebuilt block has the same name but good bytes.
    drive.corrupt.clear();
    await runArchive(set.id, 'verify');
    expect(archiveSets.get(set.id)!.lastStatus).toBe('success');
  }, 120_000);

  it('storage full during a rebuild fails the repair; it does not call the block lost', async () => {
    const set = await newSet({ protection: 'standard' });
    await runArchive(set.id, 'backup');
    const victim = repoCatalog.list(set.id, 'data').sort((a, b) => b.size - a.size)[0];
    drive.nodes.delete(victim.nodeUid!);
    repoCatalog.setState(set.id, 'data', victim.name, 'missing');
    drive.quotaBytes = drive.usedBytes; // nothing more fits
    process.env.PDB_ARCHIVE_HOLD_MS = '50';
    await runArchive(set.id, 'repair');
    delete process.env.PDB_ARCHIVE_HOLD_MS;
    let s = archiveSets.get(set.id)!;
    expect(s.lastStatus).toBe('error');
    expect(s.stats.unrecoverablePacks ?? 0).toBe(0);
    drive.quotaBytes = Infinity;
    await runArchive(set.id, 'repair');
    s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    expect(s.state).toBe('healthy');
  }, 120_000);

  it('switching protection on: the next clean-up puts every existing block into a group', async () => {
    const set = await newSet({ protection: 'off' });
    await runArchive(set.id, 'backup');
    expect(stripes.all(set.id)).toHaveLength(0);
    archiveSets.update(set.id, { protection: 'standard' });
    await runArchive(set.id, 'cleanup');
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    for (const f of repoCatalog.list(set.id, 'data')) expect(stripes.groupsOf(set.id, f.name).length, f.name).toBe(1);
  }, 120_000);

  it('a full group is sealed and leaves no running sums on /data', async () => {
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 18; i++) files[`many/f${i}.bin`] = noise(4 << 20, 500 + i);
    writeTree(src, files);
    const set = await newSet({ protection: 'standard' });
    await runArchive(set.id, 'backup');
    const full = stripes.all(set.id).filter((g) => g.members >= 16);
    expect(full.length).toBeGreaterThan(0);
    for (const g of full) {
      expect(g.state).toBe('sealed');
      expect(fs.readdirSync(setDirs(set.id).parity).filter((f) => f.startsWith(g.groupId))).toEqual([]);
    }
  }, 180_000);

  it('a queued run can be stopped before it starts; it takes its slot; Run again re-arms it', async () => {
    const a = await newSet();
    const b = await newSet({ name: `Fx${n}-b`, schedule: 'daily', scheduleHour: 3 });
    const idle = async () => {
      for (let i = 0; i < 600 && (isBackupSetBusy(a.id) || isBackupSetBusy(b.id)); i++) await new Promise((r) => setTimeout(r, 50));
    };
    const busyA = async () => {
      for (let i = 0; i < 200 && !archiveRunning(a.id); i++) await new Promise((r) => setTimeout(r, 20));
    };
    drive.uploadDelayMs = 100;
    expect(startArchiveRun(a.id, 'backup')).toBe(true);
    await busyA();
    expect(startArchiveRun(b.id, 'backup')).toBe(true);
    expect(archiveQueueState(b.id)).toBe('queued');
    expect(stopArchiveRun(b.id)).toBe(true);
    expect(archiveQueueState(b.id)).toBe('stopped');
    expect(rearmQueued(b.id, 'maintenance')).toBe(false); // only the same kind
    expect(startArchiveRun(b.id, 'maintenance')).toBe(false); // the scheduler cannot re-arm it
    await idle();
    expect(archiveQueueState(b.id)).toBeNull();
    expect(versions.count(b.id)).toBe(0);
    const sb = archiveSets.get(b.id)!;
    expect(sb.lastStatus).toBe('cancelled');
    expect(sb.lastRunAt).not.toBeNull(); // the slot is taken: not queued again at the next tick
    // Stopped, then Run again while still waiting: it runs.
    writeTree(src, { 'q.txt': 'again' });
    expect(startArchiveRun(a.id, 'backup')).toBe(true);
    await busyA();
    expect(startArchiveRun(b.id, 'backup')).toBe(true);
    expect(stopArchiveRun(b.id)).toBe(true);
    expect(rearmQueued(b.id, 'backup')).toBe(true);
    expect(archiveQueueState(b.id)).toBe('queued');
    drive.uploadDelayMs = 0;
    await idle();
    expect(versions.count(b.id)).toBe(1);
  }, 180_000);

  it('Stop between leaving the queue and the engine start ends the run, and leaves nothing behind', async () => {
    const set = await newSet();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => (await gate, null), requests: async () => drive.totalCalls });
    const p = runArchive(set.id, 'backup');
    for (let i = 0; i < 100 && !archiveRunning(set.id); i++) await new Promise((r) => setTimeout(r, 10));
    expect(archiveQueueState(set.id)).toBeNull();
    expect(stopArchiveRun(set.id)).toBe(true); // reaches the running run, not a stale queue entry
    release();
    await p;
    expect(archiveSets.get(set.id)!.lastStatus).toBe('cancelled');
    expect(versions.count(set.id)).toBe(0);
    expect(archiveQueueState(set.id)).toBeNull();
    // The next run is a normal run.
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.lastStatus).toBe('success');
  }, 90_000);

  it('a download that finds a data block missing on Drive marks the set for repair', async () => {
    const set = await newSet({ protection: 'off' });
    await runArchive(set.id, 'backup');
    for (const f of repoCatalog.list(set.id, 'data')) drive.nodes.delete(f.nodeUid!); // deleted for good, no parity
    process.env.PDB_ARCHIVE_HOLD_MS = '50';
    const r = await dumpPath(set.id, versions.latest(set.id)!.snapshotId, `/${path.basename(src)}/a.bin`, 'file', async () => {});
    delete process.env.PDB_ARCHIVE_HOLD_MS;
    expect(r.ok).toBe(false);
    const s = archiveSets.get(set.id)!;
    expect(s.state).toBe('needs-repair');
    expect(repoCatalog.byState(set.id, 'missing').length).toBeGreaterThan(0);
  }, 90_000);

  it('container stop: a running backup stops cleanly, leaves no lock, and runs again after the start', async () => {
    const set = await newSet();
    writeTree(src, { 'big1.bin': noise(6 << 20, 31), 'big2.bin': noise(6 << 20, 32) });
    drive.uploadDelayMs = 300;
    const p = runArchive(set.id, 'backup');
    for (let i = 0; i < 200 && !(archiveRunning(set.id) && drive.calls.uploadNew > 4); i++) await new Promise((r) => setTimeout(r, 50));
    expect(await stopAllArchiveRuns(25_000)).toBe(0);
    await p;
    drive.uploadDelayMs = 0;
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus).toBe('cancelled');
    expect(s.lastMessage).toBe('Interrupted by a restart');
    expect(s.lastRunAt).toBeNull(); // due again
    expect(repoCatalog.list(set.id, 'locks')).toEqual([]);
  }, 90_000);

  it('a version is forgotten only together with its copy under parity/meta; it never comes back', async () => {
    const set = await newSet({ retention: { preset: 'custom', last: 1 } });
    await runArchive(set.id, 'backup');
    const first = versions.latest(set.id)!.snapshotId;
    const metaKey = `snapshots/${first}`;
    const snapUid = repoCatalog.get(set.id, 'snapshots', first)!.nodeUid!;
    const metaUid = repoCatalog.get(set.id, 'meta' as FileType, metaKey)!.nodeUid!;
    // The copy's delete fails twice (restic tries the DELETE again), then works.
    const order: string[] = [];
    let fails = 2;
    const orig = drive.trash.bind(drive);
    drive.trash = async (uids) => {
      if (uids.includes(metaUid) && fails-- > 0) {
        expect(drive.nodes.get(snapUid)!.trashed).toBe(false); // the version is untouched while its copy stays
        throw new DriveError('INVALID_NAME', 'refused');
      }
      for (const u of uids) if (u === metaUid || u === snapUid) order.push(u === metaUid ? 'copy' : 'version');
      return orig(uids);
    };
    writeTree(src, { 'f.txt': 'newer' });
    await runArchive(set.id, 'backup');
    drive.trash = orig;
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    expect(fails).toBe(-1); // it failed twice, then worked
    expect(order).toEqual(['copy', 'version']);
    expect(versions.count(set.id)).toBe(1);
    expect(repoCatalog.get(set.id, 'meta' as FileType, metaKey)).toBeNull();
    // A cold start (catalog rebuilt from Drive) does not bring it back.
    repoCatalog.clear(set.id);
    const s0 = archiveSets.get(set.id)!;
    const { catalogComplete: _done, ...layout } = s0.layout;
    archiveSets.setLayout(set.id, layout, s0.folderUid);
    await runArchive(set.id, 'prepare');
    expect(versions.count(set.id)).toBe(1);
  }, 180_000);

  for (const step of ['reupload', 'forget'] as const) {
    it(`a damaged block that cannot be rebuilt stays until the user picks a step; "${step}" then finishes the repair`, async () => {
      const set = await newSet({ protection: 'off' });
      await runArchive(set.id, 'backup');
      const victim = repoCatalog.list(set.id, 'data').sort((a, b) => b.size - a.size)[0];
      drive.corrupt.add(drive.nodes.get(victim.nodeUid!)!.name);
      await runArchive(set.id, 'verify');
      expect(repoCatalog.get(set.id, 'data', victim.name)!.state).toBe('check');
      await runArchive(set.id, 'repair');
      expect(archiveSets.get(set.id)!.state).toBe('needs-repair');
      expect(drive.nodes.has(victim.nodeUid!) && !drive.nodes.get(victim.nodeUid!)!.trashed).toBe(true); // never deleted without a good copy
      await runArchive(set.id, 'repair', { step });
      let s = archiveSets.get(set.id)!;
      expect(s.lastStatus, s.lastMessage!).toBe('success');
      expect(s.state).toBe('healthy');
      expect(repoCatalog.get(set.id, 'data', victim.name)).toBeNull();
      expect(!drive.nodes.has(victim.nodeUid!) || drive.nodes.get(victim.nodeUid!)!.trashed).toBe(true);
      // The repair holds: a new backup and a full verify find nothing.
      writeTree(src, { 'after.txt': step });
      await runArchive(set.id, 'backup');
      expect(archiveSets.get(set.id)!.state).toBe('healthy');
      await runArchive(set.id, 'verify');
      s = archiveSets.get(set.id)!;
      expect(s.lastStatus, s.lastMessage!).toBe('success');
      expect(s.state).toBe('healthy');
    }, 180_000);
  }

  it('a rebuilt block whose upload failed is used again by the next repair', async () => {
    const set = await newSet({ protection: 'standard' });
    await runArchive(set.id, 'backup');
    const victim = repoCatalog.list(set.id, 'data').sort((a, b) => b.size - a.size)[0];
    drive.corrupt.add(drive.nodes.get(victim.nodeUid!)!.name);
    await runArchive(set.id, 'verify');
    drive.faults.push({ op: 'uploadNew', code: 'QUOTA', times: 1, match: (name) => name === victim.name });
    await runArchive(set.id, 'repair');
    expect(archiveSets.get(set.id)!.lastStatus).toBe('error');
    expect(fs.existsSync(path.join(setDirs(set.id).spool, `rebuilt-${victim.name}`))).toBe(true); // kept, verified
    drive.corrupt.clear(); // the fake corrupts by name; the rebuilt copy is good
    await runArchive(set.id, 'repair');
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    expect(s.state).toBe('healthy');
    expect(fs.existsSync(path.join(setDirs(set.id).spool, `rebuilt-${victim.name}`))).toBe(false);
  }, 180_000);

  it('a queued backup stopped before it started ends its pending retry', async () => {
    const a = await newSet();
    const b = await newSet({ name: `Fx${n}-r`, schedule: 'daily', scheduleHour: 3 });
    archiveSets.setRetry(b.id, 1, Date.now() - 1000);
    archiveSets.setState(b.id, 'waiting');
    drive.uploadDelayMs = 100;
    expect(startArchiveRun(a.id, 'backup')).toBe(true);
    for (let i = 0; i < 200 && !archiveRunning(a.id); i++) await new Promise((r) => setTimeout(r, 20));
    expect(startArchiveRun(b.id, 'backup', { retry: true })).toBe(true);
    expect(stopArchiveRun(b.id)).toBe(true);
    for (let i = 0; i < 600 && (isBackupSetBusy(a.id) || isBackupSetBusy(b.id)); i++) await new Promise((r) => setTimeout(r, 50));
    drive.uploadDelayMs = 0;
    const sb = archiveSets.get(b.id)!;
    expect(sb.retryAt).toBeNull();
    expect(sb.state).not.toBe('waiting');
    expect(backupDue(sb, new Date())).toBe(false);
  }, 120_000);

  it('maintenance never deletes a data block the catalog does not know (older /data, another installation)', async () => {
    const set = await newSet();
    await runArchive(set.id, 'backup');
    const f = repoCatalog.list(set.id, 'data')[0];
    // A block another installation (or this one, before /data was restored from an
    // older copy) uploaded: on Drive, unknown to this catalog.
    const foreign = f.name.slice(0, 2) + 'e'.repeat(62);
    const tmp = path.join(testDir(), `foreign-${n}`);
    fs.writeFileSync(tmp, noise(1 << 20, 99));
    const up = await drive.uploadNew(f.parentUid!, foreign, { abs: tmp, size: 1 << 20, mtimeMs: Date.now() }, { mediaType: 'application/octet-stream', thumbnails: false });
    await runArchive(set.id, 'maintenance');
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    expect(repoCatalog.get(set.id, 'data', foreign)).toBeNull();
    expect(drive.nodes.has(up.nodeUid) && !drive.nodes.get(up.nodeUid)!.trashed).toBe(true);
  }, 120_000);

  it('import keeps the key copy setting as on Drive; parity/meta copies bring back a lost version', async () => {
    const set = await newSet({ keyOnDrive: false });
    await runArchive(set.id, 'backup');
    writeTree(src, { 'e.txt': 'second' });
    await runArchive(set.id, 'backup');
    expect(versions.count(set.id)).toBe(2);
    expect(drive.at(`${set.folderName}/backup data - do not modify/key`)).toBeUndefined();
    // A version file lost on Drive, and /data lost too.
    const snap = repoCatalog.list(set.id, 'snapshots')[0];
    drive.nodes.delete(snap.nodeUid!);
    const rec = recoveryFileFor(archiveSets.get(set.id)!)!;
    archiveSets.delete(set.id);
    removeLocalState(set.id);
    getDb().exec("DELETE FROM app_meta WHERE key = 'archive.installationId'");
    const imp = await importExisting(drive, { name: 'Back', targetPath: '/', folderName: set.folderName, sourcePaths: [src], secret: rec, takeOver: true });
    expect(imp.ok, !imp.ok ? imp.error : '').toBe(true);
    if (!imp.ok) return;
    expect(archiveSets.get(imp.set.id)!.keyOnDrive).toBe(false);
    await runArchive(imp.set.id, 'prepare');
    expect(versions.count(imp.set.id)).toBe(2);
    expect(drive.at(`${set.folderName}/backup data - do not modify/key`)).toBeUndefined();
  }, 120_000);
});
