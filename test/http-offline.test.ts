import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { ApiClient } from '@/server/proton/vendor/account/apiClient';
import type { SessionCredentials, SessionInfo } from '@/server/proton/vendor/account/sessionCredentials';
import { sdkHttpClient, isConnectivityError } from '@/server/proton/http-client';
import { networkWait } from '@/server/network-wait';

/**
 * F9: a network outage (router restart, DNS down) must not throw away a running
 * upload. Inside a backup run (networkWait scope) the SDK's requests that cannot
 * connect are sent again until the network is back, within a bound per host; the
 * request's abort or the run's cancel ends the wait at once; everything that is not a
 * connectivity failure, requests outside a run, and requests that act on a check made
 * just before (trash, delete, move, rename, copy), fail as before.
 */
/** As a backup run does it (engine.ts runSet). */
const inRun = <T>(fn: () => Promise<T>, signal?: AbortSignal) => networkWait.run({ signal }, fn);
class MemoryCredentials implements SessionCredentials {
  info: SessionInfo = { uid: 'uid-1', accessToken: 'access-1', refreshToken: 'refresh-1' };
  loggedIn = true;
  get uid() {
    return this.info.uid;
  }
  get accessToken() {
    return this.info.accessToken;
  }
  get refreshToken() {
    return this.info.refreshToken;
  }
  on() {}
  isLoggedIn() {
    return this.loggedIn;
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
  }
  async setTelemetryEnabled() {}
  async signOut() {}
}

const hits: { method: string; url: string; bytes: number; token?: string }[] = [];
const server = http.createServer(async (req, res) => {
  let bytes = 0;
  for await (const c of req) bytes += (c as Buffer).length;
  const token = (req.headers.authorization ?? '').replace('Bearer ', '');
  hits.push({ method: req.method!, url: req.url!, bytes, ...(req.url!.includes('auth') && { token }) });
  if (req.url!.startsWith('/drive/reset') || req.url!.startsWith('/core/reset')) return void req.socket.destroy();
  if (req.url === '/auth/v4/refresh') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"Code":1000,"UID":"uid-1","AccessToken":"access-2","RefreshToken":"refresh-2"}');
  if (req.url!.startsWith('/drive/auth-check') && token === 'access-1') return void res.writeHead(401, { 'content-type': 'application/json' }).end('{"Code":401}');
  res.writeHead(200, { 'content-type': 'application/json' }).end('{"Code":1000}');
});
let port = 0;
let base = '';
const up = () => new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
const down = () =>
  new Promise<void>((r) => {
    server.close(() => r());
    server.closeAllConnections(); // keep-alive sockets too: the client must really fail to connect
  });

const noop = () => {};
let client: ReturnType<typeof sdkHttpClient>;
let creds: MemoryCredentials;
const sdkHeaders = () => new Headers({ Accept: 'application/vnd.protonmail.v1+json', 'x-pm-drive-sdk-version': 'js@0.25.0' });
const block = () => {
  const form = new FormData();
  form.append('Block', new Blob([new Uint8Array(256 * 1024).fill(9)]), 'blob');
  return form;
};

