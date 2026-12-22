// CommandArbiter: mediates every host command over an ITransport (docs/protocol_p1_contract.md).
// P0 = global E-STOP, P1 = tune / calibration / mode, P2 = continuous POS / RAW (coalesced).

import type { NodeStore } from '../core/nodeStore';
import { validateOutgoingLine, type ITransport, type Unsubscribe } from '../transport/types';
import { parseLine } from './parser';
import {
  AXIS_MAX_DEG,
  CAL_POINT_DEG_BY_AXIS,
  MAX_NODE_ID,
  MIN_NODE_ID,
  calPointIndex,
  posBoundsError,
  type CalAxis,
  type CalCmd,
  type CalLine,
  type CalStatus,
  type NodeId,
  type TuneCmd,
  type TuneLine,
  type TuneResult,
} from './types';

export type ArmState = 'DISARMED' | 'ARMED';

export type ArbiterErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DISARMED'
  | 'NOT_CONNECTED'
  | 'BUSY'
  | 'QUEUE_FULL'
  | 'ADMIN_BLOCKED'
  | 'USE_STRUCTURED_API'
  | 'RAW_BLOCKED'
  | 'OBSERVE_ONLY';

/**
 * Who may drive the hardware through this arbiter.
 * 'local' (default): normal operation. 'observe_only': an external owner (e.g. a Unity/VR bridge) controls the
 * link; every local motion/tune/calibration command is refused. P0 emergencyStop() and read-only TELEM/STATUS stay allowed.
 */
export type ControlAuthority = 'local' | 'observe_only';

export class ArbiterError extends Error {
  readonly code: ArbiterErrorCode;
  constructor(code: ArbiterErrorCode, message: string) {
    super(message);
    this.name = 'ArbiterError';
    this.code = code;
  }
}

export const TIMING = {
  POS_FLUSH_MS: 100,
  JOG_STREAM_MS: 70,
  /** Host fallbacks sit above the hub deadlines (1500 ms, 2500 ms for SAVE). */
  TUNE_HOST_TIMEOUT_MS: 2000,
  SAVE_HOST_TIMEOUT_MS: 3000,
  STOP_HOST_TIMEOUT_MS: 2000,
  CAL_TIMEOUT_MS: 800,
  CAL_SAVE_TIMEOUT_MS: 2500,
  SG_STAGE_TIMEOUT_MS: 4000,
  STALE_TTL_MS: 3000,
} as const;

export const MAX_QUEUED_TUNES_PER_NODE = 8;

/** Admin verbs that must never be reachable from the studio (no credential UI). */
export const ADMIN_VERBS: readonly string[] = ['WIFI', 'OTA', 'CH', 'SETWIFI', 'SETID', 'SETCH', 'SCAN', 'REBOOT'];
/** CAL requests that need ARMED; a still-queued one is dropped on disarm. EXIT is cleanup and is never dropped. */
const ARMED_CAL_CMDS: readonly CalCmd[] = ['ENTER', 'NUDGE', 'CAP', 'SAVE'];
const STRUCTURED_ONLY: readonly string[] = [
  'PID', 'PWM', 'LIM', 'STALL', 'DIR', 'SGZERO', 'CLRSTALL', 'SAVE', 'CAL', 'POS', 'RAW', 'MODE', 'STOP',
];

export function isAdminCommand(line: string): boolean {
  const verb = line.trim().split(/[ \t]+/)[0]?.toUpperCase() ?? '';
  return ADMIN_VERBS.includes(verb);
}

export type HostOutcome = 'WRITE_ERROR' | 'PURGED' | 'DISCONNECTED';

export interface TuneOutcome {
  id: NodeId;
  cmd: TuneCmd;
  result: TuneResult | HostOutcome;
  /** True only for a hub-reported ACK. */
  confirmed: boolean;
  txn?: number;
  /** 'hub' = from an @TUNE line; 'host' = produced locally (fallback timeout, purge, write error). */
  source: 'hub' | 'host';
  error?: string;
}

export interface StopResult {
  target: 'ALL' | NodeId;
  /** True only if every expected node returned @TUNE ... cmd=STOP result=ACK. */
  confirmed: boolean;
  outcome: TuneResult | 'WRITE_ERROR' | 'NO_ONLINE_NODES' | 'DISCONNECTED';
  expected: NodeId[];
  nodes: Record<number, TuneResult>;
  error?: string;
}

export interface CalOutcome {
  id: NodeId;
  cmd: CalCmd;
  ok: boolean;
  status: CalStatus | 'TIMEOUT' | HostOutcome;
  line?: CalLine;
  error?: string;
}

export type SgOutcome =
  | 'SAVED'
  | 'SGZERO_REJECTED'
  | 'SGZERO_TIMEOUT'
  | 'SAVE_REJECTED'
  | 'SAVE_TIMEOUT'
  | 'WRITE_ERROR'
  | 'CANCELLED';

export interface SgResult {
  id: NodeId;
  deg: number;
  outcome: SgOutcome;
  /** True only after SAVE ACK. */
  persisted: boolean;
  /** SGZERO took effect in RAM but was not persisted. */
  ramOnly: boolean;
  reason?: string;
}

export const MIN_POS_FLUSH_INTERVAL_MS = 10;
export const MAX_POS_FLUSH_INTERVAL_MS = 1000;

/**
 * Hub CLI forms that sendRaw() still accepts in 'observe_only' (compared after whitespace normalisation). Only
 * non-destructive monitoring: `TELEM <1-5|ALL>` can merely ENABLE a telemetry stream, whereas `TELEM OFF` disables
 * hub-wide telemetry and would blind the external controller that owns the link, so it is blocked like any other
 * mutating form.
 */
const OBSERVE_ONLY_RAW_RE = /^(?:STATUS|HELP|\?|TELEM (?:ALL|[1-5]))$/i;

/** The complete sendRaw() allowlist in 'local' authority (read-only / diagnostic forms only). */
const LOCAL_RAW_RE = /^(?:STATUS|HELP|\?|TELEM (?:ALL|[1-5]|OFF))$/i;

export interface ArbiterOptions {
  store?: NodeStore;
  /** P2 (POS/RAW) coalescing flush interval in ms: integer 10..1000, default TIMING.POS_FLUSH_MS (100 ms = 10 Hz). */
  posFlushIntervalMs?: number;
  /** Optional per-node dispatch gate for buffered POS/RAW: `false` cancels that node's queued motion instead. */
  canSendMotion?: (id: NodeId) => boolean;
}

interface PendingTune {
  id: NodeId;
  cmd: TuneCmd;
  line: string;
  timeoutMs: number;
  resolve: (o: TuneOutcome) => void;
  timer: ReturnType<typeof setTimeout> | null;
  sent: boolean;
  done: boolean;
  /** Aborts the frame if it is still queued in the transport (never reached the wire). */
  abort: AbortController;
  /** True once the bytes were handed to the transport's writer; only then can the hub answer. */
  wireStarted: boolean;
}

interface NodeSlot {
  inFlight: PendingTune | null;
  queue: PendingTune[];
  /** An early-cancelled (non-STOP) in-flight tune whose hub reply is still owed; blocks the next send. */
  draining: { cmd: TuneCmd; timer: ReturnType<typeof setTimeout> } | null;
}

/** until_stop: swallow any reply; timeout_only (after a STOP reply): swallow only a late TIMEOUT. */
type StaleMode = 'until_stop' | 'timeout_only';

interface StopWait {
  target: 'ALL' | NodeId;
  expected: NodeId[];
  /**
   * Nodes that may answer this STOP: the target for a targeted STOP; for a broadcast, every node not known offline
   * (plus nodes that report online while the waiter is open). A broadcast reply from a node outside `expected` is still
   * owned by this waiter, so it can never confirm a later targeted STOP.
   */
  candidates: Set<NodeId>;
  /** Registers replies still owed to this STOP in `staleStops` (idempotent; set by emergencyStop). */
  quarantineUnanswered: () => void;
  replies: Map<NodeId, TuneResult>;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
  /** True once the STOP bytes were handed to the transport's writer; a hub reply cannot answer an unwritten STOP. */
  wireStarted: boolean;
  resolve: (r: StopResult) => void;
}

/** A `MODE <id|ALL> PID|RAW` write that may still be queued in the transport (non-mock transports only). */
interface PendingModeWrite {
  target: NodeId | 'ALL';
  abort: AbortController;
  wireStarted: boolean;
}

/** A local-only, non-motion write (e.g. `TELEM OFF`) that may still be queued in the transport (non-mock only). */
interface PendingLocalWrite {
  abort: AbortController;
  wireStarted: boolean;
}

/** A STOP reply the host may still receive after its waiter timed out; `inFlight` while the STOP write is unsettled. */
interface StaleStop {
  id: NodeId;
  at: number;
  inFlight: boolean;
}

interface PendingCal {
  id: NodeId;
  cmd: CalCmd;
  axis?: CalAxis;
  point?: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (o: CalOutcome) => void;
  abort: AbortController;
  wireStarted: boolean;
}

interface StaleCal {
  id: NodeId;
  cmd: CalCmd;
  axis?: CalAxis;
  point?: number;
  at: number;
}

interface SgState {
  id: NodeId;
  deg: number;
  stage: 'SGZERO' | 'SAVE';
  acked: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  current: PendingTune | null;
  resolve: (r: SgResult) => void;
}

