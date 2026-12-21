// Layout Lab draft controller (pure state, no DOM). HARD INVARIANT: this module and every other Layout Lab module
// only mutate a deep-cloned draft HandProfile and drive local FK / analysis. They never import the arbiter or any
// transport (enforced by a static test).

import { checkModuleInterference, type InterferenceResult, type LayoutSnapshot, type TestObject } from '../analysis/graspAnalyzer';
import { clampAngles, computeHandFK } from '../core/kinematics';
import {
  FLEX_MAX_DEG,
  FLEX_MIN_DEG,
  cloneProfile,
  parseHandProfile,
  type HandProfile,
  type PosePreset,
  type PoseTargets,
  type Vec3,
} from '../core/profileSchema';

/** DIP is coupled through the 4-bar linkage and is deliberately not editable. */
export const EDITABLE_JOINTS = ['sg90', 'mcp', 'pip'] as const;
export type EditableJoint = (typeof EDITABLE_JOINTS)[number];

export const TEST_OBJECT_RADIUS_MM = 22;
export const MAX_SNAPSHOTS = 8;
export const MAX_SNAPSHOT_NAME = 40;

export type EditResult = { ok: true } | { ok: false; error: string };

const OK: EditResult = { ok: true };
const fail = (error: string): EditResult => ({ ok: false, error });
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const deepCopy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface SnapshotRecord {
  id: number;
  name: string;
  profile: HandProfile;
  /** Unclamped preset sources, so loading a snapshot keeps non-destructive clamping. */
  sourcePresets: PosePreset[];
  testObject?: TestObject;
}

export interface SnapshotInfo {
  id: number;
  name: string;
}

export type ExportResult = { ok: true; json: string; filename: string } | { ok: false; error: string };

/** Sphere at the centroid of the fingertips at mid-range joint angles (profile-aware: works for any hand layout). */
export function defaultTestObject(profile: HandProfile): TestObject {
  const mid: PoseTargets = {};
  for (const f of profile.fingers) {
    const j = f.joints;
    mid[f.nodeId] = {
      sg90: (j.sg90.minDeg + j.sg90.maxDeg) / 2,
      mcp: (Math.max(FLEX_MIN_DEG, j.mcp.minDeg) + Math.min(FLEX_MAX_DEG, j.mcp.maxDeg)) / 2,
      pip: (Math.max(FLEX_MIN_DEG, j.pip.minDeg) + Math.min(FLEX_MAX_DEG, j.pip.maxDeg)) / 2,
    };
  }
  const fk = computeHandFK(profile, mid);
  const c: Vec3 = [0, 0, 0];
  for (const f of fk.fingers.values()) {
    c[0] += f.pointsMm.tip[0];
    c[1] += f.pointsMm.tip[1];
    c[2] += f.pointsMm.tip[2];
  }
  const n = Math.max(1, fk.fingers.size);
  return { kind: 'sphere', centerMm: [c[0] / n, c[1] / n, c[2] / n], radiusMm: TEST_OBJECT_RADIUS_MM };
}

export class LayoutDraftController {
  private base: HandProfile;
  private draftProfile: HandProfile;
  private sourcePresets: PosePreset[];
  private preview: PoseTargets = {};
  /** Unclamped requested preview angles: `preview` is always derived from this, so widening limits restores them. */
  private sourcePreview: PoseTargets = {};
  private previewPresetId = '';
  private objectOn = false;
  private objectDefault: TestObject;
  private readonly snaps: SnapshotRecord[] = [];
  private nextSnapId = 1;
  private rev = 0;

  constructor(base: HandProfile) {
    this.base = cloneProfile(base);
    this.draftProfile = cloneProfile(base);
    this.sourcePresets = deepCopy(base.presets);
    this.objectDefault = defaultTestObject(this.base);
    this.resetPreview();
  }

  // ---- read access (callers must not mutate) -----------------------------------------------------

  get draft(): HandProfile {
    return this.draftProfile;
  }
  get baseProfile(): HandProfile {
    return this.base;
  }
  get revision(): number {
    return this.rev;
  }
  getPreviewPose(): PoseTargets {
    return deepCopy(this.preview);
  }
  getPreviewPresetId(): string {
    return this.previewPresetId;
  }
  isTestObjectEnabled(): boolean {
    return this.objectOn;
  }
  /** The enabled test object (fixed while editing), or null. */
  getTestObject(): TestObject | null {
    return this.objectOn ? this.objectDefault : null;
  }
  getDefaultTestObject(): TestObject {
    return this.objectDefault;
  }
  getInterference(): InterferenceResult {
    return checkModuleInterference(this.draftProfile);
  }
  listSnapshots(): SnapshotInfo[] {
    return this.snaps.map((s) => ({ id: s.id, name: s.name }));
  }
  /** Snapshots in the shape the worker's `compare` task expects (deep clones). */
  getCompareSnapshots(): LayoutSnapshot[] {
    return this.snaps.map((s) => ({
      name: s.name,
      profile: cloneProfile(s.profile),
      ...(s.testObject ? { testObject: s.testObject } : {}),
    }));
  }

