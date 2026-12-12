import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { meta } from '../db';
import { LOCAL_ROOT, sourceMark } from '../local';
import { claimBackupSet, releaseBackupSet, isBackupSetBusy } from '../backup-lock';
import { enqueueRun } from '../runner';
import { makeThrottle } from '../traffic';
import { getUploadConfig } from '../upload-config';
import { getMirrorSafetyConfig } from '../mirror-safety';
import { drive as appDrive, runtime, writeGate as appWriteGate, setBackupRunning } from '../drive';
import type { DriveService } from '../proton/types';
import { archiveSets, archiveRuns, RECOMMENDED, type ArchiveSet, type ArchiveRun } from './sets';
import { repoCatalog, lockCatalog } from './catalog';
import { setDirs, ensureDirs, type SetDirs } from './paths';
import { DriveRepo } from './drive-repo';
import { RestAdapter } from './rest';
import { runRestic, PACK_SIZE_MIB, type ResticResult } from './restic';
import { readInitFiles, readPasswordFile, recoveryFile, type InitFiles } from './keys';
import { outcomeOf, MSG, scrub, type Outcome } from './errors';
import { versions, type SnapshotJson } from './versions';
import { parity } from './parity-hooks';
import { checkDrift } from './events';
import { refreshFolderSize } from '../folder-size';

/**
 * Runs of Versioned sets (docs/design/versioned-backup.md §7): backup, maintenance
 * (verify + clean up), download, cold start. Backups share the process-wide run
 * queue with the file modes. Module state lives on globalThis (Next.js may load
 * this module more than once).
 */

export type RunKind = 'backup' | 'maintenance' | 'verify' | 'cleanup' | 'repair' | 'restore' | 'prepare';
export type Phase = 'preparing' | 'scanning' | 'uploading' | 'saving' | 'verifying' | 'cleaning' | 'restoring' | 'repairing';

export interface ArchiveProgress {
  kind: RunKind;
  phase: Phase;
  percent: number | null;
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  /** Bytes uploaded to Drive in this run. */
  uploadedBytes: number;
  etaSec: number | null;
  detail: string | null;
  startedAt: number;
}

interface Running {
  kind: RunKind;
  ctrl: AbortController;
  stopReason?: 'user' | 'backup-due';
}

interface Deps {
  drive: () => Promise<DriveService>;
  writeGate: () => Promise<string | null>;
  requests: () => Promise<number>;
}

interface State {
  running: Map<string, Running>;
  progress: Map<string, ArchiveProgress>;
  bootId: string;
  deps?: Deps;
  /** Measurements (spike): called with the engine's pid and arguments. */
  spawnHook?: (pid: number, args: string[]) => void;
  diag: Map<string, { exitCodes: { at: number; kind: string; code: number }[]; stderr: string; adapter?: unknown }>;
}
const g = globalThis as unknown as { __pdArchive?: State };
const st: State = g.__pdArchive ?? (g.__pdArchive = { running: new Map(), progress: new Map(), bootId: randomUUID().slice(0, 8), diag: new Map() });

const defaultDeps: Deps = {
  drive: appDrive,
  writeGate: appWriteGate,
  requests: async () => (await runtime()).requestStats().total,
};
const deps = () => st.deps ?? defaultDeps;

/** Tests: run against a fake Drive without a runtime. */
export function setArchiveDepsForTests(d: Partial<Deps> | undefined) {
  st.deps = d ? { ...defaultDeps, ...d } : undefined;
}

export function setSpawnHook(fn: State['spawnHook']) {
  st.spawnHook = fn;
}

export const archiveProgress = (id: string) => st.progress.get(id) ?? null;
export const archiveRunning = (id: string) => st.running.get(id)?.kind ?? null;

/** Diagnostics: last exit codes and a scrubbed stderr tail (no keys, no file names). */
export function archiveDiagnostics(id: string) {
  return st.diag.get(id) ?? null;
}

function noteExit(id: string, kind: string, r: ResticResult, secrets: string[]) {
  const d = st.diag.get(id) ?? { exitCodes: [], stderr: '' };
  d.exitCodes = [...d.exitCodes, { at: Date.now(), kind, code: r.code }].slice(-10);
  // Paths in stderr are file names: keep only lines without a slash.
  d.stderr = scrub(r.stderr, secrets)
    .split('\n')
    .filter((l) => !l.includes('/'))
    .slice(-20)
    .join('\n');
  st.diag.set(id, d);
}

/** Stable per installation: owner.json names it (two-writer guard, §10). */
export function installationId(): string {
  let id = meta.get('archive.installationId');
  if (!id) {
    id = randomUUID();
    meta.set('archive.installationId', id);
  }
  return id;
}

