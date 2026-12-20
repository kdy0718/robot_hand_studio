// Layout Lab analysis (pure computation; Node/Vitest-safe, no DOM, no rendering).
// Safety isolation: this module imports only core kinematics/profile code and never produces
// or sends hardware commands. All edits operate on cloned draft profiles supplied by the caller.
// Units: lengths in mm (volumes reported in both mm^3 and cm^3), angles in degrees.

import { computeFingerFK, computeHandFK, fingerTotalLengthMm, type FingerFK } from '../core/kinematics';
import type { FingerDef, HandProfile, Vec3 } from '../core/profileSchema';

// ---------------------------------------------------------------- module interference

export interface InterferencePair {
  nodeA: number;
  nodeB: number;
  distanceMm: number;
  clearanceMm: number;
  /** clearanceMm - distanceMm (> 0 for a violation). */
  deficitMm: number;
}

export interface InterferenceResult {
  clearanceMm: number;
  pairs: InterferencePair[];
  count: number;
  minDistanceMm: number | null;
}

/** Pairwise Euclidean distance between finger base offsets; flags any pair strictly < moduleClearanceMm. */
export function checkModuleInterference(profile: HandProfile): InterferenceResult {
  const clearance = profile.moduleClearanceMm;
  const pairs: InterferencePair[] = [];
  let minDistance: number | null = null;
  const f = profile.fingers;
  for (let i = 0; i < f.length; i++) {
    for (let j = i + 1; j < f.length; j++) {
      const a = f[i].basePose.offsetMm;
      const b = f[j].basePose.offsetMm;
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (minDistance === null || d < minDistance) minDistance = d;
      if (d < clearance) {
        pairs.push({ nodeA: f[i].nodeId, nodeB: f[j].nodeId, distanceMm: d, clearanceMm: clearance, deficitMm: clearance - d });
      }
    }
  }
  return { clearanceMm: clearance, pairs, count: pairs.length, minDistanceMm: minDistance };
}

// ---------------------------------------------------------------- workspace / opposability

export interface SampleSteps {
  sg90?: number;
  mcp?: number;
  pip?: number;
}

export interface WorkspaceOptions {
  voxelSizeMm?: number;
  steps?: SampleSteps;
  /** Per-finger weights w_i (default 1). */
  weights?: Record<number, number>;
  /** Cap on returned voxel centres per finger (deterministic decimation). */
  maxVoxelsPerFinger?: number;
}

export interface FingerWorkspace {
  nodeId: number;
  sampleCount: number;
  voxelCount: number;
  volumeMm3: number;
  volumeCm3: number;
  /** Voxel centres (mm) for visualisation. */
  voxelsMm: Vec3[];
}

export interface PairOverlap {
  nodeA: number;
  nodeB: number;
  voxelCount: number;
  volumeMm3: number;
  volumeCm3: number;
}

export interface WorkspaceResult {
  voxelSizeMm: number;
  mode: 'thumb' | 'symmetric';
  referenceNodeId: number;
  /** Reference length d (mm): total length of the thumb (or of finger 1 in symmetric mode). */
  referenceLengthMm: number;
  /** Dimensionless Opposability Index J = (1/d^3) * sum(w_i * v_i), v_i and d both in mm. */
  opposabilityJ: number;
  fingers: FingerWorkspace[];
  pairOverlaps: PairOverlap[];
  /** Volume of voxels belonging to the workspace of >= 2 fingers. */
  totalOverlapMm3: number;
  totalOverlapCm3: number;
  overlapVoxelsMm: Vec3[];
}

export const DEFAULT_VOXEL_SIZE_MM = 6;
export const DEFAULT_SAMPLE_STEPS: Required<SampleSteps> = { sg90: 7, mcp: 20, pip: 20 };
const DEFAULT_MAX_VOXELS = 4000;
const KEY_OFFSET = 4096;
const KEY_SPAN = 8192;

