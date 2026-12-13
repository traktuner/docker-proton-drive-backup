import { describe, it, expect, beforeEach } from 'vitest';
import { FakeDrive } from '../../test/fake-drive';
import { setRuntimeForTests } from './drive';
import { DriveError, type CheckEvent, type CheckNode, type ExpectedNode, type ProtonRuntime, type VerifyTreeResult } from './proton/types';
import { backupSets, getDb, meta } from './db';
import { catalog } from './catalog';
import { archiveSets } from './archive/sets';
import { claimBackupSet, releaseBackupSet, holdForeground } from './backup-lock';
import {
  expectedTree,
  expectedFolder,
  compareFolder,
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
  CHANGED_MESSAGE,
  inboxPeakForTests,
} from './drive-check';
import { GET, POST } from '@/app/api/backup-sets/[id]/drive-check/route';
import { createEventFeed } from './proton/event-feed';

/* ---------- a fake Drive tree behind runtime.openCheck ---------- */

interface TNode {
  uid: string;
  name: string | null;
  folder: boolean;
  children?: TNode[];
  sha1?: string;
  size?: number;
  trashed?: boolean;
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
/** verify of these uids waits until the promise resolves. */
let waitFor: Record<string, Promise<void>> = {};
/** verify of these uids throws (an SDK bug, not a finding). */
let throwsOn = new Set<string>();
/** Pause reasons the check slept in (recorded by the fake clock). */
let pausesSeen = new Set<string>();
/** Fake timers fire this much late (real timers do). */
let lateMs = 0;
/** Folder listings (children calls). */
let listings = 0;
/** A listing of these folder uids answers what Drive had when it was asked, but only once the promise resolves. */
let listWait: Record<string, Promise<void>> = {};
/** A listing of these folder uids starts (reads Drive) only once the promise resolves. */
let listGate: Record<string, Promise<void>> = {};

/** Child uid -> parent uid, as Drive keeps it (index() sets it). */
let parentOf = new Map<string, string>();
const index = (n: TNode) => {
  byUid.set(n.uid, n);
  for (const c of n.children ?? []) parentOf.set(c.uid, n.uid);
  n.children?.forEach(index);
};

/** Nodes the walk holds, counted like the runtime does (each node()/children() result is released once). */
let held = new Map<string, number>();
/** Calls that fail like an outage (no HTTP status) while > 0. */
let outage = 0;

/**
 * Drive's change feed of the fake volume: event i has id String(i + 1); a cursor is the id of
 * the last event read ("0": none). `forget` makes cursors up to it unknown (the server forgot
 * them), `failRead` makes reads fail with that error, `onRead` runs before each read.
 */
let feed: { log: CheckEvent[]; forget: number; failRead: DriveError | null; reads: number; onRead: (() => void) | null } = {
  log: [],
  forget: 0,
  failRead: null,
  reads: 0,
  onRead: null,
};
/** A change on the fake Drive that only the change feed tells (made outside the app). */
const emit = (e: { uid: string; parentUid?: string; trashed?: boolean; deleted?: boolean } | { kind: 'gap' }) => {
  const id = String(feed.log.length + 1);
  feed.log.push('kind' in e ? { kind: 'gap', id } : { kind: 'node', id, ...e });
};

function fakeSession(o: { content: unknown; signal?: AbortSignal }) {
  content = o.content;
  held = new Map();
  const view = (n: TNode): CheckNode => {
    held.set(n.uid, (held.get(n.uid) ?? 0) + 1);
    return { uid: n.uid, name: n.name, folder: n.folder, trashed: !!n.trashed, parentUid: parentOf.get(n.uid) ?? null, scope: 'vol' };
  };
  const need = (c: CheckNode) => {
    if (!held.get(c.uid)) throw new Error('check node no longer held');
  };
  const down = () => {
    if (outage > 0) {
      outage--;
      throw new DriveError('NETWORK', 'fetch failed');
    }
  };
  return {
    async node(uid: string) {
      stats.total++;
      down();
      const n = byUid.get(uid);
      if (!n) throw new DriveError('NOT_FOUND', 'gone');
      return view(n);
    },
    async children(f: CheckNode) {
      stats.total++;
      listings++;
      need(f);
      down();
      if (f.uid in listGate) await listGate[f.uid];
      const kids = (byUid.get(f.uid)?.children ?? []).map(view);
      if (f.uid in listWait) {
        const w = listWait[f.uid];
        delete listWait[f.uid];
        await w;
      }
      return kids;
    },
    async verify(c: CheckNode, exp?: ExpectedNode) {
      active++;
      mostActive = Math.max(mostActive, active);
      try {
        need(c);
        stats.total += 3;
        verifies.push(c.uid);
        if (outage > 0) {
          outage--;
          return [{ type: 'sdk_error', name: c.name ?? undefined, nodeUid: c.uid }];
        }
        onVerify?.(c.uid);
        if (hold) await hold;
        // A held item gives way when the check is aborted (as an SDK download does), so a failed test leaves nothing running.
        if (c.uid in waitFor) await Promise.race([waitFor[c.uid], new Promise((r) => o.signal?.addEventListener('abort', r, { once: true }))]);
        if (throwsOn.has(c.uid)) throw new TypeError("Cannot read properties of undefined (reading 'x')");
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
    release(list: CheckNode[]) {
      for (const c of list) {
        const n = (held.get(c.uid) ?? 0) - 1;
        if (n < 0) throw new Error(`released twice: ${c.uid}`);
        if (n) held.set(c.uid, n);
        else held.delete(c.uid);
      }
    },
    dispose() {},
  };
}

/** The fake volume's change feed, behind the app's event feed (as the runtime reads it). */
const feedDown = () => {
  if (outage > 0) {
    outage--;
    throw new DriveError('NETWORK', 'fetch failed');
  }
};
const appFeed = createEventFeed({
  async latest(scope: string) {
    if (scope !== 'vol') throw new DriveError('NOT_FOUND', 'no such volume');
    feedDown();
    return String(feed.log.length);
  },
  async *read(scope: string, cursor: string) {
    feed.reads++;
    feed.onRead?.();
    feedDown();
    if (feed.failRead) throw feed.failRead;
    const from = Number(cursor);
    if (scope !== 'vol' || !Number.isInteger(from) || from < feed.forget || from > feed.log.length) throw new DriveError('NOT_FOUND', 'unknown event');
    for (let i = from; i < feed.log.length; i++) yield feed.log[i];
  },
});

const rt = {
  events: appFeed,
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

/** A run of a set (its claim); released after each test, also a failed one. */
let runs: string[] = [];
const claimRun = (id: string) => {
  runs.push(id);
  return claimBackupSet(id);
};

beforeEach(async () => {
  await suspendChecks(1000);
  releaseBackupSet('another-set');
  for (const id of runs.splice(0)) releaseBackupSet(id);
  getDb().exec('DELETE FROM backup_sets; DELETE FROM backup_catalog; DELETE FROM drive_parts; DELETE FROM app_meta; DELETE FROM drive_check_folders; DELETE FROM drive_check_nodes;');
  setRuntimeForTests(rt);
  script = {};
  verifies = [];
  content = null;
  active = mostActive = 0;
  hold = null;
  stats = { total: 0, byStatus: {} };
  session = true;
  onVerify = null;
  outage = 0;
  waitFor = {};
  throwsOn = new Set();
  pausesSeen = new Set();
  lateMs = 0;
  listings = 0;
  listWait = {};
  listGate = {};
  parentOf = new Map();
  feed = { log: [], forget: 0, failRead: null, reads: 0, onRead: null };
  appFeed.reset();
  for (const a of archiveSets.all()) archiveSets.delete(a.id);
  now = 1_000_000;
  clock();
});

/** The fake pause clock; `pollMs`: how often the walk reads the change feed (default: not during a test's walk). */
function clock(pollMs?: number) {
  setCheckClockForTests({
    now: () => now,
    sleep: async (ms) => {
      const p = checkProgress()?.paused;
      if (p) pausesSeen.add(p);
      now += ms + lateMs;
      await new Promise((r) => setImmediate(r));
    },
    pollMs,
  });
}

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

  it('one folder: only direct children, no prefix look-alikes, implicit folders once', () => {
    const s = makeSet(1);
    const t = Date.now();
    catalog.upsertFile(s.id, 'Chk/docs2/x.txt', 1, t, null, t, 'x');
    catalog.upsertFile(s.id, 'Chk/docs/deep/y.txt', 1, t, null, t, 'y');
    catalog.upsertFile(s.id, 'Chk/docs/deep/z.txt', 1, t, null, t, 'z');
    expect(
      expectedFolder(s.id, 'Chk', 'docs')
        .children!.map((c) => c.name)
        .sort(),
    ).toEqual(['a.txt', 'b.txt', 'deep']);
    expect(expectedFolder(s.id, 'Chk', 'docs2').children!.map((c) => c.name)).toEqual(['x.txt']);
    expect(
      expectedFolder(s.id, 'Chk', 'docs/deep')
        .children!.map((c) => c.name)
        .sort(),
    ).toEqual(['y.txt', 'z.txt']);
  });

  it('folder names with emoji (characters beyond UTF-16 single units) keep their children whole', () => {
    const s = makeSet(1);
    const t = Date.now();
    catalog.upsertDir(s.id, 'Chk/Urlaub 🌴', t, 'u');
    catalog.upsertFile(s.id, 'Chk/Urlaub 🌴/strand.jpg', 5, t, 'a'.repeat(40), t, 'f1');
    catalog.upsertFile(s.id, 'Chk/Urlaub 🌴/tag1/x 😀.jpg', 5, t, null, t, 'f2');
    expect(
      expectedFolder(s.id, 'Chk', 'Urlaub 🌴')
        .children!.map((c) => c.name)
        .sort(),
    ).toEqual(['strand.jpg', 'tag1']);
    expect(expectedFolder(s.id, 'Chk', 'Urlaub 🌴/tag1').children!.map((c) => c.name)).toEqual(['x 😀.jpg']);
  });

  it('compares a folder with the record: missing, not in the record, undecryptable names', () => {
    const exp: ExpectedNode = { name: 'f', children: [{ name: 'a' }, { name: 'b' }, { name: 'c', children: [] }] };
    const kids: CheckNode[] = [
      { uid: 'ua', name: 'a', folder: false },
      { uid: 'ux', name: 'x', folder: false },
      { uid: 'un', name: null, folder: false },
      { uid: 'uc', name: 'c', folder: true },
    ];
    expect(compareFolder('f1', kids, exp)).toEqual([
      expect.objectContaining({ type: 'expected_structure_missing_node', name: 'b' }),
      expect.objectContaining({ type: 'expected_structure_unexpected_node', name: 'x', nodeUid: 'ux' }),
      expect.objectContaining({ type: 'expected_structure_unexpected_node', nodeUid: 'un' }),
    ]);
  });

  it('estimates the duration from the item count and the measured rate', () => {
    const s = makeSet(6);
    const e = checkEstimate(s.id)!;
    expect(e.items).toBe(12); // 11 catalog rows + the set's folder
    expect(e.quickSec).toBeGreaterThan(0);
    expect(e.fullSec).toBeGreaterThanOrEqual(e.quickSec);
    expect(e.confirmAbove).toBe(10_000);
  });

  it('a quick check counts the first block (up to 4 MiB) of every file it downloads: small files whole, big ones 4 MiB', () => {
    const s = makeSet(6);
    const small = checkEstimate(s.id)!;
    expect(small.quickBytes).toBe(small.bytes); // every file is below 4 MiB: a quick check downloads all of it
    const t = Date.now();
    catalog.upsertFile(s.id, 'Chk/big.mkv', 10 * 1024 * 1024 * 1024, t, null, t, 'big');
    getDb().prepare("DELETE FROM app_meta WHERE key = 'driveCheckRate'").run();
    const e = checkEstimate(s.id, true)!;
    expect(e.quickBytes).toBe(small.bytes + 4 * 1024 * 1024);
    // The time follows the bytes too (default 4 MB/s): 4 MiB more is about a second more, not the 2,500 s of the whole file.
    expect(e.quickSec - small.quickSec).toBeLessThan(5);
    expect(e.fullSec - small.fullSec).toBeGreaterThan(2_000);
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

  it('a folder split into "· part N" is compared with the record as one folder (its parts together)', async () => {
    const s = makeSet(2);
    catalog.addPart(s.id, 'Chk/docs', 2, 'part2');
    // b.txt lives in "docs · part 2" on Drive.
    const docs = byUid.get('docs')!;
    docs.children = docs.children!.filter((c) => c.uid !== 'b');
    tree.children!.push({
      uid: 'part2',
      name: 'docs · part 2',
      folder: true,
      children: [{ uid: 'b', name: 'b.txt', folder: false, size: 6, sha1: 'b'.repeat(40) }],
    });
    byUid = new Map();
    index(tree);
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
    expect(verifies.filter((u) => u === 'b')).toHaveLength(1);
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
    startCheck(s.id, 'quick');
    await until(() => after > 0 && verifies.length > after + 10);
    // From now on one at a time (within the slow window of the fake clock).
    mostActive = 0;
    await finished();
    expect(pausesSeen).toContain('proton');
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

  it('a subfolder that finishes before its parent checks it stays usable; every node is let go', async () => {
    const s = makeSet(3);
    // The root checks "photos" (its child) only after the photos folder itself is through.
    let open!: () => void;
    waitFor = { photos: new Promise<void>((r) => (open = r)) };
    startCheck(s.id, 'quick');
    await until(() => !!getDb().prepare("SELECT 1 FROM drive_check_folders WHERE rel = 'photos' AND state = 'done'").get());
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {}, checkedNodes: nodesIn(tree) });
    expect([...held.entries()]).toEqual([]); // nothing held after the walk
  });

  it('a resumed check with a half-done parent and a pending subfolder ends ok', async () => {
    const s = makeSet(40);
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p20') {
        onVerify = null;
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold);
    const stopping = suspendChecks(2000);
    hold = null;
    open();
    await stopping;
    await checkWorkerForTests();
    expect(await resumeChecks()).toBe(true);
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {}, resumed: 1, checkedNodes: nodesIn(tree) });
    expect([...held.entries()]).toEqual([]);
  });

  it('never ok when its progress is gone; a stopped check is not continued by a later resume', async () => {
    const s = makeSet(30);
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p5') {
        onVerify = null;
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold);
    getDb().prepare('DELETE FROM drive_check_folders WHERE set_id = ?').run(s.id); // lost
    hold = null;
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringMatching(/lost track/) });
    expect(meta.get(`driveCheckJob:${s.id}`)).toBeNull();

    // Interrupted, then stopped while the scheduler's resume waits for the runtime.
    onVerify = (uid) => {
      if (uid === 'p5') {
        onVerify = null;
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold);
    const stopping = suspendChecks(2000);
    hold = null;
    open();
    await stopping;
    await checkWorkerForTests();
    const resuming = resumeChecks();
    expect(cancelCheck(s.id)).toBe(true);
    expect(await resuming).toBe(false);
    expect(checkProgress()).toBeNull();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, cancelled: true });
    expect(meta.get(`driveCheckJob:${s.id}`)).toBeNull();
  });

  it('after the slow phase that follows a 429 it runs several items at a time again', async () => {
    const s = makeSet(60);
    let phase = 0;
    onVerify = () => {
      if (phase === 0 && verifies.length === 10) {
        phase = 1;
        stats.byStatus['503'] = 1;
      } else if (phase === 1 && verifies.length === 25) {
        phase = 2;
        expect(mostActive).toBeGreaterThan(1); // before the 503
        mostActive = 0;
        now += 60 * 60_000; // the slow window is over
      }
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(phase).toBe(2);
    expect(mostActive).toBeGreaterThan(1);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, checkedNodes: nodesIn(tree) });
  });

  it('errors from before the check do not slow it down', async () => {
    const s = makeSet(20);
    stats.byStatus['429'] = 7;
    startCheck(s.id, 'quick');
    await finished();
    expect(pausesSeen.size).toBe(0);
    expect(mostActive).toBeGreaterThan(1);
  });

  it('while Proton is unreachable the check waits instead of reporting findings', async () => {
    const s = makeSet(30);
    onVerify = (uid) => {
      if (uid === 'p1') {
        onVerify = null;
        outage = 30; // verifies, listings and the reachability probes fail for a while
      }
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(outage).toBe(0);
    expect(pausesSeen).toContain('proton');
    expect(lastCheck(s.id)).toMatchObject({ ok: true, checkedNodes: nodesIn(tree) });
    expect(lastCheck(s.id)!.samples).toEqual({});
    expect(lastCheck(s.id)!.counts).toEqual({});
  });

  it('a listing that fails for a while (outage) is retried, the folder is not written off', async () => {
    const s = makeSet(5);
    outage = 12; // the first calls (the set's folder, its listing) fail
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {}, checkedNodes: nodesIn(tree) });
  });

  it('after a backup pause the folders in work are listed again (new and removed files)', async () => {
    const s = makeSet(40);
    onVerify = (uid) => {
      if (uid === 'p12') {
        onVerify = null;
        claimRun(s.id);
      }
    };
    startCheck(s.id, 'quick');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    await until(() => active === 0);
    // The backup added pz.jpg and removed p7.jpg (both after the checkpoint: p0, p1, p10 … p39, p4 … p9).
    expect(verifies).not.toContain('p7');
    const photos = byUid.get('photos')!;
    photos.children = photos.children!.filter((c) => c.uid !== 'p7');
    photos.children.push({ uid: 'pz', name: 'pz.jpg', folder: false, size: 1, sha1: 'e'.repeat(40) });
    byUid.delete('p7');
    byUid.set('pz', photos.children.at(-1)!);
    const t = Date.now();
    getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel = 'Chk/photos/p7.jpg'").run(s.id);
    catalog.upsertFile(s.id, 'Chk/photos/pz.jpg', 1, t, 'e'.repeat(40), t, 'pz');
    releaseBackupSet(s.id);
    await finished();
    expect(verifies).toContain('pz');
    expect(verifies).not.toContain('p7');
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
    expect([...held.entries()]).toEqual([]);
  });

  it('a folder a backup removed after the check listed it is not a finding; one still in the record is', async () => {
    const s = makeSet(20);
    const t = Date.now();
    // Two more folders; with three folders at a time they wait until docs or photos is through.
    for (const name of ['zold', 'zkept']) {
      catalog.upsertDir(s.id, `Chk/${name}`, t, name);
      catalog.upsertFile(s.id, `Chk/${name}/f.txt`, 1, t, null, t, `${name}-f`);
      const n: TNode = { uid: name, name, folder: true, children: [{ uid: `${name}-f`, name: 'f.txt', folder: false, size: 1 }] };
      tree.children!.push(n);
    }
    byUid = new Map();
    index(tree);
    onVerify = (uid) => {
      if (uid === 'docs') {
        onVerify = null; // the root's first child: its listing is committed, zold waits for a place
        claimRun(s.id);
      }
    };
    startCheck(s.id, 'quick');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    await until(() => active === 0);
    expect(getDb().prepare("SELECT state FROM drive_check_folders WHERE rel = 'zold'").get()).toEqual({ state: 'pending' });
    // The backup (a mirror) removed zold from Drive and from the record; zkept vanished from Drive only.
    tree.children = tree.children!.filter((c) => c.uid !== 'zold' && c.uid !== 'zkept');
    for (const u of ['zold', 'zold-f', 'zkept', 'zkept-f']) byUid.delete(u);
    getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel LIKE 'Chk/zold%'").run(s.id);
    releaseBackupSet(s.id);
    await finished();
    const r = lastCheck(s.id)!;
    expect(r.samples).toEqual({ unreachable: ['zkept'] });
    expect(r.counts).toEqual({ unreachable: 1 });
  });

  it('a set whose folder or target changes during the check ends with an error, not ok', async () => {
    const s = makeSet(30);
    onVerify = (uid) => {
      if (uid === 'p5') {
        onVerify = null;
        backupSets.setFolderUid(s.id, 'elsewhere');
      }
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringMatching(/changed during the check/) });
    expect(checkView(s.id).last).toMatchObject({ ok: false, failed: true });
  });

  it('a test restore or a download (no set lock) also pauses the check', async () => {
    const s = makeSet(30);
    let release: () => void = () => {};
    let held_ = false;
    onVerify = () => {
      if (verifies.length === 6 && !held_) ((held_ = true), (release = holdForeground()));
    };
    startCheck(s.id, 'quick');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    const during = verifies.length;
    for (let i = 0; i < 20; i++) await tick();
    expect(verifies.length).toBe(during);
    release();
    release(); // twice is harmless
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true });
  });

  it('an item whose check throws counts as a finding; the rest is still checked', async () => {
    const s = makeSet(10);
    throwsOn = new Set(['p4']);
    startCheck(s.id, 'quick');
    await finished();
    const r = lastCheck(s.id)!;
    expect(r).toMatchObject({ ok: false, checkedNodes: nodesIn(tree) });
    expect(r.counts.unreachable).toBe(1);
    expect(r.samples.unreachable).toEqual(['photos/p4.jpg']);
  });

  it('Start while signed out is refused (nothing waits silently)', async () => {
    const s = makeSet(2);
    session = false;
    const res = await POST(new Request('http://x/?level=quick', { method: 'POST' }), { params: Promise.resolve({ id: s.id }) });
    expect(res.status).toBe(409);
    expect(checkProgress()).toBeNull();
    session = true;
    const ok = await POST(new Request('http://x/?level=quick', { method: 'POST' }), { params: Promise.resolve({ id: s.id }) });
    expect(ok.status).toBe(200);
    await finished();
  });

  it('a set changed while its check waits (signed out) ends with an error after the resume, not ok', async () => {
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
    // What a target change does (PATCH): the record is cleared, the folder forgotten.
    catalog.clear(s.id);
    backupSets.setFolderUid(s.id, null as never);
    session = true;
    script = {};
    onVerify = null;
    expect(await resumeChecks()).toBe(true);
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringMatching(/changed during the check/) });
  });

  it('a backup that starts and ends while every item in work is in flight still makes the folder list again', async () => {
    const s = makeSet(40);
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p12') {
        onVerify = null;
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold && active === NODE_PARALLEL);
    expect(verifies).not.toContain('p7');
    claimRun(s.id); // a short run …
    const photos = byUid.get('photos')!;
    photos.children = photos.children!.filter((c) => c.uid !== 'p7');
    byUid.delete('p7');
    getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel = 'Chk/photos/p7.jpg'").run(s.id);
    releaseBackupSet(s.id); // … over before any item in work ends
    hold = null;
    open();
    await finished();
    expect(pausesSeen.has('backup')).toBe(false);
    expect(verifies).not.toContain('p7');
    expect(lastCheck(s.id)).toMatchObject({ ok: true });
    expect(lastCheck(s.id)!.counts).toEqual({});
  });

  it('a subfolder a backup adds to a folder already listed is walked too', async () => {
    const s = makeSet(30);
    onVerify = (uid) => {
      if (uid === 'p5') {
        onVerify = null;
        claimRun(s.id);
      }
    };
    startCheck(s.id, 'quick');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    await until(() => active === 0);
    const t = Date.now();
    const photos = byUid.get('photos')!;
    const sub: TNode = { uid: 'pnew', name: 'pnew', folder: true, children: [{ uid: 'pnew-f', name: 'f.jpg', folder: false, size: 1 }] };
    photos.children!.push(sub);
    index(sub);
    catalog.upsertDir(s.id, 'Chk/photos/pnew', t, 'pnew');
    catalog.upsertFile(s.id, 'Chk/photos/pnew/f.jpg', 1, t, null, t, 'pnew-f');
    releaseBackupSet(s.id);
    await finished();
    expect(verifies).toContain('pnew-f');
    expect(lastCheck(s.id)).toMatchObject({ ok: true });
  });

  it('Proton unreachable for good: an item is written off only after about 2 hours of waiting, also with late timers', async () => {
    const s = makeSet(3);
    lateMs = 1;
    outage = 1e9;
    const t0 = now;
    startCheck(s.id, 'quick');
    await finished();
    expect((now - t0) / 3600_000).toBeGreaterThan(1.9);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { unreachable: 1 } });
  });

  it('a folder that only fails itself (Proton answers) is written off without the long wait, and lets go of its node', async () => {
    const s = makeSet(3);
    const host = rt as unknown as { openCheck: typeof fakeSession };
    const orig = host.openCheck;
    host.openCheck = (o) => {
      const x = orig(o);
      const ch = x.children;
      x.children = async (f: CheckNode) => {
        if (f.uid === 'docs') throw new Error('unexpected SDK state');
        return ch(f);
      };
      return x;
    };
    const t0 = now;
    try {
      startCheck(s.id, 'quick');
      await finished();
    } finally {
      host.openCheck = orig;
    }
    expect((now - t0) / 60_000).toBeLessThan(5);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { unreachable: 1 }, samples: { unreachable: ['docs'] } });
    expect([...held.entries()]).toEqual([]);
  });

  it('Stop, then delete the set before the worker ends: nothing of the check stays', async () => {
    const s = makeSet(30);
    let open!: () => void;
    onVerify = (uid) => {
      if (uid === 'p10') {
        onVerify = null;
        hold = new Promise((r) => (open = r));
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold);
    cancelCheck(s.id);
    backupSets.delete(s.id);
    forgetCheck(s.id);
    hold = null;
    open();
    await checkWorkerForTests();
    await new Promise((x) => setTimeout(x, 20));
    expect(getDb().prepare("SELECT key FROM app_meta WHERE key LIKE 'driveCheck%'").all()).toEqual([]);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM drive_check_folders').get()).toEqual({ n: 0 });
  });

  it('Stop does not wait for an SDK call that hangs: the result is there within seconds', async () => {
    const s = makeSet(30);
    onVerify = (uid) => {
      if (uid === 'p10') {
        onVerify = null;
        hold = new Promise(() => {}); // never answers
      }
    };
    startCheck(s.id, 'quick');
    await until(() => !!hold);
    const t0 = Date.now();
    cancelCheck(s.id);
    await until(() => !checkProgress(), 8000);
    expect(Date.now() - t0).toBeLessThan(7000);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, cancelled: true });
    hold = null;
  }, 12_000);

  it('runs of unrelated sets, test restores and downloads pause the check but do not make it list again', async () => {
    const s = makeSet(30);
    const apart = backupSets.create({ name: 'Apart', sourcePaths: ['/w'], targetPath: '/Other', mode: 'add' });
    const sibling = backupSets.create({ name: 'Chk2', sourcePaths: ['/v'], targetPath: '/', mode: 'add' }); // "/Chk2" next to "/Chk"
    let n = 0;
    onVerify = () => {
      if (++n % 5 === 0 && n <= 30) {
        (claimRun(apart.id), releaseBackupSet(apart.id));
        (claimRun(sibling.id), releaseBackupSet(sibling.id));
        holdForeground()();
      }
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(listings).toBe(3); // the set's folder, docs, photos: once each
    expect(lastCheck(s.id)).toMatchObject({ ok: true, checkedNodes: nodesIn(tree) });
  });

  it('a run of a set nested in this set’s folder makes the folders in work list again', async () => {
    const s = makeSet(30);
    const nested = backupSets.create({ name: 'Inner', sourcePaths: ['/z'], targetPath: '/Chk', mode: 'add' });
    const apart = backupSets.create({ name: 'Apart', sourcePaths: ['/w'], targetPath: '/Other', mode: 'add' });
    let n = 0;
    onVerify = () => {
      n++;
      if (n === 8) (claimRun(apart.id), releaseBackupSet(apart.id));
      if (n === 12) (claimRun(nested.id), releaseBackupSet(nested.id));
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(listings).toBeGreaterThan(3);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, checkedNodes: nodesIn(tree) });
  });

  it('an item that every run of the set crosses (a Full check of a huge file) is dropped once, then kept: the check ends', async () => {
    const s = makeSet(10);
    let p3 = 0;
    onVerify = (uid) => {
      if (uid === 'p3') {
        p3++;
        claimRun(s.id); // a run starts and ends while p3 is checked, every time
        releaseBackupSet(s.id);
      }
    };
    startCheck(s.id, 'full');
    await finished();
    expect(p3).toBe(2);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, checkedNodes: nodesIn(tree) });
  });

  it('a sign-in that ends while a folder keeps failing: the job waits for the next sign-in, nothing is written off', async () => {
    const s = makeSet(3);
    const host = rt as unknown as { openCheck: typeof fakeSession };
    const orig = host.openCheck;
    let fails = 0;
    host.openCheck = (o) => {
      const x = orig(o);
      const ch = x.children;
      const nd = x.node;
      x.children = async (f: CheckNode) => {
        if (f.uid === 'docs') {
          fails++;
          throw new Error('fetch failed');
        }
        return ch(f);
      };
      x.node = async (uid: string) => {
        if (fails >= 4) throw new DriveError('UNAUTHENTICATED', 'session expired'); // the probe gets a 401
        return nd(uid);
      };
      return x;
    };
    try {
      startCheck(s.id, 'quick');
      await checkWorkerForTests();
    } finally {
      host.openCheck = orig;
    }
    expect(lastCheck(s.id)).toBeNull();
    expect(checkProgress(s.id)).toMatchObject({ waiting: true });
  });

  it('a subfolder replaced under the same name while it waits is checked under its new node', async () => {
    const s = makeSet(20);
    const t = Date.now();
    for (const name of ['zold', 'zkept']) {
      catalog.upsertDir(s.id, `Chk/${name}`, t, name);
      catalog.upsertFile(s.id, `Chk/${name}/f.txt`, 1, t, null, t, `${name}-f`);
      tree.children!.push({ uid: name, name, folder: true, children: [{ uid: `${name}-f`, name: 'f.txt', folder: false, size: 1 }] });
    }
    byUid = new Map();
    index(tree);
    onVerify = (uid) => {
      if (uid === 'docs') {
        onVerify = null;
        claimRun(s.id);
      }
    };
    startCheck(s.id, 'quick');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    await until(() => active === 0);
    expect(getDb().prepare("SELECT state FROM drive_check_folders WHERE rel = 'zkept'").get()).toEqual({ state: 'pending' });
    // The run trashed zkept and created it again (new node, same name and content).
    const old = tree.children!.find((c) => c.uid === 'zkept')!;
    tree.children = tree.children!.filter((c) => c !== old);
    const again: TNode = { uid: 'zkept2', name: 'zkept', folder: true, children: [{ uid: 'zkept2-f', name: 'f.txt', folder: false, size: 1 }] };
    tree.children.push(again);
    byUid.delete('zkept');
    byUid.delete('zkept-f');
    index(again);
    releaseBackupSet(s.id);
    await finished();
    expect(verifies).toContain('zkept2-f');
    expect(lastCheck(s.id)).toMatchObject({ ok: true });
    expect(lastCheck(s.id)!.counts).toEqual({});
  });

  it('a waiting subfolder that a run trashed and created again is checked under its new node, not the trashed one', async () => {
    const s = makeSet(20);
    const t = Date.now();
    catalog.upsertDir(s.id, 'Chk/zkept', t, 'zkept');
    catalog.upsertFile(s.id, 'Chk/zkept/f.txt', 1, t, null, t, 'zkept-f');
    const old: TNode = { uid: 'zkept', name: 'zkept', folder: true, children: [{ uid: 'zkept-f', name: 'f.txt', folder: false, size: 1 }] };
    tree.children!.push(old);
    byUid = new Map();
    index(tree);
    let openDocs!: () => void;
    waitFor = { docs: new Promise<void>((r) => (openDocs = r)) }; // the set's folder is busy with a long item
    onVerify = (uid) => {
      if (uid === 'p1') {
        onVerify = null;
        claimRun(s.id);
      }
    };
    startCheck(s.id, 'full');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    await until(() => active === 1);
    expect(getDb().prepare("SELECT state FROM drive_check_folders WHERE rel = 'zkept'").get()).toEqual({ state: 'pending' });
    // The run trashed zkept (still readable by its uid) and created it again with other content.
    old.trashed = true;
    tree.children = tree.children!.filter((c) => c !== old);
    const again: TNode = { uid: 'zkept2', name: 'zkept', folder: true, children: [{ uid: 'zkept2-g', name: 'g.txt', folder: false, size: 2 }] };
    tree.children.push(again);
    index(tree);
    getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel = 'Chk/zkept/f.txt'").run(s.id);
    catalog.upsertFile(s.id, 'Chk/zkept/g.txt', 2, t, null, t, 'zkept2-g');
    releaseBackupSet(s.id);
    await until(() => verifies.includes('zkept2-g'));
    openDocs();
    await finished();
    expect(verifies).not.toContain('zkept-f');
    expect(lastCheck(s.id)!.counts).toEqual({});
    expect(lastCheck(s.id)).toMatchObject({ ok: true });
  });

  it('a waiting subfolder moved away by a run (server-side move) is not walked under its old path', async () => {
    const s = makeSet(20);
    const t = Date.now();
    catalog.upsertDir(s.id, 'Chk/zmove', t, 'zmove');
    catalog.upsertFile(s.id, 'Chk/zmove/f.txt', 1, t, null, t, 'zmove-f');
    const mv: TNode = { uid: 'zmove', name: 'zmove', folder: true, children: [{ uid: 'zmove-f', name: 'f.txt', folder: false, size: 1 }] };
    tree.children!.push(mv);
    byUid = new Map();
    index(tree);
    let openDocs!: () => void;
    waitFor = { docs: new Promise<void>((r) => (openDocs = r)) };
    onVerify = (uid) => {
      if (uid === 'p1') {
        onVerify = null;
        claimRun(s.id);
      }
    };
    startCheck(s.id, 'quick');
    await until(() => checkProgress(s.id)?.paused === 'backup');
    await until(() => active === 1);
    // Moved into docs/ and renamed there; the record follows.
    tree.children = tree.children!.filter((c) => c !== mv);
    byUid.get('docs')!.children!.push(mv);
    mv.name = 'moved';
    index(tree);
    getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel LIKE 'Chk/zmove%'").run(s.id);
    catalog.upsertDir(s.id, 'Chk/docs/moved', t, 'zmove');
    catalog.upsertFile(s.id, 'Chk/docs/moved/f.txt', 1, t, null, t, 'zmove-f');
    releaseBackupSet(s.id);
    await until(() => !!getDb().prepare("SELECT 1 FROM drive_check_folders WHERE rel = 'zmove' AND state = 'done'").get());
    openDocs();
    await finished();
    expect(lastCheck(s.id)!.counts).toEqual({});
  });

  it('the set’s own folder in the Drive trash ends the check with an error', async () => {
    const s = makeSet(3);
    tree.trashed = true;
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringMatching(/in the trash/) });
  });

  it('runs of a Versioned set or of a set created during the check inside this folder make the check list again', async () => {
    const s = makeSet(30);
    let late: string | null = null;
    const repo = archiveSets.create({ name: 'Repo', sourcePaths: ['/r'], targetPath: '/Chk' });
    let n = 0;
    onVerify = () => {
      n++;
      if (n === 6) (claimRun(repo.id), releaseBackupSet(repo.id));
      if (n === 10) late = backupSets.create({ name: 'Late', sourcePaths: ['/l'], targetPath: '/Chk/docs', mode: 'add' }).id;
      if (n === 20 && late) (claimRun(late), releaseBackupSet(late));
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(listings).toBeGreaterThanOrEqual(5);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, checkedNodes: nodesIn(tree) });
  });

  it('a crossed result with findings is checked again a few times (the run may have replaced the item), then kept', async () => {
    const s = makeSet(10);
    script = { p3: [{ type: 'degraded_node', name: 'p3.jpg' }] };
    let p3 = 0;
    onVerify = (uid) => {
      if (uid === 'p3') {
        p3++;
        claimRun(s.id);
        releaseBackupSet(s.id);
      }
    };
    startCheck(s.id, 'full');
    await finished();
    expect(p3).toBe(4);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { decrypt: 1 }, checkedNodes: nodesIn(tree) });
  });

  describe('runs that change the tree during the check (review 5)', () => {
    const SHA = (c: string) => c.repeat(40);
    const rowState = (rel: string) => (getDb().prepare('SELECT state FROM drive_check_folders WHERE rel = ?').get(rel) as { state: string } | undefined)?.state;
    /** <relParent>/<name>/f.txt on Drive and in the record. */
    const addDir = (s: { id: string }, parent: TNode, relParent: string, name: string, sha: string | null = null, uid = name) => {
      const t = Date.now();
      catalog.upsertDir(s.id, `${relParent}/${name}`, t, uid);
      catalog.upsertFile(s.id, `${relParent}/${name}/f.txt`, 1, t, sha, t, `${uid}-f`);
      const n: TNode = { uid, name, folder: true, children: [{ uid: `${uid}-f`, name: 'f.txt', folder: false, size: 1, sha1: sha ?? undefined }] };
      parent.children!.push(n);
      return n;
    };

    it('a folder in work that a run trashed and created again is walked from the start in the new folder', async () => {
      const s = makeSet(20);
      onVerify = (uid) => {
        if (uid === 'p15') {
          onVerify = null;
          claimRun(s.id);
        }
      };
      startCheck(s.id, 'quick');
      await until(() => checkProgress(s.id)?.paused === 'backup' && active === 0);
      const old = byUid.get('photos')!;
      old.trashed = true;
      tree.children = tree.children!.filter((c) => c !== old);
      const again: TNode = {
        uid: 'photos2',
        name: 'photos',
        folder: true,
        children: old.children!.map((c) => ({ ...c, uid: `q${c.uid.slice(1)}`, sha1: c.uid === 'p0' ? SHA('x') : c.sha1 })),
      };
      tree.children.push(again);
      index(tree);
      releaseBackupSet(s.id);
      await finished();
      expect(again.children!.every((c) => verifies.includes(c.uid))).toBe(true);
      expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['photos/p0.jpg'] } });
      expect([...held.entries()]).toEqual([]);
    });

    it('subfolders of a folder a run trashed and created again are not walked inside the trash', async () => {
      const s = makeSet(1);
      const t = Date.now();
      catalog.upsertDir(s.id, 'Chk/par', t, 'par');
      const par: TNode = { uid: 'par', name: 'par', folder: true, children: [] };
      tree.children!.push(par);
      for (const k of ['k1', 'k2', 'k3', 'k4']) addDir(s, par, 'Chk/par', k, SHA('k'));
      byUid = new Map();
      index(tree);
      let open!: () => void;
      const g = new Promise<void>((r) => (open = r));
      waitFor = { 'k1-f': g, 'k2-f': g, 'k3-f': g };
      startCheck(s.id, 'quick');
      await until(() => rowState('par') === 'done' && rowState('') === 'done' && active === 3);
      expect(rowState('par/k4')).toBe('pending');
      claimRun(s.id);
      par.trashed = true; // Proton marks the folder itself; its children keep their own state
      tree.children = tree.children!.filter((c) => c !== par);
      const par2: TNode = {
        uid: 'par2',
        name: 'par',
        folder: true,
        children: ['k1', 'k2', 'k3', 'k4'].map((k) => ({
          uid: `${k}b`,
          name: k,
          folder: true,
          children: [{ uid: `${k}b-f`, name: 'f.txt', folder: false, size: 1, sha1: k === 'k4' ? SHA('x') : SHA('k') }],
        })),
      };
      tree.children.push(par2);
      index(tree);
      releaseBackupSet(s.id);
      open();
      await finished();
      expect(verifies).not.toContain('k4-f');
      for (const k of ['k1', 'k2', 'k3', 'k4']) expect(verifies).toContain(`${k}b-f`);
      expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['par/k4/f.txt'] } });
      expect([...held.entries()]).toEqual([]);
    });

    it('a waiting folder renamed by a run is not walked under its old name (no misleading "not in the record")', async () => {
      const s = makeSet(1);
      addDir(s, tree, 'Chk', 'aaa');
      addDir(s, tree, 'Chk', 'mmm');
      const zmove = addDir(s, tree, 'Chk', 'zmove', SHA('d'));
      byUid = new Map();
      index(tree);
      let open!: () => void;
      const g = new Promise<void>((r) => (open = r));
      waitFor = { a: g, 'mmm-f': g, p0: g };
      startCheck(s.id, 'quick');
      await until(() => rowState('') === 'done' && active === 3);
      expect(rowState('zmove')).toBe('pending');
      claimRun(s.id);
      zmove.name = 'zren';
      const t = Date.now();
      getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel LIKE 'Chk/zmove%'").run(s.id);
      catalog.upsertDir(s.id, 'Chk/zren', t, 'zmove');
      catalog.upsertFile(s.id, 'Chk/zren/f.txt', 1, t, SHA('d'), t, 'zmove-f');
      releaseBackupSet(s.id);
      open();
      await finished();
      expect(verifies).not.toContain('zmove-f');
      expect(lastCheck(s.id)!.counts).toEqual({});
    });

    it('a parent that is gone for good when a waiting subfolder looks for it does not end the check', async () => {
      const s = makeSet(1);
      const t = Date.now();
      catalog.upsertDir(s.id, 'Chk/par', t, 'par');
      const par: TNode = { uid: 'par', name: 'par', folder: true, children: [] };
      tree.children!.push(par);
      for (const k of ['k1', 'k2', 'k3', 'k4']) addDir(s, par, 'Chk/par', k, SHA('k'));
      byUid = new Map();
      index(tree);
      let open!: () => void;
      const g = new Promise<void>((r) => (open = r));
      waitFor = { 'k1-f': g, 'k2-f': g, 'k3-f': g };
      startCheck(s.id, 'quick');
      await until(() => rowState('par') === 'done' && rowState('') === 'done' && active === 3);
      claimRun(s.id);
      // A Mirror run moved k4 up and removed par (trash emptied).
      const k4 = byUid.get('k4')!;
      tree.children = tree.children!.filter((c) => c !== par);
      tree.children.push(k4);
      byUid.delete('par');
      for (const k of ['k1', 'k2', 'k3']) (byUid.delete(k), byUid.delete(`${k}-f`));
      index(tree);
      getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel LIKE 'Chk/par%'").run(s.id);
      catalog.upsertDir(s.id, 'Chk/k4', t, 'k4');
      catalog.upsertFile(s.id, 'Chk/k4/f.txt', 1, t, SHA('k'), t, 'k4-f');
      releaseBackupSet(s.id);
      open();
      await finished();
      expect(lastCheck(s.id)!.error).toBeUndefined();
    });

    it('a folder named "#…" that a run trashed and created again is found again', async () => {
      const s = makeSet(1);
      const snap = addDir(s, tree, 'Chk', '#snapshot', SHA('d'), 'h2');
      byUid = new Map();
      index(tree);
      onVerify = (uid) => {
        if (uid === 'h2-f') {
          onVerify = null;
          claimRun(s.id); // the run starts while the folder's only file is checked
        }
      };
      startCheck(s.id, 'quick');
      await until(() => checkProgress(s.id)?.paused === 'backup' && active === 0);
      snap.trashed = true;
      tree.children = tree.children!.filter((c) => c !== snap);
      const again: TNode = { uid: 'h3', name: '#snapshot', folder: true, children: [{ uid: 'h3-f', name: 'f.txt', folder: false, size: 1, sha1: SHA('d') }] };
      tree.children.push(again);
      index(tree);
      releaseBackupSet(s.id);
      await finished();
      expect(verifies).toContain('h3-f');
      expect(lastCheck(s.id)).toMatchObject({ ok: true });
      expect(lastCheck(s.id)!.counts).toEqual({});
    });

    it('several walks below a replaced folder restart it once: a slower one does not undo the restart', async () => {
      const s = makeSet(1);
      const t = Date.now();
      catalog.upsertDir(s.id, 'Chk/par', t, 'par');
      catalog.upsertFile(s.id, 'Chk/par/z.bin', 1, t, null, t, 'z');
      const par: TNode = { uid: 'par', name: 'par', folder: true, children: [{ uid: 'z', name: 'z.bin', folder: false, size: 1 }] };
      tree.children!.push(par);
      for (const k of ['k1', 'k2', 'k3', 'k4']) addDir(s, par, 'Chk/par', k, SHA('k'));
      byUid = new Map();
      index(tree);
      let open!: () => void;
      const g = new Promise<void>((r) => (open = r));
      let openZ2!: () => void;
      const z2 = new Promise<void>((r) => (openZ2 = r));
      waitFor = { 'k1-f': g, 'k2-f': g, 'k3-f': g, z2 };
      // A retry's wait takes real time here, so it ends while the new folder is in work.
      setCheckClockForTests({
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          await new Promise((r) => setTimeout(r, ms >= 2000 ? 25 : 0));
        },
      });
      // Every node read is a round trip; one walker's read of the trashed folder fails once (it retries later).
      const host = rt as unknown as { openCheck: typeof fakeSession };
      const orig = host.openCheck;
      let crossed = false;
      let parReads = 0;
      host.openCheck = (o) => {
        const x = orig(o);
        const nd = x.node;
        x.node = async (uid: string) => {
          if (crossed) {
            await new Promise((r) => setImmediate(r));
            if (uid === 'par' && ++parReads === 2) throw new DriveError('NETWORK', 'fetch failed');
          }
          return nd(uid);
        };
        return x;
      };
      try {
        startCheck(s.id, 'quick');
        await until(() => rowState('par') === 'done' && rowState('') === 'done' && active === 3);
        claimRun(s.id);
        par.trashed = true;
        tree.children = tree.children!.filter((c) => c !== par);
        const par2: TNode = {
          uid: 'par2',
          name: 'par',
          folder: true,
          children: [
            ...['k1', 'k2', 'k3', 'k4'].map((k) => ({
              uid: `${k}b`,
              name: k,
              folder: true,
              children: [{ uid: `${k}b-f`, name: 'f.txt', folder: false, size: 1, sha1: k === 'k4' ? SHA('x') : SHA('k') }],
            })),
            { uid: 'z2', name: 'z.bin', folder: false, size: 1 },
          ],
        };
        tree.children.push(par2);
        index(tree);
        crossed = true;
        releaseBackupSet(s.id);
        open();
        await until(() => verifies.includes('z2')); // par2 is in work
        await new Promise((r) => setTimeout(r, 80)); // the failed read's retry arrives meanwhile
        openZ2();
        await finished();
      } finally {
        host.openCheck = orig;
      }
      for (const k of ['k1', 'k2', 'k3', 'k4']) expect(verifies.filter((v) => v === `${k}b-f`)).toHaveLength(1);
      expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['par/k4/f.txt'] } });
    });

    it('an ancestor gone for good that the record still has is one finding, however many walks are below it', async () => {
      const s = makeSet(1);
      const t = Date.now();
      catalog.upsertDir(s.id, 'Chk/par', t, 'par');
      const par: TNode = { uid: 'par', name: 'par', folder: true, children: [] };
      tree.children!.push(par);
      for (const k of ['k1', 'k2', 'k3', 'k4']) addDir(s, par, 'Chk/par', k, SHA('k'));
      byUid = new Map();
      index(tree);
      let open!: () => void;
      const g = new Promise<void>((r) => (open = r));
      waitFor = { 'k1-f': g, 'k2-f': g, 'k3-f': g };
      startCheck(s.id, 'quick');
      await until(() => rowState('par') === 'done' && rowState('') === 'done' && active === 3);
      claimRun(s.id);
      par.trashed = true; // trashed, not created again; the record still has it
      tree.children = tree.children!.filter((c) => c !== par);
      releaseBackupSet(s.id);
      open();
      await finished();
      expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { unreachable: 1 }, samples: { unreachable: ['par'] } });
    });

    it('the set folder sent to the trash after its own row is done ends the check with an error', async () => {
      const s = makeSet(1);
      let open!: () => void;
      const g = new Promise<void>((r) => (open = r));
      waitFor = { a: g, p0: g };
      startCheck(s.id, 'quick');
      await until(() => rowState('') === 'done' && active === 2);
      tree.trashed = true;
      open();
      await finished();
      expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringMatching(/in the trash/) });
    });

    describe('review 7', () => {
      const gateOf = () => {
        let open!: () => void;
        const p = new Promise<void>((r) => (open = r));
        return { p, open };
      };
      const hookNode = (before: (uid: string) => Promise<void> | void) => {
        const host = rt as unknown as { openCheck: typeof fakeSession };
        const orig = host.openCheck;
        host.openCheck = (o) => {
          const x = orig(o);
          const nd = x.node;
          x.node = async (uid: string) => {
            await before(uid);
            return nd(uid);
          };
          return x;
        };
        return () => (host.openCheck = orig);
      };
      /** Chk/par/{k1..k4}/f.txt (and Chk/par/z.bin) on Drive and in the record. */
      const withPar = (s: { id: string }, withFile = false) => {
        const t = Date.now();
        catalog.upsertDir(s.id, 'Chk/par', t, 'par');
        const par: TNode = { uid: 'par', name: 'par', folder: true, children: [] };
        if (withFile) {
          catalog.upsertFile(s.id, 'Chk/par/z.bin', 1, t, null, t, 'z');
          par.children!.push({ uid: 'z', name: 'z.bin', folder: false, size: 1 });
        }
        tree.children!.push(par);
        for (const k of ['k1', 'k2', 'k3', 'k4']) addDir(s, par, 'Chk/par', k, SHA('k'));
        byUid = new Map();
        index(tree);
        return par;
      };
      /** A run trashes par and creates it again; k4's new file differs from the record. */
      const replacePar = (par: TNode) => {
        par.trashed = true;
        tree.children = tree.children!.filter((c) => c !== par);
        tree.children.push({
          uid: 'par2',
          name: 'par',
          folder: true,
          children: ['k1', 'k2', 'k3', 'k4'].map((k) => ({
            uid: `${k}b`,
            name: k,
            folder: true,
            children: [{ uid: `${k}b-f`, name: 'f.txt', folder: false, size: 1, sha1: k === 'k4' ? SHA('x') : SHA('k') }],
          })),
        });
        index(tree);
      };

      it('a related set deleted during the check does not hide a later run of the set (the claim sum only grows)', async () => {
        const s = makeSet(1);
        const par = withPar(s);
        const nested = backupSets.create({ name: 'V', sourcePaths: ['/v'], targetPath: '/Chk', mode: 'backup' });
        claimRun(nested.id); // the nested set ran once before the check
        releaseBackupSet(nested.id);
        const g = gateOf();
        waitFor = { 'k1-f': g.p, 'k2-f': g.p, 'k3-f': g.p };
        startCheck(s.id, 'quick');
        await until(() => rowState('par') === 'done' && rowState('') === 'done' && active === 3);
        backupSets.delete(nested.id);
        claimRun(s.id);
        replacePar(par);
        releaseBackupSet(s.id);
        verifies = [];
        g.open();
        await finished();
        expect(verifies.filter((v) => /b-f$/.test(v)).sort()).toEqual(['k1b-f', 'k2b-f', 'k3b-f', 'k4b-f']);
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['par/k4/f.txt'] } });
      });

      it('a folder gone for good while its own walk and walks below it are in work is one finding', async () => {
        const s = makeSet(1);
        const par = withPar(s, true);
        const g = gateOf();
        const z = gateOf();
        waitFor = { 'k1-f': g.p, 'k2-f': g.p, z: z.p };
        startCheck(s.id, 'quick');
        await until(() => rowState('par') === 'listed' && rowState('par/k1') === 'listed' && rowState('par/k2') === 'listed' && active === 3);
        claimRun(s.id);
        par.trashed = true; // trashed, not created again; the record still has it
        tree.children = tree.children!.filter((c) => c !== par);
        releaseBackupSet(s.id);
        g.open();
        await until(() => rowState('par') === 'done');
        z.open();
        await finished();
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { unreachable: 1 }, samples: { unreachable: ['par'] } });
      });

      for (const how of ['trashed', 'deleted'] as const)
        it(`a set retargeted while the check waits, its old folder ${how}: "set was changed", not "in the trash"`, async () => {
          const s = makeSet(1);
          const other = backupSets.create({ name: 'Other', sourcePaths: ['/y'], targetPath: '/elsewhere', mode: 'backup' });
          const g = gateOf();
          waitFor = { p0: g.p };
          startCheck(s.id, 'quick');
          await until(() => active === 1 && verifies.includes('p0') && rowState('docs') === 'done');
          claimRun(other.id);
          g.open();
          await until(() => rowState('photos') === 'done' && checkProgress(s.id)?.paused === 'backup');
          backupSets.setFolderUid(s.id, null);
          if (how === 'trashed') tree.trashed = true;
          else byUid.delete('root');
          releaseBackupSet(other.id);
          await finished();
          expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringMatching(/set was changed/) });
        });

      it('the set folder that cannot be read after a run ends the check with an error, folders are not written off one by one', async () => {
        const s = makeSet(1);
        withPar(s);
        const g = gateOf();
        waitFor = { 'k1-f': g.p, 'k2-f': g.p, 'k3-f': g.p };
        let crossed = false;
        const unhook = hookNode((uid) => {
          if (crossed && uid === 'root') throw new DriveError('DECRYPTION', 'cannot decrypt node key');
        });
        try {
          startCheck(s.id, 'quick');
          await until(() => rowState('par') === 'done' && rowState('') === 'done' && active === 3);
          claimRun(s.id);
          crossed = true;
          releaseBackupSet(s.id);
          g.open();
          await finished();
        } finally {
          unhook();
        }
        const r = lastCheck(s.id)!;
        expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/could not read the set's folder/) });
        expect(r.counts.unreachable ?? 0).toBe(0);
      });

      for (const when of ['first', 'after a run'] as const)
        it(`a set retargeted while the check reads its folder (${when}), the old folder trashed: "set was changed"`, async () => {
          const s = makeSet(1);
          withPar(s);
          const g = gateOf();
          waitFor = { 'k1-f': g.p, 'k2-f': g.p, 'k3-f': g.p };
          let armed = when === 'first';
          const unhook = hookNode((uid) => {
            if (armed && uid === 'root') {
              armed = false;
              backupSets.setFolderUid(s.id, null);
              tree.trashed = true;
            }
          });
          try {
            startCheck(s.id, 'quick');
            if (when === 'after a run') {
              await until(() => rowState('par') === 'done' && rowState('') === 'done' && active === 3);
              claimRun(s.id);
              armed = true;
              releaseBackupSet(s.id);
            }
            g.open();
            await finished();
          } finally {
            unhook();
          }
          expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringMatching(/set was changed/) });
        });

      it('a folder in work that a run moves away: the rows below it go, it is one finding', async () => {
        const s = makeSet(1);
        addDir(s, tree, 'Chk', 'ab', SHA('k'));
        const mv = addDir(s, tree, 'Chk', 'mv', SHA('k'));
        addDir(s, mv, 'Chk/mv', 's1', SHA('k'));
        const zz = addDir(s, tree, 'Chk', 'zz', SHA('k'));
        byUid = new Map();
        index(tree);
        const g = gateOf();
        waitFor = { 'ab-f': g.p, a: g.p, 'mv-f': g.p }; // three folders in work: mv/s1 waits
        startCheck(s.id, 'quick');
        await until(() => rowState('mv') === 'listed' && rowState('mv/s1') === 'pending' && active === 3);
        claimRun(s.id); // a server-side move of mv into zz
        tree.children = tree.children!.filter((c) => c !== mv);
        zz.children!.push(mv);
        index(tree);
        releaseBackupSet(s.id);
        g.open();
        await finished();
        expect(verifies.filter((v) => v === 's1-f')).toHaveLength(1); // under zz/mv/s1 only
        // One finding for mv: missing at its place in the record (zz's listing shows it moved, so the folder it left is listed
        // again). Before the change feed this was "unreachable" (mv's own walk could not find it).
        const r = lastCheck(s.id)!;
        expect(r).toMatchObject({ ok: false, samples: { missing: ['mv'] } });
        expect(r.counts).toEqual({ missing: 1, extra: 1 });
      });

      it('a folder through that a run moves into a folder in work: the waiting walk below its old place is not walked', async () => {
        const s = makeSet(1);
        const aa = addDir(s, tree, 'Chk', 'aa', SHA('k'));
        const mv = addDir(s, tree, 'Chk', 'mv', SHA('k'));
        addDir(s, mv, 'Chk/mv', 's1', SHA('k'));
        byUid = new Map();
        index(tree);
        const g = gateOf();
        waitFor = { 'aa-f': g.p, a: g.p };
        let s1Reads = 0;
        const unhook = hookNode(async (uid) => {
          // The walk of mv/s1 has started before the run; its first read waits until the folder was checked at its new place.
          if (uid === 's1' && ++s1Reads === 1) for (let i = 0; i < 2000 && rowState('aa/mv/s1') !== 'done'; i++) await new Promise((r) => setTimeout(r, 1));
        });
        try {
          startCheck(s.id, 'quick');
          await until(() => rowState('mv') === 'done' && s1Reads === 1 && rowState('aa') === 'listed' && rowState('docs') === 'listed');
          claimRun(s.id); // a server-side move of mv into aa
          tree.children = tree.children!.filter((c) => c !== mv);
          aa.children!.push(mv);
          index(tree);
          releaseBackupSet(s.id);
          g.open();
          await finished();
        } finally {
          unhook();
        }
        expect(rowState('aa/mv/s1')).toBe(undefined); // the job is through, its rows are gone
        expect(verifies.filter((v) => v === 's1-f')).toHaveLength(1); // under aa/mv/s1 only
        expect(lastCheck(s.id)!.ok).toBe(false);
      });

      it('an item crossed by a second run is kept only while its folder is still there (a replaced folder is walked anew)', async () => {
        const s = makeSet(1);
        const zzz = addDir(s, tree, 'Chk', 'zzz', SHA('k'));
        byUid = new Map();
        index(tree);
        const gates = [gateOf(), gateOf()];
        let zReads = 0;
        const host = rt as unknown as { openCheck: typeof fakeSession };
        const orig = host.openCheck;
        host.openCheck = (o) => {
          const x = orig(o);
          const vf = x.verify;
          x.verify = async (c: CheckNode, e?: ExpectedNode) => {
            if (c.uid === 'zzz-f' && zReads < 2) await gates[zReads++].p;
            return vf(c, e);
          };
          return x;
        };
        try {
          startCheck(s.id, 'quick');
          await until(() => zReads === 1);
          claimRun(s.id); // run 1 changes nothing here: the result is dropped once
          releaseBackupSet(s.id);
          gates[0].open();
          await until(() => zReads === 2);
          claimRun(s.id); // run 2 trashes zzz and creates it again; the new file differs
          zzz.trashed = true;
          tree.children = tree.children!.filter((c) => c !== zzz);
          tree.children.push({ uid: 'zzz2', name: 'zzz', folder: true, children: [{ uid: 'zzz2-f', name: 'f.txt', folder: false, size: 1, sha1: SHA('x') }] });
          index(tree);
          releaseBackupSet(s.id);
          gates[1].open();
          await finished();
        } finally {
          host.openCheck = orig;
        }
        expect(verifies).toContain('zzz2-f');
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['zzz/f.txt'] } });
      });

      it('a run that replaces the parent while a gone folder is looked up again: decided after that run, the new parent is walked', async () => {
        const s = makeSet(1);
        const t = Date.now();
        catalog.upsertDir(s.id, 'Chk/par', t, 'par');
        catalog.upsertFile(s.id, 'Chk/par/z.bin', 1, t, SHA('k'), t, 'z');
        const par: TNode = { uid: 'par', name: 'par', folder: true, children: [{ uid: 'z', name: 'z.bin', folder: false, size: 1, sha1: SHA('k') }] };
        tree.children!.push(par);
        const k1 = addDir(s, par, 'Chk/par', 'k1', SHA('k'));
        byUid = new Map();
        index(tree);
        const g = gateOf();
        let crossed = false;
        let parReads = 0;
        let k1Waiting = false;
        const unhook = hookNode(async (uid) => {
          if (uid === 'k1' && !crossed) {
            k1Waiting = true;
            await g.p; // the walk of par/k1 starts before run 1
          }
          if (uid === 'par' && crossed && ++parReads === 2) {
            // The look-up of par/k1 reads par: run 2 starts now and replaces par (the new z.bin differs).
            claimRun(s.id);
            par.trashed = true;
            tree.children = tree.children!.filter((c) => c !== par);
            tree.children.push({ uid: 'par2', name: 'par', folder: true, children: [{ uid: 'z2', name: 'z.bin', folder: false, size: 1, sha1: SHA('x') }] });
            index(tree);
            setTimeout(() => releaseBackupSet(s.id), 5);
          }
        });
        try {
          startCheck(s.id, 'quick');
          await until(() => rowState('par') === 'done' && k1Waiting && rowState('docs') === 'done' && rowState('photos') === 'done');
          claimRun(s.id); // run 1 sends par/k1 to the trash
          k1.trashed = true;
          par.children = par.children!.filter((c) => c !== k1);
          index(tree);
          releaseBackupSet(s.id);
          crossed = true;
          g.open();
          await finished();
        } finally {
          unhook();
        }
        expect(parReads).toBeGreaterThanOrEqual(2);
        expect(verifies).toContain('z2');
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['par/z.bin'] } });
      });

      it('a run that creates a gone ancestor again right after it was looked up: decided after that run, the new folder is walked', async () => {
        const s = makeSet(1);
        const par = withPar(s);
        const g = gateOf();
        let crossed = false;
        let k1Waiting = false;
        let rootLists = 0;
        const host = rt as unknown as { openCheck: typeof fakeSession };
        const orig = host.openCheck;
        host.openCheck = (o) => {
          const x = orig(o);
          const nd = x.node;
          const ch = x.children;
          x.node = async (uid: string) => {
            if (uid === 'k1' && !crossed) {
              k1Waiting = true;
              await g.p; // the walk of par/k1 starts before run 1
            }
            return nd(uid);
          };
          x.children = async (n: CheckNode) => {
            const kids = await ch(n);
            if (crossed && n.uid === 'root' && ++rootLists === 1) {
              // The look-up of par has listed the set's folder: run 2 creates par again now (k4's new file differs).
              claimRun(s.id);
              replacePar(par);
              setTimeout(() => releaseBackupSet(s.id), 5);
            }
            return kids;
          };
          return x;
        };
        try {
          startCheck(s.id, 'quick');
          await until(() => rowState('par') === 'done' && k1Waiting && rowState('docs') === 'done' && rowState('photos') === 'done');
          claimRun(s.id); // run 1 sends par to the trash
          par.trashed = true;
          tree.children = tree.children!.filter((c) => c !== par);
          index(tree);
          releaseBackupSet(s.id);
          crossed = true;
          g.open();
          await finished();
        } finally {
          host.openCheck = orig;
        }
        expect(rootLists).toBeGreaterThanOrEqual(1);
        expect(verifies).toContain('k4b-f');
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['par/k4/f.txt'] } });
      });

      it('a folder not in the record whose node cannot be read by the ancestor check: a finding, nothing walked below', async () => {
        const s = makeSet(1);
        const extra: TNode = { uid: 'extra', name: 'extra', folder: true, children: [] };
        tree.children!.push(extra);
        for (const k of ['e1', 'e2', 'e3', 'e4']) extra.children!.push({ uid: k, name: k, folder: true, children: [{ uid: `${k}-f`, name: 'f.txt', folder: false, size: 1 }] });
        byUid = new Map();
        index(tree);
        const g = gateOf();
        waitFor = { 'e1-f': g.p, 'e2-f': g.p, 'e3-f': g.p };
        let crossed = false;
        const unhook = hookNode((uid) => {
          if (crossed && uid === 'extra') throw new DriveError('DECRYPTION', 'cannot decrypt node key');
        });
        try {
          startCheck(s.id, 'quick');
          await until(() => rowState('extra') === 'done' && rowState('') === 'done' && active === 3);
          claimRun(s.id); // a run that changes nothing here
          crossed = true;
          releaseBackupSet(s.id);
          g.open();
          await finished();
        } finally {
          unhook();
        }
        expect(verifies).not.toContain('e4-f');
        const r = lastCheck(s.id)!;
        expect(r.ok).toBe(false);
        expect(r.counts.unreachable).toBe(1);
      });

      for (const inWork of [false, true])
        it(`a folder ${inWork ? 'still in work' : 'already through'} that a run replaces while its parent lists again is checked in the new folder`, async () => {
          const s = makeSet(1);
          const zzz = addDir(s, tree, 'Chk', 'zzz', SHA('k'));
          byUid = new Map();
          index(tree);
          const g = gateOf();
          const holdUid = inWork ? 'zzz-f' : 'top';
          waitFor = { [holdUid]: g.p };
          startCheck(s.id, 'quick');
          if (inWork) await until(() => rowState('zzz') === 'listed' && active >= 1 && verifies.includes(holdUid));
          else await until(() => rowState('zzz') === 'done' && rowState('docs') === 'done' && rowState('photos') === 'done' && rowState('') === 'listed' && active === 1);
          claimRun(s.id);
          zzz.trashed = true;
          tree.children = tree.children!.filter((c) => c !== zzz);
          tree.children.push({ uid: 'zzz2', name: 'zzz', folder: true, children: [{ uid: 'zzz2-f', name: 'f.txt', folder: false, size: 1, sha1: SHA('x') }] });
          index(tree);
          releaseBackupSet(s.id);
          verifies = [];
          g.open();
          await finished();
          expect(verifies).toContain('zzz2-f');
          expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['zzz/f.txt'] } });
        });

      it('a replaced folder whose only waiting subfolder an earlier run removed is still checked', async () => {
        const s = makeSet(1);
        const t = Date.now();
        catalog.upsertDir(s.id, 'Chk/par', t, 'par');
        catalog.upsertFile(s.id, 'Chk/par/z.bin', 1, t, SHA('k'), t, 'z');
        catalog.upsertDir(s.id, 'Chk/par/k1', t, 'k1');
        catalog.upsertFile(s.id, 'Chk/par/k1/f.txt', 1, t, SHA('k'), t, 'k1-f');
        const k1: TNode = { uid: 'k1', name: 'k1', folder: true, children: [{ uid: 'k1-f', name: 'f.txt', folder: false, size: 1, sha1: SHA('k') }] };
        const par: TNode = { uid: 'par', name: 'par', folder: true, children: [{ uid: 'z', name: 'z.bin', folder: false, size: 1, sha1: SHA('k') }, k1] };
        tree.children!.push(par);
        byUid = new Map();
        index(tree);
        const g = gateOf();
        let k1Reads = 0;
        const unhook = hookNode(async (uid) => {
          if (uid === 'k1' && ++k1Reads === 1) await g.p; // the walk of par/k1 has started
        });
        try {
          startCheck(s.id, 'quick');
          await until(() => rowState('par') === 'done' && k1Reads === 1 && rowState('docs') === 'done' && rowState('photos') === 'done' && rowState('') === 'done');
          // Run 1 removes par/k1 (gone locally): trashed, no longer in the record.
          claimRun(s.id);
          k1.trashed = true;
          par.children = par.children!.filter((c) => c !== k1);
          getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel LIKE 'Chk/par/k1%'").run(s.id);
          releaseBackupSet(s.id);
          // Run 2 trashes par and creates it again; the new z.bin differs from the record.
          claimRun(s.id);
          par.trashed = true;
          tree.children = tree.children!.filter((c) => c !== par);
          tree.children.push({ uid: 'par2', name: 'par', folder: true, children: [{ uid: 'z2', name: 'z.bin', folder: false, size: 1, sha1: SHA('x') }] });
          index(tree);
          releaseBackupSet(s.id);
          verifies = [];
          g.open();
          await finished();
        } finally {
          unhook();
        }
        expect(verifies).toContain('z2');
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['par/z.bin'] } });
      });
    });

    describe('review 8', () => {
      const gateOf = () => {
        let open!: () => void;
        const p = new Promise<void>((r) => (open = r));
        return { p, open };
      };
      type Sess = ReturnType<typeof fakeSession>;
      const hookSession = (wrap: (x: Sess) => void) => {
        const host = rt as unknown as { openCheck: typeof fakeSession };
        const orig = host.openCheck;
        host.openCheck = (o) => {
          const x = orig(o);
          wrap(x);
          return x;
        };
        return () => (host.openCheck = orig);
      };

      /**
       * F1: the walk of zzz finds its node in the trash (run 1 replaced it) and looks it up again.
       * The look-up finds the new folder (zzz2). A second run starts before the walk reads zzz2 and
       * replaces the folder once more (zzz3, exactly as the record says). The walk of zzz2 runs with
       * relocated = true: no second look-up, and its `at` is taken after run 2, so the new
       * "decide after that run" return does not fire. The folder is written off.
       */
      for (const when of ['during the look-up (listing in flight)', 'after the look-up, before the new folder is read'] as const)
        it(`F1: a run that replaces a folder again ${when}: the folder Drive has now is walked`, async () => {
          const s = makeSet(1);
          const zzz = addDir(s, tree, 'Chk', 'zzz', SHA('k'));
          byUid = new Map();
          index(tree);
          const g = gateOf();
          let crossed = false;
          let zWaiting = false;
          let rootLists = 0;
          let zzz2Reads = 0;
          const run2 = () => {
            claimRun(s.id);
            const z2 = byUid.get('zzz2')!;
            z2.trashed = true;
            tree.children = tree.children!.filter((c) => c !== z2);
            tree.children.push({ uid: 'zzz3', name: 'zzz', folder: true, children: [{ uid: 'zzz3-f', name: 'f.txt', folder: false, size: 1, sha1: SHA('k') }] });
            index(tree);
            setTimeout(() => releaseBackupSet(s.id), 5);
          };
          const unhook = hookSession((x) => {
            const nd = x.node;
            const ch = x.children;
            x.node = async (uid: string) => {
              if (uid === 'zzz' && !crossed) {
                zWaiting = true;
                await g.p; // the walk of zzz starts before run 1
              }
              if (uid === 'zzz2' && ++zzz2Reads === 1 && when.startsWith('after')) run2();
              return nd(uid);
            };
            x.children = async (n: CheckNode) => {
              const kids = await ch(n);
              // The look-up of zzz has listed the set's folder (it holds zzz2): run 2 starts now.
              if (crossed && n.uid === 'root' && ++rootLists === 1 && when.startsWith('during')) run2();
              return kids;
            };
          });
          try {
            startCheck(s.id, 'quick');
            await until(() => zWaiting && rowState('') === 'done' && rowState('docs') === 'done' && rowState('photos') === 'done');
            claimRun(s.id); // run 1 replaces zzz (same content)
            zzz.trashed = true;
            tree.children = tree.children!.filter((c) => c !== zzz);
            tree.children.push({ uid: 'zzz2', name: 'zzz', folder: true, children: [{ uid: 'zzz2-f', name: 'f.txt', folder: false, size: 1, sha1: SHA('k') }] });
            index(tree);
            releaseBackupSet(s.id);
            crossed = true;
            g.open();
            await finished();
          } finally {
            unhook();
          }
          const r = lastCheck(s.id)!;
          // Drive is exactly as the record says after run 2.
          expect(verifies).not.toContain('zzz2-f'); // nothing inside the trash
          expect(verifies).toContain('zzz3-f');
          expect(r.counts).toEqual({});
          expect(r.ok).toBe(true);
        });

      /**
       * Chk/par/{z.bin, k1/{s1..s4}/f.txt}. par and par/k1 are through; the walks of s1..s3 are in work, s4 waits.
       * Run 1 removes par/k1 (trash). Run 2 follows at once and replaces par (trash, created again; the new z.bin differs).
       * The walks below par/k1 check their ancestors bottom-up: par/k1 is in the trash, so it is looked up in the
       * listing of the row above it (par) — which is itself in the trash and was not checked yet. "Not found" closes
       * par/k1; the row of par stays done under the trashed node; nothing restarts it.
       */
      const build = (s: { id: string }) => {
        const t = Date.now();
        catalog.upsertDir(s.id, 'Chk/par', t, 'par');
        catalog.upsertFile(s.id, 'Chk/par/z.bin', 1, t, SHA('k'), t, 'z');
        catalog.upsertDir(s.id, 'Chk/par/k1', t, 'k1');
        const k1: TNode = { uid: 'k1', name: 'k1', folder: true, children: [] };
        const par: TNode = { uid: 'par', name: 'par', folder: true, children: [{ uid: 'z', name: 'z.bin', folder: false, size: 1, sha1: SHA('k') }, k1] };
        tree.children!.push(par);
        for (const k of ['s1', 's2', 's3', 's4']) addDir(s, k1, 'Chk/par/k1', k, SHA('k'));
        byUid = new Map();
        index(tree);
        return { par, k1 };
      };
      const replacePar = (par: TNode, withK1: boolean) => {
        par.trashed = true;
        tree.children = tree.children!.filter((c) => c !== par);
        const kids: TNode[] = [{ uid: 'z2', name: 'z.bin', folder: false, size: 1, sha1: SHA('x') }];
        if (withK1)
          kids.push({
            uid: 'k1c',
            name: 'k1',
            folder: true,
            children: ['s1', 's2', 's3', 's4'].map((k) => ({
              uid: `${k}c`,
              name: k,
              folder: true,
              children: [{ uid: `${k}c-f`, name: 'f.txt', folder: false, size: 1, sha1: SHA('k') }],
            })),
          });
        tree.children.push({ uid: 'par2', name: 'par', folder: true, children: kids });
        index(tree);
      };

      for (const v of [
        'control: only run 2 (par replaced)',
        'A: run 1 trashes par/k1 (the record keeps it), run 2 replaces par with k1 in it',
        'B: run 1 removes par/k1 (also from the record), run 2 replaces par',
      ] as const)
        it(`F2 ${v}: the new par is walked`, async () => {
          const s = makeSet(1);
          const { par, k1 } = build(s);
          const g = gateOf();
          waitFor = { 's1-f': g.p, 's2-f': g.p, 's3-f': g.p };
          startCheck(s.id, 'quick');
          await until(() => rowState('par') === 'done' && rowState('par/k1') === 'done' && rowState('') === 'done' && active === 3);
          expect(rowState('par/k1/s4')).toBe('pending');
          if (!v.startsWith('control')) {
            claimRun(s.id); // run 1
            k1.trashed = true;
            par.children = par.children!.filter((c) => c !== k1);
            if (v.startsWith('B')) getDb().prepare("DELETE FROM backup_catalog WHERE set_id = ? AND rel LIKE 'Chk/par/k1%'").run(s.id);
            index(tree);
            releaseBackupSet(s.id);
          }
          claimRun(s.id); // run 2, before the check gets a turn
          replacePar(par, !v.startsWith('B'));
          releaseBackupSet(s.id);
          verifies = [];
          g.open();
          await finished();
          const r = lastCheck(s.id)!;
          expect(verifies).toContain('z2');
          expect(r).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['par/z.bin'] } });
          expect(r.counts.unreachable ?? 0).toBe(0);
        });

      /**
       * The walks of docs and photos start in the same step. Both have passed the gate (nothing is busy) and
       * wait one microtask for it. A run claims the set in exactly that gap ('in the gap': here from inside the
       * read of docs; in the app it would be a claim in the same microtask drain). The walk of photos then takes
       * its claim count after the claim and reads the folder while the run is active: the read answers with the
       * state before the run, the run sends photos to the trash, and nothing notices (the count did not change
       * since the read started).
       */
      for (const v of ['in the gap between the gate and the read', 'control: one task later'] as const)
        it(`F3 a run that claims ${v} and removes photos (the record keeps it): not ok, nothing checked in the trash`, async () => {
          const s = makeSet(1);
          let fired = false;
          let trashedAt = -1;
          const photos = byUid.get('photos')!;
          const run = () => {
            claimRun(s.id);
            setTimeout(() => {
              photos.trashed = true; // gone: trashed, not created again
              tree.children = tree.children!.filter((c) => c !== photos);
              trashedAt = verifies.length;
              setTimeout(() => releaseBackupSet(s.id), 5);
            }, 3);
          };
          const unhook = hookSession((x) => {
            const nd = x.node;
            x.node = async (uid: string) => {
              if (uid === 'docs' && !fired) {
                fired = true;
                if (v.startsWith('in the gap')) run();
                else setTimeout(run, 0);
              }
              return nd(uid);
            };
          });
          try {
            startCheck(s.id, 'quick');
            await finished();
          } finally {
            unhook();
          }
          const r = lastCheck(s.id)!;
          const inTrash = verifies.slice(trashedAt).filter((u) => u === 'p0');
          expect(trashedAt).toBeGreaterThanOrEqual(0);
          expect(inTrash).toEqual([]);
          expect(r.ok).toBe(false);
        });

      /**
       * Chk/par/{z.bin, k1/f.txt}: the walks of par and of par/k1 are in work when a run sends par to the trash for
       * good (the record keeps it). Both walks start again. The walk of par/k1 finds par in the trash and closes it
       * (one finding) while the walk of par still looks par up; that walk then reaches the error path for a row
       * that is already done under the same node.
       */
      it('a gone folder closed by a walk below it while its own walk looks it up is one finding', async () => {
        const s = makeSet(1);
        const t = Date.now();
        catalog.upsertDir(s.id, 'Chk/par', t, 'par');
        catalog.upsertFile(s.id, 'Chk/par/z.bin', 1, t, SHA('k'), t, 'z');
        const par: TNode = { uid: 'par', name: 'par', folder: true, children: [{ uid: 'z', name: 'z.bin', folder: false, size: 1, sha1: SHA('k') }] };
        tree.children!.push(par);
        addDir(s, par, 'Chk/par', 'k1', SHA('k'));
        byUid = new Map();
        index(tree);
        const g = gateOf();
        waitFor = { z: g.p, 'k1-f': g.p };
        let crossed = false;
        let held1 = false;
        const unhook = hookSession((x) => {
          const ch = x.children;
          x.children = async (n: CheckNode) => {
            // The look-up of par by its own walk lists the set's folder: it answers only after the walk below closed par.
            if (crossed && n.uid === 'root' && !held1) {
              held1 = true;
              for (let i = 0; i < 2000 && rowState('par') !== 'done'; i++) await new Promise((r) => setTimeout(r, 1));
            }
            return ch(n);
          };
        });
        try {
          startCheck(s.id, 'quick');
          await until(
            () =>
              rowState('par') === 'listed' &&
              rowState('par/k1') === 'listed' &&
              rowState('docs') === 'done' &&
              rowState('photos') === 'done' &&
              rowState('') === 'done' &&
              active === 2,
          );
          claimRun(s.id);
          par.trashed = true;
          tree.children = tree.children!.filter((c) => c !== par);
          releaseBackupSet(s.id);
          crossed = true;
          g.open();
          await finished();
        } finally {
          unhook();
        }
        const r = lastCheck(s.id)!;
        expect(held1).toBe(true);
        expect(r).toMatchObject({ ok: false, counts: { unreachable: 1 }, samples: { unreachable: ['par'] } });
      });
    });

    describe('final review', () => {
      /** Chk plus folder X on Drive that the record does not know yet (X/x1.txt). */
      const setWithUnknownFolder = () => {
        const s = makeSet(3);
        tree.children!.push({ uid: 'X', name: 'X', folder: true, children: [{ uid: 'x1', name: 'x1.txt', folder: false, size: 7, sha1: 'd'.repeat(40) }] });
        index(tree);
        return s;
      };
      /** A run of the set adds X to the record: x1 with another SHA-1 than on Drive, and x2 (not on Drive). */
      const runAddsX = (s: { id: string }) => {
        claimRun(s.id);
        const t = Date.now();
        catalog.upsertDir(s.id, 'Chk/X', t, 'X');
        catalog.upsertFile(s.id, 'Chk/X/x1.txt', 7, t, 'e'.repeat(40), t, 'x1');
        catalog.upsertFile(s.id, 'Chk/X/x2.txt', 3, t, 'f'.repeat(40), t, 'x2');
        releaseBackupSet(s.id);
      };

      it('a folder a run adds to the record while its walk waits in a pause is compared with the record', async () => {
        const s = setWithUnknownFolder();
        onVerify = (uid) => {
          if (uid === 'root') {
            onVerify = null;
            claimBackupSet('another-set'); // the check pauses with the walk of X already taken from the table
          }
        };
        startCheck(s.id, 'quick');
        await until(() => checkProgress(s.id)?.paused === 'backup');
        await until(() => !!getDb().prepare("SELECT 1 FROM drive_check_folders WHERE rel = 'X'").get());
        for (let i = 0; i < 20; i++) await tick();
        expect(getDb().prepare("SELECT expected FROM drive_check_folders WHERE rel = 'X'").get()).toEqual({ expected: 0 });
        runAddsX(s);
        releaseBackupSet('another-set');
        await finished();
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1, differ: 1 } });
      });

      it('a folder a run adds to the record while it waits in the table (its parent is through) is compared with the record', async () => {
        const s = setWithUnknownFolder();
        const gates: (() => void)[] = [];
        for (const n of ['A1', 'A2', 'A3']) {
          tree.children!.push({ uid: n, name: n, folder: true, children: [{ uid: `${n}f`, name: 'f', folder: false, size: 1 }] });
          catalog.upsertDir(s.id, `Chk/${n}`, Date.now(), n);
          catalog.upsertFile(s.id, `Chk/${n}/f`, 1, Date.now(), null, Date.now(), `${n}f`);
          waitFor[`${n}f`] = new Promise<void>((r) => gates.push(r));
        }
        index(tree);
        startCheck(s.id, 'quick');
        await until(() => ['A1f', 'A2f', 'A3f'].every((u) => verifies.includes(u)));
        expect(getDb().prepare("SELECT state, expected FROM drive_check_folders WHERE rel = 'X'").get()).toEqual({ state: 'pending', expected: 0 });
        runAddsX(s);
        for (const g of gates) g();
        await finished();
        expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1, differ: 1 } });
      });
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

