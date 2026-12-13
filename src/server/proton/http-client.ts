import type { ApiClient } from './vendor/account/apiClient';
import type { SessionCredentials } from './vendor/account/sessionCredentials';
import { networkWait } from '../network-wait';

/** One request as the SDK's httpClient interface hands it over. */
export interface SdkRequest {
  url: string;
  method: string;
  json?: unknown;
  body?: BodyInit;
  headers?: Headers;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * The SDK's httpClient. The SDK reads every status itself (and retries with its own
 * back-off), so a 4xx/5xx must come back as a Response, never as a thrown error.
 *
 * Session handling (headers, refresh after a 401, repeat) is done HERE, on the
 * account module's unauthenticated ky client, and not by the account module's
 * refresh hook: from ky 2 on, that hook repeats the request with ky's normalised
 * options, which no longer carry `throwHttpErrors` or `timeout`, so a 4xx/5xx on the
 * repeat was thrown (the SDK then sent the request, POSTs included, once more) and the
 * repeat fell back to ky's 10 s timeout (test/http-client.test.ts, PROJECT-TRAPS.md).
 * Owning the repeat keeps the SDK independent of how the account module's hook and
 * ky's hook options evolve. The refresh itself (single flight, sign-out on a rejected
 * refresh token, rotated tokens to the session store) stays the account module's.
 */
/**
 * Proton computes a folder's size on request (getFolderSize). On a tree with
 * hundreds of thousands of items that takes longer than the SDK's 30 s, and the
 * SDK then asks twice more (production: 394,086 files). One long request instead.
 * The caller caps the whole call (folder-size.ts).
 */
export const folderSizeTimeoutMs = () => Number(process.env.PDB_FOLDER_SIZE_TIMEOUT_MS) || 300_000;
const timeoutFor = (o: SdkRequest) => (/\/calculate-descendents-size(\?|$)/.test(o.url) ? Math.max(o.timeoutMs ?? 0, folderSizeTimeoutMs()) : o.timeoutMs);

/* ---------------- waiting out a network outage (F9) ---------------- */

/**
 * Errors that mean "no connection to Proton could be made": name resolution,
 * refused, no route, connect timeout, each only while connecting (syscall connect or
 * getaddrinfo, or undici's connect timeout), so the request was not sent. The same
 * codes on an open connection (read/write), TLS and certificate errors, HTTP
 * statuses, request timeouts, aborts and resets are NOT in this set: the SDK handles
 * those as before.
 */
const OFFLINE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']);
const CONNECT_SYSCALLS = new Set(['connect', 'getaddrinfo']);

/** Is `e` (ky NetworkError → "fetch failed" → system error, or a direct system error) a connectivity failure? */
export function isConnectivityError(e: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (x: unknown, depth: number): boolean => {
    if (!x || typeof x !== 'object' || depth > 6 || seen.has(x)) return false;
    seen.add(x);
    const err = x as { name?: unknown; code?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown };
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
    if (err.code === 'UND_ERR_CONNECT_TIMEOUT') return true;
    if (typeof err.code === 'string' && OFFLINE_CODES.has(err.code) && typeof err.syscall === 'string' && CONNECT_SYSCALLS.has(err.syscall)) return true;
    // Happy eyeballs: one failure per address, all of them must be connectivity failures.
    if (Array.isArray(err.errors) && err.errors.length && err.errors.every((c) => visit(c, depth + 1))) return true;
    return visit(err.cause, depth + 1);
  };
  return visit(e, 0);
}

/**
 * How long one outage of a Proton host may last before requests to it fail as before
 * (minutes, default 30; 0 = never wait). Until then a request of a backup run that
 * cannot connect is sent again every few seconds: a running upload keeps its draft
 * and its uploaded blocks.
 */
export const offlineWaitMs = () => {
  const raw = process.env.PDB_OFFLINE_WAIT_MINUTES?.trim();
  const v = raw ? Number(raw) : NaN;
  return (Number.isFinite(v) && v >= 0 ? v : 30) * 60_000;
};
const offlineRetryMs = () => Number(process.env.PDB_OFFLINE_RETRY_MS) || 5_000;
/** Failures to one host further apart than this belong to separate outages (each gets the full wait). */
const OUTAGE_GAP_MS = 120_000;

/**
 * Requests that act on a check made just before (Mirror: "still our node, still at
 * the expected place"; a copy: "still the recorded content") must not be sent minutes
 * later: they fail at once, as before, and the next run checks again. All DELETEs,
 * the trash, permanent deletion, moves, renames and copies.
 */
const NO_WAIT = /\/(trash_multiple|trash\/delete_multiple|links\/[^/?]+\/(move|rename|copy))(\?|$)/;

