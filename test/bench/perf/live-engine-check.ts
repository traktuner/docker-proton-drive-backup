/**
 * Live check of the 2.0.0 engine performance work (F4, F5, F9) against REAL
 * Proton Drive. TEST ACCOUNT ONLY. Run it through live-engine-check.sh, which
 * bundles this file with the real SDK runtime.
 *
 * It works only inside one scratch folder in the Drive root (default
 * "pdb-perf-engine-check"), removes that folder at the end (also on failure), and
 * prints one JSON line per step: {"step", "pass", "detail"}. It never prints
 * tokens, the session, the e-mail address or the user id.
 *
 * Guard: it refuses to run unless the signed-in account is the one you name in
 * PDB_LIVE_EXPECT_USER_ID or PDB_LIVE_EXPECT_EMAIL, and unless the account uses at
 * most PDB_LIVE_MAX_USED_GIB (default 50) GiB.
 */
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { runtime, drive } from '@/server/drive';
import { runSet, specFor, relBaseFor } from '@/server/engine';
import { backupSets } from '@/server/db';
import { catalog } from '@/server/catalog';
import { LOCAL_ROOT } from '@/server/local';
import { ApiClient } from '@/server/proton/vendor/account/apiClient';
import { sdkHttpClient } from '@/server/proton/http-client';
import { networkWait } from '@/server/network-wait';
import type { DriveService, RemoteNode } from '@/server/proton/types';

const FOLDER = process.env.LIVE_FOLDER || 'pdb-perf-engine-check';
const results: { step: string; pass: boolean; detail: string }[] = [];
const out = (o: Record<string, unknown>) => console.log(JSON.stringify(o));
const errMsg = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).split('\n')[0].slice(0, 300);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function refuse(why: string): never {
  out({ refused: why });
  process.exit(2);
}

async function step(name: string, fn: () => Promise<string>) {
  try {
    const detail = await fn();
    results.push({ step: name, pass: true, detail });
  } catch (e) {
    results.push({ step: name, pass: false, detail: errMsg(e) });
  }
  out(results[results.length - 1]);
}

function check(cond: unknown, what: string): asserts cond {
  if (!cond) throw new Error(`check failed: ${what}`);
}

/** Proton requests since the start, filtered by endpoint shape. */
async function requests(match?: RegExp): Promise<number> {
  const s = (await runtime()).requestStats();
  if (!match) return s.total;
  let n = 0;
  for (const [k, v] of Object.entries(s.byEndpoint)) if (match.test(k)) n += v;
  return n;
}
const LISTING = /\/folders\/:id\/children/;

/** Trash and then permanently delete a node (the trash stays empty). */
async function removeNode(d: DriveService, uid: string) {
  const [t] = await d.trash([uid]);
  if (!t?.ok && t?.code !== 'NOT_FOUND') throw new Error(`trash failed: ${t?.error}`);
  if (d.deleteNodes) await d.deleteNodes([uid]);
}

async function childNamed(d: DriveService, folderUid: string, name: string): Promise<RemoteNode | undefined> {
  for await (const c of d.children(folderUid)) if (c.name === name) return c;
  return undefined;
}

async function uploadTiny(d: DriveService, parentUid: string, names: string[], dir: string): Promise<string[]> {
  const uids: string[] = new Array(names.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      while (next < names.length) {
        const i = next++;
        const f = path.join(dir, `tiny-${i}`);
        fs.writeFileSync(f, `tiny file ${i}`);
        const st = fs.statSync(f);
        uids[i] = (await d.uploadNew(parentUid, names[i], { abs: f, size: st.size, mtimeMs: st.mtimeMs }, { mediaType: 'text/plain', thumbnails: false })).nodeUid;
      }
    }),
  );
  return uids;
}

