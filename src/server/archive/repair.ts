import fs from 'node:fs';
import path from 'node:path';
import { LOCAL_ROOT } from '../local';
import { archiveSets, type ArchiveRun } from './sets';
import { repoCatalog, type RepoFile } from './catalog';
import { versions, type SnapshotJson } from './versions';
import type { Session, ArchiveProgress, RepairStep } from './runner';
import { backupArgs, finish, engine } from './runner';
import { outcomeOf } from './errors';
import { setDirs } from './paths';
import { HttpError } from './drive-repo';
import { parity } from './parity-hooks';
import { createHash } from 'node:crypto';

/** Download a data block whole (SDK-verified) and check its SHA-256 against its name. */
async function readsBack(s: Session, f: { name: string; size: number; nodeUid: string | null } & Parameters<Session['repo']['downloadWhole']>[0], signal: AbortSignal): Promise<boolean> {
  const h = createHash('sha256');
  try {
    const n = await s.repo.downloadWhole(f, async (c) => void h.update(c), signal);
    return n === f.size && h.digest('hex') === f.name;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    const code = (e as { code?: string }).code;
    if (code === 'INTEGRITY' || code === 'DECRYPTION') return false;
    throw e;
  }
}

/** A local file whose SHA-256 is its name (a verified rebuilt block). */
async function fileMatches(file: string, name: string): Promise<boolean> {
  if (!fs.existsSync(/*turbopackIgnore: true*/ file)) return false;
  const h = createHash('sha256');
  for await (const c of fs.createReadStream(/*turbopackIgnore: true*/ file)) h.update(c as Buffer);
  return h.digest('hex') === name;
}

/**
 * The repair chain (docs/design/versioned-backup.md §9, §12.6). Steps 1–3 (move
 * back, restore from the trash, rebuild from parity) run automatically whenever a
 * file is needed; the "Repair" run walks them for everything marked missing.
 * What cannot be rebuilt needs the user, in this order:
 *   reupload  repair index, then a backup that reads every file again: data that
 *             is still in the sources is uploaded again;
 *   forget    repair snapshots --forget: removes unreadable files from old versions.
 * While a repair is open, retention and clean-up are blocked.
 */

export interface RepairReport {
  packs: string[];
  files: number;
  versions: number;
  /** Affected paths per version (bounded): for the review dialog only, never exported. */
  affected: { snapshotId: string; time: number; paths: string[] }[];
}

const reportFile = (setId: string) => path.join(/*turbopackIgnore: true*/ setDirs(setId).root, 'repair.json');

export function readRepairReport(setId: string): RepairReport | null {
  try {
    return JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ reportFile(setId), 'utf8'));
  } catch {
    return null;
  }
}

function writeReport(setId: string, r: RepairReport | null) {
  if (!r) fs.rmSync(/*turbopackIgnore: true*/ reportFile(setId), { force: true });
  else fs.writeFileSync(/*turbopackIgnore: true*/ reportFile(setId), JSON.stringify(r), { mode: 0o600 });
}

type Record_ = Omit<ArchiveRun, 'id'>;

