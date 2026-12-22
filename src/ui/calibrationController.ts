// Tab 3 state and guards (no DOM; no arbiter / transport / store runtime imports). Every hardware action goes through
// the CalibrationPort, which HardwareSession satisfies. There is no timer here: CAL JOG refresh belongs to the arbiter.

import type { NodeState, NodeStoreEvent } from '../core/nodeStore';
import type { FingerDef } from '../core/profileSchema';
import type { ArmState, CalOutcome, ControlAuthority, SgResult, TuneOutcome } from '../protocol/arbiter';
import {
  AXIS_MAX_DEG,
  PROTOCOL_LIMITS,
  calPointIndex,
  type AngleRange,
  type CalAxis,
  type CalLine,
  type NodeId,
} from '../protocol/types';
import type { IdleResult, SessionEvent } from './hardwareSession';
import type { ActionResult } from './safeAction';
import { canCalExit, computeGates, STALE_TELEM_MS, type NodeGate } from './uiGating';

export const NUDGE_MS = [15, 30, 60, 100, 120] as const;
export const DEFAULT_PWM = 150;
export const MAX_CAL_PWM = 450;
export const FULL_MASK = 0x0f;
export const FAILSAFE_HINT = 'FAILSAFE active — run IDLE & confirm before CAL ENTER';
export const AXIS_SWITCH_HINT = 'Run CAL EXIT first if v1.1.3 hardware returns ERR_BAD_STATE';

export interface CalibrationPort {
  readonly connected: boolean;
  readonly authority: ControlAuthority;
  readonly arm: ArmState;
  readonly estopped: boolean;
  getNode(id: NodeId): NodeState | undefined;
  getNodeGate(id: NodeId, nowMs?: number): NodeGate;
  canClearStall(id: NodeId, nowMs?: number): boolean;
  clearStall(id: NodeId): Promise<boolean>;
  idle(target: NodeId): Promise<IdleResult>;
  calEnter(id: NodeId, axis: CalAxis): Promise<ActionResult<CalOutcome>>;
  calExit(id: NodeId): Promise<ActionResult<CalOutcome>>;
  calNudge(id: NodeId, axis: CalAxis, pwm: number, ms: number): Promise<ActionResult<CalOutcome>>;
  calCap(id: NodeId, axis: CalAxis, angleDeg: number): Promise<ActionResult<CalOutcome>>;
  calSave(id: NodeId, axis: CalAxis): Promise<ActionResult<CalOutcome>>;
  startJog(id: NodeId, axis: CalAxis, pwm: number): Promise<ActionResult<void>>;
  stopJog(): Promise<ActionResult<void>>;
  isJogging(): boolean;
  pid(id: NodeId, axis: CalAxis, kp: number, ki: number, kd: number): Promise<ActionResult<TuneOutcome>>;
  pwm(id: NodeId, axis: CalAxis, min: number, max: number): Promise<ActionResult<TuneOutcome>>;
  lim(id: NodeId, axis: CalAxis, minDeg: number, maxDeg: number): Promise<ActionResult<TuneOutcome>>;
  stall(id: NodeId, axis: CalAxis, pwm: number, ms: number): Promise<ActionResult<TuneOutcome>>;
  dir(id: NodeId, axis: CalAxis, motorSign: 1 | -1, sensorSign: 1 | -1): Promise<ActionResult<TuneOutcome>>;
  save(id: NodeId): Promise<ActionResult<TuneOutcome>>;
  sgzeroAndSave(id: NodeId, deg: number): Promise<ActionResult<SgResult>>;
  hasPendingSgSave(): boolean;
}

export type CancelReason =
  | 'release'
  | 'lock'
  | 'hide'
  | 'blur'
  | 'hidden'
  | 'escape'
  | 'node_switch'
  | 'axis_switch'
  | 'disarm'
  | 'estop'
  | 'disconnect'
  | 'authority'
  | 'unsafe'
  | 'lost'
  | 'cal_exit'
  | 'idle'
  | 'dispose';

export type TuneKind = 'PID' | 'PWM' | 'LIM' | 'STALL' | 'DIR';

export interface CalEntry {
  mask: number;
  lastCal: CalLine | null;
  lastCalSeq: number;
  savedOk: boolean;
}

