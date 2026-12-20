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
export const MAX_AXIS_STEPS = 200;
export const MAX_TOTAL_SAMPLES = 2_000_000;
const STEP_AXES = ['sg90', 'mcp', 'pip'] as const;

/**
 * Validates per-axis sample counts (integers 1..MAX_AXIS_STEPS, defaults when undefined) and the total sample
 * budget (steps product x fingers x snapshots). Throws on NaN, Infinity, non-integers, <= 0 or over budget.
 */
function resolveSteps(
  input: SampleSteps | undefined,
  defaults: Required<SampleSteps>,
  fingerCount: number,
  snapshotCount = 1,
): Required<SampleSteps> {
  const out = { ...defaults };
  for (const k of STEP_AXES) {
    const v = input?.[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 1 || v > MAX_AXIS_STEPS) {
      throw new Error(`steps.${k} must be an integer between 1 and ${MAX_AXIS_STEPS}`);
    }
    out[k] = v;
  }
  const total = out.sg90 * out.mcp * out.pip * Math.max(1, fingerCount) * Math.max(1, snapshotCount);
  if (total > MAX_TOTAL_SAMPLES) throw new Error(`Analysis sample budget exceeded (${total} > ${MAX_TOTAL_SAMPLES})`);
  return out;
}

function linspace(lo: number, hi: number, n: number): number[] {
  if (!Number.isFinite(n) || n < 1) throw new Error('Invalid sample count');
  const count = Math.floor(n);
  if (count === 1) return [Math.min(Math.max(0, lo), hi)];
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(lo + ((hi - lo) * i) / (count - 1));
  return out;
}

/** Exact signed integer voxel cell; no fixed-width packing, so distinct cells can never alias. */
type VoxelCoord = [number, number, number];

function addVoxel(map: Map<string, VoxelCoord>, x: number, y: number, z: number, vs: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error('Non-finite FK fingertip coordinate');
  }
  const ix = Math.floor(x / vs);
  const iy = Math.floor(y / vs);
  const iz = Math.floor(z / vs);
  if (!Number.isSafeInteger(ix) || !Number.isSafeInteger(iy) || !Number.isSafeInteger(iz)) {
    throw new Error('Voxel index out of safe integer range; increase voxelSizeMm');
  }
  const key = `${ix},${iy},${iz}`;
  if (!map.has(key)) map.set(key, [ix, iy, iz]);
}

function compareVoxelCoord(a: VoxelCoord, b: VoxelCoord): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function voxelCenterFromCoord(c: VoxelCoord, vs: number): Vec3 {
  return [(c[0] + 0.5) * vs, (c[1] + 0.5) * vs, (c[2] + 0.5) * vs];
}

function decimate<T>(items: T[], max: number): T[] {
  if (items.length <= max || max <= 0) return items;
  const stride = items.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(items[Math.floor(i * stride)]);
  return out;
}

/** Fingertip voxel occupancy over the reachable (sg90, mcp, pip) grid; dip follows the coupling. */
function sampleFingerVoxels(
  finger: FingerDef,
  palm: FingerFK['base'],
  vs: number,
  steps: Required<SampleSteps>,
): { voxels: Map<string, VoxelCoord>; samples: number } {
  const j = finger.joints;
  const sg = linspace(j.sg90.minDeg, j.sg90.maxDeg, steps.sg90);
  const mc = linspace(Math.max(0, j.mcp.minDeg), Math.min(115, j.mcp.maxDeg), steps.mcp);
  const pp = linspace(Math.max(0, j.pip.minDeg), Math.min(115, j.pip.maxDeg), steps.pip);
  const voxels = new Map<string, VoxelCoord>();
  let samples = 0;
  for (const s of sg) {
    for (const m of mc) {
      for (const p of pp) {
        const fk = computeFingerFK(finger, { sg90: s, mcp: m, pip: p }, palm, { clamp: false });
        const t = fk.pointsMm.tip;
        addVoxel(voxels, t[0], t[1], t[2], vs);
        samples++;
      }
    }
  }
  return { voxels, samples };
}