interface JogState {
  id: NodeId;
  axis: CalAxis;
  pwm: number;
  /** A jog write is outstanding; the stream never queues overlapping writes. */
  sending: boolean;
  timer: ReturnType<typeof setInterval>;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function fmt(n: number): string {
  return String(parseFloat(n.toFixed(4)));
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Runs a subscriber so neither a synchronous throw nor a rejected returned promise can escape (delivery stays synchronous). */
function invokeIsolated<T>(cb: (arg: T) => void, arg: T): void {
  try {
    const res: unknown = cb(arg);
    if (typeof (res as PromiseLike<unknown> | null | undefined)?.then === 'function') {
      (res as PromiseLike<unknown>).then(undefined, () => {
        /* isolate async subscriber rejection */
      });
    }
  } catch {
    /* isolate subscriber error */
  }
}

function reqNodeId(id: number): void {
  if (!Number.isInteger(id) || id < MIN_NODE_ID || id > MAX_NODE_ID) {
    throw new ArbiterError('INVALID_ARGUMENT', `node id must be an integer ${MIN_NODE_ID}..${MAX_NODE_ID}`);
  }
}

function reqAxis(axis: string): void {
  if (axis !== 'A' && axis !== 'B') throw new ArbiterError('INVALID_ARGUMENT', 'axis must be A or B');
}

function reqFinite(name: string, v: number): void {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new ArbiterError('INVALID_ARGUMENT', `${name} must be a finite number`);
  }
}

function reqIntRange(name: string, v: number, lo: number, hi: number): void {
  if (!Number.isInteger(v) || v < lo || v > hi) {
    throw new ArbiterError('INVALID_ARGUMENT', `${name} must be an integer ${lo}..${hi}`);
  }
}

export class CommandArbiter {
  private arm: ArmState = 'DISARMED';
  private readonly store?: NodeStore;
  private readonly unsubs: Unsubscribe[] = [];
  private readonly armCbs = new Set<(s: ArmState) => void>();
  private readonly errCbs = new Set<(e: Error) => void>();
  private readonly onlineNodes = new Set<NodeId>();
  /** Nodes whose latest telemetry said online=0; every other node may still answer a broadcast STOP. */
  private readonly knownOfflineNodes = new Set<NodeId>();
  private readonly slots = new Map<NodeId, NodeSlot>();
  private stale: Array<{ id: NodeId; cmd: TuneCmd; at: number; mode: StaleMode }> = [];
  private staleStops: StaleStop[] = [];
  private staleCals: StaleCal[] = [];
  private resetting = false;
  private stateGen = 0;
  private stopWritesInFlight = 0;
  private stopWriteFaulted = false;
  /** A broadcast STOP ended without confirmation: the whole hub may not be stopped. Cleared only by a confirmed STOP ALL. */
  private stopUnconfirmedAll = false;
  /** Nodes whose latest STOP ended without confirmation. Cleared only by a confirmed STOP covering the node. */
  private readonly stopUnconfirmedNodes = new Set<NodeId>();
  private jogGen = 0;
  private jogPendingId: NodeId | null = null;
  private jogAbort: AbortController | null = null;
  private p2Gen = 0;
  private readonly p2InFlight = new Set<string>();
  private readonly nodeAborts = new Map<NodeId, AbortController>();
  private stops: StopWait[] = [];
  private readonly cals = new Map<string, PendingCal>();
  private jog: JogState | null = null;
  private sg: SgState | null = null;
  private targetNode: NodeId | null = null;
  private activeAxis: CalAxis = 'A';
  private readonly p2 = new Map<string, string>();
  /** Per-key P2 bookkeeping so flushMotionKey() can prove the latest buffered frame was written. */
  private readonly p2Seq = new Map<string, number>();
  private readonly p2FlushedSeq = new Map<string, number>();
  private readonly p2LastError = new Map<string, Error>();
  private readonly p2Flights = new Map<string, Promise<void>>();
  private readonly canSendMotion?: (id: NodeId) => boolean;
  private p2Timer: ReturnType<typeof setInterval> | null = null;
  private authority: ControlAuthority = 'local';
  private readonly authorityCbs = new Set<(a: ControlAuthority) => void>();
  private readonly posFlushMs: number;
  private readonly modeWrites = new Set<PendingModeWrite>();
  private readonly localWrites = new Set<PendingLocalWrite>();
  /** Authority transitions committed but not yet delivered to subscribers (strict FIFO commit order). */
  private readonly pendingAuthorityEvents: ControlAuthority[] = [];
  private notifyingAuthority = false;

  constructor(
    private readonly transport: ITransport,
    options: ArbiterOptions = {},
  ) {
    // Validated before any transport subscription so a bad option leaves no listeners behind.
    // Only `undefined` selects the default: an explicit null must fail validation instead of becoming 100 ms.
    const flushMs = options.posFlushIntervalMs === undefined ? TIMING.POS_FLUSH_MS : options.posFlushIntervalMs;
    reqIntRange('posFlushIntervalMs', flushMs, MIN_POS_FLUSH_INTERVAL_MS, MAX_POS_FLUSH_INTERVAL_MS);
    this.posFlushMs = flushMs;
    this.store = options.store;
    this.canSendMotion = options.canSendMotion;
    this.unsubs.push(transport.onLine((l) => this.onLine(l)));
    this.unsubs.push(transport.onStateChange((c) => this.onState(c)));
    if (transport.isConnected()) this.onState(true);
  }

  // ---- lifecycle -------------------------------------------------------------------------

  getArmState(): ArmState {
    return this.arm;
  }

  getOnlineNodes(): NodeId[] {
    return [...this.onlineNodes].sort((a, b) => a - b);
  }

  onArmStateChange(cb: (s: ArmState) => void): Unsubscribe {
    this.armCbs.add(cb);
    return () => this.armCbs.delete(cb);
  }

  onError(cb: (e: Error) => void): Unsubscribe {
    this.errCbs.add(cb);
    return () => this.errCbs.delete(cb);
  }

  getPosFlushIntervalMs(): number {
    return this.posFlushMs;
  }

  // ---- control authority -------------------------------------------------------------------

  getControlAuthority(): ControlAuthority {
    return this.authority;
  }

  onControlAuthorityChange(cb: (a: ControlAuthority) => void): Unsubscribe {
    this.authorityCbs.add(cb);
    return () => this.authorityCbs.delete(cb);
  }

  /**
   * Switches who may command the hardware. Idempotent (no event when unchanged). Entering 'observe_only' synchronously
   * disarms (dropping buffered/unsent POS/RAW), cancels a pending SGZERO -> SAVE (its promise resolves CANCELLED /
   * OBSERVE_ONLY), purges unsent tunes, and releases an active CAL JOG with `pwm 0`. Returning to 'local' never arms
   * motion and never replays anything. P0 emergencyStop() is never gated by authority.
   */
  setControlAuthority(authority: ControlAuthority): void {
    if (authority !== 'local' && authority !== 'observe_only') {
      throw new ArbiterError('INVALID_ARGUMENT', "authority must be 'local' or 'observe_only'");
    }
    if (authority === this.authority) return;
    this.authority = authority; // committed first: re-entrant callers already see the new authority
    // Re-entrant transitions (from an arm-state or authority listener) are committed immediately but delivered by the
    // outermost call in commit order, so subscribers never observe 'local' before the 'observe_only' that preceded it.
    this.pendingAuthorityEvents.push(authority);
    const outer = !this.notifyingAuthority;
    this.notifyingAuthority = true;
    try {
      if (authority === 'observe_only') this.enterObserveOnly();
      if (!outer) return;
      while (this.pendingAuthorityEvents.length > 0) {
        const next = this.pendingAuthorityEvents.shift() as ControlAuthority;
        for (const cb of [...this.authorityCbs]) invokeIsolated(cb, next);
      }
    } finally {
      if (outer) {
        this.pendingAuthorityEvents.length = 0;
        this.notifyingAuthority = false;
      }
    }
  }

  private enterObserveOnly(): void {
    // The jog release is the only asynchronous step. Its rejection is always handled: a write failure while still
    // connected is reported, a failure because the link is gone is expected and ignored.
    this.stopJog().catch((e) => {
      if (this.transport.isConnected()) this.report(e);
    });
    // Clears buffered POS/RAW and aborts unsent motion frames and unsent MODE PID|RAW writes.
    const armChanged = this.setArm('DISARMED', false);
    this.abortUnwrittenLocalWrites(); // e.g. a queued TELEM OFF must not reach the wire after the handoff
    // Purge every tune that has not been written yet BEFORE cancelling the SGZERO -> SAVE sequence: cancelling frees the
    // slot, and nothing queued behind it may be transmitted after the authority change (pumpSlot also refuses to run).
    for (const slot of this.slots.values()) {
      for (const p of slot.queue.splice(0)) this.finishTune(p, 'PURGED', 'host');
      if (slot.inFlight && !slot.inFlight.wireStarted && slot.inFlight !== this.sg?.current) {
        this.finishTune(slot.inFlight, 'PURGED', 'host');
      }
    }
    this.cancelSg('OBSERVE_ONLY');
    for (const pc of [...this.cals.values()]) {
      if (!pc.wireStarted) this.resolveCal(pc, 'PURGED'); // unwritten CAL frame: aborted, never transmitted
    }
    if (armChanged) this.notifyArm('DISARMED');
  }

  /** Aborts `MODE <id|ALL> PID|RAW` writes that are still queued in the transport (written ones cannot be recalled). */
  private abortUnwrittenModes(target: 'ALL' | NodeId = 'ALL'): void {
    for (const mw of [...this.modeWrites]) {
      if (!mw.wireStarted && (target === 'ALL' || mw.target === 'ALL' || mw.target === target)) {
        mw.abort.abort();
        this.modeWrites.delete(mw);
      }
    }
  }