function linspace(lo: number, hi: number, n: number): number[] {
  const count = Math.max(1, Math.floor(n));
  if (count === 1) return [Math.min(Math.max(0, lo), hi)];
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(lo + ((hi - lo) * i) / (count - 1));
  return out;
}

function voxelKey(x: number, y: number, z: number, vs: number): number {
  const ix = Math.floor(x / vs) + KEY_OFFSET;
  const iy = Math.floor(y / vs) + KEY_OFFSET;
  const iz = Math.floor(z / vs) + KEY_OFFSET;
  return (ix * KEY_SPAN + iy) * KEY_SPAN + iz;
}

function voxelCenter(key: number, vs: number): Vec3 {
  const iz = (key % KEY_SPAN) - KEY_OFFSET;
  const rest = Math.floor(key / KEY_SPAN);
  const iy = (rest % KEY_SPAN) - KEY_OFFSET;
  const ix = Math.floor(rest / KEY_SPAN) - KEY_OFFSET;
  return [(ix + 0.5) * vs, (iy + 0.5) * vs, (iz + 0.5) * vs];
}

function decimate(keys: number[], max: number): number[] {
  if (keys.length <= max || max <= 0) return keys;
  const stride = keys.length / max;
  const out: number[] = [];
  for (let i = 0; i < max; i++) out.push(keys[Math.floor(i * stride)]);
  return out;
}

/** Fingertip voxel occupancy over the reachable (sg90, mcp, pip) grid; dip follows the coupling. */
function sampleFingerVoxels(
  finger: FingerDef,
  palm: FingerFK['base'],
  vs: number,
  steps: Required<SampleSteps>,
): { voxels: Set<number>; samples: number } {
  const j = finger.joints;
  const sg = linspace(j.sg90.minDeg, j.sg90.maxDeg, steps.sg90);
  const mc = linspace(Math.max(0, j.mcp.minDeg), Math.min(115, j.mcp.maxDeg), steps.mcp);
  const pp = linspace(Math.max(0, j.pip.minDeg), Math.min(115, j.pip.maxDeg), steps.pip);
  const voxels = new Set<number>();
  let samples = 0;
  for (const s of sg) {
    for (const m of mc) {
      for (const p of pp) {
        const fk = computeFingerFK(finger, { sg90: s, mcp: m, pip: p }, palm, { clamp: false });
        const t = fk.pointsMm.tip;
        voxels.add(voxelKey(t[0], t[1], t[2], vs));
        samples++;
      }
    }
  }
  return { voxels, samples };
}

function intersectCount(a: Set<number>, b: Set<number>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let n = 0;
  for (const k of small) if (large.has(k)) n++;
  return n;
}

function safeWeight(weights: Record<number, number> | undefined, nodeId: number): number {
  const w = weights?.[nodeId];
  return typeof w === 'number' && Number.isFinite(w) && w >= 0 ? w : 1;
}

/**
 * Per-finger workspace volumes, pairwise overlap volumes v_i and the Gifu Hand III style
 * Thumb Opposability Index J = (1/d^3) * sum(w_i * v_i).
 * - Profiles with a thumb role: reference = thumb, v_i = overlap(thumb, finger_i), d = thumb total length.
 * - Profiles without one (e.g. symmetric_120): mode 'symmetric', reference = finger 1 (lowest nodeId if
 *   absent), J sums every pair (pair weight = mean of the two finger weights), d = reference length.
 * v_i and d are both in mm (J is dimensionless); cm^3 appears only in the volume readouts.
 */