const throttle = makeThrottle(() => getUploadConfig().limitKBps);

/* ------------------------------------------------------------------ session */

export interface Session {
  set: ArchiveSet;
  dirs: SetDirs;
  repo: DriveRepo;
  adapter: RestAdapter;
  owner: string;
  close(): Promise<void>;
}

async function openSession(set: ArchiveSet, signal: AbortSignal, onFatal: (code: string) => void, log: (m: string) => void): Promise<Session> {
  const dirs = setDirs(set.id);
  ensureDirs(dirs);
  const d = await deps().drive();
  const repo: DriveRepo = new DriveRepo({
    drive: d,
    set,
    dirs,
    installationId: installationId(),
    log,
    throttle,
    holdMs: Number(process.env.PDB_ARCHIVE_HOLD_MS) || undefined,
    retryBaseMs: Number(process.env.PDB_ARCHIVE_RETRY_MS) || undefined,
    rebuild: (f): Promise<boolean> => parity.rebuild(set.id, repo, f),
  });
  const owner = `${st.bootId}:${randomUUID().slice(0, 8)}`;
  const adapter = new RestAdapter({
    repo,
    owner,
    log,
    onFatal,
    isStripeMember: (pack) => parity.isMember(set.id, pack),
    onPackStored: set.protection === 'off' ? undefined : (name, spool, size) => parity.addPack(set.id, set.protection, name, spool, size, log),
  });
  await adapter.start();
  void signal;
  return {
    set,
    dirs,
    repo,
    adapter,
    owner,
    close: () => adapter.close(),
  };
}

export function engine(s: Session, args: string[], signal: AbortSignal, extra: Parameters<typeof runRestic>[1] extends infer O ? Partial<O> : never = {}) {
  return runRestic(args, { dirs: s.dirs, adapterEnv: s.adapter.env(), signal, onSpawn: (pid) => st.spawnHook?.(pid, args), ...extra });
}

/**
 * Locks of runs that are no longer alive (container restart, killed engine).
 * Runs of one set never overlap (the set is claimed) and reads use --no-lock, so
 * every lock this installation recorded for the set is dead when a run starts.
 * Foreign locks are never in this table and are never touched (§4).
 */
async function removeDeadLocks(s: Session, log: (m: string) => void) {
  for (const l of lockCatalog.all(s.set.id)) {
    const f = repoCatalog.get(s.set.id, 'locks', l.name);
    if (f?.nodeUid) await s.repo.trashAndDelete([f.nodeUid]);
    repoCatalog.remove(s.set.id, 'locks', l.name);
    lockCatalog.remove(s.set.id, l.name);
    s.repo.dropMeta('locks', l.name);
    log('removed a lock left by an interrupted run');
  }
}

/** Upload the locally initialised config + key file (first run, import). */
async function uploadInitFiles(s: Session, files: InitFiles) {
  const stage = (name: string, data: Buffer) => {
    const p = path.join(/*turbopackIgnore: true*/ s.dirs.spool, `init-${name}`);
    fs.writeFileSync(/*turbopackIgnore: true*/ p, data);
    return p;
  };
  if (!repoCatalog.get(s.set.id, 'config', 'config')) {
    const p = stage('config', files.config);
    await s.repo.upload('config', 'config', p, files.config.length);
    s.repo.keepMeta('config', 'config', p);
  }
  for (const k of files.keys) {
    if (repoCatalog.get(s.set.id, 'keys', k.name)) continue;
    const p = stage(k.name, k.data);
    await s.repo.upload('keys', k.name, p, k.data.length);
    s.repo.keepMeta('keys', k.name, p);
  }
  // Uploaded: from now on a missing set folder is an error, never a new repository.
  fs.rmSync(/*turbopackIgnore: true*/ s.dirs.init, { recursive: true, force: true });
}

/** Recovery file content for a set (config + keys from the local copies). */
export function recoveryFileFor(set: ArchiveSet): string | null {
  const dirs = setDirs(set.id);
  const key = readPasswordFile(dirs.password);
  if (!key) return null;
  let files: InitFiles | null = null;
  try {
    const config = fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dirs.meta, 'config', 'config'));
    const keyDir = path.join(/*turbopackIgnore: true*/ dirs.meta, 'keys');
    const keys = fs.readdirSync(/*turbopackIgnore: true*/ keyDir).map((name) => ({ name, data: fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ keyDir, name)) }));
    if (keys.length) files = { config, keys };
  } catch {
    /* fall back to the staged init files */
  }
  files ??= readInitFiles(dirs);
  if (!files) return null;
  return recoveryFile(set.name, `${set.targetPath.replace(/\/$/, '')}/${set.folderName}`, key, files);
}