/** A request of the SDK (apiService sets this header), not one of the app's own (account check, logout). */
const isSdkRequest = (o: SdkRequest) => new Headers(o.headers).has('x-pm-drive-sdk-version');
const waitsWhenOffline = (o: SdkRequest) => isSdkRequest(o) && o.method.toUpperCase() !== 'DELETE' && !NO_WAIT.test(o.url) && !(o.body instanceof ReadableStream);
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const abortError = () => Object.assign(new Error('Request aborted'), { name: 'AbortError' });
const sleepUnlessAborted = (ms: number, signals: (AbortSignal | undefined)[]) =>
  new Promise<void>((resolve, reject) => {
    const live = signals.filter((x): x is AbortSignal => !!x);
    const signal = live.length > 1 ? AbortSignal.any(live) : live[0];
    if (signal?.aborted) return reject(abortError());
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      reject(abortError());
    };
    const t = setTimeout(() => {
      done();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export function sdkHttpClient(apiClient: ApiClient, credentials: SessionCredentials) {
  // One outage clock per Proton host (API, block storage): an answer from one host
  // never resets the bound of another that stays unreachable.
  const outages = new Map<string, { since: number; last: number }>();

  const send = (o: SdkRequest, body: Pick<RequestInit, 'body'> | { json: unknown }) => {
    const headers = new Headers(o.headers);
    if (credentials.uid) headers.set('x-pm-uid', credentials.uid);
    if (credentials.accessToken) headers.set('Authorization', `Bearer ${credentials.accessToken}`);
    return apiClient.unauthenticatedRequest(o.url, {
      method: o.method,
      ...body,
      headers,
      timeout: timeoutFor(o),
      signal: o.signal,
      throwHttpErrors: false,
      // The SDK retries its requests itself (apiService.fetch: network errors,
      // timeouts, 429, 5xx). ky's own retry would repeat network errors of GETs on top
      // of that, and to be able to, it clones every request first: a second copy of
      // each 4 MiB block body. The refresh after a 401 below repeats the request
      // itself, not through ky's retry. The app's own requests keep ky's retry.
      ...(isSdkRequest(o) && { retry: 0 }),
    });
  };

  /**
   * send(), but inside a backup run (networkWait) a connectivity failure is waited
   * out, bounded per host: the SDK would give up after three tries within ~15 s, the
   * upload would fail, its draft would be deleted and the file would start over. The
   * SDK's own OfflineError loop is not used: it has no bound and sleeps without the
   * abort signal. Here the request's signal or the run's cancel ends the wait at once,
   * a logout ends it, and after the bound the error goes to the SDK, which handles it
   * as before. Returns the access token the answered request carried.
   */
  const sendWaiting = async (o: SdkRequest, body: Pick<RequestInit, 'body'> | { json: unknown }): Promise<[Response, string | undefined]> => {
    const scope = networkWait.getStore();
    const host = hostOf(o.url);
    for (;;) {
      const token = credentials.accessToken;
      try {
        const res = await send(o, body);
        outages.delete(host);
        return [res, token];
      } catch (e) {
        if (!scope || o.signal?.aborted || scope.signal?.aborted || !credentials.isLoggedIn() || !isConnectivityError(e) || !waitsWhenOffline(o)) throw e;
        const now = Date.now();
        let c = outages.get(host);
        if (!c || now - c.last > OUTAGE_GAP_MS) outages.set(host, (c = { since: now, last: now }));
        c.last = now;
        const limit = offlineWaitMs();
        if (now - c.since >= limit) {
          if (limit === 0) throw e;
          const min = Math.round((now - c.since) / 60_000);
          throw Object.assign(new Error(`Proton unreachable for ${min} min (network offline), giving up: ${e instanceof Error ? e.message : String(e)}`, { cause: e }), { name: 'NetworkError' });
        }
        await sleepUnlessAborted(offlineRetryMs(), [o.signal, scope.signal]);
      }
    }
  };

  const request = async (o: SdkRequest, body: Pick<RequestInit, 'body'> | { json: unknown }) => {
    const [res, sentToken] = await sendWaiting(o, body);
    // A streamed body is consumed by the first try and cannot be sent again: the SDK
    // gets the 401 and decides itself (it never streams request bodies today).
    if (res.status !== 401 || o.body instanceof ReadableStream) return res;
    const refreshed = await apiClient.refreshSessionIfPossible(sentToken);
    if (!refreshed || !credentials.accessToken) return res;
    await res.body?.cancel().catch(() => {});
    return (await sendWaiting(o, body))[0];
  };

  return {
    fetchJson: (o: SdkRequest) => request(o, o.json !== undefined ? { json: o.json } : o.body !== undefined ? { body: o.body } : {}),
    fetchBlob: (o: SdkRequest) => request(o, o.body !== undefined ? { body: o.body } : {}),
    /** Since when a Proton host has been unreachable (epoch ms, the earliest); 0 = all reachable as far as known. */
    offlineSince: () => {
      const now = Date.now();
      let since = 0;
      for (const c of outages.values()) if (now - c.last <= OUTAGE_GAP_MS && (!since || c.since < since)) since = c.since;
      return since;
    },
  };
}
