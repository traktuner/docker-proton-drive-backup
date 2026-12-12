import { describe, it, expect, beforeEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { setRuntimeForTests } from './drive';
import { DriveError, type CheckNode, type ExpectedNode, type ProtonRuntime, type VerifyTreeResult } from './proton/types';
import { backupSets, getDb, meta } from './db';
import { catalog } from './catalog';
import { claimBackupSet, releaseBackupSet } from './backup-lock';
import {
  expectedTree,
  expectedFolder,
  startCheck,
  lastCheck,
  checkProgress,
  checkView,
  checkEstimate,
  cancelCheck,
  suspendChecks,
  resumeChecks,
  forgetCheck,
  describeCounts,
  setCheckClockForTests,
  checkWorkerForTests,
  NODE_PARALLEL,
} from './drive-check';
import { GET } from '@/app/api/backup-sets/[id]/drive-check/route';

/* ---------- a fake Drive tree behind runtime.openCheck ---------- */

interface TNode {
  uid: string;
  name: string | null;
  folder: boolean;
  children?: TNode[];
  sha1?: string;
  size?: number;
}

let tree: TNode;
let byUid: Map<string, TNode>;
/** Extra findings per node uid (what the SDK would report). */
let script: Record<string, VerifyTreeResult[]> = {};
let verifies: string[] = [];
let content: unknown = null;
let active = 0;
let mostActive = 0;
/** While set, verify waits on it (the check is "in flight"). */
let hold: Promise<void> | null = null;
let stats = { total: 0, byStatus: {} as Record<string, number> };
let session = true;
let onVerify: ((uid: string) => void) | null = null;

const index = (n: TNode) => {
  byUid.set(n.uid, n);
  n.children?.forEach(index);
};

function fakeSession(o: { content: unknown; signal?: AbortSignal }) {
  content = o.content;
  const view = (n: TNode): CheckNode => ({
    uid: n.uid,
    name: n.name,
    folder: n.folder,
  });
  return {
    async node(uid: string) {
      stats.total++;
      const n = byUid.get(uid);
      if (!n) throw new DriveError('NOT_FOUND', 'gone');
      return view(n);
    },
    async children(f: CheckNode) {
      stats.total++;
      return (byUid.get(f.uid)!.children ?? []).map(view);
    },
    async compare(f: CheckNode, kids: CheckNode[], exp: ExpectedNode) {
      const out: VerifyTreeResult[] = [];
      const names = kids.map((k) => k.name);
      for (const e of exp.children ?? [])
        if (!names.includes(e.name))
          out.push({
            type: 'expected_structure_missing_node',
            name: e.name,
            parentUid: f.uid,
          });
      for (const k of kids)
        if (!(exp.children ?? []).some((e) => e.name === k.name))
          out.push({
            type: 'expected_structure_unexpected_node',
            name: k.name ?? undefined,
            nodeUid: k.uid,
          });
      return out;
    },
    async verify(c: CheckNode, exp?: ExpectedNode) {
      active++;
      mostActive = Math.max(mostActive, active);
      try {
        stats.total += 3;
        verifies.push(c.uid);
        onVerify?.(c.uid);
        if (hold) await hold;
        await new Promise((r) => setTimeout(r, 1));
        const n = byUid.get(c.uid) ?? {
          uid: c.uid,
          name: c.name,
          folder: c.folder,
        };
        const out: VerifyTreeResult[] = [...(script[c.uid] ?? [])];
        if (exp && !n.folder && ((exp.expectedSha1 && exp.expectedSha1 !== n.sha1) || (exp.expectedSizeInBytes != null && exp.expectedSizeInBytes !== n.size)))
          out.push({
            type: 'expected_structure_integrity_error',
            name: n.name ?? undefined,
            nodeUid: n.uid,
          });
        return out;
      } finally {
        active--;
      }
    },
    release() {},
    dispose() {},
  };
}

const rt = {
  versions: {
    app: 't',
    appVersionHeader: 't',
    sdk: 't',
    sdkTag: 't',
    sdkCommit: 't',
    crypto: 't',
  },
  drive: new FakeDrive(),
  hasSession: () => session,
  account: async () => null,
  login: {
    start: async () => ({ state: 'idle' }),
    status: () => ({ state: 'idle' }),
    cancel() {},
  },
  logout: async () => {},
  clearCaches: async () => {},
  startEvents: async () => {},
  pauseEvents: async () => {},
  cacheStats: () => ({ entities: 0, crypto: 0, events: false }),
  onFolderChanged() {},
  onSessionLost() {},
  notices: () => [],
  requestStats: () => ({
    total: stats.total,
    byEndpoint: {},
    byStatus: { ...stats.byStatus },
  }),
  openCheck: fakeSession,
  dispose: async () => {},
} as unknown as ProtonRuntime;

// The pause clock: sleeping advances a fake "now" (back-off without real waiting).
let now = 1_000_000;
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  await suspendChecks(1000);
  getDb().exec('DELETE FROM backup_sets; DELETE FROM backup_catalog; DELETE FROM drive_parts; DELETE FROM app_meta; DELETE FROM drive_check_folders;');
  setRuntimeForTests(rt);
  script = {};
  verifies = [];
  content = null;
  active = mostActive = 0;
  hold = null;
  stats = { total: 0, byStatus: {} };
  session = true;
  onVerify = null;
  now = 1_000_000;
  setCheckClockForTests({
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      await tick();
    },
  });
});

