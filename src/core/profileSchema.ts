// Hand profile schema + strict runtime validator (Stage 2).
// Conventions: lengths in mm, angles in degrees, Z-up world, finger links extend along local +Z.
// Joint axes: sg90 = abduction (default 'x'), mcp/pip/dip = flexion (default 'y').

import type { LinkageConfig } from './linkage';
import { MAX_NODE_ID, MIN_NODE_ID } from '../protocol/types';
import { resolveAssetUrl, validateRelativeAssetPath } from './assetUrl';

export type DipCouplingConfig = LinkageConfig;

export type Vec3 = [number, number, number];
export type Vec6 = [number, number, number, number, number, number];
export type JointAxis = 'x' | 'y' | 'z';
export type HandType = 'asymmetric_human' | 'symmetric_120' | 'custom';
export type FingerRole = 'thumb' | 'finger';
export type FingerLinkName = 'sg90' | 'proximal' | 'middle' | 'distal';

export const HAND_TYPES: readonly HandType[] = Object.freeze(['asymmetric_human', 'symmetric_120', 'custom'] as const);
export const FINGER_LINK_NAMES: readonly FingerLinkName[] = Object.freeze(['sg90', 'proximal', 'middle', 'distal'] as const);
export const DEFAULT_MODULE_CLEARANCE_MM = 30;
export const FLEX_MIN_DEG = 0;
export const FLEX_MAX_DEG = 115;

export interface BasePose {
  offsetMm: Vec3;
  rpyDeg: Vec3;
}

export interface Sg90Joint {
  axis: JointAxis;
  sign: 1 | -1;
  minDeg: number;
  maxDeg: number;
  offsetFromBaseMm: Vec3;
}

export interface McpJoint {
  axis: JointAxis;
  sign: 1 | -1;
  minDeg: number;
  maxDeg: number;
  offsetFromPrevMm: Vec3;
  lengthMm: number;
}

export interface PipJoint {
  axis: JointAxis;
  sign: 1 | -1;
  minDeg: number;
  maxDeg: number;
  lengthMm: number;
}

export interface DipJoint {
  axis: JointAxis;
  sign: 1 | -1;
  lengthMm: number;
  coupling: DipCouplingConfig;
}

export interface FingerDef {
  nodeId: number;
  label: string;
  role: FingerRole;
  basePose: BasePose;
  joints: { sg90: Sg90Joint; mcp: McpJoint; pip: PipJoint; dip: DipJoint };
}

export interface LinkVisual {
  /** Path relative to `assets/`. */
  mesh?: string;
  meshAlignXyzRpy?: Vec6;
  fallbackRadiusMm?: number;
}

export interface ProfileVisuals {
  palm?: LinkVisual;
  fingers: Record<number, Partial<Record<FingerLinkName, LinkVisual>>>;
}

export interface PoseTarget {
  sg90: number;
  mcp: number;
  pip: number;
}

export type PoseTargets = Record<number, PoseTarget>;

export interface PosePreset {
  id: string;
  name: string;
  targets: PoseTargets;
}

export const PROFILE_SCHEMA_VERSION = 1;
export type ProfileSchemaVersion = 1;
/** Right-handed, Z-up, millimetres. Other frames (e.g. a Unity 'lhs_y_up_m' converter) must be added explicitly. */
export type CoordinateFrame = 'rhs_z_up_mm';
export const COORDINATE_FRAMES: readonly CoordinateFrame[] = Object.freeze(['rhs_z_up_mm'] as const);
export const DEFAULT_COORDINATE_FRAME: CoordinateFrame = 'rhs_z_up_mm';
export const MAX_WRIST_DOF = 3;

/** Reserved wrist joint slot (not yet used by kinematics). */
export interface WristJointSpec {
  name: string;
  axis: JointAxis;
  sign: 1 | -1;
  minDeg: number;
  maxDeg: number;
  offsetFromPrevMm?: Vec3;
}