/**
 * Open the repository for a run: set folder, warning file, owner.json, first-run
 * upload of config and key, cold start (catalog from Drive), dead locks.
 * Returns an outcome when the run must stop here.
 */
async function prepare(s: Session, opts: { takeOver?: boolean }, progress: (p: Partial<ArchiveProgress>) => void, log: (m: string) => void, signal: AbortSignal): Promise<Outcome | null> {
  const set = s.set;
  const staged = readInitFiles(s.dirs);
  // The catalog is complete once it was built from Drive (or the repository is new).
  const fresh = s.repo.getMark('catalogComplete') !== '1';
  const exists = await s.repo.open(!!staged);
  if (!exists) return { ok: false, retry: false, state: null, message: MSG.noRepo };
  await s.repo.ensureWarning();
  if (fresh) {
    // New volume, deleted cache or import: rebuild the catalog from Drive (§5).
    progress({ phase: 'preparing', detail: 'Rebuilding local data from Drive…', percent: 0 });
    archiveSets.setState(set.id, 'preparing', 'Rebuilding local data from Drive… 0 %');
    await s.repo.rebuildCatalog((done, total) => {
      const pct = Math.round((done / Math.max(total, 1)) * 100);
      progress({ phase: 'preparing', percent: pct, detail: `Rebuilding local data from Drive… ${pct} %` });
      archiveSets.setState(set.id, 'preparing', `Rebuilding local data from Drive… ${pct} %`);
    }, signal);
    await parity.recover(set.id, s.repo, log);
  }
  const owner = await s.repo.checkOwner();
  if (owner === 'foreign' && !opts.takeOver) return { ok: false, retry: false, state: 'in-use', message: MSG.inUse };
  if (owner !== 'ours') await s.repo.writeOwner({ lastRunAt: Date.now() });
  if (staged) await uploadInitFiles(s, staged);
  if (!repoCatalog.get(set.id, 'config', 'config')) return { ok: false, retry: false, state: null, message: MSG.noRepo };
  // Drive reported changes in the backup folders: check them (move back, restore, rebuild).
  const drift = await checkDrift(set.id, s.repo, log);
  if (drift.missing.length) {
    const n = repoCatalog.byState(set.id, 'missing').length;
    archiveSets.mergeStats(set.id, { missingPacks: n });
    archiveSets.setState(set.id, 'needs-repair', `${n} data block${n === 1 ? ' is' : 's are'} missing on Drive. Repair tries to rebuild ${n === 1 ? 'it' : 'them'}.`);
  }
  await removeDeadLocks(s, log);
  return null;
}

/** Keep the optional key copy on Drive in line with the setting (§10). */
async function syncKeyCopy(s: Session) {
  const key = readPasswordFile(s.dirs.password);
  if (s.set.keyOnDrive && key && !s.repo.getMark('keyfile')) {
    const text = recoveryFileFor(s.set);
    if (text) await s.repo.writeKeyCopy(text);
  } else if (!s.set.keyOnDrive && s.repo.getMark('keyfile')) {
    await s.repo.removeKeyCopy();
  }
}

/* ------------------------------------------------------------ backup args */

const NETWORK_FS = /^(cifs|smb3|smbfs|9p)$|^fuse\./;

/** Filesystem type of the mount holding `abs` (longest mount point prefix in /proc/mounts). */
function fsTypeOf(abs: string): string | null {
  try {
    let best = '';
    let type: string | null = null;
    for (const line of fs.readFileSync(/*turbopackIgnore: true*/ '/proc/mounts', 'utf8').split('\n')) {
      const [, mnt, t] = line.split(' ');
      if (!mnt || !t) continue;
      const m = mnt.replace(/\\040/g, ' ');
      if ((abs === m || abs.startsWith(m.endsWith('/') ? m : `${m}/`)) && m.length >= best.length) {
        best = m;
        type = t;
      }
    }
    return type;
  } catch {
    return null;
  }
}

/** "detected: cifs" for the Edit dialog. */
export function detectNetworkShare(set: Pick<ArchiveSet, 'sourcePaths'>): string | null {
  for (const p of set.sourcePaths) {
    const t = fsTypeOf(p);
    if (t && NETWORK_FS.test(t)) return t;
  }
  return null;
}

export function retentionArgs(set: ArchiveSet): string[] | null {
  const r = set.retention;
  if (r.preset === 'all') return null;
  const v = r.preset === 'recommended' ? RECOMMENDED : r;
  const out: string[] = [];
  const add = (flag: string, n?: number) => n && n > 0 && out.push(flag, String(Math.floor(n)));
  add('--keep-last', (v as { last?: number }).last);
  add('--keep-hourly', (v as { hourly?: number }).hourly);
  add('--keep-daily', v.daily);
  add('--keep-weekly', v.weekly);
  add('--keep-monthly', v.monthly);
  add('--keep-yearly', v.yearly);
  if (!out.length) return null;
  // No --tag filter: one repository holds exactly one set, and an imported set
  // has a new id while its versions keep the old tag (design doc §6, deviation).
  return ['forget', '--json', '--group-by', '', ...out];
}

