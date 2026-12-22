// Stage 3 UI logic tests (Node only: no DOM). Pure controllers + the HardwareSession facade over the mock hub.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalysisCancelledError } from '../src/analysis/graspWorkerClient';
import type { GraspTask, GraspTaskResult } from '../src/analysis/graspTasks';
import { ArbiterError, CommandArbiter } from '../src/protocol/arbiter';
import { clampAngles } from '../src/core/kinematics';
import { cloneProfile, parseHandProfile } from '../src/core/profileSchema';
import { PoseEngine } from '../src/core/poseEngine';
import { MockHandTransport } from '../src/transport/mockHand';
import { LayoutAnalysisScheduler, type AnalysisRunner } from '../src/ui/layoutAnalysis';
import { LayoutDraftController, defaultTestObject } from '../src/ui/layoutLabController';
import { HardwareSession } from '../src/ui/hardwareSession';
import { PoseStreamer } from '../src/ui/poseStreamer';
import { describeStopResult, runArbiterAction } from '../src/ui/safeAction';
import { canEditRaw, computeGates, flagBadges, nodePill, shouldEscapeTriggerEstop } from '../src/ui/uiGating';
import { loadProfileFile } from './helpers';

// Some E-STOP paths wait for the arbiter's 2 s host STOP timeout (the un-stepped mock never ACKs); keep headroom.
vi.setConfig({ testTimeout: 20000 });