export interface HandProfile {
  /** Defaults to 1 when omitted in JSON. */
  schemaVersion: ProfileSchemaVersion;
  /** Defaults to 'rhs_z_up_mm' when omitted in JSON. */
  coordinateFrame: CoordinateFrame;
  id: string;
  name: string;
  handType: HandType;
  moduleClearanceMm: number;
  /** `dof` 0..3; `joints` is present only when dof > 0 and then has exactly `dof` entries. */
  wrist: { offsetMm: Vec3; rpyDeg: Vec3; dof: number; joints?: WristJointSpec[] };
  palm: { mesh?: string; meshAlignXyzRpy?: Vec6; fallbackDimensionsMm: Vec3 };
  fingers: FingerDef[];
  visuals: ProfileVisuals;
  presets: PosePreset[];
}

export class ProfileValidationError extends Error {
  constructor(
    public readonly path: string,
    message: string,
  ) {
    super(`Invalid hand profile at ${path}: ${message}`);
    this.name = 'ProfileValidationError';
  }
}

function fail(path: string, message: string): never {
  throw new ProfileValidationError(path, message);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(path, 'must be a finite number');
  return v;
}

function posNum(v: unknown, path: string): number {
  const n = num(v, path);
  if (!(n > 0)) fail(path, 'must be > 0');
  return n;
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) fail(path, 'must be a non-empty string');
  return v;
}

function tuple(v: unknown, len: number, path: string): number[] {
  if (!Array.isArray(v) || v.length !== len) fail(path, `must be an array of ${len} numbers`);
  const out: number[] = [];
  for (let i = 0; i < len; i++) {
    // Sparse array holes are skipped by map(); reject them explicitly.
    if (!(i in v)) fail(`${path}[${i}]`, 'must be a finite number');
    out.push(num(v[i], `${path}[${i}]`));
  }
  return out;
}

function vec3(v: unknown, path: string): Vec3 {
  return tuple(v, 3, path) as Vec3;
}

function vec6(v: unknown, path: string): Vec6 {
  return tuple(v, 6, path) as Vec6;
}

function axisOf(v: unknown, path: string): JointAxis {
  if (v !== 'x' && v !== 'y' && v !== 'z') fail(path, "must be 'x', 'y' or 'z'");
  return v;
}

function signOf(v: unknown, path: string): 1 | -1 {
  if (v !== 1 && v !== -1) fail(path, 'must be 1 or -1');
  return v;
}

function meshPath(v: unknown, path: string): string {
  const s = str(v, path);
  let ok = !s.trim().startsWith('/');
  if (ok) {
    try {
      validateRelativeAssetPath(s);
    } catch {
      ok = false;
    }
  }
  if (!ok) fail(path, "must be a relative path under assets/ (no scheme, query, fragment, or '..')");
  return s;
}

function range(
  rec: Record<string, unknown>,
  path: string,
  lo: number,
  hi: number,
): { minDeg: number; maxDeg: number } {
  const minDeg = num(rec.minDeg, `${path}.minDeg`);
  const maxDeg = num(rec.maxDeg, `${path}.maxDeg`);
  if (!(minDeg < maxDeg)) fail(path, 'minDeg must be < maxDeg');
  if (minDeg < lo || maxDeg > hi) fail(path, `range must lie within ${lo}..${hi} deg`);
  return { minDeg, maxDeg };
}

function parseCoupling(v: unknown, path: string): DipCouplingConfig {
  if (!isRecord(v)) fail(path, 'must be an object');
  switch (v.type) {
    case 'four_bar':
      return {
        type: 'four_bar',
        aMm: posNum(v.aMm, `${path}.aMm`),
        r3Mm: posNum(v.r3Mm, `${path}.r3Mm`),
        r4Mm: posNum(v.r4Mm, `${path}.r4Mm`),
        q3ZeroDeg: num(v.q3ZeroDeg, `${path}.q3ZeroDeg`),
        q4ZeroDeg: num(v.q4ZeroDeg, `${path}.q4ZeroDeg`),
      };
    case 'linear':
      return v.offsetDeg === undefined
        ? { type: 'linear', ratio: num(v.ratio, `${path}.ratio`) }
        : { type: 'linear', ratio: num(v.ratio, `${path}.ratio`), offsetDeg: num(v.offsetDeg, `${path}.offsetDeg`) };
    case 'none':
      return { type: 'none' };
    default:
      return fail(`${path}.type`, "must be 'four_bar', 'linear' or 'none'");
  }
}

