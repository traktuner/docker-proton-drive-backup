import fs from 'node:fs';
import path from 'node:path';
import { nanoid } from 'nanoid';
import { stmt } from '../db';
import { archiveSets, type ArchiveSet, type CreateArchiveSet } from './sets';
import { setDirs, archiveRoot, ensureDirs } from './paths';
import { generateRecoveryKey, initLocal, normalizeRecoveryKey, writePasswordFile, parseRecoveryFile, initFilesFrom, stageInitFiles, recoveryFile, type InitFiles } from './keys';
import { repoCatalog } from './catalog';
import { DriveRepo } from './drive-repo';
import { RestAdapter } from './rest';
import { runRestic } from './restic';
import { installationId } from './runner';
import type { DriveService } from '../proton/types';

/**
 * Creating a Versioned set (docs/design/versioned-backup.md §12.1): the key is
 * generated and the repository initialised locally first ("draft"), so the
 * recovery key modal can offer the recovery file before anything is created.
 * "Create set" turns the draft into the set; the first run uploads config and key.
 */

const DRAFT_TTL = 24 * 3600_000;

export interface Draft {
  draftId: string;
  key: string;
  files: InitFiles;
}

export async function prepareDraft(): Promise<Draft> {
  const draftId = nanoid(12);
  const dirs = setDirs(draftId);
  const key = generateRecoveryKey();
  const files = await initLocal(dirs, key);
  fs.writeFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dirs.root, 'draft'), String(Date.now()));
  return { draftId, key, files };
}

function draftValid(id: string): boolean {
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(id)) return false;
  const dirs = setDirs(id);
  return fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dirs.root, 'draft')) && fs.existsSync(/*turbopackIgnore: true*/ dirs.password) && !archiveSets.get(id);
}

/** Recovery file of a draft (before "Create set"). */
export function draftRecoveryFile(id: string, setName: string, targetPath: string, folder?: string): string | null {
  if (!draftValid(id)) return null;
  const dirs = setDirs(id);
  const key = fs.readFileSync(/*turbopackIgnore: true*/ dirs.password, 'utf8');
  const repo = path.join(/*turbopackIgnore: true*/ dirs.init, 'repo');
  const config = fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'config'));
  const keys = fs.readdirSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'keys')).map((name) => ({ name, data: fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'keys', name)) }));
  const folderName = archiveSets.uniqueFolderName(folder || setName || 'Versioned', targetPath || '/');
  return recoveryFile(setName, `${(targetPath || '/').replace(/\/$/, '')}/${folderName}`, key, { config, keys });
}

export function createFromDraft(draftId: string, input: Omit<CreateArchiveSet, 'id'>): ArchiveSet | null {
  if (!draftValid(draftId)) return null;
  const set = archiveSets.create({ ...input, id: draftId, state: 'new' });
  fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ setDirs(draftId).root, 'draft'), { force: true });
  return set;
}

/** Remove drafts nobody turned into a set, and folders of deleted sets. */
export function cleanupDrafts(now = Date.now()): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(/*turbopackIgnore: true*/ archiveRoot());
  } catch {
    return;
  }
  for (const id of names) {
    const dirs = setDirs(id);
    const marker = path.join(/*turbopackIgnore: true*/ dirs.root, 'draft');
    if (fs.existsSync(/*turbopackIgnore: true*/ marker)) {
      const at = Number(fs.readFileSync(/*turbopackIgnore: true*/ marker, 'utf8')) || 0;
      if (now - at > DRAFT_TTL) fs.rmSync(/*turbopackIgnore: true*/ dirs.root, { recursive: true, force: true });
    } else if (!archiveSets.get(id) && fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dirs.root, 'deleted'))) {
      fs.rmSync(/*turbopackIgnore: true*/ dirs.root, { recursive: true, force: true });
    }
  }
}

/** Local state of a removed set: the key file goes at once, the rest is cleaned up. */
export function removeLocalState(id: string): void {
  const dirs = setDirs(id);
  fs.rmSync(/*turbopackIgnore: true*/ dirs.root, { recursive: true, force: true });
}

/* ------------------------------------------------------------------- import */

export interface ImportInput {
  name: string;
  /** Drive path of the folder holding the set folder. */
  targetPath: string;
  /** "<name> (versioned)" folder name on Drive. */
  folderName: string;
  sourcePaths: string[];
  /** The recovery key, or the content of a recovery file. */
  secret: string;
  takeOver?: boolean;
  extra?: Partial<CreateArchiveSet>;
}

export type ImportResult = { ok: true; set: ArchiveSet } | { ok: false; status: number; error: string; foreign?: boolean };

