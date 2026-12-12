import type { DatabaseSync } from 'node:sqlite';

/**
 * Tables of Versioned sets (SCHEMA_VERSION 4, docs/design/versioned-backup.md §13).
 *
 * Versioned sets never live in backup_sets: every older image turns an unknown
 * mode into "Add new" and would upload the sources 1:1 into the Versioned folder.
 * In their own tables they are invisible to older images, which ignore tables
 * they do not know. Purely additive and idempotent.
 */
export function createArchiveSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_sets (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      source_paths    TEXT NOT NULL DEFAULT '[]',
      target_path     TEXT NOT NULL,
      folder_name     TEXT NOT NULL,          -- "<name> (versioned)" under target_path
      schedule        TEXT NOT NULL DEFAULT 'off',
      schedule_hour   INTEGER NOT NULL DEFAULT 3,
      schedule_minute INTEGER NOT NULL DEFAULT 0,
      schedule_dow    INTEGER NOT NULL DEFAULT 1,
      excludes        TEXT NOT NULL DEFAULT '[]',
      include_hidden  INTEGER NOT NULL DEFAULT 0,
      ping_url        TEXT,
      retention       TEXT NOT NULL DEFAULT '{"preset":"recommended"}',
      protection      TEXT NOT NULL DEFAULT 'standard', -- off | standard | high
      maint_dow       INTEGER NOT NULL DEFAULT 0,
      maint_hour      INTEGER NOT NULL DEFAULT 3,
      maint_minute    INTEGER NOT NULL DEFAULT 0,
      network_share   TEXT NOT NULL DEFAULT 'auto', -- auto | on | off
      cache_limit_mb  INTEGER NOT NULL DEFAULT 2048,
      key_on_drive    INTEGER NOT NULL DEFAULT 1,
      folder_uid      TEXT,                   -- the set folder on Drive
      layout          TEXT NOT NULL DEFAULT '{}', -- Drive folder/file uids (see drive-repo.ts)
      parent_snapshot TEXT,                   -- --parent for the next backup
      source_marks    TEXT,
      source_counts   TEXT,                   -- files per source root of the last good run (source guard)
      verify_round    INTEGER NOT NULL DEFAULT 0,
      state           TEXT NOT NULL DEFAULT 'new',  -- new | healthy | preparing | waiting | storage-full | needs-repair | in-use
      state_detail    TEXT,
      stats           TEXT NOT NULL DEFAULT '{}',
      last_run_at     INTEGER,
      last_status     TEXT NOT NULL DEFAULT 'never',
      last_message    TEXT,
      last_verified_at INTEGER,
      last_cleanup_at INTEGER,
      last_maint_at   INTEGER,
      retry_count     INTEGER NOT NULL DEFAULT 0,
      retry_at        INTEGER,
      created_at      INTEGER NOT NULL
    );
    -- The catalog: one row per repository file on Drive.
    CREATE TABLE IF NOT EXISTS archive_files (
      set_id     TEXT NOT NULL,
      type       TEXT NOT NULL,     -- config | keys | locks | snapshots | index | data
      name       TEXT NOT NULL,
      size       INTEGER NOT NULL,
      node_uid   TEXT,
      parent_uid TEXT,              -- folder it was uploaded into (repair: move back)
      state      TEXT NOT NULL DEFAULT 'ok', -- ok | retired | missing | check | gone
      created_at INTEGER NOT NULL,
      PRIMARY KEY (set_id, type, name)
    );
    CREATE INDEX IF NOT EXISTS idx_archive_files_node ON archive_files (node_uid);
    CREATE INDEX IF NOT EXISTS idx_archive_files_state ON archive_files (set_id, state);
    -- Locks this installation created, with the run that created them.
    CREATE TABLE IF NOT EXISTS archive_locks (
      set_id     TEXT NOT NULL,
      name       TEXT NOT NULL,
      owner      TEXT NOT NULL,     -- "<boot id>:<run id>"
      created_at INTEGER NOT NULL,
      PRIMARY KEY (set_id, name)
    );
    CREATE TABLE IF NOT EXISTS archive_versions (
      set_id      TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      time        INTEGER NOT NULL,
      added_bytes INTEGER,
      files       INTEGER,
      bytes       INTEGER,
      paths       TEXT NOT NULL DEFAULT '[]',
      indexed     INTEGER NOT NULL DEFAULT 0, -- 0 none, 1 complete (archive_tree)
      opened_at   INTEGER,
      PRIMARY KEY (set_id, snapshot_id)
    );
    -- Versions index: the file tree of a few versions (newest + recently opened).
    CREATE TABLE IF NOT EXISTS archive_tree (
      set_id      TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      path        TEXT NOT NULL,    -- "/a/b/c" relative to the version root
      parent      TEXT NOT NULL,
      name        TEXT NOT NULL,
      kind        TEXT NOT NULL,    -- file | dir | symlink | other
      size        INTEGER,
      mtime       INTEGER,
      PRIMARY KEY (set_id, snapshot_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_archive_tree_parent ON archive_tree (set_id, snapshot_id, parent);
    -- Parity groups ("stripes") and their members.
    CREATE TABLE IF NOT EXISTS archive_stripes (
      set_id      TEXT NOT NULL,
      group_id    TEXT NOT NULL,
      size_class  INTEGER NOT NULL,  -- 0: <= 8 MiB, 1: <= 32 MiB, 2: larger
      k           INTEGER NOT NULL,
      m           INTEGER NOT NULL,
      members     INTEGER NOT NULL DEFAULT 0,
      length      INTEGER NOT NULL DEFAULT 0,  -- parity length (longest member)
      generation  INTEGER NOT NULL DEFAULT 0,  -- last generation on Drive (0 = none)
      gen_uids    TEXT NOT NULL DEFAULT '[]',  -- Drive uids of that generation's parity files + manifest
      sealed      INTEGER NOT NULL DEFAULT 0,
      state       TEXT NOT NULL DEFAULT 'open', -- open | sealed | dissolved
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (set_id, group_id)
    );
    CREATE TABLE IF NOT EXISTS archive_stripe_members (
      set_id   TEXT NOT NULL,
      group_id TEXT NOT NULL,
      slot     INTEGER NOT NULL,
      pack     TEXT NOT NULL,
      length   INTEGER NOT NULL,
      PRIMARY KEY (set_id, group_id, slot)
    );
    CREATE INDEX IF NOT EXISTS idx_archive_members_pack ON archive_stripe_members (set_id, pack);
    CREATE TABLE IF NOT EXISTS archive_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      set_id      TEXT NOT NULL,
      kind        TEXT NOT NULL,    -- backup | verify | cleanup | restore | repair | prepare
      started_at  INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      status      TEXT NOT NULL,    -- success | error | cancelled | skipped
      message     TEXT,
      exit_code   INTEGER,
      snapshot_id TEXT,
      added_bytes INTEGER,
      files       INTEGER,
      bytes       INTEGER,
      requests    INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_archive_runs_set ON archive_runs (set_id, started_at DESC);
  `);
}
