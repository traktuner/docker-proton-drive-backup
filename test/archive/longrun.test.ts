import fs from 'node:fs';
import path from 'node:path';
import { it, expect, beforeAll, afterAll } from 'vitest';
import { FakeDrive } from '../fake-drive';
import { describeRestic, writeTree, noise } from './helpers';
import { LOCAL_ROOT } from '@/server/local';
import { archiveSets, archiveRuns } from '@/server/archive/sets';
import { repoCatalog } from '@/server/archive/catalog';
import { prepareDraft, createFromDraft } from '@/server/archive/create';
import { runArchive, setArchiveDepsForTests } from '@/server/archive/runner';
import { MSG } from '@/server/archive/errors';

/**
 * Phase 4 (docs/design/versioned-backup.md §16): four weeks of daily runs with
 * changing data, weekly maintenance on a shortened verify rotation (4 parts
 * instead of 52), parity on, and waves of simulated 429s.
 *   - no run fails without a plain-words message;
 *   - the retired share stays below 15 % after each clean-up;
 *   - every data block that lived through the four maintenance runs was read.
 */

const drive = new FakeDrive();
const src = path.join(LOCAL_ROOT, 'longrun');
const downloaded = new Set<string>();
let recording = false;

beforeAll(() => {
  process.env.PDB_PACK_SIZE_MIB = '4';
  process.env.PDB_ARCHIVE_RETRY_MS = '5';
  process.env.PDB_VERIFY_PARTS = '4';
  process.env.PDB_COMPACT_MIN_SHARE = '0.1';
  setArchiveDepsForTests({ drive: async () => drive, writeGate: async () => null, requests: async () => drive.totalCalls });
  // Record every full download (verify reads whole data blocks).
  const orig = drive.downloadNode.bind(drive);
  drive.downloadNode = async (uid, write) => {
    if (recording) downloaded.add(uid);
    return orig(uid, write);
  };
  const files: Record<string, Buffer> = {};
  for (let i = 0; i < 12; i++) files[`base/f${i}.bin`] = noise(1_500_000, 9000 + i);
  writeTree(src, files);
});
afterAll(() => {
  for (const k of ['PDB_PACK_SIZE_MIB', 'PDB_ARCHIVE_RETRY_MS', 'PDB_VERIFY_PARTS', 'PDB_COMPACT_MIN_SHARE']) delete process.env[k];
  setArchiveDepsForTests(undefined);
});

describeRestic('Four weeks of a Versioned set', () => {
  it('daily runs, weekly maintenance, 429 waves: plain messages, retired share < 15 %, every block verified', async () => {
    const d = await prepareDraft();
    const set = createFromDraft(d.draftId, { name: 'Longrun', sourcePaths: [src], targetPath: '/', protection: 'standard', retention: { preset: 'custom', last: 5 } })!;
    const messages: string[] = [];
    let survivors: Set<string> | null = null;
    for (let day = 1; day <= 28; day++) {
      // Daily churn: a new file, a changed file, and every third day a deleted one.
      writeTree(src, { [`daily/d${day}.bin`]: noise(400_000 + day * 1000, day), 'base/f0.bin': noise(1_500_000, 100 + day) });
      if (day % 3 === 0 && day > 3) fs.rmSync(path.join(src, `daily/d${day - 3}.bin`), { force: true });
      // A 429 wave on some days, during uploads and downloads.
      if (day % 5 === 0) {
        drive.faults.push({ op: 'uploadNew', code: 'RATE_LIMITED', times: 4 });
        drive.faults.push({ op: 'readRange', code: 'RATE_LIMITED', times: 3 });
      }
      await runArchive(set.id, 'backup');
      const s = archiveSets.get(set.id)!;
      messages.push(s.lastMessage ?? '');
      expect(s.lastStatus, `day ${day}: ${s.lastMessage} ${JSON.stringify((await import('@/server/archive/runner')).archiveDiagnostics(set.id))}`).toBe('success');
      if (day % 7 === 0) {
        if (day === 7) survivors = new Set(repoCatalog.list(set.id, 'data').map((f) => f.name));
        drive.faults.push({ op: 'downloadNode', code: 'RATE_LIMITED', times: 3 });
        // The weekly maintenance, in its two parts so only verify reads count.
        recording = true;
        await runArchive(set.id, 'verify');
        recording = false;
        const v = archiveSets.get(set.id)!;
        expect(v.lastStatus, `verify day ${day}: ${v.lastMessage}`).toBe('success');
        await runArchive(set.id, 'cleanup');
        const m = archiveSets.get(set.id)!;
        messages.push(m.lastMessage ?? '');
        expect(m.lastStatus, `clean-up day ${day}: ${m.lastMessage}`).toBe('success');
        const c = repoCatalog.count(set.id);
        const retired = c.byState.retired?.bytes ?? 0;
        expect(retired / c.bytes, `retired share after clean-up on day ${day}`).toBeLessThan(0.15);
      }
    }
    // No run without a plain-words message, and never the generic engine error.
    for (const r of archiveRuns.recent(set.id, 100)) {
      expect(r.message, `${r.kind} run`).toBeTruthy();
      expect(r.message).not.toBe(MSG.unknown);
    }
    // Every data block that existed at the first maintenance and is still live was read by a verify.
    const live = repoCatalog.list(set.id, 'data').filter((f) => survivors!.has(f.name));
    expect(live.length).toBeGreaterThan(0);
    const unread = live.filter((f) => !downloaded.has(f.nodeUid!));
    expect(unread.map((f) => f.name.slice(0, 8))).toEqual([]);
  }, 600_000);
});