/**
 * Import an existing Versioned backup (§12.5): find the folder, check the key
 * against config + keys (two folder listings and one engine call), check
 * owner.json, then create the set. The full catalog follows in the first run
 * ("Preparing"). A recovery file also restores config and keys if they are gone.
 */
export async function importExisting(drive: DriveService, input: ImportInput): Promise<ImportResult> {
  const id = nanoid(12);
  const dirs = setDirs(id);
  ensureDirs(dirs);
  const rec = parseRecoveryFile(input.secret);
  const key = rec ? rec.key : normalizeRecoveryKey(input.secret);
  if (!key) return { ok: false, status: 400, error: 'Enter the recovery key or choose the recovery file.' };
  writePasswordFile(dirs.password, key);
  if (rec) stageInitFiles(dirs, initFilesFrom(rec));
  // A temporary set row so the repository code can keep its layout; removed on failure.
  const tmp = archiveSets.create({ id, name: input.name, sourcePaths: input.sourcePaths, targetPath: input.targetPath, folderName: input.folderName, state: 'preparing', ...input.extra });
  const fail = (status: number, error: string, foreign = false): ImportResult => {
    archiveSets.delete(id);
    removeLocalState(id);
    return { ok: false, status, error, foreign };
  };
  const repo = new DriveRepo({ drive, set: tmp, dirs, installationId: installationId() });
  try {
    if (!(await repo.open(false))) return fail(404, `No folder “${input.folderName}” in this Drive folder.`);
    // Keep the key copy setting as it is on Drive (a set created without a copy must
    // not get one by being imported), unless the request says otherwise.
    const keyFile = await repo.findKeyCopy();
    if (keyFile) repo.setMark('keyfile', keyFile);
    archiveSets.update(id, { keyOnDrive: input.extra?.keyOnDrive ?? !!keyFile });
    // config and keys only: enough to check the key.
    const top = await repo.listLive('keys').catch(() => []);
    for (const n of top) repoCatalog.put(id, { type: 'keys', name: n.name!, size: n.size ?? 0, nodeUid: n.uid, parentUid: n.parentUid });
    const repoUid = await repo.folder('repo');
    for await (const c of drive.children(repoUid)) {
      if (c.kind === 'file' && c.name === 'config') repoCatalog.put(id, { type: 'config', name: 'config', size: c.size ?? 0, nodeUid: c.uid, parentUid: repoUid });
    }
    if (rec) {
      // Missing config or key files on Drive come back from the recovery file.
      const files = initFilesFrom(rec);
      const stage = (n: string, b: Buffer) => {
        const p = path.join(/*turbopackIgnore: true*/ dirs.spool, `imp-${n}`);
        fs.writeFileSync(/*turbopackIgnore: true*/ p, b);
        return p;
      };
      if (!repoCatalog.get(id, 'config', 'config')) {
        const p = stage('config', files.config);
        await repo.upload('config', 'config', p, files.config.length);
        repo.keepMeta('config', 'config', p);
      }
      for (const k of files.keys) {
        if (repoCatalog.get(id, 'keys', k.name)) continue;
        const p = stage(k.name, k.data);
        await repo.upload('keys', k.name, p, k.data.length);
        repo.keepMeta('keys', k.name, p);
      }
    }
    if (!repoCatalog.get(id, 'config', 'config')) return fail(404, 'This folder holds no versioned backup (no backup data found).');
    const adapter = new RestAdapter({ repo, owner: 'import' });
    await adapter.start();
    let code: number;
    try {
      code = (await runRestic(['cat', 'config', '--no-lock'], { dirs, adapterEnv: adapter.env() })).code;
    } finally {
      await adapter.close();
    }
    if (code === 12) return fail(400, 'This recovery key does not match the backup.');
    if (code !== 0) return fail(502, 'The backup data could not be read. Try again later.');
    const owner = await repo.checkOwner();
    if (owner === 'foreign' && !input.takeOver) return fail(409, 'Take over this backup? The other installation must stop using it.', true);
    await repo.writeOwner({ lastRunAt: Date.now() });
    // The rest of the catalog comes from Drive in the first run.
    stmt("DELETE FROM archive_files WHERE set_id = ? AND type <> 'config' AND type <> 'keys'").run(id);
    fs.rmSync(/*turbopackIgnore: true*/ dirs.init, { recursive: true, force: true });
    return { ok: true, set: archiveSets.get(id)! };
  } catch (e) {
    return fail(502, `Could not read the backup folder: ${(e as Error).message.slice(0, 200)}`);
  }
}
