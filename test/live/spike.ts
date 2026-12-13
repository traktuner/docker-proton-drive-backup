/**
 * Phase 0 spike (docs/design/versioned-backup.md §15). Run through test/live/spike.sh.
 * Prints measurements as JSON lines; never prints tokens, passwords or e-mail.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { runtime, drive, resolvePath } from '@/server/drive';
import { archiveSets, archiveRuns } from '@/server/archive/sets';
import { prepareDraft, createFromDraft } from '@/server/archive/create';
import { runArchive, setSpawnHook } from '@/server/archive/runner';
import { repoCatalog } from '@/server/archive/catalog';
import { backupSets } from '@/server/db';
import { runSet, specFor } from '@/server/engine';
import { LOCAL_ROOT } from '@/server/local';

const DIR = process.env.SPIKE_DIR!;
const out = (o: Record<string, unknown>) => console.log(JSON.stringify(o));

async function login() {
  const rt = await runtime();
  const urlFile = path.join(DIR, 'signin-url.txt');
  for (let attempt = 0; attempt < 36; attempt++) {
    if (rt.hasSession() && (await rt.account(true).catch(() => null))) {
      fs.rmSync(urlFile, { force: true });
      out({ signedIn: true });
      return;
    }
    const st = await rt.login.start();
    if (st.signInUrl) {
      fs.writeFileSync(urlFile, `${st.signInUrl}\n`, { mode: 0o600 });
      out({ waiting: true, attempt, urlFile, at: new Date().toISOString() });
    }
    const until = Date.now() + 10 * 60_000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 3000));
      const s = rt.login.status();
      if (s.state === 'authenticated' || rt.hasSession()) break;
      if (s.state === 'failed' || s.state === 'idle') break;
    }
  }
  out({ signedIn: false });
  process.exitCode = 1;
}

async function account() {
  const rt = await runtime();
  const a = await rt.account(true);
  if (!a) throw new Error('not signed in');
  out({ usedSpace: a.usedSpace, maxSpace: a.maxSpace, driveUsed: a.driveUsed });
}

const TARGET = '/pdb-spike';

async function ensureTarget() {
  const d = await drive();
  const root = await d.root();
  if (!(await resolvePath(TARGET, true))) await d.createFolder(root.uid, TARGET.slice(1));
  return (await resolvePath(TARGET, true))!;
}

const stats429 = async () => (await runtime()).requestStats().byStatus?.['429'] ?? 0;

/** Peak RSS (VmHWM) of the engine processes and of this process during fn. */
async function measured<T>(fn: () => Promise<T>) {
  let enginePeak = 0;
  let selfPeak = 0;
  const pids = new Set<number>();
  setSpawnHook((pid) => pids.add(pid));
  const t = setInterval(() => {
    selfPeak = Math.max(selfPeak, process.memoryUsage().rss);
    for (const pid of pids) {
      try {
        const m = /VmHWM:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
        if (m) enginePeak = Math.max(enginePeak, Number(m[1]) * 1024);
      } catch {
        pids.delete(pid);
      }
    }
  }, 200);
  const rt = await runtime();
  const req0 = rt.requestStats().total;
  const r429 = await stats429();
  const t0 = Date.now();
  try {
    const result = await fn();
    return { result, ms: Date.now() - t0, requests: rt.requestStats().total - req0, r429: (await stats429()) - r429, enginePeakMiB: Math.round(enginePeak / 1048576), selfPeakMiB: Math.round(selfPeak / 1048576), byEndpoint: rt.requestStats().byEndpoint };
  } finally {
    clearInterval(t);
    setSpawnHook(undefined);
  }
}

/** Does the trash count toward the quota? usedSpace before/after trash and delete. */
async function trashQuota([mib = '64']: string[]) {
  const rt = await runtime();
  const d = await drive();
  const target = await ensureTarget();
  const f = path.join(DIR, 'quota.bin');
  fs.writeFileSync(f, randomBytes(Number(mib) << 20));
  const used = async () => {
    let last = 0;
    for (let i = 0; i < 6; i++) {
      last = (await rt.account(true))!.usedSpace;
      await new Promise((r) => setTimeout(r, 5000));
    }
    return last;
  };
  const before = await used();
  const up = await d.uploadNew(target.uid, `quota-${Date.now()}.bin`, { abs: f, size: fs.statSync(f).size, mtimeMs: Date.now() }, { mediaType: 'application/octet-stream', thumbnails: false });
  const afterUpload = await used();
  await d.trash([up.nodeUid]);
  const afterTrash = await used();
  await d.deleteNodes!([up.nodeUid]);
  const afterDelete = await used();
  out({ test: 'trash-quota', fileBytes: Number(mib) << 20, before, afterUpload, afterTrash, afterDelete, trashCounts: afterTrash - before > (Number(mib) << 20) / 2 });
}

