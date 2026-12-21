import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  analyzeWorkspaceAndOpposability,
  checkModuleInterference,
  compareLayoutSnapshots,
  evaluateTestObjectGrasp,
  objectSignedDistance,
  type TestObject,
} from '../src/analysis/graspAnalyzer';
import { runGraspTask, type GraspTask, type GraspWorkerRequest } from '../src/analysis/graspTasks';
import { AnalysisCancelledError, GraspWorkerClient, type WorkerLike } from '../src/analysis/graspWorkerClient';
import { fingerTotalLengthMm, withUpdatedFingerBasePose } from '../src/core/kinematics';
import { cloneProfile, type HandProfile, type Vec3 } from '../src/core/profileSchema';
import { deepFreeze, loadProfileFile, scaleProfile } from './helpers';

const FAST = { steps: { sg90: 3, mcp: 8, pip: 8 } };

function moveFinger(p: HandProfile, nodeId: number, offsetMm: Vec3): HandProfile {
  const f = p.fingers.find((x) => x.nodeId === nodeId)!;
  return withUpdatedFingerBasePose(p, nodeId, { offsetMm, rpyDeg: f.basePose.rpyDeg });
}

describe('checkModuleInterference', () => {
  it('flags pairs closer than moduleClearanceMm with exact distance and deficit', () => {
    const draft = moveFinger(loadProfileFile('3f_human'), 3, [32.5 - 20, 0, 75]); // 20 mm from finger 2
    const r = checkModuleInterference(draft);
    expect(r.clearanceMm).toBe(22);
    expect(r.count).toBe(1);
    expect(r.pairs[0].nodeA).toBe(2);
    expect(r.pairs[0].nodeB).toBe(3);
    expect(r.pairs[0].distanceMm).toBeCloseTo(20, 9);
    expect(r.pairs[0].clearanceMm).toBe(22);
    expect(r.pairs[0].deficitMm).toBeCloseTo(2, 9);
    expect(r.minDistanceMm).toBeCloseTo(20, 9);
  });

  it('treats exactly the clearance (and anything above) as clear', () => {
    const base = loadProfileFile('3f_human');
    expect(checkModuleInterference(moveFinger(base, 3, [32.5 - 22, 0, 75])).count).toBe(0);
    expect(checkModuleInterference(moveFinger(base, 3, [32.5 - 21.999, 0, 75])).count).toBe(1);
    expect(checkModuleInterference(moveFinger(base, 3, [32.5 - 45, 0, 75])).count).toBe(0);
  });

  it('uses 3D Euclidean distance and honours a custom clearance', () => {
    const base = cloneProfile(loadProfileFile('3f_human'));
    base.moduleClearanceMm = 40;
    const r = checkModuleInterference(moveFinger(base, 3, [32.5 + 30, 0, 75 + 20])); // sqrt(30^2 + 20^2) = 36.06
    const pair = r.pairs.find((p) => p.nodeA === 2 && p.nodeB === 3)!;
    expect(pair.distanceMm).toBeCloseTo(Math.hypot(30, 20), 9);
    expect(pair.deficitMm).toBeCloseTo(40 - Math.hypot(30, 20), 9);
  });

  it('reports the built-in profiles as clear at the 22 mm CAD module clearance', () => {
    expect(checkModuleInterference(loadProfileFile('3f_human')).count).toBe(0);
    const sym = checkModuleInterference(loadProfileFile('3f_sym120'));
    expect(sym.count).toBe(0);
    expect(sym.minDistanceMm).toBeCloseTo(42 * Math.sqrt(3), 4);
  });
});