export interface StatusText {
  text: string;
  level: 'info' | 'error' | 'warn';
}

export type Channel = 'cal' | 'tune' | 'nvs' | 'idle';

export interface CalibrationView {
  nodeId: NodeId | null;
  axis: CalAxis;
  activeAxis: CalAxis | null;
  nodeLocked: boolean;
  motionUnlock: boolean;
  jogActive: boolean;
  busy: boolean;
  node: NodeState | undefined;
  gate: NodeGate | null;
  entry: Readonly<CalEntry>;
  can: {
    enter: boolean;
    exit: boolean;
    unlock: boolean;
    motion: boolean;
    cap: boolean;
    save: boolean;
    dirInCalib: boolean;
    tune: boolean;
    sgzero: boolean;
    clearStall: boolean;
    idle: boolean;
  };
  hint: string;
  stallHint: string;
  status: Partial<Record<Channel, StatusText>>;
  sgStatus: StatusText | null;
}

const EMPTY_ENTRY: Readonly<CalEntry> = Object.freeze({ mask: 0, lastCal: null, lastCalSeq: 0, savedOk: false });

/** Why the values of one tune form must not be sent, or null. `range` is the profile range of the axis (LIM only). */
export function validateTune(kind: TuneKind, values: readonly number[], range: AngleRange): string | null {
  const expected = kind === 'PID' ? 3 : 2;
  if (values.length !== expected || !values.every((v) => Number.isFinite(v))) return `enter ${expected} numbers`;
  const [a, b] = values;
  switch (kind) {
    case 'PID':
      return values.every((v) => v >= 0 && v <= 1000) ? null : 'kp, ki, kd must be 0..1000';
    case 'PWM':
      return a >= 0 && a <= b && b <= 1000 ? null : 'require 0 <= min <= max <= 1000';
    case 'LIM':
      return a >= range.min && a < b && b <= range.max ? null : `require ${range.min} <= min < max <= ${range.max}`;
    case 'STALL':
      return Number.isInteger(a) && a >= 0 && a <= 1000 && Number.isInteger(b) && b >= 20 && b <= 5000
        ? null
        : 'require integer pwm 0..1000 and ms 20..5000';
    case 'DIR':
      return values.every((v) => v === 1 || v === -1) ? null : 'signs must be +1 or -1';
  }
}

const SG_TEXT: Record<SgResult['outcome'], string> = {
  SAVED: 'SAVED: SG90 neutral offset persisted to NVS',
  SGZERO_REJECTED: 'SGZERO rejected: nothing applied, nothing saved',
  SGZERO_TIMEOUT: 'SGZERO timeout: unknown whether applied, nothing saved',
  SAVE_REJECTED: 'SAVE rejected',
  SAVE_TIMEOUT: 'SAVE timeout: persistence unconfirmed',
  WRITE_ERROR: 'write error: not saved',
  CANCELLED: 'cancelled: not saved',
};

export function describeSg(r: SgResult): StatusText {
  const base = `SGZERO ${r.deg}° F${r.id}: ${SG_TEXT[r.outcome]}${r.reason ? ` (${r.reason})` : ''}`;
  // The warning follows ramOnly, not the outcome name: CANCELLED and WRITE_ERROR can be RAM-only too.
  if (r.ramOnly) return { text: `WARNING RAM-only / NOT persisted (lost on power cycle). ${base}`, level: 'error' };
  return { text: base, level: r.outcome === 'SAVED' ? 'info' : 'warn' };
}

export class CalibrationController {
  private nodeId: NodeId | null = null;
  private axis: CalAxis = 'A';
  private motionUnlock = false;
  private jogActive = false;
  private jogPending = false;
  private jogGen = 0;
  private seqToken = 0;
  private pending = 0;
  private sgPending = false;
  private readonly entries = new Map<string, CalEntry>();
  /** The axis each node proved (ENTER CAL_OK) to be calibrating; `atMs` dates that proof. */
  private readonly active = new Map<NodeId, { axis: CalAxis; atMs: number }>();
  /** The one uncancelled CAL ENTER request per node; `token` is the seqToken it was made under. */
  private readonly entering = new Map<NodeId, { axis: CalAxis; token: number }>();
  private readonly ranges = new Map<NodeId, Record<CalAxis, AngleRange>>();
  private status: Partial<Record<Channel, StatusText>> = {};
  private readonly sgStatus = new Map<NodeId, StatusText>();
  private wasConnected: boolean;
  private prevAuthority: ControlAuthority;

