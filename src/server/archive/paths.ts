import fs from 'node:fs';
import path from 'node:path';

/**
 * Local state of Versioned sets: everything under /data/archive/<set-id>/
 * (docs/design/versioned-backup.md §5), never /tmp (a tmpfs on a read-only root
 * counts toward container memory).
 */
export function archiveRoot(): string {
  return process.env.PDB_ARCHIVE_DIR || path.join(path.dirname(process.env.DB_PATH || '/data/backup.db'), 'archive');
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
  const r = path.join(root, setId);
  return {
    root: r,
    password: path.join(r, 'password'),
    spool: path.join(r, 'spool'),
    meta: path.join(r, 'meta'),
    blocks: path.join(r, 'blocks'),
    cache: path.join(r, 'cache'),
    tmp: path.join(r, 'tmp'),
    home: path.join(r, 'home'),
    parity: path.join(r, 'parity'),
    init: path.join(r, 'init'),
  };
}

export function ensureDirs(d: SetDirs): void {
  fs.mkdirSync(d.root, { recursive: true, mode: 0o700 });
  for (const p of [d.spool, d.meta, d.blocks, d.cache, d.tmp, d.home, d.parity]) fs.mkdirSync(p, { recursive: true });
}

/** Bytes used below a directory (best-effort). */
export function dirBytes(dir: string): number {
  let n = 0;
  const walk = (p: string) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) walk(f);
      else
        try {
          n += fs.statSync(f).size;
        } catch {
          /* raced */
        }
    }
  };
  walk(dir);
  return n;
}