  private touch(): void {
    this.rev++;
  }

  private finger(nodeId: number) {
    return this.draftProfile.fingers.find((f) => f.nodeId === nodeId);
  }

  // ---- edits -----------------------------------------------------------------------------------

  setBasePoseOffset(nodeId: number, axis: 0 | 1 | 2, mm: number): EditResult {
    const f = this.finger(nodeId);
    if (!f) return fail(`unknown nodeId ${nodeId}`);
    if (!finite(mm)) return fail('offset must be a finite number');
    f.basePose.offsetMm[axis] = mm;
    this.touch();
    return OK;
  }

  setBasePoseRpy(nodeId: number, axis: 0 | 1 | 2, deg: number): EditResult {
    const f = this.finger(nodeId);
    if (!f) return fail(`unknown nodeId ${nodeId}`);
    if (!finite(deg)) return fail('angle must be a finite number');
    f.basePose.rpyDeg[axis] = deg;
    this.touch();
    return OK;
  }

  /**
   * Edits one joint range. Rejects dip, non-finite values, minDeg >= maxDeg and ranges outside the schema bounds
   * (sg90 -180..180, mcp/pip 0..115). On success the preview pose and the draft presets are re-clamped.
   */
  setJointLimits(nodeId: number, joint: string, minDeg: number, maxDeg: number): EditResult {
    const f = this.finger(nodeId);
    if (!f) return fail(`unknown nodeId ${nodeId}`);
    if (!(EDITABLE_JOINTS as readonly string[]).includes(joint)) {
      return fail(`joint '${joint}' is not editable (DIP is coupled through the four-bar linkage)`);
    }
    if (!finite(minDeg) || !finite(maxDeg)) return fail('limits must be finite numbers');
    if (!(minDeg < maxDeg)) return fail('minDeg must be < maxDeg');
    const [lo, hi] = joint === 'sg90' ? [-180, 180] : [FLEX_MIN_DEG, FLEX_MAX_DEG];
    if (minDeg < lo || maxDeg > hi) return fail(`${joint} range must lie within ${lo}..${hi} deg`);
    const j = f.joints[joint as EditableJoint];
    j.minDeg = minDeg;
    j.maxDeg = maxDeg;
    this.reclamp();
    this.touch();
    return OK;
  }

  setPalmDimension(axis: 0 | 1 | 2, mm: number): EditResult {
    if (!finite(mm) || !(mm > 0)) return fail('palm dimension must be a finite number > 0');
    this.draftProfile.palm.fallbackDimensionsMm[axis] = mm;
    this.touch();
    return OK;
  }

  setModuleClearance(mm: number): EditResult {
    if (!finite(mm) || mm < 0) return fail('clearance must be a finite number >= 0');
    this.draftProfile.moduleClearanceMm = mm;
    this.touch();
    return OK;
  }

  // ---- clamping ----------------------------------------------------------------------------------

  /**
   * Preview pose and draft presets are both re-derived from their unclamped sources (non-destructive). Rebuilt strictly
   * over the current draft fingers, so a snapshot with a different finger set cannot crash or leave stale node ids.
   */
  private reclamp(): void {
    const nextSource: PoseTargets = {};
    const nextPreview: PoseTargets = {};
    for (const f of this.draftProfile.fingers) {
      const raw = this.sourcePreview[f.nodeId] ?? this.preview[f.nodeId] ?? { sg90: 0, mcp: 0, pip: 0 };
      nextSource[f.nodeId] = { ...raw };
      nextPreview[f.nodeId] = clampAngles(f, raw);
    }
    this.sourcePreview = nextSource;
    this.preview = nextPreview;
    this.draftProfile.presets = this.sourcePresets.map((p) => ({
      id: p.id,
      name: p.name,
      targets: this.clampTargets(p.targets),
    }));
  }

  private clampTargets(targets: PoseTargets): PoseTargets {
    const out: PoseTargets = {};
    for (const [k, t] of Object.entries(targets)) {
      const f = this.finger(Number(k));
      if (f) out[f.nodeId] = clampAngles(f, t);
    }
    return out;
  }


  // ---- preview pose (never sent to hardware) -----------------------------------------------------

