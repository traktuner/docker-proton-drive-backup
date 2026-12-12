import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { it, expect, afterAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, testDir, writeTree, noise } from './helpers';
import { LOCAL_ROOT } from '@/server/local';
import { archiveSets } from '@/server/archive/sets';
import { prepareDraft, createFromDraft } from '@/server/archive/create';
import { runArchive, setArchiveDepsForTests, recoveryFileFor } from '@/server/archive/runner';
import { parseRecoveryFile } from '@/server/archive/keys';
import { runRestic } from '@/server/archive/restic';
import { setDirs } from '@/server/archive/paths';

/**
 * Emergency path 2 (docs/design/versioned-backup.md §11): download the folder
 * "backup data - do not modify/repo" with Proton's own apps and run plain restic
 * on the copy, with nothing of this app but the recovery key.
 */
const drive = new FakeDrive();
afterAll(() => setArchiveDepsForTests(undefined));

/** What a Drive download of a folder produces: the same tree with the current content. */
function download(folder: string, dest: string) {
  const node = drive.at(folder)!;
  const walk = (uid: string, to: string) => {
    fs.mkdirSync(to, { recursive: true });
    for (const n of drive.nodes.values()) {
      if (n.parentUid !== uid || n.trashed) continue;
      if (n.kind === 'folder') walk(n.uid, path.join(to, n.name));
      else fs.writeFileSync(path.join(to, n.name), n.revisions[n.revisions.length - 1].content);
    }
  };
  walk(node.uid, dest);
}

describeRestic('Restore without the app', () => {
  it('a downloaded copy of repo/ restores with plain restic and the recovery key', async () => {
    setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls });
    const src = path.join(LOCAL_ROOT, 'emerg');
    writeTree(src, { 'x/a.bin': noise(3 << 20, 1), 'b.txt': 'hello', 'x/y/c.bin': noise(70_000, 2) });
    const d = await prepareDraft();
    const set = createFromDraft(d.draftId, { name: 'Emergency', sourcePaths: [src], targetPath: '/', protection: 'standard' })!;
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.lastStatus).toBe('success');
    const key = parseRecoveryFile(recoveryFileFor(archiveSets.get(set.id)!)!)!.key;
    // The warning file tells how.
    const warn = drive.at(`${set.folderName}/! DO NOT TOUCH - READ ME.txt`)!;
    expect(warn.revisions[0].content.toString()).toContain('restic -r ./repo --no-lock restore latest');

    const copy = path.join(testDir(), 'downloaded');
    download(`${set.folderName}/backup data - do not modify/repo`, path.join(copy, 'repo'));
    const pw = path.join(copy, 'key.txt');
    fs.writeFileSync(pw, key);
    const target = path.join(copy, 'restored');
    // A clean environment: no adapter, no app state, a fresh cache.
    const dirs = setDirs('emergency-user', path.join(copy, 'state'));
    const r = await runRestic(['--no-lock', 'restore', 'latest', '--target', target], { dirs, adapterEnv: { RESTIC_REPOSITORY: path.join(copy, 'repo') }, passwordFile: pw });
    expect(r.code, r.stderr).toBe(0);
    const sha = (p: string) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    for (const f of ['x/a.bin', 'b.txt', 'x/y/c.bin']) expect(sha(path.join(target, 'emerg', f))).toBe(sha(path.join(src, f)));
  }, 120_000);
});