function writeLocal(root: string, rel: string, content: string) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function main() {
  if (!/^pdb-perf-engine-check/.test(FOLDER)) refuse('LIVE_FOLDER must start with "pdb-perf-engine-check"');
  const sessionDir = process.env.PROTON_DRIVE_CACHE_DIR;
  if (!sessionDir || path.resolve(sessionDir) === '/data/proton') refuse('set the session directory explicitly (never the container default /data/proton)');
  const expectId = process.env.PDB_LIVE_EXPECT_USER_ID;
  const expectEmail = process.env.PDB_LIVE_EXPECT_EMAIL?.toLowerCase();
  if (!expectId && !expectEmail) refuse('set PDB_LIVE_EXPECT_USER_ID or PDB_LIVE_EXPECT_EMAIL to the TEST account');

  const rt = await runtime();
  if (!rt.hasSession()) refuse('no session in the session directory');
  const acc = await rt.account(true);
  if (!acc) refuse('the session is not signed in');
  if (expectId && acc.userId !== expectId) refuse('the signed-in account is not the expected TEST account (user id)');
  if (expectEmail && (acc.email ?? '').toLowerCase() !== expectEmail) refuse('the signed-in account is not the expected TEST account (e-mail)');
  const maxGiB = Number(process.env.PDB_LIVE_MAX_USED_GIB) || 50;
  if (acc.usedSpace > maxGiB * 2 ** 30) refuse(`the account uses more than ${maxGiB} GiB: does not look like the TEST account`);
  out({ guard: 'passed' });

  const d = await drive();
  const root = await d.root();
  const work = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'pdb-live-check-'));
  let scratch: RemoteNode | null = null;
  try {
    const old = await childNamed(d, root.uid, FOLDER);
    if (old) await removeNode(d, old.uid); // left over from an interrupted run
    scratch = await d.createFolder(root.uid, FOLDER);

    // (1) getNodes on real nodes: 51 in one batch, one missing uid, one renamed in between.
    await step('1 getNodes: 51 nodes, one missing, one renamed', async () => {
      check(d.getNodes, 'the runtime has getNodes');
      const folder = await d.createFolder(scratch!.uid, 'nodes');
      const names = Array.from({ length: 52 }, (_, i) => `n${String(i).padStart(2, '0')}.txt`);
      const uids = await uploadTiny(d, folder.uid, names, work);
      const gone = uids[51];
      await removeNode(d, gone);
      const batch = uids.slice(0, 51);
      await rt.clearCaches(); // every node from the server, not from the entity cache
      let m = new Map<string, RemoteNode | null>();
      let req = 0;
      for (let attempt = 0; attempt < 5; attempt++) {
        const r0 = await requests();
        m = await d.getNodes([...batch, gone]);
        req = (await requests()) - r0;
        if (m.get(gone) === null) break;
        await sleep(2000); // permanent deletion can take a moment
        await rt.clearCaches();
      }
      check(m.get(gone) === null, `the deleted uid is reported missing (got ${m.has(gone) ? 'a node' : 'nothing'})`);
      batch.forEach((u, i) => {
        const n = m.get(u);
        check(n && n.name === names[i] && n.parentUid === folder.uid && !n.trashed, `node ${i} read with its name and parent`);
      });
      await d.rename(batch[7], 'renamed-in-between.txt');
      const m2 = await d.getNodes(batch);
      check(m2.get(batch[7])?.name === 'renamed-in-between.txt', 'the renamed node shows its new name');
      check(m2.get(batch[8])?.name === names[8], 'the others are unchanged');
      return `52 uids read with ${req} request(s) (one getNode each would be 52)`;
    });

    // (2) created vs adopted; a folder the app created needs no listing in the next run.
    await step('2 createFolder created/adopted; run 2 lists nothing but the target path', async () => {
      const a1 = await d.createFolder(scratch!.uid, 'cf');
      const a2 = await d.createFolder(scratch!.uid, 'cf');
      check(a1.created === true, 'first create reports created: true');
      check(a2.created === false && a2.uid === a1.uid, 'second create returns the same folder with created: false');
      const src = path.join(LOCAL_ROOT, 'perf-check-backup');
      fs.rmSync(src, { recursive: true, force: true });
      writeLocal(src, 'top.txt', 'top');
      writeLocal(src, 'sub/a.txt', 'a');
      const set = backupSets.create({ name: 'perf-check-backup', sourcePaths: [src], targetPath: `/${FOLDER}`, mode: 'backup' });
      const r1 = await runSet(d, specFor(set));
      check(r1.ok && r1.newCount === 2, `run 1 ok (${r1.message})`);
      const spec = specFor(backupSets.get(set.id)!);
      check(catalog.isListed(set.id, spec.subfolder) && catalog.isListed(set.id, `${relBaseFor(spec.subfolder, src)}/sub`), 'created folders recorded as listed');
      writeLocal(src, 'top2.txt', 'top2');
      writeLocal(src, 'sub/b.txt', 'b');
      const l0 = await requests(LISTING);
      const r2 = await runSet(d, spec);
      const listings = (await requests(LISTING)) - l0;
      check(r2.ok && r2.newCount === 2, `run 2 ok (${r2.message})`);
      // The one listing is the target path "/pdb-perf-engine-check", looked up under the root at the
      // start of every run (deliberate: a target renamed or moved on Drive must be noticed).
      // Neither the set folder nor the created subfolder is listed.
      check(listings === 1, `run 2 made ${listings} listing request(s), expected 1 (the target path under the root)`);
      return 'created/adopted reported correctly; run 2 uploaded 2 files, its only listing was the target path under the root';
    });

    // (3) Mirror: 3 deletions through the batched read; a node renamed on Drive is skipped.
    await step('3 Mirror deletion: 3 trashed, the renamed one kept', async () => {
      const src = path.join(LOCAL_ROOT, 'perf-check-mirror');
      fs.rmSync(src, { recursive: true, force: true });
      for (let i = 1; i <= 4; i++) writeLocal(src, `del/d${i}.txt`, `d${i}`);
      writeLocal(src, 'del/stay.txt', 'stay');
      for (let i = 0; i < 15; i++) writeLocal(src, `keep/k${i}.txt`, `k${i}`); // stays under the 30 % gate
      const set = backupSets.create({ name: 'perf-check-mirror', sourcePaths: [src], targetPath: `/${FOLDER}`, mode: 'mirror' });
      const r1 = await runSet(d, specFor(set));
      check(r1.ok, `run 1 ok (${r1.message})`);
      const spec = specFor(backupSets.get(set.id)!);
      const base = relBaseFor(spec.subfolder, src);
      const uid = (i: number) => catalog.getFile(set.id, `${base}/del/d${i}.txt`)!.nodeUid!;
      const uids = [1, 2, 3, 4].map(uid);
      for (let i = 1; i <= 4; i++) fs.rmSync(path.join(src, `del/d${i}.txt`));
      await d.rename(uids[3], 'd4-renamed-by-someone.txt'); // another client, before the run
      const r0 = await requests();
      const r2 = await runSet(d, spec);
      const req = (await requests()) - r0;
      check(r2.deletedCount === 3, `3 trashed (got ${r2.deletedCount}: ${r2.message})`);
      const m = await d.getNodes!(uids);
      check([0, 1, 2].every((i) => m.get(uids[i])?.trashed === true), 'd1-d3 are in the trash');
      check(m.get(uids[3]) && !m.get(uids[3])!.trashed, 'the renamed d4 is not trashed');
      return `3 trashed, renamed one kept; run 2 made ${req} request(s)`;
    });

    await step('3b a rename between the read and the trash is caught by the re-read (window 3 s)', async () => {
      const src = path.join(LOCAL_ROOT, 'perf-check-window');
      fs.rmSync(src, { recursive: true, force: true });
      for (let i = 1; i <= 3; i++) writeLocal(src, `w/w${i}.txt`, `w${i}`);
      for (let i = 0; i < 12; i++) writeLocal(src, `keep/k${i}.txt`, `k${i}`);
      const set = backupSets.create({ name: 'perf-check-window', sourcePaths: [src], targetPath: `/${FOLDER}`, mode: 'mirror' });
      check((await runSet(d, specFor(set))).ok, 'run 1 ok');
      const spec = specFor(backupSets.get(set.id)!);
      const base = relBaseFor(spec.subfolder, src);
      const uids = [1, 2, 3].map((i) => catalog.getFile(set.id, `${base}/w/w${i}.txt`)!.nodeUid!);
      for (let i = 1; i <= 3; i++) fs.rmSync(path.join(src, `w/w${i}.txt`));
      const orig = d.getNodes!.bind(d);
      let renamed = false;
      d.getNodes = async (u: string[]) => {
        const res = await orig(u);
        if (!renamed && u.includes(uids[2])) {
          renamed = true;
          await d.rename(uids[2], 'w3-renamed-in-between.txt');
          await sleep(3100); // the read is now older than the window: the engine must read again
        }
        return res;
      };
      process.env.PDB_IDENTITY_WINDOW_MS = '3000'; // long enough for the re-read itself to finish inside it
      try {
        const r2 = await runSet(d, spec);
        check(renamed, 'the rename happened between the read and the trash');
        check(r2.deletedCount === 2, `2 trashed (got ${r2.deletedCount})`);
      } finally {
        d.getNodes = orig;
        delete process.env.PDB_IDENTITY_WINDOW_MS;
      }
      const m = await d.getNodes!(uids);
      check(m.get(uids[2]) && !m.get(uids[2])!.trashed, 'w3 (renamed in between) is not trashed');
      return 'the re-read caught the rename; 2 trashed, 1 kept';
    });

    // (4) The offline wait, through the app's HTTP client against a closed local port only.
    await step('4 offline wait (local, no network): bounded, abortable, resumes', async () => {
      const port = await new Promise<number>((res) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => res(p));
        });
      });
      const creds = { uid: 'local-check', accessToken: 'local-check', refreshToken: 'local-check', isLoggedIn: () => true, on: () => {} };
      const noop = () => {};
      const client = sdkHttpClient(new ApiClient({ baseUrl: `http://127.0.0.1:${port}`, appVersion: 'external-drive-check@1.0.0', credentials: creds, logger: { debug: noop, info: noop, warn: noop, error: noop } } as never), creds as never);
      // As inside a backup run (only runs wait for the network).
      const req = (signal?: AbortSignal) => networkWait.run({}, () => client.fetchJson({ url: `http://127.0.0.1:${port}/drive/x`, method: 'GET', headers: new Headers({ 'x-pm-drive-sdk-version': 'js@0.25.0' }), timeoutMs: 5000, signal }));
      process.env.PDB_OFFLINE_RETRY_MS = '100';
      try {
        process.env.PDB_OFFLINE_WAIT_MINUTES = '0.02'; // 1.2 s
        let t0 = Date.now();
        const e1 = await req().catch((e) => e);
        const waited = Date.now() - t0;
        check(e1?.name === 'NetworkError' && /unreachable/.test(e1.message), `gives up with a clear error (${errMsg(e1)})`);
        check(waited >= 1200 && waited < 5000, `after the bound (${waited} ms)`);
        process.env.PDB_OFFLINE_WAIT_MINUTES = '5';
        const ctrl = new AbortController();
        const p = req(ctrl.signal).catch((e) => e);
        await sleep(300);
        t0 = Date.now();
        ctrl.abort();
        const e2 = await p;
        check(e2?.name === 'AbortError' && Date.now() - t0 < 200, 'an abort ends the wait at once');
        const back = req();
        await sleep(500);
        const srv = http.createServer((_q, s) => s.writeHead(200, { 'content-type': 'application/json' }).end('{"Code":1000}'));
        await new Promise<void>((r) => srv.listen(port, '127.0.0.1', () => r()));
        try {
          check((await back).status === 200, 'the waiting request completes once the host answers');
        } finally {
          srv.closeAllConnections();
          srv.close();
        }
      } finally {
        delete process.env.PDB_OFFLINE_RETRY_MS;
        delete process.env.PDB_OFFLINE_WAIT_MINUTES;
      }
      return 'bounded wait, immediate abort, resumes when reachable';
    });
  } finally {
    if (scratch) {
      try {
        await removeNode(d, scratch.uid);
        out({ cleanup: 'scratch folder removed' });
      } catch (e) {
        out({ cleanup: 'FAILED — remove the folder by hand', folder: FOLDER, error: errMsg(e) });
        process.exitCode = 1;
      }
    }
    fs.rmSync(work, { recursive: true, force: true });
    for (const s of ['perf-check-backup', 'perf-check-mirror', 'perf-check-window']) fs.rmSync(path.join(LOCAL_ROOT, s), { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.pass).length;
  out({ summary: `${results.length - failed} passed, ${failed} failed` });
  if (failed) process.exitCode = 1;
}

main()
  .catch((e) => {
    out({ error: errMsg(e) });
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(), 500).unref());