  /** Resolves CAL requests of these kinds that are still queued in the transport as PURGED; written ones stay. */
  private abortUnwrittenCals(cmds: readonly CalCmd[], target: 'ALL' | NodeId = 'ALL'): void {
    for (const pc of [...this.cals.values()]) {
      if (cmds.includes(pc.cmd) && !pc.wireStarted && (target === 'ALL' || pc.id === target)) {
        this.resolveCal(pc, 'PURGED');
      }
    }
  }

  /** Tracks a local-only non-motion write so an authority switch can abort it while it is still queued in the transport. */
  private sendLocalOnlyLine(line: string): Promise<void> {
    if (this.transport.kind === 'mock') return this.transport.sendLine(line); // a mock hub sees the line synchronously
    const lw: PendingLocalWrite = { abort: new AbortController(), wireStarted: false };
    this.localWrites.add(lw);
    return this.transport
      .sendLine(line, {
        signal: lw.abort.signal,
        onWriteStart: () => {
          lw.wireStarted = true;
        },
      })
      .finally(() => {
        this.localWrites.delete(lw);
      });
  }

  private abortUnwrittenLocalWrites(): void {
    for (const lw of [...this.localWrites]) {
      if (!lw.wireStarted) {
        lw.abort.abort();
        this.localWrites.delete(lw);
      }
    }
  }

  private requireLocal(): void {
    if (this.authority !== 'local') {
      throw new ArbiterError('OBSERVE_ONLY', 'control authority is observe_only: local commands are blocked');
    }
  }

  async connect(): Promise<void> {
    await this.transport.connect();
  }

  async disconnect(): Promise<void> {
    await this.transport.disconnect();
  }

  dispose(): void {
    for (const u of this.unsubs.splice(0)) u();
    this.resetAll();
  }

  /** Explicit opt-in for POS/RAW/MODE PID|RAW/jog/nudge. Never done implicitly, never replays setpoints. */
  armMotion(): void {
    this.requireLocal();
    this.requireConnected();
    // A STOP that is unconfirmed, still being written, or whose write failed means the hub may not be stopped.
    if (
      this.stops.length > 0 ||
      this.stopWritesInFlight > 0 ||
      this.stopWriteFaulted ||
      this.stopUnconfirmedAll ||
      this.stopUnconfirmedNodes.size > 0
    ) {
      throw new ArbiterError('BUSY', 'cannot arm motion while an emergency stop is pending or unconfirmed');
    }
    if (this.p2Timer === null) {
      this.p2Timer = setInterval(() => this.flushP2(), this.posFlushMs);
    }
    this.setArm('ARMED');
  }

  /** Leaves the armed state and drops buffered setpoints; does not command the nodes. */
  async disarmMotion(): Promise<void> {
    this.setArm('DISARMED');
    await this.stopJog();
  }

  /** Commits the arm state. Returns true if it changed; listeners run only when `notify` is true. */
  private setArm(s: ArmState, notify = true): boolean {
    if (s === 'DISARMED') {
      this.jogGen++; // invalidate any startJog() that is suspended on an await
      if (this.p2Timer !== null) clearInterval(this.p2Timer);
      this.p2Timer = null;
      this.p2.clear();
      this.p2Seq.clear();
      this.p2FlushedSeq.clear();
      this.p2LastError.clear();
      this.abortMotion('ALL'); // unsent POS/RAW frames must not reach the wire after disarm
      this.abortUnwrittenModes('ALL'); // ...nor a still-queued MODE PID|RAW (disarm, E-STOP, observe_only, reset)
      // ...nor a still-queued CAL ENTER|NUDGE|CAP|SAVE. resetAll() resolves every pending CAL as DISCONNECTED instead.
      if (!this.resetting) this.abortUnwrittenCals(ARMED_CAL_CMDS);
    }
    if (this.arm === s) return false;
    this.arm = s;
    if (notify) this.notifyArm(s);
    return true;
  }

  /**
   * Invalidates in-progress P2 flushes and aborts motion frames that are still queued in the transport.
   * Frames already handed to the writer cannot be recalled (their outcome is uncertain).
   */
  private abortMotion(target: 'ALL' | NodeId = 'ALL'): void {
    if (target === 'ALL') {
      this.p2Gen++;
      for (const c of this.nodeAborts.values()) c.abort();
      this.nodeAborts.clear();
      this.p2InFlight.clear();
      this.p2Flights.clear();
      return;
    }
    const c = this.nodeAborts.get(target);
    if (c) {
      c.abort();
      this.nodeAborts.delete(target);
    }
    this.p2InFlight.delete(`POS:${target}`);
    this.p2InFlight.delete(`RAW:${target}`);
    this.p2Flights.delete(`POS:${target}`);
    this.p2Flights.delete(`RAW:${target}`);
  }

  /** Purges buffered P2 frames and aborts unwritten transport motion / MODE PID|RAW writes for one node. */
  cancelNodeMotion(id: NodeId): void {
    reqNodeId(id);
    for (const key of [`POS:${id}`, `RAW:${id}`]) {
      this.p2.delete(key);
      this.p2LastError.delete(key);
    }
    this.abortMotion(id);
    this.abortUnwrittenModes(id);
  }

  /** Listener errors are isolated so they can never abort a safety path. */
  private notifyArm(s: ArmState): void {
    for (const cb of [...this.armCbs]) invokeIsolated(cb, s);
  }

  private requireConnected(): void {
    if (!this.transport.isConnected()) throw new ArbiterError('NOT_CONNECTED', 'transport is not connected');
  }

  private requireArmed(): void {
    if (this.arm !== 'ARMED') throw new ArbiterError('DISARMED', 'motion is DISARMED: call armMotion() first');
  }

  private onState(connected: boolean): void {
    // Connect and disconnect both land in DISARMED with nothing replayed.
    this.resetAll();
    if (connected) {
      // A subscriber that ran earlier may already have disconnected: never write telemetry to a closed session.
      if (this.transport.isConnected()) this.transport.sendLine('TELEM ALL').catch((e) => this.report(e));
    } else {
      this.store?.markAllOffline();
    }
  }

  private resetAll(): void {
    this.resetting = true; // no queue pumping while state is being torn down
    this.stateGen++; // detaches write-completion bookkeeping of the previous session
    this.stopWritesInFlight = 0;
    this.stopWriteFaulted = false;
    this.stopUnconfirmedAll = false;
    this.stopUnconfirmedNodes.clear();
    let armChanged = false;
    try {
      this.stopJogLocal();
      armChanged = this.setArm('DISARMED', false); // also aborts unwritten MODE PID|RAW writes
      this.modeWrites.clear();
      this.abortUnwrittenLocalWrites();
      this.localWrites.clear();
      const sg = this.sg;
      if (sg) this.endSg(sg, 'CANCELLED');
      this.purgeTunes('ALL', 'DISCONNECTED', false);
      for (const w of [...this.stops]) this.settleStop(w, 'DISCONNECTED');
      for (const pc of [...this.cals.values()]) this.resolveCal(pc, 'DISCONNECTED');
      this.stale = [];
      this.staleStops = [];
      this.staleCals = [];
      this.onlineNodes.clear();
      this.knownOfflineNodes.clear();
    } finally {
      this.resetting = false;
    }
    if (armChanged) this.notifyArm('DISARMED');
  }

  private report(e: unknown): void {
    const err = e instanceof Error ? e : new Error(String(e));
    for (const cb of [...this.errCbs]) invokeIsolated(cb, err);
  }

  // ---- incoming ---------------------------------------------------------------------------

  private onLine(raw: string): void {
    const p = parseLine(raw);
    // Arbiter state is updated BEFORE store subscribers run, so a synchronous subscriber that calls
    // emergencyStop() already sees this node as online and the command state consistent.
    try {
      if (p.kind === 'telem') {
        if (p.online) {
          this.onlineNodes.add(p.id);
          this.knownOfflineNodes.delete(p.id);
          // A node that comes online while a broadcast STOP is open may answer it.
          for (const w of this.stops) if (!w.settled && w.target === 'ALL') w.candidates.add(p.id);
        } else {
          this.onlineNodes.delete(p.id);
          this.knownOfflineNodes.add(p.id);
        }
      } else if (p.kind === 'tune') {
        this.onTune(p);
      } else if (p.kind === 'cal') {
        this.onCal(p);
      }
    } finally {
      this.store?.ingest(p);
    }
  }

  // ---- P1: per-node single in-flight tune scheduler ------------------------------------------

  /** Queues a tune line for a node. At most one tune per node is in flight; others wait in FIFO order. */
  private submitTune(
    id: NodeId,
    cmd: TuneCmd,
    line: string,
    onCreate?: (p: PendingTune) => void,
  ): Promise<TuneOutcome> {
    this.requireLocal();
    reqNodeId(id);
    this.requireConnected();
    const v = validateOutgoingLine(line);
    if (!v.ok) throw new ArbiterError('INVALID_ARGUMENT', `invalid line: ${v.reason}`);
    let slot = this.slots.get(id);
    if (!slot) {
      slot = { inFlight: null, queue: [], draining: null };
      this.slots.set(id, slot);
    }
    if (slot.queue.length >= MAX_QUEUED_TUNES_PER_NODE) {
      throw new ArbiterError('QUEUE_FULL', `tune queue for node ${id} is full`);
    }
    return new Promise<TuneOutcome>((resolve) => {
      const p: PendingTune = {
        id, cmd, line, resolve, timer: null, sent: false, done: false,
        abort: new AbortController(), wireStarted: false,
        timeoutMs: cmd === 'SAVE' ? TIMING.SAVE_HOST_TIMEOUT_MS : TIMING.TUNE_HOST_TIMEOUT_MS,
      };
      onCreate?.(p);
      (slot as NodeSlot).queue.push(p);
      this.pumpSlot(id);
    });
  }

