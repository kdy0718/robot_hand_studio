// Visual-only smoothing of discrete telemetry samples for ~60 FPS rendering.
// Never feeds back into NodeStore / raw telemetry logs; it owns its own display state.
// Sample cadence is variable (dtMs is measured, never assumed 10 Hz).

import type { JointAngles } from './kinematics';

export type SmoothingMode = 'critical' | 'exponential';

export interface InterpolatorOptions {
  /** Smoothing time constant in ms (default 80). Smaller = snappier. */
  timeConstantMs?: number;
  /** 'critical' = critically damped second order (default); 'exponential' = first-order low-pass. */
  mode?: SmoothingMode;
}

interface AxisState {
  value: number;
  velocity: number;
  target: number;
}

interface NodeSmoothing {
  sg90: AxisState;
  mcp: AxisState;
  pip: AxisState;
  lastSampleMs: number | null;
  sampleIntervalMs: number | null;
}

const AXES = ['sg90', 'mcp', 'pip'] as const;
const DEFAULT_TIME_CONSTANT_MS = 80;
const SETTLE_EPS_DEG = 1e-3;

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export class VisualInterpolator {
  private timeConstantMs: number;
  private mode: SmoothingMode;
  private readonly nodes = new Map<number, NodeSmoothing>();

  constructor(options: InterpolatorOptions = {}) {
    this.timeConstantMs = DEFAULT_TIME_CONSTANT_MS;
    this.mode = options.mode ?? 'critical';
    this.setTimeConstantMs(options.timeConstantMs ?? DEFAULT_TIME_CONSTANT_MS);
  }

  setTimeConstantMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.timeConstantMs = ms;
  }

  getTimeConstantMs(): number {
    return this.timeConstantMs;
  }

  setMode(mode: SmoothingMode): void {
    this.mode = mode;
  }

  /** Jump immediately to `angles` with zero velocity (use on initial connect). */
  snapTo(nodeId: number, angles: Partial<JointAngles>): void {
    const n = this.ensure(nodeId);
    for (const k of AXES) {
      const v = finiteOr(angles[k], n[k].value);
      n[k].value = v;
      n[k].target = v;
      n[k].velocity = 0;
    }
  }

  /**
   * Record the latest actual angles for a node. `nowMs` (optional, any monotonic clock) is used only
   * to measure the real sample interval for diagnostics; smoothing itself is driven by step(dtMs).
   * The first sample for an unseen node snaps (no sweep from 0).
   */
  pushSample(nodeId: number, angles: Partial<JointAngles>, nowMs?: number): void {
    const isNew = !this.nodes.has(nodeId);
    if (isNew) {
      this.snapTo(nodeId, angles);
    }
    const n = this.ensure(nodeId);
    for (const k of AXES) n[k].target = finiteOr(angles[k], n[k].target);
    if (typeof nowMs === 'number' && Number.isFinite(nowMs)) {
      if (n.lastSampleMs !== null && nowMs > n.lastSampleMs) {
        const dt = nowMs - n.lastSampleMs;
        n.sampleIntervalMs = n.sampleIntervalMs === null ? dt : n.sampleIntervalMs * 0.8 + dt * 0.2;
      }
      n.lastSampleMs = nowMs;
    }
  }

  /** Advance all nodes by the frame delta (ms). Non-finite or non-positive dt is ignored. */
  step(dtMs: number): void {
    if (!Number.isFinite(dtMs) || dtMs <= 0) return;
    const tau = this.timeConstantMs;
    for (const n of this.nodes.values()) {
      for (const k of AXES) this.stepAxis(n[k], dtMs, tau);
    }
  }

  private stepAxis(s: AxisState, dtMs: number, tauMs: number): void {
    const d = s.value - s.target;
    if (this.mode === 'exponential') {
      const alpha = 1 - Math.exp(-dtMs / tauMs);
      s.value = s.target + d * (1 - alpha);
      s.velocity = 0;
      return;
    }
    // Closed-form critically damped step (unconditionally stable for any dt).
    const w = 1 / tauMs; // 1/ms
    const e = Math.exp(-w * dtMs);
    const tmp = s.velocity + w * d;
    s.value = s.target + (d + tmp * dtMs) * e;
    s.velocity = (s.velocity - w * tmp * dtMs) * e;
  }

  getAngles(nodeId: number): JointAngles | undefined {
    const n = this.nodes.get(nodeId);
    return n ? { sg90: n.sg90.value, mcp: n.mcp.value, pip: n.pip.value } : undefined;
  }

  getTarget(nodeId: number): JointAngles | undefined {
    const n = this.nodes.get(nodeId);
    return n ? { sg90: n.sg90.target, mcp: n.mcp.target, pip: n.pip.target } : undefined;
  }

  /** Smoothed angles for every tracked node. */
  getAll(): Map<number, JointAngles> {
    const out = new Map<number, JointAngles>();
    for (const id of this.nodes.keys()) out.set(id, this.getAngles(id) as JointAngles);
    return out;
  }

  /** Smoothed measured interval between samples for a node (ms), if known. */
  getSampleIntervalMs(nodeId: number): number | null {
    return this.nodes.get(nodeId)?.sampleIntervalMs ?? null;
  }

  has(nodeId: number): boolean {
    return this.nodes.has(nodeId);
  }

  remove(nodeId: number): void {
    this.nodes.delete(nodeId);
  }

  clear(): void {
    this.nodes.clear();
  }

  /** True when every node is within `epsDeg` of its target with negligible velocity. */
  isSettled(epsDeg: number = SETTLE_EPS_DEG): boolean {
    for (const n of this.nodes.values()) {
      for (const k of AXES) {
        // velocity is deg/ms; scaling by the time constant (ms) gives degrees, comparable with epsDeg.
        if (
          Math.abs(n[k].value - n[k].target) > epsDeg ||
          Math.abs(n[k].velocity) * this.timeConstantMs > epsDeg
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private ensure(nodeId: number): NodeSmoothing {
    let n = this.nodes.get(nodeId);
    if (!n) {
      const mk = (): AxisState => ({ value: 0, velocity: 0, target: 0 });
      n = { sg90: mk(), mcp: mk(), pip: mk(), lastSampleMs: null, sampleIntervalMs: null };
      this.nodes.set(nodeId, n);
    }
    return n;
  }
}