  constructor(
    private readonly port: CalibrationPort,
    private readonly onChange: () => void = () => undefined,
  ) {
    this.wasConnected = port.connected;
    this.prevAuthority = port.authority;
  }

  // ---- selection ------------------------------------------------------------------------------------

  setFingers(fingers: readonly FingerDef[]): void {
    this.ranges.clear();
    for (const f of fingers) {
      this.ranges.set(f.nodeId, {
        A: { min: Math.max(0, f.joints.mcp.minDeg), max: Math.min(AXIS_MAX_DEG.A, f.joints.mcp.maxDeg) },
        B: { min: Math.max(0, f.joints.pip.minDeg), max: Math.min(AXIS_MAX_DEG.B, f.joints.pip.maxDeg) },
      });
    }
  }

  rangeFor(axis: CalAxis): AngleRange {
    const r = this.nodeId === null ? undefined : this.ranges.get(this.nodeId);
    return r?.[axis] ?? { min: 0, max: AXIS_MAX_DEG[axis] };
  }

  private get nodeLocked(): boolean {
    return this.sgPending || this.port.hasPendingSgSave();
  }

  /** Refused while SGZERO -> SAVE is pending: the contract abandons the sequence on a node change. */
  selectNode(id: NodeId | null): boolean {
    if (id === this.nodeId) return true;
    if (this.nodeId !== null && this.nodeLocked) return false;
    this.cancelMotion('node_switch');
    this.nodeId = id;
    this.status = {};
    this.onChange();
    return true;
  }

  selectAxis(axis: CalAxis): void {
    if (axis === this.axis) return;
    this.cancelMotion('axis_switch');
    this.axis = axis;
    this.status = {};
    this.onChange();
  }

  // ---- safety ---------------------------------------------------------------------------------------

  /**
   * Stops anything this tab is driving and discards in-flight UI results. Every reason except an ordinary button
   * release also relocks motion. On 'estop' it is local only: a `CAL JOG ... 0` must never be queued ahead of STOP
   * (the arbiter already ends the jog).
   */
  cancelMotion(reason: CancelReason): void {
    this.seqToken++;
    this.jogGen++;
    this.entering.clear();
    const release =
      reason !== 'estop' &&
      !this.port.estopped &&
      this.port.connected &&
      (this.jogActive || this.jogPending || this.port.isJogging());
    this.jogActive = false;
    if (reason !== 'release') this.motionUnlock = false;
    if (reason === 'estop' || reason === 'disconnect') this.deactivateAll();
    // Readings belong to one link: a later session must not show them as live.
    if (reason === 'disconnect') {
      for (const e of this.entries.values()) {
        e.lastCal = null;
        e.savedOk = false;
      }
    }
    if (release) void this.port.stopJog();
    this.onChange();
  }

  private live(): boolean {
    const p = this.port;
    return p.connected && p.authority === 'local' && p.arm === 'ARMED' && !p.estopped;
  }

  private motionSafe(g: NodeGate): boolean {
    return g.online && g.fresh && !g.failsafe && !g.stall && g.mode === 'CALIB';
  }

  private isActive(): boolean {
    return this.nodeId !== null && this.active.get(this.nodeId)?.axis === this.axis;
  }

  /** Revokes Motion Unlock / an active jog as soon as any precondition is lost. Call periodically. */
  tick(nowMs: number): void {
    if (this.nodeId === null || !(this.motionUnlock || this.jogActive || this.jogPending)) return;
    const p = this.port;
    if (p.estopped) this.cancelMotion('estop');
    else if (!p.connected) this.cancelMotion('disconnect');
    else if (p.authority !== 'local') this.cancelMotion('authority');
    else if (p.arm !== 'ARMED') this.cancelMotion('disarm');
    else if (!this.motionSafe(p.getNodeGate(this.nodeId, nowMs)) || !this.isActive()) this.cancelMotion('unsafe');
    else if (this.jogActive && !this.jogPending && !p.isJogging()) this.cancelMotion('lost');
  }