/** Catalog and Drive: Chk/{top.bin, docs/a.txt, docs/b.txt, photos/p0..p{n-1}.jpg}. */
function makeSet(photos = 6) {
  const s = backupSets.create({
    name: 'Chk',
    sourcePaths: ['/x'],
    targetPath: '/',
    mode: 'backup',
  });
  backupSets.setFolderUid(s.id, 'root');
  const t = Date.now();
  catalog.upsertDir(s.id, 'Chk', t);
  catalog.upsertDir(s.id, 'Chk/docs', t, 'docs');
  catalog.upsertFile(s.id, 'Chk/docs/a.txt', 5, t, 'a'.repeat(40), t, 'a');
  catalog.upsertFile(s.id, 'Chk/docs/b.txt', 6, t, 'b'.repeat(40), t, 'b');
  catalog.upsertFile(s.id, 'Chk/top.bin', 9, t, null, t, 'top');
  catalog.upsertDir(s.id, 'Chk/photos', t, 'photos');
  const pics: TNode[] = [];
  for (let i = 0; i < photos; i++) {
    catalog.upsertFile(s.id, `Chk/photos/p${i}.jpg`, 100 + i, t, `${i}`.padStart(40, 'c'), t, `p${i}`);
    pics.push({
      uid: `p${i}`,
      name: `p${i}.jpg`,
      folder: false,
      size: 100 + i,
      sha1: `${i}`.padStart(40, 'c'),
    });
  }
  tree = {
    uid: 'root',
    name: 'Chk',
    folder: true,
    children: [
      { uid: 'top', name: 'top.bin', folder: false, size: 9 },
      {
        uid: 'docs',
        name: 'docs',
        folder: true,
        children: [
          {
            uid: 'a',
            name: 'a.txt',
            folder: false,
            size: 5,
            sha1: 'a'.repeat(40),
          },
          {
            uid: 'b',
            name: 'b.txt',
            folder: false,
            size: 6,
            sha1: 'b'.repeat(40),
          },
        ],
      },
      { uid: 'photos', name: 'photos', folder: true, children: pics },
    ],
  };
  byUid = new Map();
  index(tree);
  return backupSets.get(s.id)!;
}

const nodesIn = (n: TNode): number => 1 + (n.children ?? []).reduce((a, c) => a + nodesIn(c), 0);
const until = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 2));
  expect(f()).toBe(true);
};
const finished = async () => {
  await checkWorkerForTests();
  await until(() => !checkProgress());
};