  private resetPreview(): void {
    this.preview = {};
    this.sourcePreview = {};
    for (const f of this.draftProfile.fingers) {
      this.sourcePreview[f.nodeId] = { sg90: 0, mcp: 0, pip: 0 };
      this.preview[f.nodeId] = clampAngles(f, { sg90: 0, mcp: 0, pip: 0 });
    }
    const first = this.draftProfile.presets[0];
    this.previewPresetId = first ? first.id : '';
  }

  setPreviewAngle(nodeId: number, joint: EditableJoint, deg: number): EditResult {
    const f = this.finger(nodeId);
    if (!f) return fail(`unknown nodeId ${nodeId}`);
    if (!(EDITABLE_JOINTS as readonly string[]).includes(joint)) return fail(`unknown joint '${joint}'`);
    if (!finite(deg)) return fail('angle must be a finite number');
    const cur = this.sourcePreview[nodeId] ?? this.preview[nodeId] ?? { sg90: 0, mcp: 0, pip: 0 };
    this.sourcePreview[nodeId] = { ...cur, [joint]: deg };
    this.preview[nodeId] = clampAngles(f, this.sourcePreview[nodeId]);
    this.touch();
    return OK;
  }

  selectPreviewPreset(id: string): EditResult {
    const p = this.draftProfile.presets.find((x) => x.id === id);
    if (!p) return fail(`unknown preset '${id}'`);
    this.previewPresetId = id;
    const sp = this.sourcePresets.find((x) => x.id === id) ?? p; // unclamped targets keep widening non-destructive
    for (const [k, t] of Object.entries(sp.targets)) {
      const f = this.finger(Number(k));
      if (!f) continue;
      this.sourcePreview[f.nodeId] = { ...t };
      this.preview[f.nodeId] = clampAngles(f, t);
    }
    this.touch();
    return OK;
  }

  setTestObjectEnabled(on: boolean): void {
    this.objectOn = on;
    this.touch();
  }

  // ---- lifecycle -----------------------------------------------------------------------------------

  /** Replaces base and draft with a new profile (snapshots are kept). */
  loadBase(profile: HandProfile): void {
    this.base = cloneProfile(profile);
    this.draftProfile = cloneProfile(profile);
    this.sourcePresets = deepCopy(profile.presets);
    this.objectDefault = defaultTestObject(this.base);
    this.resetPreview();
    this.touch();
  }

  /** Restores the loaded base profile. Snapshots are kept. */
  resetDraft(): void {
    this.loadBase(this.base);
  }

  // ---- snapshots -----------------------------------------------------------------------------------

  saveSnapshot(name: string): EditResult {
    const n = typeof name === 'string' ? name.trim() : '';
    if (n.length === 0) return fail('snapshot name must not be empty');
    if (n.length > MAX_SNAPSHOT_NAME) return fail(`snapshot name must be at most ${MAX_SNAPSHOT_NAME} characters`);
    if (this.snaps.some((s) => s.name === n)) return fail(`a snapshot named '${n}' already exists`);
    if (this.snaps.length >= MAX_SNAPSHOTS) return fail(`at most ${MAX_SNAPSHOTS} snapshots`);
    this.snaps.push({
      id: this.nextSnapId++,
      name: n,
      profile: cloneProfile(this.draftProfile),
      sourcePresets: deepCopy(this.sourcePresets),
      ...(this.objectOn ? { testObject: this.objectDefault } : {}),
    });
    return OK;
  }

  deleteSnapshot(id: number): boolean {
    const i = this.snaps.findIndex((s) => s.id === id);
    if (i < 0) return false;
    this.snaps.splice(i, 1);
    return true;
  }

  loadSnapshotToDraft(id: number): EditResult {
    const s = this.snaps.find((x) => x.id === id);
    if (!s) return fail(`unknown snapshot ${id}`);
    this.draftProfile = cloneProfile(s.profile);
    this.sourcePresets = deepCopy(s.sourcePresets);
    this.objectDefault = defaultTestObject(this.draftProfile);
    this.reclamp();
    if (!this.draftProfile.presets.some((p) => p.id === this.previewPresetId)) {
      this.previewPresetId = this.draftProfile.presets[0]?.id ?? '';
    }
    this.touch();
    return OK;
  }

  // ---- export --------------------------------------------------------------------------------------

  /** Validates the draft with parseHandProfile before producing formatted JSON. */
  exportProfileJson(): ExportResult {
    try {
      const parsed = parseHandProfile(deepCopy(this.draftProfile));
      return { ok: true, json: JSON.stringify(parsed, null, 2), filename: `${parsed.id}_draft.json` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