function intersectCount(a: Map<string, VoxelCoord>, b: Map<string, VoxelCoord>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let n = 0;
  for (const k of small.keys()) if (large.has(k)) n++;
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
  const steps = resolveSteps(options.steps, DEFAULT_SAMPLE_STEPS, profile.fingers.length);
  const maxVoxels =
    typeof options.maxVoxelsPerFinger === 'number' && Number.isFinite(options.maxVoxelsPerFinger)
      ? Math.max(0, Math.floor(options.maxVoxelsPerFinger))
      : DEFAULT_MAX_VOXELS;
  const voxelMm3 = vs * vs * vs;
  const palm = computeHandFK(profile, undefined).palm;

  const sets = new Map<number, Map<string, VoxelCoord>>();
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
      voxelsMm: decimate(Array.from(voxels.values()).sort(compareVoxelCoord), maxVoxels).map((c) =>
        voxelCenterFromCoord(c, vs),
      ),
    });
  }

  const pairOverlaps: PairOverlap[] = [];
  const pairVolume = new Map<string, number>();
  for (let i = 0; i < profile.fingers.length; i++) {
    for (let j = i + 1; j < profile.fingers.length; j++) {
      const a = profile.fingers[i].nodeId;
      const b = profile.fingers[j].nodeId;
      const n = intersectCount(sets.get(a) as Map<string, VoxelCoord>, sets.get(b) as Map<string, VoxelCoord>);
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
  const counts = new Map<string, { n: number; coord: VoxelCoord }>();
  for (const s of sets.values()) {
    for (const [k, coord] of s) {
      const e = counts.get(k);
      if (e) e.n++;
      else counts.set(k, { n: 1, coord });
    }
  }
  const overlapCoords: VoxelCoord[] = [];
  for (const e of counts.values()) if (e.n >= 2) overlapCoords.push(e.coord);
  overlapCoords.sort(compareVoxelCoord);
  const totalOverlapMm3 = overlapCoords.length * voxelMm3;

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
    overlapVoxelsMm: decimate(overlapCoords, maxVoxels).map((c) => voxelCenterFromCoord(c, vs)),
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

/** True for a dense 3-element array (no sparse holes) whose entries are numbers satisfying `pred`. */
function isDenseVec3(v: unknown, pred: (n: number) => boolean): boolean {
  if (!Array.isArray(v) || v.length !== 3 || !(0 in v) || !(1 in v) || !(2 in v)) return false;
  for (let i = 0; i < 3; i++) {
    const n: unknown = v[i];
    if (typeof n !== 'number' || !pred(n)) return false;
  }
  return true;
}

function validateObject(obj: TestObject): void {
  if (typeof obj !== 'object' || obj === null) throw new Error('testObject must be an object');
  const finite = (v: number) => Number.isFinite(v);
  const positive = (v: number) => Number.isFinite(v) && v > 0;
  if (!isDenseVec3(obj.centerMm, finite)) throw new Error('testObject.centerMm must be 3 finite numbers');
  if (obj.kind === 'sphere') {
    if (!positive(obj.radiusMm)) throw new Error('sphere radiusMm must be > 0');
  } else if (obj.kind === 'cylinder') {
    if (!positive(obj.radiusMm) || !positive(obj.heightMm)) {
      throw new Error('cylinder radiusMm and heightMm must be > 0');
    }
    if (obj.axis !== 'x' && obj.axis !== 'y' && obj.axis !== 'z') throw new Error('cylinder axis must be x, y or z');
  } else if (obj.kind === 'prism') {
    if (!isDenseVec3(obj.sizeMm, positive)) throw new Error('prism sizeMm must be 3 positive finite numbers');
  } else {
    throw new Error('testObject.kind must be sphere, cylinder or prism');
  }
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

interface SegmentHit {
  t: number;
  pt: Vec3;
  /** Signed distance at the closest point found. */
  sd: number;
  /** Conservative lower bound of the signed distance over the whole segment. */
  lowerBoundSd: number;
}

const TERNARY_ITERATIONS = 32;

/**
 * Closest point of segment a-b to the object surface. objectSignedDistance is convex and 1-Lipschitz for all
 * three shapes, so a sphere has an exact closed form and cylinder/prism use a convex ternary search; the
 * returned lower bound accounts for the residual interval, so no penetration between samples can be missed.
 */
function closestPointOnSegmentToObject(obj: TestObject, a: Vec3, b: Vec3): SegmentHit {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const lenSq = dx * dx + dy * dy + dz * dz;
  const len = Math.sqrt(lenSq);
  if (len <= 1e-12) {
    const sd = objectSignedDistance(obj, a);
    return { t: 0, pt: a, sd, lowerBoundSd: sd };
  }
  if (obj.kind === 'sphere') {
    const c = obj.centerMm;
    const t = Math.min(1, Math.max(0, ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy + (c[2] - a[2]) * dz) / lenSq));
    const pt = lerp3(a, b, t);
    const sd = objectSignedDistance(obj, pt);
    return { t, pt, sd, lowerBoundSd: sd };
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < TERNARY_ITERATIONS; i++) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    const s1 = objectSignedDistance(obj, lerp3(a, b, m1));
    const s2 = objectSignedDistance(obj, lerp3(a, b, m2));
    if (s1 < s2) hi = m2;
    else if (s1 > s2) lo = m1;
    else {
      lo = m1;
      hi = m2;
    }
  }
  let bestT = 0;
  let bestSd = objectSignedDistance(obj, a);
  for (const t of [1, (lo + hi) / 2]) {
    const sd = objectSignedDistance(obj, lerp3(a, b, t));
    if (sd < bestSd) {
      bestSd = sd;
      bestT = t;
    }
  }
  return { t: bestT, pt: lerp3(a, b, bestT), sd: bestSd, lowerBoundSd: bestSd - ((hi - lo) * len) / 2 };
}

/** 1-Lipschitz lower bound of (signed distance - radius) over a segment from its two ends and midpoint. */
function quickLowerGap(obj: TestObject, a: Vec3, b: Vec3, radius: number): number {
  const sd0 = objectSignedDistance(obj, a);
  const sd1 = objectSignedDistance(obj, b);
  const sdMid = objectSignedDistance(obj, lerp3(a, b, 0.5));
  const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  return Math.min(sd0 + sdMid, sdMid + sd1) / 2 - len / 4 - radius;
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
          const a = L.seg.startMm;
          const b = L.seg.endMm;
          // Fast reject: provably clear of the object, and (for contact links) cannot beat the current best.
          if (obj.kind !== 'sphere') {
            const q = quickLowerGap(obj, a, b, L.r);
            if (q >= 0 && (L.name === null || (stateBest !== null && q >= stateBest.gap))) continue;
          }
          const res = closestPointOnSegmentToObject(obj, a, b);
          if (res.lowerBoundSd - L.r < -PENETRATION_EPS_MM) {
            penetrates = true;
            break;
          }
          const gap = res.sd - L.r;
          if (L.name !== null && (stateBest === null || gap < stateBest.gap)) {
            const name: ContactLink = L.name === 'distal' && res.t >= 1 - 1e-3 ? 'tip' : L.name;
            const n = objectNormal(obj, res.pt);
            stateBest = {
              gap,
              link: name,
              point: [res.pt[0] - n[0] * res.sd, res.pt[1] - n[1] * res.sd, res.pt[2] - n[2] * res.sd],
              normal: n,
              angles: { sg90: s, mcp: m, pip: p },
            };
          }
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
  const steps = resolveSteps(options.steps, DEFAULT_GRASP_STEPS, profile.fingers.length);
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
  // Validate the combined sample budgets up front, before any FK work.
  const totalFingers = snapshots.reduce((n, s) => n + s.profile.fingers.length, 0);
  const graspFingers = snapshots.reduce((n, s) => n + (s.testObject ? s.profile.fingers.length : 0), 0);
  resolveSteps(options.workspace?.steps, DEFAULT_SAMPLE_STEPS, totalFingers);
  resolveSteps(options.grasp?.steps, DEFAULT_GRASP_STEPS, graspFingers);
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
