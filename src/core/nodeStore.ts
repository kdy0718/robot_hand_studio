// Dynamic Map<NodeId, NodeState>. Identity comes from the protocol `id=`, never from array index.

import {
  decodeStatusFlags,
  type CalLine,
  type NodeId,
  type NodeMode,
  type ParsedLine,
  type StatusFlags,
  type TelemLine,
  type TuneLine,
} from '../protocol/types';

export interface NodeState {
  id: NodeId;
  label: string;
  online: boolean;
  proto: number;
  fw: string;
  mode: NodeMode;
  cmd: NodeMode;
  flags: number;
  statusFlags: StatusFlags;
  sg90: number;
  mcp: number;
  pip: number;
  pwma: number;
  pwmb: number;
  txn: number;
  rssi: number;
  per: number;
  age: number;
  /** Unknown/future v1.1.x @TELEM keys, preserved verbatim. */
  extras: Record<string, string>;
  /** Monotonic ms of the latest @TELEM, or null if none yet. */
  lastTelemMs: number | null;
  /** Measured interval between the last two @TELEM frames (ms); null until two frames seen. */
  dtMs: number | null;
  lastCal: CalLine | null;
  lastTune: TuneLine | null;
  /** Arrival time (ms) and store-wide sequence number of the latest @CAL / @TUNE; null / 0 if none yet. */
  lastCalMs: number | null;
  lastCalSeq: number;
  lastTuneMs: number | null;
  lastTuneSeq: number;
  /** Store-wide sequence number of the latest @TELEM; 0 if none yet. */
  telemSeq: number;
}

export type NodeStoreListener = (state: NodeState) => void;

/** One real ingested line. `seq` is monotonic per store; `line` is the frame itself, `state` a snapshot of the node. */
export type NodeStoreEvent =
  | { kind: 'telem'; nodeId: NodeId; seq: number; atMs: number; line: TelemLine; state: NodeState }
  | { kind: 'cal'; nodeId: NodeId; seq: number; atMs: number; line: CalLine; state: NodeState }
  | { kind: 'tune'; nodeId: NodeId; seq: number; atMs: number; line: TuneLine; state: NodeState };

export function defaultNodeLabel(id: NodeId): string {
  return `F${id}`;
}

const defaultClock = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

/** Frame-consistent copy for an event payload: later ingests must not rewrite what an event reported. */
function cloneNodeState(n: NodeState): NodeState {
  return {
    ...n,
    statusFlags: { ...n.statusFlags },
    extras: { ...n.extras },
  };
}

/** Runs a subscriber so neither a synchronous throw nor a rejected returned promise can escape. */
function invokeIsolated<T>(cb: (arg: T) => void, arg: T): void {
  try {
    const res: unknown = cb(arg);
    if (typeof (res as PromiseLike<unknown> | null | undefined)?.then === 'function') {
      (res as PromiseLike<unknown>).then(undefined, () => {
        /* subscriber errors must not corrupt the store */
      });
    }
  } catch {
    /* subscriber errors must not corrupt the store */
  }
}

export class NodeStore {
  private readonly nodes = new Map<NodeId, NodeState>();
  private readonly labels = new Map<NodeId, string>();
  private readonly listeners = new Set<NodeStoreListener>();
  private readonly eventListeners = new Set<(ev: NodeStoreEvent) => void>();
  private readonly pendingEvents: NodeStoreEvent[] = [];
  private dispatchingEvents = false;
  /** Never reset (not even by clear()), so a consumer can always discard older events. */
  private seq = 0;
  private lastEventMs = 0;

  constructor(private readonly clock: () => number = defaultClock) {}

  get size(): number {
    return this.nodes.size;
  }

  get(id: NodeId): NodeState | undefined {
    return this.nodes.get(id);
  }

  ids(): NodeId[] {
    return [...this.nodes.keys()].sort((a, b) => a - b);
  }

  all(): NodeState[] {
    return this.ids().map((id) => this.nodes.get(id) as NodeState);
  }

  /** The live map (read-only by convention). */
  snapshot(): ReadonlyMap<NodeId, NodeState> {
    return this.nodes;
  }