describe('runArbiterAction (safe arbiter call helper)', () => {
  async function observeRig() {
    const t = new MockHandTransport({ autoStep: false });
    const arb = new CommandArbiter(t);
    await t.connect();
    arb.setControlAuthority('observe_only');
    return { t, arb };
  }

  it('catches a SYNCHRONOUS ArbiterError(OBSERVE_ONLY) without throwing', async () => {
    const { arb } = await observeRig();
    // A direct call really does throw synchronously (the hazard the helper exists for).
    expect(() => arb.pos(1, 0, 0, 0)).toThrow(ArbiterError);
    const r = await runArbiterAction(() => arb.pos(1, 0, 0, 0));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('OBSERVE_ONLY');
    const r2 = await runArbiterAction(() => arb.setMode(1, 'PID'));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('OBSERVE_ONLY');
  });

  it('catches an ASYNCHRONOUS rejection without an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const r = await runArbiterAction(() => Promise.reject(new ArbiterError('NOT_CONNECTED', 'nope')));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('NOT_CONNECTED');
    const plain = await runArbiterAction(async () => {
      throw new Error('boom');
    });
    expect(plain.ok).toBe(false);
    await new Promise((res) => setTimeout(res, 5));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('returns the value and invokes fn before its first await (E-STOP stays same-tick)', async () => {
    let ran = false;
    const p = runArbiterAction(() => {
      ran = true;
      return 5;
    });
    expect(ran).toBe(true);
    expect(await p).toEqual({ ok: true, value: 5 });
  });

  it("emergencyStop() succeeds in 'observe_only' and writes STOP synchronously", async () => {
    const { t, arb } = await observeRig();
    const p = runArbiterAction(() => arb.emergencyStop('ALL'));
    expect(t.hostLines).toContain('STOP');
    const r = await p;
    expect(r.ok).toBe(true);
    if (r.ok) {
      const rep = describeStopResult(r.value);
      expect(rep.confirmed).toBe(r.value.confirmed);
      if (!r.value.confirmed) expect(rep.text).toMatch(/NOT CONFIRMED/);
    }
  });
});

describe('gating (authority / arm state)', () => {
  const base = { connected: true, authority: 'local', arm: 'ARMED', estopped: false } as const;

  it('E-STOP is enabled in every combination', () => {
    for (const connected of [true, false])
      for (const authority of ['local', 'observe_only'] as const)
        for (const arm of ['ARMED', 'DISARMED'] as const)
          for (const estopped of [true, false]) {
            expect(computeGates({ connected, authority, arm, estopped }).estop).toBe(true);
          }
  });

  it('enables motion only when connected + local + ARMED + not latched', () => {
    const g = computeGates(base);
    expect(g.canMove && g.canSetMotionMode && g.canIdle && g.canDisarm).toBe(true);
    expect(g.canArm).toBe(false);
    expect(computeGates({ ...base, arm: 'DISARMED' })).toMatchObject({ canMove: false, canSetMotionMode: false, canIdle: true, canArm: true });
    expect(computeGates({ ...base, connected: false })).toMatchObject({ canMove: false, canIdle: false, canArm: false });
    expect(computeGates({ ...base, estopped: true })).toMatchObject({ canMove: false });
  });

  it('observe_only disables motion, mode, IDLE and ARM; only E-STOP remains', () => {
    const g = computeGates({ ...base, authority: 'observe_only' });
    expect(g).toMatchObject({ canMove: false, canSetMotionMode: false, canIdle: false, canArm: false, canDisarm: false, observeOnly: true, estop: true });
  });

  it('RAW inputs need RAW mode on top of live motion', () => {
    const g = computeGates(base);
    expect(canEditRaw(g, 'RAW')).toBe(true);
    expect(canEditRaw(g, 'PID')).toBe(false);
    expect(canEditRaw(computeGates({ ...base, arm: 'DISARMED' }), 'RAW')).toBe(false);
  });

  it('Escape fires except in text-like fields, selects and contenteditable', () => {
    expect(shouldEscapeTriggerEstop(null)).toBe(true);
    expect(shouldEscapeTriggerEstop({ tagName: 'DIV' })).toBe(true);
    expect(shouldEscapeTriggerEstop({ tagName: 'INPUT', type: 'range' })).toBe(true);
    expect(shouldEscapeTriggerEstop({ tagName: 'INPUT', type: 'number' })).toBe(false);
    expect(shouldEscapeTriggerEstop({ tagName: 'INPUT', type: 'text' })).toBe(false);
    expect(shouldEscapeTriggerEstop({ tagName: 'SELECT' })).toBe(false);
    expect(shouldEscapeTriggerEstop({ tagName: 'TEXTAREA' })).toBe(false);
    expect(shouldEscapeTriggerEstop({ tagName: 'DIV', isContentEditable: true })).toBe(false);
  });

  it('builds node pills and flag badges', () => {
    const now = 10_000;
    expect(nodePill({ id: 1, label: 'F1', online: false, mode: 'IDLE', flags: 0, lastTelemMs: null }, now).state).toBe('offline');
    expect(nodePill({ id: 1, label: 'F1', online: true, mode: 'PID', flags: 0x40, lastTelemMs: now }, now).state).toBe('fault');
    expect(nodePill({ id: 1, label: 'F1', online: true, mode: 'PID', flags: 0, lastTelemMs: now - 900 }, now).stale).toBe(true);
    expect(flagBadges(0x10 | 0x80).filter((b) => b.active).map((b) => b.name)).toEqual(['STALL_A', 'CAL']);
  });
});

describe('HardwareSession facade (mock hub, single ingest, safety sequences)', () => {
  let nowMs = 0;
  const mk = (sleep?: (ms: number) => Promise<void>) => {
    const s = new HardwareSession({
      now: () => nowMs,
      sleep: sleep ?? (() => Promise.resolve()),
      mockOptions: { autoStep: false },
    });
    expect(s.configure('mock', [1, 2, 3])).toBeNull();
    return s;
  };
  const mockOf = (s: HardwareSession): MockHandTransport => (s as unknown as { transport: MockHandTransport }).transport;
  const feed = (s: HardwareSession): void => {
    const t = mockOf(s);
    nowMs += 100;
    t.step(100); // one @TELEM frame per node
  };
  const armed = async (s: HardwareSession) => {
    expect(await s.connect()).toBe(true);
    feed(s);
    expect(await s.armMotion()).toBe(true);
  };

  beforeEach(() => {
    nowMs = 1000;
  });

  it('ingests each @TELEM exactly once (arbiter owns the store write; dtMs ~100 proves no double ingest)', async () => {
    const s = mk();
    await s.connect();
    feed(s);
    feed(s);
    const n = s.store.get(1);
    expect(n?.online).toBe(true);
    expect(n?.dtMs).toBe(100); // a second ingest of the same line would give dtMs 0
  });

  it('reconnect always starts DISARMED and observe_only survives a rebuilt session', async () => {
    const s = mk();
    await armed(s);
    expect(s.arm).toBe('ARMED');
    await s.disconnect();
    expect(s.connected).toBe(false);
    expect(s.arm).toBe('DISARMED');
    await s.connect();
    expect(s.arm).toBe('DISARMED');
    await s.disconnect();
    await s.setAuthority('observe_only');
    expect(s.configure('mock', [1, 2, 3])).toBeNull();
    expect(s.authority).toBe('observe_only');
  });

  it("observe_only: motion is refused as a message (no throw) but E-STOP still reaches the hub", async () => {
    const s = mk();
    const msgs: string[] = [];
    s.subscribe((e) => e.type === 'message' && msgs.push(e.text));
    await s.connect();
    await s.setAuthority('observe_only');
    expect(await s.pos(1, 0, 10, 10)).toBe(false);
    expect(await s.armMotion()).toBe(false);
    expect(await s.idle('ALL')).toMatchObject({ sent: false, confirmed: false });
    expect(msgs.some((m) => /OBSERVE_ONLY/.test(m))).toBe(true);
    const p = s.emergencyStop();
    expect(mockOf(s).hostLines).toContain('STOP');
    await p;
  });

  it('disconnect sends STOP first with local authority, but not in observe_only', async () => {
    const a = mk();
    await a.connect();
    await a.disconnect();
    expect(mockOf(a).hostLines).toContain('STOP');
    const b = mk();
    await b.connect();
    await b.setAuthority('observe_only');
    await b.disconnect();
    expect(mockOf(b).hostLines).not.toContain('STOP');
  });

  it('PID entry seeds POS from live telemetry, waits one flush interval, then sends MODE PID', async () => {
    const waits: number[] = [];
    const s = mk(async (ms) => {
      waits.push(ms);
      mockOf(s).step(0);
    });
    await armed(s);
    expect(await s.enterPid(1)).toBe(true);
    expect(waits).toEqual([s.posFlushMs + 10]);
    expect(mockOf(s).hostLines.at(-1)).toBe('MODE 1 PID');
  });

  it('PID entry is refused without fresh telemetry; RAW entry waits and re-checks before MODE RAW', async () => {
    const s = mk();
    await s.connect();
    await s.armMotion();
    expect(await s.enterPid(1)).toBe(false); // no telemetry yet
    feed(s);
    nowMs += 5000; // telemetry now stale
    expect(await s.enterPid(1)).toBe(false);
    feed(s);
    const waits: number[] = [];
    const s2 = mk(async (ms) => {
      waits.push(ms);
    });
    await armed(s2);
    expect(await s2.enterRaw(2)).toBe(true);
    expect(waits.length).toBe(1);
    expect(mockOf(s2).hostLines.at(-1)).toBe('MODE 2 RAW');
  });

  it('an E-STOP during the flush wait aborts MODE RAW and ALL PID remaining nodes', async () => {
    let s2!: HardwareSession;
    s2 = mk(async () => {
      void s2.emergencyStop();
    });
    await armed(s2);
    expect(await s2.enterRaw(1)).toBe(false);
    expect(mockOf(s2).hostLines).not.toContain('MODE 1 RAW');
    const s3 = mk(async () => {
      void s3.emergencyStop();
    });
    await armed(s3);
    expect(await s3.allPid([1, 2, 3])).toBe(false);
    expect(mockOf(s3).hostLines.filter((l) => l.startsWith('MODE'))).toEqual([]);
  });

  it('ALL PID is per online finger (never MODE ALL PID) and skips stale fingers by name', async () => {
    const s = mk();
    await armed(s);
    expect(await s.allPid([1, 2, 3, 4])).toBe(false); // node 4 has no telemetry: skipped
    const modes = mockOf(s).hostLines.filter((l) => l.startsWith('MODE'));
    expect(modes).toEqual(['MODE 1 PID', 'MODE 2 PID', 'MODE 3 PID']);
  });

  it('IDLE / ALL IDLE during the flush wait aborts the pending MODE PID / RAW (never sent after IDLE)', async () => {
    // idle() waits through the same injected sleep, so each hook must fire only once.
    const once = (fn: () => void): (() => Promise<void>) => {
      let done = false;
      return async () => {
        if (done) return;
        done = true;
        fn();
      };
    };
    let a!: HardwareSession;
    a = mk(once(() => void a.idle(1)));
    await armed(a);
    expect(await a.enterPid(1)).toBe(false);
    expect(mockOf(a).hostLines).not.toContain('MODE 1 PID');

    let b!: HardwareSession;
    b = mk(once(() => void b.idle('ALL')));
    await armed(b);
    expect(await b.enterRaw(2)).toBe(false);
    expect(mockOf(b).hostLines).not.toContain('MODE 2 RAW');

    let c!: HardwareSession;
    c = mk(once(() => void c.idle('ALL')));
    await armed(c);
    expect(await c.allPid([1, 2, 3])).toBe(false);
    expect(mockOf(c).hostLines.filter((l) => /^MODE \d PID$/.test(l))).toEqual([]);
    expect(c.sequenceBusy).toBe(false); // the sequence slot is always released
  });

  it('blocks competing pos()/raw() and overlapping mode entries during the seed wait; aborts on stale telemetry', async () => {
    const seen = { busy: false, pos: true, raw: true, second: true };
    let s!: HardwareSession;
    s = mk(async () => {
      seen.busy = s.sequenceBusy;
      seen.pos = await s.pos(1, 0, 90, 90);
      seen.raw = await s.raw(1, 10, 10);
      seen.second = await s.enterPid(2);
    });
    await armed(s);
    expect(await s.enterPid(1)).toBe(true);
    expect(seen).toEqual({ busy: true, pos: false, raw: false, second: false });
    expect(s.sequenceBusy).toBe(false);
    expect(mockOf(s).hostLines.filter((l) => l.startsWith('MODE'))).toEqual(['MODE 1 PID']);

    const stale = mk(async () => {
      nowMs += 5000; // telemetry ages out while the seed is flushing
    });
    await armed(stale);
    expect(await stale.enterPid(1)).toBe(false);
    expect(mockOf(stale).hostLines).not.toContain('MODE 1 PID');
    expect(stale.sequenceBusy).toBe(false);
  });

  it('normal disconnect does not latch E-STOP; explicit emergencyStop() latches and reports ordered phases', async () => {
    const a = mk();
    await a.connect();
    await a.disconnect();
    expect(mockOf(a).hostLines).toContain('STOP');
    expect(a.estopped).toBe(false);

    const off = mk();
    const offPhases: string[] = [];
    off.subscribe((e) => e.type === 'estop' && offPhases.push(e.phase));
    expect(await off.emergencyStop()).toBeNull();
    expect(off.estopped).toBe(true);
    expect(offPhases).toEqual(['local']);

    const b = mk();
    const phases: string[] = [];
    b.subscribe((e) => e.type === 'estop' && phases.push(e.phase));
    await b.connect();
    const p1 = b.emergencyStop();
    const p2 = b.emergencyStop(); // overlapping STOP: only the newest attempt may publish a terminal phase
    for (let i = 0; i < 4; i++) mockOf(b).step(50);
    await Promise.all([p1, p2]);
    expect(b.estopped).toBe(true);
    expect(phases.slice(0, 2)).toEqual(['pending', 'pending']);
    const terminal = phases.slice(2);
    expect(terminal).toHaveLength(1);
    expect(['confirmed', 'unconfirmed']).toContain(terminal[0]);
  });

  it('configure() reports a synchronous setControlAuthority failure instead of throwing', async () => {
    const s = mk();
    await s.setAuthority('observe_only');
    const spy = vi.spyOn(CommandArbiter.prototype, 'setControlAuthority').mockImplementation(() => {
      throw new Error('authority boom');
    });
    try {
      let result: string | null = null;
      expect(() => {
        result = s.configure('mock', [1, 2, 3]);
      }).not.toThrow();
      expect(result).toBe('authority boom');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('LayoutDraftController (draft-only edits)', () => {
  const human = () => loadProfileFile('3f_human');

  it('edits basePose offset/rpy on the draft only; the loaded base stays untouched', () => {
    const c = new LayoutDraftController(human());
    expect(c.setBasePoseOffset(2, 1, 12.5).ok).toBe(true);
    expect(c.setBasePoseRpy(2, 2, 15).ok).toBe(true);
    const f = c.draft.fingers.find((x) => x.nodeId === 2)!;
    expect(f.basePose.offsetMm[1]).toBe(12.5);
    expect(f.basePose.rpyDeg[2]).toBe(15);
    expect(c.baseProfile.fingers.find((x) => x.nodeId === 2)!.basePose.offsetMm[1]).toBe(0);
    expect(c.setBasePoseOffset(99, 0, 1).ok).toBe(false);
    expect(c.setBasePoseOffset(2, 0, Number.NaN).ok).toBe(false);
  });

  it('edits sg90/mcp/pip limits and rejects dip, invalid and out-of-bounds ranges', () => {
    const c = new LayoutDraftController(human());
    expect(c.setJointLimits(2, 'mcp', 5, 60).ok).toBe(true);
    expect(c.draft.fingers[1].joints.mcp).toMatchObject({ minDeg: 5, maxDeg: 60 });
    expect(c.setJointLimits(2, 'dip', 0, 50).ok).toBe(false);
    expect(c.setJointLimits(2, 'pip', 30, 30).ok).toBe(false);
    expect(c.setJointLimits(2, 'pip', 40, 10).ok).toBe(false);
    expect(c.setJointLimits(2, 'mcp', -1, 60).ok).toBe(false);
    expect(c.setJointLimits(2, 'mcp', 0, 116).ok).toBe(false);
    expect(c.setJointLimits(2, 'sg90', -181, 10).ok).toBe(false);
    expect(c.setJointLimits(2, 'sg90', -180, 180).ok).toBe(true);
    expect(c.setJointLimits(2, 'sg90', Number.NaN, 10).ok).toBe(false);
    expect(c.draft.fingers[1].joints.mcp).toMatchObject({ minDeg: 5, maxDeg: 60 }); // rejected edits changed nothing
  });

  it('clamps the preview pose AND draft presets when limits shrink, without flattening the source presets', () => {
    const c = new LayoutDraftController(human());
    expect(c.selectPreviewPreset('power_grip').ok).toBe(true);
    expect(c.getPreviewPose()[2].mcp).toBe(85);
    expect(c.setJointLimits(2, 'mcp', 0, 40).ok).toBe(true);
    const f2 = c.draft.fingers[1];
    expect(c.getPreviewPose()[2].mcp).toBe(40);
    expect(c.draft.presets.find((p) => p.id === 'power_grip')!.targets[2].mcp).toBe(40);
    for (const p of c.draft.presets) for (const [k, t] of Object.entries(p.targets)) {
      const ff = c.draft.fingers.find((x) => x.nodeId === Number(k))!;
      expect(clampAngles(ff, t)).toEqual(t); // every draft preset target is inside the limits
    }
    expect(f2.joints.mcp.maxDeg).toBe(40);
    // growing the limit back restores the original preset target (non-destructive)
    expect(c.setJointLimits(2, 'mcp', 0, 90).ok).toBe(true);
    expect(c.draft.presets.find((p) => p.id === 'power_grip')!.targets[2].mcp).toBe(85);
  });

  it('restores unclamped preview angles when limits shrink and widen again', () => {
    const c = new LayoutDraftController(human());
    expect(c.setPreviewAngle(2, 'mcp', 80).ok).toBe(true);
    expect(c.getPreviewPose()[2].mcp).toBe(80);
    expect(c.setJointLimits(2, 'mcp', 0, 40).ok).toBe(true);
    expect(c.getPreviewPose()[2].mcp).toBe(40);
    expect(c.setJointLimits(2, 'mcp', 0, 90).ok).toBe(true);
    expect(c.getPreviewPose()[2].mcp).toBe(80); // the requested angle comes back, not the clipped one
    c.selectPreviewPreset('power_grip');
    expect(c.getPreviewPose()[2].mcp).toBe(85);
    c.setJointLimits(2, 'mcp', 0, 40);
    expect(c.getPreviewPose()[2].mcp).toBe(40);
    c.setJointLimits(2, 'mcp', 0, 90);
    expect(c.getPreviewPose()[2].mcp).toBe(85); // preset-derived preview is restored as well
  });

  it('loads a snapshot whose finger set differs from the current preview without throwing', () => {
    const three = human();
    const two = cloneProfile(three);
    two.fingers = two.fingers.filter((f) => f.nodeId !== 3);
    const other = cloneProfile(three);
    other.presets = [{ id: 'only_preset', name: 'Only', targets: {} }];

    const c = new LayoutDraftController(three);
    expect(c.saveSnapshot('three').ok).toBe(true);
    c.loadBase(two); // preview now has no entry for node 3
    expect(Object.keys(c.getPreviewPose()).sort()).toEqual(['1', '2']);
    const id = c.listSnapshots()[0].id;
    expect(() => c.loadSnapshotToDraft(id)).not.toThrow();
    expect(Object.keys(c.getPreviewPose()).sort()).toEqual(['1', '2', '3']);

    c.loadBase(other);
    expect(c.getPreviewPresetId()).toBe('only_preset');
    expect(c.loadSnapshotToDraft(id).ok).toBe(true);
    expect(c.draft.presets.some((p) => p.id === c.getPreviewPresetId())).toBe(true); // stale preset id replaced
  });

  it('updates palm dimensions and clearance with validation', () => {
    const c = new LayoutDraftController(human());
    expect(c.setPalmDimension(0, 100).ok && c.setPalmDimension(2, 60).ok).toBe(true);
    expect(c.draft.palm.fallbackDimensionsMm[0]).toBe(100);
    expect(c.draft.palm.fallbackDimensionsMm[2]).toBe(60);
    expect(c.setPalmDimension(1, 0).ok).toBe(false);
    expect(c.setModuleClearance(35).ok).toBe(true);
    expect(c.draft.moduleClearanceMm).toBe(35);
    expect(c.setModuleClearance(-1).ok).toBe(false);
    expect(c.getInterference().clearanceMm).toBe(35);
  });

  it('resets the draft to the base and keeps snapshots', () => {
    const c = new LayoutDraftController(human());
    c.setModuleClearance(40);
    expect(c.saveSnapshot('A').ok).toBe(true);
    c.resetDraft();
    expect(c.draft.moduleClearanceMm).toBe(22);
    expect(c.listSnapshots().map((s) => s.name)).toEqual(['A']);
  });

  it('exports validated JSON preserving schemaVersion, coordinateFrame and wrist', () => {
    const c = new LayoutDraftController(human());
    c.setBasePoseOffset(3, 0, -30);
    const r = c.exportProfileJson();
    expect(r.ok).toBe(true);
    if (r.ok) {
      const back = parseHandProfile(JSON.parse(r.json));
      expect(back.schemaVersion).toBe(1);
      expect(back.coordinateFrame).toBe('rhs_z_up_mm');
      expect(back.wrist).toEqual(c.baseProfile.wrist);
      expect(back.fingers[2].basePose.offsetMm[0]).toBe(-30);
    }
  });

  it('default test object is profile-aware: palmar -Y for 3f_human, on the Z axis for 3f_sym120', () => {
    const h = human();
    const o = defaultTestObject(h);
    expect(o.kind).toBe('sphere');
    expect(o.centerMm[1]).toBeLessThan(0 - h.palm.fallbackDimensionsMm[1] / 2 + 40); // palmar (-Y) side, not behind the hand
    const s = defaultTestObject(loadProfileFile('3f_sym120'));
    expect(Math.abs(s.centerMm[0])).toBeLessThan(1);
    expect(Math.abs(s.centerMm[1])).toBeLessThan(1);
    expect(s.centerMm[2]).toBeGreaterThan(30);
  });

  it('manages snapshots: unique names, limits, delete and load-to-draft', () => {
    const c = new LayoutDraftController(human());
    expect(c.saveSnapshot('  ').ok).toBe(false);
    expect(c.saveSnapshot('A').ok).toBe(true);
    expect(c.saveSnapshot('A').ok).toBe(false);
    c.setModuleClearance(50);
    c.setTestObjectEnabled(true);
    expect(c.saveSnapshot('B').ok).toBe(true);
    const snaps = c.getCompareSnapshots();
    expect(snaps.map((s) => s.name)).toEqual(['A', 'B']);
    expect(snaps[0].testObject).toBeUndefined();
    expect(snaps[1].testObject).toBeDefined();
    const bId = c.listSnapshots()[1].id;
    c.resetDraft();
    expect(c.loadSnapshotToDraft(bId).ok).toBe(true);
    expect(c.draft.moduleClearanceMm).toBe(50);
    expect(c.deleteSnapshot(bId)).toBe(true);
    expect(c.deleteSnapshot(bId)).toBe(false);
    expect(c.listSnapshots().length).toBe(1);
  });
});

describe('LayoutAnalysisScheduler (debounce, tokens, cancellation)', () => {
  interface Deferred { task: GraspTask; resolve: (r: GraspTaskResult) => void; reject: (e: Error) => void }
  class FakeRunner implements AnalysisRunner {
    isUsingWorker = false;
    calls: Deferred[] = [];
    cancels = 0;
    run(task: GraspTask): Promise<GraspTaskResult> {
      return new Promise((resolve, reject) => this.calls.push({ task, resolve, reject }));
    }
    cancel(): void {
      this.cancels++;
    }
  }
  const wsResult = (j: number): GraspTaskResult =>
    ({ kind: 'workspace', result: { opposabilityJ: j, totalOverlapCm3: 0, mode: 'thumb', voxelSizeMm: 6, fingers: [], overlapVoxelsMm: [] } }) as unknown as GraspTaskResult;
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  let timers: Array<{ fn: () => void; ms: number; live: boolean }>;
  const setTimer = (fn: () => void, ms: number) => {
    const t = { fn, ms, live: true };
    timers.push(t);
    return t;
  };
  const clearTimer = (h: unknown) => {
    (h as { live: boolean }).live = false;
  };
  const fire = (): void => {
    for (const t of timers.filter((x) => x.live)) {
      t.live = false;
      t.fn();
    }
  };
  const make = () => {
    const live = new FakeRunner();
    const compare = new FakeRunner();
    const liveStates: Array<{ pending: boolean; error: string | null; j: number | null }> = [];
    const cmpStates: Array<{ pending: boolean; rows: unknown; error: string | null }> = [];
    const s = new LayoutAnalysisScheduler({
      live, compare, setTimer, clearTimer,
      onLive: (x) => liveStates.push({ pending: x.pending, error: x.error, j: x.metrics.workspace?.opposabilityJ ?? null }),
      onCompare: (x) => cmpStates.push({ pending: x.pending, rows: x.rows, error: x.error }),
    });
    return { s, live, compare, liveStates, cmpStates };
  };
  const profile = loadProfileFile('3f_human');

  beforeEach(() => {
    timers = [];
  });

  it('debounces slider bursts into one run (~150 ms) and cancels the in-flight request', async () => {
    const { s, live } = make();
    s.scheduleLive(profile, null);
    s.scheduleLive(profile, null);
    s.scheduleLive(profile, null);
    expect(timers.filter((t) => t.live).length).toBe(1);
    expect(timers[0].ms).toBeGreaterThanOrEqual(120);
    expect(timers[0].ms).toBeLessThanOrEqual(200);
    expect(live.cancels).toBe(3);
    fire();
    await flush();
    expect(live.calls.length).toBe(1);
  });

  it('ignores a stale result (older token) and keeps the newest', async () => {
    const { s, live, liveStates } = make();
    s.scheduleLive(profile, null);
    fire();
    await flush();
    const first = live.calls[0];
    s.scheduleLive(profile, null); // supersedes
    fire();
    await flush();
    first.resolve(wsResult(0.11)); // stale: must be ignored
    await flush();
    expect(liveStates.some((x) => x.j === 0.11)).toBe(false);
    live.calls[1].resolve(wsResult(0.42));
    await flush();
    expect(liveStates.at(-1)).toMatchObject({ pending: false, j: 0.42, error: null });
  });

  it('treats AnalysisCancelledError as silent (no error state) but surfaces real errors', async () => {
    const { s, live, liveStates } = make();
    s.scheduleLive(profile, null);
    fire();
    await flush();
    live.calls[0].reject(new AnalysisCancelledError());
    await flush();
    expect(liveStates.every((x) => x.error === null)).toBe(true);
    s.scheduleLive(profile, null);
    fire();
    await flush();
    live.calls[1].reject(new Error('worker exploded'));
    await flush();
    expect(liveStates.at(-1)?.error).toBe('worker exploded');
  });

  it('clears pending when the CURRENT request is cancelled, and surfaces an unexpected result kind', async () => {
    const { s, live, compare, liveStates, cmpStates } = make();
    s.scheduleLive(profile, null);
    fire();
    await flush();
    live.calls[0].reject(new AnalysisCancelledError());
    await flush();
    expect(liveStates.at(-1)).toMatchObject({ pending: false, error: null });

    s.scheduleLive(profile, null);
    fire();
    await flush();
    live.calls[1].resolve({ kind: 'compare', result: [] } as unknown as GraspTaskResult);
    await flush();
    expect(liveStates.at(-1)?.pending).toBe(false);
    expect(liveStates.at(-1)?.error).toMatch(/unexpected analysis result 'compare'/);

    const snaps = [{ name: 'A', profile }];
    s.runCompare(snaps);
    compare.calls[0].reject(new AnalysisCancelledError());
    await flush();
    expect(cmpStates.at(-1)).toMatchObject({ pending: false, rows: null, error: null });

    s.runCompare(snaps);
    compare.calls[1].resolve(wsResult(0.5));
    await flush();
    expect(cmpStates.at(-1)?.pending).toBe(false);
    expect(cmpStates.at(-1)?.error).toMatch(/unexpected analysis result 'workspace'/);
  });

  it('runs the A/B compare task and ignores superseded compare results', async () => {
    const { s, compare, cmpStates } = make();
    const snaps = [{ name: 'A', profile }, { name: 'B', profile }];
    s.runCompare(snaps);
    s.runCompare(snaps);
    expect(compare.calls[0].task.kind).toBe('compare');
    compare.calls[0].resolve({ kind: 'compare', result: [{ name: 'OLD', interferenceCount: 0, opposabilityJ: 0, totalOverlapCm3: 0, objectContactCount: 0, graspScore: 0 }] });
    await flush();
    expect(cmpStates.some((x) => JSON.stringify(x.rows).includes('OLD'))).toBe(false);
    compare.calls[1].reject(new AnalysisCancelledError());
    await flush();
    expect(cmpStates.every((x) => x.error === null)).toBe(true);
    s.runCompare([]);
    expect(cmpStates.at(-1)).toMatchObject({ pending: false, rows: [] });
  });
});

describe('PoseStreamer / PoseEngine streaming rules', () => {
  const profile = loadProfileFile('3f_human');
  const mkPort = (live: boolean) => {
    const sent: string[] = [];
    return {
      sent,
      live,
      isLive() {
        return this.live;
      },
      canControlNode: () => true,
      pos: async (id: number, a: number, b: number, c: number) => {
        sent.push(`${id}:${a}/${b}/${c}`);
        return true;
      },
    };
  };

  it('streams nothing offline or for unseeded nodes; streams after seed + target when live', () => {
    const eng = new PoseEngine(profile);
    const port = mkPort(false);
    const st = new PoseStreamer(port, eng);
    eng.startTarget({ 2: { sg90: 0, mcp: 30, pip: 0 } });
    st.step(500);
    expect(port.sent).toEqual([]);
    port.live = true;
    st.seedFromTelemetry(new Map([[2, { online: true, fresh: true, sg90: 0, mcp: 30, pip: 0 }]]));
    st.step(100);
    expect(port.sent).toEqual([]); // arming does not move the hand: the seeded pose equals reality
    eng.startTarget({ 2: { sg90: 0, mcp: 60, pip: 0 } });
    st.markTargeted([2]);
    st.step(100);
    expect(port.sent.length).toBe(1);
    expect(port.sent[0].startsWith('2:')).toBe(true);
  });

  it('rolls back a refused setpoint so the next live step retries it, but never replays across clear()', async () => {
    const eng = new PoseEngine(profile);
    const answers = [false, true];
    const sent: string[] = [];
    const port = {
      isLive: () => true,
      canControlNode: () => true,
      pos: async (id: number, a: number, b: number, c: number) => {
        sent.push(`${id}:${a}/${b}/${c}`);
        return answers.shift() ?? true;
      },
    };
    const st = new PoseStreamer(port, eng);
    st.seedFromTelemetry(new Map([[2, { online: true, fresh: true, sg90: 0, mcp: 0, pip: 0 }]]));
    eng.startTarget({ 2: { sg90: 0, mcp: 60, pip: 0 } });
    st.markTargeted([2]);
    st.step(100);
    expect(sent.length).toBe(1);
    expect(st.sentCount).toBe(1); // optimistic until pos() resolves
    await Promise.resolve();
    await Promise.resolve();
    expect(st.sentCount).toBe(0); // refused: rolled back
    st.step(0); // same pose, but the refused signature was forgotten -> retried
    expect(sent.length).toBe(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(st.sentCount).toBe(1);

    const eng2 = new PoseEngine(profile);
    let resolveLate!: (ok: boolean) => void;
    const sent2: string[] = [];
    const port2 = {
      isLive: () => true,
      canControlNode: () => true,
      pos: (id: number) => {
        sent2.push(String(id));
        return new Promise<boolean>((r) => {
          resolveLate = r;
        });
      },
    };
    const st2 = new PoseStreamer(port2, eng2);
    st2.seedFromTelemetry(new Map([[2, { online: true, fresh: true, sg90: 0, mcp: 0, pip: 0 }]]));
    eng2.startTarget({ 2: { sg90: 0, mcp: 60, pip: 0 } });
    st2.markTargeted([2]);
    st2.step(100);
    st2.clear(); // safety event: the pending refusal belongs to the old generation
    resolveLate(false);
    await Promise.resolve();
    await Promise.resolve();
    st2.step(500);
    expect(sent2.length).toBe(1); // nothing is replayed after clear()
  });

  it('seedFromTelemetry() ignores node ids the engine does not know', () => {
    const eng = new PoseEngine(profile);
    const st = new PoseStreamer(mkPort(true), eng);
    expect(() =>
      st.seedFromTelemetry(
        new Map([
          [2, { online: true, fresh: true, sg90: 0, mcp: 0, pip: 0 }],
          [99, { online: true, fresh: true, sg90: 0, mcp: 0, pip: 0 }],
        ]),
      ),
    ).not.toThrow();
  });

  it('clear() cancels playback immediately so nothing more is streamed', () => {
    const eng = new PoseEngine(profile);
    const port = mkPort(true);
    const st = new PoseStreamer(port, eng);
    st.seedFromTelemetry(new Map([[2, { online: true, fresh: true, sg90: 0, mcp: 0, pip: 0 }]]));
    eng.startTarget({ 2: { sg90: 0, mcp: 80, pip: 0 } });
    st.markTargeted([2]);
    st.step(100);
    const before = port.sent.length;
    st.clear();
    expect(eng.isActive()).toBe(false);
    st.step(500);
    expect(port.sent.length).toBe(before);
  });
});

describe('static architecture scans (node:fs)', () => {
  const SRC = join(process.cwd(), 'src');
  const read = (p: string): string => readFileSync(p, 'utf8');
  const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const importsOf = (file: string): string[] =>
    [...stripComments(read(file)).matchAll(/(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] ?? m[2]);
  const resolveLocal = (from: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null;
    const base = join(from, '..', spec).replace(/\\/g, '/');
    for (const ext of ['.ts', '/index.ts']) {
      try {
        readFileSync(base + ext);
        return base + ext;
      } catch {
        /* try next */
      }
    }
    return null;
  };
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

  const labFiles = ['LayoutLab.ts', 'layoutLabController.ts', 'layoutAnalysis.ts'].map((f) => join(SRC, 'ui', f).replace(/\\/g, '/'));

  it('Layout Lab modules never import the arbiter or any transport, directly or transitively', () => {
    const seen = new Set<string>();
    const stack = [...labFiles];
    while (stack.length > 0) {
      const f = stack.pop() as string;
      if (seen.has(f)) continue;
      seen.add(f);
      for (const spec of importsOf(f)) {
        expect(spec, `${f} imports ${spec}`).not.toMatch(/arbiter|transport|hardwareSession|safeAction/i);
        const next = resolveLocal(f, spec);
        if (next) stack.push(next);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(labFiles.length);
    for (const f of labFiles) expect(stripComments(read(f))).not.toMatch(/CommandArbiter|ArbiterError/);
  });

  it('arbiter methods are only called inside hardwareSession.ts, and never chained with .catch/.then', () => {
    const arbiterCall = /\barb(?:iter)?\.(?:pos|raw|setMode|armMotion|disarmMotion|emergencyStop|setControlAuthority|connect|disconnect|startJog|stopJog|calEnter|calExit|calNudge|calCap|calSave|pid|pwm|lim|stall|dir|clrstall|save|sendRaw|requestTelem|requestStatus|sgzeroAndSave)\(/;
    const chained = /\b(?:a|arb|arbiter)\.[A-Za-z]+\([^)]*\)\s*\.(?:catch|then)\(/;
    for (const f of walk(join(SRC, 'ui'))) {
      const code = stripComments(read(f));
      const name = f.replace(/\\/g, '/').split('/').pop();
      expect(code, `${name}: chained .catch/.then on an arbiter call`).not.toMatch(chained);
      if (name !== 'hardwareSession.ts') {
        expect(code, `${name}: direct arbiter call`).not.toMatch(arbiterCall);
        expect(code, `${name}: imports CommandArbiter`).not.toMatch(/import\s+\{[^}]*\bCommandArbiter\b[^}]*\}\s+from/);
      }
    }
    const hs = stripComments(read(join(SRC, 'ui', 'hardwareSession.ts')));
    expect(hs).toMatch(/runArbiterAction\(/);
    expect(hs).not.toMatch(/\.onLine\(/); // the arbiter owns the store write: no second transport -> store subscription
    expect(hs).not.toMatch(/store\.ingest\(/);
  });

  it('there is exactly one HandViewer (single WebGL context) and E-STOP is never disabled in the top bar', () => {
    let count = 0;
    for (const f of walk(SRC)) count += (stripComments(read(f)).match(/new HandViewer\(/g) ?? []).length;
    expect(count).toBe(1);
    const bar = stripComments(read(join(SRC, 'ui', 'EstopBar.ts')));
    expect(bar).toMatch(/this\.estop\.disabled = false/);
    expect(bar).not.toMatch(/this\.estop\.disabled = (?!false)/);
  });

  it('Stage 4 placeholders stay free of calibration, graph and CLI implementations', () => {
    for (const f of ['Calibration.ts', 'RealtimeGraph.ts', 'RawCLI.ts']) {
      const code = stripComments(read(join(SRC, 'ui', f)));
      expect(code).not.toMatch(/uplot|sendRaw|calEnter|calNudge|startJog|sgzero/i);
      expect(code).not.toMatch(/hardwareSession|arbiter|transport/i);
    }
  });
});

