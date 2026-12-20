// Shared test helpers (not a test file: Vitest only collects *.test.ts).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cloneProfile, parseHandProfile, type HandProfile } from '../src/core/profileSchema';

export function readProfileJson(name: string): unknown {
  const url = new URL(`../public/assets/profiles/${name}.json`, import.meta.url);
  const text = readFileSync(fileURLToPath(url), 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

export function loadProfileFile(name: '3f_human' | '3f_sym120'): HandProfile {
  return parseHandProfile(readProfileJson(name));
}

/** Scale every length in a profile by `s` (offsets, link lengths, four-bar dimensions). Angles unchanged. */
export function scaleProfile(profile: HandProfile, s: number): HandProfile {
  const p = cloneProfile(profile);
  for (const f of p.fingers) {
    f.basePose.offsetMm = f.basePose.offsetMm.map((v) => v * s) as typeof f.basePose.offsetMm;
    const j = f.joints;
    j.sg90.offsetFromBaseMm = j.sg90.offsetFromBaseMm.map((v) => v * s) as typeof j.sg90.offsetFromBaseMm;
    j.mcp.offsetFromPrevMm = j.mcp.offsetFromPrevMm.map((v) => v * s) as typeof j.mcp.offsetFromPrevMm;
    j.mcp.lengthMm *= s;
    j.pip.lengthMm *= s;
    j.dip.lengthMm *= s;
    if (j.dip.coupling.type === 'four_bar') {
      j.dip.coupling.aMm *= s;
      j.dip.coupling.r3Mm *= s;
      j.dip.coupling.r4Mm *= s;
    }
  }
  p.moduleClearanceMm *= s;
  return p;
}

export function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
  }
  return obj;
}
