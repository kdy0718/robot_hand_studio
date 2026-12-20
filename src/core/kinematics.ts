// Profile-driven forward kinematics (pure three.js math, no rendering).
// Chain: World -> Wrist (0-DOF reserved) -> Palm -> FingerBase(XYZ,RPY) -> SG90 -> MCP -> PIP -> DIP (coupled) -> Tip.
// Units: mm and degrees. World is Z-up (Fusion 360 STL convention). Finger links extend along local +Z.
// RPY is applied as R = Rz(yaw) * Ry(pitch) * Rx(roll).

import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { solveDipAngleDeg } from './linkage';
import {
  FLEX_MAX_DEG,
  FLEX_MIN_DEG,
  type BasePose,
  type FingerDef,
  type FingerLinkName,
  type HandProfile,
  type JointAxis,
  type PoseTargets,
  type Vec3,
} from './profileSchema';

export type KinematicsRoot = 'World' | 'Wrist' | 'Palm' | 'Fingers';

export const KINEMATICS_ROOT: readonly KinematicsRoot[] = ['World', 'Wrist', 'Palm', 'Fingers'];

export const DEG2RAD = Math.PI / 180;

export interface JointAngles {
  sg90: number;
  mcp: number;
  pip: number;
}

export const ZERO_ANGLES: Readonly<JointAngles> = Object.freeze({ sg90: 0, mcp: 0, pip: 0 });

export interface FkOptions {
  /** Clamp joint inputs to the profile joint ranges (default true). Non-finite inputs become 0. */
  clamp?: boolean;
}

export interface Segment {
  startMm: Vec3;
  endMm: Vec3;
}

export interface FingerFK {
  nodeId: number;
  /** World transforms (mm) of each joint frame. */
  base: Matrix4;
  sg90: Matrix4;
  mcp: Matrix4;
  pip: Matrix4;
  dip: Matrix4;
  tip: Matrix4;
  /** Resolved (clamped) input angles. */
  anglesDeg: JointAngles;
  /** DIP angle resolved through solveDipAngleDeg(pip, coupling). */
  dipDeg: number;
  /** World joint origins in mm. */
  pointsMm: Record<'base' | 'sg90' | 'mcp' | 'pip' | 'dip' | 'tip', Vec3>;
  /** World link segments in mm: sg90 (base->mcp), proximal (mcp->pip), middle (pip->dip), distal (dip->tip). */
  segmentsMm: Record<FingerLinkName, Segment>;
}

export interface HandFK {
  world: Matrix4;
  wrist: Matrix4;
  palm: Matrix4;
  fingers: Map<number, FingerFK>;
}

const AXIS_VECTORS: Record<JointAxis, Vector3> = {
  x: new Vector3(1, 0, 0),
  y: new Vector3(0, 1, 0),
  z: new Vector3(0, 0, 1),
};

const _euler = new Euler();
const _quat = new Quaternion();
const _pos = new Vector3();
const _scale = new Vector3(1, 1, 1);

/** Homogeneous transform from an offset (mm) and RPY (deg), R = Rz*Ry*Rx. */
export function makeTransform(offsetMm: Vec3, rpyDeg: Vec3): Matrix4 {
  _euler.set(rpyDeg[0] * DEG2RAD, rpyDeg[1] * DEG2RAD, rpyDeg[2] * DEG2RAD, 'ZYX');
  _quat.setFromEuler(_euler);
  _pos.set(offsetMm[0], offsetMm[1], offsetMm[2]);
  return new Matrix4().compose(_pos, _quat, _scale);
}

function translation(v: Vec3): Matrix4 {
  return new Matrix4().makeTranslation(v[0], v[1], v[2]);
}

function axisRotation(axis: JointAxis, signedDeg: number): Matrix4 {
  return new Matrix4().makeRotationAxis(AXIS_VECTORS[axis], signedDeg * DEG2RAD);
}

function clampNum(v: number, lo: number, hi: number): number {
  const safe = Number.isFinite(v) ? v : 0; // non-finite -> 0, then clamped into [lo, hi]
  return safe < lo ? lo : safe > hi ? hi : safe;
}

function originOf(m: Matrix4): Vec3 {
  const e = m.elements;
  return [e[12], e[13], e[14]];
}

/** Clamp requested angles to the finger's joint ranges (non-finite -> 0, then clamped). */
export function clampAngles(finger: FingerDef, angles: Partial<JointAngles> | undefined): JointAngles {
  const j = finger.joints;
  const lo = (min: number) => Math.max(min, FLEX_MIN_DEG);
  const hi = (max: number) => Math.min(max, FLEX_MAX_DEG);
  return {
    sg90: clampNum(angles?.sg90 ?? 0, j.sg90.minDeg, j.sg90.maxDeg),
    mcp: clampNum(angles?.mcp ?? 0, lo(j.mcp.minDeg), hi(j.mcp.maxDeg)),
    pip: clampNum(angles?.pip ?? 0, lo(j.pip.minDeg), hi(j.pip.maxDeg)),
  };
}