describe('analyzeWorkspaceAndOpposability', () => {
  it('is deterministic and keeps mm^3 / cm^3 consistent', () => {
    const p = loadProfileFile('3f_human');
    const a = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6, ...FAST });
    const b = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6, ...FAST });
    expect(b).toEqual(a);
    expect(a.voxelSizeMm).toBe(6);
    for (const f of a.fingers) {
      expect(f.volumeMm3).toBe(f.voxelCount * 216);
      expect(f.volumeCm3).toBeCloseTo(f.volumeMm3 / 1000, 12);
      expect(f.voxelCount).toBeGreaterThan(0);
      expect(f.sampleCount).toBe(3 * 8 * 8);
      expect(f.voxelsMm.length).toBeLessThanOrEqual(f.voxelCount);
    }
  });

  it('J > 0 for the opposed thumb in 3f_human and is computed in mm (v_mm3 / d_mm^3)', () => {
    const p = loadProfileFile('3f_human');
    const r = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6 });
    expect(r.mode).toBe('thumb');
    expect(r.referenceNodeId).toBe(1);
    expect(r.referenceLengthMm).toBe(fingerTotalLengthMm(p.fingers[0]));
    expect(r.referenceLengthMm).toBe(93.1457);
    expect(r.opposabilityJ).toBeGreaterThan(0);
    const v = r.pairOverlaps.filter((o) => o.nodeA === 1 || o.nodeB === 1).reduce((s, o) => s + o.volumeMm3, 0);
    expect(r.opposabilityJ).toBeCloseTo(v / 93.1457 ** 3, 12);
    expect(r.totalOverlapCm3).toBeGreaterThan(0);
    expect(r.totalOverlapMm3).toBeCloseTo(r.totalOverlapCm3 * 1000, 9);
    expect(r.overlapVoxelsMm.length).toBeGreaterThan(0);
  });

  it('J is dimensionless: scaling every length (and the voxel) leaves it essentially unchanged', () => {
    const p = loadProfileFile('3f_human');
    const j1 = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6, ...FAST }).opposabilityJ;
    const j2 = analyzeWorkspaceAndOpposability(scaleProfile(p, 2), { voxelSizeMm: 12, ...FAST }).opposabilityJ;
    expect(j1).toBeGreaterThan(0);
    expect(Math.abs(j2 - j1) / j1).toBeLessThan(0.08);
  });

  it('J === 0 when the thumb is moved far away', () => {
    const far = moveFinger(loadProfileFile('3f_human'), 1, [0, -600, 32]);
    const r = analyzeWorkspaceAndOpposability(far, { voxelSizeMm: 6 });
    expect(r.opposabilityJ).toBe(0);
    expect(r.pairOverlaps.filter((o) => o.nodeA === 1 || o.nodeB === 1).every((o) => o.volumeMm3 === 0)).toBe(true);
  });

  it('uses symmetric mode (reference finger 1, all pairs) when there is no thumb role', () => {
    const r = analyzeWorkspaceAndOpposability(loadProfileFile('3f_sym120'), { voxelSizeMm: 6, ...FAST });
    expect(r.mode).toBe('symmetric');
    expect(r.referenceNodeId).toBe(1);
    expect(r.referenceLengthMm).toBe(93.1457);
    expect(r.pairOverlaps).toHaveLength(3);
    const sum = r.pairOverlaps.reduce((s, o) => s + o.volumeMm3, 0);
    expect(r.opposabilityJ).toBeCloseTo(sum / 93.1457 ** 3, 12);
    expect(r.opposabilityJ).toBeGreaterThan(0);
  });

  it('applies weights and caps returned voxels', () => {
    const p = loadProfileFile('3f_human');
    const base = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6, ...FAST });
    const doubled = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6, ...FAST, weights: { 2: 2, 3: 2 } });
    expect(doubled.opposabilityJ).toBeCloseTo(base.opposabilityJ * 2, 12);
    const zero = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6, ...FAST, weights: { 2: 0, 3: 0 } });
    expect(zero.opposabilityJ).toBe(0);
    const capped = analyzeWorkspaceAndOpposability(p, { voxelSizeMm: 6, ...FAST, maxVoxelsPerFinger: 25 });
    expect(capped.fingers.every((f) => f.voxelsMm.length <= 25)).toBe(true);
  });

  it('does not mutate a frozen profile', () => {
    const p = deepFreeze(cloneProfile(loadProfileFile('3f_human')));
    expect(() => analyzeWorkspaceAndOpposability(p, FAST)).not.toThrow();
    expect(() => checkModuleInterference(p)).not.toThrow();
    expect(() => evaluateTestObjectGrasp(p, { kind: 'sphere', centerMm: [0, 0, 500], radiusMm: 5 }, FAST)).not.toThrow();
  });
});

