import fs from 'node:fs';
import path from 'node:path';
import { it, expect, beforeEach, afterAll, beforeAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, writeTree, noise } from './helpers';
import { LOCAL_ROOT } from '@/server/local';
import { archiveSets } from '@/server/archive/sets';
import { repoCatalog } from '@/server/archive/catalog';
import { versions } from '@/server/archive/versions';
import { setDirs } from '@/server/archive/paths';
import { prepareDraft, createFromDraft, importExisting, removeLocalState } from '@/server/archive/create';
import { runArchive, setArchiveDepsForTests, recoveryFileFor } from '@/server/archive/runner';
import { dumpPath } from '@/server/archive/restore';
import { stripes } from '@/server/archive/parity';
import { getDb } from '@/server/db';

let drive: FakeDrive;
let n = 0;
let src = '';

beforeAll(() => {
  process.env.PDB_PACK_SIZE_MIB = '4';
  process.env.PDB_ARCHIVE_RETRY_MS = '5';
  process.env.PDB_VERIFY_PARTS = '1';
});
afterAll(() => {
  delete process.env.PDB_PACK_SIZE_MIB;
  delete process.env.PDB_ARCHIVE_RETRY_MS;
  delete process.env.PDB_VERIFY_PARTS;
  setArchiveDepsForTests(undefined);
});
beforeEach(() => {
  drive = new FakeDrive();
  setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls });
  n++;
  src = path.join(LOCAL_ROOT, `psrc${n}`);
  // ~30 MiB of incompressible data → several 4 MiB data blocks in one group.
  const files: Record<string, Buffer> = {};
  for (let i = 0; i < 6; i++) files[`f${i}.bin`] = noise(5 << 20, n * 100 + i);
  writeTree(src, files);
});

async function newSet(extra: Partial<Parameters<typeof createFromDraft>[1]> = {}) {
  const d = await prepareDraft();
  return createFromDraft(d.draftId, { name: `Par${n}`, sourcePaths: [src], targetPath: '/', protection: 'standard', ...extra })!;
}

async function dump(setId: string, rel: string) {
  const snap = versions.latest(setId)!.snapshotId;
  const chunks: Buffer[] = [];
  const r = await dumpPath(setId, snap, `/${path.basename(src)}/${rel}`, 'file', async (c) => void chunks.push(c));
  expect(r.ok, r.message).toBe(true);
  return Buffer.concat(chunks);
}

/** Permanently delete packs from the fake Drive (not just trash). */
function destroy(setId: string, names: string[]) {
  for (const name of names) {
    const f = repoCatalog.get(setId, 'data', name)!;
    drive.nodes.delete(f.nodeUid!);
  }
}

const groupWithMembers = (setId: string) => {
  const g = stripes.all(setId).find((s) => s.members >= 4)!;
  expect(g, 'a parity group with members').toBeTruthy();
  return { g, members: stripes.members(setId, g.groupId) };
};

const parityFiles = () => [...drive.nodes.values()].filter((x) => /-g\d+-p\d-[0-9a-f]+$/.test(x.name));

