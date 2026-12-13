import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which requests may wait out a network outage (proton/http-client.ts): only those
 * made inside networkWait.run(), i.e. by a backup run, which passes its cancel signal.
 * Everything else (the web UI's Drive browser, the account check, event polling,
 * Versioned runs, Check on Drive) fails as before instead of hanging.
 *
 * On globalThis: the SDK runtime bundle and the app are separate module instances.
 */
export interface NetworkWaitScope {
  /** Ends every wait of the run at once (cancel). */
  signal?: AbortSignal;
}

const g = globalThis as unknown as { __pdbNetworkWait?: AsyncLocalStorage<NetworkWaitScope> };
export const networkWait = (g.__pdbNetworkWait ??= new AsyncLocalStorage<NetworkWaitScope>());