const GRASP = { steps: { sg90: 5, mcp: 24, pip: 24 } };
/** A point in front of the palm (palmar side is -Y) that all three CAD-layout 3f_human fingers can reach. */
const SPHERE_CENTER: Vec3 = [12, -90, 112];

describe('objectSignedDistance', () => {
  it('is exact for sphere, cylinder (each axis) and prism', () => {
    const s: TestObject = { kind: 'sphere', centerMm: [10, 0, 0], radiusMm: 5 };
    expect(objectSignedDistance(s, [20, 0, 0])).toBeCloseTo(5, 9);
    expect(objectSignedDistance(s, [10, 0, 0])).toBeCloseTo(-5, 9);
    const c: TestObject = { kind: 'cylinder', centerMm: [0, 0, 0], radiusMm: 10, heightMm: 40, axis: 'z' };
    expect(objectSignedDistance(c, [15, 0, 0])).toBeCloseTo(5, 9);
    expect(objectSignedDistance(c, [0, 0, 30])).toBeCloseTo(10, 9);
    expect(objectSignedDistance(c, [0, 0, 0])).toBeCloseTo(-10, 9);
    const cx: TestObject = { ...c, axis: 'x' };
    expect(objectSignedDistance(cx, [30, 0, 0])).toBeCloseTo(10, 9);
    expect(objectSignedDistance(cx, [0, 15, 0])).toBeCloseTo(5, 9);
    const pr: TestObject = { kind: 'prism', centerMm: [0, 0, 0], sizeMm: [10, 20, 30] };
    expect(objectSignedDistance(pr, [8, 0, 0])).toBeCloseTo(3, 9);
    expect(objectSignedDistance(pr, [0, 0, 0])).toBeCloseTo(-5, 9);
    expect(objectSignedDistance(pr, [8, 13, 0])).toBeCloseTo(Math.hypot(3, 3), 9);
  });
});