/* ---------- changes made on Drive outside the app: Drive's change feed ---------- */

/** Hold the check of these items until the returned function is called. */
const holdItems = (...uids: string[]) => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  for (const u of uids) waitFor[u] = p;
  return open;
};
const times = (uid: string) => verifies.filter((u) => u === uid).length;
const rowOf = (rel: string) => getDb().prepare('SELECT state, gen FROM drive_check_folders WHERE rel = ?').get(rel) as { state: string; gen: number } | undefined;
/** A file changed on Drive (a new revision) outside the app: only the change feed tells. */
const changeOnDrive = (uid: string, parent: string) => {
  byUid.get(uid)!.sha1 = 'f'.repeat(40);
  emit({ uid, parentUid: parent });
};

describe('Check on Drive: changes on Drive during the check (change feed)', () => {
  it('rule 1: the cursor is taken before the first listing and kept with the job, with the set folder’s parents', async () => {
    const s = makeSet(4);
    byUid.set('tgt', { uid: 'tgt', name: 'Backups', folder: true });
    parentOf.set('root', 'tgt');
    emit({ uid: 'unrelated' });
    emit({ uid: 'unrelated2' });
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => verifies.includes('p3'));
    const job = JSON.parse(meta.get(`driveCheckJob:${s.id}`)!);
    expect(job.events).toEqual({ scope: 'vol', cursor: '2', ancestors: ['tgt'] });
    expect(listings).toBeGreaterThan(0);
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true });
  });

  it('rule 2: a file changed outside the app in a folder the check is through is checked again while the check runs', async () => {
    const s = makeSet(6);
    clock(2);
    const open = holdItems('p5');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p5'));
    const before = checkProgress(s.id)!;
    changeOnDrive('b', 'docs');
    // Read and walked again while p5 is still in work: not only at the end.
    await until(() => times('b') === 2);
    const p = checkProgress(s.id)!;
    expect(p.total).toBe(before.total + 1); // b counts again …
    expect(p.checked).toBeGreaterThanOrEqual(before.checked); // … and progress never steps back
    expect(p.checked).toBeLessThanOrEqual(p.total);
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['docs/b.txt'] }, checkedNodes: nodesIn(tree) + 1, total: nodesIn(tree) + 1 });
  });

  it('rule 2: a walk in flight loses a folder that a change sent back (compare and swap): its old results do not count', async () => {
    const s = makeSet(6);
    clock(2);
    const open = holdItems('p5');
    startCheck(s.id, 'quick');
    // p0 … p4 are checked (clean, not committed yet), p5 is in work.
    await until(() => ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'].every((u) => verifies.includes(u)) && active === 1);
    const gen = rowOf('photos')!.gen;
    changeOnDrive('p3', 'photos');
    await until(() => rowOf('photos')!.gen > gen);
    open();
    await finished();
    expect(times('p3')).toBe(2);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['photos/p3.jpg'] } });
  });

  it('rule 2: a listing in flight loses a folder that a change sent back (compare and swap): a file deleted meanwhile is missing', async () => {
    const s = makeSet(4);
    clock(2);
    let answer!: () => void;
    listWait.docs = new Promise<void>((r) => (answer = r));
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => listings >= 3 && verifies.includes('p3')); // docs is listed (with b), the answer waits
    const gen = rowOf('docs')!.gen;
    const docs = byUid.get('docs')!;
    docs.children = docs.children!.filter((c) => c.uid !== 'b');
    byUid.delete('b');
    emit({ uid: 'b', parentUid: 'docs', deleted: true });
    await until(() => rowOf('docs')!.gen > gen);
    answer();
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1 }, samples: { missing: ['docs/b.txt'] } });
  });

  it('rule 2: a change read while a listing is in flight, about nodes the check does not know yet, makes that listing stale', async () => {
    const s = makeSet(4);
    clock(2);
    let answer!: () => void;
    listWait.root = new Promise<void>((r) => (answer = r));
    startCheck(s.id, 'quick');
    await until(() => listings >= 1); // the set's folder is listed (with docs), the answer waits
    // docs leaves the set; its event names docs and a folder outside: nothing the check has mapped yet.
    tree.children = tree.children!.filter((c) => c.uid !== 'docs');
    byUid.set('elsewhere', { uid: 'elsewhere', name: 'Other', folder: true, children: [byUid.get('docs')!] });
    parentOf.set('docs', 'elsewhere');
    emit({ uid: 'docs', parentUid: 'elsewhere' });
    const reads = feed.reads;
    await until(() => feed.reads > reads + 1);
    answer();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1 }, samples: { missing: ['docs'] } });
    expect(lastCheck(s.id)!.counts.unreachable).toBeUndefined();
  });

  it('rule 2: a folder moved out of the set outside the app is sent back and found missing; nothing is checked where it went', async () => {
    const s = makeSet(4);
    clock(2);
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p3'));
    // docs goes elsewhere on Drive (out of the set's folder).
    tree.children = tree.children!.filter((c) => c.uid !== 'docs');
    byUid.set('elsewhere', { uid: 'elsewhere', name: 'Other', folder: true, children: [byUid.get('docs')!] });
    parentOf.set('docs', 'elsewhere');
    emit({ uid: 'docs', parentUid: 'elsewhere' });
    open();
    await finished();
    const r = lastCheck(s.id)!;
    expect(r.ok).toBe(false);
    expect(r.counts).toEqual({ missing: 1 }); // once: its row went with the listing that no longer has it
    expect(r.samples.missing).toEqual(['docs']);
  });

  it('rule 2: a file created outside the app in a folder the check is through is seen', async () => {
    const s = makeSet(4);
    clock(2);
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p3'));
    const x: TNode = { uid: 'x', name: 'x.tmp', folder: false, size: 1 };
    byUid.get('docs')!.children!.push(x);
    byUid.set('x', x);
    parentOf.set('x', 'docs');
    emit({ uid: 'x', parentUid: 'docs' });
    open();
    await finished();
    expect(times('x')).toBe(1);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: { extra: 1 }, samples: { extra: ['docs/x.tmp'] } });
  });

  it('rule 2: what a folder or item found is replaced when it is checked again, never counted twice', async () => {
    const s = makeSet(4);
    tree.children = tree.children!.filter((c) => c.uid !== 'top'); // missing (a finding of the set folder's listing)
    byUid.get('b')!.sha1 = 'f'.repeat(40); // differs (a finding of the item)
    byUid = new Map();
    index(tree);
    clock(2);
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p3'));
    emit({ uid: 'b', parentUid: 'docs' }); // b changed again (still differs)
    emit({ uid: 'docs', parentUid: 'root' }); // docs renamed back and forth: the set folder lists again
    await until(() => times('b') === 2 && listings >= 5);
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1, differ: 1 }, samples: { missing: ['top.bin'], differ: ['docs/b.txt'] } });
  });

  it('rule 2: a folder moved into a folder listed before the change is read: the folder it left is listed again (no false ok)', async () => {
    const s = makeSet(4);
    let open!: () => void;
    listGate.photos = new Promise<void>((r) => (open = r));
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && listings >= 2);
    // docs moves into photos outside the app; photos is listed before the check reads the feed (it reads every 30 s).
    tree.children = tree.children!.filter((c) => c.uid !== 'docs');
    byUid.get('photos')!.children!.push(byUid.get('docs')!);
    parentOf.set('docs', 'photos');
    emit({ uid: 'docs', parentUid: 'photos' });
    open();
    await finished();
    const r = lastCheck(s.id)!;
    expect(r.ok).toBe(false);
    expect(r.counts.missing).toBe(1);
    expect(r.samples.missing).toEqual(['docs']);
  });

  it('rule 2: a parent of the set’s folder sent to the trash outside the app ends the check like a trashed set folder', async () => {
    const s = makeSet(4);
    byUid.set('tgt', { uid: 'tgt', name: 'Backups', folder: true });
    parentOf.set('root', 'tgt');
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => verifies.includes('p3'));
    byUid.get('tgt')!.trashed = true;
    emit({ uid: 'tgt', trashed: true });
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringContaining('in the trash') });
  });

  it('rule 3: a change after the last read of the walk is caught up before the result', async () => {
    const s = makeSet(6);
    const open = holdItems('p5');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p5'));
    changeOnDrive('b', 'docs');
    expect(feed.reads).toBe(0); // nothing read the feed during the walk (it reads every 30 s)
    open();
    await finished();
    expect(times('b')).toBe(2);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 } });
  });

  it('rule 3: Drive that keeps changing the set ends as "Drive changed" after a bounded number of reads, never ok', async () => {
    const s = makeSet(4);
    feed.onRead = () => emit({ uid: 'b', parentUid: 'docs' }); // every read brings a change in docs
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, changed: true, messages: [CHANGED_MESSAGE] });
    expect(feed.reads).toBe(3);
    expect(checkView(s.id).last).toMatchObject({ ok: false, changed: true, failed: false });
  });

  it('rule 4: a refresh of the feed (or a removed tree) is "Drive changed", not ok', async () => {
    const s = makeSet(4);
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => verifies.includes('p3'));
    emit({ kind: 'gap' });
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, changed: true });
  });

  it('rule 4: a cursor Proton no longer knows is "Drive changed", not ok', async () => {
    const s = makeSet(4);
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => verifies.includes('p3'));
    feed.forget = 1e9;
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, changed: true });
  });

  it('rule 4: a feed that fails for a while (outage) is read again, never taken as "no changes"', async () => {
    const s = makeSet(6);
    const open = holdItems('p5');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p5'));
    changeOnDrive('b', 'docs');
    feed.failRead = new DriveError('NETWORK', 'fetch failed');
    feed.onRead = () => {
      if (feed.reads >= 3) feed.failRead = null; // back after two failed reads
    };
    open();
    await finished();
    expect(feed.reads).toBeGreaterThanOrEqual(4);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 } });
  });

  it('rule 4: a feed that keeps failing while Proton answers is "Drive changed"; with Proton unreachable for hours it is an error — never ok', async () => {
    const s = makeSet(4);
    feed.failRead = new DriveError('SERVER', 'HTTP 503');
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, changed: true });

    const t0 = now;
    feed.failRead = null;
    appFeed.reset(); // as after a restart: the next check takes a new cursor without reading
    feed.onRead = () => {
      outage = 1e9; // Proton goes away when the result is due
    };
    startCheck(s.id, 'quick');
    await finished();
    expect((now - t0) / 3600_000).toBeGreaterThan(1.9);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringContaining('could not say what changed') });
  });

  it('rule 5: a check that continues after a restart first reads what changed while it waited', async () => {
    const s = makeSet(40);
    const open = holdItems('p30');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p30'));
    const stopping = suspendChecks(2000);
    open();
    await stopping;
    await checkWorkerForTests();
    changeOnDrive('b', 'docs'); // while the container was down
    let readsBeforeFirstItem = -1;
    onVerify = () => {
      if (readsBeforeFirstItem < 0) readsBeforeFirstItem = feed.reads;
    };
    expect(await resumeChecks()).toBe(true);
    await finished();
    expect(readsBeforeFirstItem).toBe(1);
    expect(times('b')).toBe(2);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, resumed: 1, counts: { differ: 1 } });
  });

  it('rule 5: a job saved before the check followed changes starts over after the restart (nothing counts twice)', async () => {
    const s = makeSet(40);
    script = { p1: [{ type: 'degraded_node', name: 'p1.jpg' }] };
    const open = holdItems('p30');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p30'));
    const stopping = suspendChecks(2000);
    open();
    await stopping;
    await checkWorkerForTests();
    // The job as an earlier build saved it: no cursor, no node table.
    const job = JSON.parse(meta.get(`driveCheckJob:${s.id}`)!);
    delete job.events;
    meta.set(`driveCheckJob:${s.id}`, JSON.stringify(job));
    getDb().exec('DELETE FROM drive_check_nodes');
    const checkedBefore = job.checked;
    expect(checkedBefore).toBeGreaterThan(0);
    const firstRun = verifies.length;
    expect(await resumeChecks()).toBe(true);
    await finished();
    expect(new Set(verifies.slice(firstRun)).size).toBe(nodesIn(tree)); // everything again
    const r = lastCheck(s.id)!;
    expect(r).toMatchObject({ ok: false, counts: { decrypt: 1 }, checkedNodes: checkedBefore + nodesIn(tree), total: checkedBefore + nodesIn(tree) });
  });

  it('review M1: a reset of the app’s feed during the check (a sign-in) does not lose the changes in between', async () => {
    const s = makeSet(6);
    const open = holdItems('p5');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p5'));
    appFeed.reset(); // sign-in: the feed starts anew …
    changeOnDrive('b', 'docs');
    await appFeed.drain('vol'); // … and the app's activity takes the newest event as its cursor (b's change is behind it)
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 } });
  });

  it('review B1: a check that continues with nothing new since its cursor still sees a later change (the feed keeps the cursor)', async () => {
    const s = makeSet(40);
    const open = holdItems('p30');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p30'));
    const stopping = suspendChecks(2000);
    open();
    await stopping;
    await checkWorkerForTests();
    appFeed.reset(); // a new process: the feed has no cursor
    let changed = false;
    onVerify = () => {
      if (changed || !verifies.includes('p31')) return;
      changed = true;
      changeOnDrive('b', 'docs'); // after the resume read (it found nothing)
    };
    expect(await resumeChecks()).toBe(true);
    await finished();
    expect(changed).toBe(true);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 } });
  });

  it('review m5: the set folder moved under another parent during the check, which then goes to the trash: not ok', async () => {
    const s = makeSet(4);
    byUid.set('tgt', { uid: 'tgt', name: 'Backups', folder: true });
    byUid.set('tgt2', { uid: 'tgt2', name: 'Old', folder: true });
    parentOf.set('root', 'tgt');
    const open = holdItems('p3');
    startCheck(s.id, 'quick');
    await until(() => verifies.includes('p3'));
    parentOf.set('root', 'tgt2'); // moved outside the app
    emit({ uid: 'root', parentUid: 'tgt2' });
    byUid.get('tgt2')!.trashed = true; // its new parent goes to the trash (Proton marks only that folder)
    emit({ uid: 'tgt2', trashed: true });
    open();
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, error: expect.stringContaining('in the trash') });
  });

  it('review M2: what other readers of the feed deliver while the check waits is bounded; the check reads it again from its cursor', async () => {
    const s = makeSet(6);
    const open = holdItems('p5');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p5'));
    inboxPeakForTests();
    for (let i = 0; i < 25_000; i++) emit({ uid: `other${i}`, parentUid: 'elsewhere' }); // a big run of another set
    changeOnDrive('b', 'docs');
    await appFeed.drain('vol'); // read by the app's activity while the check waits
    open();
    await finished();
    expect(inboxPeakForTests()).toBeLessThanOrEqual(20_001);
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 } });
  });

  it('review m3: a top-level folder named with an emoji that goes away takes its row and findings with it', async () => {
    const s = makeSet(2);
    const t = Date.now();
    catalog.upsertDir(s.id, 'Chk/📷 pics', t, 'cam');
    catalog.upsertFile(s.id, 'Chk/📷 pics/c.jpg', 3, t, 'c'.repeat(40), t, 'c');
    tree.children!.push({ uid: 'cam', name: '📷 pics', folder: true, children: [{ uid: 'c', name: 'c.jpg', folder: false, size: 3, sha1: 'f'.repeat(40) }] });
    byUid = new Map();
    index(tree);
    clock(2);
    const open = holdItems('p1');
    startCheck(s.id, 'quick');
    await until(() => rowOf('📷 pics')?.state === 'done' && verifies.includes('p1'));
    tree.children = tree.children!.filter((c) => c.uid !== 'cam');
    byUid.delete('cam');
    emit({ uid: 'cam', parentUid: 'root', deleted: true });
    await until(() => !rowOf('📷 pics'));
    open();
    await finished();
    expect(lastCheck(s.id)!.counts).toEqual({ missing: 1 }); // not also "differs" for a file that is no longer there
  });

  it('rule 6: changes made by the app’s own runs only cost time: they never stall the check or end it as "Drive changed"', async () => {
    const s = makeSet(4);
    // Each read brings a change in docs that a run of the set made (the run claimed the set since the last read).
    feed.onRead = () => {
      if (feed.reads > 6) return;
      claimBackupSet(s.id);
      releaseBackupSet(s.id);
      emit({ uid: 'b', parentUid: 'docs' });
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(feed.reads).toBe(7);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
  });

  it('rule 6: a run that changes a file on Drive and in the record during a pause: walked again, no finding', async () => {
    const s = makeSet(6);
    clock(2);
    const open = holdItems('p5');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p5'));
    claimRun(s.id);
    const t = Date.now();
    byUid.get('b')!.sha1 = 'e'.repeat(40);
    catalog.upsertFile(s.id, 'Chk/docs/b.txt', 6, t, 'e'.repeat(40), t, 'b');
    emit({ uid: 'b', parentUid: 'docs' });
    releaseBackupSet(s.id);
    open();
    await finished();
    expect(times('b')).toBe(2);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
  });
});