function parseLinkVisual(v: unknown, path: string): LinkVisual {
  if (!isRecord(v)) fail(path, 'must be an object');
  const out: LinkVisual = {};
  if (v.mesh !== undefined) out.mesh = meshPath(v.mesh, `${path}.mesh`);
  if (v.meshAlignXyzRpy !== undefined) out.meshAlignXyzRpy = vec6(v.meshAlignXyzRpy, `${path}.meshAlignXyzRpy`);
  if (v.fallbackRadiusMm !== undefined) out.fallbackRadiusMm = posNum(v.fallbackRadiusMm, `${path}.fallbackRadiusMm`);
  return out;
}

function parseWristJoint(v: unknown, path: string): WristJointSpec {
  if (!isRecord(v)) fail(path, 'must be an object');
  const out: WristJointSpec = {
    name: str(v.name, `${path}.name`),
    axis: axisOf(v.axis, `${path}.axis`),
    sign: signOf(v.sign, `${path}.sign`),
    ...range(v, path, -180, 180),
  };
  if (v.offsetFromPrevMm !== undefined) out.offsetFromPrevMm = vec3(v.offsetFromPrevMm, `${path}.offsetFromPrevMm`);
  return out;
}

/** wrist.dof is an integer 0..3; wrist.joints (optional) must match dof exactly (omitted/empty only for dof 0). */
function parseWristDof(wrist: Record<string, unknown>): { dof: number; joints?: WristJointSpec[] } {
  const dof = wrist.dof;
  if (typeof dof !== 'number' || !Number.isInteger(dof) || dof < 0 || dof > MAX_WRIST_DOF) {
    fail('wrist.dof', `must be an integer 0..${MAX_WRIST_DOF}`);
  }
  if (wrist.joints === undefined) {
    if (dof !== 0) fail('wrist.dof', `must equal the number of wrist.joints (dof ${dof}, joints 0)`);
    return { dof };
  }
  if (!Array.isArray(wrist.joints)) fail('wrist.joints', 'must be an array');
  const arr: unknown[] = wrist.joints;
  // The count is checked BEFORE any element is read, so an oversized array is never traversed or parsed.
  if (arr.length !== dof) {
    fail('wrist.dof', `must equal the number of wrist.joints (dof ${dof}, joints ${arr.length})`);
  }
  for (let i = 0; i < arr.length; i++) if (!(i in arr)) fail(`wrist.joints[${i}]`, 'must be an object');
  const joints = arr.map((j, i) => parseWristJoint(j, `wrist.joints[${i}]`));
  const names = new Set<string>();
  for (const j of joints) {
    if (names.has(j.name)) fail('wrist.joints', `duplicate joint name '${j.name}'`);
    names.add(j.name);
  }
  return dof === 0 ? { dof } : { dof, joints };
}

function parseNodeId(v: unknown, path: string): number {
  const n = num(v, path);
  if (!Number.isInteger(n) || n < MIN_NODE_ID || n > MAX_NODE_ID) {
    fail(path, `must be an integer ${MIN_NODE_ID}..${MAX_NODE_ID}`);
  }
  return n;
}

/** Map keys must be canonical decimal integers so "01" or " 1" cannot alias "1". */
function parseNodeKey(key: string, path: string): number {
  if (!/^[1-9]\d*$/.test(key)) {
    fail(path, `nodeId key must be a canonical integer ${MIN_NODE_ID}..${MAX_NODE_ID}`);
  }
  return parseNodeId(Number(key), path);
}

