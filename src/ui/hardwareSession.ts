// HardwareSession: the ONLY UI module that talks to CommandArbiter (no DOM). Components get this facade and cannot call
// arbiter methods directly. Every arbiter call goes through runArbiterAction (`try { await fn() } catch`).
// Wiring: transport -> CommandArbiter(transport, { store }) -> NodeStore. The arbiter already ingests each incoming
// line into the store, so there is deliberately NO second transport.onLine -> store.ingest subscription.

import {
  CommandArbiter,
  type ArmState,
  type CalOutcome,
  type ControlAuthority,
  type SgResult,
  type StopResult,
  type TuneOutcome,
} from '../protocol/arbiter';
import { NodeStore, type NodeState, type NodeStoreEvent } from '../core/nodeStore';
import type { FingerDef, PoseTarget } from '../core/profileSchema';
import {
  PROTOCOL_POS_BOUNDS,
  posBoundsError,
  STATUS_FLAGS,
  type AngleRange,
  type CalAxis,
  type NodeId,
  type PosBounds,
} from '../protocol/types';
import type { MockHandOptions } from '../transport/mockHand';
import type { ITransport, TransportKind } from '../transport/types';
import { DEFAULT_BAUD_RATE } from '../transport/webSerial';
import { describeArbiterError, describeStopResult, runArbiterAction, type ActionResult } from './safeAction';
import { computeGates, computeNodeGate, STALE_TELEM_MS, type NodeGate } from './uiGating';
import { findDescriptor } from './transportRegistry';
import { ConsoleBuffer, type ConsoleLine } from './cliModel';
import { tapTransport } from './consoleTap';

export { MAX_CONSOLE_LINES } from './cliModel';
export type { ArmState, ControlAuthority, StopResult, ConsoleLine };

export type IdleReason = 'confirmed' | 'timeout' | 'offline' | 'stale' | 'failsafe_still_active' | 'mode_mismatch';
export type NodeIdleStatus = { nodeId: NodeId; confirmed: boolean; reason: IdleReason };
/** `sent` = the MODE IDLE write succeeded; `confirmed` = EVERY targeted node proved it in newer telemetry. */
export type IdleResult = { sent: boolean; confirmed: boolean; nodes: Record<NodeId, NodeIdleStatus> };

export const IDLE_CONFIRM_TIMEOUT_MS = 1500;
/** Live angles this close to a joint limit are clamped when seeding PID entry; further out is refused. */
export const PID_SEED_TOLERANCE_DEG = 2;

/**
 * Does this @TELEM prove the node is idle after `sentAtMs`? The node data itself (arrival minus `age`) must be newer
 * than the send. `cmd` only has to not name a motion mode: it is not guaranteed to echo IDLE.
 */
function confirmsIdle(ev: NodeStoreEvent, sentAtMs: number): boolean {
  if (ev.kind !== 'telem') return false;
  const t = ev.line;
  return (
    t.online &&
    t.age >= 0 &&
    t.age <= STALE_TELEM_MS &&
    ev.atMs - t.age >= sentAtMs &&
    t.mode === 'IDLE' &&
    (t.flags & STATUS_FLAGS.FAILSAFE) === 0 &&
    !ev.state.statusFlags.FAILSAFE &&
    t.cmd !== 'PID' &&
    t.cmd !== 'RAW' &&
    t.cmd !== 'CALIB'
  );
}

const intersect = (joint: { minDeg: number; maxDeg: number }, limit: AngleRange): AngleRange => ({
  min: Math.max(joint.minDeg, limit.min),
  max: Math.min(joint.maxDeg, limit.max),
});

/** Lifecycle of one E-STOP attempt as shown by the persistent top bar. */
export type EstopPhase = 'pending' | 'confirmed' | 'unconfirmed' | 'local';

export type SessionEvent =
  | { type: 'state' }
  | { type: 'disarmed' }
  | { type: 'estop'; confirmed: boolean; phase: EstopPhase; detail?: string }
  | { type: 'estopCleared' }
  | { type: 'message'; text: string; error: boolean };