beforeAll(async () => {
  await up();
  port = (server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => void server.close());
beforeEach(async () => {
  hits.length = 0;
  process.env.PDB_OFFLINE_RETRY_MS = '50';
  if (!server.listening) await up();
  creds = new MemoryCredentials();
  client = sdkHttpClient(new ApiClient({ baseUrl: base, appVersion: 'external-drive-test@1.0.0', credentials: creds, logger: { debug: noop, info: noop, warn: noop, error: noop } } as never), creds);
});
afterEach(async () => {
  delete process.env.PDB_OFFLINE_RETRY_MS;
  delete process.env.PDB_OFFLINE_WAIT_MINUTES;
  if (!server.listening) await up();
});

describe('connectivity failures are waited out (bounded)', () => {
  it('a block upload sent while the network is down completes once it is back: one request, whole body, no failure', async () => {
    await down();
    const t0 = Date.now();
    const p = inRun(() => client.fetchBlob({ url: `${base}/storage/blocks`, method: 'POST', body: block(), headers: sdkHeaders(), timeoutMs: 30_000 }));
    await new Promise((r) => setTimeout(r, 800));
    expect(client.offlineSince()).toBeGreaterThanOrEqual(t0); // the engine shows "waiting for the network"
    expect(hits).toHaveLength(0);
    await up();
    const res = await p;
    expect(res.status).toBe(200);
    expect(hits).toEqual([{ method: 'POST', url: '/storage/blocks', bytes: expect.any(Number) }]);
    expect(hits[0].bytes).toBeGreaterThan(256 * 1024); // the whole block arrived, once
    expect(client.offlineSince()).toBe(0);
  });

  it('gives up with a clear error once the outage lasts longer than the bound', async () => {
    process.env.PDB_OFFLINE_WAIT_MINUTES = '0.01'; // 600 ms
    await down();
    const t0 = Date.now();
    const err = await inRun(() => client.fetchJson({ url: `${base}/drive/v2/volumes/v/files`, method: 'POST', json: {}, headers: sdkHeaders(), timeoutMs: 30_000 })).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Proton unreachable for \d+ min \(network offline\), giving up/);
    expect(err.name).toBe('NetworkError'); // the SDK handles it like any network error, as before
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it('PDB_OFFLINE_WAIT_MINUTES=0 turns the wait off', async () => {
    process.env.PDB_OFFLINE_WAIT_MINUTES = '0';
    await down();
    const t0 = Date.now();
    await expect(inRun(() => client.fetchJson({ url: `${base}/drive/x`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 }))).rejects.toThrow(/network error/i);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('an abort ends the wait at once', async () => {
    process.env.PDB_OFFLINE_RETRY_MS = '60000'; // a wait the abort must cut short
    await down();
    const ctrl = new AbortController();
    const p = inRun(() => client.fetchBlob({ url: `${base}/storage/blocks`, method: 'POST', body: block(), headers: sdkHeaders(), timeoutMs: 30_000, signal: ctrl.signal }));
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    ctrl.abort();
    const err = await p.catch((e) => e);
    expect(err.name).toBe('AbortError'); // the SDK stops at once on this name
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it("the run's cancel ends every wait of the run at once, also of requests without their own signal", async () => {
    process.env.PDB_OFFLINE_RETRY_MS = '60000';
    await down();
    const run = new AbortController();
    const p = inRun(() => client.fetchJson({ url: `${base}/drive/v2/volumes/v/folders`, method: 'POST', json: {}, headers: sdkHeaders(), timeoutMs: 30_000 }), run.signal);
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    run.abort();
    const err = await p.catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('a logout ends the wait', async () => {
    await down();
    const p = inRun(() => client.fetchJson({ url: `${base}/drive/x`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 }));
    await new Promise((r) => setTimeout(r, 300));
    creds.loggedIn = false;
    const t0 = Date.now();
    await expect(p).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('the bound is per host: answers from another Proton host do not reset it', async () => {
    process.env.PDB_OFFLINE_WAIT_MINUTES = '0.01'; // 600 ms
    const other = http.createServer((_q, r) => r.writeHead(200, { 'content-type': 'application/json' }).end('{"Code":1000}'));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const otherBase = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
    try {
      await down();
      let done = false;
      const t0 = Date.now();
      const p = inRun(() => client.fetchBlob({ url: `${base}/storage/blocks`, method: 'POST', body: block(), headers: sdkHeaders(), timeoutMs: 30_000 })).finally(() => (done = true));
      // Handled at once: the request fails while the loop below is still running.
      const outcome = p.then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      // The API host keeps answering meanwhile (event poll, listings).
      while (!done && Date.now() - t0 < 4_000) {
        await inRun(() => client.fetchJson({ url: `${otherBase}/drive/events`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 }));
        await new Promise((r) => setTimeout(r, 30));
      }
      const err = await outcome;
      expect(err?.message).toMatch(/Proton unreachable/);
      expect(Date.now() - t0).toBeLessThan(3_000);
    } finally {
      other.closeAllConnections();
      other.close();
    }
  });

  it('a session refresh after the wait still works (401 once the network is back, rotated token)', async () => {
    await down();
    const p = inRun(() => client.fetchJson({ url: `${base}/drive/auth-check`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 }));
    await new Promise((r) => setTimeout(r, 400));
    await up();
    const res = await p;
    expect(res.status).toBe(200);
    expect(hits.map((h) => `${h.url} ${h.token}`)).toEqual(['/drive/auth-check access-1', '/auth/v4/refresh access-1', '/drive/auth-check access-2']);
    expect(creds.info).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' });
  });
});

describe('what is NOT waited for', () => {
  it('a connection reset (the request may have arrived) fails at once', async () => {
    const t0 = Date.now();
    await expect(inRun(() => client.fetchJson({ url: `${base}/drive/reset`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 }))).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(hits).toHaveLength(1);
    expect(client.offlineSince()).toBe(0);
  });

  it('trash, permanent deletion, DELETE, move, rename and copy fail at once while offline (they act on a check made just before)', async () => {
    await down();
    for (const [method, url] of [
      ['POST', '/drive/v2/volumes/v/trash_multiple'],
      ['POST', '/drive/v2/volumes/v/trash/delete_multiple'],
      ['DELETE', '/drive/volumes/v/trash'],
      ['PUT', '/drive/v2/volumes/v/links/abc/move'],
      ['PUT', '/drive/v2/volumes/v/links/abc/rename'],
      ['POST', '/drive/volumes/v/links/abc/copy'],
    ]) {
      const t0 = Date.now();
      await expect(inRun(() => client.fetchJson({ url: `${base}${url}`, method, json: {}, headers: sdkHeaders(), timeoutMs: 30_000 })), url).rejects.toThrow();
      expect(Date.now() - t0, url).toBeLessThan(1_000);
    }
  });

  it("the app's own requests (account check, no SDK header) fail at once: the UI never hangs on an outage", async () => {
    await down();
    const t0 = Date.now();
    await expect(inRun(() => client.fetchJson({ url: `${base}/core/v4/users`, method: 'GET', timeoutMs: 30_000 }))).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2_000); // ky's own two quick retries, no wait
  });

  it('outside a backup run (web UI Drive browser, Versioned runs, event poll) nothing waits', async () => {
    await down();
    const t0 = Date.now();
    await expect(client.fetchJson({ url: `${base}/drive/v2/volumes/v/folders/f/children`, method: 'GET', headers: sdkHeaders(), timeoutMs: 30_000 })).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(client.offlineSince()).toBe(0);
  });

  it("ky's retry is off only for the SDK's requests: the app's own requests keep it", async () => {
    await expect(client.fetchJson({ url: `${base}/core/reset`, method: 'GET', timeoutMs: 30_000 })).rejects.toThrow();
    expect(hits.filter((h) => h.url === '/core/reset')).toHaveLength(3);
  });
});

describe('isConnectivityError', () => {
  const sys = (code: string, syscall = code.startsWith('EAI') || code === 'ENOTFOUND' ? 'getaddrinfo' : 'connect') => Object.assign(new Error(`${syscall} ${code}`), { code, syscall });
  const fetchFailed = (cause: unknown) => new TypeError('fetch failed', { cause });
  const kyNetwork = (cause: unknown) => Object.assign(new Error('Request failed due to a network error'), { name: 'NetworkError', cause });

  it('maps DNS, refused, unreachable and connect timeouts, also wrapped by fetch and ky', () => {
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']) {
      expect(isConnectivityError(sys(code)), code).toBe(true);
      expect(isConnectivityError(kyNetwork(fetchFailed(sys(code)))), code).toBe(true);
    }
    expect(isConnectivityError(kyNetwork(fetchFailed(Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }))))).toBe(true);
    // Happy eyeballs: every address refused.
    expect(isConnectivityError(fetchFailed(Object.assign(new AggregateError([sys('ECONNREFUSED'), sys('ENETUNREACH')]), { code: undefined })))).toBe(true);
  });

  it('does not map TLS or certificate errors, resets, HTTP errors, timeouts or aborts', () => {
    for (const code of ['CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'EPROTO', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']) {
      expect(isConnectivityError(kyNetwork(fetchFailed(sys(code)))), code).toBe(false);
    }
    expect(isConnectivityError(Object.assign(new Error('HTTP 503'), { name: 'HTTPError', statusCode: 503 }))).toBe(false);
    expect(isConnectivityError(Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }))).toBe(false);
    expect(isConnectivityError(Object.assign(new Error('aborted'), { name: 'AbortError', cause: sys('ECONNREFUSED') }))).toBe(false);
    expect(isConnectivityError(fetchFailed(new Error('bad port')))).toBe(false);
    expect(isConnectivityError(new AggregateError([sys('ECONNREFUSED'), sys('CERT_HAS_EXPIRED')]))).toBe(false);
    expect(isConnectivityError(null)).toBe(false);
    // The same codes on a connection that was already open: the request may have arrived.
    for (const code of ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']) expect(isConnectivityError(kyNetwork(fetchFailed(sys(code, 'read')))), code).toBe(false);
    expect(isConnectivityError(kyNetwork(fetchFailed(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }))))).toBe(false); // no syscall: unknown
  });
});
