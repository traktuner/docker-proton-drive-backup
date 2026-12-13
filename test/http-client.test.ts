import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { ApiClient } from '@/server/proton/vendor/account/apiClient';
import type { SessionCredentials, SessionInfo } from '@/server/proton/vendor/account/sessionCredentials';
import { sdkHttpClient } from '@/server/proton/http-client';

/**
 * The SDK's HTTP path (sdkHttpClient over the vendored account module and ky)
 * against a local server: an expired access token (401) makes the account module
 * refresh the session and repeat the request. The repeat must behave like the
 * first try: a 4xx/5xx comes back as a Response (the SDK reads the status itself),
 * the SDK's timeout still applies, a body is sent again, and it is sent once.
 * With ky 2 the account module's own refresh hook breaks the first two (the repeat
 * throws, and falls back to 10 s), which made the SDK send POSTs twice; sdkHttpClient
 * therefore does the repeat itself. The fake Drive of the engine tests never gets here.
 */
class MemoryCredentials implements SessionCredentials {
  info: SessionInfo = { uid: 'uid-1', accessToken: 'access-OLD', refreshToken: 'refresh-OLD' };
  private cbs: (() => void)[] = [];
  get uid() {
    return this.info.uid;
  }
  get accessToken() {
    return this.info.accessToken;
  }
  get refreshToken() {
    return this.info.refreshToken;
  }
  on(_e: 'sessionInfoChanged', cb: () => void) {
    this.cbs.push(cb);
  }
  isLoggedIn() {
    return true;
  }
  isTelemetryEnabled() {
    return false;
  }
  getUserKeyPassword() {
    return 'k';
  }
  async load() {}
  async setUserKeyPassword() {}
  async setSessionInfo(info: SessionInfo) {
    this.info = info;
    this.cbs.forEach((cb) => cb());
  }
  async setTelemetryEnabled() {}
  async signOut() {}
}

type Reply = { status: number; delayMs?: number; body?: string };
let replyAfterRefresh: Reply;
const hits: { method: string; url: string; token: string; body: string }[] = [];
let base = '';
let lastHeaders: http.IncomingHttpHeaders = {};
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const token = (req.headers.authorization ?? '').replace('Bearer ', '');
  hits.push({ method: req.method!, url: req.url!, token, body });
  lastHeaders = req.headers;
  if (req.url!.startsWith('/drive/reset')) return void req.socket.destroy(); // connection reset, no response
  const send = (r: Reply) => setTimeout(() => res.writeHead(r.status, { 'content-type': 'application/json' }).end(r.body ?? `{"Code":${r.status}}`), r.delayMs ?? 0);
  if (req.url === '/auth/v4/refresh') return send({ status: 200, body: '{"Code":1000,"UID":"uid-1","AccessToken":"access-NEW","RefreshToken":"refresh-NEW"}' });
  if (token === 'access-OLD') return send({ status: 401 });
  send(replyAfterRefresh);
});

let creds: MemoryCredentials;
let client: ReturnType<typeof sdkHttpClient>;
const noop = () => {};

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => void server.close());
beforeEach(() => {
  hits.length = 0;
  creds = new MemoryCredentials();
  const api = new ApiClient({ baseUrl: base, appVersion: 'external-drive-test@1.0.0', credentials: creds, logger: { debug: noop, info: noop, warn: noop, error: noop } } as never);
  client = sdkHttpClient(api, creds);
});
// What the SDK sends with every request (apiService.makeRequest / makeStorageRequest).
const sdkHeaders = () => new Headers({ Accept: 'application/vnd.protonmail.v1+json', 'x-pm-drive-sdk-version': 'js@0.24.0' });
const calls = () => hits.map((h) => `${h.method} ${h.url} ${h.token}`);