function relSources(set: ArchiveSet): string[] {
  return set.sourcePaths.map((p) => {
    const rel = path.relative(/*turbopackIgnore: true*/ LOCAL_ROOT, p);
    return rel && !rel.startsWith('..') ? rel : '.';
  });
}

/**
 * Exclude patterns of the file modes are relative to LOCAL_ROOT ("a/b/private",
 * "a/b/private/**"). restic matches patterns that contain a slash against the
 * absolute path, so anchor them there; a pattern without a slash ("*.tmp",
 * "node_modules") matches a name anywhere, as before. "dir/**" is just "dir":
 * an excluded folder takes everything below it.
 */
export function resticExcludes(patterns: string[]): string[] {
  const out = new Set<string>();
  for (const raw of patterns) {
    let p = raw.trim();
    if (!p) continue;
    if (p.endsWith('/**')) p = p.slice(0, -3);
    if (!p) continue;
    if (p.includes('/') && !p.startsWith('/')) p = path.posix.join(/*turbopackIgnore: true*/ LOCAL_ROOT, p);
    out.add(p);
  }
  return [...out];
}

export function backupArgs(set: ArchiveSet): string[] {
  const args = ['backup', '--json', '--pack-size', String(PACK_SIZE_MIB()), '--host', 'pdb', '--tag', `set=${set.id}`, '--skip-if-unchanged'];
  if (set.parentSnapshot && versions.get(set.id, set.parentSnapshot)) args.push('--parent', set.parentSnapshot);
  const net = set.networkShare === 'on' || (set.networkShare === 'auto' && detectNetworkShare(set) !== null);
  if (net) args.push('--ignore-inode');
  if (!set.includeHidden) args.push('--exclude', '.*');
  for (const e of resticExcludes(set.excludes)) args.push('--exclude', e);
  args.push('--', ...relSources(set));
  return args;
}

/* ----------------------------------------------------------------- stats */

export function refreshStats(setId: string) {
  const c = repoCatalog.count(setId);
  const latest = versions.latest(setId);
  const total = versions.totalBytes(setId);
  archiveSets.mergeStats(setId, {
    versions: versions.count(setId),
    storedBytes: c.bytes,
    retiredBytes: c.byState.retired?.bytes ?? 0,
    sourceBytes: latest?.bytes ?? 0,
    totalRestoreBytes: total,
    missingPacks: c.byState.missing?.n ?? 0,
    parityBytes: parity.bytes(setId),
  });
}

async function syncVersions(s: Session, signal: AbortSignal) {
  const r = await engine(s, ['snapshots', '--json', '--no-lock'], signal);
  if (r.code === 0 && Array.isArray(r.last?.array)) versions.sync(s.set.id, r.last!.array as SnapshotJson[]);
}

/* ------------------------------------------------------------------ runs */

export type RepairStep = 'rebuild' | 'reupload' | 'forget';

export interface RunOptions {
  /** Repair: which step (§9 repair chain). */
  step?: RepairStep;
  /** Confirm once that the sources shrank on purpose (source guard). */
  confirmSources?: boolean;
  /** Take over a repository another installation wrote (owner.json). */
  takeOver?: boolean;
  /** A scheduled retry after a transient Proton problem. */
  retry?: boolean;
}

/** Queue a run. Returns false when the set is already queued or running. */
export function startArchiveRun(id: string, kind: RunKind, opts: RunOptions = {}): boolean {
  if (!claimBackupSet(id)) return false;
  void enqueueRun(() => doRun(id, kind, opts))
    .catch((e) => console.error('[archive] run failed', e))
    .finally(() => releaseBackupSet(id));
  return true;
}

/** Same, awaited (scheduler, tests). */
export async function runArchive(id: string, kind: RunKind, opts: RunOptions = {}): Promise<void> {
  if (!claimBackupSet(id)) return;
  try {
    await enqueueRun(() => doRun(id, kind, opts));
  } finally {
    releaseBackupSet(id);
  }
}

export function stopArchiveRun(id: string, reason: Running['stopReason'] = 'user'): boolean {
  const r = st.running.get(id);
  if (!r) return false;
  r.stopReason = reason;
  r.ctrl.abort();
  return true;
}