  subscribe(cb: NodeStoreListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Event stream: exactly one event per ingested @TELEM / @CAL / @TUNE line (never for labels or offline marking). */
  subscribeEvents(cb: (ev: NodeStoreEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }

  /** Dynamic ID-to-label registry. Applies to existing and future nodes. */
  setLabel(id: NodeId, label: string): void {
    this.labels.set(id, label);
    const n = this.nodes.get(id);
    if (n) {
      n.label = label;
      this.emit(n);
    }
  }

  getLabel(id: NodeId): string {
    return this.labels.get(id) ?? defaultNodeLabel(id);
  }

  /** Dispatches a parsed line; unrelated kinds are ignored. */
  ingest(line: ParsedLine, atMs?: number): void {
    if (line.kind === 'telem') this.applyTelem(line, atMs);
    else if (line.kind === 'cal') this.applyCal(line, atMs);
    else if (line.kind === 'tune') this.applyTune(line, atMs);
  }

  applyTelem(t: TelemLine, atMs?: number): NodeState {
    const now = atMs ?? this.clock();
    const n = this.ensure(t.id);
    if (t.online) {
      // dt is derived from real timestamps (clamped >= 0 for monotonicity); no fixed 10 Hz assumption.
      n.dtMs = n.lastTelemMs === null ? null : Math.max(0, now - n.lastTelemMs);
      n.lastTelemMs = n.lastTelemMs === null ? now : Math.max(now, n.lastTelemMs);
    } else {
      // An offline node has no fresh cadence; the next online frame must not report a stale gap.
      n.dtMs = null;
      n.lastTelemMs = null;
    }
    n.online = t.online;
    n.proto = t.proto;
    n.fw = t.fw;
    n.mode = t.mode;
    n.cmd = t.cmd;
    n.flags = t.flags;
    n.statusFlags = decodeStatusFlags(t.flags);
    n.sg90 = t.sg90;
    n.mcp = t.mcp;
    n.pip = t.pip;
    n.pwma = t.pwma;
    n.pwmb = t.pwmb;
    n.txn = t.txn;
    n.rssi = t.rssi;
    n.per = t.per;
    n.age = t.age;
    n.extras = { ...t.extras };
    const s = this.stamp(now);
    n.telemSeq = s.seq;
    this.queueEvent({ kind: 'telem', nodeId: t.id, ...s, line: t, state: cloneNodeState(n) });
    this.emit(n);
    this.flushEvents();
    return n;
  }

  applyCal(c: CalLine, atMs?: number): NodeState {
    const n = this.ensure(c.id);
    const s = this.stamp(atMs ?? this.clock());
    n.lastCal = c;
    n.lastCalMs = s.atMs;
    n.lastCalSeq = s.seq;
    this.queueEvent({ kind: 'cal', nodeId: c.id, ...s, line: c, state: cloneNodeState(n) });
    this.emit(n);
    this.flushEvents();
    return n;
  }

  applyTune(t: TuneLine, atMs?: number): NodeState {
    const n = this.ensure(t.id);
    const s = this.stamp(atMs ?? this.clock());
    n.lastTune = t;
    n.lastTuneMs = s.atMs;
    n.lastTuneSeq = s.seq;
    this.queueEvent({ kind: 'tune', nodeId: t.id, ...s, line: t, state: cloneNodeState(n) });
    this.emit(n);
    this.flushEvents();
    return n;
  }

  /** Marks every node offline (e.g. on disconnect) without discarding its last values. */
  markAllOffline(): void {
    for (const n of this.nodes.values()) {
      n.online = false;
      n.lastTelemMs = null;
      n.dtMs = null;
      this.emit(n);
    }
  }

  clear(): void {
    this.nodes.clear();
  }

  private ensure(id: NodeId): NodeState {
    let n = this.nodes.get(id);
    if (!n) {
      n = {
        id,
        label: this.getLabel(id),
        online: false,
        proto: 0,
        fw: '',
        mode: '?',
        cmd: '?',
        flags: 0,
        statusFlags: decodeStatusFlags(0),
        sg90: 0,
        mcp: 0,
        pip: 0,
        pwma: 0,
        pwmb: 0,
        txn: 0,
        rssi: 0,
        per: 0,
        age: 0,
        extras: {},
        lastTelemMs: null,
        dtMs: null,
        lastCal: null,
        lastTune: null,
        lastCalMs: null,
        lastCalSeq: 0,
        lastTuneMs: null,
        lastTuneSeq: 0,
        telemSeq: 0,
      };
      this.nodes.set(id, n);
    }
    return n;
  }

  /** Next sequence number with a non-decreasing timestamp. */
  private stamp(atMs: number): { seq: number; atMs: number } {
    if (atMs > this.lastEventMs) this.lastEventMs = atMs;
    return { seq: ++this.seq, atMs: this.lastEventMs };
  }

  private queueEvent(ev: NodeStoreEvent): void {
    if (this.eventListeners.size > 0) this.pendingEvents.push(ev);
  }

  /** FIFO delivery: a re-entrant ingest from a subscriber never reorders events for later subscribers. */
  private flushEvents(): void {
    if (this.dispatchingEvents) return;
    this.dispatchingEvents = true;
    try {
      for (let ev = this.pendingEvents.shift(); ev; ev = this.pendingEvents.shift()) {
        for (const cb of [...this.eventListeners]) invokeIsolated(cb, ev);
      }
    } finally {
      this.dispatchingEvents = false;
    }
  }

  private emit(n: NodeState): void {
    for (const cb of [...this.listeners]) invokeIsolated(cb, n);
  }
}