/**
 * Requests per upload: `count` small files spread from 200 B to 100 KiB, then one
 * pack-size file. PDB_SMALL_FILE_UPLOAD=0 measures the normal path; default is
 * the SDK's small-file upload (one request).
 */
async function smallUpload([count = '20', packMiB = '32']: string[]) {
  const rt = await runtime();
  const d = await drive();
  const target = await ensureTarget();
  const mode = process.env.PDB_SMALL_FILE_UPLOAD === '0' ? 'normal' : 'small';
  const folder = await d.createFolder(target.uid, `small-${mode}-${Date.now()}`);
  const rows: Record<string, unknown>[] = [];
  const n = Number(count);
  for (let i = 0; i < n + 1; i++) {
    const size = i < n ? Math.round(200 + (i * (100 * 1024 - 200)) / Math.max(1, n - 1)) : Number(packMiB) << 20;
    const f = path.join(DIR, `small-${i}.bin`);
    fs.writeFileSync(f, randomBytes(size));
    const req0 = rt.requestStats();
    const t0 = Date.now();
    let error: string | null = null;
    try {
      await d.uploadNew(folder.uid, createHash('sha256').update(String(i) + Date.now()).digest('hex'), { abs: f, size, mtimeMs: Date.now() }, { mediaType: 'application/octet-stream', thumbnails: false });
    } catch (e) {
      error = `${(e as { code?: string }).code ?? ''} ${(e as Error).message}`.slice(0, 200);
    }
    const req1 = rt.requestStats();
    const by: Record<string, number> = {};
    for (const [k, v] of Object.entries(req1.byEndpoint)) if (v - (req0.byEndpoint[k] ?? 0) > 0) by[k] = v - (req0.byEndpoint[k] ?? 0);
    const st: Record<string, number> = {};
    for (const [k, v] of Object.entries(req1.byStatus ?? {})) if (v - (req0.byStatus?.[k] ?? 0) > 0) st[k] = v - (req0.byStatus?.[k] ?? 0);
    rows.push({ size, ms: Date.now() - t0, requests: req1.total - req0.total, status: st, error, by });
  }
  const req0 = rt.requestStats().total;
  await d.trash([folder.uid]);
  await d.deleteNodes!([folder.uid]);
  out({ test: 'small-upload', mode, notices: rt.notices(), rows, trashAndDeleteRequests: rt.requestStats().total - req0 });
}

/** Generate incompressible test data: <GB> in files of <fileMiB>. */
async function gen([rel, gb = '1', fileMiB = '64']: string[]) {
  const dir = path.join(LOCAL_ROOT, rel);
  fs.mkdirSync(dir, { recursive: true });
  const n = Math.ceil((Number(gb) * 1024) / Number(fileMiB));
  for (let i = 0; i < n; i++) {
    const f = path.join(dir, `f${String(i).padStart(5, '0')}.bin`);
    if (fs.existsSync(f)) continue;
    const fd = fs.openSync(f, 'w');
    for (let m = 0; m < Number(fileMiB); m += 16) fs.writeSync(fd, randomBytes(16 << 20));
    fs.closeSync(fd);
  }
  out({ test: 'gen', dir: rel, files: n, bytes: n * (Number(fileMiB) << 20) });
}

/** Many small files (RAM of the engine with a large file count). */
async function genMany([rel, count = '400000']: string[]) {
  const dir = path.join(LOCAL_ROOT, rel);
  for (let i = 0; i < Number(count); i++) {
    const sub = path.join(dir, `d${Math.floor(i / 1000)}`);
    if (i % 1000 === 0) fs.mkdirSync(sub, { recursive: true });
    const f = path.join(sub, `f${i}.txt`);
    if (!fs.existsSync(f)) fs.writeFileSync(f, randomBytes(64 + (i % 4000)).toString('base64'));
  }
  out({ test: 'gen-many', dir: rel, files: Number(count) });
}

function setByName(name: string) {
  return archiveSets.all().find((s) => s.name === name) ?? null;
}