  private pumpSlot(id: NodeId): void {
    if (this.resetting || this.authority !== 'local') return; // observe_only: nothing queued may reach the wire
    const slot = this.slots.get(id);
    if (!slot || slot.inFlight || slot.draining) return;
    while (slot.queue.length > 0) {
      const p = slot.queue.shift() as PendingTune;
      if (p.done) continue; // cancelled while queued: never transmit it
      slot.inFlight = p;
      p.sent = true;
      // A queued serial writer may hold the frame for a while: the hub cannot answer until it is written.
      p.wireStarted = this.transport.kind === 'mock';
      p.timer = setTimeout(() => this.finishTune(p, 'TIMEOUT', 'host'), p.timeoutMs);
      this.transport
        .sendLine(p.line, {
          signal: p.abort.signal,
          onWriteStart: () => {
            p.wireStarted = true;
          },
        })
        .catch((e) => {
          if (!p.done) this.finishTune(p, 'WRITE_ERROR', 'host', undefined, errMsg(e));
        });
      return;
    }
  }

  /**
   * Resolves a tune. `holdDrain` is used when an already-sent tune is abandoned WITHOUT a STOP (e.g. an
   * SGZERO/SAVE sequence cancelled): its hub reply is still owed, so the slot stays blocked until that
   * reply arrives (or a host deadline passes) and it can never be mistaken for a newer tune's reply.
   */
  private finishTune(
    p: PendingTune,
    result: TuneOutcome['result'],
    source: 'hub' | 'host',
    txn?: number,
    error?: string,
    holdDrain = false,
  ): void {
    if (p.done) return;
    p.done = true;
    if (p.timer !== null) clearTimeout(p.timer);
    p.timer = null;
    // A locally-resolved tune that is still queued in the transport must never reach the wire later.
    if (source === 'host') p.abort.abort();
    // The next queued tune is pumped only AFTER the sequence state and the caller's promise are settled (see below).
    let shouldPump = false;
    const slot = this.slots.get(p.id);
    if (slot) {
      if (slot.inFlight === p) {
        slot.inFlight = null;
        if (!this.resetting) {
          if (holdDrain && p.wireStarted && source === 'host') {
            // Hold the slot only if the abandoned command really went out and a hub reply is still owed.
            const drainMs = p.cmd === 'SAVE' ? TIMING.SAVE_HOST_TIMEOUT_MS : TIMING.TUNE_HOST_TIMEOUT_MS;
            const cmd = p.cmd;
            const id = p.id;
            slot.draining = {
              cmd,
              timer: setTimeout(() => {
                if (slot.draining?.cmd !== cmd) return;
                slot.draining = null; // deadline passed: no reply is coming; do not swallow later replies
                this.pumpSlot(id);
              }, drainMs),
            };
          } else {
            shouldPump = true;
          }
        }
      } else {
        const idx = slot.queue.indexOf(p);
        if (idx >= 0) slot.queue.splice(idx, 1);
      }
    }
    const outcome: TuneOutcome = {
      id: p.id,
      cmd: p.cmd,
      result,
      confirmed: result === 'ACK' && source === 'hub',
      txn,
      source,
      error,
    };
    // Record the SGZERO -> SAVE stage result NOW (still before NodeStore subscribers run), not in a later microtask.
    if (this.sg && this.sg.current === p) this.syncSgOnTuneFinish(this.sg, p.cmd, outcome);
    p.resolve(outcome);
    // pumpSlot() may write synchronously and a synchronous reply may re-enter (e.g. an authority switch): by now the
    // finished stage is already recorded, so the re-entrant cancel sees the correct sequence state.
    if (shouldPump) this.pumpSlot(p.id);
  }

  /**
   * Resolves queued / in-flight tunes locally for one node or all. With `markStale`, sent tunes (and a
   * draining one) are remembered as `until_stop` so their late hub replies are not mistaken for newer ones.
   */
  private purgeTunes(target: 'ALL' | NodeId, result: 'PURGED' | 'DISCONNECTED', markStale: boolean): void {
    const now = Date.now();
    for (const [id, slot] of [...this.slots]) {
      if (target !== 'ALL' && id !== target) continue;
      if (slot.draining) {
        clearTimeout(slot.draining.timer);
        if (markStale) this.stale.push({ id, cmd: slot.draining.cmd, at: now, mode: 'until_stop' });
        slot.draining = null;
      }
      const queued = slot.queue.splice(0);
      const flying = slot.inFlight;
      slot.inFlight = null;
      this.slots.delete(id);
      if (flying && flying.wireStarted && !flying.done && markStale) {
        this.stale.push({ id, cmd: flying.cmd, at: now, mode: 'until_stop' });
      }
      for (const p of [...queued, ...(flying ? [flying] : [])]) this.finishTune(p, result, 'host');
    }
  }

  private takeStale(id: NodeId, cmd: TuneCmd, result: TuneResult): boolean {
    const now = Date.now();
    this.stale = this.stale.filter((s) => now - s.at <= TIMING.STALE_TTL_MS);
    const i = this.stale.findIndex(
      (s) =>
        s.id === id &&
        s.cmd === cmd &&
        (s.mode === 'until_stop' || (s.mode === 'timeout_only' && result === 'TIMEOUT')),
    );
    if (i < 0) return false;
    this.stale.splice(i, 1);
    return true;
  }

  private onTune(t: TuneLine): void {
    if (t.cmd === 'STOP') {
      // Once the node has answered a STOP, only a late TIMEOUT of the purged tune can still arrive.
      for (const s of this.stale) if (s.id === t.id && s.mode === 'until_stop') s.mode = 'timeout_only';
      const now = Date.now();
      // An entry whose STOP write is still unsettled cannot have expired: its reply may only arrive after the write ends.
      this.staleStops = this.staleStops.filter((s) => s.inFlight || now - s.at <= TIMING.STALE_TTL_MS);
      const si = this.staleStops.findIndex((s) => s.id === t.id);
      if (si >= 0) {
        this.staleStops.splice(si, 1); // reply to a STOP that already timed out on the host
        return;
      }
      // The node has now answered STOP, so any CAL reply quarantined for it can no longer arrive.
      this.staleCals = this.staleCals.filter((s) => s.id !== t.id);
      // Each STOP reply is consumed by exactly one waiter. Waiters that explicitly expect this node go first,
      // so an unsettled STOP ALL (e.g. with no known online nodes) cannot starve a targeted STOP.
      // Only a STOP whose bytes were handed to the writer can be answered: an old reply must not confirm a queued one.
      // A broadcast owns the replies of every node that may answer it (`candidates`), not only of `expected`, so a
      // late broadcast reply from a node outside the initial snapshot cannot confirm a later targeted STOP. Owners are
      // served in FIFO order. A broadcast with nothing expected can never confirm, so it only matches as a last resort.
      const owns = (x: StopWait): boolean =>
        !x.settled &&
        x.wireStarted &&
        !x.replies.has(t.id) &&
        (x.target === t.id ||
          x.expected.includes(t.id) ||
          (x.target === 'ALL' && x.expected.length > 0 && (x.candidates.has(t.id) || this.onlineNodes.has(t.id))));
      const w =
        this.stops.find(owns) ??
        this.stops.find(
          (x) =>
            !x.settled &&
            x.wireStarted &&
            !x.replies.has(t.id) &&
            x.target === 'ALL' &&
            (x.candidates.has(t.id) || this.onlineNodes.has(t.id)),
        );
      if (w) this.recordStop(w, t);
      return;
    }
    const slot = this.slots.get(t.id);
    if (slot?.draining && slot.draining.cmd === t.cmd) {
      clearTimeout(slot.draining.timer);
      slot.draining = null;
      this.pumpSlot(t.id);
      return;
    }
    if (this.takeStale(t.id, t.cmd, t.result)) return;
    const p = slot?.inFlight;
    if (p && !p.done && p.wireStarted && p.cmd === t.cmd) this.finishTune(p, t.result, 'hub', t.txn);
  }

  // ---- P0: global E-STOP --------------------------------------------------------------------

