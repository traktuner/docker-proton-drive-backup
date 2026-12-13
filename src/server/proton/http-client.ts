import type { ApiClient } from './vendor/account/apiClient';
import type { SessionCredentials } from './vendor/account/sessionCredentials';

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
 * Errors that mean "no connection to Proton could be made": name resolution, refused,
 * no route, connect timeout. Nothing was sent, so sending again is safe. TLS and
 * certificate errors, HTTP statuses, request timeouts, aborts and resets after the
 * connection was made are NOT in this set: the SDK handles those as before.
 */
const OFFLINE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT']);

/** Is `e` (ky NetworkError → "fetch failed" → system error, or a direct system error) a connectivity failure? */
export function isConnectivityError(e: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (x: unknown, depth: number): boolean => {
    if (!x || typeof x !== 'object' || depth > 6 || seen.has(x)) return false;
    seen.add(x);
    const err = x as { name?: unknown; code?: unknown; cause?: unknown; errors?: unknown };
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
    if (typeof err.code === 'string' && OFFLINE_CODES.has(err.code)) return true;
    // Happy eyeballs: one failure per address, all of them must be connectivity failures.
    if (Array.isArray(err.errors) && err.errors.length && err.errors.every((c) => visit(c, depth + 1))) return true;
    return visit(err.cause, depth + 1);
  };
  return visit(e, 0);
}

/**
 * How long one outage may last before requests fail as before (minutes, default 30;
 * 0 = never wait). Until then a request of the SDK that cannot connect is sent again
 * every few seconds: a running upload keeps its draft and its uploaded blocks.
 */
export const offlineWaitMs = () => {
  const raw = process.env.PDB_OFFLINE_WAIT_MINUTES?.trim();
  const v = raw ? Number(raw) : NaN;
  return (Number.isFinite(v) && v >= 0 ? v : 30) * 60_000;
};
const offlineRetryMs = () => Number(process.env.PDB_OFFLINE_RETRY_MS) || 5_000;
/** Failures further apart than this belong to separate outages (each gets the full wait). */
const OUTAGE_GAP_MS = 120_000;

/**
 * Requests that act on an identity check made just before (Mirror: "still our node,
 * still at the expected place") must not be sent minutes later: they fail at once,
 * as before, and the next run checks again. All DELETEs, the trash, permanent
 * deletion, moves and renames.
 */
const NO_WAIT = /\/(trash_multiple|trash\/delete_multiple|links\/[^/?]+\/(move|rename))(\?|$)/;

/** Wait out the outage only for the SDK's own requests (apiService sets this header), never for the app's account check. */
const waitsWhenOffline = (o: SdkRequest) => new Headers(o.headers).has('x-pm-drive-sdk-version') && o.method.toUpperCase() !== 'DELETE' && !NO_WAIT.test(o.url) && !(o.body instanceof ReadableStream);

const abortError = () => Object.assign(new Error('Request aborted'), { name: 'AbortError' });
const sleepUnlessAborted = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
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
  // Shared by all requests: one outage, one clock.
  let offlineSince = 0;
  let lastOfflineAt = 0;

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
      // The SDK retries itself (apiService.fetch: network errors, timeouts, 429, 5xx).
      // ky's own retry would repeat network errors of GETs on top of that, and to be
      // able to, it clones every request first: a second copy of each 4 MiB block body.
      // The refresh after a 401 below repeats the request itself, not through ky's retry.
      retry: 0,
    });
  };

  /**
   * send(), but a connectivity failure is waited out (bounded): the SDK would give up
   * after three tries within ~15 s, the upload would fail, its draft would be deleted
   * and the file would start over. The SDK's own OfflineError loop is not used: it has
   * no bound and sleeps without the abort signal. Here an abort ends the wait at once,
   * and after the bound the error is handed to the SDK, which handles it as before.
   * Returns the access token the answered request carried.
   */
  const sendWaiting = async (o: SdkRequest, body: Pick<RequestInit, 'body'> | { json: unknown }): Promise<[Response, string | undefined]> => {
    for (;;) {
      const token = credentials.accessToken;
      try {
        const res = await send(o, body);
        offlineSince = 0;
        lastOfflineAt = 0;
        return [res, token];
      } catch (e) {
        if (o.signal?.aborted || !isConnectivityError(e) || !waitsWhenOffline(o)) throw e;
        const now = Date.now();
        if (!offlineSince || now - lastOfflineAt > OUTAGE_GAP_MS) offlineSince = now;
        lastOfflineAt = now;
        const limit = offlineWaitMs();
        if (now - offlineSince >= limit) {
          if (limit === 0) throw e;
          const min = Math.round((now - offlineSince) / 60_000);
          throw Object.assign(new Error(`Proton unreachable for ${min} min (network offline), giving up: ${e instanceof Error ? e.message : String(e)}`, { cause: e }), { name: 'NetworkError' });
        }
        await sleepUnlessAborted(offlineRetryMs(), o.signal);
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
    /** Since when Proton has been unreachable (epoch ms); 0 = reachable (or not known otherwise). */
    offlineSince: () => (offlineSince && Date.now() - lastOfflineAt <= OUTAGE_GAP_MS ? offlineSince : 0),
  };
}