async function versionedBackup([name, packMiB = '32', rel = 'data', protection = 'off']: string[]) {
  process.env.PDB_PACK_SIZE_MIB = packMiB;
  await ensureTarget();
  let set = setByName(name);
  if (!set) {
    const d = await prepareDraft();
    set = createFromDraft(d.draftId, { name, sourcePaths: [path.join(LOCAL_ROOT, rel)], targetPath: TARGET, protection: protection as 'off', retention: { preset: 'all' } })!;
  }
  const m = await measured(() => runArchive(set!.id, 'backup'));
  const s = archiveSets.get(set.id)!;
  const run = archiveRuns.recent(set.id, 1)[0];
  const c = repoCatalog.count(set.id);
  out({
    test: 'versioned-backup',
    name,
    packMiB: Number(packMiB),
    status: s.lastStatus,
    message: s.lastMessage,
    seconds: Math.round(m.ms / 1000),
    sourceBytes: run?.bytes,
    addedBytes: run?.addedBytes,
    MBps: run?.addedBytes ? Math.round((run.addedBytes / 1e6 / (m.ms / 1000)) * 10) / 10 : null,
    requests: m.requests,
    r429: m.r429,
    enginePeakMiB: m.enginePeakMiB,
    selfPeakMiB: m.selfPeakMiB,
    repoFiles: c.files,
    byEndpoint: m.byEndpoint,
  });
}

async function maint([name, kind = 'maintenance']: string[]) {
  const set = setByName(name);
  if (!set) throw new Error('no such set');
  process.env.PDB_VERIFY_PARTS = '1';
  const m = await measured(() => runArchive(set.id, kind as 'maintenance'));
  const s = archiveSets.get(set.id)!;
  out({ test: kind, name, status: s.lastStatus, message: s.lastMessage, seconds: Math.round(m.ms / 1000), requests: m.requests, r429: m.r429, enginePeakMiB: m.enginePeakMiB });
}

/** The same data with the file mode (Backup), for the throughput comparison. */
async function fileMode([rel = 'data']: string[]) {
  await ensureTarget();
  const name = `files-${rel}`;
  let set = backupSets.all().find((x) => x.name === name);
  set ??= backupSets.create({ name, sourcePaths: [path.join(LOCAL_ROOT, rel)], targetPath: TARGET, mode: 'backup', skipThumbnails: true });
  const d = await drive();
  const m = await measured(() => runSet(d, specFor(set!)));
  const r = m.result;
  out({ test: 'file-mode', rel, ok: r.ok, message: r.message, seconds: Math.round(m.ms / 1000), requests: m.requests, r429: m.r429, selfPeakMiB: m.selfPeakMiB });
}

/** "Check on Drive" (SDK diagnostic): a file-mode set of `count` files, then Quick and Full. */
async function driveCheck([rel = 'check1k', count = '1000']: string[]) {
  const dir = path.join(LOCAL_ROOT, rel);
  for (let i = 0; i < Number(count); i++) {
    const sub = path.join(dir, `d${Math.floor(i / 100)}`);
    fs.mkdirSync(sub, { recursive: true });
    const f = path.join(sub, `f${i}.bin`);
    if (!fs.existsSync(f)) fs.writeFileSync(f, randomBytes(2000 + ((i * 7919) % 60_000)));
  }
  await ensureTarget();
  const name = `check-${rel}`;
  let set = backupSets.all().find((x) => x.name === name);
  set ??= backupSets.create({ name, sourcePaths: [dir], targetPath: TARGET, mode: 'backup', skipThumbnails: true });
  const d = await drive();
  const up = await measured(() => runSet(d, specFor(set!)));
  out({ test: 'drive-check-upload', files: Number(count), ok: up.result.ok, seconds: Math.round(up.ms / 1000), requests: up.requests });
  const { startCheck, runningCheck, lastCheck } = await import('@/server/drive-check');
  for (const level of ['quick', 'full'] as const) {
    const t0 = Date.now();
    const r = startCheck(set.id, level);
    if (!r.ok) throw new Error(r.error);
    let tick = 0;
    while (runningCheck()) {
      await new Promise((x) => setTimeout(x, 1000));
      if (++tick % 30 === 0) console.error(`[spike] ${level} after ${tick} s: ${JSON.stringify(runningCheck() ?? null)}`);
    }
    const res = lastCheck(set.id)!;
    out({ test: `drive-check-${level}`, files: Number(count), seconds: Math.round((Date.now() - t0) / 1000), requests: res.requests, checkedNodes: res.checkedNodes, ok: res.ok, messages: res.messages, per1000: { requests: Math.round((res.requests / Number(count)) * 1000), seconds: Math.round(((Date.now() - t0) / 1000 / Number(count)) * 1000) } });
  }
}