/** A scheduled backup ends a running verify/clean-up cleanly (§7: maintenance yields). */
export function yieldMaintenance(): void {
  for (const [id, r] of st.running) if (r.kind === 'maintenance' || r.kind === 'verify' || r.kind === 'cleanup') stopArchiveRun(id, 'backup-due');
}

export const isArchiveBusy = (id: string) => isBackupSetBusy(id);

/**
 * A run outside the backup queue that still shows in the set row (restore to
 * folder): the caller has claimed the set. Returns the signal Stop aborts and a
 * progress setter; end() clears the row state.
 */
export function trackRun(id: string, kind: RunKind) {
  const ctrl = new AbortController();
  st.running.set(id, { kind, ctrl });
  const prog: ArchiveProgress = { kind, phase: kind === 'restore' ? 'restoring' : 'preparing', percent: null, filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, uploadedBytes: 0, etaSec: null, detail: null, startedAt: Date.now() };
  st.progress.set(id, prog);
  return {
    signal: ctrl.signal,
    progress: (p: Partial<ArchiveProgress>) => st.progress.set(id, Object.assign(prog, p)),
    end: () => {
      st.running.delete(id);
      st.progress.delete(id);
    },
  };
}

async function doRun(id: string, kind: RunKind, opts: RunOptions): Promise<void> {
  const set0 = archiveSets.get(id);
  if (!set0) return;
  const blocked = await deps().writeGate();
  if (blocked) {
    archiveSets.updateStatus(id, 'error', blocked, false);
    return;
  }
  const startedAt = Date.now();
  const ctrl = new AbortController();
  const running: Running = { kind, ctrl };
  st.running.set(id, running);
  let sessionLost = false;
  const prog: ArchiveProgress = {
    kind,
    phase: 'preparing',
    percent: null,
    filesDone: 0,
    filesTotal: 0,
    bytesDone: 0,
    bytesTotal: 0,
    uploadedBytes: 0,
    etaSec: null,
    detail: null,
    startedAt,
  };
  const progress = (p: Partial<ArchiveProgress>) => st.progress.set(id, Object.assign(prog, p));
  progress({});
  const log = (m: string) => console.log(`[archive ${id}] ${m}`);
  const reqBefore = await deps()
    .requests()
    .catch(() => 0);
  setBackupRunning(true);
  archiveSets.updateStatus(id, 'running', kind === 'backup' ? 'Preparing…' : kind === 'repair' ? 'Repairing…' : 'Verifying…', kind === 'backup');
  let record: Omit<ArchiveRun, 'id'> = {
    kind: kind === 'maintenance' ? 'verify' : kind === 'prepare' ? 'prepare' : (kind as ArchiveRun['kind']),
    startedAt,
    finishedAt: 0,
    status: 'error',
    message: null,
    exitCode: null,
    snapshotId: null,
    addedBytes: null,
    files: null,
    bytes: null,
    requests: null,
  };
  let s: Session | null = null;
  try {
    s = await openSession(
      set0,
      ctrl.signal,
      () => {
        sessionLost = true;
        ctrl.abort();
      },
      log,
    );
    const pre = await prepare(s, opts, progress, log, ctrl.signal);
    if (pre) {
      finish(id, record, pre, false);
      return;
    }
    await syncKeyCopy(s);
    if (kind === 'prepare') {
      await syncVersions(s, ctrl.signal);
      finish(id, record, { ok: true, retry: false, state: null, message: '' }, false, `Ready: ${versions.count(id)} version(s)`);
    } else if (kind === 'backup') record = await backup(s, opts, record, progress, log, ctrl.signal, () => sessionLost);
    else if (kind === 'repair') record = await (await import('./repair')).repair(s, record, progress, log, ctrl.signal, opts.step);
    else record = await maintenance(s, kind, record, progress, log, ctrl.signal, () => sessionLost);
  } catch (e) {
    const stopped = ctrl.signal.aborted && !sessionLost;
    const out: Outcome = stopped
      ? { ok: false, retry: false, state: null, message: MSG.stopped }
      : sessionLost || (e as { code?: string })?.code === 'UNAUTHENTICATED'
        ? { ok: false, retry: false, state: null, message: MSG.session }
        : (e as { status?: number })?.status === 507
          ? { ok: false, retry: false, state: 'storage-full', message: MSG.storageFull }
          : (e as { status?: number })?.status === 503
            ? { ok: false, retry: true, state: 'waiting', message: MSG.waiting }
            : { ok: false, retry: false, state: null, message: MSG.unknown };
    log(`run failed: ${(e as Error)?.message ?? e}`);
    finish(id, record, out, stopped);
  } finally {
    if (s) {
      try {
        await s.adapter.flushRetired();
      } catch (e) {
        log(`clean-up of retired data blocks deferred: ${(e as Error).message}`);
      }
      st.diag.set(id, { ...(st.diag.get(id) ?? { exitCodes: [], stderr: '' }), adapter: { ...s.adapter.stats, repo: s.repo.counters } });
      // "1 data block was in the Drive trash and has been restored automatically." (§12.6)
      archiveSets.mergeStats(id, { restoredFromTrash: s.repo.counters.restoredFromTrash + s.repo.counters.movedBack });
      await s.close();
      const folderUid = s.repo.setFolderUid;
      if (folderUid) void refreshFolderSize(s.repo.drive, id, folderUid, true).catch(() => {});
    }
    const reqAfter = await deps()
      .requests()
      .catch(() => reqBefore);
    record.requests = reqAfter - reqBefore;
    record.finishedAt = Date.now();
    const cur = archiveSets.get(id);
    if (cur && cur.lastStatus !== 'running') {
      record.status = cur.lastStatus === 'success' ? 'success' : cur.lastStatus === 'cancelled' ? 'cancelled' : cur.lastStatus === 'skipped' ? 'skipped' : 'error';
      record.message = cur.lastMessage;
      archiveRuns.record(id, record);
    }
    refreshStats(id);
    st.running.delete(id);
    st.progress.delete(id);
    setBackupRunning(false);
  }
}

