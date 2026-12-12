import fs from 'node:fs';
import path from 'node:path';
import { it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, writeTree, noise } from './helpers';
import { LOCAL_ROOT } from '@/server/local';
import { archiveSets } from '@/server/archive/sets';
import { repoCatalog } from '@/server/archive/catalog';
import { prepareDraft, createFromDraft } from '@/server/archive/create';
import { runArchive, setArchiveDepsForTests } from '@/server/archive/runner';
import { readRepairReport } from '@/server/archive/repair';
import { noteFolderChanged } from '@/server/archive/events';

let drive: FakeDrive;
let n = 0;
let src = '';

beforeAll(() => {
  process.env.PDB_PACK_SIZE_MIB = '4';
  process.env.PDB_VERIFY_PARTS = '1';
});
afterAll(() => {
  delete process.env.PDB_PACK_SIZE_MIB;
  delete process.env.PDB_VERIFY_PARTS;
  setArchiveDepsForTests(undefined);
});
beforeEach(() => {
  drive = new FakeDrive();
  setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls });
  n++;
  src = path.join(LOCAL_ROOT, `rsrc${n}`);
  writeTree(src, { 'a.bin': noise(5 << 20, n), 'b.bin': noise(5 << 20, n + 50), 'c.txt': 'small' });
});

async function newSet() {
  const d = await prepareDraft();
  const set = createFromDraft(d.draftId, { name: `Rep${n}`, sourcePaths: [src], targetPath: '/', protection: 'off' })!;
  await runArchive(set.id, 'backup');
  expect(archiveSets.get(set.id)!.lastStatus).toBe('success');
  return set;
}

const packs = (setId: string) => repoCatalog.list(setId, 'data');

describeRestic('Repair chain', () => {
  it('a data block in the Drive trash or moved away is put back on its own', async () => {
    const set = await newSet();
    const [p1, p2] = packs(set.id);
    await drive.trash([p1.nodeUid!]);
    const other = drive.mkdirp('elsewhere');
    await drive.moveNodes([p2.nodeUid!], other.uid);
    // Proton's event stream reports both folders (a trashed node still downloads).
    noteFolderChanged(p1.parentUid!);
    noteFolderChanged(p2.parentUid!);
    await runArchive(set.id, 'verify');
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    expect(drive.nodes.get(p1.nodeUid!)!.trashed).toBe(false);
    expect(drive.nodes.get(p2.nodeUid!)!.parentUid).toBe(p2.parentUid);
  }, 90_000);

  it('a Drive event marks the folder; the next run notices a deleted block before restic needs it', async () => {
    const set = await newSet();
    const [p1] = packs(set.id);
    await drive.trash([p1.nodeUid!]);
    await drive.deleteNodes([p1.nodeUid!]);
    noteFolderChanged(p1.parentUid!);
    await runArchive(set.id, 'backup');
    const s = archiveSets.get(set.id)!;
    expect(s.state).toBe('needs-repair');
    expect(repoCatalog.get(set.id, 'data', p1.name)!.state).toBe('missing');
  }, 90_000);

  it('lost without parity: review shows the affected files; re-upload from source repairs it', async () => {
    const set = await newSet();
    const [p1] = packs(set.id);
    drive.nodes.delete(p1.nodeUid!);
    await runArchive(set.id, 'verify');
    expect(archiveSets.get(set.id)!.state).toBe('needs-repair');
    await runArchive(set.id, 'repair');
    let s = archiveSets.get(set.id)!;
    expect(s.state).toBe('needs-repair');
    expect(s.stateDetail).toMatch(/1 data block cannot be rebuilt\. \d+ files? in 1 version/);
    const rep = readRepairReport(set.id)!;
    expect(rep.packs).toEqual([p1.name]);
    expect(rep.affected[0].paths.length).toBeGreaterThan(0);
    // Clean-up is blocked while the repair is open.
    await runArchive(set.id, 'cleanup');
    expect(archiveSets.get(set.id)!.lastMessage).toBe('Nothing to do');
    await runArchive(set.id, 'repair', { step: 'reupload' });
    s = archiveSets.get(set.id)!;
    expect(s.lastStatus, `${s.lastMessage} ${JSON.stringify((await import('@/server/archive/runner')).archiveDiagnostics(set.id)?.stderr)}`).toBe('success');
    expect(s.state).toBe('healthy');
    await runArchive(set.id, 'verify');
    expect(archiveSets.get(set.id)!.lastStatus).toBe('success');
  }, 180_000);

  it('lost and gone from the sources: removing the unreadable files finishes the repair', async () => {
    writeTree(src, { 'big.bin': noise(13 << 20, 4242) }); // some data blocks hold only big.bin
    const set = await newSet();
    // Lose a data block that holds only big.bin, and remove big.bin from the source too.
    const { withReadSession } = await import('@/server/archive/runner');
    let victim: string | null = null;
    for (const p of packs(set.id)) {
      const paths = new Set<string>();
      await withReadSession(set.id, (run) =>
        run(['find', '--json', '--pack', p.name], {
          onJson: (m) => {
            for (const row of (Array.isArray(m.array) ? m.array : [m]) as { path?: string }[]) if (row.path) paths.add(row.path);
          },
        }),
      );
      if (paths.size && [...paths].every((x) => x.endsWith('/big.bin'))) victim = p.name;
    }
    expect(victim, 'a data block with only big.bin').toBeTruthy();
    fs.rmSync(path.join(src, 'big.bin'));
    drive.nodes.delete(repoCatalog.get(set.id, 'data', victim!)!.nodeUid!);
    await runArchive(set.id, 'verify');
    await runArchive(set.id, 'repair');
    await runArchive(set.id, 'repair', { step: 'reupload' });
    expect(archiveSets.get(set.id)!.state).toBe('needs-repair');
    await runArchive(set.id, 'repair', { step: 'forget' });
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    expect(s.state).toBe('healthy');
    await runArchive(set.id, 'verify');
    expect(archiveSets.get(set.id)!.lastStatus).toBe('success');
  }, 180_000);
});