/** Check on Drive with K nodes at a time (own walk over openCheck): time, requests, 429/5xx. */
async function checkPar([rel = 'check1kb', ks = '1,2,4,8', level = 'quick']: string[]) {
  const set = backupSets.all().find((x) => x.name === `check-${rel}`);
  if (!set?.folderUid) throw new Error(`no uploaded set check-${rel}`);
  const rt = await runtime();
  const { expectedTree, compareFolder } = await import('@/server/drive-check');
  const expected = expectedTree(set.id, set.targetSubfolder);
  const status = () => ({ ...(rt.requestStats().byStatus ?? {}) }) as Record<string, number>;
  for (const k of ks.split(',').map(Number)) {
    const s = rt.openCheck!({ content: level === 'full' ? true : 'peakOnly' });
    const before = rt.requestStats().total;
    const st0 = status();
    const t0 = Date.now();
    let checked = 0;
    let findings = 0;
    let active = 0;
    const waiters: (() => void)[] = [];
    const slot = async () => {
      while (active >= k) await new Promise<void>((r) => waiters.push(r));
      active++;
    };
    const free = () => {
      active--;
      waiters.shift()?.();
    };
    const walk = async (uid: string, exp: typeof expected | undefined): Promise<void> => {
      const folder = await s.node(uid);
      const kids = await s.children(folder);
      if (exp) findings += compareFolder(folder.uid, kids, exp).length;
      const subs: Promise<void>[] = [];
      await Promise.all(
        kids.map(async (c) => {
          const e = exp?.children?.find((x) => x.name === c.name);
          await slot();
          try {
            findings += (await s.verify(c, e)).length;
            checked++;
          } finally {
            free();
          }
          if (c.folder) subs.push(walk(c.uid, e));
        }),
      );
      await Promise.all(subs);
    };
    await walk(set.folderUid, expected);
    s.dispose();
    const st1 = status();
    const diff: Record<string, number> = {};
    for (const [c, v] of Object.entries(st1)) if (v - (st0[c] ?? 0) && c !== '200') diff[c] = v - (st0[c] ?? 0);
    const secs = (Date.now() - t0) / 1000;
    out({ test: 'check-parallel', level, k, nodes: checked, findings, seconds: Math.round(secs), perFile: +(secs / checked).toFixed(3), requests: rt.requestStats().total - before, nonOk: diff });
  }
}

/** The background check against real Drive: stop part-way like a container stop, continue, compare. */
async function checkResume([rel = 'check1kb', at = '300']: string[]) {
  const set = backupSets.all().find((x) => x.name === `check-${rel}`);
  if (!set?.folderUid) throw new Error(`no uploaded set check-${rel}`);
  const dc = await import('@/server/drive-check');
  const t0 = Date.now();
  const r = dc.startCheck(set.id, 'quick');
  if (!r.ok) throw new Error(r.error);
  while ((dc.checkProgress(set.id)?.checked ?? 0) < Number(at)) await new Promise((x) => setTimeout(x, 500));
  await dc.suspendChecks(10_000);
  const mid = dc.checkProgress(set.id);
  out({ test: 'check-resume-stopped', at: mid?.checked, total: mid?.total, waiting: mid?.waiting, result: dc.lastCheck(set.id)?.at ?? null, seconds: Math.round((Date.now() - t0) / 1000) });
  if (!(await dc.resumeChecks())) throw new Error('did not resume');
  let tick = 0;
  while (dc.checkProgress(set.id)) {
    await new Promise((x) => setTimeout(x, 1000));
    if (++tick % 30 === 0) console.error(`[spike] resume after ${tick} s: ${JSON.stringify(dc.checkProgress(set.id))}`);
  }
  const res = dc.lastCheck(set.id)!;
  out({ test: 'check-resume-done', ok: res.ok, checkedNodes: res.checkedNodes, total: res.total, resumed: res.resumed, counts: res.counts, seconds: Math.round((Date.now() - t0) / 1000), activeSeconds: Math.round(res.ms / 1000), requests: res.requests });
}

/**
 * A change made outside the check while it runs (through the app's SDK client, no claim, as
 * Proton's own apps would): a file the check has already checked goes to the Drive trash. The
 * check must find it (missing), never "ok". The file is restored afterwards.
 */