function parseFinger(v: unknown, path: string): FingerDef {
  if (!isRecord(v)) fail(path, 'must be an object');
  const nodeId = parseNodeId(v.nodeId, `${path}.nodeId`);
  const role = v.role;
  if (role !== 'thumb' && role !== 'finger') fail(`${path}.role`, "must be 'thumb' or 'finger'");
  if (!isRecord(v.basePose)) fail(`${path}.basePose`, 'must be an object');
  if (!isRecord(v.joints)) fail(`${path}.joints`, 'must be an object');
  const j = v.joints;
  const jp = `${path}.joints`;
  if (!isRecord(j.sg90)) fail(`${jp}.sg90`, 'must be an object');
  if (!isRecord(j.mcp)) fail(`${jp}.mcp`, 'must be an object');
  if (!isRecord(j.pip)) fail(`${jp}.pip`, 'must be an object');
  if (!isRecord(j.dip)) fail(`${jp}.dip`, 'must be an object');
  return {
    nodeId,
    label: str(v.label, `${path}.label`),
    role,
    basePose: {
      offsetMm: vec3(v.basePose.offsetMm, `${path}.basePose.offsetMm`),
      rpyDeg: vec3(v.basePose.rpyDeg, `${path}.basePose.rpyDeg`),
    },
    joints: {
      sg90: {
        axis: axisOf(j.sg90.axis, `${jp}.sg90.axis`),
        sign: signOf(j.sg90.sign, `${jp}.sg90.sign`),
        ...range(j.sg90, `${jp}.sg90`, -180, 180),
        offsetFromBaseMm: vec3(j.sg90.offsetFromBaseMm, `${jp}.sg90.offsetFromBaseMm`),
      },
      mcp: {
        axis: axisOf(j.mcp.axis, `${jp}.mcp.axis`),
        sign: signOf(j.mcp.sign, `${jp}.mcp.sign`),
        ...range(j.mcp, `${jp}.mcp`, FLEX_MIN_DEG, FLEX_MAX_DEG),
        offsetFromPrevMm: vec3(j.mcp.offsetFromPrevMm, `${jp}.mcp.offsetFromPrevMm`),
        lengthMm: posNum(j.mcp.lengthMm, `${jp}.mcp.lengthMm`),
      },
      pip: {
        axis: axisOf(j.pip.axis, `${jp}.pip.axis`),
        sign: signOf(j.pip.sign, `${jp}.pip.sign`),
        ...range(j.pip, `${jp}.pip`, FLEX_MIN_DEG, FLEX_MAX_DEG),
        lengthMm: posNum(j.pip.lengthMm, `${jp}.pip.lengthMm`),
      },
      dip: {
        axis: axisOf(j.dip.axis, `${jp}.dip.axis`),
        sign: signOf(j.dip.sign, `${jp}.dip.sign`),
        lengthMm: posNum(j.dip.lengthMm, `${jp}.dip.lengthMm`),
        coupling: parseCoupling(j.dip.coupling, `${jp}.dip.coupling`),
      },
    },
  };
}

function parseVisuals(v: unknown, nodeIds: Set<number>): ProfileVisuals {
  const out: ProfileVisuals = { fingers: {} };
  if (v === undefined) return out;
  if (!isRecord(v)) fail('visuals', 'must be an object');
  if (v.palm !== undefined) out.palm = parseLinkVisual(v.palm, 'visuals.palm');
  if (v.fingers !== undefined) {
    if (!isRecord(v.fingers)) fail('visuals.fingers', 'must be an object');
    for (const [key, links] of Object.entries(v.fingers)) {
      const id = parseNodeKey(key, `visuals.fingers.${key}`);
      if (!nodeIds.has(id)) fail(`visuals.fingers.${key}`, 'references an unknown nodeId');
      if (!isRecord(links)) fail(`visuals.fingers.${key}`, 'must be an object');
      const parsed: Partial<Record<FingerLinkName, LinkVisual>> = {};
      for (const [linkName, lv] of Object.entries(links)) {
        if (!(FINGER_LINK_NAMES as readonly string[]).includes(linkName)) {
          fail(`visuals.fingers.${key}.${linkName}`, `unknown link (expected ${FINGER_LINK_NAMES.join(', ')})`);
        }
        parsed[linkName as FingerLinkName] = parseLinkVisual(lv, `visuals.fingers.${key}.${linkName}`);
      }
      out.fingers[id] = parsed;
    }
  }
  return out;
}