  onSessionEvent(e: SessionEvent): void {
    const connected = this.port.connected;
    const authority = this.port.authority;
    // Order matters: a dropped link reports 'disarmed' before its own state event.
    if (e.type === 'estop') this.cancelMotion('estop');
    else if (this.wasConnected && !connected) this.cancelMotion('disconnect');
    else if (this.prevAuthority !== authority) this.cancelMotion('authority');
    else if (e.type === 'disarmed') this.cancelMotion(this.port.estopped ? 'estop' : 'disarm');
    this.wasConnected = connected;
    this.prevAuthority = authority;
  }

  // ---- node events ----------------------------------------------------------------------------------

  private entry(id: NodeId, axis: CalAxis): CalEntry {
    const key = `${id}:${axis}`;
    let e = this.entries.get(key);
    if (!e) this.entries.set(key, (e = { ...EMPTY_ENTRY }));
    return e;
  }

  private resetMasks(id: NodeId): void {
    for (const axis of ['A', 'B'] as const) this.entry(id, axis).mask = 0;
  }

  private deactivate(id: NodeId): void {
    this.entering.delete(id);
    this.active.delete(id);
    this.resetMasks(id);
  }

  private deactivateAll(): void {
    for (const id of [...this.active.keys()]) this.deactivate(id);
  }

  onNodeEvent(ev: NodeStoreEvent): void {
    if (ev.kind === 'cal') this.onCal(ev.nodeId, ev.seq, ev.atMs, ev.line);
    else if (ev.kind === 'telem') {
      const a = this.active.get(ev.nodeId);
      // Only node data sampled after ENTER was confirmed can disprove the calibration session.
      if (a && (!ev.line.online || (ev.atMs - ev.line.age >= a.atMs && ev.line.mode !== 'CALIB'))) {
        this.deactivate(ev.nodeId);
      }
      if (ev.nodeId === this.nodeId) {
        // The frame that ends a silence looks fresh to tick(): judge the gap it closed first.
        if ((this.motionUnlock || this.jogActive || this.jogPending) && (ev.state.dtMs ?? 0) > STALE_TELEM_MS) {
          this.cancelMotion('unsafe');
        }
        this.tick(ev.atMs);
      }
    }
  }

  private onCal(id: NodeId, seq: number, atMs: number, line: CalLine): void {
    const entry = this.entry(id, line.axis);
    if (seq <= entry.lastCalSeq) return;
    entry.lastCal = line;
    entry.lastCalSeq = seq;
    const ok = line.status === 'CAL_OK';
    if (line.cmd === 'ENTER') {
      const wanted = this.entering.get(id);
      if (!ok) {
        if (wanted?.axis === line.axis) this.entering.delete(id);
        return;
      }
      // Unsolicited, other-axis and cancelled replies never prove anything.
      if (!wanted || wanted.axis !== line.axis || wanted.token !== this.seqToken || !this.live()) return;
      this.entering.delete(id);
      this.resetMasks(id);
      this.active.set(id, { axis: line.axis, atMs });
      entry.savedOk = false;
      return;
    }
    if (ok && line.cmd === 'EXIT') return this.deactivate(id);
    // The hub keeps one mask per node: it belongs to this axis only while this axis is the proven one.
    if (this.active.get(id)?.axis !== line.axis) return;
    entry.mask = line.mask & FULL_MASK;
    if (ok && line.cmd === 'CAP') entry.savedOk = false;
    if (ok && line.cmd === 'SAVE') entry.savedOk = true;
  }

  // ---- guards ---------------------------------------------------------------------------------------

