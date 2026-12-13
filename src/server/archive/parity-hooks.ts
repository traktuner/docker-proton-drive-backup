import type { DriveRepo } from './drive-repo';
import type { RepoFile } from './catalog';
import type { Protection } from './sets';

/**
 * The parity worker's interface to the runner and the adapter (§9), implemented
 * in parity.ts.
 */
export interface ParityHooks {
  /** True when the group became full (seal it now). */
  addPack(setId: string, protection: Protection, name: string, spoolPath: string, size: number, log: (m: string) => void): Promise<boolean>;
  seal(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<void>;
  compact(setId: string, repo: DriveRepo, log: (m: string) => void, signal: AbortSignal): Promise<void>;
  recover(setId: string, repo: DriveRepo, log: (m: string) => void): Promise<void>;
  /** keepAt: leave the rebuilt target at this local path instead of uploading it. */
  rebuild(setId: string, repo: DriveRepo, f: RepoFile, keepAt?: string): Promise<boolean>;
  isMember(setId: string, pack: string): boolean;
  bytes(setId: string): number;
  /** Groups and generations for the diagnostics export. */
  summary?(setId: string): Record<string, number>;
}

export const parity: ParityHooks = {
  addPack: (...a) => impl().addPack(...a),
  seal: (...a) => impl().seal(...a),
  compact: (...a) => impl().compact(...a),
  recover: (...a) => impl().recover(...a),
  rebuild: (...a) => impl().rebuild(...a),
  isMember: (...a) => impl().isMember(...a),
  bytes: (...a) => impl().bytes(...a),
  summary: (...a) => impl().summary(...a),
};

import { parityImpl } from './parity';
const impl = () => parityImpl;
