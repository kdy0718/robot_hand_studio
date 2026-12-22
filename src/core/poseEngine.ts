// Offline/local pose engine: presets, custom pose JSON, and rate-limited trajectories.
// Local only: it never transmits anything. emergencyStop() halts LOCAL playback; a hardware stop
// remains the CommandArbiter's job and is effective only after '@TUNE STOP ACK'.

import {
  FLEX_MAX_DEG,
  FLEX_MIN_DEG,
  type FingerDef,
  type HandProfile,
  type PoseTarget,
  type PoseTargets,
} from './profileSchema';

export const POSE_JSON_FORMAT = 'robot_hand_studio.pose';
export const POSE_JSON_VERSION = 1;
export const DEFAULT_MAX_DEG_PER_SEC = 90;

export interface CustomPoseJson {
  format: typeof POSE_JSON_FORMAT;
  version: typeof POSE_JSON_VERSION;
  name: string;
  profileId?: string;
  targets: PoseTargets;
}

export class PoseValidationError extends Error {
  constructor(message: string) {
    super(`Invalid pose: ${message}`);
    this.name = 'PoseValidationError';
  }
}

export interface StartOptions {
  maxDegPerSec?: number;
}

interface Trajectory {
  from: PoseTargets;
  to: PoseTargets;
  maxDeltaDeg: number;
  /** Rate of the largest-delta joint, deg/s. */
  maxDegPerSec: number;
  progress: number;
}

