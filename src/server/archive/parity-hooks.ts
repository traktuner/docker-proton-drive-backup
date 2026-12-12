import type { DriveRepo } from './drive-repo';
import type { RepoFile } from './catalog';
import type { Protection } from './sets';

/**
 * The parity worker's interface to the runner and the adapter (§9). Phase 1 runs
 * without parity: every hook is a no-op until parity.ts registers itself.
 */
export interface ParityHooks {
  addPack(setId: string, protection: Protection, name: string, spoolPath: string, size: number, log: (m: string) => void): Promise<void>;
  seal(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<void>;
  compact(setId: string, repo: DriveRepo, log: (m: string) => void, signal: AbortSignal): Promise<void>;
  recover(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<void>;
  rebuild(setId: string, repo: DriveRepo, f: RepoFile): Promise<boolean>;
  isMember(setId: string, pack: string): boolean;
  bytes(setId: string): number;
  /** Groups and generations for the diagnostics export. */
  summary?(setId: string): Record<string, number>;
}

export const parity: ParityHooks = {
  async addPack() {},
  async seal() {},
  async compact() {},
  async recover() {},
  async rebuild() {
    return false;
  },
  isMember: () => false,
  bytes: () => 0,
};