export function analyzeWorkspaceAndOpposability(
  profile: HandProfile,
  options: WorkspaceOptions = {},
): WorkspaceResult {
  const vs =
    typeof options.voxelSizeMm === 'number' && Number.isFinite(options.voxelSizeMm) && options.voxelSizeMm > 0
      ? options.voxelSizeMm
      : DEFAULT_VOXEL_SIZE_MM;
  const steps: Required<SampleSteps> = {
    sg90: options.steps?.sg90 ?? DEFAULT_SAMPLE_STEPS.sg90,
    mcp: options.steps?.mcp ?? DEFAULT_SAMPLE_STEPS.mcp,
    pip: options.steps?.pip ?? DEFAULT_SAMPLE_STEPS.pip,
  };
  const maxVoxels = options.maxVoxelsPerFinger ?? DEFAULT_MAX_VOXELS;
  const voxelMm3 = vs * vs * vs;
  const palm = computeHandFK(profile, undefined).palm;

  const sets = new Map<number, Set<number>>();
  const fingers: FingerWorkspace[] = [];
  for (const finger of profile.fingers) {
    const { voxels, samples } = sampleFingerVoxels(finger, palm, vs, steps);
    sets.set(finger.nodeId, voxels);
    const volumeMm3 = voxels.size * voxelMm3;
    fingers.push({
      nodeId: finger.nodeId,
      sampleCount: samples,
      voxelCount: voxels.size,
      volumeMm3,
      volumeCm3: volumeMm3 / 1000,
      voxelsMm: decimate(Array.from(voxels).sort((a, b) => a - b), maxVoxels).map((k) => voxelCenter(k, vs)),
    });
  }

  const pairOverlaps: PairOverlap[] = [];
  const pairVolume = new Map<string, number>();
  for (let i = 0; i < profile.fingers.length; i++) {
    for (let j = i + 1; j < profile.fingers.length; j++) {
      const a = profile.fingers[i].nodeId;
      const b = profile.fingers[j].nodeId;
      const n = intersectCount(sets.get(a) as Set<number>, sets.get(b) as Set<number>);
      const mm3 = n * voxelMm3;
      pairOverlaps.push({ nodeA: a, nodeB: b, voxelCount: n, volumeMm3: mm3, volumeCm3: mm3 / 1000 });
      pairVolume.set(`${a}:${b}`, mm3);
      pairVolume.set(`${b}:${a}`, mm3);
    }
  }

  const thumb = profile.fingers.find((f) => f.role === 'thumb');
  const mode: 'thumb' | 'symmetric' = thumb ? 'thumb' : 'symmetric';
  const reference =
    thumb ??
    profile.fingers.find((f) => f.nodeId === 1) ??
    [...profile.fingers].sort((a, b) => a.nodeId - b.nodeId)[0];
  const d = fingerTotalLengthMmSafe(reference);

  let weightedSum = 0;
  if (mode === 'thumb') {
    for (const f of profile.fingers) {
      if (f.nodeId === reference.nodeId) continue;
      weightedSum += safeWeight(options.weights, f.nodeId) * (pairVolume.get(`${reference.nodeId}:${f.nodeId}`) ?? 0);
    }
  } else {
    for (const p of pairOverlaps) {
      const w = (safeWeight(options.weights, p.nodeA) + safeWeight(options.weights, p.nodeB)) / 2;
      weightedSum += w * p.volumeMm3;
    }
  }
  const opposabilityJ = d > 0 ? weightedSum / (d * d * d) : 0;

  // Voxels shared by >= 2 fingers (highlighted overlap volume).
  const counts = new Map<number, number>();
  for (const s of sets.values()) for (const k of s) counts.set(k, (counts.get(k) ?? 0) + 1);
  const overlapKeys: number[] = [];
  for (const [k, c] of counts) if (c >= 2) overlapKeys.push(k);
  overlapKeys.sort((a, b) => a - b);
  const totalOverlapMm3 = overlapKeys.length * voxelMm3;

  return {
    voxelSizeMm: vs,
    mode,
    referenceNodeId: reference.nodeId,
    referenceLengthMm: d,
    opposabilityJ,
    fingers,
    pairOverlaps,
    totalOverlapMm3,
    totalOverlapCm3: totalOverlapMm3 / 1000,
    overlapVoxelsMm: decimate(overlapKeys, maxVoxels).map((k) => voxelCenter(k, vs)),
  };
}

