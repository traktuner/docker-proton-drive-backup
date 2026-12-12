import type { ArchiveRun } from './sets';

/** Repair chain step 4 (phase 3). */
export async function repair(_s: unknown, record: Omit<ArchiveRun, 'id'>): Promise<Omit<ArchiveRun, 'id'>> {
  return record;
}