  /** `nowMs` omitted = the port's own clock. */
  view(nowMs?: number): CalibrationView {
    const p = this.port;
    const id = this.nodeId;
    const gate = id === null ? null : p.getNodeGate(id, nowMs);
    const global = computeGates({ connected: p.connected, authority: p.authority, arm: p.arm, estopped: p.estopped });
    const local = p.connected && p.authority === 'local';
    const reachable = !!gate && local && gate.online && gate.fresh;
    const busy = this.pending > 0;
    const idleHands = !busy && !this.jogActive && !this.jogPending;
    const calib = reachable && this.live() && gate.mode === 'CALIB' && !gate.failsafe && this.isActive();
    const entry = id === null ? EMPTY_ENTRY : this.entry(id, this.axis);
    const activeAxis = id === null ? null : (this.active.get(id)?.axis ?? null);
    let hint = '';
    if (gate?.failsafe) hint = FAILSAFE_HINT;
    else if (gate?.mode === 'CALIB' && activeAxis !== this.axis) {
      hint = `Axis ${this.axis} is not active: press Sensor Inspect (CAL ENTER). ${AXIS_SWITCH_HINT}.`;
    }
    return {
      nodeId: id,
      axis: this.axis,
      activeAxis,
      nodeLocked: this.nodeLocked,
      motionUnlock: this.motionUnlock,
      jogActive: this.jogActive,
      busy,
      node: id === null ? undefined : p.getNode(id),
      gate,
      entry,
      can: {
        enter: reachable && this.live() && !gate.failsafe && idleHands,
        exit: id !== null && canCalExit(global),
        unlock: calib && !gate.stall,
        motion: calib && !gate.stall && this.motionUnlock && idleHands,
        cap: calib && idleHands,
        save: calib && idleHands && entry.mask === FULL_MASK,
        dirInCalib: reachable && !p.estopped && gate.mode === 'CALIB' && idleHands,
        tune: reachable && idleHands,
        sgzero: reachable && idleHands && !this.nodeLocked,
        clearStall: id !== null && p.canClearStall(id, nowMs),
        idle: id !== null && local,
      },
      hint,
      stallHint: gate?.stall && gate.mode !== 'IDLE' ? 'Switch node to IDLE first' : '',
      status: this.status,
      sgStatus: id === null ? null : (this.sgStatus.get(id) ?? null),
    };
  }

  private say(channel: Channel, text: string, level: StatusText['level'] = 'info'): void {
    this.status = { ...this.status, [channel]: { text, level } };
    this.onChange();
  }

  /** Replaces a still-shown waiting text; a banner cleared by a node / axis switch stays clear. */
  private interrupted(channel: Channel, waiting: string, what: string): void {
    if (this.status[channel]?.text === waiting) this.say(channel, `${what}: interrupted, result ignored`, 'warn');
  }

  /** Runs one port call; a result that arrives after cancelMotion() is not shown. */
  private async run<T>(
    channel: Channel,
    what: string,
    call: () => Promise<ActionResult<T>>,
    describe: (value: T) => StatusText,
  ): Promise<void> {
    const token = this.seqToken;
    this.pending++;
    const waiting = `${what}: waiting...`;
    this.say(channel, waiting);
    try {
      const r = await call();
      if (token !== this.seqToken) return this.interrupted(channel, waiting, what);
      if (!r.ok) return this.say(channel, `${what} refused (${r.code}): ${r.message}`, 'error');
      const s = describe(r.value);
      this.say(channel, s.text, s.level);
    } finally {
      this.pending--;
      this.onChange();
    }
  }

  private calText(what: string): (o: CalOutcome) => StatusText {
    return (o) =>
      o.ok && o.status === 'CAL_OK'
        ? { text: `${what}: CAL_OK`, level: 'info' }
        : { text: `${what}: ${o.status}${o.error ? ` (${o.error})` : ''}`, level: 'error' };
  }

  private tuneText(what: string): (o: TuneOutcome) => StatusText {
    return (o) =>
      o.confirmed
        ? { text: `${what}: ACK`, level: 'info' }
        : { text: `${what}: ${o.result}${o.error ? ` (${o.error})` : ''}`, level: 'error' };
  }

  // ---- calibration actions --------------------------------------------------------------------------

  setMotionUnlock(on: boolean): boolean {
    if (!on) this.cancelMotion('lock');
    else if (this.view().can.unlock) this.motionUnlock = true;
    this.onChange();
    return this.motionUnlock;
  }