function fingerTotalLengthMmSafe(f: FingerDef | undefined): number {
  if (!f) return 0;
  const d = fingerTotalLengthMm(f);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

// ---------------------------------------------------------------- test-object grasp

export type TestObject =
  | { kind: 'sphere'; centerMm: Vec3; radiusMm: number }
  | { kind: 'cylinder'; centerMm: Vec3; radiusMm: number; heightMm: number; axis: 'x' | 'y' | 'z' }
  | { kind: 'prism'; centerMm: Vec3; sizeMm: Vec3 };

export interface GraspOptions {
  /** A finger is in contact when its closest non-penetrating gap is <= this (default 3 mm). */
  contactToleranceMm?: number;
  steps?: SampleSteps;
  /** Fallback capsule radius when the profile gives no fallbackRadiusMm (default 5 mm). */
  defaultLinkRadiusMm?: number;
}

export type ContactLink = 'middle' | 'distal' | 'tip';

export interface FingerContact {
  nodeId: number;
  inContact: boolean;
  /** Smallest non-penetrating gap between a link surface and the object surface (mm); null if every state penetrates. */
  gapMm: number | null;
  link: ContactLink | null;
  contactPointMm: Vec3 | null;
  /** Outward object surface normal at the contact point. */
  normal: Vec3 | null;
  anglesDeg: { sg90: number; mcp: number; pip: number } | null;
}

export interface GraspResult {
  object: TestObject;
  contactCount: number;
  fingers: FingerContact[];
  contactPointsMm: Vec3[];
  contactNormals: Vec3[];
  /** Convex polygon area of the contact points (>= 3 contacts), else null. */
  graspPolygonAreaMm2: number | null;
  /** Mean pairwise angle between contact normals (180 = perfectly opposed), null with < 2 contacts. */
  meanOppositionAngleDeg: number | null;
  /** Heuristic composite 0..100 (not a force-closure result). */
  graspScore: number;
}

export const DEFAULT_CONTACT_TOLERANCE_MM = 3;
export const DEFAULT_GRASP_STEPS: Required<SampleSteps> = { sg90: 5, mcp: 14, pip: 14 };
const DEFAULT_LINK_RADIUS_MM = 5;
const PENETRATION_EPS_MM = 1e-6;
const LINK_SAMPLES = 5;

/** Signed distance to the object surface (negative inside). */
export function objectSignedDistance(obj: TestObject, p: Vec3): number {
  const c = obj.centerMm;
  const dx = p[0] - c[0];
  const dy = p[1] - c[1];
  const dz = p[2] - c[2];
  switch (obj.kind) {
    case 'sphere':
      return Math.hypot(dx, dy, dz) - obj.radiusMm;
    case 'cylinder': {
      const [u, v, w] = obj.axis === 'x' ? [dy, dz, dx] : obj.axis === 'y' ? [dz, dx, dy] : [dx, dy, dz];
      const qr = Math.hypot(u, v) - obj.radiusMm;
      const qh = Math.abs(w) - obj.heightMm / 2;
      const outside = Math.hypot(Math.max(qr, 0), Math.max(qh, 0));
      return outside + Math.min(Math.max(qr, qh), 0);
    }
    case 'prism': {
      const qx = Math.abs(dx) - obj.sizeMm[0] / 2;
      const qy = Math.abs(dy) - obj.sizeMm[1] / 2;
      const qz = Math.abs(dz) - obj.sizeMm[2] / 2;
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
    }
  }
}

/** Outward surface normal via central differences of the signed distance. */
export function objectNormal(obj: TestObject, p: Vec3): Vec3 {
  const e = 1e-3;
  const g: Vec3 = [
    objectSignedDistance(obj, [p[0] + e, p[1], p[2]]) - objectSignedDistance(obj, [p[0] - e, p[1], p[2]]),
    objectSignedDistance(obj, [p[0], p[1] + e, p[2]]) - objectSignedDistance(obj, [p[0], p[1] - e, p[2]]),
    objectSignedDistance(obj, [p[0], p[1], p[2] + e]) - objectSignedDistance(obj, [p[0], p[1], p[2] - e]),
  ];
  const len = Math.hypot(g[0], g[1], g[2]);
  return len > 0 ? [g[0] / len, g[1] / len, g[2] / len] : [0, 0, 1];
}

function validateObject(obj: TestObject): void {
  const finite = (v: number) => Number.isFinite(v);
  if (!obj.centerMm.every(finite)) throw new Error('testObject.centerMm must be finite');
  if (obj.kind === 'sphere' && !(obj.radiusMm > 0 && finite(obj.radiusMm))) throw new Error('sphere radiusMm must be > 0');
  if (obj.kind === 'cylinder') {
    if (!(obj.radiusMm > 0 && finite(obj.radiusMm)) || !(obj.heightMm > 0 && finite(obj.heightMm))) {
      throw new Error('cylinder radiusMm and heightMm must be > 0');
    }
    if (obj.axis !== 'x' && obj.axis !== 'y' && obj.axis !== 'z') throw new Error('cylinder axis must be x, y or z');
  }
  if (obj.kind === 'prism' && !obj.sizeMm.every((s) => s > 0 && finite(s))) throw new Error('prism sizeMm must be > 0');
}

function characteristicRadius(obj: TestObject): number {
  if (obj.kind === 'sphere' || obj.kind === 'cylinder') return obj.radiusMm;
  const s = [...obj.sizeMm].sort((a, b) => a - b);
  return s[1] / 2;
}

function linkRadius(
  profile: HandProfile,
  nodeId: number,
  link: 'sg90' | 'proximal' | 'middle' | 'distal',
  fallback: number,
): number {
  return profile.visuals.fingers[nodeId]?.[link]?.fallbackRadiusMm ?? fallback;
}

function angleDeg(a: Vec3, b: Vec3): number {
  const dot = Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  return (Math.acos(dot) * 180) / Math.PI;
}

/** Convex-hull area of 3D points projected onto their best-fit plane (>= 3 points). */
function polygonAreaMm2(points: Vec3[]): number {
  if (points.length < 3) return 0;
  let best = 0;
  let n: Vec3 = [0, 0, 1];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      for (let k = j + 1; k < points.length; k++) {
        const u: Vec3 = [points[j][0] - points[i][0], points[j][1] - points[i][1], points[j][2] - points[i][2]];
        const v: Vec3 = [points[k][0] - points[i][0], points[k][1] - points[i][1], points[k][2] - points[i][2]];
        const cr: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const m = Math.hypot(cr[0], cr[1], cr[2]);
        if (m > best) {
          best = m;
          n = [cr[0] / m, cr[1] / m, cr[2] / m];
        }
      }
    }
  }
  if (best <= 0) return 0;
  const ref: Vec3 = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const e1r: Vec3 = [n[1] * ref[2] - n[2] * ref[1], n[2] * ref[0] - n[0] * ref[2], n[0] * ref[1] - n[1] * ref[0]];
  const l1 = Math.hypot(e1r[0], e1r[1], e1r[2]);
  const e1: Vec3 = [e1r[0] / l1, e1r[1] / l1, e1r[2] / l1];
  const e2: Vec3 = [n[1] * e1[2] - n[2] * e1[1], n[2] * e1[0] - n[0] * e1[2], n[0] * e1[1] - n[1] * e1[0]];
  const pts = points
    .map((p) => [p[0] * e1[0] + p[1] * e1[1] + p[2] * e1[2], p[0] * e2[0] + p[1] * e2[1] + p[2] * e2[2]] as [number, number])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const hull: [number, number][] = [];
  for (const p of pts) {
    while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], p) <= 0) hull.pop();
    hull.push(p);
  }
  const lower = hull.length + 1;
  for (let i = pts.length - 2; i >= 0; i--) {
    const p = pts[i];
    while (hull.length >= lower && cross(hull[hull.length - 2], hull[hull.length - 1], p) <= 0) hull.pop();
    hull.push(p);
  }
  hull.pop();
  let area = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) / 2;
}