function parsePresets(v: unknown, fingers: Map<number, FingerDef>): PosePreset[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail('presets', 'must be an array');
  const seen = new Set<string>();
  const out: PosePreset[] = [];
  for (let i = 0; i < v.length; i++) {
    const path = `presets[${i}]`;
    // A sparse-array hole is not an object; Array.prototype.map would silently skip it.
    if (!(i in v)) fail(path, 'must be an object');
    const p: unknown = v[i];
    if (!isRecord(p)) fail(path, 'must be an object');
    const id = str(p.id, `${path}.id`);
    if (seen.has(id)) fail(`${path}.id`, `duplicate preset id '${id}'`);
    seen.add(id);
    if (!isRecord(p.targets)) fail(`${path}.targets`, 'must be an object');
    const targets: PoseTargets = {};
    for (const [key, t] of Object.entries(p.targets)) {
      const tp = `${path}.targets.${key}`;
      const nodeId = parseNodeKey(key, tp);
      const finger = fingers.get(nodeId);
      if (!finger) fail(tp, 'references an unknown nodeId');
      if (!isRecord(t)) fail(tp, 'must be an object');
      const sg90 = num(t.sg90, `${tp}.sg90`);
      const mcp = num(t.mcp, `${tp}.mcp`);
      const pip = num(t.pip, `${tp}.pip`);
      if (sg90 < finger.joints.sg90.minDeg || sg90 > finger.joints.sg90.maxDeg) {
        fail(`${tp}.sg90`, 'outside the finger sg90 range');
      }
      if (mcp < FLEX_MIN_DEG || mcp > FLEX_MAX_DEG) fail(`${tp}.mcp`, 'must be within 0..115');
      if (mcp < finger.joints.mcp.minDeg || mcp > finger.joints.mcp.maxDeg) {
        fail(`${tp}.mcp`, 'outside the finger mcp range');
      }
      if (pip < FLEX_MIN_DEG || pip > FLEX_MAX_DEG) fail(`${tp}.pip`, 'must be within 0..115');
      if (pip < finger.joints.pip.minDeg || pip > finger.joints.pip.maxDeg) {
        fail(`${tp}.pip`, 'outside the finger pip range');
      }
      targets[nodeId] = { sg90, mcp, pip };
    }
    out.push({ id, name: str(p.name, `${path}.name`), targets });
  }
  return out;
}