  async enter(): Promise<void> {
    const id = this.nodeId;
    const axis = this.axis;
    if (id === null || !this.view().can.enter) return;
    this.motionUnlock = false;
    this.deactivate(id);
    this.entry(id, axis).savedOk = false;
    const req = { axis, token: this.seqToken };
    this.entering.set(id, req);
    let confirmed = false;
    try {
      const what = `CAL ENTER F${id} ${axis}`;
      await this.run('cal', what, () => this.port.calEnter(id, axis), (o) => {
        confirmed = o.ok && o.status === 'CAL_OK';
        const s = this.calText(what)(o);
        return o.ok ? s : { text: `${s.text}. ${AXIS_SWITCH_HINT}.`, level: s.level };
      });
    } finally {
      // A confirmed request whose @CAL line has not been seen yet stays open for it.
      if (this.entering.get(id) === req && (!confirmed || this.active.get(id)?.axis === axis)) {
        this.entering.delete(id);
      }
    }
  }

  /** Cleanup action: allowed while DISARMED and never blocked by another pending request. */
  async exit(): Promise<void> {
    const id = this.nodeId;
    if (id === null || !this.view().can.exit) return;
    this.cancelMotion('cal_exit');
    this.deactivate(id);
    const what = `CAL EXIT F${id}`;
    await this.run('cal', what, () => this.port.calExit(id), this.calText(what));
  }

  async nudge(direction: 1 | -1, ms: number, magnitude: number): Promise<void> {
    const id = this.nodeId;
    const axis = this.axis;
    if (id === null || !this.view().can.motion) return;
    if (!(NUDGE_MS as readonly number[]).includes(ms)) return this.say('cal', 'NUDGE duration not allowed', 'error');
    if (!Number.isInteger(magnitude) || magnitude < 1 || magnitude > MAX_CAL_PWM) {
      return this.say('cal', `PWM must be an integer 1..${MAX_CAL_PWM}`, 'error');
    }
    const what = `CAL NUDGE F${id} ${axis} ${direction * magnitude} ${ms}ms`;
    await this.run('cal', what, () => this.port.calNudge(id, axis, direction * magnitude, ms), this.calText(what));
  }

  /** Starts a hold-to-jog. A release that happens while the start is in flight stops the jog when it resolves. */
  async beginJog(pwm: number): Promise<void> {
    const id = this.nodeId;
    const axis = this.axis;
    if (id === null || this.jogPending || !this.view().can.motion) return;
    if (!Number.isInteger(pwm) || pwm === 0 || Math.abs(pwm) > MAX_CAL_PWM) {
      return this.say('cal', `PWM must be an integer 1..${MAX_CAL_PWM}`, 'error');
    }
    const gen = ++this.jogGen;
    this.jogPending = true;
    this.jogActive = true;
    this.onChange();
    try {
      const r = await this.port.startJog(id, axis, pwm);
      if (gen !== this.jogGen) {
        // Released or cancelled meanwhile: never revive. Under E-STOP or without a link nothing may be written.
        if ((r.ok || this.port.isJogging()) && !this.port.estopped && this.port.connected) void this.port.stopJog();
        return;
      }
      if (!r.ok) {
        this.jogActive = false;
        this.say('cal', `CAL JOG refused (${r.code}): ${r.message}`, 'error');
      }
    } finally {
      this.jogPending = false;
      this.onChange();
    }
  }

  async cap(angleDeg: number): Promise<void> {
    const id = this.nodeId;
    const axis = this.axis;
    if (id === null || calPointIndex(axis, angleDeg) < 0 || !this.view().can.cap) return;
    const what = `CAL CAP F${id} ${axis} ${angleDeg}°`;
    await this.run('cal', what, () => this.port.calCap(id, axis, angleDeg), this.calText(what));
  }

  async saveCal(): Promise<void> {
    const id = this.nodeId;
    const axis = this.axis;
    if (id === null || !this.view().can.save) return;
    const what = `CAL SAVE F${id} ${axis}`;
    await this.run('cal', what, () => this.port.calSave(id, axis), this.calText(what));
  }

  // ---- tuning actions -------------------------------------------------------------------------------

  /** DIR from the calibration section: only while the node reports CALIB. */
  async applyDir(motorSign: 1 | -1, sensorSign: 1 | -1): Promise<void> {
    if (this.view().can.dirInCalib) await this.tune('DIR', [motorSign, sensorSign], 'cal');
  }

