#!/usr/bin/env node
// Download the pinned restic binary (version + SHA-256 from the Dockerfile) for
// tests and CI into .cache/restic/, verify it, and print its path.
//   node scripts/fetch-restic.mjs          # → .cache/restic/restic-0.20.0
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
const version = /ARG RESTIC_VERSION=(\S+)/.exec(dockerfile)?.[1];
const sha256 = /ARG RESTIC_SHA256=([0-9a-f]{64})/.exec(dockerfile)?.[1];
if (!version || !sha256) throw new Error('RESTIC_VERSION / RESTIC_SHA256 not found in the Dockerfile');
const dir = path.join(root, '.cache', 'restic');
const bin = path.join(dir, `restic-${version}`);
if (!fs.existsSync(bin)) {
  fs.mkdirSync(dir, { recursive: true });
  const url = `https://github.com/restic/restic/releases/download/v${version}/restic_${version}_linux_amd64.bz2`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== sha256) throw new Error(`restic ${version}: checksum mismatch (${got})`);
  fs.writeFileSync(`${bin}.bz2`, buf);
  execFileSync('bunzip2', ['-f', `${bin}.bz2`]);
  fs.chmodSync(bin, 0o755);
}
console.log(bin);