  /**
   * Immediate, queue-bypassing STOP. Resolves ONLY after matching @TUNE ... cmd=STOP line(s), a host
   * fallback timeout, a write failure, or a disconnect. A resolved sendLine is never a confirmation.
   */
  emergencyStop(target: 'ALL' | NodeId = 'ALL'): Promise<StopResult> {
    if (target !== 'ALL') reqNodeId(target);
    // Internal state first, with NO external callbacks: a throwing listener must never delay the STOP.
    this.stopJogLocal();
    this.purgeTunes(target, 'PURGED', true);
    if (this.sg && (target === 'ALL' || this.sg.id === target)) this.cancelSg();
    for (const pc of [...this.cals.values()]) {
      if (target === 'ALL' || pc.id === target) this.resolveCal(pc, 'PURGED');
    }
    const armChanged = this.setArm('DISARMED', false);
    const expected = target === 'ALL' ? this.getOnlineNodes() : [target];
    // Who may answer: the target, or for a broadcast every node not known to be offline (telemetry may be incomplete).
    const candidates = new Set<NodeId>(expected);
    if (target === 'ALL') {
      for (let id = MIN_NODE_ID; id <= MAX_NODE_ID; id++) if (!this.knownOfflineNodes.has(id)) candidates.add(id);
    }
    const result = new Promise<StopResult>((resolve) => {
      const w: StopWait = {
        target,
        expected,
        candidates,
        quarantineUnanswered: () => undefined, // replaced below once the closure state exists
        replies: new Map(),
        timer: null,
        settled: false,
        wireStarted: this.transport.kind === 'mock', // a mock hub sees the line synchronously
        resolve,
      };
      this.stops.push(w);
      const sGen = this.stateGen;
      let writeSettled = this.transport.kind === 'mock';
      const ownedStale: StaleStop[] = [];
      let quarantined = false;
      // Replies to this STOP may still arrive after its waiter is gone; remember them so they are not given to a newer
      // STOP. Only a STOP that really reached the wire owes replies, so a still-queued one registers when it starts.
      const quarantineUnanswered = (): void => {
        if (quarantined || this.stateGen !== sGen) return;
        quarantined = true;
        const now = Date.now();
        const ids =
          w.target === 'ALL' ? new Set<NodeId>([...w.candidates, ...w.expected, ...this.onlineNodes]) : w.expected;
        for (const id of ids) {
          if (w.replies.has(id)) continue;
          const entry: StaleStop = { id, at: now, inFlight: !writeSettled };
          ownedStale.push(entry);
          this.staleStops.push(entry);
        }
      };
      w.quarantineUnanswered = quarantineUnanswered;
      w.timer = setTimeout(() => {
        if (w.wireStarted) quarantineUnanswered();
        this.settleStop(w, 'TIMEOUT');
      }, TIMING.STOP_HOST_TIMEOUT_MS);
      // Track the STOP write itself: while it is stalled or failed, the hub may not have been stopped, so
      // armMotion() stays blocked even after the host-side confirmation window has expired.
      this.stopWritesInFlight++;
      this.transport
        .sendLine(target === 'ALL' ? 'STOP' : `STOP ${target}`, {
          onWriteStart: () => {
            w.wireStarted = true;
            if (w.settled) quarantineUnanswered();
          },
        })
        // A completed write is NOT a confirmation: stopWriteFaulted / the unconfirmed latches are cleared only by a
        // confirmed STOP (see settleStop), never merely because some STOP write resolved.
        .catch((e) => {
          if (this.stateGen === sGen) this.stopWriteFaulted = true;
          if (w.wireStarted) quarantineUnanswered();
          this.settleStop(w, 'WRITE_ERROR', errMsg(e));
        })
        .finally(() => {
          writeSettled = true;
          if (this.stateGen === sGen) {
            this.stopWritesInFlight--;
            const settledAt = Date.now();
            for (const entry of ownedStale) {
              entry.inFlight = false; // the TTL window now starts from the moment the write settled
              entry.at = settledAt;
            }
          }
        });
    });
    if (armChanged) this.notifyArm('DISARMED'); // only after STOP has been handed to the transport
    return result;
  }

  private recordStop(w: StopWait, t: TuneLine): void {
    if (w.settled) return;
    if (w.target !== 'ALL' && w.target !== t.id) return;
    w.replies.set(t.id, t.result);
    if (w.expected.length > 0 && w.expected.every((id) => w.replies.has(id))) this.settleStop(w);
  }

  private settleStop(w: StopWait, forced?: StopResult['outcome'], error?: string): void {
    if (w.settled) return;
    w.settled = true;
    if (w.timer !== null) clearTimeout(w.timer);
    this.stops = this.stops.filter((x) => x !== w);
    const nodes: Record<number, TuneResult> = {};
    for (const [id, r] of w.replies) nodes[id] = r;
    const results = w.expected.map((id) => w.replies.get(id));
    // Every expected node must ACK, and no recorded reply (even from an unexpected node) may be non-ACK.
    const allRepliesAck = [...w.replies.values()].every((r) => r === 'ACK');
    const allAck = w.expected.length > 0 && results.every((r) => r === 'ACK') && allRepliesAck;
    let outcome: StopResult['outcome'];
    if (forced === 'WRITE_ERROR' || forced === 'DISCONNECTED') outcome = forced;
    else if (w.expected.length === 0) outcome = 'NO_ONLINE_NODES';
    else if (allAck) outcome = 'ACK';
    else if (results.includes('REJECTED') || [...w.replies.values()].includes('REJECTED')) outcome = 'REJECTED';
    else outcome = 'TIMEOUT';
    const confirmed = allAck && outcome === 'ACK';
    if (forced !== 'DISCONNECTED') {
      // Replies still owed to a STOP that reached the wire must not confirm a newer STOP.
      if (w.wireStarted) w.quarantineUnanswered();
      // Motion stays blocked until a confirmed STOP covers whatever this one left unconfirmed.
      if (confirmed) {
        if (w.target === 'ALL') {
          this.stopWriteFaulted = false;
          this.stopUnconfirmedAll = false;
          for (const id of w.expected) this.stopUnconfirmedNodes.delete(id);
          for (const id of [...this.stopUnconfirmedNodes]) {
            if (!this.onlineNodes.has(id)) this.stopUnconfirmedNodes.delete(id);
          }
        } else {
          this.stopUnconfirmedNodes.delete(w.target);
          if (!this.stopUnconfirmedAll && this.stopUnconfirmedNodes.size === 0) this.stopWriteFaulted = false;
        }
      } else if (w.target === 'ALL') {
        const affected = new Set<NodeId>([...w.expected, ...this.onlineNodes, ...w.replies.keys()]);
        for (const id of affected) {
          if (forced !== 'WRITE_ERROR' && w.replies.get(id) === 'ACK') this.stopUnconfirmedNodes.delete(id);
          else this.stopUnconfirmedNodes.add(id);
        }
        // An unconfirmed broadcast must always leave a latch behind, even if no single node can be blamed.
        if (affected.size === 0 || forced === 'WRITE_ERROR' || this.stopUnconfirmedNodes.size === 0) {
          this.stopUnconfirmedAll = true;
        }
      } else {
        this.stopUnconfirmedNodes.add(w.target);
      }
    }
    w.resolve({
      target: w.target,
      confirmed,
      outcome,
      expected: [...w.expected],
      nodes,
      error,
    });
  }

  // ---- P1 public API: tunes ------------------------------------------------------------------
  // Validation failures throw ArbiterError synchronously; hub/transport outcomes resolve the Promise.

  pid(id: NodeId, axis: CalAxis, kp: number, ki: number, kd: number): Promise<TuneOutcome> {
    this.requireLocal();
    reqAxis(axis);
    for (const [n, v] of [['kp', kp], ['ki', ki], ['kd', kd]] as const) {
      reqFinite(n, v);
      if (v < 0 || v > 1000) throw new ArbiterError('INVALID_ARGUMENT', `${n} must be 0..1000`);
    }
    return this.submitTune(id, 'PID', `PID ${id} ${axis} ${fmt(kp)} ${fmt(ki)} ${fmt(kd)}`);
  }

  pwm(id: NodeId, axis: CalAxis, min: number, max: number): Promise<TuneOutcome> {
    this.requireLocal();
    reqAxis(axis);
    reqFinite('min', min);
    reqFinite('max', max);
    if (!(min >= 0 && min <= max && max <= 1000)) {
      throw new ArbiterError('INVALID_ARGUMENT', 'require 0 <= min <= max <= 1000');
    }
    // Rounding and float32 narrowing are monotonic on [0, 1000], so min <= max is preserved on the wire
    // (equality is valid for PWM, unlike LIM which needs a strict gap).
    return this.submitTune(id, 'PWM', `PWM ${id} ${axis} ${fmt(min)} ${fmt(max)}`);
  }

  lim(id: NodeId, axis: CalAxis, minDeg: number, maxDeg: number): Promise<TuneOutcome> {
    this.requireLocal();
    reqAxis(axis);
    reqFinite('minDeg', minDeg);
    reqFinite('maxDeg', maxDeg);
    const axisMax = AXIS_MAX_DEG[axis];
    if (!(minDeg >= 0 && minDeg < maxDeg && maxDeg <= axisMax)) {
      throw new ArbiterError('INVALID_ARGUMENT', `require 0 <= min < max <= ${axisMax} on axis ${axis}`);
    }
    // Validate what is actually sent: 10 vs 10.00001 both format as "10" and the hub requires min < max.
    const sMin = fmt(minDeg);
    const sMax = fmt(maxDeg);
    if (!(Math.fround(Number(sMin)) < Math.fround(Number(sMax)) && Number(sMax) <= axisMax)) {
      throw new ArbiterError('INVALID_ARGUMENT', `require 0 <= min < max <= ${axisMax} after wire rounding`);
    }
    return this.submitTune(id, 'LIM', `LIM ${id} ${axis} ${sMin} ${sMax}`);
  }

  stall(id: NodeId, axis: CalAxis, pwm: number, ms: number): Promise<TuneOutcome> {
    this.requireLocal();
    reqAxis(axis);
    reqIntRange('pwm', pwm, 0, 1000);
    reqIntRange('ms', ms, 20, 5000);
    return this.submitTune(id, 'STALL', `STALL ${id} ${axis} ${pwm} ${ms}`);
  }

  dir(id: NodeId, axis: CalAxis, motorSign: 1 | -1, sensorSign: 1 | -1): Promise<TuneOutcome> {
    this.requireLocal();
    reqAxis(axis);
    if ((motorSign !== 1 && motorSign !== -1) || (sensorSign !== 1 && sensorSign !== -1)) {
      throw new ArbiterError('INVALID_ARGUMENT', 'signs must be +1 or -1');
    }
    return this.submitTune(id, 'DIR', `DIR ${id} ${axis} ${motorSign} ${sensorSign}`);
  }

