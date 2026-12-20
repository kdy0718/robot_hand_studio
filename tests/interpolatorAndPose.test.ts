import { describe, expect, it } from 'vitest';
import { VisualInterpolator } from '../src/core/interpolator';
import { PoseEngine, PoseValidationError } from '../src/core/poseEngine';
import type { PoseTargets } from '../src/core/profileSchema';
import { loadProfileFile } from './helpers';

const TARGET = { sg90: 10, mcp: 80, pip: 60 };

function runFor(interp: VisualInterpolator, totalMs: number, dtMs: number): void {
  for (let t = 0; t < totalMs; t += dtMs) interp.step(dtMs);
}

describe('VisualInterpolator', () => {
  it('snapTo jumps immediately with no residual motion', () => {
    const interp = new VisualInterpolator();
    interp.snapTo(1, { sg90: 5, mcp: 40, pip: 30 });
    expect(interp.getAngles(1)).toEqual({ sg90: 5, mcp: 40, pip: 30 });
    interp.step(16);
    expect(interp.getAngles(1)).toEqual({ sg90: 5, mcp: 40, pip: 30 });
    expect(interp.isSettled()).toBe(true);
  });

  it('first sample for an unseen node snaps instead of sweeping from zero', () => {
    const interp = new VisualInterpolator();
    interp.pushSample(2, TARGET, 0);
    expect(interp.getAngles(2)).toEqual(TARGET);
  });

  it('converges toward the latest sample and never overshoots (critically damped)', () => {
    const interp = new VisualInterpolator({ timeConstantMs: 80 });
    interp.snapTo(1, { sg90: 0, mcp: 0, pip: 0 });
    interp.pushSample(1, TARGET, 0);
    let prev = 0;
    for (let i = 0; i < 120; i++) {
      interp.step(1000 / 60);
      const v = interp.getAngles(1)!.mcp;
      expect(v).toBeGreaterThanOrEqual(prev - 1e-9);
      expect(v).toBeLessThanOrEqual(TARGET.mcp + 1e-9);
      prev = v;
    }
    expect(prev).toBeCloseTo(TARGET.mcp, 1);
  });

  it('converges to the same final value with variable dt (no hardcoded cadence)', () => {
    const patterns: number[][] = [[16.667], [5, 40, 12, 33], [100], [1], [7, 7, 120, 3]];
    for (const pattern of patterns) {
      const interp = new VisualInterpolator({ timeConstantMs: 60 });
      interp.snapTo(1, { sg90: 0, mcp: 0, pip: 0 });
      interp.pushSample(1, TARGET, 0);
      let elapsed = 0;
      let i = 0;
      while (elapsed < 1500) {
        const dt = pattern[i++ % pattern.length];
        interp.step(dt);
        elapsed += dt;
      }
      const a = interp.getAngles(1)!;
      expect(a.mcp).toBeCloseTo(TARGET.mcp, 2);
      expect(a.pip).toBeCloseTo(TARGET.pip, 2);
      expect(a.sg90).toBeCloseTo(TARGET.sg90, 2);
    }
  });

  it('is frame-rate independent: one big step equals many small steps (closed form)', () => {
    const make = () => {
      const i = new VisualInterpolator({ timeConstantMs: 90 });
      i.snapTo(1, { sg90: 0, mcp: 0, pip: 0 });
      i.pushSample(1, TARGET, 0);
      return i;
    };
    const a = make();
    const b = make();
    a.step(200);
    runFor(b, 200, 1);
    expect(a.getAngles(1)!.mcp).toBeCloseTo(b.getAngles(1)!.mcp, 6);
  });

  it('a smaller time constant converges faster', () => {
    const fast = new VisualInterpolator({ timeConstantMs: 30 });
    const slow = new VisualInterpolator({ timeConstantMs: 200 });
    for (const i of [fast, slow]) {
      i.snapTo(1, { sg90: 0, mcp: 0, pip: 0 });
      i.pushSample(1, TARGET, 0);
      runFor(i, 100, 10);
    }
    expect(fast.getAngles(1)!.mcp).toBeGreaterThan(slow.getAngles(1)!.mcp);
  });

  it('supports first-order exponential mode', () => {
    const interp = new VisualInterpolator({ timeConstantMs: 50, mode: 'exponential' });
    interp.snapTo(1, { sg90: 0, mcp: 0, pip: 0 });
    interp.pushSample(1, TARGET, 0);
    interp.step(50);
    expect(interp.getAngles(1)!.mcp).toBeCloseTo(TARGET.mcp * (1 - Math.exp(-1)), 6);
  });

  it('is stable for huge, zero, negative and non-finite dt', () => {
    const interp = new VisualInterpolator();
    interp.snapTo(1, { sg90: 0, mcp: 0, pip: 0 });
    interp.pushSample(1, TARGET, 0);
    interp.step(0);
    interp.step(-5);
    interp.step(NaN);
    expect(interp.getAngles(1)).toEqual({ sg90: 0, mcp: 0, pip: 0 });
    interp.step(1e9);
    expect(interp.getAngles(1)!.mcp).toBeCloseTo(TARGET.mcp, 6);
  });

  it('ignores non-finite samples and tracks nodes independently', () => {
    const interp = new VisualInterpolator();
    interp.snapTo(1, { sg90: 1, mcp: 2, pip: 3 });
    interp.pushSample(1, { sg90: NaN, mcp: 50 }, 0);
    expect(interp.getTarget(1)).toEqual({ sg90: 1, mcp: 50, pip: 3 });
    interp.snapTo(4, { sg90: 0, mcp: 9, pip: 9 });
    expect([...interp.getAll().keys()].sort()).toEqual(['1', '4'].map(Number));
    interp.remove(4);
    expect(interp.has(4)).toBe(false);
  });

  it('measures the real sample interval instead of assuming 10 Hz', () => {
    const interp = new VisualInterpolator();
    interp.pushSample(1, TARGET, 1000);
    interp.pushSample(1, TARGET, 1037);
    expect(interp.getSampleIntervalMs(1)).toBe(37);
    interp.pushSample(1, TARGET, 1037 + 213);
    expect(interp.getSampleIntervalMs(1)).toBeCloseTo(37 * 0.8 + 213 * 0.2, 6);
  });
});

