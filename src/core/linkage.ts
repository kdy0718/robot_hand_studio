// Gifu Hand III planar four-bar PIP-DIP coupling (explicit closed form, Section 2.3).
// Angles in degrees at the API boundary; lengths in mm.

export type LinkageConfig =
  | { type: 'four_bar'; aMm: number; r3Mm: number; r4Mm: number; q3ZeroDeg: number; q4ZeroDeg: number }
  | { type: 'linear'; ratio: number; offsetDeg?: number }
  | { type: 'none' };

export const GIFU_HAND_III_DEFAULT_LINKAGE = {
  type: 'four_bar',
  aMm: 32,
  r3Mm: 7,
  r4Mm: 7,
  q3ZeroDeg: 70,
  q4ZeroDeg: 30,
} as const satisfies LinkageConfig;

const DEG = Math.PI / 180;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Solve the DIP angle q4 (deg) from the PIP angle q3 (deg).
 * - four_bar: explicit solution; atan2(c2, c3) avoids the quadrant jump past
 *   q3ZeroDeg + q3 = 180 deg, and asin's argument is clamped to [-1, 1] so
 *   near-singular / unreachable geometry never yields NaN.
 *   Degenerate geometry (R === 0, e.g. r4 === 0 or r3 === 0) falls back to q4 = q3.
 * - linear: q4 = ratio * q3 + offsetDeg.
 * - none: no coupling, DIP stays at 0 deg.
 * Non-finite q3 returns 0.
 */
export function solveDipAngleDeg(q3Deg: number, config: LinkageConfig): number {
  if (!Number.isFinite(q3Deg)) return 0;

  switch (config.type) {
    case 'none':
      return 0;
    case 'linear': {
      const offset = config.offsetDeg ?? 0;
      if (!Number.isFinite(config.ratio) || !Number.isFinite(offset)) return 0;
      return config.ratio * q3Deg + offset;
    }
    case 'four_bar':
      return solveFourBar(q3Deg, config);
  }
}

function solveFourBar(
  q3Deg: number,
  cfg: Extract<LinkageConfig, { type: 'four_bar' }>,
): number {
  const { aMm: a, r3Mm: r3, r4Mm: r4, q3ZeroDeg, q4ZeroDeg } = cfg;
  // Degenerate / non-physical link lengths or non-finite zero angles: fall back to q4 = q3.
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(r3) ||
    !Number.isFinite(r4) ||
    !Number.isFinite(q3ZeroDeg) ||
    !Number.isFinite(q4ZeroDeg) ||
    !(a > 0) ||
    !(r3 > 0) ||
    !(r4 > 0)
  ) {
    return q3Deg;
  }
  const q30 = q3ZeroDeg * DEG;
  const q40 = q4ZeroDeg * DEG;

  // Length of the coupler (floating) link, fixed by the zero configuration.
  const bx = a - r4 * Math.cos(q40) + r3 * Math.cos(q30);
  const by = r4 * Math.sin(q40) + r3 * Math.sin(q30);
  const b2 = bx * bx + by * by;

  const th3 = q30 + q3Deg * DEG;
  const c1 = a * a + r3 * r3 + r4 * r4 - b2 + 2 * a * r3 * Math.cos(th3);
  const c2 = 2 * r4 * (a + r3 * Math.cos(th3));
  const c3 = 2 * r3 * r4 * Math.sin(th3);

  const R = Math.hypot(c2, c3);
  if (!(R > 0) || !Number.isFinite(R) || !Number.isFinite(c1)) return q3Deg;

  const arg = clamp(c1 / R, -1, 1);
  const phi = Math.atan2(c2, c3);
  const asinArg = Math.asin(arg);

  // Assembly branch: pick the asin branch that reproduces q4(0) = 0 for this configuration.
  const phi0 = Math.atan2(2 * r4 * (a + r3 * Math.cos(q30)), 2 * r3 * r4 * Math.sin(q30));
  const standardBranch = Math.cos(phi0 - q40) >= 0;
  const raw = standardBranch ? phi - asinArg - q40 : phi - (Math.PI - asinArg) - q40;
  // Wrap to [-180, 180] so equivalent zero-angle representations (e.g. 30 vs 390 deg) agree.
  return Math.atan2(Math.sin(raw), Math.cos(raw)) / DEG;
}
