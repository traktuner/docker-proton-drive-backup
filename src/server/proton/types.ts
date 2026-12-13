/**
 * The contract between the app and the Proton SDK boundary.
 *
 * Everything on the app side (engine, routes, tests) depends only on these
 * types. The SDK itself, the crypto package and the vendored account module are
 * imported in exactly one place, src/server/proton/runtime.ts, which is bundled
 * into one server-side module (see scripts/build-proton.mjs). An SDK update that
 * changes behaviour therefore surfaces as a type or contract-test failure here,
 * not somewhere inside the engine.
 */

export type NodeKind = 'file' | 'folder';

export interface RemoteNode {
  uid: string;
  parentUid: string | null;
  /** Decrypted name; null if Drive returned a name we could not decrypt. */
  name: string | null;
  kind: NodeKind;
  /** Claimed (plaintext) size of the active revision, files only. */
  size: number | null;
  /** Claimed modification time of the active revision (ms), files only. */
  mtimeMs: number | null;
  /** Claimed SHA-1 of the active revision, files only. */
  sha1: string | null;
  mediaType: string | null;
  trashed: boolean;
}

/**
 * Error codes the engine acts on. Only NOT_FOUND means "Drive confirmed this
 * does not exist". Every other code — including network, auth, rate limit and
 * decryption failures — must be treated as "unknown", never as "missing".
 */
export type DriveErrorCode =
  | 'NOT_FOUND'
  | 'NAME_CONFLICT'
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_MISMATCH'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'INTEGRITY'
  | 'DECRYPTION'
  | 'QUOTA'
  /** The Drive folder holds the maximum number of items Proton allows (200300). */
  | 'FOLDER_FULL'
  /** Folder nesting deeper than Proton allows (200301). */
  | 'TOO_DEEP'
  /** File larger than the account's plan allows (200003). */
  | 'FILE_TOO_LARGE'
  | 'INVALID_NAME'
  | 'CANCELLED'
  | 'SERVER'
  | 'UNKNOWN';

export class DriveError extends Error {
  readonly code: DriveErrorCode;
  /** For NAME_CONFLICT: the uid of the node that already has the name. */
  readonly existingUid?: string;
  /** For NAME_CONFLICT: true if the existing node is an unfinished upload (draft). */
  readonly existingIsDraft?: boolean;
  constructor(code: DriveErrorCode, message: string, extra: { existingUid?: string; existingIsDraft?: boolean; cause?: unknown } = {}) {
    super(message, { cause: extra.cause });
    this.name = 'DriveError';
    this.code = code;
    this.existingUid = extra.existingUid;
    this.existingIsDraft = extra.existingIsDraft;
  }
}

/** Works across module instances (no instanceof across the bundle boundary). */
export function driveErrorCode(e: unknown): DriveErrorCode | null {
  const x = e as { name?: string; code?: unknown } | null;
  return x && x.name === 'DriveError' && typeof x.code === 'string' ? (x.code as DriveErrorCode) : null;
}

export interface LocalFile {
  abs: string;
  size: number;
  mtimeMs: number;
}

export interface UploadOptions {
  mediaType: string;
  /** Generate Drive thumbnails for images (decodes the image once). */
  thumbnails: boolean;
  signal?: AbortSignal;
  /** Called with the cumulative number of bytes read from disk. */
  onProgress?: (bytes: number) => void;
  /** Awaited before every chunk read from disk (upload speed limit). */
  throttle?: (bytes: number) => Promise<void>;
  /** Replace an unfinished upload (draft) another client left under this name. */
  overrideDraft?: boolean;
  /**
   * SHA-1 the content must have (hex). The SDK checks what it uploaded and fails
   * with INTEGRITY on a mismatch: the file changed between hashing and upload.
   */
  expectedSha1?: string;
}

export interface UploadResult {
  nodeUid: string;
  revisionUid: string;
  /** SHA-1 of exactly the bytes that were uploaded (computed in the same read). */
  sha1: string;
}

