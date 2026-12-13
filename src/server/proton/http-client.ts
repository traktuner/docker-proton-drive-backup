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

export function sdkHttpClient(apiClient: ApiClient, credentials: SessionCredentials) {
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

  const request = async (o: SdkRequest, body: Pick<RequestInit, 'body'> | { json: unknown }) => {
    const sentToken = credentials.accessToken;
    const res = await send(o, body);
    // A streamed body is consumed by the first try and cannot be sent again: the SDK
    // gets the 401 and decides itself (it never streams request bodies today).
    if (res.status !== 401 || o.body instanceof ReadableStream) return res;
    const refreshed = await apiClient.refreshSessionIfPossible(sentToken);
    if (!refreshed || !credentials.accessToken) return res;
    await res.body?.cancel().catch(() => {});
    return send(o, body);
  };

  return {
    fetchJson: (o: SdkRequest) => request(o, o.json !== undefined ? { json: o.json } : o.body !== undefined ? { body: o.body } : {}),
    fetchBlob: (o: SdkRequest) => request(o, o.body !== undefined ? { body: o.body } : {}),
  };
}