describe('SDK HTTP path: the request repeated after a token refresh', () => {
  it('returns a 4xx as a Response and sends the request exactly once more', async () => {
    replyAfterRefresh = { status: 422, body: '{"Code":2500,"Error":"A file or folder with that name already exists"}' };
    const res = await client.fetchJson({ url: `${base}/drive/v2/volumes/v/folders`, method: 'POST', json: { Name: 'x' }, headers: sdkHeaders(), timeoutMs: 30_000 });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ Code: 2500 }); // the SDK reads this body
    expect(calls()).toEqual(['POST /drive/v2/volumes/v/folders access-OLD', 'POST /auth/v4/refresh access-OLD', 'POST /drive/v2/volumes/v/folders access-NEW']);
    expect(hits[2].body).toBe('{"Name":"x"}');
    expect(creds.info).toMatchObject({ accessToken: 'access-NEW', refreshToken: 'refresh-NEW' }); // rotated tokens reach the session store
  });

  it('returns a 5xx or 429 as a Response too (the SDK applies its own retry and back-off)', async () => {
    for (const status of [429, 502]) {
      hits.length = 0;
      await creds.setSessionInfo({ uid: 'uid-1', accessToken: 'access-OLD', refreshToken: 'refresh-OLD' }); // expired again
      replyAfterRefresh = { status };
      const res = await client.fetchJson({ url: `${base}/drive/x`, method: 'POST', json: {}, headers: sdkHeaders(), timeoutMs: 30_000 });
      expect(res.status).toBe(status);
      expect(calls().filter((c) => c.startsWith('POST /drive/x'))).toHaveLength(2);
    }
  });

  it("keeps the SDK's timeout on the repeat", async () => {
    replyAfterRefresh = { status: 200, delayMs: 1_500 };
    const t0 = Date.now();
    await expect(client.fetchJson({ url: `${base}/drive/slow`, method: 'GET', headers: sdkHeaders(), timeoutMs: 300 })).rejects.toThrow(/timed out/i);
    expect(Date.now() - t0).toBeLessThan(1_400);
  });

  it('gives the folder-size request a long timeout (Proton computes it on huge trees)', async () => {
    replyAfterRefresh = { status: 200, delayMs: 700 };
    process.env.PDB_FOLDER_SIZE_TIMEOUT_MS = '5000';
    try {
      const res = await client.fetchJson({ url: `${base}/drive/volumes/v/folders/f/calculate-descendents-size`, method: 'GET', headers: sdkHeaders(), timeoutMs: 300 });
      expect(res.status).toBe(200);
    } finally {
      delete process.env.PDB_FOLDER_SIZE_TIMEOUT_MS;
    }
  });

  it('sends a block upload body (FormData) again on the repeat', async () => {
    replyAfterRefresh = { status: 200 };
    const form = new FormData();
    form.append('Block', new Blob([new Uint8Array(64 * 1024).fill(7)]), 'blob');
    const res = await client.fetchBlob({ url: `${base}/storage/blocks`, method: 'POST', body: form, headers: sdkHeaders(), timeoutMs: 30_000 });
    expect(res.status).toBe(200);
    const uploads = hits.filter((h) => h.url === '/storage/blocks');
    expect(uploads).toHaveLength(2);
    const block = '\x07'.repeat(64 * 1024);
    for (const u of uploads) expect(u.body).toContain(block); // the whole block, both times
  });

  it('refreshes once for concurrent 401s and repeats each request once', async () => {
    replyAfterRefresh = { status: 200 };
    const res = await Promise.all([1, 2, 3].map((n) => client.fetchJson({ url: `${base}/drive/p${n}`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 })));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls().filter((c) => c.startsWith('POST /auth/v4/refresh'))).toHaveLength(1);
    for (const n of [1, 2, 3]) expect(calls().filter((c) => c.startsWith(`GET /drive/p${n} `))).toEqual([`GET /drive/p${n} access-OLD`, `GET /drive/p${n} access-NEW`]);
  });

  it('sends the session headers and the app headers', async () => {
    replyAfterRefresh = { status: 200 };
    await creds.setSessionInfo({ uid: 'uid-1', accessToken: 'access-NEW', refreshToken: 'refresh-NEW' });
    await client.fetchJson({ url: `${base}/drive/h`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 });
    expect(lastHeaders).toMatchObject({ 'x-pm-uid': 'uid-1', authorization: 'Bearer access-NEW', 'x-pm-appversion': 'external-drive-test@1.0.0', 'x-pm-drive-sdk-version': 'js@0.24.0' });
  });
});

describe('SDK HTTP path: retries belong to the SDK', () => {
  it('sends a failed request once: no ky retry (and no request clone) under the SDK retry', async () => {
    // ky retries network errors of GETs twice by default, and clones every request
    // body for that, also 4 MiB blocks. The SDK already retries network errors itself.
    await creds.setSessionInfo({ uid: 'uid-1', accessToken: 'access-NEW', refreshToken: 'refresh-NEW' });
    await expect(client.fetchJson({ url: `${base}/drive/reset`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 })).rejects.toThrow();
    expect(calls().filter((c) => c.startsWith('GET /drive/reset'))).toHaveLength(1);
  });
});
