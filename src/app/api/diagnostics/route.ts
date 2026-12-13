import { runtime, uploadsBusy } from '@/server/drive';
import { catalog } from '@/server/catalog';
import { engineActivity } from '@/server/engine';
import { gcStats } from '@/server/gc-stats';
import { archiveDiagnosticsAll } from '@/server/archive/diagnostics';

export const dynamic = 'force-dynamic';

/** Process and Proton API counters (benchmarks, troubleshooting). No secrets. */
export async function GET() {
  const rt = await runtime();
  const m = process.memoryUsage();
  return Response.json({
    versions: rt.versions,
    uptimeS: Math.round(process.uptime()),
    busy: uploadsBusy(),
    memory: { rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers },
    // liveHeap = heap right after the latest major GC (what is really in use).
    gc: gcStats(),
    cpu: process.cpuUsage(),
    requests: rt.requestStats(),
    // SDK telemetry: uploads, downloads, crypto throughput, decryption/verification errors.
    sdkMetrics: rt.sdkMetrics?.() ?? null,
    caches: rt.cacheStats(),
    notices: rt.notices(),
    // Drive folders fully listed once (never listed again), per backup set.
    listedDirs: catalog.listedSummary(),
    // Drive listings of running backups; a large idleS means the listing is stalled.
    activity: engineActivity(),
    // Versioned sets: engine version, exit codes, catalog and parity counters (no keys, no file names).
    versioned: archiveDiagnosticsAll(),
  });
}