describe('Check on Drive: what the catalog expects', () => {
  it('builds the expected tree (name, size, SHA-1) and one folder with its direct children', () => {
    const s = makeSet(1);
    const sorted = (n: ExpectedNode): ExpectedNode =>
      n.children
        ? {
            ...n,
            children: n.children.map(sorted).sort((a, b) => (a.name < b.name ? -1 : 1)),
          }
        : n;
    expect(sorted(expectedTree(s.id, 'Chk'))).toEqual({
      name: 'Chk',
      children: [
        {
          name: 'docs',
          children: [
            {
              name: 'a.txt',
              expectedSha1: 'a'.repeat(40),
              expectedSizeInBytes: 5,
            },
            {
              name: 'b.txt',
              expectedSha1: 'b'.repeat(40),
              expectedSizeInBytes: 6,
            },
          ],
        },
        {
          name: 'photos',
          children: [
            {
              name: 'p0.jpg',
              expectedSha1: '0'.padStart(40, 'c'),
              expectedSizeInBytes: 100,
            },
          ],
        },
        { name: 'top.bin', expectedSizeInBytes: 9 },
      ],
    });
    // A folder without its own row is still a folder of its parent (from its files).
    catalog.upsertFile(s.id, 'Chk/implicit/deep/z.txt', 1, Date.now(), null, Date.now(), 'z');
    const root = expectedFolder(s.id, 'Chk', '');
    expect(root.children!.map((c) => c.name).sort()).toEqual(['docs', 'implicit', 'photos', 'top.bin']);
    expect(root.children!.find((c) => c.name === 'implicit')).toEqual({
      name: 'implicit',
      children: [],
    });
    expect(expectedFolder(s.id, 'Chk', 'docs').children!.map((c) => c.name)).toEqual(['a.txt', 'b.txt']);
  });

  it('estimates the duration from the item count and the measured rate', () => {
    const s = makeSet(6);
    const e = checkEstimate(s.id)!;
    expect(e.items).toBe(12); // 11 catalog rows + the set's folder
    expect(e.quickSec).toBeGreaterThan(0);
    expect(e.fullSec).toBeGreaterThanOrEqual(e.quickSec);
    expect(e.confirmAbove).toBe(10_000);
  });
});