export async function repair(
  s: Session,
  record: Record_,
  progress: (p: Partial<ArchiveProgress>) => void,
  log: (m: string) => void,
  signal: AbortSignal,
  step: RepairStep = 'rebuild',
): Promise<Record_> {
  const id = s.set.id;
  progress({ phase: 'repairing', detail: null });
  archiveSets.updateStatus(id, 'running', 'Repairing…', false);
  if (step === 'reupload') return reupload(s, record, log, signal);
  if (step === 'forget') return forget(s, record, log, signal);

  // Steps 1–3 for every file marked missing (or touched by a Drive event).
  const todo = [...repoCatalog.byState(id, 'missing'), ...repoCatalog.byState(id, 'check')];
  const lost: RepoFile[] = [];
  let fixed = 0;
  for (const f of todo) {
    if (signal.aborted) break;
    // A verified rebuilt copy left by an attempt whose upload failed: put it on Drive.
    const fresh = path.join(/*turbopackIgnore: true*/ s.dirs.spool, `rebuilt-${f.name}`);
    if (f.type === 'data' && (await fileMatches(fresh, f.name))) {
      if (f.nodeUid) await s.repo.trashAndDelete([f.nodeUid]);
      repoCatalog.setNode(id, 'data', f.name, null, f.parentUid);
      await s.repo.upload('data', f.name, fresh, fs.statSync(/*turbopackIgnore: true*/ fresh).size);
      repoCatalog.setState(id, 'data', f.name, 'ok');
      fs.rmSync(/*turbopackIgnore: true*/ fresh, { force: true });
      fixed++;
      continue;
    }
    try {
      let cur = await s.repo.locate(f);
      // Reported damaged by verify: read it again, fully verified (§9 repair chain).
      if (cur.state === 'check' && cur.type === 'data') {
        if (await readsBack(s, cur, signal)) {
          repoCatalog.setState(id, 'data', cur.name, 'ok');
        } else {
          // Still damaged: rebuild it from the extra protection into the spool first
          // (checked against its name). Only a good copy replaces the damaged one;
          // without one the damaged block stays (restic may still read parts of it).
          fs.rmSync(/*turbopackIgnore: true*/ fresh, { force: true });
          if (!(await parity.rebuild(id, s.repo, cur, fresh))) throw new HttpError(404, `data/${cur.name}: damaged, not rebuildable`, 'GONE');
          if (cur.nodeUid) await s.repo.trashAndDelete([cur.nodeUid]);
          repoCatalog.setNode(id, 'data', cur.name, null, cur.parentUid);
          await s.repo.upload('data', cur.name, fresh, fs.statSync(/*turbopackIgnore: true*/ fresh).size);
          repoCatalog.setState(id, 'data', cur.name, 'ok');
          fs.rmSync(/*turbopackIgnore: true*/ fresh, { force: true }); // only once it is on Drive
        }
      } else if (cur.state === 'check') repoCatalog.setState(id, cur.type, cur.name, 'ok');
      fixed++;
      continue;
    } catch (e) {
      // Only "gone and not rebuildable" counts as lost. Storage full, network or a
      // Proton outage fail the run instead: the next attempt can still rebuild.
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    }
    // Small files: the local copy written at upload time, else the copy under parity/meta/.
    const local = path.join(/*turbopackIgnore: true*/ s.dirs.meta, f.type, f.name);
    if (f.type !== 'data' && !fs.existsSync(/*turbopackIgnore: true*/ local)) {
      const copy = await s.repo.readMetaCopy(f.type, f.name);
      if (copy) {
        fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(local), { recursive: true });
        fs.writeFileSync(/*turbopackIgnore: true*/ local, copy);
      }
    }
    if (f.type !== 'data' && fs.existsSync(/*turbopackIgnore: true*/ local)) {
      const tmp = path.join(/*turbopackIgnore: true*/ s.dirs.spool, `repair-${f.name}`);
      fs.copyFileSync(/*turbopackIgnore: true*/ local, tmp);
      try {
        await s.repo.upload(f.type, f.name, tmp, f.size);
        fixed++;
        continue;
      } finally {
        fs.rmSync(/*turbopackIgnore: true*/ tmp, { force: true });
      }
    }
    lost.push(f);
  }
  log(`repair: ${fixed} file(s) put back or rebuilt, ${lost.length} lost`);
  // Saved rebuilt copies of blocks that no longer need one (/data is not a store).
  for (const name of fs.readdirSync(/*turbopackIgnore: true*/ s.dirs.spool)) {
    if (!name.startsWith('rebuilt-')) continue;
    const row = repoCatalog.get(id, 'data', name.slice('rebuilt-'.length));
    if (!row || (row.state !== 'check' && row.state !== 'missing')) fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ s.dirs.spool, name), { force: true });
  }
  const lostData = lost.filter((f) => f.type === 'data');
  if (!lostData.length && lost.length === 0) {
    const c = await engine(s, ['check', '--json'], signal);
    record.exitCode = c.code;
    if (c.code === 0) {
      writeReport(id, null);
      archiveSets.mergeStats(id, { missingPacks: 0, unrecoverablePacks: 0 });
      archiveSets.setState(id, 'healthy');
      finish(id, record, { ok: true, retry: false, state: null, message: '' }, false, fixed ? `Repaired: ${fixed} data block${fixed === 1 ? '' : 's'} put back or rebuilt` : 'Nothing to repair');
      return record;
    }
  }
  // Which files in which versions the lost data blocks hold (before any index repair).
  const report: RepairReport = { packs: lostData.map((f) => f.name), files: 0, versions: 0, affected: [] };
  if (lostData.length) {
    const bySnap = new Map<string, Set<string>>();
    const r = await engine(s, ['find', '--json', '--no-lock', ...lostData.flatMap((f) => ['--pack', f.name])], signal, {
      onJson: (m: Record<string, unknown>) => {
        const rows = Array.isArray(m.array) ? (m.array as Record<string, unknown>[]) : [m];
        for (const row of rows) {
          if (typeof row.snapshot !== 'string' || typeof row.path !== 'string') continue;
          const set = bySnap.get(row.snapshot) ?? new Set();
          set.add(row.path);
          bySnap.set(row.snapshot, set);
        }
      },
    });
    record.exitCode = r.code;
    const all = new Set<string>();
    for (const [snap, paths] of bySnap) {
      for (const p of paths) all.add(p);
      report.affected.push({ snapshotId: snap, time: versions.get(id, snap)?.time ?? 0, paths: [...paths].slice(0, 500) });
    }
    report.affected.sort((a, b) => b.time - a.time);
    report.files = all.size;
    report.versions = bySnap.size;
  }
  writeReport(id, report);
  const n = lostData.length || lost.length;
  const detail =
    report.files > 0
      ? `${n} data block${n === 1 ? '' : 's'} cannot be rebuilt. ${report.files.toLocaleString('en')} file${report.files === 1 ? '' : 's'} in ${report.versions} version${report.versions === 1 ? ' is' : 's are'} affected.`
      : `${n} file${n === 1 ? '' : 's'} of the backup data cannot be rebuilt.`;
  archiveSets.mergeStats(id, { missingPacks: repoCatalog.byState(id, 'missing').length, unrecoverablePacks: n });
  archiveSets.setState(id, 'needs-repair', detail);
  finish(id, record, { ok: false, retry: false, state: 'needs-repair', message: detail }, false);
  return record;
}