function maxJointDelta(a: PoseTargets, b: PoseTargets): number {
  let m = 0;
  for (const k of Object.keys(a)) {
    const x = a[Number(k)];
    const y = b[Number(k)];
    m = Math.max(m, Math.abs(x.sg90 - y.sg90), Math.abs(x.mcp - y.mcp), Math.abs(x.pip - y.pip));
  }
  return m;
}

describe('PoseEngine', () => {
  const engine = () => new PoseEngine(loadProfileFile('3f_human'), { maxDegPerSec: 100 });

  it('lists and resolves profile presets', () => {
    const e = engine();
    expect(e.listPresets().map((p) => p.id)).toEqual(['open', 'pinch', 'tripod', 'power_grip']);
    expect(e.getPreset('pinch')![1]).toEqual({ sg90: 40, mcp: 35, pip: 30 });
    expect(e.getPreset('nope')).toBeUndefined();
    expect(e.startPreset('nope')).toBe(false);
  });

  it('interpolates to a preset without exceeding maxDegPerSec on any joint', () => {
    const e = engine();
    const goal = e.getPreset('power_grip')!;
    expect(e.startPreset('power_grip')).toBe(true);
    let prev = e.getCurrent();
    let t = 0;
    while (e.isActive() && t < 10_000) {
      const dt = [10, 16, 33, 7][t % 4];
      const next = e.step(dt);
      expect(maxJointDelta(prev, next)).toBeLessThanOrEqual(100 * (dt / 1000) + 1e-9);
      prev = next;
      t += dt;
    }
    expect(e.isActive()).toBe(false);
    expect(e.getCurrent()).toEqual(goal);
    // Largest delta is 85 deg at 100 deg/s -> about 850 ms.
    expect(t).toBeGreaterThan(800);
    expect(t).toBeLessThan(950);
  });

  it('honours a per-move rate override and returns early for a no-op move', () => {
    const e = engine();
    e.startPreset('power_grip', { maxDegPerSec: 10 });
    const after = e.step(1000);
    expect(maxJointDelta(e.getPreset('open')!, after)).toBeCloseTo(10, 6);
    const idle = engine();
    expect(idle.startPreset('open')).toBe(true);
    expect(idle.isActive()).toBe(false);
  });

  it('clamps targets: mcp/pip to 0..115, sg90 to the profile range, non-finite to 0', () => {
    const e = engine();
    e.setCurrent({ 2: { sg90: 999, mcp: 500, pip: -40 }, 3: { sg90: NaN, mcp: Infinity, pip: 20 } });
    expect(e.getCurrent()[2]).toEqual({ sg90: 20, mcp: 115, pip: 0 });
    expect(e.getCurrent()[3]).toEqual({ sg90: 0, mcp: 0, pip: 20 });
    e.startTarget({ 2: { sg90: 0, mcp: 300, pip: 300 } });
    for (let i = 0; i < 400; i++) e.step(20);
    expect(e.getCurrent()[2]).toEqual({ sg90: 0, mcp: 115, pip: 115 });
  });

  it('abort() halts immediately, clears the trajectory and holds the pose', () => {
    const e = engine();
    e.startPreset('power_grip');
    const mid = e.step(300);
    e.abort();
    expect(e.isActive()).toBe(false);
    expect(e.step(500)).toEqual(mid);
    expect(e.startPreset('open')).toBe(true);
  });

  it('emergencyStop() halts immediately, clears remaining steps and blocks new playback until cleared', () => {
    const e = engine();
    e.startPreset('power_grip');
    const mid = e.step(300);
    expect(mid[2].mcp).toBeGreaterThan(0);
    e.emergencyStop();
    expect(e.isActive()).toBe(false);
    expect(e.isEmergencyStopped()).toBe(true);
    expect(e.step(1000)).toEqual(mid);
    expect(e.startPreset('open')).toBe(false);
    expect(e.startTarget({ 2: { sg90: 0, mcp: 10, pip: 10 } })).toBe(false);
    e.setCurrent({ 2: { sg90: 0, mcp: 99, pip: 99 } });
    expect(e.getCurrent()).toEqual(mid);
    e.clearEmergencyStop();
    expect(e.startPreset('open')).toBe(true);
    expect(e.isActive()).toBe(true);
  });

  it('round-trips custom pose JSON', () => {
    const e = engine();
    const pose: PoseTargets = {
      1: { sg90: 12.5, mcp: 33.25, pip: 44 },
      2: { sg90: -5, mcp: 60, pip: 70 },
      3: { sg90: 0, mcp: 115, pip: 0 },
    };
    const text = e.exportPoseJson('my pose', pose);
    expect(JSON.parse(text).format).toBe('robot_hand_studio.pose');
    const back = e.importPoseJson(text);
    expect(back.name).toBe('my pose');
    expect(back.targets).toEqual(pose);
    e.setCustom(back.name, back.targets);
    expect(e.listCustom()).toEqual(['my pose']);
    expect(e.getCustom('my pose')).toEqual(pose);
  });

  it('import clamps finite out-of-range values and strictly rejects invalid documents', () => {
    const e = engine();
    const doc = (targets: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ format: 'robot_hand_studio.pose', version: 1, name: 'x', targets, ...extra });
    expect(e.importPoseJson(doc({ 2: { sg90: 0, mcp: 400, pip: -9 } })).targets[2]).toEqual({ sg90: 0, mcp: 115, pip: 0 });
    expect(() => e.importPoseJson('{bad')).toThrow(PoseValidationError);
    expect(() => e.importPoseJson('[]')).toThrow(/object/);
    expect(() => e.importPoseJson(doc({}, { format: 'other' }))).toThrow(/format/);
    expect(() => e.importPoseJson(doc({}, { version: 2 }))).toThrow(/version/);
    expect(() => e.importPoseJson(doc({}, { name: '' }))).toThrow(/name/);
    expect(() => e.importPoseJson(doc({ 2: { sg90: 0, mcp: 'a', pip: 0 } }))).toThrow(/finite/);
    expect(() => e.importPoseJson(doc({ 2: { sg90: 0, mcp: null, pip: 0 } }))).toThrow(/finite/);
    expect(() => e.importPoseJson(doc({ 2: { sg90: 0, mcp: 1 } }))).toThrow(/pip/);
    expect(() => e.importPoseJson(doc({ 9: { sg90: 0, mcp: 0, pip: 0 } }))).toThrow(/nodeId/);
    expect(() => e.importPoseJson(doc({ 4: { sg90: 0, mcp: 0, pip: 0 } }))).toThrow(/unknown nodeId/);
    expect(() => e.importPoseJson(doc(null))).toThrow(/targets/);
  });
});