/** Total finger length (mcp + pip + dip link lengths), mm. */
export function fingerTotalLengthMm(finger: FingerDef): number {
  return finger.joints.mcp.lengthMm + finger.joints.pip.lengthMm + finger.joints.dip.lengthMm;
}

/** FK for one finger. `palmWorld` is the world transform of the palm frame. */
export function computeFingerFK(
  finger: FingerDef,
  angles: Partial<JointAngles> | undefined,
  palmWorld: Matrix4 = new Matrix4(),
  options: FkOptions = {},
): FingerFK {
  const j = finger.joints;
  const clamp = options.clamp ?? true;
  const fin = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const a: JointAngles = clamp
    ? clampAngles(finger, angles)
    : { sg90: fin(angles?.sg90), mcp: fin(angles?.mcp), pip: fin(angles?.pip) };
  const dipDeg = solveDipAngleDeg(a.pip, j.dip.coupling);

  const base = palmWorld.clone().multiply(makeTransform(finger.basePose.offsetMm, finger.basePose.rpyDeg));
  const sg90 = base
    .clone()
    .multiply(translation(j.sg90.offsetFromBaseMm))
    .multiply(axisRotation(j.sg90.axis, j.sg90.sign * a.sg90));
  const mcp = sg90
    .clone()
    .multiply(translation(j.mcp.offsetFromPrevMm))
    .multiply(axisRotation(j.mcp.axis, j.mcp.sign * a.mcp));
  const pip = mcp
    .clone()
    .multiply(translation([0, 0, j.mcp.lengthMm]))
    .multiply(axisRotation(j.pip.axis, j.pip.sign * a.pip));
  const dip = pip
    .clone()
    .multiply(translation([0, 0, j.pip.lengthMm]))
    .multiply(axisRotation(j.dip.axis, j.dip.sign * dipDeg));
  const tip = dip.clone().multiply(translation([0, 0, j.dip.lengthMm]));

  const pointsMm = {
    base: originOf(base),
    sg90: originOf(sg90),
    mcp: originOf(mcp),
    pip: originOf(pip),
    dip: originOf(dip),
    tip: originOf(tip),
  };
  const segmentsMm: Record<FingerLinkName, Segment> = {
    sg90: { startMm: pointsMm.base, endMm: pointsMm.mcp },
    proximal: { startMm: pointsMm.mcp, endMm: pointsMm.pip },
    middle: { startMm: pointsMm.pip, endMm: pointsMm.dip },
    distal: { startMm: pointsMm.dip, endMm: pointsMm.tip },
  };

  return { nodeId: finger.nodeId, base, sg90, mcp, pip, dip, tip, anglesDeg: a, dipDeg, pointsMm, segmentsMm };
}

/**
 * FK for the whole hand. Fingers come from the profile (any count, keyed by nodeId);
 * entries missing from `targets` default to 0 deg.
 */
export function computeHandFK(
  profile: HandProfile,
  targets: PoseTargets | Map<number, Partial<JointAngles>> | undefined,
  options: FkOptions = {},
): HandFK {
  const world = new Matrix4();
  const wrist = world.clone().multiply(makeTransform(profile.wrist.offsetMm, profile.wrist.rpyDeg));
  // The schema gives the palm no pose of its own: the palm frame coincides with the wrist frame.
  const palm = wrist.clone();
  const fingers = new Map<number, FingerFK>();
  for (const finger of profile.fingers) {
    const angles = targets instanceof Map ? targets.get(finger.nodeId) : targets?.[finger.nodeId];
    fingers.set(finger.nodeId, computeFingerFK(finger, angles, palm, options));
  }
  return { world, wrist, palm, fingers };
}

/**
 * Immutable update of one finger's base pose (Layout Lab drafts). Returns a new profile;
 * the input is never mutated. Throws on unknown nodeId or non-finite values.
 */
export function withUpdatedFingerBasePose(profile: HandProfile, nodeId: number, basePose: BasePose): HandProfile {
  const values = [...basePose.offsetMm, ...basePose.rpyDeg];
  if (basePose.offsetMm.length !== 3 || basePose.rpyDeg.length !== 3 || values.some((v) => !Number.isFinite(v))) {
    throw new Error('basePose must contain 3 finite offset values and 3 finite rpy values');
  }
  if (!profile.fingers.some((f) => f.nodeId === nodeId)) {
    throw new Error(`Unknown nodeId ${nodeId}`);
  }
  return {
    ...profile,
    fingers: profile.fingers.map((f) =>
      f.nodeId === nodeId
        ? {
            ...f,
            basePose: {
              offsetMm: [basePose.offsetMm[0], basePose.offsetMm[1], basePose.offsetMm[2]],
              rpyDeg: [basePose.rpyDeg[0], basePose.rpyDeg[1], basePose.rpyDeg[2]],
            },
          }
        : f,
    ),
  };
}