describeRestic('Extra protection (parity) on the fake Drive', () => {
  it('any two data blocks of a group deleted for good come back; verify passes; files are byte-identical', async () => {
    const set = await newSet();
    await runArchive(set.id, 'backup');
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    const { g, members } = groupWithMembers(set.id);
    expect(g.generation).toBe(1);
    expect(parityFiles()).toHaveLength(2); // Standard: 2 parity rows
    const lost = [members[1].pack, members[3].pack];
    destroy(set.id, lost);
    await runArchive(set.id, 'verify');
    const s = archiveSets.get(set.id)!;
    expect(s.lastStatus, s.lastMessage!).toBe('success');
    for (const name of lost) {
      const f = repoCatalog.get(set.id, 'data', name)!;
      expect(f.state).toBe('ok');
      expect(drive.nodes.has(f.nodeUid!)).toBe(true);
    }
    for (let i = 0; i < 6; i++) expect((await dump(set.id, `f${i}.bin`)).equals(fs.readFileSync(path.join(src, `f${i}.bin`)))).toBe(true);
  }, 120_000);

  it('High protection rebuilds four lost data blocks', async () => {
    const set = await newSet({ protection: 'high' });
    await runArchive(set.id, 'backup');
    const { members } = groupWithMembers(set.id);
    expect(parityFiles()).toHaveLength(4);
    destroy(set.id, members.slice(0, 4).map((m) => m.pack));
    await runArchive(set.id, 'verify');
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
  }, 120_000);

  it('a crash in every phase of a parity update leaves a valid generation', async () => {
    const set = await newSet();
    await runArchive(set.id, 'backup');
    // Phase 1: the second parity file of generation 2 fails to upload.
    writeTree(src, { 'g.bin': noise(5 << 20, 777) });
    // A run tries twice (after the backup and at its end); both attempts fail.
    drive.faults.push({ op: 'uploadNew', code: 'INTEGRITY', times: 2, match: (name) => /-g2-p1-/.test(name) });
    await runArchive(set.id, 'backup');
    let { g } = groupWithMembers(set.id);
    expect(g.generation).toBe(1); // still the old, complete generation
    expect(g.gen.pending.length).toBe(1); // p0 of the second attempt is a leftover (the first one's was deleted)
    // Phase 2: switched, but deleting the old generation fails.
    writeTree(src, { 'h.bin': noise(5 << 20, 778) });
    drive.faults.push({ op: 'trash', code: 'SERVER', times: 50 });
    process.env.PDB_ARCHIVE_HOLD_MS = '50'; // give up quickly: the old generation stays behind
    await runArchive(set.id, 'backup');
    delete process.env.PDB_ARCHIVE_HOLD_MS;
    drive.faults.length = 0;
    ({ g } = groupWithMembers(set.id));
    expect(g.generation).toBe(2);
    // Phase 3: a crash in the middle of adding a pack leaves stray running-sum files.
    fs.writeFileSync(path.join(setDirs(set.id).parity, `${g.groupId}.n${g.members + 1}.r0.tmp`), 'x');
    fs.writeFileSync(path.join(setDirs(set.id).parity, `${g.groupId}.n${g.members + 1}.r0`), 'x');
    writeTree(src, { 'i.bin': noise(5 << 20, 779) });
    await runArchive(set.id, 'backup');
    ({ g } = groupWithMembers(set.id));
    expect(g.gen.pending).toEqual([]);
    expect(g.gen.old).toEqual([]);
    // Only the current generation is on Drive, and it rebuilds lost blocks.
    const current = new Map(stripes.all(set.id).map((x) => [x.groupId, x.generation]));
    const stale = parityFiles().filter((x) => !x.name.startsWith(`${x.name.slice(0, 32)}-g${current.get(x.name.slice(0, 32))}-`));
    expect(stale.map((x) => `${x.name} current=${current.get(x.name.slice(0, 32))}`)).toEqual([]);
    const members = stripes.members(set.id, g.groupId);
    destroy(set.id, [members[0].pack, members[members.length - 1].pack]);
    await runArchive(set.id, 'verify');
    expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
  }, 180_000);

  it('a leftover that cannot be deleted stays recorded when the next attempt uploads again', async () => {
    const set = await newSet();
    await runArchive(set.id, 'backup');
    writeTree(src, { 'g.bin': noise(5 << 20, 787) });
    drive.faults.push({ op: 'uploadNew', code: 'INTEGRITY', times: 2, match: (name) => /-g2-p1-/.test(name) });
    drive.faults.push({ op: 'trash', code: 'SERVER', times: 50 });
    process.env.PDB_ARCHIVE_HOLD_MS = '50';
    await runArchive(set.id, 'backup');
    delete process.env.PDB_ARCHIVE_HOLD_MS;
    drive.faults.length = 0;
    const { g } = groupWithMembers(set.id);
    expect(g.generation).toBe(1);
    expect(g.gen.pending.length).toBe(2); // p0 of both attempts: nothing on Drive is forgotten
    for (const uid of g.gen.pending) expect(drive.nodes.has(uid)).toBe(true);
    writeTree(src, { 'h.bin': noise(5 << 20, 788) });
    await runArchive(set.id, 'backup');
    const after = groupWithMembers(set.id).g;
    expect(after.gen.pending).toEqual([]);
    for (const uid of g.gen.pending) expect(drive.nodes.has(uid)).toBe(false);
  }, 120_000);

  it('after losing /data the parity bookkeeping comes back from the manifests', async () => {
    const set = await newSet();
    await runArchive(set.id, 'backup');
    const before = stripes.all(set.id).map((s) => ({ m: s.members, gen: s.generation }));
    const rec = recoveryFileFor(archiveSets.get(set.id)!)!;
    archiveSets.delete(set.id);
    removeLocalState(set.id);
    getDb().exec("DELETE FROM app_meta WHERE key = 'archive.installationId'");
    const imp = await importExisting(drive, { name: `Back${n}`, targetPath: '/', folderName: set.folderName, sourcePaths: [src], secret: rec, takeOver: true, extra: { protection: 'standard' } });
    expect(imp.ok, !imp.ok ? imp.error : '').toBe(true);
    if (!imp.ok) return;
    await runArchive(imp.set.id, 'prepare');
    const after = stripes.all(imp.set.id).map((s) => ({ m: s.members, gen: s.generation }));
    expect(after).toEqual(before);
    const { members } = groupWithMembers(imp.set.id);
    destroy(imp.set.id, [members[0].pack, members[2].pack]);
    await runArchive(imp.set.id, 'verify');
    expect(archiveSets.get(imp.set.id)!.lastStatus, archiveSets.get(imp.set.id)!.lastMessage!).toBe('success');
  }, 180_000);

  it('clean-up re-encodes groups with retired data blocks and keeps the rest protected', async () => {
    process.env.PDB_COMPACT_MIN_SHARE = '0.1';
    try {
      const set = await newSet({ retention: { preset: 'custom', last: 1 } });
      await runArchive(set.id, 'backup');
      for (let i = 0; i < 3; i++) fs.rmSync(path.join(src, `f${i}.bin`));
      await runArchive(set.id, 'backup', { confirmSources: true });
      await runArchive(set.id, 'cleanup');
      const s = archiveSets.get(set.id)!;
      expect(s.lastStatus, s.lastMessage!).toBe('success');
      expect(repoCatalog.byState(set.id, 'retired')).toHaveLength(0);
      // Every live data block is in exactly one current group again.
      for (const f of repoCatalog.list(set.id, 'data')) expect(stripes.groupsOf(set.id, f.name).length).toBe(1);
      const { members } = groupWithMembers(set.id);
      destroy(set.id, [members[0].pack, members[1].pack]);
      await runArchive(set.id, 'verify');
      expect(archiveSets.get(set.id)!.lastStatus, archiveSets.get(set.id)!.lastMessage!).toBe('success');
    } finally {
      delete process.env.PDB_COMPACT_MIN_SHARE;
    }
  }, 180_000);
});