/** Write the final status and state of a run. */
export function finish(id: string, _r: Omit<ArchiveRun, 'id'>, out: Outcome, stopped: boolean, message?: string) {
  const set = archiveSets.get(id);
  if (!set) return;
  if (out.ok) {
    archiveSets.updateStatus(id, 'success', message ?? out.message, true);
    archiveSets.setRetry(id, 0, null);
    if (set.state !== 'needs-repair' || (set.stats.missingPacks ?? 0) === 0) archiveSets.setState(id, 'healthy');
    return;
  }
  if (stopped) {
    archiveSets.updateStatus(id, 'cancelled', out.message, true);
    if (set.state === 'preparing' || set.state === 'waiting') archiveSets.setState(id, 'healthy');
    return;
  }
  if (out.retry && set.retryCount < 4) {
    archiveSets.setRetry(id, set.retryCount + 1, Date.now() + 15 * 60_000);
    archiveSets.updateStatus(id, 'error', `${out.message} Next try in 15 minutes.`, true);
    archiveSets.setState(id, out.state ?? 'waiting', out.message);
    return;
  }
  archiveSets.setRetry(id, 0, null);
  archiveSets.updateStatus(id, 'error', out.retry ? 'Proton kept refusing requests. The run stopped; the next scheduled run tries again.' : out.message, true);
  if (out.state) archiveSets.setState(id, out.state, out.message);
}

