import { archiveSets } from './sets';
import { repoCatalog } from './catalog';
import { archiveDiagnostics } from './runner';
import { ENGINE_VERSION } from './restic';
import { parity } from './parity-hooks';
import { versions } from './versions';

/**
 * Diagnostics export of Versioned sets (§14): engine version, last exit codes,
 * catalog counters, parity state, 429 counter. No keys, no file names: set ids,
 * numbers and the scrubbed engine messages only.
 */
export function archiveDiagnosticsAll() {
  return {
    engine: ENGINE_VERSION,
    sets: archiveSets.all().map((s) => {
      const d = archiveDiagnostics(s.id);
      return {
        id: s.id,
        state: s.state,
        protection: s.protection,
        lastStatus: s.lastStatus,
        versions: versions.count(s.id),
        catalog: repoCatalog.count(s.id),
        parity: { bytes: parity.bytes(s.id), ...parity.summary?.(s.id) },
        retry: { count: s.retryCount, at: s.retryAt },
        lastVerifiedAt: s.lastVerifiedAt,
        lastCleanupAt: s.lastCleanupAt,
        exitCodes: d?.exitCodes ?? [],
        engineMessages: d?.stderr ?? '',
        lastRunCounters: d?.adapter ?? null,
      };
    }),
  };
}