async function checkExternal([rel = 'check1kb', at = '400']: string[]) {
  const set = backupSets.all().find((x) => x.name === `check-${rel}`);
  if (!set?.folderUid) throw new Error(`no uploaded set check-${rel}`);
  const dc = await import('@/server/drive-check');
  const { getDb } = await import('@/server/db');
  const d = await drive();
  const t0 = Date.now();
  const r = dc.startCheck(set.id, 'quick');
  if (!r.ok) throw new Error(r.error);
  while ((dc.checkProgress(set.id)?.checked ?? 0) < Number(at)) await new Promise((x) => setTimeout(x, 500));
  const row = getDb().prepare('SELECT uid FROM drive_check_nodes WHERE set_id = ? AND done = 1 AND holds IS NULL LIMIT 1').get(set.id) as { uid: string } | undefined;
  if (!row) throw new Error('no checked file yet');
  const node = await d.getNode(row.uid);
  const tr = await d.trash([row.uid]);
  const job = JSON.parse((await import('@/server/db')).meta.get(`driveCheckJob:${set.id}`) ?? '{}');
  out({ test: 'check-external-change', trashed: tr[0]?.ok ?? false, file: node?.name, at: dc.checkProgress(set.id)?.checked, cursorKept: !!job.events?.cursor, seconds: Math.round((Date.now() - t0) / 1000) });
  while (dc.checkProgress(set.id)) await new Promise((x) => setTimeout(x, 1000));
  const res = dc.lastCheck(set.id)!;
  out({ test: 'check-external-done', ok: res.ok, changed: !!res.changed, counts: res.counts, missing: res.samples.missing, checkedNodes: res.checkedNodes, total: res.total, seconds: Math.round((Date.now() - t0) / 1000), requests: res.requests });
  const back = await d.restoreNodes?.([row.uid]);
  out({ test: 'check-external-restored', ok: back?.[0]?.ok ?? false });
}

/** E: a folder of 100 files moved locally: server-side move vs upload again (Mirror). */
async function moveMeasure([count = '100']: string[]) {
  const root = path.join(LOCAL_ROOT, 'moves');
  fs.rmSync(root, { recursive: true, force: true });
  for (let i = 0; i < Number(count); i++) {
    const f = path.join(root, 'folderA', `f${i}.bin`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, randomBytes(150_000 + i * 1000));
  }
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(root, `stay${i}.txt`), `stay ${i}`); // keeps the move under the 30 % gate
  await ensureTarget();
  const set = backupSets.create({ name: `moves-${Date.now()}`, sourcePaths: [root], targetPath: TARGET, mode: 'mirror', skipThumbnails: true });
  const d = await drive();
  const first = await measured(() => runSet(d, specFor(set)));
  out({ test: 'move-setup', ok: first.result.ok, seconds: Math.round(first.ms / 1000), requests: first.requests });
  fs.renameSync(path.join(root, 'folderA'), path.join(root, 'folderB'));
  const mv = await measured(() => runSet(d, specFor(backupSets.get(set.id)!)));
  out({ test: 'move-folder', files: Number(count), ok: mv.result.ok, message: mv.result.message, seconds: Math.round(mv.ms / 1000), requests: mv.requests });
  process.env.PDB_DETECT_MOVES = '0';
  fs.renameSync(path.join(root, 'folderB'), path.join(root, 'folderC'));
  const up = await measured(() => runSet(d, specFor(backupSets.get(set.id)!)));
  out({ test: 'move-reupload', files: Number(count), ok: up.result.ok, message: up.result.message, seconds: Math.round(up.ms / 1000), requests: up.requests });
  delete process.env.PDB_DETECT_MOVES;
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  'move-measure': moveMeasure,
  'drive-check': driveCheck,
  'check-par': checkPar,
  'check-resume': checkResume,
  'check-external': checkExternal,
  login,
  account,
  'trash-quota': trashQuota,
  'small-upload': smallUpload,
  gen,
  'gen-many': genMany,
  backup: versionedBackup,
  maint,
  'file-mode': fileMode,
};

const [cmd, ...args] = process.argv.slice(2);
const fn = commands[cmd ?? ''];
if (!fn) {
  console.error(`usage: spike.sh <${Object.keys(commands).join('|')}> [args]`);
  process.exit(2);
}
fn(args)
  .then(async () => {
    const rt = await runtime();
    out({ requests: rt.requestStats().total });
    await rt.dispose();
    process.exit(process.exitCode ?? 0);
  })
  .catch((e) => {
    console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  });