  clrstall(id: NodeId, axis: CalAxis): Promise<TuneOutcome> {
    this.requireLocal();
    reqAxis(axis);
    return this.submitTune(id, 'CLRSTALL', `CLRSTALL ${id} ${axis}`);
  }

  save(id: NodeId): Promise<TuneOutcome> {
    this.requireLocal();
    return this.submitTune(id, 'SAVE', `SAVE ${id}`);
  }

  // ---- mode / telemetry / raw passthrough ------------------------------------------------------

  /** IDLE is always allowed; PID and RAW require armMotion(). */
  setMode(
    target: NodeId | 'ALL',
    mode: 'IDLE' | 'RAW' | 'PID',
    options?: { onWriteStart?: () => void }, // IDLE only: lets a caller time-stamp the actual write
  ): Promise<void> {
    if (mode !== 'IDLE' && mode !== 'RAW' && mode !== 'PID') {
      throw new ArbiterError('INVALID_ARGUMENT', 'mode must be IDLE, RAW or PID');
    }
    if (mode !== 'IDLE') this.requireLocal(); // IDLE only stops motion and stays allowed in observe_only
    if (target !== 'ALL') reqNodeId(target);
    this.requireConnected();
    if (mode !== 'IDLE') {
      this.requireArmed();
      // A mock hub sees the line synchronously. Otherwise the write may sit in the transport queue, so it is tracked
      // and can be aborted before it reaches the wire (e.g. when switching to observe_only).
      if (this.transport.kind === 'mock') return this.transport.sendLine(`MODE ${target} ${mode}`);
      const mw: PendingModeWrite = { target, abort: new AbortController(), wireStarted: false };
      this.modeWrites.add(mw);
      return this.transport
        .sendLine(`MODE ${target} ${mode}`, {
          signal: mw.abort.signal,
          onWriteStart: () => {
            mw.wireStarted = true;
          },
        })
        .finally(() => {
          this.modeWrites.delete(mw);
        });
    } else {
      // Only stop a jog that belongs to the node being idled; another node's jog must keep running.
      // A retarget suspended on its release write (jog === null, jogPendingId set) must be cancelled too.
      if (target === 'ALL' || this.jog?.id === target || this.jogPendingId === target) this.stopJogLocal();
      for (const k of [...this.p2.keys()]) {
        if (target === 'ALL' || k.endsWith(`:${target}`)) this.p2.delete(k);
      }
      this.abortMotion(target); // drop this node's unsent POS/RAW frames from the transport queue
      this.abortUnwrittenModes(target); // ...and this node's unsent MODE PID|RAW frames
      this.abortUnwrittenCals(['NUDGE'], target); // ...and this node's unsent CAL NUDGE frames
    }
    return options?.onWriteStart
      ? this.transport.sendLine(`MODE ${target} ${mode}`, { onWriteStart: options.onWriteStart })
      : this.transport.sendLine(`MODE ${target} ${mode}`);
  }

  /** Enabling telemetry (`1..5` / `ALL`) is monitoring and stays allowed in observe_only; `OFF` disables it hub-wide. */
  requestTelem(target: NodeId | 'ALL' | 'OFF'): Promise<void> {
    if (target === 'OFF') this.requireLocal();
    if (target !== 'ALL' && target !== 'OFF') reqNodeId(target);
    this.requireConnected();
    const line = `TELEM ${target}`;
    // TELEM OFF is local-only: tracked so a switch to observe_only can abort it while it is still queued.
    return target === 'OFF' ? this.sendLocalOnlyLine(line) : this.transport.sendLine(line);
  }

  requestStatus(): Promise<void> {
    this.requireConnected();
    return this.transport.sendLine('STATUS');
  }

  /**
   * Raw CLI passthrough for an engineering console, limited to an explicit allowlist: HELP, ?, STATUS and
   * TELEM <1-5|ALL|OFF> (no OFF in observe_only). Admin verbs (WIFI/OTA/CH/SETWIFI/SETID/SETCH/SCAN/REBOOT) are
   * always refused, verbs with a safety-aware structured API must use it, and anything else is RAW_BLOCKED.
   * Checks run on the whitespace-normalised line, so spacing or letter case cannot bypass them.
   */
  sendRaw(line: string): Promise<void> {
    const verb = line.trim().split(/\s+/)[0]?.toUpperCase() ?? '';
    // Only spaces and tabs are trimmed: a CR/LF must stay in place so the allowlist rejects it.
    const normalized = line.replace(/^[ \t]+|[ \t]+$/g, '').replace(/[ \t]+/g, ' ');
    if (ADMIN_VERBS.includes(verb)) {
      throw new ArbiterError('ADMIN_BLOCKED', `${verb} is an admin command and is not available in the studio`);
    }
    const observeAllowed = OBSERVE_ONLY_RAW_RE.test(normalized);
    if (this.authority !== 'local' && !observeAllowed) {
      throw new ArbiterError('OBSERVE_ONLY', 'only read-only TELEM <1-5|ALL>, STATUS, HELP and ? are allowed in observe_only');
    }
    if (STRUCTURED_ONLY.includes(verb)) {
      throw new ArbiterError('USE_STRUCTURED_API', `${verb} must be sent through its structured arbiter API`);
    }
    if (!LOCAL_RAW_RE.test(normalized)) {
      throw new ArbiterError('RAW_BLOCKED', 'only HELP, ?, STATUS and TELEM <1-5|ALL|OFF> can be sent as raw lines');
    }
    const v = validateOutgoingLine(line);
    if (!v.ok) throw new ArbiterError('INVALID_ARGUMENT', `invalid line: ${v.reason}`);
    this.requireConnected();
    // Monitoring lines stay queued across a handoff; every other line is local-only and abortable while unwritten.
    return observeAllowed ? this.transport.sendLine(line) : this.sendLocalOnlyLine(line);
  }

  // ---- P2: continuous POS / RAW (latest-value coalescing) ---------------------------------------

  /**
   * Buffers the latest POS per node; flushed every 100 ms while ARMED. Rejects (no buffering) if DISARMED or if any
   * angle is non-finite or outside the protocol bounds: angles are never clamped (only max_pwm is).
   */
  pos(id: NodeId, sg90Deg: number, mcpDeg: number, pipDeg: number, maxPwm?: number): void {
    this.requireLocal();
    this.requireArmed();
    reqNodeId(id);
    const invalid = posBoundsError({ sg90: sg90Deg, mcp: mcpDeg, pip: pipDeg });
    if (invalid) throw new ArbiterError('INVALID_ARGUMENT', invalid);
    let line = `POS ${id} ${fmt(sg90Deg)} ${fmt(mcpDeg)} ${fmt(pipDeg)}`;
    if (maxPwm !== undefined) {
      reqFinite('maxPwm', maxPwm);
      line += ` ${Math.round(clamp(maxPwm, 0, 1000))}`;
    }
    this.bufferP2(`POS:${id}`, line);
  }

  /** Buffers the latest RAW per node (PWM clamped to -1000..1000). Rejects (no buffering) if DISARMED. */
  raw(id: NodeId, pwmA: number, pwmB: number): void {
    this.requireLocal();
    this.requireArmed();
    reqNodeId(id);
    reqFinite('pwmA', pwmA);
    reqFinite('pwmB', pwmB);
    const a = Math.round(clamp(pwmA, -1000, 1000));
    const b = Math.round(clamp(pwmB, -1000, 1000));
    this.bufferP2(`RAW:${id}`, `RAW ${id} ${a} ${b}`);
  }

  private bufferP2(key: string, line: string): void {
    this.p2Seq.set(key, (this.p2Seq.get(key) ?? 0) + 1);
    this.p2LastError.delete(key);
    this.p2.set(key, line);
  }

  private flushP2(): void {
    if (this.authority !== 'local') return; // defence in depth: nothing buffered can leak in observe_only
    const gen = this.p2Gen;
    for (const key of [...this.p2.keys()]) {
      // Re-checked per entry: a re-entrant emergencyStop()/disarm during sendLine() invalidates the flush.
      if (this.arm !== 'ARMED' || !this.transport.isConnected() || this.p2Gen !== gen) return;
      this.dispatchP2Key(key, gen)?.catch(() => undefined); // already reported inside
    }
  }

  /** Writes the buffered frame of one key. Null if nothing was sent (busy, empty or gated off). */
  private dispatchP2Key(key: string, gen: number): Promise<void> | null {
    // One outstanding write per key keeps newer setpoints coalesced in this.p2 under backpressure.
    if (this.p2InFlight.has(key)) return null;
    const line = this.p2.get(key);
    if (line === undefined) return null;
    const id = Number(key.slice(key.indexOf(':') + 1));
    if (this.canSendMotion && !this.canSendMotion(id)) {
      this.cancelNodeMotion(id);
      return null;
    }
    const seq = this.p2Seq.get(key) ?? 0;
    this.p2.delete(key);
    let ctl = this.nodeAborts.get(id);
    if (!ctl) {
      ctl = new AbortController();
      this.nodeAborts.set(id, ctl);
    }
    const signal = ctl.signal;
    this.p2InFlight.add(key);
    const flight: Promise<void> = this.transport
      .sendLine(line, { signal })
      .then(
        () => {
          if (!signal.aborted && this.p2Gen === gen) {
            this.p2FlushedSeq.set(key, Math.max(this.p2FlushedSeq.get(key) ?? 0, seq));
          }
        },
        (e) => {
          // Aborted / post-disarm / post-disconnect failures are expected, not errors.
          if (signal.aborted) throw new Error('Write aborted');
          const err = e instanceof Error ? e : new Error(String(e));
          if (this.p2Gen === gen) this.p2LastError.set(key, err);
          if (this.arm === 'ARMED' && this.transport.isConnected()) this.report(err);
          throw err;
        },
      )
      .finally(() => {
        // An aborted flight was already unregistered: its bookkeeping may now belong to a newer write.
        if (this.p2Flights.get(key) !== flight) return;
        this.p2Flights.delete(key);
        this.p2InFlight.delete(key);
      });
    this.p2Flights.set(key, flight);
    return flight;
  }