describe('evaluateTestObjectGrasp', () => {
  const human = () => loadProfileFile('3f_human');
  const sym = () => loadProfileFile('3f_sym120');

  function expectValidContacts(p: HandProfile, obj: TestObject, r: ReturnType<typeof evaluateTestObjectGrasp>): void {
    expect(r.object).toEqual(obj);
    expect(r.fingers).toHaveLength(p.fingers.length);
    expect(r.contactPointsMm).toHaveLength(r.contactCount);
    expect(r.contactNormals).toHaveLength(r.contactCount);
    for (const pt of r.contactPointsMm) expect(Math.abs(objectSignedDistance(obj, pt))).toBeLessThan(1e-2);
    for (const n of r.contactNormals) expect(Math.hypot(...n)).toBeCloseTo(1, 6);
    for (const f of r.fingers.filter((x) => x.inContact)) {
      expect(f.gapMm).not.toBeNull();
      expect(f.gapMm!).toBeGreaterThanOrEqual(-1e-6);
      expect(f.gapMm!).toBeLessThanOrEqual(3);
      expect(['middle', 'distal', 'tip']).toContain(f.link);
    }
    expect(r.graspScore).toBeGreaterThanOrEqual(0);
    expect(r.graspScore).toBeLessThanOrEqual(100);
  }

  it('grasps a sphere with all three fingers', () => {
    const obj: TestObject = { kind: 'sphere', centerMm: SPHERE_CENTER, radiusMm: 22 };
    const r = evaluateTestObjectGrasp(human(), obj, GRASP);
    expectValidContacts(human(), obj, r);
    expect(r.contactCount).toBe(3);
    expect(r.graspPolygonAreaMm2).toBeGreaterThan(0);
    expect(r.meanOppositionAngleDeg).toBeGreaterThan(0);
    expect(r.graspScore).toBeGreaterThan(50);
  });

  it('grasps a cylinder (axis z) with all three fingers and a contact polygon', () => {
    const obj: TestObject = { kind: 'cylinder', centerMm: [36, -42, 136], radiusMm: 22, heightMm: 60, axis: 'z' };
    const r = evaluateTestObjectGrasp(human(), obj, GRASP);
    expectValidContacts(human(), obj, r);
    expect(r.contactCount).toBe(3);
    // The continuous capsule search picks different poses than the old 6-point sampling, so the area/score
    // changed (area 376 mm2 vs >500 before). A dense 400-point check confirmed the chosen gaps are non-penetrating.
    expect(r.graspPolygonAreaMm2).toBeGreaterThan(250);
    expect(r.graspScore).toBeGreaterThan(60);
  });

  it('grasps a prism with all three fingers', () => {
    const obj: TestObject = { kind: 'prism', centerMm: [12, -66, 100], sizeMm: [44, 60, 44] };
    const r = evaluateTestObjectGrasp(human(), obj, GRASP);
    expectValidContacts(human(), obj, r);
    expect(r.contactCount).toBe(3);
    expect(r.graspScore).toBeGreaterThan(70);
  });

  it('grasps objects with the symmetric 120-degree gripper', () => {
    const obj: TestObject = { kind: 'cylinder', centerMm: [0, 0, 80], radiusMm: 22, heightMm: 60, axis: 'y' };
    const r = evaluateTestObjectGrasp(sym(), obj, GRASP);
    expectValidContacts(sym(), obj, r);
    expect(r.contactCount).toBe(3);
    expect(r.graspScore).toBeGreaterThan(50);
  });

  it('reports no contacts and zero score for an unreachable object', () => {
    const r = evaluateTestObjectGrasp(human(), { kind: 'sphere', centerMm: [0, 0, 600], radiusMm: 20 }, GRASP);
    expect(r.contactCount).toBe(0);
    expect(r.graspScore).toBe(0);
    expect(r.graspPolygonAreaMm2).toBeNull();
    expect(r.meanOppositionAngleDeg).toBeNull();
    expect(r.fingers.every((f) => !f.inContact)).toBe(true);
  });

  it('scores a partial grasp lower than a full grasp and withholds area below 3 contacts', () => {
    const full = evaluateTestObjectGrasp(human(), { kind: 'sphere', centerMm: SPHERE_CENTER, radiusMm: 22 }, GRASP);
    // Offset along the palm normal so only one finger reaches the cylinder in the CAD layout.
    const partial = evaluateTestObjectGrasp(human(), { kind: 'cylinder', centerMm: [30, -30, 112], radiusMm: 22, heightMm: 60, axis: 'y' }, GRASP);
    expect(partial.contactCount).toBeLessThan(3);
    expect(partial.graspPolygonAreaMm2).toBeNull();
    expect(partial.graspScore).toBeLessThan(full.graspScore);
  });

  it('is deterministic and validates the test object', () => {
    const obj: TestObject = { kind: 'sphere', centerMm: SPHERE_CENTER, radiusMm: 22 };
    expect(evaluateTestObjectGrasp(human(), obj, GRASP)).toEqual(evaluateTestObjectGrasp(human(), obj, GRASP));
    expect(() => evaluateTestObjectGrasp(human(), { kind: 'sphere', centerMm: [0, 0, 0], radiusMm: 0 })).toThrow(/radiusMm/);
    expect(() => evaluateTestObjectGrasp(human(), { kind: 'sphere', centerMm: [NaN, 0, 0], radiusMm: 5 })).toThrow(/finite/);
    expect(() => evaluateTestObjectGrasp(human(), { kind: 'prism', centerMm: [0, 0, 0], sizeMm: [1, -1, 1] })).toThrow(/sizeMm/);
    expect(() =>
      evaluateTestObjectGrasp(human(), { kind: 'cylinder', centerMm: [0, 0, 0], radiusMm: 5, heightMm: 0, axis: 'z' }),
    ).toThrow(/heightMm/);
  });
});

