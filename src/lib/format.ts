const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * Human-readable byte size. `mode` preserves the two decimal rules the UI has
 * always used, so output is byte-for-byte identical to the previous per-component
 * helpers:
 *  - 'compact' (default): 1 decimal below 10 (with a unit above B), else 0.
 *  - 'precise': 2 below 10, 1 below 100, else 0.
 */
export function formatBytes(n: number, mode: 'compact' | 'precise' = 'compact'): string {
  let v = n;
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  const decimals =
    mode === 'precise' ? (v < 10 && i > 0 ? 2 : v < 100 ? 1 : 0) : v < 10 && i > 0 ? 1 : 0;
  return `${v.toFixed(decimals)} ${UNITS[i]}`;
}

/** "Drive (root)" or "Drive/Backups" for a set's target path. */
export function targetLabel(p: string): string {
  return p === '/' ? 'Drive (root)' : `Drive${p}`;
}

/**
 * The local side of a set's row, written like the Local files breadcrumb:
 * "sources/nas/photos", or "sources/nas/photos + 2 more" for several sources.
 */
export function sourcesLabel(paths: string[]): string {
  const show = (p: string) => p.replace(/\/+/g, '/').replace(/^\/|\/$/g, '') || '/';
  if (paths.length === 0) return 'no source';
  const first = show(paths[0]);
  return paths.length === 1 ? first : `${first} + ${paths.length - 1} more`;
}

/**
 * One safe Drive folder name from a user-chosen name: path separators and control
 * characters become "-", leading/trailing dots and spaces go. The server stores
 * exactly this; the UI uses it to preview the folder name.
 */
export function sanitizeSegment(name: string): string {
  // eslint-disable-next-line no-control-regex
  const seg = (name || '').replace(/[/\\\x00-\x1f]+/g, '-').replace(/^[.\s]+|[.\s]+$/g, '');
  return seg || 'set';
}

/** A rough duration in words: "2 min", "5 h 20 min", "4.5 days". */
export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 60) return 'under a minute';
  const min = Math.round(sec / 60);
  if (min < 90) return `${min} min`;
  const h = sec / 3600;
  if (h < 48) {
    const whole = Math.floor(h);
    const rest = Math.round((h - whole) * 6) * 10;
    return rest === 60 ? `${whole + 1} h` : rest ? `${whole} h ${rest} min` : `${whole} h`;
  }
  const d = h / 24;
  return `${d < 10 ? (Math.round(d * 2) / 2).toString() : Math.round(d)} days`;
}
