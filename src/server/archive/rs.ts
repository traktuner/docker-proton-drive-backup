/**
 * Reed-Solomon erasure code over GF(2^8) with a Cauchy matrix (docs/design/versioned-backup.md §9).
 *
 * k data members (packs), m parity rows. Parity row j = Σ_i c[j][i]·d_i with
 * c[j][i] = 1 / (x_j + y_i), x_j = k + j, y_i = i (addition is XOR). Every square
 * submatrix of a Cauchy matrix is invertible, so any m lost members can be
 * rebuilt from the others and m parity rows. Members shorter than the parity
 * length count as zero-padded. Pure JS, no native code; the byte loops also run
 * in the parity worker thread (WORKER_SOURCE below).
 */

export const FIELD = 'GF256/0x11d';
export const MATRIX = 'cauchy(x=k+j,y=i)';

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

export function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

export function gfInv(a: number): number {
  if (a === 0) throw new Error('GF(256): inverse of 0');
  return EXP[255 - LOG[a]];
}

/** Coefficient of data member i in parity row j. */
export function coef(k: number, j: number, i: number): number {
  if (k + j > 255 || i >= k) throw new Error('RS: k + m must stay below 256');
  return gfInv((k + j) ^ i);
}

/** The 256 products c·b for b = 0..255 (one table row per coefficient). */
export function mulRow(c: number): Uint8Array {
  const t = new Uint8Array(256);
  for (let b = 0; b < 256; b++) t[b] = gfMul(c, b);
  return t;
}

/** acc[0..data.length) ^= c·data (in place). */
export function addScaled(acc: Uint8Array, data: Uint8Array, c: number): void {
  if (c === 0) return;
  const n = Math.min(acc.length, data.length);
  if (c === 1) {
    for (let i = 0; i < n; i++) acc[i] ^= data[i];
    return;
  }
  const t = mulRow(c);
  for (let i = 0; i < n; i++) acc[i] ^= t[data[i]];
}

/** Inverse of a square matrix over GF(256) (Gauss-Jordan). */
export function invert(a: number[][]): number[][] {
  const n = a.length;
  const m = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    while (piv < n && m[piv][col] === 0) piv++;
    if (piv === n) throw new Error('RS: singular matrix');
    [m[col], m[piv]] = [m[piv], m[col]];
    const inv = gfInv(m[col][col]);
    for (let j = 0; j < 2 * n; j++) m[col][j] = gfMul(m[col][j], inv);
    for (let r = 0; r < n; r++) {
      if (r === col || m[r][col] === 0) continue;
      const f = m[r][col];
      for (let j = 0; j < 2 * n; j++) m[r][j] ^= gfMul(f, m[col][j]);
    }
  }
  return m.map((row) => row.slice(n));
}

/**
 * Plan a rebuild: which parity rows to use and the coefficients that turn the
 * "syndromes" s_j (parity_j minus the known members) into the lost members.
 * lost: slots to rebuild; rows: parity rows that are available (≥ lost.length).
 */
export function rebuildPlan(k: number, lost: number[], rows: number[]): { rows: number[]; solve: number[][] } {
  if (lost.length === 0) return { rows: [], solve: [] };
  if (rows.length < lost.length) throw new Error(`RS: ${lost.length} lost, only ${rows.length} parity rows`);
  const use = rows.slice(0, lost.length);
  const a = use.map((j) => lost.map((i) => coef(k, j, i)));
  return { rows: use, solve: invert(a) }; // lost[e] = Σ_r solve[e][r] · s_rows[r]
}

/**
 * Worker thread source (eval: true; no imports, so it works in the Next.js
 * standalone bundle). One operation:
 *   { op: 'combine', inputs: [{ path: string, coef: number }], out: string, length: number }
 *     out = Σ coef·input, every input zero-padded to `length` bytes.
 * Running parity sums, syndromes and rebuilt members are all such combinations.
 * Files are processed in 4 MiB chunks, so memory stays bounded.
 */
export const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
{ let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; }
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
const tables = new Map();
const row = (c) => { let t = tables.get(c); if (!t) { t = new Uint8Array(256); for (let b = 0; b < 256; b++) t[b] = mul(c, b); tables.set(c, t); } return t; };
const CH = 4 << 20;
function combine(msg) {
  const { inputs, out, length } = msg;
  const fds = inputs.map((x) => fs.openSync(x.path, 'r'));
  const ofd = fs.openSync(out, 'w', 0o600);
  const acc = Buffer.alloc(CH), buf = Buffer.alloc(CH);
  try {
    for (let off = 0; off < length; off += CH) {
      const n = Math.min(CH, length - off);
      acc.fill(0, 0, n);
      for (let k = 0; k < inputs.length; k++) {
        const c = inputs[k].coef;
        if (c === 0) continue;
        buf.fill(0, 0, n);
        fs.readSync(fds[k], buf, 0, n, off);
        if (c === 1) { for (let i = 0; i < n; i++) acc[i] ^= buf[i]; }
        else { const t = row(c); for (let i = 0; i < n; i++) acc[i] ^= t[buf[i]]; }
      }
      fs.writeSync(ofd, acc, 0, n, off);
    }
    fs.fsyncSync(ofd);
  } finally {
    for (const fd of fds) fs.closeSync(fd);
    fs.closeSync(ofd);
  }
}
parentPort.on('message', (msg) => {
  try { if (msg.op === 'combine') combine(msg); parentPort.postMessage({ id: msg.id, ok: true }); }
  catch (e) { parentPort.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e) }); }
});
`;