/** The Drive operations the app uses. Implemented by the SDK runtime and by test fakes. */
export interface DriveService {
  /** When Proton last answered 429 (rate limit), epoch ms; 0 = never. */
  rateLimitedAt?(): number;
  /** Since when Proton has been unreachable (network outage, requests are waiting), epoch ms; 0 = reachable. */
  offlineSince?(): number;
  /** The "My files" root folder. */
  root(): Promise<RemoteNode>;
  /** Fresh node metadata, or null if Drive confirms the node does not exist. */
  getNode(uid: string): Promise<RemoteNode | null>;
  /**
   * getNode for many uids in few requests: uid → node, or null where Drive confirms
   * it does not exist. A uid missing from the map is unknown (never "gone").
   */
  getNodes?(uids: string[]): Promise<Map<string, RemoteNode | null>>;
  /** Children of a folder (not trashed), streamed page by page. */
  children(folderUid: string, signal?: AbortSignal): AsyncIterable<RemoteNode>;
  /**
   * Create a folder; if a FOLDER with that name already exists, return it.
   * `created`: true only if this call made a new (empty) folder, false if it returned
   * an existing one; absent if the implementation cannot tell (treated as unknown).
   */
  createFolder(parentUid: string, name: string): Promise<RemoteNode & { created?: boolean }>;
  /** Upload a new file. Throws DriveError NAME_CONFLICT (with existingUid) if the name is taken. */
  uploadNew(parentUid: string, name: string, file: LocalFile, opts: UploadOptions): Promise<UploadResult>;
  /** Upload a new revision of an existing file node. */
  uploadRevision(nodeUid: string, file: LocalFile, opts: UploadOptions): Promise<UploadResult>;
  /** Move nodes to the Drive trash (restorable). */
  trash(uids: string[]): Promise<{ uid: string; ok: boolean; error?: string; code?: DriveErrorCode }[]>;
  rename(uid: string, newName: string): Promise<RemoteNode>;
  /** Revisions of a file node, newest first (restore/diagnostics; not used by runs). */
  revisions?(uid: string): Promise<{ uid: string; active: boolean; size: number | null; sha1: string | null; created: number }[]>;
  /** Download one revision to a local file, verified by the SDK. Returns bytes written. */
  download?(revisionUid: string, destPath: string): Promise<number>;
  /** One revision, verified by the SDK, chunk by chunk (no temp file). Returns bytes. */
  downloadRevision?(revisionUid: string, write: (chunk: Uint8Array) => Promise<void>, signal?: AbortSignal): Promise<number>;
  /** Make an earlier revision the current one again (a new revision is not uploaded). */
  restoreRevision?(revisionUid: string): Promise<void>;

  /* ---- Used by Versioned sets (src/server/archive). Optional so older fakes still type-check. ---- */