async function backup(
  s: Session,
  opts: RunOptions,
  record: Omit<ArchiveRun, 'id'>,
  progress: (p: Partial<ArchiveProgress>) => void,
  log: (m: string) => void,
  signal: AbortSignal,
  lost: () => boolean,
): Promise<Omit<ArchiveRun, 'id'>> {
  const set = archiveSets.get(s.set.id)!;
  if (set.sourcePaths.length === 0) {
    finish(set.id, record, { ok: false, retry: false, state: null, message: 'No source folders. Add them under Edit.' }, false);
    return record;
  }
  // 1. Source guard (§7): a missing source or an empty mountpoint ends the run without a version.
  const marks: Record<string, { exists: boolean; mounted: boolean; nonEmpty: boolean }> = {};
  for (const abs of set.sourcePaths) marks[abs] = await sourceMark(abs);
  const missing = set.sourcePaths.filter((p) => !marks[p].exists);
  const unmounted = set.sourcePaths.filter((p) => marks[p].exists && !marks[p].nonEmpty && (set.sourceMarks[p]?.mounted || set.sourceMarks[p]?.nonEmpty) && !opts.confirmSources);
  if (missing.length || unmounted.length) {
    const what = missing.length
      ? `A source folder is missing (${path.basename(missing[0])}).`
      : `A source folder is empty although it held files last time (${path.basename(unmounted[0])}). Is the share mounted?`;
    finish(set.id, record, { ok: false, retry: false, state: null, message: `${what} No version was saved. Check the mount, or click Run with “confirm sources”.` }, false);
    return record;
  }

  // 2. The engine.
  progress({ phase: 'scanning', detail: null });
  archiveSets.updateStatus(set.id, 'running', 'Scanning…', false);
  const upBefore = s.repo.counters.uploadBytes;
  let summary: Record<string, unknown> | null = null;
  const r = await engine(s, backupArgs(set), signal, {
    cwd: LOCAL_ROOT,
    onJson: (m) => {
      if (m.message_type === 'status') {
        const total = Number(m.total_bytes ?? 0);
        const done = Number(m.bytes_done ?? 0);
        progress({
          phase: total > 0 ? 'uploading' : 'scanning',
          percent: typeof m.percent_done === 'number' ? Math.round(m.percent_done * 1000) / 10 : null,
          filesDone: Number(m.files_done ?? 0),
          filesTotal: Number(m.total_files ?? 0),
          bytesDone: done,
          bytesTotal: total,
          uploadedBytes: s.repo.counters.uploadBytes - upBefore,
          etaSec: typeof m.seconds_remaining === 'number' ? m.seconds_remaining : null,
        });
      } else if (m.message_type === 'summary') {
        summary = m;
        progress({ phase: 'saving' });
      }
    },
  });
  noteExit(set.id, 'backup', r, [s.adapter.password, s.adapter.username]);
  record.exitCode = r.code;
  const out = outcomeOf(r.code, s.adapter.stats, r.stderr, { stopped: signal.aborted && !lost(), sessionLost: lost() });
  if (!out.ok) {
    finish(set.id, record, out, signal.aborted && !lost());
    return record;
  }
  const sum = (summary ?? {}) as Record<string, number | string | undefined>;
  record.files = Number(sum.total_files_processed ?? 0);
  record.bytes = Number(sum.total_bytes_processed ?? 0);
  record.addedBytes = Number(sum.data_added_packed ?? sum.data_added ?? 0);
  const snap = typeof sum.snapshot_id === 'string' ? sum.snapshot_id : null;
  const marksNow = Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, { mounted: v.mounted, nonEmpty: v.nonEmpty }]));
  if (!snap) {
    // No change: no version, no retention, no index (§7).
    archiveSets.setSourceMarks(set.id, marksNow, set.sourceCounts);
    record.status = 'success';
    finish(set.id, record, { ok: true, retry: false, state: null, message: '' }, false, 'No changes, no new version');
    return record;
  }

  // 3. Source guard, second half: far fewer files than the last version → do not keep it.
  const prev = set.parentSnapshot ? versions.get(set.id, set.parentSnapshot) : versions.latest(set.id);
  const ms = getMirrorSafetyConfig();
  if (!opts.confirmSources && ms.enabled && prev?.files && record.files < prev.files * (1 - ms.deleteSafetyPct)) {
    const f = await engine(s, ['forget', '--json', snap], signal);
    noteExit(set.id, 'forget', f, []);
    const msg = `${prev.files.toLocaleString('en')} files last time, ${record.files.toLocaleString('en')} now. No version was kept, in case a share is not mounted. If you removed the files on purpose, run the set with “confirm sources”.`;
    finish(set.id, record, { ok: false, retry: false, state: null, message: msg }, false);
    return record;
  }
  record.snapshotId = snap;
  versions.upsert(set.id, { snapshotId: snap, time: Date.now(), addedBytes: record.addedBytes, files: record.files, bytes: record.bytes, paths: relSources(set) });
  archiveSets.setParent(set.id, snap);
  archiveSets.setSourceMarks(set.id, marksNow, { files: record.files });

  // 4. Parity: upload the open groups as a new generation, so young data is protected too.
  // A failure here keeps the previous generation valid; the next run uploads it again.
  if (set.protection !== 'off') await parity.seal(set.id, s.repo, log).catch((e) => log(`parity upload deferred: ${(e as Error).message}`));

  // 5. Retention, never after a failed or skipped run, and never during a repair.
  const ret = retentionArgs(set);
  if (ret && set.state !== 'needs-repair') {
    const f = await engine(s, ret, signal);
    noteExit(set.id, 'forget', f, []);
    if (f.code !== 0) log(`retention failed with exit ${f.code}; it runs again after the next backup`);
  }
  await syncVersions(s, signal);
  if (Date.now() - Number(s.repo.getMark('ownerWrittenAt') ?? 0) > 7 * 86400_000) {
    await s.repo.writeOwner({ lastRunAt: Date.now() });
    s.repo.setMark('ownerWrittenAt', String(Date.now()));
  }
  archiveSets.mergeStats(set.id, { lastAddedBytes: record.addedBytes });
  const unchangedPct = record.bytes ? Math.max(0, Math.round((1 - record.addedBytes / record.bytes) * 100)) : 100;
  record.status = 'success';
  finish(set.id, record, out, false, r.code === 3 ? `Saved a new version; ${out.message.toLowerCase()}` : `Saved a new version: ${fmt(record.addedBytes)} new, ${unchangedPct} % unchanged`);
  void (async () => (await import('./tree')).indexVersionInBackground(set.id, snap))().catch(() => {});
  return record;
}

