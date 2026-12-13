// Nit: markNodeChanged() looks a catalog row up by node_uid, which has no index (1.2 s
// at 400k rows). Query plan, lookup time, index size and build time with each
// candidate index. Real node uids are ~180 characters (<volumeId>~<nodeId>).
// Usage: node test/bench/perf/catalog-node-index.mjs [rows=400000]  (INDEX_FIRST=1: only time the inserts with the index in place)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const N = Number(process.argv[2] ?? 400_000);
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pdb-nodeidx-'));
const P = path.join(dir, 'b.db');
const db = new DatabaseSync(P);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
CREATE TABLE backup_catalog (set_id TEXT NOT NULL, rel TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER, mtime_ms INTEGER, sha1 TEXT, seen_at INTEGER NOT NULL, node_uid TEXT, PRIMARY KEY (set_id, rel));`);
const b64 = (i, n) => Buffer.from(String(i).padStart(12, '0')).toString('base64').padEnd(n, 'A').slice(0, n - 2) + '==';
const uid = (i) => `${b64(7, 88)}~${b64(i * 2654435761 % 4294967296, 88)}`;
const INDEX = "CREATE INDEX idx_catalog_node ON backup_catalog (node_uid) WHERE kind = 'file'"; // = db.ts ensureIndexes
const ins = db.prepare(`INSERT INTO backup_catalog VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
if (process.env.INDEX_FIRST) db.exec(INDEX); // write cost: compare the insert time with and without
const t0 = performance.now();
db.exec('BEGIN');
for (let i = 0; i < N; i++) {
  const kind = i % 50 === 0 ? 'dir' : 'file';
  ins.run('set1', `Set/photos/${1990 + (i % 40)}/album-${String(i % 8000).padStart(5, '0')}/IMG_${String(i).padStart(7, '0')}_some longer file name.jpg`, kind, 4_000_000 + i, 1_700_000_000_000 + i, 'da39a3ee5e6b4b0d3255bfef95601890afd80709', 1, uid(i));
}
db.exec('COMMIT');
console.log(`${N} inserts${process.env.INDEX_FIRST ? ` WITH the index` : ''}: ${((performance.now() - t0) / 1000).toFixed(2)} s`);
if (process.env.INDEX_FIRST) { db.close(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); }
const sql = "UPDATE backup_catalog SET size = -1, sha1 = NULL WHERE node_uid = ? AND kind = 'file'";
const target = uid(N - 7);
const plan = () => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(target).map((r) => r.detail).join(' | ');
const dbBytes = () => { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); return fs.statSync(P).size; };
const time = () => {
  const s = db.prepare(sql);
  const t = performance.now();
  for (let i = 0; i < 20; i++) s.run(uid(N - 7 - 50 * i - 1));
  return ((performance.now() - t) / 20).toFixed(2);
};
const base = dbBytes();
console.log(`${N} rows, db ${(base / 1048576).toFixed(0)} MiB`);
console.log(`no index:      ${time().padStart(8)} ms/lookup   plan: ${plan()}`);
let t = performance.now();
db.exec(INDEX);
const build = ((performance.now() - t) / 1000).toFixed(2);
console.log(`with index:    ${time().padStart(8)} ms/lookup   plan: ${plan()}   (+${((dbBytes() - base) / 1048576).toFixed(0)} MiB, built in ${build} s)`);
// A start that finds the index already there costs nothing:
t = performance.now();
db.exec(INDEX.replace('CREATE INDEX', 'CREATE INDEX IF NOT EXISTS'));
console.log(`CREATE INDEX IF NOT EXISTS on an existing index: ${(performance.now() - t).toFixed(2)} ms`);
db.close();
fs.rmSync(dir, { recursive: true, force: true });