describe('compareLayoutSnapshots', () => {
  it('produces structured A/B rows', () => {
    const a = loadProfileFile('3f_human');
    const b = moveFinger(a, 3, [32.5 - 20, 0, 75]); // interferes with finger 2
    const obj: TestObject = { kind: 'sphere', centerMm: SPHERE_CENTER, radiusMm: 22 };
    const rows = compareLayoutSnapshots(
      [
        { name: 'A baseline', profile: a, testObject: obj },
        { name: 'B crowded', profile: b },
      ],
      { workspace: { voxelSizeMm: 6 }, grasp: GRASP }, // default sampling density: FAST is too sparse to resolve A vs B
    );
    expect(rows).toHaveLength(2);
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['graspScore', 'interferenceCount', 'name', 'objectContactCount', 'opposabilityJ', 'totalOverlapCm3'].sort(),
    );
    expect(rows[0].name).toBe('A baseline');
    expect(rows[0].interferenceCount).toBe(0);
    expect(rows[0].opposabilityJ).toBeGreaterThan(0);
    expect(rows[0].totalOverlapCm3).toBeGreaterThan(0);
    expect(rows[0].objectContactCount).toBe(3);
    expect(rows[0].graspScore).toBeGreaterThan(50);
    expect(rows[1].name).toBe('B crowded');
    expect(rows[1].interferenceCount).toBe(1);
    expect(rows[1].objectContactCount).toBe(0);
    expect(rows[1].graspScore).toBe(0);
    // Moving finger 3 next to finger 2 enlarges the shared workspace and its thumb overlap.
    expect(rows[1].totalOverlapCm3).toBeGreaterThan(rows[0].totalOverlapCm3);
    expect(rows[1].opposabilityJ).toBeGreaterThan(rows[0].opposabilityJ);
  });

  it('returns an empty list for no snapshots', () => {
    expect(compareLayoutSnapshots([])).toEqual([]);
  });
});

describe('GraspWorkerClient', () => {
  const task: GraspTask = { kind: 'interference', profile: loadProfileFile('3f_human') };

  it('falls back to direct calls when Worker is unavailable', async () => {
    const client = new GraspWorkerClient(null);
    expect(client.isUsingWorker).toBe(false);
    const r = await client.run(task);
    expect(r).toEqual(runGraspTask(task));
    expect(r.kind).toBe('interference');
    client.dispose();
  });

  it('supersedes a pending direct request with the newest one', async () => {
    const client = new GraspWorkerClient(null);
    const first = client.run(task);
    const second = client.run({ kind: 'interference', profile: loadProfileFile('3f_sym120') });
    await expect(first).rejects.toBeInstanceOf(AnalysisCancelledError);
    const r = await second;
    expect(r.kind === 'interference' && r.result.minDistanceMm).toBeCloseTo(42 * Math.sqrt(3), 4);
    client.dispose();
  });

  it('runs tasks in an injected worker, ignores stale replies and terminates on cancel', async () => {
    const posted: GraspWorkerRequest[] = [];
    let terminated = 0;
    const workers: WorkerLike[] = [];
    const factory = (): WorkerLike => {
      const w: WorkerLike = {
        onmessage: null,
        onerror: null,
        postMessage: (m) => posted.push(m),
        terminate: () => {
          terminated++;
        },
      };
      workers.push(w);
      return w;
    };
    const client = new GraspWorkerClient(factory);
    expect(client.isUsingWorker).toBe(true);

    const first = client.run(task);
    const w0 = workers[0];
    const stale = w0.onmessage;
    const second = client.run(task); // supersedes: first rejects, worker 0 terminated, worker 1 created
    await expect(first).rejects.toBeInstanceOf(AnalysisCancelledError);
    expect(terminated).toBe(1);
    expect(workers).toHaveLength(2);
    expect(posted.map((m) => m.id)).toEqual([1, 2]);

    stale?.({ data: { id: 1, ok: true, payload: runGraspTask(task) } } as MessageEvent);
    const w1 = workers[1];
    w1.onmessage?.({ data: { id: 2, ok: true, payload: runGraspTask(task) } } as MessageEvent);
    await expect(second).resolves.toEqual(runGraspTask(task));

    const third = client.run(task);
    w1.onmessage?.({ data: { id: 3, ok: false, error: 'boom' } } as MessageEvent);
    await expect(third).rejects.toThrow('boom');

    client.dispose();
    await expect(client.run(task)).rejects.toThrow(/disposed/);
  });

  it('switches to direct calls if the worker errors', async () => {
    let w!: WorkerLike;
    const client = new GraspWorkerClient(() => (w = { onmessage: null, onerror: null, postMessage: () => undefined, terminate: () => undefined }));
    const failing = client.run(task);
    w.onerror?.({} as ErrorEvent);
    await expect(failing).rejects.toThrow(/falling back/);
    expect(client.isUsingWorker).toBe(false);
    await expect(client.run(task)).resolves.toEqual(runGraspTask(task));
    client.dispose();
  });
});