async function maintenance(
  s: Session,
  kind: RunKind,
  record: Omit<ArchiveRun, 'id'>,
  progress: (p: Partial<ArchiveProgress>) => void,
  log: (m: string) => void,
  signal: AbortSignal,
  lost: () => boolean,
): Promise<Omit<ArchiveRun, 'id'>> {
  const set = archiveSets.get(s.set.id)!;
  const doVerify = kind === 'maintenance' || kind === 'verify';
  const doClean = (kind === 'maintenance' || kind === 'cleanup') && set.state !== 'needs-repair';
  const messages: string[] = [];
  if (doVerify) {
    // Every pack once a year: part n of 52, n counting up weekly (§7).
    const round = (set.verifyRound % VERIFY_PARTS()) + 1;
    progress({ phase: 'verifying', detail: null });
    archiveSets.updateStatus(set.id, 'running', 'Verifying…', false);
    const r = await engine(s, ['check', '--json', '--read-data-subset', `${round}/${VERIFY_PARTS()}`], signal);
    noteExit(set.id, 'check', r, []);
    record.exitCode = r.code;
    const out = outcomeOf(r.code, s.adapter.stats, r.stderr, { stopped: signal.aborted && !lost(), sessionLost: lost() });
    if (!out.ok) {
      if (r.code === 1 && !s.adapter.stats.unavailable && !signal.aborted) {
        archiveSets.setState(set.id, 'needs-repair', 'Verify found damaged data. Open the set to repair it.');
        finish(set.id, record, { ok: false, retry: false, state: 'needs-repair', message: 'Verify found damaged data. Open the set to repair it.' }, false);
      } else finish(set.id, record, out, signal.aborted && !lost());
      return record;
    }
    archiveSets.markMaintenance(set.id, { verified: true, round: set.verifyRound + 1 });
    messages.push('Verified');
  }
  if (doClean) {
    record.kind = kind === 'cleanup' ? 'cleanup' : record.kind;
    progress({ phase: 'cleaning', detail: null });
    archiveSets.updateStatus(set.id, 'running', 'Cleaning up…', false);
    const ret = retentionArgs(set);
    if (ret) {
      const f = await engine(s, ret, signal);
      noteExit(set.id, 'forget', f, []);
    }
    const r = await engine(s, ['prune', '--json', '--pack-size', String(PACK_SIZE_MIB()), '--max-unused', '10%', '--max-repack-size', process.env.PDB_MAX_REPACK || '4G'], signal);
    noteExit(set.id, 'prune', r, []);
    record.exitCode = r.code;
    const out = outcomeOf(r.code, s.adapter.stats, r.stderr, { stopped: signal.aborted && !lost(), sessionLost: lost() });
    if (!out.ok) {
      finish(set.id, record, out, signal.aborted && !lost());
      return record;
    }
    await s.adapter.flushRetired();
    await parity.compact(set.id, s.repo, log, signal).catch((e) => log(`parity clean-up deferred: ${(e as Error).message}`));
    await syncVersions(s, signal);
    archiveSets.markMaintenance(set.id, { cleaned: true });
    messages.push('cleaned up');
  }
  finish(set.id, record, { ok: true, retry: false, state: null, message: '' }, false, messages.length ? messages.join(' and ') : 'Nothing to do');
  return record;
}

export const VERIFY_PARTS = () => Math.max(1, Number(process.env.PDB_VERIFY_PARTS) || 52);

function fmt(n: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < u.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

/* --------------------------------------------------------------- reads */

/**
 * A read-only engine command for the UI (list, download), with --no-lock under
 * the app's own guard: not while a clean-up runs (it deletes data blocks).
 */
export async function withReadSession<T>(id: string, fn: (run: (args: string[], extra?: Partial<Parameters<typeof runRestic>[1]>) => Promise<ResticResult>, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const set = archiveSets.get(id);
  if (!set) throw new Error('not found');
  const r = st.running.get(id);
  if (r && (r.kind === 'cleanup' || r.kind === 'maintenance') && st.progress.get(id)?.phase === 'cleaning') {
    throw Object.assign(new Error('Clean-up is running. Download and restore are available when it finishes.'), { status: 409 });
  }
  const ctrl = new AbortController();
  signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
  const s = await openSession(set, ctrl.signal, () => ctrl.abort(), (m) => console.log(`[archive ${id} read] ${m}`));
  try {
    if (!(await s.repo.open(false))) throw Object.assign(new Error(MSG.noRepo), { status: 404 });
    if (s.repo.getMark('catalogComplete') !== '1') await s.repo.rebuildCatalog(undefined, ctrl.signal);
    return await fn((args, extra = {}) => engine(s, [...args, '--no-lock'], ctrl.signal, extra), ctrl.signal);
  } finally {
    await s.close();
  }
}
