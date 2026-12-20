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
}

export type NodeStoreListener = (state: NodeState) => void;

export function defaultNodeLabel(id: NodeId): string {
  return `F${id}`;
}

const defaultClock = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

export class NodeStore {
  private readonly nodes = new Map<NodeId, NodeState>();
  private readonly labels = new Map<NodeId, string>();
  private readonly listeners = new Set<NodeStoreListener>();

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
    else if (line.kind === 'cal') this.applyCal(line);
    else if (line.kind === 'tune') this.applyTune(line);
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
    this.emit(n);
    return n;
  }

  applyCal(c: CalLine): NodeState {
    const n = this.ensure(c.id);
    n.lastCal = c;
    this.emit(n);
    return n;
  }

  applyTune(t: TuneLine): NodeState {
    const n = this.ensure(t.id);
    n.lastTune = t;
    this.emit(n);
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
      };
      this.nodes.set(id, n);
    }
    return n;
  }

  private emit(n: NodeState): void {
    for (const cb of [...this.listeners]) {
      try {
        cb(n);
      } catch {
        /* subscriber errors must not corrupt the store */
      }
    }
  }
}
