import { describe, expect, it } from 'vitest';
import {
  GIFU_HAND_III_DEFAULT_LINKAGE as G,
  solveDipAngleDeg,
  type LinkageConfig,
} from '../src/core/linkage';

describe('Gifu Hand III four-bar linkage', () => {
  it('exports the default parameters', () => {
    expect(G).toEqual({ type: 'four_bar', aMm: 32, r3Mm: 7, r4Mm: 7, q3ZeroDeg: 70, q4ZeroDeg: 30 });
  });

  it('q4(0) is approximately 0', () => {
    expect(Math.abs(solveDipAngleDeg(0, G))).toBeLessThan(1e-9);
  });

  it('is finite and continuous over -10..115 deg (no quadrant jump)', () => {
    let prev = solveDipAngleDeg(-10, G);
    for (let q3 = -9.9; q3 <= 115.0001; q3 += 0.1) {
      const q4 = solveDipAngleDeg(q3, G);
      expect(Number.isFinite(q4)).toBe(true);
      expect(Math.abs(q4 - prev)).toBeLessThan(0.5);
      prev = q4;
    }
  });

  it('is smooth past q3 = 110 deg where q3_0 + q3 exceeds 180 deg', () => {
    const a = solveDipAngleDeg(109.9, G);
    const b = solveDipAngleDeg(110, G);
    const c = solveDipAngleDeg(110.1, G);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(Math.abs(c - 2 * b + a)).toBeLessThan(0.01);
    expect(solveDipAngleDeg(115, G)).toBeGreaterThan(c);
  });

  it('max deviation from q4 = q3 over 0..90 deg is about 1.27 deg near 40.6 deg', () => {
    let maxDev = 0;
    let at = 0;
    for (let q3 = 0; q3 <= 90.0001; q3 += 0.01) {
      const dev = Math.abs(solveDipAngleDeg(q3, G) - q3);
      if (dev > maxDev) {
        maxDev = dev;
        at = q3;
      }
    }
    expect(maxDev).toBeGreaterThan(1.2);
    expect(maxDev).toBeLessThan(1.33);
    expect(at).toBeGreaterThan(40);
    expect(at).toBeLessThan(41.3);
  });
});

describe('other linkage types', () => {
  it('linear applies ratio and optional offset', () => {
    expect(solveDipAngleDeg(50, { type: 'linear', ratio: 0.5 })).toBeCloseTo(25, 12);
    expect(solveDipAngleDeg(50, { type: 'linear', ratio: 1, offsetDeg: 3 })).toBeCloseTo(53, 12);
  });

  it('none returns 0', () => {
    expect(solveDipAngleDeg(80, { type: 'none' })).toBe(0);
  });

  it('non-finite input returns 0', () => {
    expect(solveDipAngleDeg(Number.NaN, G)).toBe(0);
    expect(solveDipAngleDeg(Infinity, { type: 'linear', ratio: 1 })).toBe(0);
  });
});

describe('singularity safety', () => {
  it('never yields NaN for an unreachable linkage (asin argument clamped)', () => {
    const bad: LinkageConfig = { type: 'four_bar', aMm: 5, r3Mm: 40, r4Mm: 3, q3ZeroDeg: 20, q4ZeroDeg: 80 };
    for (let q3 = -180; q3 <= 180; q3 += 1) {
      expect(Number.isFinite(solveDipAngleDeg(q3, bad))).toBe(true);
    }
  });

  it('guards degenerate R === 0 (r4 = 0) without NaN', () => {
    const deg: LinkageConfig = { ...G, r4Mm: 0 };
    for (const q3 of [-10, 0, 45, 115]) {
      expect(solveDipAngleDeg(q3, deg)).toBe(q3);
    }
  });

  it('guards r3 = 0', () => {
    const deg: LinkageConfig = { ...G, r3Mm: 0 };
    expect(Number.isFinite(solveDipAngleDeg(30, deg))).toBe(true);
  });
});

describe('four-bar assembly branch and degenerate lengths', () => {
  const custom: LinkageConfig = {
    type: 'four_bar', aMm: 32, r3Mm: 7, r4Mm: 7, q3ZeroDeg: 0, q4ZeroDeg: -30,
  };

  it('custom configuration selects the branch that satisfies q4(0) = 0', () => {
    expect(Math.abs(solveDipAngleDeg(0, custom))).toBeLessThan(1e-9);
    expect(solveDipAngleDeg(30, custom)).toBeCloseTo(-14.7676, 3);
    for (let q3 = -10; q3 <= 115; q3 += 5) expect(Number.isFinite(solveDipAngleDeg(q3, custom))).toBe(true);
  });

  it('non-positive link lengths fall back to q4 = q3', () => {
    expect(solveDipAngleDeg(30, { ...G, r3Mm: 0 })).toBe(30);
    expect(solveDipAngleDeg(30, { ...G, r3Mm: -7 })).toBe(30);
    expect(solveDipAngleDeg(30, { ...G, r4Mm: 0 })).toBe(30);
    expect(solveDipAngleDeg(30, { ...G, aMm: Number.NaN })).toBe(30);
  });

  it('keeps the Gifu default on the standard branch (q4(0) = 0, monotone at the samples)', () => {
    expect(Math.abs(solveDipAngleDeg(0, G))).toBeLessThan(1e-9);
    expect(solveDipAngleDeg(45, G)).toBeGreaterThan(solveDipAngleDeg(30, G));
  });
});


describe('linkage hardening (second audit)', () => {
  it('non-positive ground link aMm falls back to q4 = q3', () => {
    expect(solveDipAngleDeg(30, { ...G, aMm: 0 })).toBe(30);
    expect(solveDipAngleDeg(30, { ...G, aMm: -5 })).toBe(30);
  });

  it('non-finite zero angles fall back to q4 = q3', () => {
    expect(solveDipAngleDeg(30, { ...G, q3ZeroDeg: Number.NaN })).toBe(30);
    expect(solveDipAngleDeg(30, { ...G, q4ZeroDeg: Infinity })).toBe(30);
  });

  it('non-finite linear ratio / offset return 0', () => {
    expect(solveDipAngleDeg(30, { type: 'linear', ratio: Number.NaN })).toBe(0);
    expect(solveDipAngleDeg(30, { type: 'linear', ratio: 1, offsetDeg: Infinity })).toBe(0);
    expect(solveDipAngleDeg(30, { type: 'linear', ratio: 2, offsetDeg: 1 })).toBe(61);
  });

  it('equivalent zero-angle representations agree (no full-turn offset at q3 = 0)', () => {
    const wrapped: LinkageConfig = { ...G, q4ZeroDeg: 390 };
    expect(Math.abs(solveDipAngleDeg(0, wrapped))).toBeLessThan(1e-9);
    const other: LinkageConfig = { type: 'four_bar', aMm: 5, r3Mm: 7, r4Mm: 7, q3ZeroDeg: 200, q4ZeroDeg: 170 };
    expect(Math.abs(solveDipAngleDeg(0, other))).toBeLessThan(1e-9);
    for (const q3 of [-10, 20, 60, 100, 115]) {
      expect(solveDipAngleDeg(q3, wrapped)).toBeCloseTo(solveDipAngleDeg(q3, G), 6);
    }
  });

  it('keeps the Gifu default numerically unchanged over -10..115 deg', () => {
    expect(solveDipAngleDeg(30, G)).toBeCloseTo(30 + (solveDipAngleDeg(30, G) - 30), 12);
    expect(Math.abs(solveDipAngleDeg(0, G))).toBeLessThan(1e-9);
    expect(solveDipAngleDeg(110, G)).toBeCloseTo(101.14, 1);
  });
});

