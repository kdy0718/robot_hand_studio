// HardwareSession: the ONLY UI module that talks to CommandArbiter (no DOM). Components get this facade and cannot call
// arbiter methods directly. Every arbiter call goes through runArbiterAction (`try { await fn() } catch`).
// Wiring: transport -> CommandArbiter(transport, { store }) -> NodeStore. The arbiter already ingests each incoming
// line into the store, so there is deliberately NO second transport.onLine -> store.ingest subscription.

import { CommandArbiter, type ArmState, type ControlAuthority, type StopResult } from '../protocol/arbiter';
import { NodeStore } from '../core/nodeStore';
import type { MockHandOptions } from '../transport/mockHand';
import type { ITransport, TransportKind } from '../transport/types';
import { DEFAULT_BAUD_RATE } from '../transport/webSerial';
import { describeArbiterError, describeStopResult, runArbiterAction, type ActionResult } from './safeAction';
import { isTelemFresh } from './uiGating';
import { findDescriptor } from './transportRegistry';

export type { ArmState, ControlAuthority, StopResult };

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
    const transport = d.create({ nodeIds: [...nodeIds], baudRate, mockOptions: this.mockOptions });
    const arbiter = new CommandArbiter(transport, { store: this.store });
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
        this.emit({ type: 'state' });
      }),
      arbiter.onError((e) => this.say(`Arbiter: ${e.message}`, true)),
      transport.onStateChange(() => {
        this.seqGen++;
        this.emit({ type: 'state' });
      }),
    );
    this.emit({ type: 'state' });
    return null;
  }

  private teardown(): void {
    for (const u of this.unsubs.splice(0)) u();
    this.transitioningNodes.clear();
    this.busy = false;
    try {
      this.arbiter?.dispose();
    } catch (err) {
      this.say(`Arbiter dispose failed: ${describeArbiterError(err).message}`, true);
    }
    this.arbiter = null;
    this.transport = null;
  }

  dispose(): void {
    this.teardown();
    this.listeners.clear();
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
    }
    this.emit({ type: 'state' });
    return r.ok;
  }

  /** DISARM drops buffered setpoints; it does NOT stop the nodes. */
  async disarmMotion(): Promise<boolean> {
    const r = await this.act('DISARM', (a) => a.disarmMotion());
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

  /** Refused (false) for a finger whose seed-then-mode sequence is in flight, so the seed setpoint is not overwritten. */
  async pos(id: number, sg90: number, mcp: number, pip: number): Promise<boolean> {
    if (this.transitioningNodes.has(id)) return false;
    return this.seedPos(id, sg90, mcp, pip);
  }

  async raw(id: number, pwmA: number, pwmB: number): Promise<boolean> {
    if (this.transitioningNodes.has(id)) return this.refuse(`RAW F${id}`, 'mode transition in progress');
    return this.seedRaw(id, pwmA, pwmB);
  }

  /**
   * IDLE / ALL IDLE need connected && local (never in observe_only: E-STOP is the only hardware action there).
   * It invalidates any pending PID/RAW entry synchronously, but is never blocked by one.
   */
  async idle(target: number | 'ALL'): Promise<boolean> {
    if (!this.connected || this.authority !== 'local') {
      this.say('IDLE refused: requires a connected hub and local authority', true);
      return false;
    }
    this.seqGen++;
    return (await this.act('IDLE', (a) => a.setMode(target, 'IDLE'))).ok;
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

  private freshNode(id: number) {
    const n = this.store.get(id);
    return n && n.online && isTelemFresh(n.lastTelemMs, this.now()) ? n : null;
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
    const n = this.freshNode(id);
    if (!n) return this.refuse('PID', `no fresh telemetry for F${id}`);
    const gen = this.beginSequence([id]);
    try {
      if (!(await this.seedPos(id, n.sg90, n.mcp, n.pip))) return false;
      if (!(await this.afterWait(gen, `PID F${id}`))) return false;
      if (!this.freshNode(id)) return this.refuse('PID', `no fresh telemetry for F${id}`);
      return (await this.act(`MODE ${id} PID`, (a) => a.setMode(id, 'PID'))).ok;
    } finally {
      this.endSequence([id]);
    }
  }

  /** raw(id,0,0) -> one flush interval -> re-check -> MODE RAW, so MODE cannot overtake the deferred RAW flush. */
  async enterRaw(id: number): Promise<boolean> {
    if (this.busy) return this.refuse('RAW', 'another mode transition is in progress');
    if (!this.isLive()) return this.refuse('RAW', 'requires connected + local + ARMED');
    const gen = this.beginSequence([id]);
    try {
      if (!(await this.seedRaw(id, 0, 0))) return false;
      if (!(await this.afterWait(gen, `RAW F${id}`))) return false;
      return (await this.act(`MODE ${id} RAW`, (a) => a.setMode(id, 'RAW'))).ok;
    } finally {
      this.endSequence([id]);
    }
  }

  /** Per-finger PID entry; stale/offline fingers are skipped and named; aborts remaining nodes on E-STOP/disarm. */
  async allPid(ids: number[]): Promise<boolean> {
    if (this.busy) return this.refuse('ALL PID', 'another mode transition is in progress');
    if (!this.isLive()) return this.refuse('ALL PID', 'requires connected + local + ARMED');
    const gen = this.beginSequence(ids);
    try {
      const ready: number[] = [];
      const skipped: number[] = [];
      for (const id of ids) {
        const n = this.freshNode(id);
        if (n && gen === this.seqGen && (await this.seedPos(id, n.sg90, n.mcp, n.pip))) ready.push(id);
        else skipped.push(id);
      }
      if (ready.length === 0) return this.refuse('ALL PID', 'no finger has fresh telemetry');
      if (!(await this.afterWait(gen, 'ALL PID'))) return false;
      for (const id of ready) {
        if (gen !== this.seqGen || !this.isLive()) {
          this.say('ALL PID interrupted: remaining nodes not switched', true);
          return false;
        }
        if (!this.freshNode(id)) {
          skipped.push(id);
          continue;
        }
        if (!(await this.act(`MODE ${id} PID`, (a) => a.setMode(id, 'PID'))).ok) return false;
      }
      if (skipped.length > 0) this.say(`ALL PID: skipped stale/offline F${skipped.join(', F')}`, true);
      return skipped.length === 0;
    } finally {
      this.endSequence(ids);
    }
  }
}
