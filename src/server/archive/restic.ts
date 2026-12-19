import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import type { SetDirs } from './paths';

/**
 * restic as a child process (docs/design/versioned-backup.md §2, §6).
 *
 * The environment is built from scratch: restic never sees the app's own
 * environment (WEB_PASSWORD, Proton settings). Secrets reach it only through
 * RESTIC_PASSWORD_FILE and the adapter's RESTIC_REST_* variables, never argv, so
 * nothing secret is in the process list. Raw engine output never goes to the UI:
 * callers map exit codes and known messages (errors.ts).
 */

export const RESTIC_BIN = () => process.env.RESTIC_BIN || '/usr/local/bin/restic';
/** The engine version this build ships (Dockerfile ARG RESTIC_VERSION). */
export const ENGINE_VERSION = '0.20.0';

export const PACK_SIZE_MIB = () => Math.max(4, Math.min(128, Number(process.env.PDB_PACK_SIZE_MIB) || 32));

export interface ResticOptions {
  dirs: SetDirs;
  /** Adapter credentials and URL (RestAdapter.env()). */
  adapterEnv: Record<string, string>;
  cwd?: string;
  signal?: AbortSignal;
  /** Each JSON object restic prints on stdout (with --json). */
  onJson?: (msg: Record<string, unknown>) => void;
  /** Each stdout line that is not JSON (text output, e.g. ls without --json). */
  onLine?: (line: string) => void;
  /** Raw stdout chunks (dump): when set, stdout is not parsed. */
  onStdout?: (chunk: Buffer) => void | Promise<void>;
  /** Extra environment (tests: RESTIC_* overrides). */
  env?: Record<string, string>;
  /** The engine's process id, once started (tests, RAM measurements). */
  onSpawn?: (pid: number) => void;
  /** Password file override (import: a key the user typed). */
  passwordFile?: string;
}

export interface ResticResult {
  code: number;
  /** Last ~8 KiB of stderr, for the diagnostics export and error mapping. Never shown raw. */
  stderr: string;
  /** The last JSON message (summary). */
  last: Record<string, unknown> | null;
  killed: boolean;
}

/** GOMAXPROCS = cores − 1, only without a CPU limit (with one, Go reads the cgroup itself). */
function goMaxProcs(): string | null {
  try {
    const max = fs.readFileSync(/*turbopackIgnore: true*/ '/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/)[0];
    if (max && max !== 'max') return null;
  } catch {
    /* cgroup v1 or no cgroup: treat as unlimited */
  }
  const n = os.availableParallelism?.() ?? os.cpus().length;
  return String(Math.max(1, n - 1));
}

export function resticEnv(o: ResticOptions): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: o.dirs.home,
    TMPDIR: o.dirs.tmp,
    RESTIC_CACHE_DIR: o.dirs.cache,
    RESTIC_PASSWORD_FILE: o.passwordFile ?? o.dirs.password,
    RESTIC_PROGRESS_FPS: '0.5',
    ...(process.env.TZ && { TZ: process.env.TZ }),
    ...o.adapterEnv,
    ...(o.env ?? {}),
  };
  const gmp = goMaxProcs();
  if (gmp && !env.GOMAXPROCS) env.GOMAXPROCS = gmp;
  return env;
}

/** Flags every command gets. */
export function globalFlags(): string[] {
  // One connection per pack upload slot plus one for small files (§6).
  const packs = Math.max(1, Math.min(3, Number(process.env.PDB_PACK_UPLOADS) || 2));
  return ['--stuck-request-timeout', '60m', '-o', `rest.connections=${packs + 1}`];
}

export function runRestic(args: string[], o: ResticOptions): Promise<ResticResult> {
  return new Promise((resolve, reject) => {
    for (const d of [o.dirs.tmp, o.dirs.home, o.dirs.cache]) fs.mkdirSync(/*turbopackIgnore: true*/ d, { recursive: true });
    const child = spawn(/*turbopackIgnore: true*/ RESTIC_BIN(), [...globalFlags(), ...args], {
      cwd: /*turbopackIgnore: true*/ o.cwd ?? o.dirs.root,
      env: resticEnv(o) as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcessByStdio<null, Readable, Readable>;
    if (child.pid) o.onSpawn?.(child.pid);
    let stderr = '';
    let last: Record<string, unknown> | null = null;
    let buf = '';
    let killed = false;
    let consumerFailed = false;
    let pending: Promise<void> = Promise.resolve();
    const onAbort = () => {
      killed = true;
      // SIGINT lets restic remove its lock; SIGKILL if it does not stop in 30 s.
      child.kill('SIGINT');
      setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 30_000).unref();
    };
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (o.onStdout) {
        child.stdout.pause();
        // A throwing consumer (e.g. the client closed a download) must still resume the pipe,
        // otherwise stdout never ends, 'close' never fires and this promise hangs forever.
        pending = pending
          .then(async () => {
            if (consumerFailed) return;
            await o.onStdout!(chunk);
          })
          .catch(() => {
            if (!consumerFailed) {
              consumerFailed = true;
              onAbort();
            }
          })
          .finally(() => child.stdout.resume());
        return;
      }
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (line.startsWith('{') || line.startsWith('[')) {
          try {
            const msg = JSON.parse(line);
            if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
              last = msg;
              o.onJson?.(msg);
              continue;
            }
            if (Array.isArray(msg)) {
              last = { array: msg };
              o.onJson?.({ array: msg });
              continue;
            }
          } catch {
            /* not JSON */
          }
        }
        o.onLine?.(line);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8192);
    });
    child.on('error', reject);
    child.on('close', async (code, sig) => {
      o.signal?.removeEventListener('abort', onAbort);
      await pending.catch(() => {});
      if (buf.trim()) {
        try {
          last = JSON.parse(buf.trim());
          o.onJson?.(last!);
        } catch {
          o.onLine?.(buf.trim());
        }
      }
      resolve({ code: code ?? (sig ? 130 : 1), stderr, last, killed });
    });
  });
}