/** Strict validator. Throws ProfileValidationError on any invalid or non-finite value. */
export function parseHandProfile(raw: unknown): HandProfile {
  if (!isRecord(raw)) fail('$', 'profile must be an object');
  const handType = raw.handType;
  if (!(HAND_TYPES as readonly unknown[]).includes(handType)) {
    fail('handType', `must be one of ${HAND_TYPES.join(', ')}`);
  }
  const clearance =
    raw.moduleClearanceMm === undefined ? DEFAULT_MODULE_CLEARANCE_MM : num(raw.moduleClearanceMm, 'moduleClearanceMm');
  if (clearance < 0) fail('moduleClearanceMm', 'must be >= 0');

  const schemaVersion = raw.schemaVersion === undefined ? PROFILE_SCHEMA_VERSION : raw.schemaVersion;
  if (schemaVersion !== PROFILE_SCHEMA_VERSION) fail('schemaVersion', `unsupported schema version (supported: ${PROFILE_SCHEMA_VERSION})`);
  const coordinateFrame = raw.coordinateFrame === undefined ? DEFAULT_COORDINATE_FRAME : raw.coordinateFrame;
  if (!(COORDINATE_FRAMES as readonly unknown[]).includes(coordinateFrame)) {
    fail('coordinateFrame', `must be one of ${COORDINATE_FRAMES.join(', ')}`);
  }

  if (!isRecord(raw.wrist)) fail('wrist', 'must be an object');
  const wristDof = parseWristDof(raw.wrist);
  if (!isRecord(raw.palm)) fail('palm', 'must be an object');
  const dims = vec3(raw.palm.fallbackDimensionsMm, 'palm.fallbackDimensionsMm');
  if (dims.some((d) => !(d > 0))) fail('palm.fallbackDimensionsMm', 'all dimensions must be > 0');
  const palm: HandProfile['palm'] = { fallbackDimensionsMm: dims };
  if (raw.palm.mesh !== undefined) palm.mesh = meshPath(raw.palm.mesh, 'palm.mesh');
  if (raw.palm.meshAlignXyzRpy !== undefined) {
    palm.meshAlignXyzRpy = vec6(raw.palm.meshAlignXyzRpy, 'palm.meshAlignXyzRpy');
  }

  if (!Array.isArray(raw.fingers) || raw.fingers.length === 0) fail('fingers', 'must be a non-empty array');
  const fingers: FingerDef[] = [];
  for (let i = 0; i < raw.fingers.length; i++) {
    // A sparse-array hole is not an object; Array.prototype.map would silently skip it.
    if (!(i in raw.fingers)) fail(`fingers[${i}]`, 'must be an object');
    fingers.push(parseFinger(raw.fingers[i], `fingers[${i}]`));
  }
  const byId = new Map<number, FingerDef>();
  for (const f of fingers) {
    if (byId.has(f.nodeId)) fail('fingers', `duplicate nodeId ${f.nodeId}`);
    byId.set(f.nodeId, f);
  }

  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    coordinateFrame: coordinateFrame as CoordinateFrame,
    id: str(raw.id, 'id'),
    name: str(raw.name, 'name'),
    handType: handType as HandType,
    moduleClearanceMm: clearance,
    wrist: {
      offsetMm: vec3(raw.wrist.offsetMm, 'wrist.offsetMm'),
      rpyDeg: vec3(raw.wrist.rpyDeg, 'wrist.rpyDeg'),
      ...wristDof,
    },
    palm,
    fingers,
    visuals: parseVisuals(raw.visuals, new Set(byId.keys())),
    presets: parsePresets(raw.presets, byId),
  };
}

/** Deep clone of a validated profile (plain JSON data). Used for Layout Lab drafts. */
export function cloneProfile(profile: HandProfile): HandProfile {
  return JSON.parse(JSON.stringify(profile)) as HandProfile;
}

export function getFinger(profile: HandProfile, nodeId: number): FingerDef | undefined {
  return profile.fingers.find((f) => f.nodeId === nodeId);
}

export interface LoadProfileOptions {
  fetchFn?: (url: string) => Promise<Response>;
  baseUrl?: string;
}

/**
 * Loads and validates a profile. `relativePath` is relative to `assets/`,
 * e.g. 'profiles/3f_human.json'. Resolves via BASE_URL (local '/' or '/robot_hand_studio/').
 */
export async function loadProfileByPath(relativePath: string, options: LoadProfileOptions = {}): Promise<HandProfile> {
  const url = resolveAssetUrl(relativePath, options.baseUrl ?? import.meta.env.BASE_URL);
  const doFetch = options.fetchFn ?? ((u: string) => fetch(u));
  let res: Response;
  try {
    res = await doFetch(url);
  } catch (err) {
    throw new Error(`Failed to fetch profile ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw new Error(`Failed to load profile ${url}: HTTP ${res.status}`);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error(`Profile ${url} is not valid JSON`);
  }
  return parseHandProfile(json);
}