  /** Delete trashed nodes permanently (they must be in the trash already). */
  deleteNodes?(uids: string[]): Promise<NodeOpResult[]>;
  /** Bring trashed nodes back to where they were. */
  restoreNodes?(uids: string[]): Promise<NodeOpResult[]>;
  /** Move nodes into another folder. */
  moveNodes?(uids: string[], parentUid: string): Promise<NodeOpResult[]>;
  /** Copy nodes into a folder, optionally under a new name; done on the server (no upload). */
  copyNodes?(items: { uid: string; name?: string }[], parentUid: string): Promise<(NodeOpResult & { newUid?: string })[]>;
  /**
   * The bytes [offset, offset + length) of the active revision of a file, through
   * the SDK's seekable stream (not verified against the manifest signature; the
   * caller verifies). Shorter only at the end of the file.
   */
  readRange?(nodeUid: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** Size of everything below a folder, computed by Proton (one request; includes trashed items). */
  folderSize?(uid: string, signal?: AbortSignal): Promise<{ size: number; descendants: number }>;
  /** The whole active revision, verified by the SDK (block hashes, manifest), chunk by chunk. Returns bytes. */
  downloadNode?(nodeUid: string, write: (chunk: Uint8Array) => Promise<void>, signal?: AbortSignal): Promise<number>;
}

export interface NodeOpResult {
  uid: string;
  ok: boolean;
  error?: string;
  code?: DriveErrorCode;
}

export interface AccountInfo {
  userId: string;
  email: string | null;
  displayName: string | null;
  maxSpace: number;
  usedSpace: number;
  driveUsed: number;
}

export type LoginState = 'idle' | 'awaiting' | 'authenticated' | 'failed';

export interface LoginStatus {
  state: LoginState;
  signInUrl?: string;
  error?: string;
}

export interface Versions {
  /** App release version (package.json). */
  app: string;
  /** x-pm-appversion sent to Proton. */
  appVersionHeader: string;
  /** @protontech/drive-sdk version (from the package itself). */
  sdk: string;
  /** Upstream tag and commit the vendored account module comes from. */
  sdkTag: string;
  sdkCommit: string;
  crypto: string;
}

/** What the SDK told us about required/suggested client updates (x-pm-drive-*requirements headers). */
export interface UpdateNotice {
  kind: 'required' | 'suggested' | 'unsupported-feature';
  message: string;
  at: number;
}

export interface ProtonRuntime {
  versions: Versions;
  drive: DriveService;
  /** True if a session is loaded (does not contact Proton). */
  hasSession(): boolean;
  /**
   * Verify the session against Proton (refreshing tokens if needed). Returns the
   * account, null if Proton definitively rejected the session, and throws on
   * transient failures (network, 5xx) so callers never mistake a blip for a logout.
   */
  account(force?: boolean): Promise<AccountInfo | null>;
  login: {
    start(): Promise<LoginStatus>;
    status(): LoginStatus;
    cancel(): void;
  };
  logout(): Promise<void>;
  /** Drop cached Drive metadata (entities + our name index). Never touches the session. */
  clearCaches(): Promise<void>;
  /** Subscribe to Drive events once logged in (keeps caches coherent). */
  startEvents(): Promise<void>;
  /** Stop event polling while idle (and drop the entity cache it kept coherent). */
  pauseEvents(): Promise<void>;
  /** keys: OpenPGP keys held by the crypto endpoint (stays near the cache sizes; growth = a key leak). */
  cacheStats(): { entities: number; entitiesBytes?: number; crypto: number; keys?: number; events: boolean };
  /**
   * Called by the runtime when Drive reports changes under a folder (cache invalidation):
   * with the folder, and with the changed node itself; `change` is the event ('*': a gap,
   * anything may have changed).
   */
  onFolderChanged(cb: (folderUid: string, change?: DriveChange) => void): void;
  /** Drive's change feed of the app (one cursor per scope; see event-feed.ts). */
  events?: import('./event-feed').EventFeed;
  /** Read the change feed of My files up to now (before a run reads from the cache). */
  drainEvents?(): Promise<void>;
  /** Called whenever the runtime concludes the session is gone (refresh rejected). */
  onSessionLost(cb: () => void): void;
  notices(): UpdateNotice[];
  /** Proton API requests since start, by method + endpoint (ids masked). */
  requestStats(): { total: number; byEndpoint: Record<string, number>; byStatus?: Record<string, number> };
  /** The SDK's telemetry metrics, aggregated (uploads, downloads, crypto, errors). */
  sdkMetrics?(): Record<string, unknown>;
  /**
   * "Check on Drive" as single steps (the SDK diagnostic's per-node checks), so the
   * app walks the tree itself: checkpoints, pauses, several nodes at a time.
   */
  openCheck?(o: { content: 'peakOnly' | true; signal?: AbortSignal }): CheckSession;
  dispose(): Promise<void>;
}

export interface RuntimeOptions {
  /** Directory holding auth-session.json (PROTON_DRIVE_CACHE_DIR, default /data/proton). */
  sessionDir: string;
  appVersion: string;
  /** Short git sha of the app build, appended as SemVer build metadata. */
  appBuild?: string;
  baseUrl?: string;
  /** Persistent per-installation client uid (stored by the app). */
  clientUid: string;
  /** Max concurrent thumbnail decodes (memory bound). */
  thumbnailConcurrency?: number;
  /** LRU sizes of the SDK caches (decrypted node metadata / keys). */
  entityCacheSize?: number;
  cryptoCacheSize?: number;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
}

/** The tree a check expects (SDK diagnostic ExpectedTreeNode). */
export interface ExpectedNode {
  name: string;
  expectedSha1?: string;
  expectedSizeInBytes?: number;
  children?: ExpectedNode[];
}

/** A node seen by a check session (the SDK node stays inside the runtime). */
export interface CheckNode {
  uid: string;
  /** null when the name cannot be decrypted. */
  name: string | null;
  folder: boolean;
  /** In the Drive trash (getNode also returns trashed nodes). */
  trashed?: boolean;
  parentUid?: string | null;
  /** The node's change feed (the SDK's treeEventScopeId). */
  scope?: string;
}

/** One entry of Drive's change feed (the SDK's iterateEvents), reduced to what the check needs. */
export type CheckEvent =
  | { kind: 'node'; id: string; uid: string; parentUid?: string; trashed?: boolean; deleted?: boolean }
  /** The feed moves on without a node change (FastForward). */
  | { kind: 'skip'; id: string }
  /** The changes cannot be told one by one (TreeRefresh, TreeRemove, a kind this build does not know). */
  | { kind: 'gap'; id: string };

/** A node change from Drive's change feed, as the folder callbacks get it. */
export interface DriveChange {
  uid: string;
  parentUid?: string;
  trashed?: boolean;
  deleted?: boolean;
}

/** One fresh SDK client without an entity cache: every node comes from the server. */
export interface CheckSession {
  node(uid: string, signal?: AbortSignal): Promise<CheckNode>;
  children(folder: CheckNode, signal?: AbortSignal): Promise<CheckNode[]>;
  /** Signatures, metadata, expected name/size/SHA-1 and content (first block or all). */
  verify(node: CheckNode, expected?: ExpectedNode, signal?: AbortSignal): Promise<VerifyTreeResult[]>;
  /** The walk is done with these nodes (memory). Each node()/children() result is released once. */
  release(nodes: CheckNode[]): void;
  dispose(): void;
}

/** One finding of the SDK diagnostic, reduced to safe fields. */
export interface VerifyTreeResult {
  type: string;
  nodeUid?: string;
  parentUid?: string;
  name?: string;
  expected?: { sha1?: string; size?: number };
  claimed?: { sha1?: string; size?: number };
  detail?: string;
}
