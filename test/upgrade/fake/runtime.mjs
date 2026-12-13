// Fake Proton SDK runtime for the NEW image in the upgrade acceptance test.
// Implements the same ProtonRuntime contract as src/server/proton/runtime.ts
// (selected via PROTON_RUNTIME), against the shared fake Drive the CLI-era image
// wrote. The session file is the real auth-session.json; the first account check
// "refreshes" the tokens (rotates at-N → at-N+1) exactly like the SDK's refresh
// hook would, so the rollback test sees a session that changed under the new image.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { load as rawLoad, save, op, child, add, withLock, DIR } from './state.mjs';
const load = () => withLock(rawLoad);

class DriveError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'DriveError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export async function createRuntime(opts) {
  const file = path.join(opts.sessionDir, 'auth-session.json');
  const readSession = () => {
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      return s?.session?.accessToken && s.userKeyPassword ? s : null;
    } catch {
      return null;
    }
  };
  const writeSession = (s) => {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  let refreshed = false;
  const view = (n) => {
    const r = n.revisions[n.revisions.length - 1];
    return {
      uid: n.uid,
      parentUid: n.parentUid,
      name: n.name,
      kind: n.kind,
      size: n.kind === 'file' ? (r?.size ?? null) : null,
      mtimeMs: n.kind === 'file' ? (r?.mtimeMs ?? null) : null,
      sha1: n.kind === 'file' ? (r?.sha1 ?? null) : null,
      mediaType: null,
      trashed: !!n.trashed,
    };
  };
  const need = () => {
    if (!readSession()) throw new DriveError('UNAUTHENTICATED', 'Proton login required');
  };
  // Every mutation is one synchronous read-modify-write under the state lock, so
  // concurrent uploads of this process (and nothing else) can never lose updates.
  const mutate = (fn) => withLock(() => { const st = rawLoad(); const out = fn(st); save(st); return out; });
  // Content is kept next to the state (Versioned sets read it back); file-mode
  // tests only look at the metadata.
  const BLOBS = path.join(DIR, 'blobs');
  const blobOf = (uid, rev) => path.join(BLOBS, `${uid}.${rev}`);
  const putRevision = (n, f, o) => {
    const buf = fs.readFileSync(f.abs);
    o.onProgress?.(buf.length);
    const sha1 = createHash('sha1').update(buf).digest('hex');
    if (o.expectedSha1 && o.expectedSha1 !== sha1) throw new DriveError('INTEGRITY', 'content does not match the expected SHA-1');
    n.revisions.push({ size: buf.length, mtimeMs: Math.round(f.mtimeMs), sha1 });
    fs.mkdirSync(BLOBS, { recursive: true });
    fs.writeFileSync(blobOf(n.uid, n.revisions.length), buf);
    return { nodeUid: n.uid, revisionUid: `${n.uid}:${n.revisions.length}`, sha1 };
  };
  const content = (uid) => {
    const n = load().nodes[uid];
    if (!n || n.kind !== 'file' || !n.revisions.length) throw new DriveError('NOT_FOUND', 'not found');
    try {
      return fs.readFileSync(blobOf(uid, n.revisions.length));
    } catch {
      throw new DriveError('NOT_FOUND', 'no content');
    }
  };
  const nodeOp = (kind, fn) => async (uids, ...rest) => {
    need();
    return mutate((st) =>
      uids.map((uid) => {
        const n = st.nodes[uid];
        if (!n) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' };
        op('sdk', kind, { uid, name: n.name });
        return fn(st, n, ...rest) ?? { uid, ok: true };
      }),
    );
  };

  const drive = {
    async root() {
      need();
      return view(load().nodes.root);
    },
    async getNode(uid) {
      need();
      const n = load().nodes[uid];
      op('sdk', 'getNode', { uid });
      return n ? view(n) : null;
    },
    async getNodes(uids) {
      need();
      const st = load();
      op('sdk', 'getNodes', { count: uids.length });
      return new Map(uids.map((uid) => [uid, st.nodes[uid] ? view(st.nodes[uid]) : null]));
    },
    async *children(uid) {
      need();
      const st = load();
      op('sdk', 'children', { uid });
      for (const n of Object.values(st.nodes)) if (n.parentUid === uid && !n.trashed) yield view(n);
    },
    async createFolder(parentUid, name) {
      need();
      return mutate((st) => {
        const ex = child(st, parentUid, name);
        if (ex) {
          if (ex.kind === 'folder') return { ...view(ex), created: false };
          throw new DriveError('NAME_CONFLICT', 'exists', { existingUid: ex.uid });
        }
        const n = add(st, parentUid, name, 'folder');
        op('sdk', 'createFolder', { name });
        return { ...view(n), created: true };
      });
    },
    async uploadNew(parentUid, name, f, o) {
      need();
      return mutate((st) => {
        const ex = child(st, parentUid, name);
        if (ex) throw new DriveError('NAME_CONFLICT', 'exists', { existingUid: ex.uid });
        const n = add(st, parentUid, name, 'file');
        op('sdk', 'uploadNew', { uid: n.uid, name });
        return putRevision(n, f, o);
      });
    },
    async uploadRevision(uid, f, o) {
      need();
      return mutate((st) => {
        const n = st.nodes[uid];
        if (!n || n.trashed) throw new DriveError('NOT_FOUND', 'not found');
        op('sdk', 'uploadRevision', { uid, name: n.name });
        return putRevision(n, f, o);
      });
    },
    async trash(uids) {
      need();
      return mutate((st) =>
        uids.map((uid) => {
          const n = st.nodes[uid];
          if (!n) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' };
          n.trashed = true;
          op('sdk', 'trash', { uid, name: n.name });
          return { uid, ok: true };
        }),
      );
    },
    deleteNodes: nodeOp('delete', (st, n) => {
      if (!n.trashed) return { uid: n.uid, ok: false, error: 'not in trash', code: 'UNKNOWN' };
      const drop = (uid) => {
        for (const c of Object.values(st.nodes)) if (c.parentUid === uid) drop(c.uid);
        const x = st.nodes[uid];
        for (let i = 1; i <= (x?.revisions.length ?? 0); i++) fs.rmSync(blobOf(uid, i), { force: true });
        delete st.nodes[uid];
      };
      drop(n.uid);
    }),
    restoreNodes: nodeOp('restore', (st, n) => {
      n.trashed = false;
    }),
    moveNodes: nodeOp('move', (st, n, parentUid) => {
      n.parentUid = parentUid;
    }),
    async copyNodes(items, parentUid) {
      need();
      return mutate((st) =>
        items.map(({ uid, name }) => {
          const src = st.nodes[uid];
          if (!src) return { uid, ok: false, error: 'not found', code: 'NOT_FOUND' };
          const copy = (s0, parent, nm) => {
            const n = add(st, parent, nm, s0.kind);
            n.revisions = s0.revisions.slice(-1).map((r) => ({ ...r }));
            for (const c of Object.values(st.nodes)) if (c.parentUid === s0.uid && !c.trashed) copy(c, n.uid, c.name);
            return n;
          };
          const n = copy(src, parentUid, name ?? src.name);
          op('sdk', 'copy', { uid, name: n.name });
          return { uid, ok: true, newUid: n.uid };
        }),
      );
    },
    async folderSize(uid) {
      need();
      const st = load();
      op('sdk', 'folderSize', { uid });
      let size = 0;
      let descendants = 0;
      const walk = (p) => {
        for (const n of Object.values(st.nodes)) if (n.parentUid === p) {
          descendants++;
          size += n.revisions.reduce((a, r) => a + r.size, 0);
          walk(n.uid);
        }
      };
      walk(uid);
      return { size, descendants };
    },
    async readRange(uid, offset, length) {
      need();
      op('sdk', 'readRange', { uid });
      return new Uint8Array(content(uid).subarray(offset, offset + length));
    },
    async downloadNode(uid, write) {
      need();
      op('sdk', 'downloadNode', { uid });
      const buf = content(uid);
      for (let i = 0; i < buf.length; i += 4 << 20) await write(new Uint8Array(buf.subarray(i, i + (4 << 20))));
      return buf.length;
    },
    async rename(uid, name) {
      need();
      op('sdk', 'rename', { uid, name });
      return mutate((st) => {
        st.nodes[uid].name = name;
        return view(st.nodes[uid]);
      });
    },
  };

  return {
    versions: { app: opts.appVersion, appVersionHeader: 'external-drive-traktuner_proton_drive_backup@fake', sdk: 'fake', sdkTag: 'fake', sdkCommit: 'fake', crypto: 'fake' },
    drive,
    hasSession: () => !!readSession(),
    async account() {
      const s = readSession();
      if (!s) return null;
      if (!refreshed && process.env.FAKE_REFRESH !== '0') {
        // What the SDK's refresh hook does on a 401: new access AND refresh token,
        // persisted in place (cachePassword and other fields preserved).
        refreshed = true;
        const n = Number(s.session.accessToken.split('-')[1]) + 1;
        writeSession({ ...s, session: { ...s.session, accessToken: `at-${n}`, refreshToken: `rt-${n}` } });
        op('sdk', 'refresh', { to: n });
      }
      return { userId: 'user-1', email: 'test@example.com', displayName: 'Test', maxSpace: 1e12, usedSpace: 1, driveUsed: 1 };
    },
    login: {
      async start() {
        setTimeout(() => {
          writeSession({ cachePassword: 'cp2', userKeyPassword: 'ukp', session: { uid: 'sess-2', accessToken: 'at-0', refreshToken: 'rt-0' } });
        }, 300);
        return { state: 'awaiting', signInUrl: 'https://account.proton.me/desktop/login#fake' };
      },
      status: () => ({ state: readSession() ? 'authenticated' : 'idle' }),
      cancel() {},
    },
    async logout() {
      fs.rmSync(file, { force: true });
    },
    async clearCaches() {},
    async startEvents() {},
    async pauseEvents() {},
    cacheStats: () => ({ entities: 0, crypto: 0, events: false }),
    onFolderChanged() {},
    onSessionLost() {},
    notices: () => [],
    requestStats: () => ({ total: 0, byEndpoint: {} }),
    async dispose() {},
  };
}
