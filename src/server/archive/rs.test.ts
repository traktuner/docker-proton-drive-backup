import { describe, it, expect } from 'vitest';
import { coef, addScaled, rebuildPlan, gfMul, gfInv } from './rs';

const rnd = (n: number, seed: number) => {
  const b = new Uint8Array(n);
  let x = seed || 1;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
};

describe('Reed-Solomon over GF(256)', () => {
  it('field arithmetic: a·a⁻¹ = 1', () => {
    for (let a = 1; a < 256; a++) expect(gfMul(a, gfInv(a))).toBe(1);
  });

  it.each([2, 4])('rebuilds any %i lost members of 16 (different lengths)', (m) => {
    const k = 16;
    const data = Array.from({ length: k }, (_, i) => rnd(100 + i * 37, i + 1));
    const L = Math.max(...data.map((d) => d.length));
    const parity = Array.from({ length: m }, (_, j) => {
      const p = new Uint8Array(L);
      data.forEach((d, i) => addScaled(p, d, coef(k, j, i)));
      return p;
    });
    for (let trial = 0; trial < 40; trial++) {
      const lost = [...new Set(Array.from({ length: m }, (_, t) => (trial * 7 + t * 5 + (trial % 3)) % k))];
      const plan = rebuildPlan(k, lost, Array.from({ length: m }, (_, j) => j));
      const syn = plan.rows.map((j) => {
        const s = Uint8Array.from(parity[j]);
        data.forEach((d, i) => !lost.includes(i) && addScaled(s, d, coef(k, j, i)));
        return s;
      });
      lost.forEach((slot, e) => {
        const out = new Uint8Array(L);
        syn.forEach((s, r) => addScaled(out, s, plan.solve[e][r]));
        expect(Buffer.from(out.subarray(0, data[slot].length)).equals(Buffer.from(data[slot]))).toBe(true);
      });
    }
  });

  it('refuses more losses than parity rows', () => {
    expect(() => rebuildPlan(16, [0, 1, 2], [0, 1])).toThrow();
  });
});