function clampValue(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clonePose(p: PoseTargets): PoseTargets {
  const out: PoseTargets = {};
  for (const [k, v] of Object.entries(p)) out[Number(k)] = { sg90: v.sg90, mcp: v.mcp, pip: v.pip };
  return out;
}

function finiteOrThrow(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new PoseValidationError(`${path} must be a finite number`);
  return v;
}

/** Clamp one finger's target: mcp/pip to 0..115 (and the profile range), sg90 to the profile range. */
function clampTarget(finger: FingerDef | undefined, t: PoseTarget): PoseTarget {
  const j = finger?.joints;
  return {
    sg90: clampValue(t.sg90, j ? j.sg90.minDeg : -180, j ? j.sg90.maxDeg : 180),
    mcp: clampValue(t.mcp, j ? Math.max(FLEX_MIN_DEG, j.mcp.minDeg) : FLEX_MIN_DEG, j ? Math.min(FLEX_MAX_DEG, j.mcp.maxDeg) : FLEX_MAX_DEG),
    pip: clampValue(t.pip, j ? Math.max(FLEX_MIN_DEG, j.pip.minDeg) : FLEX_MIN_DEG, j ? Math.min(FLEX_MAX_DEG, j.pip.maxDeg) : FLEX_MAX_DEG),
  };
}

export class PoseEngine {
  private profile: HandProfile | null = null;
  private current: PoseTargets = {};
  private trajectory: Trajectory | null = null;
  private estopLatched = false;
  private maxDegPerSec = DEFAULT_MAX_DEG_PER_SEC;
  private readonly custom = new Map<string, PoseTargets>();

  constructor(profile?: HandProfile, options: StartOptions = {}) {
    if (options.maxDegPerSec !== undefined) this.setMaxDegPerSec(options.maxDegPerSec);
    if (profile) this.setProfile(profile);
  }

  /** Switch profile; resets the current pose to all-zero for the new finger set and halts playback. */
  setProfile(profile: HandProfile): void {
    this.profile = profile;
    this.trajectory = null;
    this.current = {};
    for (const f of profile.fingers) this.current[f.nodeId] = clampTarget(f, { sg90: 0, mcp: 0, pip: 0 });
  }

  getProfile(): HandProfile | null {
    return this.profile;
  }

  setMaxDegPerSec(v: number): void {
    if (Number.isFinite(v) && v > 0) this.maxDegPerSec = v;
  }

  getMaxDegPerSec(): number {
    return this.maxDegPerSec;
  }

  // ---- presets / named custom poses --------------------------------------------------------

  listPresets(): { id: string; name: string }[] {
    return (this.profile?.presets ?? []).map((p) => ({ id: p.id, name: p.name }));
  }

  getPreset(id: string): PoseTargets | undefined {
    const p = this.profile?.presets.find((x) => x.id === id);
    return p ? this.normalizeTargets(p.targets) : undefined;
  }

  /** Store a named custom pose (validated + clamped). */
  setCustom(name: string, targets: PoseTargets): void {
    this.custom.set(name, this.normalizeTargets(targets));
  }

  getCustom(name: string): PoseTargets | undefined {
    const p = this.custom.get(name);
    return p ? clonePose(p) : undefined;
  }

  listCustom(): string[] {
    return Array.from(this.custom.keys());
  }

  // ---- pose JSON export / import -----------------------------------------------------------

  exportPoseJson(name: string, targets: PoseTargets = this.current): string {
    const doc: CustomPoseJson = {
      format: POSE_JSON_FORMAT,
      version: POSE_JSON_VERSION,
      name,
      ...(this.profile ? { profileId: this.profile.id } : {}),
      targets: this.normalizeTargets(targets),
    };
    return JSON.stringify(doc, null, 2);
  }

  /**
   * Strict import: rejects malformed JSON, wrong format/version, unknown nodeIds (when a profile is set),
   * and any non-finite number. Finite out-of-range values are clamped (mcp/pip to 0..115).
   */
  importPoseJson(text: string): { name: string; targets: PoseTargets } {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new PoseValidationError('not valid JSON');
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new PoseValidationError('must be an object');
    const doc = raw as Record<string, unknown>;
    if (doc.format !== POSE_JSON_FORMAT) throw new PoseValidationError(`format must be '${POSE_JSON_FORMAT}'`);
    if (doc.version !== POSE_JSON_VERSION) throw new PoseValidationError(`version must be ${POSE_JSON_VERSION}`);
    if (typeof doc.name !== 'string' || doc.name.trim().length === 0) {
      throw new PoseValidationError('name must be a non-empty string');
    }
    if (typeof doc.targets !== 'object' || doc.targets === null || Array.isArray(doc.targets)) {
      throw new PoseValidationError('targets must be an object');
    }
    const parsed: PoseTargets = {};
    for (const [key, t] of Object.entries(doc.targets as Record<string, unknown>)) {
      if (!/^[1-9]\d*$/.test(key)) {
        throw new PoseValidationError(`targets.${key}: nodeId must be a canonical integer 1..5`);
      }
      const nodeId = Number(key);
      if (!Number.isInteger(nodeId) || nodeId < 1 || nodeId > 5) {
        throw new PoseValidationError(`targets.${key}: nodeId must be an integer 1..5`);
      }
      if (this.profile && !this.profile.fingers.some((f) => f.nodeId === nodeId)) {
        throw new PoseValidationError(`targets.${key}: unknown nodeId for profile ${this.profile.id}`);
      }
      if (typeof t !== 'object' || t === null || Array.isArray(t)) {
        throw new PoseValidationError(`targets.${key} must be an object`);
      }
      const rec = t as Record<string, unknown>;
      parsed[nodeId] = {
        sg90: finiteOrThrow(rec.sg90, `targets.${key}.sg90`),
        mcp: finiteOrThrow(rec.mcp, `targets.${key}.mcp`),
        pip: finiteOrThrow(rec.pip, `targets.${key}.pip`),
      };
    }
    return { name: doc.name, targets: this.normalizeTargets(parsed) };
  }

  // ---- playback ----------------------------------------------------------------------------

  getCurrent(): PoseTargets {
    return clonePose(this.current);
  }

  /** Set the current pose immediately (no trajectory). Clamped. Ignored while E-STOP is latched. */
  setCurrent(targets: PoseTargets): void {
    if (this.estopLatched) return;
    this.trajectory = null;
    this.current = { ...this.current, ...this.normalizeTargets(targets) };
  }

  /**
   * Re-base ONE finger without stopping the others: its current pose and remaining trajectory both become `target`
   * (clamped), so an earlier destination can never be resumed. Ignored while E-STOP is latched.
   */
  setNodeCurrent(id: number, target: PoseTarget): void {
    if (this.estopLatched) return;
    const safe = this.normalizeTargets({ [id]: target })[id];
    if (!safe) return;
    this.current[id] = { ...safe };
    if (this.trajectory) {
      this.trajectory.from[id] = { ...safe };
      this.trajectory.to[id] = { ...safe };
    }
  }

  /** Start a rate-limited move to a profile preset. Returns false if unknown or E-STOP latched. */
  startPreset(id: string, options: StartOptions = {}): boolean {
    const t = this.getPreset(id);
    return t ? this.startTarget(t, options) : false;
  }

  /** Start a rate-limited move to `targets` (clamped; fingers not listed hold their current pose). */
  startTarget(targets: PoseTargets, options: StartOptions = {}): boolean {
    if (this.estopLatched) return false;
    const rate =
      options.maxDegPerSec !== undefined && Number.isFinite(options.maxDegPerSec) && options.maxDegPerSec > 0
        ? options.maxDegPerSec
        : this.maxDegPerSec;
    const to: PoseTargets = { ...clonePose(this.current), ...this.normalizeTargets(targets) };
    // Every destination node needs an explicit start pose, otherwise it would teleport on the first step.
    const from: PoseTargets = {};
    let maxDelta = 0;
    for (const [k, t] of Object.entries(to)) {
      const id = Number(k);
      const c = this.current[id] ? { ...this.current[id] } : this.defaultTargetFor(id);
      from[id] = c;
      maxDelta = Math.max(maxDelta, Math.abs(t.sg90 - c.sg90), Math.abs(t.mcp - c.mcp), Math.abs(t.pip - c.pip));
    }
    if (maxDelta <= 1e-9) {
      this.current = to;
      this.trajectory = null;
      return true;
    }
    this.trajectory = { from, to, maxDeltaDeg: maxDelta, maxDegPerSec: rate, progress: 0 };
    return true;
  }

  private defaultTargetFor(id: number): PoseTarget {
    const finger = this.profile?.fingers.find((f) => f.nodeId === id);
    return clampTarget(finger, { sg90: 0, mcp: 0, pip: 0 });
  }

  isActive(): boolean {
    return this.trajectory !== null;
  }

  isEmergencyStopped(): boolean {
    return this.estopLatched;
  }

  /**
   * Advance playback by dtMs and return the current pose. Trajectories are synchronised:
   * the joint with the largest delta moves at maxDegPerSec, so no joint exceeds that rate.
   */
  step(dtMs: number): PoseTargets {
    const tr = this.trajectory;
    if (tr && !this.estopLatched && Number.isFinite(dtMs) && dtMs > 0) {
      tr.progress = Math.min(1, tr.progress + (tr.maxDegPerSec * (dtMs / 1000)) / tr.maxDeltaDeg);
      const p = tr.progress;
      const next: PoseTargets = {};
      for (const [k, to] of Object.entries(tr.to)) {
        const id = Number(k);
        const from = tr.from[id] ?? this.defaultTargetFor(id);
        // Re-clamped: a floating-point overshoot past a joint limit would be rejected on the wire.
        next[id] = clampTarget(
          this.profile?.fingers.find((f) => f.nodeId === id),
          {
            sg90: from.sg90 + (to.sg90 - from.sg90) * p,
            mcp: from.mcp + (to.mcp - from.mcp) * p,
            pip: from.pip + (to.pip - from.pip) * p,
          },
        );
      }
      this.current = next;
      if (p >= 1) {
        this.current = clonePose(tr.to);
        this.trajectory = null;
      }
    }
    return clonePose(this.current);
  }

  /** Immediately halt active playback and clear the remaining trajectory. The pose holds where it is. */
  abort(): void {
    this.trajectory = null;
  }

  /**
   * Immediately halt and clear playback, and latch: no new playback starts until
   * clearEmergencyStop(). Local only; sends nothing to hardware.
   */
  emergencyStop(): void {
    this.trajectory = null;
    this.estopLatched = true;
  }

  clearEmergencyStop(): void {
    this.estopLatched = false;
  }

  // ---- helpers -----------------------------------------------------------------------------

  private normalizeTargets(targets: PoseTargets): PoseTargets {
    const out: PoseTargets = {};
    for (const [k, t] of Object.entries(targets)) {
      const id = Number(k);
      if (!Number.isInteger(id)) continue;
      const finger = this.profile?.fingers.find((f) => f.nodeId === id);
      if (this.profile && !finger) continue;
      const safe: PoseTarget = {
        sg90: Number.isFinite(t.sg90) ? t.sg90 : 0,
        mcp: Number.isFinite(t.mcp) ? t.mcp : 0,
        pip: Number.isFinite(t.pip) ? t.pip : 0,
      };
      out[id] = clampTarget(finger, safe);
    }
    return out;
  }
}