describe('Check on Drive: the background job', () => {
  it('walks every item, several at a time, and reports a clean set as ok', async () => {
    const s = makeSet(20);
    expect(startCheck(s.id, 'quick')).toEqual({ ok: true });
    await finished();
    expect(content).toBe('peakOnly');
    const r = lastCheck(s.id)!;
    expect(r).toMatchObject({
      ok: true,
      counts: {},
      checkedNodes: nodesIn(tree),
      total: nodesIn(tree),
    });
    expect(new Set(verifies).size).toBe(nodesIn(tree));
    expect(verifies.length).toBe(nodesIn(tree)); // each item once
    expect(mostActive).toBeGreaterThan(1);
    expect(mostActive).toBeLessThanOrEqual(NODE_PARALLEL);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM drive_check_folders').get()).toEqual({ n: 0 });
  });

  it('counts findings in plain words, with paths, and the result is not ok', async () => {
    const s = makeSet(2);
    byUid.get('b')!.sha1 = 'f'.repeat(40); // differs from the record
    tree.children = tree.children!.filter((c) => c.uid !== 'top'); // missing on Drive
    tree.children.push({
      uid: 'later',
      name: 'later-excluded.tmp',
      folder: false,
    }); // not in the record
    byUid = new Map();
    index(tree);
    script = {
      p1: [{ type: 'degraded_node', name: 'p1.jpg' }, { type: 'metric' }],
    };
    startCheck(s.id, 'full');
    await finished();
    expect(content).toBe(true);
    const r = lastCheck(s.id)!;
    expect(r.ok).toBe(false);
    expect(r.counts).toEqual({ differ: 1, missing: 1, decrypt: 1, extra: 1 });
    expect(r.messages).toEqual([
      '1 file differs from the backup record.',
      '1 item of the backup record is missing on Drive.',
      '1 item cannot be decrypted.',
      '1 item on Drive is not in the backup record (for example files excluded later). This is not an error.',
    ]);
    expect(r.samples).toMatchObject({
      differ: ['docs/b.txt'],
      missing: ['top.bin'],
      decrypt: ['photos/p1.jpg'],
    });
  });

  it('ignores structure findings inside folders split into "· part N"', async () => {
    const s = makeSet(2);
    catalog.addPart(s.id, 'Chk/docs', 2, 'part2');
    // b.txt lives in "docs · part 2" on Drive.
    const docs = byUid.get('docs')!;
    docs.children = docs.children!.filter((c) => c.uid !== 'b');
    tree.children!.push({
      uid: 'part2',
      name: 'docs · part 2',
      folder: true,
      children: [{ uid: 'b', name: 'b.txt', folder: false, size: 6 }],
    });
    byUid = new Map();
    index(tree);
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
  });

  it('reattach: progress (n of N, rate, ETA) is on the server and in the set list, whoever asks', async () => {
    const s = makeSet(30);
    let open!: () => void;
    let seen = 0;
    onVerify = () => {
      if (++seen === 12) {
        onVerify = null; // once
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => (checkProgress(s.id)?.checked ?? 0) >= 6 && !!hold);
    const p = checkProgress(s.id)!;
    expect(p).toMatchObject({
      setId: s.id,
      level: 'quick',
      total: nodesIn(tree),
      waiting: false,
      paused: null,
    });
    expect(p.checked).toBeLessThan(p.total);
    expect(checkView(s.id).progress?.checked).toBe(p.checked);
    // A second browser opening the dialog sees the same job.
    const res = await (
      await GET(new Request('http://x'), {
        params: Promise.resolve({ id: s.id }),
      })
    ).json();
    expect(res.progress).toMatchObject({
      setId: s.id,
      checked: p.checked,
      total: p.total,
    });
    expect(res.estimate.items).toBe(nodesIn(tree));
    hold = null;
    open();
    await finished();
    expect(lastCheck(s.id)?.ok).toBe(true);
  });

  it('Stop ends the check at once, keeps what it found, and says how far it got (never ok)', async () => {
    const s = makeSet(30);
    script = { p0: [{ type: 'degraded_node', name: 'p0.jpg' }] };
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p10') {
        onVerify = null; // once
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold);
    expect(cancelCheck(s.id)).toBe(true);
    hold = null;
    open();
    await finished();
    const before = verifies.length;
    const r = lastCheck(s.id)!;
    expect(r).toMatchObject({ ok: false, cancelled: true });
    expect(r.checkedNodes).toBeLessThan(nodesIn(tree));
    expect(r.messages[0]).toMatch(/^Stopped after \d+ of 36 items\. Nothing is known about the rest\.$/);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM drive_check_folders').get()).toEqual({ n: 0 });
    expect(meta.get(`driveCheckJob:${s.id}`)).toBeNull();
    await new Promise((x) => setTimeout(x, 20));
    expect(verifies.length).toBe(before); // nothing runs on
    expect(cancelCheck(s.id)).toBe(false);
  });

  it('restart: the check continues at its checkpoint, never counts twice, and is never reported ok while interrupted', async () => {
    const s = makeSet(80);
    // A previous, older result is ok; the interrupted check must not look like it.
    meta.set(
      `driveCheck:${s.id}`,
      JSON.stringify({
        level: 'quick',
        at: 1,
        ms: 1,
        requests: 1,
        checkedNodes: 1,
        counts: {},
        samples: {},
        messages: [],
        ok: true,
      }),
    );
    script = {
      p3: [{ type: 'degraded_node', name: 'p3.jpg' }],
      p70: [{ type: 'degraded_node', name: 'p70.jpg' }],
    };
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p50') {
        onVerify = null; // once
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold);
    // Container stop: the worker ends, the job and its checkpoints stay.
    const stopping = suspendChecks(2000);
    hold = null;
    open();
    await stopping;
    await checkWorkerForTests();
    const p = checkProgress(s.id)!;
    expect(p).toMatchObject({ waiting: true, paused: null });
    expect(p.checked).toBeGreaterThan(0);
    expect(p.checked).toBeLessThan(nodesIn(tree));
    expect(lastCheck(s.id)?.at).toBe(1); // no new result: nothing claims "ok"
    expect(checkView(s.id).progress?.waiting).toBe(true); // the row shows the interrupted check
    const done = new Set(verifies);
    const firstRun = verifies.length;
    // Next start: the scheduler continues it.
    expect(await resumeChecks()).toBe(true);
    await finished();
    const r = lastCheck(s.id)!;
    expect(r).toMatchObject({
      ok: false,
      resumed: 1,
      checkedNodes: nodesIn(tree),
      counts: { decrypt: 2 },
    });
    // Only nodes after the last checkpoint were checked again (in flight or not committed).
    const again = verifies.slice(firstRun).filter((u) => done.has(u));
    expect(again.length).toBeLessThanOrEqual(25 + NODE_PARALLEL);
    expect(new Set(verifies).size).toBe(nodesIn(tree));
  });

  it('a check left over from a previous process is shown as interrupted and continues on Start', async () => {
    const s = makeSet(4);
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p2') {
        onVerify = null; // once
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'full');
    await until(() => !!hold);
    const stopping = suspendChecks(2000);
    hold = null;
    open();
    await stopping;
    await checkWorkerForTests();
    // Another set cannot start while this one waits to continue.
    const other = backupSets.create({
      name: 'Other',
      sourcePaths: ['/y'],
      targetPath: '/',
      mode: 'add',
    });
    backupSets.setFolderUid(other.id, 'root');
    expect(startCheck(other.id, 'quick')).toMatchObject({
      ok: false,
      status: 409,
    });
    // Start on the same set continues it (at its level).
    expect(startCheck(s.id, 'quick')).toEqual({ ok: true, resumed: true });
    await finished();
    expect(lastCheck(s.id)).toMatchObject({
      ok: true,
      level: 'full',
      resumed: 1,
    });
  });

  it('a backup or restore of any set takes precedence: no new item starts until it ends', async () => {
    const s = makeSet(30);
    let busyAt = -1;
    onVerify = () => {
      if (verifies.length === 8 && busyAt < 0) {
        claimBackupSet('another-set');
        busyAt = verifies.length;
      }
    };
    startCheck(s.id, 'quick');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    const during = verifies.length;
    for (let i = 0; i < 20; i++) await tick();
    expect(verifies.length).toBeLessThanOrEqual(busyAt + NODE_PARALLEL); // only nodes already in flight
    expect(verifies.length).toBe(during);
    releaseBackupSet('another-set');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({
      ok: true,
      checkedNodes: nodesIn(tree),
    });
  });

  it('a 429 or 5xx from Proton pauses the check and drops it to one item at a time', async () => {
    const s = makeSet(40);
    let after = -1;
    onVerify = () => {
      if (verifies.length === 10) {
        stats.byStatus['429'] = 1;
        after = verifies.length;
      }
    };
    let paused = false;
    startCheck(s.id, 'quick');
    await until(() => {
      if (checkProgress(s.id)?.paused === 'proton') paused = true;
      return after > 0 && verifies.length > after + 10;
    });
    // From now on one at a time (within the slow window of the fake clock).
    mostActive = 0;
    await finished();
    expect(paused).toBe(true);
    expect(mostActive).toBe(1);
    expect(lastCheck(s.id)).toMatchObject({ ok: true });
  });

  it('a sign-out during the check keeps the job; it continues after the next sign-in', async () => {
    const s = makeSet(30);
    onVerify = (uid) => {
      if (uid === 'p10') {
        session = false;
        script = Object.fromEntries([...byUid.keys()].map((u) => [u, [{ type: 'sdk_error' }]]));
      }
    };
    startCheck(s.id, 'quick');
    await checkWorkerForTests();
    expect(checkProgress(s.id)).toMatchObject({ waiting: true });
    expect(lastCheck(s.id)).toBeNull();
    expect(await resumeChecks()).toBe(false); // still signed out
    session = true;
    script = {};
    onVerify = null;
    expect(await resumeChecks()).toBe(true);
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true, resumed: 1, counts: {} });
  });

  it('a folder Proton cannot list counts as unreachable; the result is not ok', async () => {
    const s = makeSet(2);
    byUid.delete('photos'); // listed by the root, gone when its turn comes
    startCheck(s.id, 'quick');
    await finished();
    const r = lastCheck(s.id)!;
    expect(r.ok).toBe(false);
    expect(r.counts.unreachable).toBe(1);
    expect(r.samples.unreachable).toEqual(['photos']);
  });

  it('one check at a time; a set that never ran has nothing to check; deleting a set drops its check', async () => {
    const s = makeSet(30);
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p5') {
        onVerify = null; // once
        hold = new Promise((r) => (open = r));
      }
    };
    expect(startCheck(s.id, 'quick').ok).toBe(true);
    expect(startCheck(s.id, 'quick')).toMatchObject({ ok: false, status: 409 });
    const fresh = backupSets.create({
      name: 'Fresh',
      sourcePaths: ['/y'],
      targetPath: '/',
      mode: 'add',
    });
    expect(startCheck(fresh.id, 'quick')).toMatchObject({
      ok: false,
      status: 409,
    });
    await until(() => !!hold);
    forgetCheck(s.id);
    hold = null;
    open();
    await finished();
    expect(lastCheck(s.id)).toBeNull();
    expect(meta.get(`driveCheckJob:${s.id}`)).toBeNull();
    expect(startCheck(fresh.id, 'quick')).toMatchObject({
      ok: false,
      status: 409,
      error: expect.stringMatching(/Run the set once first/),
    });
  });

  it('describes every category', () => {
    expect(
      describeCounts({
        content: 2,
        signature: 1,
        metadata: 3,
        unreachable: 1,
        fatal: 1,
      }),
    ).toHaveLength(5);
  });
});