/**
 * Damaged blocks the rebuild step could not rebuild (still on Drive, state 'check',
 * named in the repair report): the next steps treat them like lost blocks.
 */
function damagedLeft(id: string): RepoFile[] {
  const names = new Set(readRepairReport(id)?.packs ?? []);
  return repoCatalog.byState(id, 'check').filter((f) => f.type === 'data' && names.has(f.name));
}

/** After a step no longer needs them: the damaged copies leave Drive and the catalog. */
async function dropDamaged(s: Session, files: RepoFile[], log: (m: string) => void) {
  if (!files.length) return;
  try {
    const uids = files.map((f) => f.nodeUid).filter((u): u is string => !!u);
    if (uids.length) await s.repo.trashAndDelete(uids);
    for (const f of files) repoCatalog.remove(s.set.id, 'data', f.name);
  } catch (e) {
    log(`repair: damaged data blocks stay on Drive for now (${(e as Error).message})`); // they stay 'gone'
  }
}

async function reupload(s: Session, record: Record_, log: (m: string) => void, signal: AbortSignal): Promise<Record_> {
  const id = s.set.id;
  const damaged = damagedLeft(id);
  const lost = [...repoCatalog.byState(id, 'missing'), ...damaged];
  // The index forgets the lost data blocks: they leave the listing first ('gone'),
  // so `repair index` rebuilds the index from the blocks that exist.
  for (const f of lost) if (f.type === 'data') repoCatalog.setState(id, 'data', f.name, 'gone');
  const undo = () => {
    for (const f of damaged) repoCatalog.setState(id, 'data', f.name, 'check');
  };
  const ri = await engine(s, ['repair', 'index', '--json'], signal);
  record.exitCode = ri.code;
  if (ri.code !== 0) {
    undo();
    finish(id, record, outcomeOf(ri.code, s.adapter.stats, ri.stderr, { stopped: signal.aborted }), signal.aborted);
    return record;
  }
  // … and a backup that reads every file uploads what the sources still have.
  const set = archiveSets.get(id)!;
  const args = backupArgs(set).filter((a) => a !== '--skip-if-unchanged');
  args.splice(args.indexOf('--'), 0, '--force'); // a flag, so before "--"
  const b = await engine(s, args, signal, { cwd: LOCAL_ROOT });
  record.exitCode = b.code;
  const out = outcomeOf(b.code, s.adapter.stats, b.stderr, { stopped: signal.aborted });
  if (!out.ok) {
    undo(); // a new attempt finds them again (the next "repair index" leaves them out again)
    finish(id, record, out, signal.aborted);
    return record;
  }
  const snaps = await engine(s, ['snapshots', '--json', '--no-lock'], signal);
  if (snaps.code === 0 && Array.isArray(snaps.last?.array)) {
    const list = snaps.last!.array as SnapshotJson[];
    versions.sync(id, list);
    const newest = [...list].sort((a, b2) => Date.parse(b2.time) - Date.parse(a.time))[0];
    if (newest) archiveSets.setParent(id, newest.id);
  }
  const c = await engine(s, ['check', '--json'], signal);
  for (const f of lost) if (f.type === 'data' && f.state === 'missing') repoCatalog.remove(id, 'data', f.name);
  await dropDamaged(s, damaged, log);
  if (c.code === 0) {
    writeReport(id, null);
    archiveSets.mergeStats(id, { missingPacks: 0, unrecoverablePacks: 0 });
    archiveSets.setState(id, 'healthy');
    finish(id, record, { ok: true, retry: false, state: null, message: '' }, false, 'Repaired: the missing data was uploaded again from the sources');
  } else {
    const rep = readRepairReport(id);
    const detail = 'Some files are no longer in the sources. Remove the unreadable files from the old versions to finish the repair.';
    if (rep) writeReport(id, rep);
    archiveSets.setState(id, 'needs-repair', detail);
    finish(id, record, { ok: false, retry: false, state: 'needs-repair', message: detail }, false);
  }
  log('repair: index rebuilt and sources read again');
  return record;
}