/* ---------- folders continued in "<name> · part N" ---------- */

/** docs on Drive: a.txt in docs, the given files in "docs · part 2" (and "docs · part 3"); the record knows parts 2 (and 3) unless `byName`. */
function splitDocs(s: { id: string }, o: { part2?: TNode[]; part3?: TNode[]; byName?: boolean } = {}) {
  const docs = byUid.get('docs')!;
  docs.children = docs.children!.filter((c) => c.uid === 'a');
  const b: TNode = { uid: 'b', name: 'b.txt', folder: false, size: 6, sha1: 'b'.repeat(40) };
  tree.children!.push({ uid: 'part2', name: 'docs · part 2', folder: true, children: o.part2 ?? [b] });
  if (o.part3) tree.children!.push({ uid: 'part3', name: 'docs · part 3', folder: true, children: o.part3 });
  if (!o.byName) {
    catalog.addPart(s.id, 'Chk/docs', 2, 'part2');
    if (o.part3) catalog.addPart(s.id, 'Chk/docs', 3, 'part3');
  }
  byUid = new Map();
  index(tree);
}

describe('Check on Drive: folders split into "· part N"', () => {
  it('a file of the record that is in no part is missing', async () => {
    const s = makeSet(2);
    splitDocs(s, { part2: [] });
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1 }, samples: { missing: ['docs/b.txt'] } });
  });

  it('a file in a part that differs from the record is reported', async () => {
    const s = makeSet(2);
    splitDocs(s, { part2: [{ uid: 'b', name: 'b.txt', folder: false, size: 6, sha1: 'f'.repeat(40) }] });
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['docs/b.txt'] } });
  });

  it('a file in a part that the record does not have is "not in the record"', async () => {
    const s = makeSet(2);
    splitDocs(s, {
      part2: [
        { uid: 'b', name: 'b.txt', folder: false, size: 6, sha1: 'b'.repeat(40) },
        { uid: 'x', name: 'x.tmp', folder: false, size: 1 },
      ],
    });
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: { extra: 1 }, samples: { extra: ['docs/x.tmp'] } });
  });

  it('parts the record lost are found by name next to the folder', async () => {
    const s = makeSet(2);
    splitDocs(s, { byName: true, part2: [{ uid: 'b', name: 'b.txt', folder: false, size: 6, sha1: 'f'.repeat(40) }] });
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { differ: 1 }, samples: { differ: ['docs/b.txt'] } });
  });

  it('a subfolder that lives in a part is compared under its real path', async () => {
    const s = makeSet(2);
    const t = Date.now();
    catalog.upsertDir(s.id, 'Chk/docs/sub', t, 'sub');
    catalog.upsertFile(s.id, 'Chk/docs/sub/c.txt', 3, t, 'c'.repeat(40), t, 'c');
    catalog.upsertFile(s.id, 'Chk/docs/sub/d.txt', 3, t, 'd'.repeat(40), t, 'd');
    splitDocs(s, {
      part2: [
        { uid: 'b', name: 'b.txt', folder: false, size: 6, sha1: 'b'.repeat(40) },
        { uid: 'sub', name: 'sub', folder: true, children: [{ uid: 'c', name: 'c.txt', folder: false, size: 3, sha1: 'c'.repeat(40) }] },
      ],
    });
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1 }, samples: { missing: ['docs/sub/d.txt'] } });
    expect(times('c')).toBe(1);
  });

  it('a file a run moves from one part to another during the check is not a finding', async () => {
    const s = makeSet(2);
    splitDocs(s, { part3: [] });
    clock(2);
    let moved = false;
    onVerify = (uid) => {
      if (uid !== 'top' || moved) return;
      moved = true;
      // A run (the set is claimed) moves b.txt from part 2 to part 3 while the check is in work.
      claimRun(s.id);
      const p2 = byUid.get('part2')!;
      const p3 = byUid.get('part3')!;
      const b = p2.children!.pop()!;
      p3.children!.push(b);
      parentOf.set('b', 'part3');
      emit({ uid: 'b', parentUid: 'part3' });
      setTimeout(() => releaseBackupSet(s.id), 5);
    };
    startCheck(s.id, 'quick');
    await finished();
    expect(moved).toBe(true);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
  });

  for (const how of ['trashed', 'moved out of the set'] as const)
    it(`a part ${how} outside the app during the check: what it holds is missing`, async () => {
      const s = makeSet(2);
      splitDocs(s);
      clock(2);
      const open = holdItems('p1');
      startCheck(s.id, 'quick');
      await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p1'));
      if (how === 'trashed') {
        byUid.get('part2')!.trashed = true;
        emit({ uid: 'part2', parentUid: 'root', trashed: true });
      } else {
        tree.children = tree.children!.filter((c) => c.uid !== 'part2');
        byUid.set('elsewhere', { uid: 'elsewhere', name: 'Other', folder: true, children: [byUid.get('part2')!] });
        parentOf.set('part2', 'elsewhere');
        emit({ uid: 'part2', parentUid: 'elsewhere' });
      }
      open();
      await finished();
      expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1 }, samples: { missing: ['docs/b.txt'] } });
    });

  it('review m1: a real folder of the record named "<sibling> · part N" (only files below it in the record) is compared, not taken for a part', async () => {
    const s = makeSet(2);
    const t = Date.now();
    catalog.upsertFile(s.id, 'Chk/docs · part 2/x.txt', 1, t, 'x'.repeat(40), t, 'x');
    tree.children!.push({ uid: 'realpart', name: 'docs · part 2', folder: true, children: [] });
    byUid = new Map();
    index(tree);
    startCheck(s.id, 'quick');
    await finished();
    expect(lastCheck(s.id)).toMatchObject({ ok: false, counts: { missing: 1 }, samples: { missing: ['docs · part 2/x.txt'] } });
  });

  it('a part a run adds while the check runs: the folder is listed and compared again with it', async () => {
    const s = makeSet(2);
    splitDocs(s);
    const open = holdItems('p1');
    startCheck(s.id, 'quick');
    await until(() => rowOf('docs')?.state === 'done' && verifies.includes('p1'));
    // A run continues docs in part 3 with c.txt (record and Drive).
    claimRun(s.id);
    const t = Date.now();
    tree.children!.push({ uid: 'part3', name: 'docs · part 3', folder: true, children: [{ uid: 'c', name: 'c.txt', folder: false, size: 3, sha1: 'c'.repeat(40) }] });
    byUid = new Map();
    index(tree);
    catalog.addPart(s.id, 'Chk/docs', 3, 'part3');
    catalog.upsertFile(s.id, 'Chk/docs/c.txt', 3, t, 'c'.repeat(40), t, 'c');
    emit({ uid: 'part3', parentUid: 'root' });
    emit({ uid: 'c', parentUid: 'part3' });
    releaseBackupSet(s.id);
    open();
    await finished();
    expect(times('c')).toBe(1);
    expect(lastCheck(s.id)).toMatchObject({ ok: true, counts: {} });
  });
});