describe('remediation: interpolator settling and pose engine', () => {
  it('isSettled() scales velocity (deg/ms) by the time constant before comparing with epsDeg', () => {
    const interp = new VisualInterpolator({ timeConstantMs: 80 });
    interp.snapTo(1, { sg90: 0, mcp: 0, pip: 0 });
    interp.pushSample(1, { sg90: 0, mcp: 100, pip: 0 }, 0);
    interp.step(16); // builds velocity (about 0.2 deg/ms on mcp)
    const now = interp.getAngles(1)!;
    interp.pushSample(1, now, 16); // target == value, so only the residual velocity remains
    // |value - target| = 0 <= 1 and |velocity| <= 1, but |velocity| * tau (about 16 deg) > 1: not settled.
    expect(interp.isSettled(1)).toBe(false);
    for (let i = 0; i < 400; i++) interp.step(16);
    expect(interp.isSettled()).toBe(true);
  });

  it('a PoseEngine without a profile interpolates new nodes from 0 at maxDegPerSec (no teleport)', () => {
    const e = new PoseEngine(undefined, { maxDegPerSec: 100 });
    expect(e.startTarget({ 1: { sg90: 0, mcp: 50, pip: 0 } })).toBe(true);
    const first = e.step(100); // 100 deg/s * 0.1 s = 10 deg
    expect(first[1].mcp).toBeCloseTo(10, 6);
    expect(e.isActive()).toBe(true);
    for (let i = 0; i < 20; i++) e.step(100);
    expect(e.getCurrent()[1]).toEqual({ sg90: 0, mcp: 50, pip: 0 });
    expect(e.isActive()).toBe(false);
  });

  it('startTarget starts every destination node from an explicit start pose', () => {
    const e = new PoseEngine(loadProfileFile('3f_human'), { maxDegPerSec: 100 });
    e.startTarget({ 2: { sg90: 0, mcp: 40, pip: 0 }, 3: { sg90: 0, mcp: 20, pip: 0 } });
    const s = e.step(100);
    expect(s[2].mcp).toBeCloseTo(10, 6);
    expect(s[3].mcp).toBeCloseTo(5, 6); // synchronised: node 3 moves proportionally, not instantly
  });

  it('importPoseJson rejects non-canonical node keys such as "01" and " 1"', () => {
    const e = new PoseEngine(loadProfileFile('3f_human'));
    const doc = (key: string) =>
      JSON.stringify({ format: 'robot_hand_studio.pose', version: 1, name: 'x', targets: { [key]: { sg90: 0, mcp: 0, pip: 0 } } });
    expect(() => e.importPoseJson(doc('01'))).toThrow(/canonical/);
    expect(() => e.importPoseJson(doc(' 1'))).toThrow(/canonical/);
    expect(() => e.importPoseJson(doc('1.0'))).toThrow(/canonical/);
    expect(e.importPoseJson(doc('1')).targets[1]).toEqual({ sg90: 0, mcp: 0, pip: 0 });
  });
});