interface Best {
  gap: number;
  link: ContactLink;
  point: Vec3;
  normal: Vec3;
  angles: { sg90: number; mcp: number; pip: number };
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function searchFingerContact(
  profile: HandProfile,
  finger: FingerDef,
  palm: FingerFK['base'],
  obj: TestObject,
  steps: Required<SampleSteps>,
  fallbackRadius: number,
  tolerance: number,
): FingerContact {
  const j = finger.joints;
  const sg = linspace(j.sg90.minDeg, j.sg90.maxDeg, steps.sg90);
  const mc = linspace(Math.max(0, j.mcp.minDeg), Math.min(115, j.mcp.maxDeg), steps.mcp);
  const pp = linspace(Math.max(0, j.pip.minDeg), Math.min(115, j.pip.maxDeg), steps.pip);
  const rProx = linkRadius(profile, finger.nodeId, 'proximal', fallbackRadius);
  const rMid = linkRadius(profile, finger.nodeId, 'middle', fallbackRadius);
  const rDist = linkRadius(profile, finger.nodeId, 'distal', fallbackRadius);
  let best: Best | null = null;

  for (const s of sg) {
    for (const m of mc) {
      for (const p of pp) {
        const fk = computeFingerFK(finger, { sg90: s, mcp: m, pip: p }, palm, { clamp: false });
        const links: { seg: FingerFK['segmentsMm']['proximal']; r: number; name: ContactLink | null }[] = [
          { seg: fk.segmentsMm.proximal, r: rProx, name: null },
          { seg: fk.segmentsMm.middle, r: rMid, name: 'middle' },
          { seg: fk.segmentsMm.distal, r: rDist, name: 'distal' },
        ];
        let penetrates = false;
        let stateBest: Best | null = null;
        for (const L of links) {
          for (let i = 0; i <= LINK_SAMPLES; i++) {
            const pt = lerp3(L.seg.startMm, L.seg.endMm, i / LINK_SAMPLES);
            const sd = objectSignedDistance(obj, pt);
            const gap = sd - L.r;
            if (gap < -PENETRATION_EPS_MM) {
              penetrates = true;
              break;
            }
            if (L.name !== null && (stateBest === null || gap < stateBest.gap)) {
              const name: ContactLink = L.name === 'distal' && i === LINK_SAMPLES ? 'tip' : L.name;
              const n = objectNormal(obj, pt);
              stateBest = {
                gap,
                link: name,
                point: [pt[0] - n[0] * sd, pt[1] - n[1] * sd, pt[2] - n[2] * sd],
                normal: n,
                angles: { sg90: s, mcp: m, pip: p },
              };
            }
          }
          if (penetrates) break;
        }
        if (!penetrates && stateBest && (best === null || stateBest.gap < best.gap)) best = stateBest;
      }
    }
  }

  if (!best) {
    return { nodeId: finger.nodeId, inContact: false, gapMm: null, link: null, contactPointMm: null, normal: null, anglesDeg: null };
  }
  return {
    nodeId: finger.nodeId,
    inContact: best.gap <= tolerance,
    gapMm: best.gap,
    link: best.link,
    contactPointMm: best.point,
    normal: best.normal,
    anglesDeg: best.angles,
  };
}

/**
 * Searches each finger's reachable joint grid for the closest non-penetrating contact (middle/distal
 * links and fingertip, modelled as capsules) with the test object, then scores the grasp.
 * Score (0..100, heuristic, not force closure): 50 * contacts/fingers + 30 * meanOpposition/180
 * + 20 * min(1, polygonArea / (pi * r^2)).
 */
export function evaluateTestObjectGrasp(profile: HandProfile, testObject: TestObject, options: GraspOptions = {}): GraspResult {
  validateObject(testObject);
  const tol = options.contactToleranceMm ?? DEFAULT_CONTACT_TOLERANCE_MM;
  const steps: Required<SampleSteps> = {
    sg90: options.steps?.sg90 ?? DEFAULT_GRASP_STEPS.sg90,
    mcp: options.steps?.mcp ?? DEFAULT_GRASP_STEPS.mcp,
    pip: options.steps?.pip ?? DEFAULT_GRASP_STEPS.pip,
  };
  const fallbackRadius = options.defaultLinkRadiusMm ?? DEFAULT_LINK_RADIUS_MM;
  const palm = computeHandFK(profile, undefined).palm;

  const fingers = profile.fingers.map((f) => searchFingerContact(profile, f, palm, testObject, steps, fallbackRadius, tol));
  const touching = fingers.filter((f) => f.inContact && f.contactPointMm && f.normal);
  const contactPointsMm = touching.map((f) => f.contactPointMm as Vec3);
  const contactNormals = touching.map((f) => f.normal as Vec3);

  let meanOppositionAngleDeg: number | null = null;
  if (contactNormals.length >= 2) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < contactNormals.length; i++) {
      for (let k = i + 1; k < contactNormals.length; k++) {
        sum += angleDeg(contactNormals[i], contactNormals[k]);
        n++;
      }
    }
    meanOppositionAngleDeg = sum / n;
  }
  const area = contactPointsMm.length >= 3 ? polygonAreaMm2(contactPointsMm) : null;

  const r = characteristicRadius(testObject);
  const countScore = fingers.length > 0 ? touching.length / fingers.length : 0;
  const oppScore = meanOppositionAngleDeg === null ? 0 : meanOppositionAngleDeg / 180;
  const areaScore = area === null ? 0 : Math.min(1, area / (Math.PI * r * r));
  const graspScore = Math.max(0, Math.min(100, 50 * countScore + 30 * oppScore + 20 * areaScore));

  return {
    object: testObject,
    contactCount: touching.length,
    fingers,
    contactPointsMm,
    contactNormals,
    graspPolygonAreaMm2: area,
    meanOppositionAngleDeg,
    graspScore,
  };
}

