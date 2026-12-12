import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { runRestic } from './restic';
import type { SetDirs } from './paths';

/**
 * Recovery key and recovery file (docs/design/versioned-backup.md §10).
 *
 * The recovery key IS the restic password: 260 random bits as 52 base32
 * characters in groups of four ("abcd-efgh-…"), so it can be typed into restic
 * directly. Input is normalised (case, spaces, missing dashes).
 */

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32 symbols, no l/o/0/1

export function generateRecoveryKey(): string {
  const bytes = randomBytes(33); // 264 bits, 52 symbols use 260
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < 52) {
      bits -= 5;
      out += ALPHABET[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  return groups(out);
}

function groups(s: string): string {
  return s.match(/.{1,4}/g)!.join('-');
}

/** Canonical form of a typed key: lower case, only key symbols, dashes every 4. */
export function normalizeRecoveryKey(input: string): string {
  const raw = input.trim();
  // Anything that does not look like one of our keys (an imported restic
  // repository with its own password) is used verbatim.
  const compact = raw.toLowerCase().replace(/[\s-]/g, '');
  if (compact.length === 52 && [...compact].every((c) => ALPHABET.includes(c))) return groups(compact);
  return raw;
}

export function writePasswordFile(file: string, key: string): void {
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(/*turbopackIgnore: true*/ `${file}.tmp`, key, { mode: 0o600 });
  fs.renameSync(/*turbopackIgnore: true*/ `${file}.tmp`, file);
  try {
    fs.chmodSync(/*turbopackIgnore: true*/ file, 0o600);
  } catch {
    /* chmod-less mounts */
  }
}

export function readPasswordFile(file: string): string | null {
  try {
    return fs.readFileSync(/*turbopackIgnore: true*/ file, 'utf8');
  } catch {
    return null;
  }
}

export interface InitFiles {
  config: Buffer;
  keys: { name: string; data: Buffer }[];
}

/**
 * Initialise the repository locally (no network): config and the key file are
 * created here and uploaded by the first run. The recovery file can therefore be
 * offered before the set exists.
 */
export async function initLocal(dirs: SetDirs, key: string): Promise<InitFiles> {
  fs.mkdirSync(/*turbopackIgnore: true*/ dirs.root, { recursive: true, mode: 0o700 });
  writePasswordFile(dirs.password, key);
  const repo = path.join(/*turbopackIgnore: true*/ dirs.init, 'repo');
  fs.rmSync(/*turbopackIgnore: true*/ dirs.init, { recursive: true, force: true });
  fs.mkdirSync(/*turbopackIgnore: true*/ dirs.init, { recursive: true });
  const r = await runRestic(['init', '--repository-version', '2', '--json'], { dirs, adapterEnv: { RESTIC_REPOSITORY: repo } });
  if (r.code !== 0) throw new Error(`could not initialise the backup data (engine exit ${r.code})`);
  const files = readInitFiles(dirs);
  if (!files) throw new Error('initialised backup data is incomplete');
  // Keep only config and keys: data/ has 256 empty folders we do not need.
  for (const d of ['data', 'index', 'locks', 'snapshots']) fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, d), { recursive: true, force: true });
  return files;
}

export function readInitFiles(dirs: SetDirs): InitFiles | null {
  const repo = path.join(/*turbopackIgnore: true*/ dirs.init, 'repo');
  try {
    const config = fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'config'));
    const keys = fs.readdirSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'keys')).map((name) => ({ name, data: fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'keys', name)) }));
    return keys.length ? { config, keys } : null;
  } catch {
    return null;
  }
}

export interface RecoveryData {
  v: 1;
  set: string;
  folder: string;
  key: string;
  config: string; // base64
  keys: Record<string, string>; // name → base64
}

const BEGIN = '-----BEGIN PROTON DRIVE BACKUP RECOVERY DATA-----';
const END = '-----END PROTON DRIVE BACKUP RECOVERY DATA-----';

export function recoveryFile(setName: string, folder: string, key: string, files: InitFiles): string {
  const data: RecoveryData = {
    v: 1,
    set: setName,
    folder,
    key,
    config: files.config.toString('base64'),
    keys: Object.fromEntries(files.keys.map((k) => [k.name, k.data.toString('base64')])),
  };
  const b64 = Buffer.from(JSON.stringify(data)).toString('base64').match(/.{1,64}/g)!.join('\n');
  return [
    'Proton Drive Backup: recovery file',
    '',
    `Backup set:   ${setName}`,
    `Drive folder: ${folder}`,
    `Recovery key: ${key}`,
    '',
    'Keep this file safe. Anyone with it and access to the Drive folder can read the backup.',
    'With the app: Import existing versioned backup, or start the image in rescue mode.',
    'Without the app: the recovery key is the password of the restic repository in',
    `"${folder}/backup data - do not modify/repo". See "Restore without the app" in the README.`,
    '',
    BEGIN,
    b64,
    END,
    '',
  ].join('\n');
}

/** Parse a recovery file; null if it is none. Verifies that the key files are intact. */
export function parseRecoveryFile(text: string): RecoveryData | null {
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  if (a < 0 || b < a) return null;
  try {
    const data = JSON.parse(Buffer.from(text.slice(a + BEGIN.length, b).replace(/\s+/g, ''), 'base64').toString('utf8')) as RecoveryData;
    if (data.v !== 1 || typeof data.key !== 'string' || typeof data.config !== 'string' || !data.keys) return null;
    for (const [name, b64] of Object.entries(data.keys)) {
      if (createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex') !== name) return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function initFilesFrom(data: RecoveryData): InitFiles {
  return {
    config: Buffer.from(data.config, 'base64'),
    keys: Object.entries(data.keys).map(([name, b64]) => ({ name, data: Buffer.from(b64, 'base64') })),
  };
}

/** Write recovery data as a staged local repo (config + keys), like initLocal. */
export function stageInitFiles(dirs: SetDirs, files: InitFiles): void {
  const repo = path.join(/*turbopackIgnore: true*/ dirs.init, 'repo');
  fs.rmSync(/*turbopackIgnore: true*/ dirs.init, { recursive: true, force: true });
  fs.mkdirSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'keys'), { recursive: true });
  fs.writeFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'config'), files.config);
  for (const k of files.keys) fs.writeFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, 'keys', k.name), k.data);
}