  /** Resolves once the latest buffered POS or RAW frame of `id` has completed its transport write. */
  async flushMotionKey(id: NodeId, kind: 'POS' | 'RAW'): Promise<void> {
    this.requireLocal();
    reqNodeId(id);
    this.requireConnected();
    this.requireArmed();
    const key = `${kind}:${id}`;
    const targetSeq = this.p2Seq.get(key) ?? 0;
    if (targetSeq === 0) throw new ArbiterError('INVALID_ARGUMENT', `no ${kind} seed buffered for node ${id}`);
    while ((this.p2FlushedSeq.get(key) ?? 0) < targetSeq) {
      this.requireLocal();
      this.requireConnected();
      this.requireArmed();
      if (this.canSendMotion && !this.canSendMotion(id)) {
        this.cancelNodeMotion(id);
        throw new Error(`F${id} is no longer controllable`);
      }
      const prevErr = this.p2LastError.get(key);
      if (prevErr) {
        this.p2LastError.delete(key);
        throw prevErr;
      }
      const pending = this.p2Flights.get(key) ?? this.dispatchP2Key(key, this.p2Gen);
      if (!pending) throw new Error(`${kind} seed for node ${id} was cancelled before dispatch`);
      await pending;
    }
  }

  // ---- P1: calibration --------------------------------------------------------------------------
  //
  // Permission matrix (docs/protocol_p1_contract.md, "Calibration permissions"):
  //   calExit                     connected + local; allowed while DISARMED so JOG/NUDGE/MODE_CALIB can be cleaned up
  //   calEnter, calCap, calSave   connected + local + ARMED (sensor inspect / capture / NVS save)
  //   calNudge, startJog          connected + local + ARMED (physical motion; the UI adds Motion Unlock + MODE_CALIB)
  //   stopJog                     never gated (release)

  private submitCal(
    id: NodeId,
    cmd: CalCmd,
    line: string,
    timeoutMs: number,
    axis?: CalAxis,
    point?: number,
  ): Promise<CalOutcome> {
    this.requireLocal();
    reqNodeId(id);
    this.requireConnected();
    const key = `${id}:${cmd}`;
    if (this.cals.has(key)) throw new ArbiterError('BUSY', `CAL ${cmd} for node ${id} is already pending`);
    return new Promise<CalOutcome>((resolve) => {
      const pc: PendingCal = {
        id, cmd, axis, point, timer: null, resolve,
        abort: new AbortController(), wireStarted: this.transport.kind === 'mock',
      };
      pc.timer = setTimeout(() => this.resolveCal(pc, 'TIMEOUT'), timeoutMs);
      this.cals.set(key, pc);
      this.transport
        .sendLine(line, {
          signal: pc.abort.signal,
          onWriteStart: () => {
            pc.wireStarted = true;
          },
        })
        .catch((e) => {
          if (this.cals.get(key) === pc) this.resolveCal(pc, 'WRITE_ERROR', undefined, errMsg(e));
        });
    });
  }

  private resolveCal(pc: PendingCal, status: CalOutcome['status'], line?: CalLine, error?: string): void {
    const key = `${pc.id}:${pc.cmd}`;
    if (this.cals.get(key) !== pc) return;
    this.cals.delete(key);
    if (pc.timer !== null) clearTimeout(pc.timer);
    pc.timer = null;
    if (line === undefined) {
      // Resolved locally (timeout / purge / disconnect / write error): an unsent frame must never go out later.
      pc.abort.abort();
      if (status === 'PURGED' && pc.wireStarted) {
        // The hub may still answer: quarantine that reply until the node confirms STOP.
        this.staleCals.push({ id: pc.id, cmd: pc.cmd, axis: pc.axis, point: pc.point, at: Date.now() });
      }
    }
    // Success is ONLY an explicit @CAL ... status=CAL_OK for the same node and command.
    pc.resolve({ id: pc.id, cmd: pc.cmd, ok: status === 'CAL_OK' && line !== undefined, status, line, error });
  }

  private onCal(c: CalLine): void {
    if (c.cmd === 'STREAM') return; // periodic stream frames never answer a request
    // A reply to a command purged by STOP is swallowed (once) so it cannot confirm a same-key retry.
    const now = Date.now();
    this.staleCals = this.staleCals.filter((s) => now - s.at <= TIMING.STALE_TTL_MS);
    const si = this.staleCals.findIndex(
      (s) =>
        s.id === c.id &&
        s.cmd === c.cmd &&
        (s.axis === undefined || s.axis === c.axis) &&
        (s.point === undefined || c.status !== 'CAL_OK' || s.point === c.point),
    );
    if (si >= 0) {
      this.staleCals.splice(si, 1);
      return;
    }
    const pc = this.cals.get(`${c.id}:${c.cmd}`);
    // The hub cannot be answering a frame that has not even been written to the wire yet.
    if (!pc || !pc.wireStarted) return;
    // A late reply for another axis, or for another CAP slot, must not confirm this request.
    if (pc.axis !== undefined && c.axis !== pc.axis) return;
    if (pc.point !== undefined && c.status === 'CAL_OK' && c.point !== pc.point) return;
    this.resolveCal(pc, c.status, c);
  }

  /** Resolves on @CAL cmd=ENTER: ok only for CAL_OK (ERR_BAD_STATE when latched, TIMEOUT if silent). */
  calEnter(id: NodeId, axis: CalAxis): Promise<CalOutcome> {
    this.requireLocal();
    reqAxis(axis);
    reqNodeId(id);
    this.requireConnected();
    this.requireArmed();
    return this.submitCal(id, 'ENTER', `CAL ENTER ${id} ${axis}`, TIMING.CAL_TIMEOUT_MS, axis);
  }

  /** Confirms ONLY on @CAL cmd=EXIT status=CAL_OK. */
  calExit(id: NodeId): Promise<CalOutcome> {
    this.requireLocal();
    if (this.jog?.id === id || this.jogPendingId === id) this.stopJogLocal();
    return this.submitCal(id, 'EXIT', `CAL EXIT ${id}`, TIMING.CAL_TIMEOUT_MS);
  }

  calNudge(id: NodeId, axis: CalAxis, pwm: number, ms: number): Promise<CalOutcome> {
    this.requireLocal();
    reqAxis(axis);
    reqIntRange('pwm', pwm, -450, 450);
    if (pwm === 0) throw new ArbiterError('INVALID_ARGUMENT', 'NUDGE pwm must not be 0');
    reqIntRange('ms', ms, 1, 1000);
    this.requireArmed();
    return this.submitCal(id, 'NUDGE', `CAL NUDGE ${id} ${axis} ${pwm} ${ms}`, TIMING.CAL_TIMEOUT_MS, axis);
  }

  /** `angleDeg` must be one of CAL_POINT_DEG_BY_AXIS[axis]; only a CAL_OK for that LUT slot resolves it. */
  calCap(id: NodeId, axis: CalAxis, angleDeg: number): Promise<CalOutcome> {
    this.requireLocal();
    reqAxis(axis);
    const point = calPointIndex(axis, angleDeg);
    if (point < 0) {
      throw new ArbiterError(
        'INVALID_ARGUMENT',
        `CAP angle on axis ${axis} must be one of ${CAL_POINT_DEG_BY_AXIS[axis].join(', ')}`,
      );
    }
    reqNodeId(id);
    this.requireConnected();
    this.requireArmed();
    return this.submitCal(id, 'CAP', `CAL CAP ${id} ${axis} ${angleDeg}`, TIMING.CAL_TIMEOUT_MS, axis, point);
  }

  /** CAL SAVE writes NVS, so it gets the longer 2500 ms window. */
  calSave(id: NodeId, axis: CalAxis): Promise<CalOutcome> {
    this.requireLocal();
    reqAxis(axis);
    reqNodeId(id);
    this.requireConnected();
    this.requireArmed();
    return this.submitCal(id, 'SAVE', `CAL SAVE ${id} ${axis}`, TIMING.CAL_SAVE_TIMEOUT_MS, axis);
  }

  // ---- CAL JOG: hold-to-jog stream ----------------------------------------------------------------

  isJogActive(): boolean {
    return this.jog !== null;
  }

  /** Starts (or retargets) a jog; re-sends every 70 ms until stopJog(). pwm 0 is treated as a release. */
  startJog(id: NodeId, axis: CalAxis, pwm: number): Promise<void> {
    // Synchronous guard: a blocked call throws ArbiterError('OBSERVE_ONLY') like every other gated method. In 'local'
    // mode all other failures still surface as a rejected promise.
    this.requireLocal();
    return this.runStartJog(id, axis, pwm);
  }