// ---------------------------------------------------------------- A/B snapshot comparison

export interface LayoutSnapshot {
  name: string;
  profile: HandProfile;
  testObject?: TestObject;
}

export interface SnapshotComparisonRow {
  name: string;
  interferenceCount: number;
  opposabilityJ: number;
  totalOverlapCm3: number;
  objectContactCount: number;
  graspScore: number;
}

export interface CompareOptions {
  workspace?: WorkspaceOptions;
  grasp?: GraspOptions;
}

/** One comparison row per snapshot. Snapshots without a test object report 0 contacts / score 0. */
export function compareLayoutSnapshots(snapshots: LayoutSnapshot[], options: CompareOptions = {}): SnapshotComparisonRow[] {
  return snapshots.map((s) => {
    const interference = checkModuleInterference(s.profile);
    const ws = analyzeWorkspaceAndOpposability(s.profile, options.workspace);
    const grasp = s.testObject ? evaluateTestObjectGrasp(s.profile, s.testObject, options.grasp) : null;
    return {
      name: s.name,
      interferenceCount: interference.count,
      opposabilityJ: ws.opposabilityJ,
      totalOverlapCm3: ws.totalOverlapCm3,
      objectContactCount: grasp?.contactCount ?? 0,
      graspScore: grasp?.graspScore ?? 0,
    };
  });
}
