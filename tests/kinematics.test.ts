import { Matrix4, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import {
  clampAngles,
  computeFingerFK,
  computeHandFK,
  DEG2RAD,
  KINEMATICS_ROOT,
  withUpdatedFingerBasePose,
} from '../src/core/kinematics';
import { resolveAssetUrl } from '../src/core/assetUrl';
import { solveDipAngleDeg } from '../src/core/linkage';
import {
  cloneProfile,
  loadProfileByPath,
  parseHandProfile,
  ProfileValidationError,
  type FingerDef,
  type HandProfile,
} from '../src/core/profileSchema';
import { loadProfileFile, readProfileJson } from './helpers';

type Json = Record<string, any>;
const raw = (name: string): Json => structuredClone(readProfileJson(name)) as Json;

function axisRot(axis: 'x' | 'y' | 'z', deg: number): Matrix4 {
  const r = deg * DEG2RAD;
  if (axis === 'x') return new Matrix4().makeRotationX(r);
  return axis === 'y' ? new Matrix4().makeRotationY(r) : new Matrix4().makeRotationZ(r);
}

// R = Rz(yaw) * Ry(pitch) * Rx(roll)
function rpy(r: number, p: number, y: number): Matrix4 {
  return axisRot('z', y).multiply(axisRot('y', p)).multiply(axisRot('x', r));
}

function tr(x: number, y: number, z: number): Matrix4 {
  return new Matrix4().makeTranslation(x, y, z);
}

/** Independent re-derivation of the chain Wrist -> Palm -> Base -> SG90 -> MCP -> PIP -> DIP -> Tip. */
function manualTip(profile: HandProfile, f: FingerDef, sg: number, mcp: number, pip: number): Matrix4 {
  const j = f.joints;
  const dipDeg = solveDipAngleDeg(pip, j.dip.coupling);
  const wrist = tr(...profile.wrist.offsetMm).multiply(rpy(...profile.wrist.rpyDeg));
  return wrist
    .multiply(tr(...f.basePose.offsetMm))
    .multiply(rpy(...f.basePose.rpyDeg))
    .multiply(tr(...j.sg90.offsetFromBaseMm))
    .multiply(axisRot(j.sg90.axis, j.sg90.sign * sg))
    .multiply(tr(...j.mcp.offsetFromPrevMm))
    .multiply(axisRot(j.mcp.axis, j.mcp.sign * mcp))
    .multiply(tr(0, 0, j.mcp.lengthMm))
    .multiply(axisRot(j.pip.axis, j.pip.sign * pip))
    .multiply(tr(0, 0, j.pip.lengthMm))
    .multiply(axisRot(j.dip.axis, j.dip.sign * dipDeg))
    .multiply(tr(0, 0, j.dip.lengthMm));
}

function expectMatrixClose(a: Matrix4, b: Matrix4, digits = 6): void {
  for (let i = 0; i < 16; i++) expect(a.elements[i]).toBeCloseTo(b.elements[i], digits);
}

describe('profile JSON validation', () => {
  it('accepts the built-in 3f_human profile', () => {
    const p = loadProfileFile('3f_human');
    expect(p.id).toBe('3f_human');
    expect(p.handType).toBe('asymmetric_human');
    expect(p.moduleClearanceMm).toBe(22);
    expect(p.wrist.dof).toBe(0);
    expect(p.fingers.map((f) => f.nodeId)).toEqual([1, 2, 3]);
    expect(p.fingers[0].role).toBe('thumb');
    expect(p.fingers[1].role).toBe('finger');
    expect(p.presets.map((x) => x.id)).toEqual(['open', 'pinch', 'tripod', 'power_grip']);
    for (const f of p.fingers) {
      expect(f.joints.dip.coupling).toEqual({ type: 'four_bar', aMm: 26, r3Mm: 7, r4Mm: 7, q3ZeroDeg: 70, q4ZeroDeg: 30 });
    }
  });

  it('accepts the built-in 3f_sym120 profile on a 42 mm palm radius at 0/120/240 deg', () => {
    const p = loadProfileFile('3f_sym120');
    expect(p.handType).toBe('symmetric_120');
    expect(p.moduleClearanceMm).toBe(22);
    expect(p.fingers.some((f) => f.role === 'thumb')).toBe(false);
    expect(p.presets.map((x) => x.id)).toEqual(['open', 'concentric_grip', 'parallel_pinch']);
    p.fingers.forEach((f, i) => {
      const [x, y] = f.basePose.offsetMm;
      expect(Math.hypot(x, y)).toBeCloseTo(42, 3);
      const angle = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
      expect(angle).toBeCloseTo(i * 120, 3);
    });
  });

  it('defaults moduleClearanceMm to 30 when omitted', () => {
    const r = raw('3f_human');
    delete r.moduleClearanceMm;
    expect(parseHandProfile(r).moduleClearanceMm).toBe(30);
  });

  it('rejects non-finite numbers', () => {
    const a = raw('3f_human');
    a.fingers[0].basePose.offsetMm[0] = NaN;
    expect(() => parseHandProfile(a)).toThrow(ProfileValidationError);
    const b = raw('3f_human');
    b.fingers[1].joints.mcp.lengthMm = Infinity;
    expect(() => parseHandProfile(b)).toThrow(ProfileValidationError);
    const c = raw('3f_human');
    c.palm.fallbackDimensionsMm = [24, NaN, 60];
    expect(() => parseHandProfile(c)).toThrow(/finite/);
  });

  it('rejects duplicate nodeIds, bad node ids and bad ranges', () => {
    const dup = raw('3f_human');
    dup.fingers[2].nodeId = 2;
    expect(() => parseHandProfile(dup)).toThrow(/duplicate nodeId 2/);
    const badId = raw('3f_human');
    badId.fingers[2].nodeId = 6;
    expect(() => parseHandProfile(badId)).toThrow(ProfileValidationError);
    const range = raw('3f_human');
    range.fingers[1].joints.mcp.maxDeg = 120;
    expect(() => parseHandProfile(range)).toThrow(/within 0\.\.115/);
    const inverted = raw('3f_human');
    inverted.fingers[1].joints.pip.minDeg = 100;
    inverted.fingers[1].joints.pip.maxDeg = 50;
    expect(() => parseHandProfile(inverted)).toThrow(/minDeg must be < maxDeg/);
  });

  it('rejects structural errors', () => {
    const wrist = raw('3f_human');
    wrist.wrist.dof = 1;
    expect(() => parseHandProfile(wrist)).toThrow(/dof/);
    const type = raw('3f_human');
    type.handType = 'quad';
    expect(() => parseHandProfile(type)).toThrow(/handType/);
    const none = raw('3f_human');
    none.fingers = [];
    expect(() => parseHandProfile(none)).toThrow(/fingers/);
    const preset = raw('3f_human');
    preset.presets[0].targets['2'].mcp = 130;
    expect(() => parseHandProfile(preset)).toThrow(/0\.\.115/);
    const ghost = raw('3f_human');
    ghost.presets[0].targets['4'] = { sg90: 0, mcp: 0, pip: 0 };
    expect(() => parseHandProfile(ghost)).toThrow(/unknown nodeId/);
    const mesh = raw('3f_human');
    mesh.palm.mesh = '../secret.stl';
    expect(() => parseHandProfile(mesh)).toThrow(/relative path/);
    expect(() => parseHandProfile(null)).toThrow(ProfileValidationError);
  });
});

describe('forward kinematics', () => {
  it('keeps the World -> Wrist -> Palm -> Fingers root hierarchy', () => {
    expect(KINEMATICS_ROOT).toEqual(['World', 'Wrist', 'Palm', 'Fingers']);
  });

  it('places the straight finger along +Z (Z-up) at zero angles', () => {
    const p = loadProfileFile('3f_human');
    const index = computeHandFK(p, undefined).fingers.get(2)!;
    expect(index.dipDeg).toBeCloseTo(0, 6);
    expect(index.pointsMm.base).toEqual([32.5, 0, 75]);
    expect(index.pointsMm.mcp[2]).toBeCloseTo(75 + 44.5424, 6);
    expect(index.pointsMm.pip[2]).toBeCloseTo(75 + 44.5424 + 44, 6);
    expect(index.pointsMm.dip[2]).toBeCloseTo(75 + 44.5424 + 44 + 26, 6);
    expect(index.pointsMm.tip[0]).toBeCloseTo(32.5, 6);
    expect(index.pointsMm.tip[1]).toBeCloseTo(0, 6);
    expect(index.pointsMm.tip[2]).toBeCloseTo(75 + 44.5424 + 44 + 26 + 23.1457, 6);
  });

  it('flexes toward -Y (palmar) for a pitch about local X', () => {
    const p = loadProfileFile('3f_human');
    const index = p.fingers.find((f) => f.nodeId === 2)!;
    const fk = computeFingerFK(index, { sg90: 0, mcp: 90, pip: 0 });
    expect(fk.pointsMm.pip[0]).toBeCloseTo(32.5, 6);
    expect(fk.pointsMm.pip[1]).toBeCloseTo(-44, 6);
    expect(fk.pointsMm.pip[2]).toBeCloseTo(75 + 44.5424, 6);
  });

  it('matches an independent World->Wrist->Palm->Base->SG90->MCP->PIP->DIP->Tip composition', () => {
    const angleSets = [
      { sg90: 0, mcp: 0, pip: 0 },
      { sg90: 10, mcp: 40, pip: 50 },
      { sg90: -8, mcp: 88, pip: 110 }, // mcp stays inside the 0..90 deg CAD range (the manual chain does not clamp)
    ];
    for (const name of ['3f_human', '3f_sym120'] as const) {
      const p = cloneProfile(loadProfileFile(name));
      p.wrist.offsetMm = [12, -7, 30];
      p.wrist.rpyDeg = [5, -10, 25];
      for (const a of angleSets) {
        const hand = computeHandFK(p, { 1: a, 2: a, 3: a });
        for (const f of p.fingers) {
          const sg = Math.min(Math.max(a.sg90, f.joints.sg90.minDeg), f.joints.sg90.maxDeg);
          expectMatrixClose(hand.fingers.get(f.nodeId)!.tip, manualTip(p, f, sg, a.mcp, a.pip));
        }
      }
    }
  });

  it('applies the wrist transform to the finger bases and keeps palm == wrist', () => {
    const p = cloneProfile(loadProfileFile('3f_human'));
    p.wrist.offsetMm = [10, 20, 30];
    p.wrist.rpyDeg = [0, 0, 90];
    const fk = computeHandFK(p, undefined);
    const expected = new Vector3(32.5, 0, 75).applyMatrix4(
      new Matrix4().makeTranslation(10, 20, 30).multiply(new Matrix4().makeRotationZ(Math.PI / 2)),
    );
    const base = fk.fingers.get(2)!.pointsMm.base;
    expect(base[0]).toBeCloseTo(expected.x, 6);
    expect(base[1]).toBeCloseTo(expected.y, 6);
    expect(base[2]).toBeCloseTo(expected.z, 6);
    expectMatrixClose(fk.palm, fk.wrist);
  });

  it('resolves dipDeg through solveDipAngleDeg (four_bar coupling)', () => {
    const p = loadProfileFile('3f_human');
    const index = p.fingers.find((f) => f.nodeId === 2)!;
    for (const pip of [0, 15, 30, 60, 90, 115]) {
      const fk = computeFingerFK(index, { sg90: 0, mcp: 20, pip });
      expect(fk.dipDeg).toBe(solveDipAngleDeg(pip, index.joints.dip.coupling));
    }
    const fk = computeFingerFK(index, { sg90: 0, mcp: 0, pip: 90 });
    expect(Math.abs(fk.dipDeg - 90)).toBeGreaterThan(0.5);
  });

  it('keeps rigid link lengths for every pose', () => {
    const f = loadProfileFile('3f_sym120').fingers[0];
    const fk = computeFingerFK(f, { sg90: 12, mcp: 70, pip: 80 });
    const len = (s: { startMm: number[]; endMm: number[] }) =>
      Math.hypot(s.endMm[0] - s.startMm[0], s.endMm[1] - s.startMm[1], s.endMm[2] - s.startMm[2]);
    expect(len(fk.segmentsMm.proximal)).toBeCloseTo(f.joints.mcp.lengthMm, 6);
    expect(len(fk.segmentsMm.middle)).toBeCloseTo(f.joints.pip.lengthMm, 6);
    expect(len(fk.segmentsMm.distal)).toBeCloseTo(f.joints.dip.lengthMm, 6);
  });

  it('clamps joint inputs and neutralises non-finite values', () => {
    const index = loadProfileFile('3f_human').fingers.find((f) => f.nodeId === 2)!;
    expect(clampAngles(index, { sg90: 99, mcp: 200, pip: -5 })).toEqual({ sg90: 25, mcp: 90, pip: 0 });
    expect(clampAngles(index, { sg90: NaN, mcp: Infinity, pip: undefined })).toEqual({ sg90: 0, mcp: 0, pip: 0 });
    const fk = computeFingerFK(index, { sg90: 0, mcp: 500, pip: 500 });
    expect(fk.anglesDeg).toEqual({ sg90: 0, mcp: 90, pip: 115 });
    expect(fk.pointsMm.tip.every(Number.isFinite)).toBe(true);
  });

  it('supports an arbitrary finger count keyed by nodeId (5 fingers, no 3-finger assumption)', () => {
    const base = loadProfileFile('3f_human');
    const template = cloneProfile(base).fingers[1];
    const five = {
      ...cloneProfile(base),
      fingers: [1, 2, 3, 4, 5].map((id) => ({
        ...structuredClone(template),
        nodeId: id,
        label: `F${id}`,
        role: id === 1 ? 'thumb' : 'finger',
        basePose: { offsetMm: [0, -40 + (id - 1) * 20, 60], rpyDeg: [0, 0, 0] },
      })),
      presets: [],
      visuals: { fingers: {} },
    };
    const p = parseHandProfile(JSON.parse(JSON.stringify(five)));
    const fk = computeHandFK(p, { 4: { sg90: 0, mcp: 90, pip: 0 } });
    expect([...fk.fingers.keys()]).toEqual([1, 2, 3, 4, 5]);
    expect(fk.fingers.get(4)!.pointsMm.pip[1]).toBeCloseTo(20 - 44, 6); // base y = -40 + 3 * 20; flexes toward -Y
    expect(fk.fingers.get(4)!.pointsMm.pip[2]).toBeCloseTo(60 + 44.5424, 6);
    expect(fk.fingers.get(5)!.pointsMm.tip[2]).toBeCloseTo(60 + 44.5424 + 44 + 26 + 23.1457, 6);
    expect(fk.fingers.get(1)!.pointsMm.base[1]).toBeCloseTo(-40, 6);
    expect(fk.fingers.get(5)!.pointsMm.base[1]).toBeCloseTo(40, 6);

    const single: HandProfile = { ...p, fingers: [p.fingers[2]] };
    expect(computeHandFK(single, undefined).fingers.size).toBe(1);
  });
});

describe('withUpdatedFingerBasePose', () => {
  it('returns a new profile and never mutates the original', () => {
    const p = loadProfileFile('3f_human');
    const before = JSON.stringify(p);
    const updated = withUpdatedFingerBasePose(p, 2, { offsetMm: [1, 2, 3], rpyDeg: [4, 5, 6] });
    expect(JSON.stringify(p)).toBe(before);
    expect(updated).not.toBe(p);
    expect(updated.fingers.find((f) => f.nodeId === 2)!.basePose).toEqual({ offsetMm: [1, 2, 3], rpyDeg: [4, 5, 6] });
    expect(updated.fingers[0]).toBe(p.fingers[0]);
    expect(updated.fingers[2]).toBe(p.fingers[2]);
    expect(computeHandFK(updated, undefined).fingers.get(2)!.pointsMm.base).toEqual([1, 2, 3]);
  });

  it('rejects unknown nodeIds and non-finite poses', () => {
    const p = loadProfileFile('3f_human');
    expect(() => withUpdatedFingerBasePose(p, 9, { offsetMm: [0, 0, 0], rpyDeg: [0, 0, 0] })).toThrow(/Unknown nodeId/);
    expect(() => withUpdatedFingerBasePose(p, 1, { offsetMm: [NaN, 0, 0], rpyDeg: [0, 0, 0] })).toThrow(/finite/);
  });
});

describe('loadProfileByPath', () => {
  const body = () => JSON.stringify(readProfileJson('3f_human'));
  const okFetch = (urls: string[]) => async (url: string) => {
    urls.push(url);
    return new Response(body(), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  it('resolves against BASE_URL for local dev and GitHub Pages', async () => {
    const urls: string[] = [];
    await loadProfileByPath('profiles/3f_human.json', { fetchFn: okFetch(urls), baseUrl: '/' });
    await loadProfileByPath('profiles/3f_human.json', { fetchFn: okFetch(urls), baseUrl: '/robot_hand_studio/' });
    expect(urls).toEqual(['/assets/profiles/3f_human.json', '/robot_hand_studio/assets/profiles/3f_human.json']);
  });

  it('normalizes a missing trailing slash and leading ./ or / in the relative path', async () => {
    const urls: string[] = [];
    await loadProfileByPath('./profiles/3f_human.json', { fetchFn: okFetch(urls), baseUrl: '/robot_hand_studio' });
    await loadProfileByPath('/profiles/3f_human.json', { fetchFn: okFetch(urls), baseUrl: '/robot_hand_studio/' });
    await loadProfileByPath('profiles\\3f_human.json', { fetchFn: okFetch(urls), baseUrl: '' });
    expect(urls).toEqual([
      '/robot_hand_studio/assets/profiles/3f_human.json',
      '/robot_hand_studio/assets/profiles/3f_human.json',
      '/assets/profiles/3f_human.json',
    ]);
  });

  it('uses the Vite BASE_URL by default', async () => {
    const urls: string[] = [];
    await loadProfileByPath('profiles/3f_human.json', { fetchFn: okFetch(urls) });
    expect(urls[0].endsWith('assets/profiles/3f_human.json')).toBe(true);
    expect(urls[0].startsWith(import.meta.env.BASE_URL)).toBe(true);
  });

  it('returns a validated profile', async () => {
    const p = await loadProfileByPath('profiles/3f_human.json', { fetchFn: okFetch([]), baseUrl: '/' });
    expect(p.id).toBe('3f_human');
    expect(p.fingers).toHaveLength(3);
  });

  it('rejects on HTTP errors, network failures, bad JSON and invalid profiles', async () => {
    const baseUrl = '/';
    await expect(
      loadProfileByPath('profiles/missing.json', { baseUrl, fetchFn: async () => new Response('nope', { status: 404 }) }),
    ).rejects.toThrow(/HTTP 404/);
    await expect(
      loadProfileByPath('profiles/x.json', {
        baseUrl,
        fetchFn: async () => {
          throw new Error('offline');
        },
      }),
    ).rejects.toThrow(/offline/);
    await expect(
      loadProfileByPath('profiles/x.json', { baseUrl, fetchFn: async () => new Response('<!doctype html>', { status: 200 }) }),
    ).rejects.toThrow(/not valid JSON/);
    await expect(
      loadProfileByPath('profiles/x.json', { baseUrl, fetchFn: async () => new Response('{"id":"x"}', { status: 200 }) }),
    ).rejects.toBeInstanceOf(ProfileValidationError);
  });
});

describe('remediation: validation hardening', () => {
  it('clampAngles clamps non-finite inputs into joint ranges that exclude 0', () => {
    const f = structuredClone(loadProfileFile('3f_human').fingers[1]);
    f.joints.sg90.minDeg = 10;
    f.joints.sg90.maxDeg = 70;
    f.joints.mcp.minDeg = 15;
    f.joints.pip.minDeg = 20;
    expect(clampAngles(f, { sg90: NaN, mcp: Infinity, pip: undefined })).toEqual({ sg90: 10, mcp: 15, pip: 20 });
    expect(clampAngles(f, { sg90: -Infinity, mcp: NaN, pip: NaN })).toEqual({ sg90: 10, mcp: 15, pip: 20 });
    const fk = computeFingerFK(f, { sg90: NaN, mcp: NaN, pip: NaN });
    expect(fk.anglesDeg).toEqual({ sg90: 10, mcp: 15, pip: 20 });
  });

  it('rejects sparse array holes in Vec3 / Vec6 tuples', () => {
    const a = raw('3f_human');
    delete a.fingers[0].basePose.offsetMm[1]; // keeps length 3, leaves a hole
    expect(() => parseHandProfile(a)).toThrow(/finite/);
    const b = raw('3f_human');
    b.palm.meshAlignXyzRpy = [0, 0, 0, 0, 0, 0];
    delete b.palm.meshAlignXyzRpy[3];
    expect(() => parseHandProfile(b)).toThrow(/finite/);
  });

  it('checks preset mcp/pip against each finger own minDeg..maxDeg', () => {
    const mcp = raw('3f_human');
    mcp.fingers[1].joints.mcp.minDeg = 10; // the 'open' preset sets node 2 mcp = 0
    expect(() => parseHandProfile(mcp)).toThrow(/outside the finger mcp range/);
    const pip = raw('3f_human');
    pip.fingers[1].joints.pip.maxDeg = 20; // the 'pinch' preset sets node 2 pip = 27
    expect(() => parseHandProfile(pip)).toThrow(/outside the finger pip range/);
    expect(parseHandProfile(raw('3f_human')).presets).toHaveLength(4);
  });

  it('rejects aliased node keys (01, " 1") in visuals.fingers and preset targets', () => {
    const v = raw('3f_human');
    v.visuals.fingers['01'] = { ...v.visuals.fingers['1'] };
    expect(() => parseHandProfile(v)).toThrow(/canonical/);
    const t = raw('3f_human');
    t.presets[0].targets['01'] = { sg90: 0, mcp: 0, pip: 0 };
    expect(() => parseHandProfile(t)).toThrow(/canonical/);
    const s = raw('3f_human');
    s.presets[0].targets[' 1'] = { sg90: 0, mcp: 0, pip: 0 };
    expect(() => parseHandProfile(s)).toThrow(/canonical/);
  });

  it.each([
    '%2e%2e/secret.stl',
    '%252e%252e/secret.stl',
    'a/..%2fb.stl',
    'a.stl?x=1',
    'a.stl#frag',
    '//evil.example/x.stl',
    '/abs/x.stl',
    'C:/x.stl',
    'a%00b.stl',
    'a%zz.stl',
    '../x.stl',
    '..\\x.stl',
    '',
  ])('rejects mesh path %j', (bad) => {
    const r = raw('3f_human');
    r.palm.mesh = bad;
    expect(() => parseHandProfile(r)).toThrow(ProfileValidationError);
  });

  it('resolveAssetUrl confines paths to assets/ and keeps valid paths unchanged', () => {
    expect(resolveAssetUrl('./meshes/a.stl', '/')).toBe('/assets/meshes/a.stl');
    expect(resolveAssetUrl('/meshes/a.stl', '/x/')).toBe('/x/assets/meshes/a.stl');
    expect(resolveAssetUrl('meshes\\a.stl', '/x')).toBe('/x/assets/meshes/a.stl');
    for (const bad of ['%2e%2e/x', '..', 'a/../b', 'x?y', 'x#y', '//h/x', 'a:b', '   ', 'a//b']) {
      expect(() => resolveAssetUrl(bad, '/')).toThrow();
    }
  });

  it('loadProfileByPath rejects an escaping path without fetching', async () => {
    let called = 0;
    const fetchFn = async () => {
      called++;
      return new Response('{}');
    };
    await expect(loadProfileByPath('../x.json', { baseUrl: '/', fetchFn })).rejects.toThrow();
    await expect(loadProfileByPath('%2e%2e/x.json', { baseUrl: '/', fetchFn })).rejects.toThrow();
    expect(called).toBe(0);
  });
});

