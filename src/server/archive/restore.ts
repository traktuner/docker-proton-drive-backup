import fs from 'node:fs';
import path from 'node:path';
import { archiveSets, archiveRuns } from './sets';
import { claimBackupSet, releaseBackupSet } from '../backup-lock';
import { trackRun } from './runner';
import { RESTORE_DIR, restoreVolume } from './view';
import { MSG } from './errors';
import { withReadSession } from './runner';
import { outcomeOf } from './errors';

/**
 * Download from a version (docs/design/versioned-backup.md §7): one file as is,
 * or one folder as ZIP (`dump --archive zip`). dump takes exactly one path; a
 * mixed selection needs "Restore to folder". Paths are relative to the version
 * root ("/photos/2024/a.jpg"), as the versions index shows them.
 */

export function safeVersionPath(p: string): string | null {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) return null;
  const parts = p.split('/').filter(Boolean);
  if (parts.some((x) => x === '..' || x === '.')) return null;
  return '/' + parts.join('/');
}

export const SNAP = /^[0-9a-f]{8,64}$/;

/** A literal path as a restic pattern (filepath.Match syntax). */
export function globEscape(p: string): string {
  return p.replace(/[\\[\]*?]/g, (c) => `\\${c}`);
}

export async function dumpPath(
  setId: string,
  snapshotId: string,
  versionPath: string,
  kind: 'file' | 'zip',
  write: (chunk: Buffer) => Promise<void>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; message?: string }> {
  return withReadSession(
    setId,
    async (run) => {
      const args =
        kind === 'file' ? ['dump', snapshotId, versionPath] : ['dump', '--archive', 'zip', versionPath === '/' ? snapshotId : `${snapshotId}:${versionPath}`, '/'];
      const r = await run(args, { onStdout: write });
      if (r.code === 0) return { ok: true };
      if (process.env.PDB_DEBUG) console.error('[dump]', r.code, r.stderr);
      const out = outcomeOf(r.code, null, r.stderr);
      return { ok: false, message: out.message };
    },
    signal,
  );
}

/* ------------------------------------------------------------ to a folder */


function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}

export type RestoreStart = { ok: true; target: string } | { ok: false; status: number; error: string };

/**
 * Restore to folder (§7): needs the optional writable /restore volume. The target
 * is always a new folder /restore/<set>/<date-time>/, so nothing existing is ever
 * overwritten. Runs as its own run in the set row; Stop ends it.
 */
export function startRestore(setId: string, snapshotId: string, paths: string[]): RestoreStart {
  const set = archiveSets.get(setId);
  if (!set) return { ok: false, status: 404, error: 'not found' };
  if (!restoreVolume()) return { ok: false, status: 409, error: 'Add a /restore volume to restore into a folder. Download works without it.' };
  const clean = paths.map(safeVersionPath).filter((p): p is string => !!p);
  if (!clean.length) return { ok: false, status: 400, error: 'Select files or folders to restore.' };
  if (!claimBackupSet(setId)) return { ok: false, status: 409, error: 'The set is busy. Try again when the current run finishes.' };
  const safeName = set.name.replace(/[/\\\0]/g, '_').slice(0, 100);
  const target = path.join(/*turbopackIgnore: true*/ RESTORE_DIR(), safeName && safeName !== '.' && safeName !== '..' ? safeName : set.id, stamp());

  const t = trackRun(setId, 'restore');
  const startedAt = Date.now();
  archiveSets.updateStatus(setId, 'running', 'Restoring…', false);
  void (async () => {
    let message: string = MSG.unknown;
    let status: 'success' | 'error' | 'cancelled' = 'error';
    let files = 0;
    let bytes = 0;
    try {
      fs.mkdirSync(/*turbopackIgnore: true*/ target, { recursive: true });
      // --include takes a glob: escape \ [ ] * ? so "Movie [1080p]" means itself.
      const includes = clean.includes('/') ? [] : clean.flatMap((p) => ['--include', globEscape(p)]);
      let ownerErrors = 0;
      const r = await withReadSession(
        setId,
        (run) =>
          run(['restore', snapshotId, '--target', target, '--json', ...includes], {
            onJson: (m) => {
              if (m.message_type === 'status') {
                t.progress({
                  percent: typeof m.percent_done === 'number' ? Math.round(m.percent_done * 1000) / 10 : null,
                  filesDone: Number(m.files_restored ?? 0),
                  filesTotal: Number(m.total_files ?? 0),
                  bytesDone: Number(m.bytes_restored ?? 0),
                  bytesTotal: Number(m.total_bytes ?? 0),
                  etaSec: typeof m.seconds_remaining === 'number' ? m.seconds_remaining : null,
                });
              } else if (m.message_type === 'summary') {
                files = Number(m.files_restored ?? m.total_files ?? 0);
                bytes = Number(m.bytes_restored ?? m.total_bytes ?? 0);
              } else if (m.message_type === 'error' && /chown|operation not permitted/i.test(JSON.stringify(m))) ownerErrors++;
            },
          }),
        t.signal,
      );
      if (t.signal.aborted) {
        status = 'cancelled';
        message = `Restore stopped. What was restored so far is in ${target}.`;
      } else if ((r.code === 0 || r.code === 3) && files === 0) {
        message = 'Nothing was restored: the selection was not found in this version.';
      } else if (r.code === 0 || r.code === 3) {
        status = 'success';
        const owners = ownerErrors || /lchown|chown/i.test(r.stderr) ? ' File owners could not be set (the app runs without that permission).' : '';
        message = `Restored ${files.toLocaleString('en')} file${files === 1 ? '' : 's'} and folders to ${target}.${owners}`;
      } else {
        message = 'The restore stopped with an error. Details are in the diagnostics export.';
      }
    } catch (e) {
      message = (e as Error).message || MSG.unknown;
    } finally {
      archiveSets.updateStatus(setId, status, message, false);
      archiveRuns.record(setId, { kind: 'restore', startedAt, finishedAt: Date.now(), status, message, exitCode: null, snapshotId, addedBytes: null, files, bytes, requests: null });
      t.end();
      releaseBackupSet(setId);
    }
  })();
  return { ok: true, target };
}
