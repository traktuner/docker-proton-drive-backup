import type { ApiClient } from './vendor/account/apiClient';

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
 * The SDK's httpClient over the account module's authenticated ky client (session
 * header, token refresh). The SDK reads every status itself, so a 4xx/5xx must come
 * back as a Response, never as a thrown error. That includes the request the account
 * module repeats after a token refresh: it must keep throwHttpErrors and the timeout
 * (ky 2 drops both on that repeat: test/http-client.test.ts, PROJECT-TRAPS.md).
 */
export function sdkHttpClient(apiClient: ApiClient) {
  return {
    fetchJson: (o: SdkRequest) =>
      apiClient.authenticatedRequest(o.url, {
        method: o.method,
        ...(o.json !== undefined ? { json: o.json } : o.body !== undefined ? { body: o.body } : {}),
        headers: o.headers,
        timeout: o.timeoutMs,
        signal: o.signal,
        throwHttpErrors: false,
      }),
    fetchBlob: (o: SdkRequest) =>
      apiClient.authenticatedRequest(o.url, {
        method: o.method,
        body: o.body,
        headers: o.headers,
        timeout: o.timeoutMs,
        signal: o.signal,
        throwHttpErrors: false,
      }),
  };
}