async function forget(s: Session, record: Record_, log: (m: string) => void, signal: AbortSignal): Promise<Record_> {
  const id = s.set.id;
  const damaged = damagedLeft(id);
  const lost = [...repoCatalog.byState(id, 'missing'), ...repoCatalog.byState(id, 'gone'), ...damaged];
  if (lost.some((f) => f.type === 'data')) {
    for (const f of lost) if (f.type === 'data') repoCatalog.setState(id, 'data', f.name, 'gone');
    const ri = await engine(s, ['repair', 'index', '--json'], signal);
    if (ri.code !== 0) {
      for (const f of damaged) repoCatalog.setState(id, 'data', f.name, 'check');
      finish(id, record, outcomeOf(ri.code, s.adapter.stats, ri.stderr, { stopped: signal.aborted }), signal.aborted);
      return record;
    }
    // Gone rows that still have a node are damaged copies an earlier step hid: delete them now.
    const withNode = lost.filter((f) => f.type === 'data' && f.nodeUid);
    for (const f of lost) if (f.type === 'data' && !f.nodeUid) repoCatalog.remove(id, 'data', f.name);
    await dropDamaged(s, withNode, log);
  }
  const r = await engine(s, ['repair', 'snapshots', '--forget'], signal);
  record.exitCode = r.code;
  if (r.code !== 0) {
    finish(id, record, outcomeOf(r.code, s.adapter.stats, r.stderr, { stopped: signal.aborted }), signal.aborted);
    return record;
  }
  const snaps = await engine(s, ['snapshots', '--json', '--no-lock'], signal);
  if (snaps.code === 0 && Array.isArray(snaps.last?.array)) {
    const list = snaps.last!.array as SnapshotJson[];
    versions.sync(id, list);
    const newest = [...list].sort((a, b) => Date.parse(b.time) - Date.parse(a.time))[0];
    archiveSets.setParent(id, newest?.id ?? null);
  }
  const c = await engine(s, ['check', '--json'], signal);
  record.exitCode = c.code;
  if (c.code === 0) {
    writeReport(id, null);
    archiveSets.mergeStats(id, { missingPacks: 0, unrecoverablePacks: 0 });
    archiveSets.setState(id, 'healthy');
    finish(id, record, { ok: true, retry: false, state: null, message: '' }, false, 'Repaired: unreadable files were removed from the old versions');
  } else {
    finish(id, record, { ok: false, retry: false, state: 'needs-repair', message: 'The repair did not finish. Details are in the diagnostics export.' }, false);
  }
  log('repair: snapshots repaired');
  return record;
}
