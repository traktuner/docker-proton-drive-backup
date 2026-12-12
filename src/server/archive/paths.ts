import fs from 'node:fs';
import path from 'node:path';

/**
 * Local state of Versioned sets: everything under /data/archive/<set-id>/
 * (docs/design/versioned-backup.md §5), never /tmp (a tmpfs on a read-only root
 * counts toward container memory).
 */
export function archiveRoot(): string {
  return process.env.PDB_ARCHIVE_DIR || path.join(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ process.env.DB_PATH || '/data/backup.db'), 'archive');
}

export interface SetDirs {
  root: string;
  /** The recovery key (restic password), mode 0600. */
  password: string;
  spool: string;
  /** Copies of small repository files (config, keys, snapshots, index, locks). */
  meta: string;
  /** Decrypted 4 MiB blocks of packs (LRU). */
  blocks: string;
  /** restic's own cache (RESTIC_CACHE_DIR). */
  cache: string;
  tmp: string;
  home: string;
  parity: string;
  /** Staged config + key file of a freshly initialised repository (uploaded on the first run). */
  init: string;
}

export function setDirs(setId: string, root = archiveRoot()): SetDirs {
  const r = path.join(/*turbopackIgnore: true*/ root, setId);
  return {
    root: r,
    password: path.join(/*turbopackIgnore: true*/ r, 'password'),
    spool: path.join(/*turbopackIgnore: true*/ r, 'spool'),
    meta: path.join(/*turbopackIgnore: true*/ r, 'meta'),
    blocks: path.join(/*turbopackIgnore: true*/ r, 'blocks'),
    cache: path.join(/*turbopackIgnore: true*/ r, 'cache'),
    tmp: path.join(/*turbopackIgnore: true*/ r, 'tmp'),
    home: path.join(/*turbopackIgnore: true*/ r, 'home'),
    parity: path.join(/*turbopackIgnore: true*/ r, 'parity'),
    init: path.join(/*turbopackIgnore: true*/ r, 'init'),
  };
}

export function ensureDirs(d: SetDirs): void {
  fs.mkdirSync(/*turbopackIgnore: true*/ d.root, { recursive: true, mode: 0o700 });
  for (const p of [d.spool, d.meta, d.blocks, d.cache, d.tmp, d.home, d.parity]) fs.mkdirSync(/*turbopackIgnore: true*/ p, { recursive: true });
}

/** Bytes used below a directory (best-effort). */
export function dirBytes(dir: string): number {
  let n = 0;
  const walk = (p: string) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(/*turbopackIgnore: true*/ p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const f = path.join(/*turbopackIgnore: true*/ p, e.name);
      if (e.isDirectory()) walk(f);
      else
        try {
          n += fs.statSync(/*turbopackIgnore: true*/ f).size;
        } catch {
          /* raced */
        }
    }
  };
  walk(dir);
  return n;
}
