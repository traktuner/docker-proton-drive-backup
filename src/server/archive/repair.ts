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
    try {
      await s.repo.locate(f);
      fixed++;
      continue;
    } catch {
      /* not found, not rebuildable from parity */
    }
    // Small files: the local copy written at upload time.
    const local = path.join(/*turbopackIgnore: true*/ s.dirs.meta, f.type, f.name);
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

async function reupload(s: Session, record: Record_, log: (m: string) => void, signal: AbortSignal): Promise<Record_> {
  const id = s.set.id;
  const lost = repoCatalog.byState(id, 'missing');
  // The index forgets the lost data blocks: they leave the listing first ('gone'),
  // so `repair index` rebuilds the index from the blocks that exist.
  for (const f of lost) if (f.type === 'data') repoCatalog.setState(id, 'data', f.name, 'gone');
  const ri = await engine(s, ['repair', 'index', '--json'], signal);
  record.exitCode = ri.code;
  if (ri.code !== 0) {
    finish(id, record, outcomeOf(ri.code, s.adapter.stats, ri.stderr, { stopped: signal.aborted }), signal.aborted);
    return record;
  }
  // … and a backup that reads every file uploads what the sources still have.
  const set = archiveSets.get(id)!;
  const b = await engine(s, [...backupArgs(set).filter((a) => a !== '--skip-if-unchanged'), '--force'], signal, { cwd: LOCAL_ROOT });
  record.exitCode = b.code;
  const out = outcomeOf(b.code, s.adapter.stats, b.stderr, { stopped: signal.aborted });
  if (!out.ok) {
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
  for (const f of lost) if (f.type === 'data') repoCatalog.remove(id, 'data', f.name);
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
  const lost = [...repoCatalog.byState(id, 'missing'), ...repoCatalog.byState(id, 'gone')];
  if (lost.some((f) => f.type === 'data')) {
    for (const f of lost) if (f.type === 'data') repoCatalog.setState(id, 'data', f.name, 'gone');
    const ri = await engine(s, ['repair', 'index', '--json'], signal);
    if (ri.code !== 0) {
      finish(id, record, outcomeOf(ri.code, s.adapter.stats, ri.stderr, { stopped: signal.aborted }), signal.aborted);
      return record;
    }
    for (const f of lost) if (f.type === 'data') repoCatalog.remove(id, 'data', f.name);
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