export interface SessionOptions {
  mockOptions?: MockHandOptions;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultNow = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class HardwareSession {
  readonly store: NodeStore;
  protected readonly now: () => number;
  protected readonly sleep: (ms: number) => Promise<void>;
  private readonly mockOptions?: MockHandOptions;
  private readonly listeners = new Set<(e: SessionEvent) => void>();
  private transport: ITransport | null = null;
  protected arbiter: CommandArbiter | null = null;
  private unsubs: Array<() => void> = [];
  private kind: TransportKind = 'mock';
  private baud = DEFAULT_BAUD_RATE;
  private authorityPref: ControlAuthority = 'local';
  protected latched = false;
  /** Bumped by E-STOP / disarm / disconnect / authority change: aborts any multi-step mode sequence. */
  protected seqGen = 0;
  protected busy = false;
  /** Fingers whose seed-then-mode sequence is in flight: competing pos()/raw() writes are refused. */
  private readonly transitioningNodes = new Set<number>();
  /** Monotonic E-STOP attempt id: only the newest attempt may publish a terminal phase. */
  private estopSeq = 0;
  private connBusy = false;
  /** Node ids of the configured profile: what ALL IDLE must confirm. */
  private nodeIds: NodeId[] = [];
  private readonly profileBounds = new Map<NodeId, PosBounds>();
  /** Bumped on every connection transition: a confirmation never carries over to another link. */
  private connGen = 0;
  /** Cancels a multi-axis CLRSTALL. Separate from seqGen so another finger's mode entry cannot abort it. */
  private stallCancelGen = 0;
  private readonly idleWaitWakers = new Set<() => void>();
  /** Bounded display copy of the line traffic. It survives transport changes and never feeds back into any state. */
  private readonly consoleBuffer = new ConsoleBuffer();
  private readonly consoleListeners = new Set<(line: ConsoleLine) => void>();

  constructor(options: SessionOptions = {}) {
    this.now = options.now ?? defaultNow;
    this.sleep = options.sleep ?? defaultSleep;
    this.mockOptions = options.mockOptions;
    this.store = new NodeStore(this.now);
  }

  subscribe(cb: (e: SessionEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  protected emit(e: SessionEvent): void {
    for (const cb of [...this.listeners]) {
      try {
        cb(e);
      } catch {
        /* a UI listener must never break a safety path */
      }
    }
  }

  protected say(text: string, error = false): void {
    this.emit({ type: 'message', text, error });
  }

  /** Lets UI bindings surface a non-arbiter problem (e.g. an unavailable transport) in the status line. */
  reportError(text: string): void {
    this.say(text, true);
  }

  get transportKind(): TransportKind {
    return this.kind;
  }
  get baudRate(): number {
    return this.baud;
  }
  get connected(): boolean {
    return this.transport?.isConnected() ?? false;
  }
  get authority(): ControlAuthority {
    return this.arbiter?.getControlAuthority() ?? this.authorityPref;
  }
  get arm(): ArmState {
    return this.arbiter?.getArmState() ?? 'DISARMED';
  }
  /** Local E-STOP latch; cleared by a successful ARM or an offline resume. */
  get estopped(): boolean {
    return this.latched;
  }
  /** Host-side latch only. A node's own FAILSAFE is `NodeState.statusFlags.FAILSAFE` and is never cleared by ARM. */
  get localEstopLatched(): boolean {
    return this.latched;
  }
  get posFlushMs(): number {
    return this.arbiter?.getPosFlushIntervalMs() ?? 100;
  }
  get sequenceBusy(): boolean {
    return this.busy;
  }
  /** True while a connect / disconnect transition is in flight. */
  get connecting(): boolean {
    return this.connBusy;
  }

  /** What every motion-affecting step re-checks: connected && local && ARMED && !estopped. */
  isLive(): boolean {
    return this.connected && this.authority === 'local' && this.arm === 'ARMED' && !this.latched;
  }

  // ---- per-node gates and profile limits ------------------------------------------------------------

  /** Active profile joint limits, intersected with the protocol bounds. Unset nodes use the protocol bounds. */
  setProfileLimits(fingers: readonly FingerDef[]): void {
    this.profileBounds.clear();
    for (const f of fingers) {
      this.profileBounds.set(f.nodeId, {
        sg90: intersect(f.joints.sg90, PROTOCOL_POS_BOUNDS.sg90),
        mcp: intersect(f.joints.mcp, PROTOCOL_POS_BOUNDS.mcp),
        pip: intersect(f.joints.pip, PROTOCOL_POS_BOUNDS.pip),
      });
    }
  }

  private boundsFor(id: NodeId): PosBounds {
    return this.profileBounds.get(id) ?? PROTOCOL_POS_BOUNDS;
  }

  /** Why `target` is not allowed for this node, or null. */
  validateTarget(id: NodeId, target: PoseTarget): string | null {
    return posBoundsError(target, this.boundsFor(id));
  }

  getNodeGate(id: NodeId, nowMs: number = this.now()): NodeGate {
    const g = computeGates({ connected: this.connected, authority: this.authority, arm: this.arm, estopped: this.latched });
    return computeNodeGate(g, this.store.get(id), nowMs);
  }

  canControlNode(id: NodeId): boolean {
    return this.getNodeGate(id).canControl;
  }

  subscribeNodeEvents(cb: (ev: NodeStoreEvent) => void): () => void {
    return this.store.subscribeEvents(cb);
  }

  // ---- read-only facade for Tabs 3 / 4 --------------------------------------------------------------

  /** Configured profile nodes plus any node that has reported. */
  getNodeIds(): readonly NodeId[] {
    return [...new Set<NodeId>([...this.nodeIds, ...this.store.ids()])].sort((a, b) => a - b);
  }

  /** A snapshot: changing it (or later telemetry) never affects the other. */
  getNode(id: NodeId): NodeState | undefined {
    const n = this.store.get(id);
    return n ? { ...n, statusFlags: { ...n.statusFlags }, extras: { ...n.extras } } : undefined;
  }

  getConsoleLines(): readonly ConsoleLine[] {
    return this.consoleBuffer.all();
  }

  subscribeConsole(cb: (line: ConsoleLine) => void): () => void {
    this.consoleListeners.add(cb);
    return () => this.consoleListeners.delete(cb);
  }

  /** Clears the display ring only: the node store and the connection are untouched. */
  clearConsole(): void {
    this.consoleBuffer.clear();
  }

  private recordLine(dir: 'rx' | 'tx', text: string): void {
    const line = this.consoleBuffer.add(dir, text, Date.now());
    for (const cb of [...this.consoleListeners]) {
      try {
        cb(line);
      } catch {
        /* a console listener must never break a safety path */
      }
    }
  }

  /** Rebuilds transport + arbiter. Refused while connected. Returns an error text or null. */
  configure(kind: TransportKind, nodeIds: number[], baudRate: number = this.baud): string | null {
    if (this.connected || this.connBusy) return 'disconnect before changing transport or profile';
    const d = findDescriptor(kind);
    if (!d) return `unknown transport '${kind}'`;
    const av = d.available();
    if (!av.ok) return av.reason ?? `${d.label} is unavailable`;
    this.teardown();
    this.kind = kind;
    this.baud = baudRate;
    this.nodeIds = [...nodeIds];
    const transport = d.create({ nodeIds: [...nodeIds], baudRate, mockOptions: this.mockOptions });
    // The arbiter's own line subscription feeds the console through the tap: there is no second RX subscription.
    const tapped = tapTransport(transport, (dir, text) => this.recordLine(dir, text));
    const arbiter = new CommandArbiter(tapped, { store: this.store, canSendMotion: (id) => this.canControlNode(id) });
    this.transport = transport;
    this.arbiter = arbiter;
    // A new arbiter defaults to 'local': re-apply the stored authority before anything connects.
    if (this.authorityPref !== 'local') {
      try {
        arbiter.setControlAuthority(this.authorityPref);
      } catch (err) {
        this.teardown();
        return describeArbiterError(err).message;
      }
    }
    this.unsubs.push(
      arbiter.onArmStateChange((s) => {
        this.seqGen++;
        if (s === 'DISARMED') this.emit({ type: 'disarmed' });
        this.emit({ type: 'state' });
      }),
      arbiter.onControlAuthorityChange((a) => {
        this.authorityPref = a;
        this.seqGen++;
        this.stallCancelGen++;
        this.emit({ type: 'state' });
      }),
      arbiter.onError((e) => this.say(`Arbiter: ${e.message}`, true)),
      transport.onStateChange(() => {
        this.seqGen++;
        this.connGen++;
        this.stallCancelGen++;
        this.wakeIdleWaiters();
        this.emit({ type: 'state' });
      }),
      // A node whose gate closes loses its queued motion at once, not only at the next flush.
      this.store.subscribeEvents((ev) => {
        if (ev.kind !== 'telem' || !this.connected || this.canControlNode(ev.nodeId)) return;
        try {
          this.arbiter?.cancelNodeMotion(ev.nodeId);
        } catch {
          /* a node id outside the protocol range has nothing queued */
        }
      }),
    );
    this.emit({ type: 'state' });
    return null;
  }

  private wakeIdleWaiters(): void {
    for (const wake of [...this.idleWaitWakers]) wake();
  }

  private teardown(): void {
    this.connGen++;
    this.stallCancelGen++;
    this.wakeIdleWaiters();
    for (const u of this.unsubs.splice(0)) u();
    this.transitioningNodes.clear();
    this.busy = false;
    const transport = this.transport;
    try {
      this.arbiter?.dispose();
    } catch (err) {
      this.say(`Arbiter dispose failed: ${describeArbiterError(err).message}`, true);
    }
    this.arbiter = null;
    this.transport = null;
    if (transport && transport.isConnected()) void transport.disconnect().catch(() => undefined);
  }

  /** Releases the link. With local authority a best-effort STOP is written first; it is never awaited or confirmed. */
  dispose(): void {
    // Latch and detach first: the STOP below disarms synchronously, and no subscriber may answer it with a jog release.
    this.latched = true;
    this.listeners.clear();
    this.consoleListeners.clear();
    for (const u of this.unsubs.splice(0)) u();
    if (this.connected && this.authority === 'local' && this.arbiter) {
      const arb = this.arbiter;
      void runArbiterAction(() => arb.emergencyStop('ALL'));
    }
    this.teardown();
  }

  // ---- actions: every arbiter call is `try { await ... } catch` inside runArbiterAction -------------

  /** Runs one arbiter call and reports a failure (OBSERVE_ONLY, DISARMED, NOT_CONNECTED, ...) in the status line. */
  protected async act<T>(label: string, fn: (a: CommandArbiter) => T | Promise<T>): Promise<ActionResult<T>> {
    const arb = this.arbiter;
    if (!arb) {
      const r: ActionResult<T> = { ok: false, code: 'NOT_CONNECTED', message: 'no transport configured' };
      this.say(`${label}: ${r.message}`, true);
      return r;
    }
    const r = await runArbiterAction(() => fn(arb));
    if (!r.ok) this.say(`${label} refused (${r.code}): ${r.message}`, true);
    return r;
  }

  async connect(): Promise<boolean> {
    if (this.connBusy) {
      this.say('Connect refused: connection transition in progress', true);
      return false;
    }
    this.connBusy = true;
    this.emit({ type: 'state' });
    try {
      const r = await this.act('Connect', (a) => a.connect());
      return r.ok;
    } finally {
      this.connBusy = false;
      this.emit({ type: 'state' });
    }
  }

  /**
   * With local authority the hub is stopped first (it keeps driving nodes after the host leaves); observe_only just
   * closes. A normal disconnect does NOT latch the local E-STOP: only an explicit emergencyStop() does.
   */
  async disconnect(): Promise<void> {
    if (this.connBusy) return;
    this.connBusy = true;
    this.seqGen++;
    this.stallCancelGen++;
    this.emit({ type: 'state' });
    try {
      if (this.connected && this.authority === 'local') {
        await this.act('Disconnect STOP', (a) => a.emergencyStop('ALL'));
      }
      await this.act('Disconnect', (a) => a.disconnect());
    } finally {
      this.connBusy = false;
      this.emit({ type: 'state' });
    }
  }

  /** P0. Latches locally and calls the arbiter in the same tick (the callback runs before the first await). */
  async emergencyStop(): Promise<StopResult | null> {
    this.latched = true;
    this.seqGen++;
    this.stallCancelGen++;
    const stopId = ++this.estopSeq;
    if (!this.arbiter || !this.connected) {
      this.emit({ type: 'estop', confirmed: false, phase: 'local', detail: 'offline' });
      this.say(
        this.arbiter ? 'E-STOP: local preview halted (not connected)' : 'E-STOP: local preview halted (no transport configured)',
        false,
      );
      return null;
    }
    this.emit({ type: 'estop', confirmed: false, phase: 'pending' });
    const r = await this.act('E-STOP', (a) => a.emergencyStop('ALL'));
    if (stopId !== this.estopSeq) return r.ok ? r.value : null; // a newer STOP owns the indicator
    if (!r.ok) {
      this.emit({ type: 'estop', confirmed: false, phase: 'unconfirmed', detail: r.code });
      return null;
    }
    const rep = describeStopResult(r.value);
    this.say(rep.text, !rep.confirmed);
    this.emit({
      type: 'estop',
      confirmed: rep.confirmed,
      phase: rep.confirmed ? 'confirmed' : 'unconfirmed',
      detail: r.value.outcome,
    });
    return r.value;
  }

  /** Offline "Resume preview": clears the local latch only when no hardware link exists. */
  resumeLocal(): void {
    if (this.connected) return;
    this.latched = false;
    this.emit({ type: 'estopCleared' });
    this.emit({ type: 'state' });
  }

  async armMotion(): Promise<boolean> {
    const r = await this.act('ARM MOTION', (a) => a.armMotion());
    if (r.ok) {
      this.latched = false;
      this.emit({ type: 'estopCleared' });
      this.say('Host ARMED. ARM does not clear a node FAILSAFE, STALL or stale state: check each finger.');
    }
    this.emit({ type: 'state' });
    return r.ok;
  }

  /** DISARM drops buffered setpoints; it does NOT stop the nodes. */
  async disarmMotion(): Promise<boolean> {
    const r = await this.act('DISARM', (a) => a.disarmMotion());
    if (r.ok) {
      this.say('Host DISARMED: input and pose streaming are blocked. No STOP was sent to the nodes (use E-STOP).');
    }
    return r.ok;
  }

  async setAuthority(next: ControlAuthority): Promise<boolean> {
    if (!this.arbiter) {
      this.authorityPref = next;
      this.emit({ type: 'state' });
      return true;
    }
    const r = await this.act('Authority', (a) => a.setControlAuthority(next));
    this.emit({ type: 'state' });
    return r.ok;
  }

  private async seedPos(id: number, sg90: number, mcp: number, pip: number): Promise<boolean> {
    return (await this.act(`POS F${id}`, (a) => a.pos(id, sg90, mcp, pip))).ok;
  }

  private async seedRaw(id: number, pwmA: number, pwmB: number): Promise<boolean> {
    return (await this.act(`RAW F${id}`, (a) => a.raw(id, pwmA, pwmB))).ok;
  }

  /**
   * Why the node gate forbids driving this node, or null. Judged only while ARMED: otherwise the arbiter's own refusal
   * (DISARMED, OBSERVE_ONLY, NOT_CONNECTED) is the accurate one.
   */
  private nodeBlock(id: NodeId): string | null {
    if (!this.connected || this.authority !== 'local' || this.arm !== 'ARMED') return null;
    const g = this.getNodeGate(id);
    return g.canControl ? null : `F${id} is ${g.blockReason}`;
  }

  /** Refused (false) for a finger whose seed-then-mode sequence is in flight, so the seed setpoint is not overwritten. */
  async pos(id: number, sg90: number, mcp: number, pip: number): Promise<boolean> {
    if (this.transitioningNodes.has(id)) return false;
    const why = this.validateTarget(id, { sg90, mcp, pip }) ?? this.nodeBlock(id);
    if (why) return this.refuse(`POS F${id}`, why);
    return this.seedPos(id, sg90, mcp, pip);
  }

  async raw(id: number, pwmA: number, pwmB: number): Promise<boolean> {
    if (this.transitioningNodes.has(id)) return this.refuse(`RAW F${id}`, 'mode transition in progress');
    const why = this.nodeBlock(id);
    if (why) return this.refuse(`RAW F${id}`, why);
    return this.seedRaw(id, pwmA, pwmB);
  }

  /**
   * IDLE / ALL IDLE need connected && local (never in observe_only: E-STOP is the only hardware action there).
   * It invalidates any pending PID/RAW entry synchronously, but is never blocked by one. A successful write is only
   * `sent`; each node is `confirmed` by a newer @TELEM showing IDLE without FAILSAFE.
   */
  async idle(target: NodeId | 'ALL', opts: { timeoutMs?: number } = {}): Promise<IdleResult> {
    const notSent: IdleResult = { sent: false, confirmed: false, nodes: {} };
    if (!this.connected || this.authority !== 'local') {
      this.say('IDLE refused: requires a connected hub and local authority', true);
      return notSent;
    }
    this.seqGen++;
    const startConnGen = this.connGen;
    const sameConn = (): boolean => this.connected && this.connGen === startConnGen;
    const ids = target === 'ALL' ? this.idleTargets() : [target];
    let sentAtMs = this.now();
    let writeStarted = false;

    const confirmed = new Set<NodeId>();
    let allDone: () => void = () => undefined;
    const all = new Promise<void>((r) => {
      allDone = r;
    });
    const wake = (): void => {
      confirmed.clear();
      allDone();
    };
    // Subscribe BEFORE sending: a frame can arrive while the write is still completing.
    this.idleWaitWakers.add(wake);
    const off = this.store.subscribeEvents((ev) => {
      if (!writeStarted || !sameConn()) return;
      if (ev.kind !== 'telem' || !ids.includes(ev.nodeId)) return;
      // The latest frame wins: a later non-IDLE or stale report revokes an earlier confirmation.
      if (confirmsIdle(ev, sentAtMs)) confirmed.add(ev.nodeId);
      else confirmed.delete(ev.nodeId);
      if (confirmed.size === ids.length) allDone();
    });
    try {
      const sent = await this.act('IDLE', (a) =>
        a.setMode(target, 'IDLE', {
          onWriteStart: () => {
            writeStarted = true;
            sentAtMs = this.now();
          },
        }),
      );
      if (!sent.ok) return notSent;
      writeStarted = true;
      if (confirmed.size < ids.length && sameConn()) {
        await Promise.race([all, this.sleep(opts.timeoutMs ?? IDLE_CONFIRM_TIMEOUT_MS)]);
      }
    } finally {
      off();
      this.idleWaitWakers.delete(wake);
    }

    const nodes: Record<NodeId, NodeIdleStatus> = {};
    for (const id of ids) {
      const ok = sameConn() && confirmed.has(id) && this.getNodeGate(id).fresh;
      nodes[id] = { nodeId: id, confirmed: ok, reason: ok ? 'confirmed' : this.idleFailure(id, sentAtMs) };
    }
    const allConfirmed = ids.length > 0 && ids.every((id) => nodes[id].confirmed);
    const result: IdleResult = { sent: true, confirmed: allConfirmed, nodes };
    this.say(this.describeIdle(result), !result.confirmed);
    return result;
  }

  private idleTargets(): NodeId[] {
    const ids = new Set<NodeId>(this.nodeIds);
    for (const n of this.store.all()) if (n.online) ids.add(n.id);
    return [...ids].sort((a, b) => a - b);
  }

  private idleFailure(id: NodeId, sentAtMs: number): IdleReason {
    const n = this.store.get(id);
    if (!n || !n.online) return 'offline';
    if (!this.getNodeGate(id).fresh) return 'stale';
    if (n.lastTelemMs === null || n.lastTelemMs - n.age < sentAtMs) return 'timeout';
    if (n.statusFlags.FAILSAFE || n.mode === 'FAILSAFE') return 'failsafe_still_active';
    return n.mode !== 'IDLE' || n.cmd === 'PID' || n.cmd === 'RAW' || n.cmd === 'CALIB' ? 'mode_mismatch' : 'timeout';
  }

  private describeIdle(r: IdleResult): string {
    const all = Object.values(r.nodes);
    const ok = all.filter((n) => n.confirmed).map((n) => `F${n.nodeId}`);
    const bad = all.filter((n) => !n.confirmed).map((n) => `F${n.nodeId} (${n.reason})`);
    if (r.confirmed) return `IDLE confirmed: ${ok.join(', ')}`;
    return `IDLE sent, NOT confirmed. Confirmed: ${ok.join(', ') || 'none'}. Unconfirmed: ${bad.join(', ') || 'no known node'}`;
  }

  // ---- seed-then-mode sequences ---------------------------------------------------------------------

  private async afterWait(gen: number, what: string): Promise<boolean> {
    await this.sleep(this.posFlushMs + 10); // one flush interval so the seed P2 line is on the wire first
    if (gen !== this.seqGen || !this.isLive()) {
      this.say(`${what} aborted: E-STOP, disarm, disconnect or authority change`, true);
      return false;
    }
    return true;
  }

  /** Proves the buffered seed was really written before the MODE line that depends on it. */
  private async flushSeed(gen: number, id: NodeId, kind: 'POS' | 'RAW', label: string): Promise<boolean> {
    if (!(await this.act(`${kind} F${id}`, (a) => a.flushMotionKey(id, kind))).ok) return false;
    if (gen !== this.seqGen || !this.isLive()) {
      this.say(`${label} aborted: E-STOP, disarm, disconnect or authority change`, true);
      return false;
    }
    return true;
  }

  /** The node state if it may be put into a motion mode (online, fresh, no FAILSAFE, no STALL), else the reason. */
  private healthyNode(id: NodeId): NodeState | string {
    const g = this.getNodeGate(id);
    const n = this.store.get(id);
    if (!n || !g.online || !g.fresh) return `no fresh telemetry for F${id}`;
    if (g.failsafe) return `F${id} is in FAILSAFE (send IDLE first)`;
    if (g.stall) return `F${id} is stalled (CLR STALL first)`;
    return n;
  }

  /** PID seed from live angles: clamped only within PID_SEED_TOLERANCE_DEG of a limit, otherwise a reason. */
  private seedAngles(id: NodeId, n: NodeState): PoseTarget | string {
    const bounds = this.boundsFor(id);
    const seed: PoseTarget = { sg90: n.sg90, mcp: n.mcp, pip: n.pip };
    for (const joint of ['sg90', 'mcp', 'pip'] as const) {
      const v = seed[joint];
      const { min, max } = bounds[joint];
      if (!(v >= min - PID_SEED_TOLERANCE_DEG && v <= max + PID_SEED_TOLERANCE_DEG)) {
        return `F${id} live ${joint} ${v} deg is more than ${PID_SEED_TOLERANCE_DEG} deg outside ${min}..${max}`;
      }
      seed[joint] = Math.min(max, Math.max(min, v));
    }
    return seed;
  }

  private refuse(what: string, why: string): false {
    this.say(`${what} refused: ${why}`, true);
    return false;
  }

  /** Marks a seed-then-mode sequence as running (mutual exclusion + seed protection) and returns its generation. */
  private beginSequence(ids: number[]): number {
    this.busy = true;
    for (const id of ids) this.transitioningNodes.add(id);
    const gen = ++this.seqGen;
    this.emit({ type: 'state' });
    return gen;
  }

  private endSequence(ids: number[]): void {
    for (const id of ids) this.transitioningNodes.delete(id);
    this.busy = false;
    this.emit({ type: 'state' });
  }

  /** pos(live telemetry) -> one flush interval -> re-check -> MODE PID. Refused without fresh telemetry. */
  async enterPid(id: number): Promise<boolean> {
    if (this.busy) return this.refuse('PID', 'another mode transition is in progress');
    if (!this.isLive()) return this.refuse('PID', 'requires connected + local + ARMED');
    const n = this.healthyNode(id);
    if (typeof n === 'string') return this.refuse('PID', n);
    const seed = this.seedAngles(id, n);
    if (typeof seed === 'string') return this.refuse('PID', seed);
    const gen = this.beginSequence([id]);
    try {
      if (!(await this.seedPos(id, seed.sg90, seed.mcp, seed.pip))) return false;
      if (!(await this.afterWait(gen, `PID F${id}`))) return false;
      const later = this.healthyNode(id);
      if (typeof later === 'string') return this.refuse('PID', later);
      if (!(await this.flushSeed(gen, id, 'POS', `PID F${id}`))) return false;
      const afterFlush = this.healthyNode(id);
      if (typeof afterFlush === 'string') return this.refuse('PID', afterFlush);
      return (await this.act(`MODE ${id} PID`, (a) => a.setMode(id, 'PID'))).ok;
    } finally {
      this.endSequence([id]);
    }
  }

  /** raw(id,0,0) -> one flush interval -> re-check -> MODE RAW, so MODE cannot overtake the deferred RAW flush. */
  async enterRaw(id: number): Promise<boolean> {
    if (this.busy) return this.refuse('RAW', 'another mode transition is in progress');
    if (!this.isLive()) return this.refuse('RAW', 'requires connected + local + ARMED');
    const n = this.healthyNode(id);
    if (typeof n === 'string') return this.refuse('RAW', n);
    const gen = this.beginSequence([id]);
    try {
      if (!(await this.seedRaw(id, 0, 0))) return false;
      if (!(await this.afterWait(gen, `RAW F${id}`))) return false;
      const later = this.healthyNode(id);
      if (typeof later === 'string') return this.refuse('RAW', later);
      if (!(await this.flushSeed(gen, id, 'RAW', `RAW F${id}`))) return false;
      const afterFlush = this.healthyNode(id);
      if (typeof afterFlush === 'string') return this.refuse('RAW', afterFlush);
      return (await this.act(`MODE ${id} RAW`, (a) => a.setMode(id, 'RAW'))).ok;
    } finally {
      this.endSequence([id]);
    }
  }

  /** Per-finger PID entry; blocked fingers are skipped and named; aborts remaining nodes on E-STOP/disarm. */
  async allPid(ids: number[]): Promise<boolean> {
    if (this.busy) return this.refuse('ALL PID', 'another mode transition is in progress');
    if (!this.isLive()) return this.refuse('ALL PID', 'requires connected + local + ARMED');
    const gen = this.beginSequence(ids);
    try {
      const ready: number[] = [];
      const skipped: string[] = [];
      for (const id of ids) {
        const n = this.healthyNode(id);
        const seed = typeof n === 'string' ? n : this.seedAngles(id, n);
        if (typeof seed === 'string') skipped.push(seed);
        else if (gen === this.seqGen && (await this.seedPos(id, seed.sg90, seed.mcp, seed.pip))) ready.push(id);
        else skipped.push(`F${id} seed refused`);
      }
      if (ready.length === 0) return this.refuse('ALL PID', `no finger is ready: ${skipped.join('; ')}`);
      if (!(await this.afterWait(gen, 'ALL PID'))) return false;
      for (const id of ready) {
        if (gen !== this.seqGen || !this.isLive()) {
          this.say('ALL PID interrupted: remaining nodes not switched', true);
          return false;
        }
        const later = this.healthyNode(id);
        if (typeof later === 'string') {
          skipped.push(later);
          continue;
        }
        if (!(await this.flushSeed(gen, id, 'POS', 'ALL PID'))) return false;
        const afterFlush = this.healthyNode(id);
        if (typeof afterFlush === 'string') {
          skipped.push(afterFlush);
          continue;
        }
        if (!(await this.act(`MODE ${id} PID`, (a) => a.setMode(id, 'PID'))).ok) return false;
      }
      if (skipped.length > 0) this.say(`ALL PID: skipped ${skipped.join('; ')}`, true);
      return skipped.length === 0;
    } finally {
      this.endSequence(ids);
    }
  }

  // ---- stall recovery -------------------------------------------------------------------------------

  private readonly clearingStalls = new Set<NodeId>();

  private stallClearReady(id: NodeId, nowMs: number = this.now()): boolean {
    const g = this.getNodeGate(id, nowMs);
    return this.connected && this.authority === 'local' && g.online && g.fresh && g.stall && g.mode === 'IDLE';
  }

  canClearStall(id: NodeId, nowMs: number = this.now()): boolean {
    // IDLE only: clearing a stall on a node still in PID would resume motion toward its retained setpoint.
    return this.stallClearReady(id, nowMs) && !this.clearingStalls.has(id);
  }

  /** CLRSTALL for the stalled axes only, A then B; each needs its ACK before the next is sent. */
  async clearStall(id: NodeId): Promise<boolean> {
    const n = this.store.get(id);
    if (!n || !this.canClearStall(id)) {
      return this.refuse(`CLR STALL F${id}`, 'requires local authority and a fresh, stalled node in IDLE');
    }
    const axes: CalAxis[] = [];
    if (n.statusFlags.STALL_A) axes.push('A');
    if (n.statusFlags.STALL_B) axes.push('B');
    const gen = this.stallCancelGen;
    this.clearingStalls.add(id);
    const cleared: CalAxis[] = [];
    try {
      for (const axis of axes) {
        if (gen !== this.stallCancelGen || !this.connected || this.authority !== 'local') {
          return this.refuse(`CLR STALL F${id}`, 'interrupted: remaining axis not sent');
        }
        // Telemetry may have moved on while the previous axis awaited its ACK: re-check before every send.
        const cur = this.store.get(id);
        const g = this.getNodeGate(id);
        if (!cur || !g.online || !g.fresh || g.mode !== 'IDLE') {
          return this.refuse(`CLR STALL F${id}`, 'requires local authority and a fresh, stalled node in IDLE');
        }
        if (!(axis === 'A' ? cur.statusFlags.STALL_A : cur.statusFlags.STALL_B)) continue;
        const r = await this.clrstall(id, axis);
        if (!r.ok) return false;
        if (!r.value.confirmed) return this.refuse(`CLR STALL F${id} ${axis}`, `not confirmed (${r.value.result})`);
        cleared.push(axis);
      }
    } finally {
      this.clearingStalls.delete(id);
    }
    this.say(`CLR STALL F${id}: ACK for axis ${(cleared.length > 0 ? cleared : axes).join(', ')}`);
    return true;
  }

  // ---- Stage 4 facade: tune / calibration / diagnostics ---------------------------------------------
  // `ok` means the arbiter accepted the call; the hub's answer is `value.confirmed` / `value.ok` / `value.persisted`.

  pid(id: NodeId, axis: CalAxis, kp: number, ki: number, kd: number): Promise<ActionResult<TuneOutcome>> {
    return this.act(`PID F${id}`, (a) => a.pid(id, axis, kp, ki, kd));
  }
  pwm(id: NodeId, axis: CalAxis, min: number, max: number): Promise<ActionResult<TuneOutcome>> {
    return this.act(`PWM F${id}`, (a) => a.pwm(id, axis, min, max));
  }
  lim(id: NodeId, axis: CalAxis, minDeg: number, maxDeg: number): Promise<ActionResult<TuneOutcome>> {
    return this.act(`LIM F${id}`, (a) => a.lim(id, axis, minDeg, maxDeg));
  }
  stall(id: NodeId, axis: CalAxis, pwm: number, ms: number): Promise<ActionResult<TuneOutcome>> {
    return this.act(`STALL F${id}`, (a) => a.stall(id, axis, pwm, ms));
  }
  dir(id: NodeId, axis: CalAxis, motorSign: 1 | -1, sensorSign: 1 | -1): Promise<ActionResult<TuneOutcome>> {
    return this.act(`DIR F${id}`, (a) => a.dir(id, axis, motorSign, sensorSign));
  }
  clrstall(id: NodeId, axis: CalAxis): Promise<ActionResult<TuneOutcome>> {
    return this.act(`CLRSTALL F${id}`, (a) => a.clrstall(id, axis));
  }
  save(id: NodeId): Promise<ActionResult<TuneOutcome>> {
    return this.act(`SAVE F${id}`, (a) => a.save(id));
  }
  sgzeroAndSave(id: NodeId, deg: number): Promise<ActionResult<SgResult>> {
    return this.act(`SGZERO F${id}`, (a) => a.sgzeroAndSave(id, deg));
  }
  hasPendingSgSave(): boolean {
    return this.arbiter?.hasPendingSgSave() ?? false;
  }

  calEnter(id: NodeId, axis: CalAxis): Promise<ActionResult<CalOutcome>> {
    return this.act(`CAL ENTER F${id}`, (a) => a.calEnter(id, axis));
  }
  calExit(id: NodeId): Promise<ActionResult<CalOutcome>> {
    return this.act(`CAL EXIT F${id}`, (a) => a.calExit(id));
  }
  startJog(id: NodeId, axis: CalAxis, pwm: number): Promise<ActionResult<void>> {
    return this.act(`CAL JOG F${id}`, (a) => a.startJog(id, axis, pwm));
  }
  stopJog(): Promise<ActionResult<void>> {
    return this.act('CAL JOG release', (a) => a.stopJog());
  }
  calNudge(id: NodeId, axis: CalAxis, pwm: number, ms: number): Promise<ActionResult<CalOutcome>> {
    return this.act(`CAL NUDGE F${id}`, (a) => a.calNudge(id, axis, pwm, ms));
  }
  calCap(id: NodeId, axis: CalAxis, angleDeg: number): Promise<ActionResult<CalOutcome>> {
    return this.act(`CAL CAP F${id}`, (a) => a.calCap(id, axis, angleDeg));
  }
  calSave(id: NodeId, axis: CalAxis): Promise<ActionResult<CalOutcome>> {
    return this.act(`CAL SAVE F${id}`, (a) => a.calSave(id, axis));
  }
  isJogging(): boolean {
    return this.arbiter?.isJogActive() ?? false;
  }

  requestTelem(target: NodeId | 'ALL' | 'OFF'): Promise<ActionResult<void>> {
    return this.act('TELEM', (a) => a.requestTelem(target));
  }
  requestStatus(): Promise<ActionResult<void>> {
    return this.act('STATUS', (a) => a.requestStatus());
  }
  sendRawCommand(line: string): Promise<ActionResult<void>> {
    return this.act('Raw CLI', (a) => a.sendRaw(line));
  }
}
