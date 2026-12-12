import type { archiveView } from '@/server/archive/view';

/** A Versioned set as the API returns it (archiveView). */
export type VersionedSet = ReturnType<typeof archiveView>;

export function fmtBytes(n: number | null | undefined): string {
  const v0 = Math.max(0, n ?? 0);
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = v0;
  while (v >= 1000 && i < u.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

export function fmtEta(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 90) return `${Math.round(sec)} s left`;
  if (sec < 5400) return `${Math.round(sec / 60)} min left`;
  return `${Math.round(sec / 3600)} h left`;
}

export const PHASE_LABEL: Record<string, string> = {
  preparing: 'Preparing',
  scanning: 'Scanning',
  uploading: 'Uploading',
  saving: 'Saving version',
  verifying: 'Verifying',
  cleaning: 'Cleaning up',
  restoring: 'Restoring',
  repairing: 'Repairing',
};

/** Text chip and row text next to the run status (§12.2). */
export function stateChip(s: VersionedSet): { chip: string | null; signal: string; text: string | null } {
  switch (s.state) {
    case 'preparing':
      return { chip: 'Preparing', signal: '--signal-info', text: s.stateDetail ?? 'Rebuilding local data from Drive…' };
    case 'waiting':
      return { chip: 'Waiting', signal: '--signal-warning', text: 'Proton is limiting requests. The run continues automatically.' };
    case 'storage-full':
      return { chip: 'Storage full', signal: '--signal-danger', text: 'Proton storage is full. Free space or change ‘Keep versions’.' };
    case 'needs-repair':
      return { chip: 'Needs repair', signal: '--signal-danger', text: s.stateDetail ?? 'Data blocks are missing on Drive.' };
    case 'in-use':
      return { chip: 'In use', signal: '--signal-danger', text: 'Another installation is using this backup. Take it over under Edit, or stop the other one.' };
    default:
      break;
  }
  if (!s.stats.versions) return { chip: null, signal: '--signal-info', text: s.lastStatus === 'running' ? null : 'No version yet. Run the set to create the first one.' };
  if (s.verifyDue) {
    const days = Math.round((Date.now() - (s.lastVerifiedAt ?? s.createdAt)) / 86400_000);
    return { chip: 'Verify due', signal: '--signal-warning', text: s.lastVerifiedAt ? `Last verified ${days} days ago.` : 'Not verified yet.' };
  }
  return { chip: 'Healthy', signal: '--signal-success', text: null };
}

/** "38 versions · 410 GB stored · 66 % saved" */
export function figures(s: VersionedSet): string | null {
  const st = s.stats;
  if (!st.versions) return null;
  const parts = [`${st.versions} version${st.versions === 1 ? '' : 's'}`, `${fmtBytes(st.storedBytes)} stored`];
  const total = st.totalRestoreBytes ?? 0;
  if (total > 0 && (st.storedBytes ?? 0) < total) parts.push(`${Math.round((1 - (st.storedBytes ?? 0) / total) * 100)} % saved`);
  return parts.join(' · ');
}