describe('safety isolation', () => {
  it('src/analysis/* never references CommandArbiter, ITransport or transport/arbiter modules', () => {
    const dir = fileURLToPath(new URL('../src/analysis/', import.meta.url));
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files).toEqual(
      expect.arrayContaining(['graspAnalyzer.ts', 'graspTasks.ts', 'graspWorker.ts', 'graspWorkerClient.ts']),
    );
    for (const f of files) {
      const text = readFileSync(dir + f, 'utf8');
      expect(text, f).not.toMatch(/CommandArbiter|ITransport|WebSerial|MockHand/);
      expect(text, f).not.toMatch(/from\s+['"][^'"]*(transport|arbiter|protocol\/parser|nodeStore)[^'"]*['"]/i);
    }
  });
});

describe('remediation: workspace voxels, sampling and validation', () => {
  const COARSE = { voxelSizeMm: 6, steps: { sg90: 2, mcp: 3, pip: 3 } };
  const coords = (c: number[]) => c.every((v) => Number.isInteger(v / 6 - 0.5));

  it('does not alias voxels 8192 cells apart (legacy packing wrapped at 8192 cells)', () => {
    const x0 = 30_000;
    const apart = moveFinger(moveFinger(loadProfileFile('3f_human'), 2, [x0, -16, 60]), 3, [x0 - 8192 * 6, -16, 60]);
    const r = analyzeWorkspaceAndOpposability(apart, COARSE);
    expect(r.pairOverlaps.find((p) => p.nodeA === 2 && p.nodeB === 3)!.voxelCount).toBe(0);
    // Same-place fingers still overlap, so the zero above is not a broken counter.
    const same = moveFinger(moveFinger(loadProfileFile('3f_human'), 2, [x0, -16, 60]), 3, [x0, -16, 60]);
    const s = analyzeWorkspaceAndOpposability(same, COARSE);
    expect(s.pairOverlaps.find((p) => p.nodeA === 2 && p.nodeB === 3)!.voxelCount).toBeGreaterThan(0);
    for (const f of r.fingers) for (const c of f.voxelsMm) expect(coords(c)).toBe(true);
  });

  it('returns exact centres for negative coordinates', () => {
    const p = moveFinger(loadProfileFile('3f_human'), 2, [-500, -500, -500]);
    const f2 = analyzeWorkspaceAndOpposability(p, COARSE).fingers.find((f) => f.nodeId === 2)!;
    expect(f2.voxelsMm.length).toBeGreaterThan(0);
    for (const c of f2.voxelsMm) {
      expect(c.every((v) => v < 0)).toBe(true);
      expect(coords(c)).toBe(true);
    }
  });

  it('throws on invalid or over-budget steps for workspace, grasp and compare', () => {
    const p = loadProfileFile('3f_human');
    const obj: TestObject = { kind: 'sphere', centerMm: SPHERE_CENTER, radiusMm: 22 };
    for (const bad of [NaN, Infinity, -Infinity, 0, -1, 2.5, 201]) {
      expect(() => analyzeWorkspaceAndOpposability(p, { steps: { mcp: bad } })).toThrow(/steps\.mcp/);
      expect(() => evaluateTestObjectGrasp(p, obj, { steps: { pip: bad } })).toThrow(/steps\.pip/);
    }
    expect(() => analyzeWorkspaceAndOpposability(p, { steps: { sg90: 200, mcp: 200, pip: 200 } })).toThrow(/budget/);
    expect(() => compareLayoutSnapshots([{ name: 'a', profile: p }], { workspace: { steps: { mcp: NaN } } })).toThrow(
      /steps\.mcp/,
    );
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `s${i}`, profile: p }));
    expect(() => compareLayoutSnapshots(many, { workspace: { steps: { sg90: 40, mcp: 40, pip: 40 } } })).toThrow(/budget/);
    expect(() => analyzeWorkspaceAndOpposability(p, { maxVoxelsPerFinger: NaN, ...FAST })).not.toThrow();
  });

  it('rejects sparse or malformed testObject tuples', () => {
    const p = loadProfileFile('3f_human');
    const hole = [1, 2, 3] as number[];
    delete hole[1];
    const bad: unknown[] = [
      { kind: 'sphere', centerMm: hole, radiusMm: 5 },
      { kind: 'sphere', centerMm: [0, 0], radiusMm: 5 },
      { kind: 'sphere', centerMm: [0, 0, 0, 0], radiusMm: 5 },
      { kind: 'sphere', centerMm: ['0', 0, 0], radiusMm: 5 },
      { kind: 'prism', centerMm: [0, 0, 0], sizeMm: [1, 2] },
      { kind: 'prism', centerMm: [0, 0, 0], sizeMm: hole },
      { kind: 'blob', centerMm: [0, 0, 0] },
      null,
    ];
    for (const o of bad) expect(() => evaluateTestObjectGrasp(p, o as TestObject, FAST)).toThrow();
  });

  it('rejects a capsule that penetrates a small object between the legacy sample points', () => {
    // Pin finger 2 to one straight pose (joint ranges collapse to 0). Its middle link is the segment
    // (32.5,0,163.5424)->(32.5,0,189.5424), 26 mm long, capsule radius 4.5. The legacy check sampled 6 points, 5.2 mm apart
    // (z0 = 163.5424, +5.2, +10.4, ...). A 1 mm sphere midway between two samples, 5.2 mm off the axis, overlaps the
    // capsule (5.2 < 4.5 + 1) while both neighbouring samples are clear (sqrt(5.2^2 + 2.6^2) = 5.81 > 5.5).
    const p = cloneProfile(loadProfileFile('3f_human'));
    p.fingers = p.fingers.filter((f) => f.nodeId === 2);
    p.presets = [];
    const f = p.fingers[0];
    f.joints.sg90.minDeg = 0;
    f.joints.sg90.maxDeg = 1e-6;
    f.joints.mcp.minDeg = 0;
    f.joints.mcp.maxDeg = 1e-6;
    f.joints.pip.minDeg = 0;
    f.joints.pip.maxDeg = 1e-6;
    const one = { steps: { sg90: 1, mcp: 1, pip: 1 } };
    const hit: TestObject = { kind: 'sphere', centerMm: [32.5 + 5.2, 0, 163.5424 + 7.8], radiusMm: 1 };
    // Premise: every legacy sample point on the middle link has a positive gap to the sphere.
    for (let i = 0; i <= 5; i++) {
      const z = 163.5424 + (26 * i) / 5;
      expect(objectSignedDistance(hit, [32.5, 0, z]) - 4.5).toBeGreaterThan(0);
    }
    const rHit = evaluateTestObjectGrasp(p, hit, one);
    expect(rHit.fingers[0].gapMm).toBeNull(); // the only reachable pose penetrates, so there is no valid contact
    expect(rHit.fingers[0].inContact).toBe(false);
    expect(rHit.contactCount).toBe(0);
    // Control: the same sphere moved 7.4 mm off the axis is clear, so the null above is not a broken search.
    const clear: TestObject = { kind: 'sphere', centerMm: [32.5 + 7.4, 0, 163.5424 + 7.8], radiusMm: 1 };
    const rClear = evaluateTestObjectGrasp(p, clear, one);
    expect(rClear.fingers[0].gapMm).toBeCloseTo(7.4 - 1 - 4.5, 3);
    expect(rClear.fingers[0].inContact).toBe(true);
  });
});