  private async runStartJog(id: NodeId, axis: CalAxis, pwm: number): Promise<void> {
    reqNodeId(id);
    reqAxis(axis);
    reqIntRange('pwm', pwm, -450, 450);
    this.requireConnected();
    this.requireArmed();
    if (pwm === 0) return this.stopJog();
    const prev = this.jog;
    if (prev && (prev.id !== id || prev.axis !== axis)) {
      // Retarget: release the previous jog, then re-validate because we suspended on an await.
      clearInterval(prev.timer);
      this.jogAbort?.abort(); // drop any unsent nonzero frame of the previous jog; the zero release below is not abortable
      this.jogAbort = null;
      this.jog = null;
      const gen = ++this.jogGen;
      // While suspended, setMode(id, IDLE) / calExit(id) must be able to cancel this retarget.
      this.jogPendingId = id;
      try {
        await this.transport.sendLine(`CAL JOG ${prev.id} ${prev.axis} 0`);
        this.requireConnected();
        this.requireArmed();
      } finally {
        if (this.jogGen === gen) this.jogPendingId = null;
      }
      if (this.jogGen !== gen) return; // E-STOP / disarm / stopJog / idle / exit / disconnect happened meanwhile
    }
    if (this.jog) {
      this.jog.pwm = pwm;
      return;
    }
    const gen = ++this.jogGen;
    const jogAbort = new AbortController();
    this.jogAbort = jogAbort;
    const j: JogState = {
      id, axis, pwm, sending: true,
      timer: setInterval(() => {
        // One outstanding write at a time: a stalled writer must not pile up jog frames ahead of a STOP.
        if (this.jog !== j || this.arm !== 'ARMED' || !this.transport.isConnected() || j.sending) return;
        j.sending = true;
        this.transport
          .sendLine(`CAL JOG ${j.id} ${j.axis} ${j.pwm}`, { signal: jogAbort.signal })
          .catch((e) => {
            if (jogAbort.signal.aborted) return;
            if (this.jog === j) {
              this.stopJogLocal();
              this.report(e);
            }
          })
          .finally(() => {
            j.sending = false;
          });
      }, TIMING.JOG_STREAM_MS),
    };
    this.jog = j;
    try {
      await this.transport.sendLine(`CAL JOG ${id} ${axis} ${pwm}`, { signal: jogAbort.signal });
      if (this.jog === j && (this.jogGen !== gen || this.arm !== 'ARMED' || !this.transport.isConnected())) {
        this.stopJogLocal();
      }
    } catch (e) {
      // Snapshot BEFORE stopJogLocal(): it aborts the signal itself, which would hide a genuine write failure.
      const wasAborted = jogAbort.signal.aborted;
      if (this.jog === j) this.stopJogLocal();
      if (!wasAborted) throw e; // an aborted (never-sent) jog frame is not an error
    } finally {
      j.sending = false;
    }
  }

  /** Release / blur: sends `CAL JOG ... 0` ONLY if a jog is currently active. */
  async stopJog(): Promise<void> {
    this.jogGen++; // also cancels a startJog() that is suspended on a retarget
    this.jogPendingId = null;
    this.jogAbort?.abort(); // evict any unsent nonzero CAL JOG frame
    this.jogAbort = null;
    const j = this.jog;
    if (!j) return;
    clearInterval(j.timer);
    this.jog = null;
    await this.transport.sendLine(`CAL JOG ${j.id} ${j.axis} 0`); // the release itself is never abortable
  }

  private stopJogLocal(): void {
    if (this.jog) clearInterval(this.jog.timer);
    this.jog = null;
    this.jogPendingId = null;
    this.jogAbort?.abort();
    this.jogAbort = null;
    this.jogGen++;
  }

  // ---- target node / axis ---------------------------------------------------------------------------

  getTargetNode(): NodeId | null {
    return this.targetNode;
  }

  getActiveAxis(): CalAxis {
    return this.activeAxis;
  }

  /** A target-node change abandons a pending SGZERO -> SAVE for another node and stops the jog. */
  async setTargetNode(id: NodeId | null): Promise<void> {
    if (id !== null) reqNodeId(id);
    const changed = this.targetNode !== id;
    this.targetNode = id;
    if (!changed) return;
    if (this.sg && this.sg.id !== id) this.cancelSg();
    await this.stopJog();
  }

  /** Axis change only stops the jog; it does NOT clear a pending SGZERO -> SAVE. */
  async setActiveAxis(axis: CalAxis): Promise<void> {
    reqAxis(axis);
    this.activeAxis = axis;
    await this.stopJog();
  }

  // ---- SGZERO -> SAVE two-stage sequencer -------------------------------------------------------------

  hasPendingSgSave(): boolean {
    return this.sg !== null;
  }

  /** SGZERO, wait for ACK, then SAVE, wait for ACK. Only SAVE ACK means persisted to NVS. */
  sgzeroAndSave(id: NodeId, deg: number): Promise<SgResult> {
    this.requireLocal();
    reqNodeId(id);
    reqFinite('deg', deg);
    if (deg < -45 || deg > 45) throw new ArbiterError('INVALID_ARGUMENT', 'SGZERO must be -45..45 degrees');
    this.requireConnected();
    if (this.sg) throw new ArbiterError('BUSY', 'an SGZERO -> SAVE sequence is already pending');
    return new Promise<SgResult>((resolve) => {
      const sg: SgState = { id, deg, stage: 'SGZERO', acked: false, timer: null, current: null, resolve };
      this.sg = sg;
      this.runSgStage(sg);
    });
  }

  private runSgStage(sg: SgState): void {
    const cmd: TuneCmd = sg.stage;
    const line = cmd === 'SGZERO' ? `SGZERO ${sg.id} ${fmt(sg.deg)}` : `SAVE ${sg.id}`;
    sg.timer = setTimeout(() => {
      if (this.sg !== sg) return;
      const cur = sg.current;
      // End the sequence BEFORE finishing the tune: finishTune() may pump a queued tune synchronously.
      this.endSg(sg, cmd === 'SGZERO' ? 'SGZERO_TIMEOUT' : 'SAVE_TIMEOUT');
      // Without a STOP an already-written stage is still live on the hub: hold the slot until its reply drains.
      if (cur && !cur.done) this.finishTune(cur, 'PURGED', 'host', undefined, undefined, !this.resetting);
    }, TIMING.SG_STAGE_TIMEOUT_MS);
    let outcome: Promise<TuneOutcome>;
    try {
      outcome = this.submitTune(sg.id, cmd, line, (p) => {
        sg.current = p;
        p.timeoutMs = TIMING.SG_STAGE_TIMEOUT_MS + 1000; // the stage timer owns the 4000 ms deadline
      });
    } catch (e) {
      this.endSg(sg, 'WRITE_ERROR', errMsg(e));
      return;
    }
    void outcome.then((o) => this.onSgStage(sg, cmd, o));
  }

  /**
   * Records a stage result synchronously when its tune finishes, i.e. before NodeStore subscribers see the same line.
   * A subscriber that cancels the sequence (E-STOP, authority switch) therefore observes `acked` / the final outcome
   * already applied. Only the Stage-2 SAVE dispatch is left to onSgStage, so such a subscriber can still cancel first.
   */
  private syncSgOnTuneFinish(sg: SgState, cmd: TuneCmd, o: TuneOutcome): void {
    if (this.sg !== sg || sg.stage !== cmd) return;
    if (o.result === 'PURGED' || o.result === 'DISCONNECTED') return;
    if (o.result === 'WRITE_ERROR') {
      this.endSg(sg, 'WRITE_ERROR', o.error);
      return;
    }
    if (cmd === 'SGZERO') {
      if (o.confirmed) {
        if (sg.timer !== null) clearTimeout(sg.timer);
        sg.timer = null;
        sg.acked = true;
        sg.current = null;
        return; // the SAVE stage is started by onSgStage
      }
      // REJECTED / TIMEOUT: no SAVE is ever sent.
      this.endSg(sg, o.result === 'REJECTED' ? 'SGZERO_REJECTED' : 'SGZERO_TIMEOUT');
      return;
    }
    if (o.confirmed) {
      this.endSg(sg, 'SAVED');
      return;
    }
    this.endSg(sg, o.result === 'REJECTED' ? 'SAVE_REJECTED' : 'SAVE_TIMEOUT');
  }

  private onSgStage(sg: SgState, cmd: TuneCmd, o: TuneOutcome): void {
    if (this.sg !== sg || sg.stage !== cmd) return; // cancelled, already settled or superseded
    if (cmd === 'SGZERO' && o.confirmed) {
      sg.stage = 'SAVE';
      this.runSgStage(sg);
    }
  }

  private endSg(sg: SgState, outcome: SgOutcome, reason?: string): void {
    if (this.sg !== sg) return;
    this.sg = null;
    if (sg.timer !== null) clearTimeout(sg.timer);
    sg.timer = null;
    const persisted = outcome === 'SAVED';
    sg.resolve({ id: sg.id, deg: sg.deg, outcome, persisted, ramOnly: sg.acked && !persisted, reason });
  }

  /** Abandons the pending sequence (STOP, disconnect, target change). No SAVE is sent afterwards. */
  private cancelSg(reason?: string): void {
    const sg = this.sg;
    if (!sg) return;
    const cur = sg.current;
    // End the sequence BEFORE finishing the tune: finishTune() may pump a queued tune synchronously.
    this.endSg(sg, 'CANCELLED', reason);
    // Without a STOP the abandoned command is still live on the hub: hold the slot until its reply drains.
    if (cur && !cur.done) this.finishTune(cur, 'PURGED', 'host', undefined, undefined, !this.resetting);
  }
}
