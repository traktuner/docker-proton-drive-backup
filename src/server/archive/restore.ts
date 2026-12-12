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