  async tune(kind: TuneKind, values: readonly number[], channel: Channel = 'tune'): Promise<void> {
    const id = this.nodeId;
    const axis = this.axis;
    const allowed = channel === 'cal' ? this.view().can.dirInCalib : this.view().can.tune;
    if (id === null || !allowed) return;
    const why = validateTune(kind, values, this.rangeFor(axis));
    if (why) return this.say(channel, `${kind}: ${why}`, 'error');
    const [a, b, c] = values;
    const p = this.port;
    const calls: Record<TuneKind, () => Promise<ActionResult<TuneOutcome>>> = {
      PID: () => p.pid(id, axis, a, b, c),
      PWM: () => p.pwm(id, axis, a, b),
      LIM: () => p.lim(id, axis, a, b),
      STALL: () => p.stall(id, axis, a, b),
      DIR: () => p.dir(id, axis, a as 1 | -1, b as 1 | -1),
    };
    const what = `${kind} F${id} ${axis}`;
    await this.run(channel, what, calls[kind], this.tuneText(what));
  }

  async saveTune(): Promise<void> {
    const id = this.nodeId;
    if (id === null || !this.view().can.tune) return;
    const what = `Tune SAVE F${id}`;
    await this.run('nvs', what, () => this.port.save(id), this.tuneText(what));
  }

  /** The result is always recorded (never dropped by cancelMotion): a RAM-only warning must not be lost. */
  async sgzeroAndSave(deg: number): Promise<void> {
    const id = this.nodeId;
    if (id === null || !this.view().can.sgzero) return;
    const set = (s: StatusText): void => {
      this.sgStatus.set(id, s);
      this.onChange();
    };
    const { sgzeroMin: min, sgzeroMax: max } = PROTOCOL_LIMITS;
    if (!Number.isFinite(deg) || deg < min || deg > max) {
      return set({ text: `SGZERO must be ${min}..${max}°`, level: 'error' });
    }
    this.sgPending = true;
    set({ text: `SGZERO ${deg}° F${id}: pending (node selector locked)`, level: 'info' });
    try {
      const r = await this.port.sgzeroAndSave(id, deg);
      set(r.ok ? describeSg(r.value) : { text: `SGZERO refused (${r.code}): ${r.message}`, level: 'error' });
    } finally {
      this.sgPending = false;
      this.onChange();
    }
  }

  async clearStall(): Promise<void> {
    const id = this.nodeId;
    if (id === null) return;
    if (!this.port.canClearStall(id)) {
      const g = this.port.getNodeGate(id);
      return this.say('tune', g.stall && g.mode !== 'IDLE' ? 'Switch node to IDLE first' : 'CLR STALL unavailable', 'warn');
    }
    const token = this.seqToken;
    const waiting = `CLR STALL F${id}: waiting...`;
    this.pending++;
    this.say('tune', waiting);
    try {
      const ok = await this.port.clearStall(id);
      if (token !== this.seqToken) return this.interrupted('tune', waiting, `CLR STALL F${id}`);
      this.say('tune', `CLR STALL F${id}: ${ok ? 'ACK' : 'not confirmed'}`, ok ? 'info' : 'error');
    } finally {
      this.pending--;
      this.onChange();
    }
  }

  async idle(): Promise<void> {
    const id = this.nodeId;
    if (id === null || !this.view().can.idle) return;
    this.cancelMotion('idle');
    this.deactivate(id); // CALIB must be proven again: the node is leaving it
    const token = this.seqToken;
    const waiting = `IDLE F${id}: sending...`;
    this.pending++;
    this.say('idle', waiting);
    try {
      const r = await this.port.idle(id);
      if (token !== this.seqToken) return this.interrupted('idle', waiting, `IDLE F${id}`);
      if (!r.sent) this.say('idle', `IDLE F${id}: not sent`, 'error');
      else if (r.confirmed) this.say('idle', `IDLE F${id}: sent and confirmed`);
      else this.say('idle', `IDLE F${id}: sent, NOT confirmed (${r.nodes[id]?.reason ?? 'unknown'})`, 'warn');
    } finally {
      this.pending--;
      this.onChange();
    }
  }
}
