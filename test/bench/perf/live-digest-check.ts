/**
 * Live check of the upload digest patches (PATCHES.md #12 and #13) against REAL
 * Proton Drive. Dedicated TEST account only. Run through live-digest-check.sh (see
 * README.md in this directory). It never logs in: it needs a session that already
 * exists in $CHECK_SESSION_DIR/auth-session.json, and it uses that session
 * exclusively (a second holder of the same session can invalidate it).
 *
 * Uploads random files of 1 KB (one-request path), 5 MB and 40 MB (block path; the
 * 1 KB and 40 MB files again with expectedSha1 pinned), downloads each one again and
 * compares it byte by byte and by SHA-1 with the original. Content is generated from
 * a fixed seed. The test folder is removed afterwards, also on failure. Prints only
 * names, sizes, booleans and timings; never tokens, passwords or e-mail.
 *
 * Guards: refuses unless CHECK_ACCOUNT_EMAIL equals the signed-in account's e-mail
 * (compared, never printed), and refuses if the test folder already exists.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runtime, drive, resolvePath } from '@/server/drive';

const DIR = process.env.CHECK_WORK_DIR!;
const FOLDER = process.env.CHECK_FOLDER || 'pdb-perf-sdk-check';
const SEED = process.env.CHECK_SEED || 'pdb-perf-sdk-check-1';
const out = (o: Record<string, unknown>) => console.log(JSON.stringify(o));
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest('hex');

/** Deterministic pseudo-random bytes (SHA-256 in counter mode). */
function seeded(size: number, label: string): Buffer {
  const buf = Buffer.alloc(size);
  for (let off = 0, ctr = 0; off < size; off += 32, ctr++) createHash('sha256').update(`${SEED}:${label}:${ctr}`).digest().copy(buf, off, 0, Math.min(32, size - off));
  return buf;
}

async function main(): Promise<number> {
  const rt = await runtime();
  const account = rt.hasSession() ? await rt.account(true).catch(() => null) : null;
  if (!account) {
    out({ refused: 'no signed-in session in CHECK_SESSION_DIR' });
    return 2;
  }
  const expected = (process.env.CHECK_ACCOUNT_EMAIL || '').trim().toLowerCase();
  if (!expected || (account.email ?? '').toLowerCase() !== expected) {
    out({ refused: 'CHECK_ACCOUNT_EMAIL is not set or is not the signed-in account: this check runs on the TEST account only' });
    return 2;
  }
  const d = await drive();
  const root = await d.root();
  if (await resolvePath(`/${FOLDER}`, true)) {
    out({ refused: `/${FOLDER} already exists on the account; remove it first` });
    return 2;
  }
  const folder = await d.createFolder(root.uid, FOLDER);
  const work = path.join(DIR, 'files');
  fs.mkdirSync(work, { recursive: true });
  let ok = true;
  try {
    const cases = [
      { name: 'small-1KB.bin', size: 1024, pin: false },
      { name: 'small-1KB-pinned.bin', size: 1024, pin: true },
      { name: 'mid-5MB.bin', size: 5_000_000, pin: false },
      { name: 'big-40MB.bin', size: 40_000_000, pin: false },
      { name: 'big-40MB-pinned.bin', size: 40_000_000, pin: true },
    ];
    for (const c of cases) {
      const data = seeded(c.size, c.name);
      const want = sha1(data);
      const f = path.join(work, c.name);
      fs.writeFileSync(f, data);
      const t0 = Date.now();
      const up = await d.uploadNew(folder.uid, c.name, { abs: f, size: c.size, mtimeMs: Date.now() }, { mediaType: 'application/octet-stream', thumbnails: false, ...(c.pin && { expectedSha1: want }) });
      const upMs = Date.now() - t0;
      const back = path.join(work, `${c.name}.back`);
      const t1 = Date.now();
      await d.download!(up.revisionUid, back);
      const dlMs = Date.now() - t1;
      const got = fs.readFileSync(back);
      const claimed = (await d.getNode(up.nodeUid))?.sha1 ?? null;
      const r = { bytesEqual: got.equals(data), downloadedSha1Equal: sha1(got) === want, uploadResultSha1Equal: up.sha1 === want, driveClaimedSha1Equal: claimed === want };
      const pass = Object.values(r).every(Boolean);
      ok &&= pass;
      out({ file: c.name, size: c.size, pinned: c.pin, sha1: want, uploadMs: upMs, downloadMs: dlMs, ...r, pass });
      fs.rmSync(f, { force: true });
      fs.rmSync(back, { force: true });
    }
  } catch (e) {
    ok = false;
    out({ error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
  } finally {
    try {
      const t = await d.trash([folder.uid]);
      if (d.deleteNodes && t.every((x) => x.ok)) await d.deleteNodes([folder.uid]);
      out({ folderRemoved: t.every((x) => x.ok) });
    } catch (e) {
      ok = false;
      out({ folderRemoved: false, error: e instanceof Error ? e.message : String(e) });
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
  out({ allPass: ok });
  return ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    out({ error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  },
);
