// Lightweight virtual hub + multi-node simulator following docs/protocol_p1_contract.md (v1.1.3).
// Runs on a virtual clock advanced by step(dtMs); optional auto-stepping uses setInterval(10 ms).

import {
  AXIS_MAX_DEG,
  CAL_POINT_DEG_BY_AXIS,
  CAL_STATUS_NAMES,
  HUB_MAX_LINE_BYTES,
  MAX_NODE_ID,
  MIN_NODE_ID,
  STATUS_FLAGS,
  calPointIndex,
  posBoundsError,
  type CalCmd,
  type CalStatus,
  type NodeMode,
  type TuneCmd,
} from '../protocol/types';
import { validateOutgoingLine, type ITransport, type SendOptions, type Unsubscribe } from './types';

export const MOCK_HUB_FW = 'v1.1.3';
export const MOCK_NODE_FW = 'v1.1.3';
export const TICK_MS = 10;
const TELEM_PERIOD_MS = 100;
const SOFT_MIN = 0;
const ENCODER = new TextEncoder();

export type AxisIdx = 0 | 1;
export const AXIS_NAMES = ['A', 'B'] as const;

export interface MockHandOptions {
  /** Simulated node IDs, a subset of 1..5. Default [1, 2, 3]. */
  nodes?: number[];
  /** Drive the virtual clock from setInterval(10 ms). Default true; tests use false + step(). */
  autoStep?: boolean;
  /** Node execution latency of a tune/stop one-shot in ms. Default 40. */
  nodeLatencyMs?: number;
  /** Max queued (unsent) tunes per node. Default 8. */
  tuneQueueDepth?: number;
  /** First hub tune transaction (1..255). Default 1. */
  txnStart?: number;
  /** Mode a failsafe-latched node reports: contract 'IDLE' (default) or 'FAILSAFE'. */
  latchReportsMode?: 'IDLE' | 'FAILSAFE';
}

export interface TuneEntry {
  id: number;
  cmd: TuneCmd;
  axis: AxisIdx | null;
  args: number[];
  txn: number;
  deadline: number;
  cancelled: boolean;
  done: boolean;
}

export interface NodeSim {
  id: number;
  mode: NodeMode;
  cmd: NodeMode;
  latched: boolean;
  pos: [number, number];
  target: [number, number];
  sg90: number;
  sg90Target: number;
  maxPwm: number;
  pwm: [number, number];
  raw: [number, number];
  stall: [boolean, boolean];
  calValid: [boolean, boolean];
  limMin: [number, number];
  limMax: [number, number];
  /** A scheduled CAL NUDGE / CAP / SAVE is in progress (a second one is refused with ERR_NOT_STOPPED). */
  calBusy: boolean;
  sgZero: number;
  savedSgZero: number;
  lastTxn: number;
  tuneErr: boolean;
  calAxis: AxisIdx;
  calMask: number;
  calPoint: number;
  jogPwm: number;
  jogUntil: number;
  queue: TuneEntry[];
  inFlight: TuneEntry | null;
}

interface Timer {
  at: number;
  seq: number;
  fn: () => void;
}

interface Fault {
  id: number;
  cmd?: TuneCmd;
}

const INT_RE = /^[+-]?\d+$/;
const NUM_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

export function pInt(s: string | undefined): number | null {
  if (s === undefined || !INT_RE.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

export function pFloat(s: string | undefined): number | null {
  if (s === undefined || !NUM_RE.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(Math.fround(n)) ? n : null;
}

function pNodeId(s: string | undefined): number | null {
  const n = pInt(s);
  return n !== null && n >= MIN_NODE_ID && n <= MAX_NODE_ID ? n : null;
}

function pAxis(s: string | undefined): AxisIdx | null {
  const u = s?.toUpperCase();
  return u === 'A' ? 0 : u === 'B' ? 1 : null;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export class MockHandTransport implements ITransport {
  readonly kind = 'mock' as const;
  readonly nodeIds: readonly number[];
  /** Every host line accepted by the mock hub (post-validation), for test assertions. */
  readonly hostLines: string[] = [];

  private readonly autoStep: boolean;
  private readonly latencyMs: number;
  private readonly queueDepth: number;
  private readonly txnStart: number;
  private readonly latchMode: 'IDLE' | 'FAILSAFE';
  private connected = false;
  private now = 0;
  private seq = 0;
  private timers: Timer[] = [];
  private nodes = new Map<number, NodeSim>();
  private telemTargets = new Set<number>();
  private telemAcc = 0;
  private streamAcc = 0;
  private txnCounter = 1;
  private enterTok = new Map<number, number>();
  private failNextWrite: Error | null = null;
  private drops: Fault[] = [];
  private rejects: Fault[] = [];
  private calRejects: Array<{ id: number; status: CalStatus }> = [];
  private interval: ReturnType<typeof setInterval> | null = null;
  private readonly lineCbs = new Set<(line: string) => void>();
  private readonly stateCbs = new Set<(connected: boolean) => void>();

  constructor(options: MockHandOptions = {}) {
    const ids = options.nodes ?? [1, 2, 3];
    if (
      ids.length === 0 ||
      new Set(ids).size !== ids.length ||
      ids.some((n) => !Number.isInteger(n) || n < MIN_NODE_ID || n > MAX_NODE_ID)
    ) {
      throw new RangeError('MockHandTransport nodes must be unique integers within 1..5');
    }
    this.nodeIds = [...ids].sort((a, b) => a - b);
    this.autoStep = options.autoStep ?? true;
    this.latencyMs = options.nodeLatencyMs ?? 40;
    this.queueDepth = options.tuneQueueDepth ?? 8;
    this.txnStart = clamp(Math.trunc(options.txnStart ?? 1), 1, 255);
    this.latchMode = options.latchReportsMode ?? 'IDLE';
    this.resetSim();
  }

  isConnected(): boolean {
    return this.connected;
  }

  onLine(cb: (line: string) => void): Unsubscribe {
    this.lineCbs.add(cb);
    return () => this.lineCbs.delete(cb);
  }

  onStateChange(cb: (connected: boolean) => void): Unsubscribe {
    this.stateCbs.add(cb);
    return () => this.stateCbs.delete(cb);
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    this.resetSim();
    this.connected = true;
    // The hub prints its banners at boot, before any host command can be answered.
    this.emit(`[BOOT] robot_hand_3f hub ${MOCK_HUB_FW} (proto 1)`);
    this.emit(`[HUB] ESP-NOW ready | MAC 02:52:48:00:00:00 | CH 1 | ${MOCK_HUB_FW}`);
    if (this.autoStep && typeof setInterval === 'function') {
      this.interval = setInterval(() => this.step(TICK_MS), TICK_MS);
    }
    for (const cb of [...this.stateCbs]) cb(true);
  }

  async disconnect(): Promise<void> {
    if (!this.connected) return;
    if (this.interval !== null) clearInterval(this.interval);
    this.interval = null;
    this.connected = false;
    for (const cb of [...this.stateCbs]) cb(false);
  }

  async sendLine(line: string, options?: SendOptions): Promise<void> {
    const v = validateOutgoingLine(line);
    if (!v.ok) throw new Error(`Invalid outgoing line: ${v.reason}`);
    if (!this.connected) throw new Error('Transport is not connected');
    if (options?.signal?.aborted) throw new Error('Write aborted');
    if (this.failNextWrite) {
      const e = this.failNextWrite;
      this.failNextWrite = null;
      throw e;
    }
    options?.onWriteStart?.();
    this.hostLines.push(line);
    this.handle(line);
  }

  /** Test helper: deliver a line to the hub CLI without outgoing validation (e.g. > 127 bytes). */
  injectHostLine(line: string): void {
    if (this.connected) this.handle(line);
  }

  // ---- fault injection -------------------------------------------------------------------

  setFailNextWrite(error: Error = new Error('mock write failure')): void {
    this.failNextWrite = error;
  }

  /** The node executes the next matching tune but its @TUNE result is lost (hub TIMEOUT follows). */
  dropNextTuneAck(id: number, cmd?: TuneCmd): void {
    this.drops.push({ id, cmd });
  }

  /** The node echoes the next matching tune with FLAG_TUNE_ERR (result=REJECTED, no effect). */
  rejectNextTune(id: number, cmd?: TuneCmd): void {
    this.rejects.push({ id, cmd });
  }

  /** The next CAL reply from this node carries the given error status instead of success. */
  rejectNextCal(id: number, status: CalStatus = 'ERR_BAD_STATE'): void {
    this.calRejects.push({ id, status });
  }

  injectStall(id: number, axis: 'A' | 'B' = 'A'): void {
    const n = this.nodes.get(id);
    if (n) n.stall[axis === 'A' ? 0 : 1] = true;
  }

  /** Latches failsafe: node goes IDLE with FLAG_FAILSAFE until fresh MODE <id> IDLE or STOP. */
  injectFailsafe(id: number): void {
    const n = this.nodes.get(id);
    if (!n) return;
    n.latched = true;
    this.haltNode(n);
  }

  getNode(id: number): Readonly<NodeSim> | undefined {
    return this.nodes.get(id);
  }

  get virtualTimeMs(): number {
    return this.now;
  }

  // ---- virtual clock + physics -----------------------------------------------------------

  /** Advances the virtual clock by dtMs (in <= 10 ms slices). No-op while disconnected. */
  step(dtMs: number): void {
    if (!this.connected || !(dtMs > 0)) return;
    let rem = dtMs;
    while (rem > 1e-9) {
      const d = Math.min(TICK_MS, rem);
      rem -= d;
      this.advance(d);
    }
  }

  private advance(d: number): void {
    this.now += d;
    this.runTimers();
    for (const n of this.nodes.values()) this.physics(n, d);
    this.streamAcc += d;
    while (this.streamAcc >= TELEM_PERIOD_MS - 1e-9) {
      this.streamAcc -= TELEM_PERIOD_MS;
      for (const n of this.nodes.values()) if (n.mode === 'CALIB') this.emitCal(n, n.calAxis, 'STREAM', 'CAL_OK');
    }
    if (this.telemTargets.size > 0) {
      this.telemAcc += d;
      while (this.telemAcc >= TELEM_PERIOD_MS - 1e-9) {
        this.telemAcc -= TELEM_PERIOD_MS;
        for (const id of [...this.telemTargets].sort((a, b) => a - b)) this.emitTelem(id);
      }
    }
  }

  private schedule(delayMs: number, fn: () => void): void {
    this.timers.push({ at: this.now + delayMs, seq: this.seq++, fn });
  }

  private runTimers(): void {
    for (;;) {
      const due = this.timers.filter((t) => t.at <= this.now + 1e-9).sort((a, b) => a.at - b.at || a.seq - b.seq);
      if (due.length === 0) return;
      const t = due[0];
      this.timers = this.timers.filter((x) => x !== t);
      t.fn();
    }
  }

  private physics(n: NodeSim, d: number): void {
    const k = 1 - Math.exp(-d / 150);
    if (n.mode === 'PID') {
      n.sg90 += (n.sg90Target - n.sg90) * (1 - Math.exp(-d / 100)); // the SG90 only slews while driven
      for (const i of [0, 1] as const) {
        if (n.stall[i] || n.maxPwm <= 0) {
          n.pwm[i] = 0;
          continue;
        }
        // The target is clamped to lim_min..lim_max, and outward drive is zeroed at an endpoint.
        const effTarget = clamp(n.target[i], n.limMin[i], n.limMax[i]);
        const err = effTarget - n.pos[i];
        let pwm = Math.abs(err) > 0.2 ? clamp(Math.round(err * 12), -n.maxPwm, n.maxPwm) : 0;
        if ((n.pos[i] <= n.limMin[i] && pwm < 0) || (n.pos[i] >= n.limMax[i] && pwm > 0)) pwm = 0;
        n.pwm[i] = pwm;
        if ((n.pos[i] <= n.limMin[i] && err < 0) || (n.pos[i] >= n.limMax[i] && err > 0)) continue;
        n.pos[i] = clamp(n.pos[i] + err * k * (n.maxPwm / 1000), n.limMin[i], n.limMax[i]);
      }
    } else if (n.mode === 'RAW') {
      for (const i of [0, 1] as const) {
        let pwm = n.raw[i];
        const max = AXIS_MAX_DEG[AXIS_NAMES[i]];
        const next = n.pos[i] + (pwm / 1000) * 90 * (d / 1000);
        n.pos[i] = clamp(next, SOFT_MIN, max);
        if ((n.pos[i] <= SOFT_MIN && pwm < 0) || (n.pos[i] >= max && pwm > 0)) pwm = 0;
        n.pwm[i] = pwm;
      }
    } else if (n.mode === 'CALIB') {
      if (this.now >= n.jogUntil) n.jogPwm = 0;
      const i = n.calAxis;
      n.pos[i] = clamp(n.pos[i] + (n.jogPwm / 450) * 60 * (d / 1000), SOFT_MIN, AXIS_MAX_DEG[AXIS_NAMES[i]]);
      n.pwm[i] = n.jogPwm;
    }
  }

  private haltNode(n: NodeSim): void {
    n.mode = 'IDLE';
    n.pwm = [0, 0];
    n.raw = [0, 0];
    n.jogPwm = 0;
    n.jogUntil = 0;
    n.target = [n.pos[0], n.pos[1]];
    n.sg90Target = n.sg90;
    n.calBusy = false; // cancels any pending NUDGE / CAP / SAVE (their timers check enterTok too)
    this.enterTok.set(n.id, (this.enterTok.get(n.id) ?? 0) + 1);
  }

  private resetSim(): void {
    this.timers = [];
    this.now = 0;
    this.seq = 0;
    this.telemTargets.clear();
    this.telemAcc = 0;
    this.streamAcc = 0;
    this.txnCounter = this.txnStart;
    this.enterTok.clear();
    this.nodes = new Map(
      this.nodeIds.map((id): [number, NodeSim] => [
        id,
        {
          id, mode: 'IDLE', cmd: 'IDLE', latched: false, pos: [0, 0], target: [0, 0], sg90: 0,
          sg90Target: 0, maxPwm: 1000, pwm: [0, 0], raw: [0, 0], stall: [false, false],
          calValid: [true, true], limMin: [SOFT_MIN, SOFT_MIN], limMax: [AXIS_MAX_DEG.A, AXIS_MAX_DEG.B],
          calBusy: false, sgZero: 0, savedSgZero: 0, lastTxn: 0, tuneErr: false, calAxis: 0, calMask: 0,
          calPoint: 0, jogPwm: 0, jogUntil: 0, queue: [], inFlight: null,
        },
      ]),
    );
  }

  // ---- output -----------------------------------------------------------------------------

  private emit(line: string): void {
    for (const cb of [...this.lineCbs]) cb(line);
  }

  private flagsOf(n: NodeSim): number {
    let f = 0;
    f |= STATUS_FLAGS.SENS_A_OK | STATUS_FLAGS.SENS_B_OK;
    if (n.calValid[0]) f |= STATUS_FLAGS.CAL_A_VALID;
    if (n.calValid[1]) f |= STATUS_FLAGS.CAL_B_VALID;
    if (n.stall[0]) f |= STATUS_FLAGS.STALL_A;
    if (n.stall[1]) f |= STATUS_FLAGS.STALL_B;
    if (n.latched) f |= STATUS_FLAGS.FAILSAFE;
    if (n.mode === 'CALIB') f |= STATUS_FLAGS.CALIB_ACTIVE;
    if (n.tuneErr) f |= STATUS_FLAGS.TUNE_ERR;
    return f;
  }

  private reportedMode(n: NodeSim): NodeMode {
    return n.latched && this.latchMode === 'FAILSAFE' ? 'FAILSAFE' : n.mode;
  }

  private emitTelem(id: number): void {
    const n = this.nodes.get(id);
    if (!n) return;
    const flags = '0x' + this.flagsOf(n).toString(16).toUpperCase().padStart(4, '0');
    this.emit(
      `@TELEM id=${id} online=1 proto=1 fw=${MOCK_NODE_FW} mode=${this.reportedMode(n)} cmd=${n.cmd} ` +
        `flags=${flags} sg90=${n.sg90.toFixed(2)} mcp=${n.pos[0].toFixed(2)} pip=${n.pos[1].toFixed(2)} ` +
        `pwma=${Math.round(n.pwm[0])} pwmb=${Math.round(n.pwm[1])} txn=${n.lastTxn} rssi=-60 per=0.0 age=20`,
    );
  }

  private emitCal(n: NodeSim, axis: AxisIdx, cmd: CalCmd, status: CalStatus): void {
    const code = CAL_STATUS_NAMES.indexOf(status);
    const deg = n.pos[axis];
    this.emit(
      `@CAL id=${n.id} axis=${AXIS_NAMES[axis]} cmd=${cmd} status=${status} code=${code} ` +
        `mask=${n.calMask} point=${n.calPoint} plane=0 bx=${(10 + deg * 0.1).toFixed(3)} ` +
        `by=${(-2 + deg * 0.05).toFixed(3)} bz=${(5 - deg * 0.02).toFixed(3)} deg=${deg.toFixed(2)}`,
    );
  }

  // ---- hub CLI ------------------------------------------------------------------------------

  private target(tok: string | undefined, allowAll: boolean): { label: string; ids: number[] } | null {
    if (tok === undefined) return null;
    if (allowAll && tok.toUpperCase() === 'ALL') return { label: 'ALL', ids: [...this.nodeIds] };
    const id = pNodeId(tok);
    if (id === null) return null;
    return { label: `F${id}`, ids: this.nodes.has(id) ? [id] : [] };
  }

  private handle(line: string): void {
    if (ENCODER.encode(line).length > HUB_MAX_LINE_BYTES) {
      this.emit('ERR: line too long');
      return;
    }
    const t = line.trim().split(/[ \t]+/).filter((x) => x.length > 0);
    if (t.length === 0) return;
    const cmd = t[0].toUpperCase();
    switch (cmd) {
      case 'TELEM': return this.cmdTelem(t);
      case 'STATUS': return this.cmdStatus(t);
      case 'MODE': return this.cmdMode(t);
      case 'POS': return this.cmdPos(t);
      case 'RAW': return this.cmdRaw(t);
      case 'STOP': return this.cmdStop(t);
      case 'PID': case 'PWM': case 'LIM': case 'STALL': case 'DIR':
      case 'SGZERO': case 'CLRSTALL': case 'SAVE':
        return this.cmdTune(cmd as TuneCmd, t);
      case 'CAL': return this.cmdCal(t);
      case 'HELP': case '?':
        return this.emit('Commands: TELEM STATUS MODE POS RAW STOP PID PWM LIM STALL DIR SGZERO CLRSTALL SAVE CAL');
      default:
        return this.emit(`ERR: unknown command '${t[0]}' (type HELP)`);
    }
  }

  private cmdTelem(t: string[]): void {
    const usage = 'ERR: usage TELEM <1-5|ALL|OFF>';
    if (t.length !== 2) return this.emit(usage);
    if (t[1].toUpperCase() === 'OFF') {
      this.telemTargets.clear();
      return this.emit('TELEM OFF');
    }
    const tg = this.target(t[1], true);
    if (!tg) return this.emit(usage);
    if (tg.label === 'ALL') for (const id of this.nodeIds) this.telemTargets.add(id);
    else this.telemTargets.add(Number(t[1]));
    this.emit('TELEM ON (@TELEM lines every 100 ms)');
  }

  private cmdStatus(t: string[]): void {
    if (t.length !== 1) return this.emit('ERR: usage STATUS');
    this.emit(`--- HUB ${MOCK_HUB_FW} (proto 1) | CH 1 | uptime ${Math.floor(this.now / 1000)}s ---`);
    for (let id = MIN_NODE_ID; id <= MAX_NODE_ID; id++) {
      const n = this.nodes.get(id);
      if (!n) {
        this.emit(`[F${id}] OFFLINE | ${MOCK_NODE_FW} P0 | RSSI:0dBm | PER:0.0% | SENS:NONE | FS:0 | AGE:0ms`);
        continue;
      }
      this.emit(
        `[F${id}] ONLINE | ${MOCK_NODE_FW} P1 | ${this.reportedMode(n)} | MCP:${n.pos[0].toFixed(2)} ` +
          `PIP:${n.pos[1].toFixed(2)} SG:${n.sg90.toFixed(2)} | PWM:${Math.round(n.pwm[0])}/${Math.round(n.pwm[1])} | ` +
          `RSSI:-60dBm | PER:0.0% | SENS:OK | FS:${n.latched ? 1 : 0} | AGE:20ms`,
      );
    }
    this.emit('--------------------------------------------------------------');
  }

  private cmdMode(t: string[]): void {
    const usage = 'ERR: usage MODE <1-5|ALL> <IDLE|RAW|PID>';
    const mode = t[2]?.toUpperCase();
    const tg = this.target(t[1], true);
    if (t.length !== 3 || !tg || (mode !== 'IDLE' && mode !== 'RAW' && mode !== 'PID')) return this.emit(usage);
    for (const id of tg.ids) {
      const n = this.nodes.get(id) as NodeSim;
      n.cmd = mode;
      if (mode === 'IDLE') {
        n.latched = false; // a fresh MODE <id> IDLE clears the failsafe latch
        this.haltNode(n);
      } else if (!n.latched) {
        if (n.mode === 'CALIB') this.haltNode(n);
        n.mode = mode; // a setpoint configured by POS before MODE PID is preserved
      } // latched: node refuses PID/RAW (stays IDLE + FLAG_FAILSAFE)
    }
    this.emit(`MODE ${tg.label === 'ALL' ? 'ALL' : t[1]} -> ${mode} (node confirms in @TELEM)`);
  }

  private cmdPos(t: string[]): void {
    const usage = 'ERR: usage POS <1-5> <sg90_deg> <mcp_deg> <pip_deg> [max_pwm 0-1000]';
    if (t.length !== 5 && t.length !== 6) return this.emit(usage);
    const id = pNodeId(t[1]);
    const sg = pFloat(t[2]);
    const mcp = pFloat(t[3]);
    const pip = pFloat(t[4]);
    const mx = t.length === 6 ? pInt(t[5]) : 1000;
    if (id === null || sg === null || mcp === null || pip === null || mx === null || mx < 0 || mx > 1000) {
      return this.emit(usage);
    }
    if (posBoundsError({ sg90: sg, mcp, pip }) !== null) return this.emit(usage); // never clamped
    const n = this.nodes.get(id);
    if (n) {
      n.sg90Target = sg;
      n.target = [mcp, pip];
      n.maxPwm = mx;
    }
    this.emit(`POS F${id} sg90=${sg} mcp=${mcp} pip=${pip} (needs MODE ${id} PID)`);
  }

  private cmdRaw(t: string[]): void {
    const usage = 'ERR: usage RAW <1-5> <pwmA> <pwmB>  (-1000..1000, needs MODE RAW)';
    if (t.length !== 4) return this.emit(usage);
    const id = pNodeId(t[1]);
    const a = pInt(t[2]);
    const b = pInt(t[3]);
    if (id === null || a === null || b === null || Math.abs(a) > 1000 || Math.abs(b) > 1000) {
      return this.emit(usage);
    }
    const n = this.nodes.get(id);
    if (n) n.raw = [a, b];
    this.emit(`RAW F${id} A=${a} B=${b} (needs MODE ${id} RAW)`);
  }

  private cmdStop(t: string[]): void {
    const usage = 'ERR: usage STOP [1-5|ALL]';
    if (t.length > 2) return this.emit(usage);
    const tok = t[1] ?? 'ALL';
    const tg = this.target(tok, true);
    if (!tg) return this.emit(usage);
    const ids = tg.label === 'ALL' ? [...this.nodeIds] : [Number(tok)];
    for (const id of ids) {
      const n = this.nodes.get(id);
      if (n) {
        n.latched = false;
        n.cmd = 'IDLE';
        this.haltNode(n);
        this.purgeTunes(n);
      }
      this.queueStop(id);
    }
    this.emit(`STOP sent to ${tg.label} (IDLE, failsafe latch cleared)`);
  }

  // ---- tune queue (one in-flight per node) --------------------------------------------------

  private nextTxn(lastEcho: number): number {
    let t = this.txnCounter;
    if (t === lastEcho) t = (t % 255) + 1; // avoid a transaction equal to the node's last echo
    this.txnCounter = (t % 255) + 1;
    return t;
  }

  private parseTune(cmd: TuneCmd, t: string[]): { axis: AxisIdx | null; args: number[] } | null {
    const id = pNodeId(t[1]);
    if (id === null) return null;
    const ax = (): AxisIdx | null => pAxis(t[2]);
    const fl = (from: number, count: number): number[] | null => {
      const out: number[] = [];
      for (let i = from; i < from + count; i++) {
        const v = pFloat(t[i]);
        if (v === null) return null;
        out.push(v);
      }
      return out;
    };
    const axis = ax();
    switch (cmd) {
      case 'PID': {
        const a = fl(3, 3);
        if (t.length !== 6 || axis === null || !a || a.some((v) => v < 0 || v > 1000)) return null;
        return { axis, args: a };
      }
      case 'PWM': {
        const a = fl(3, 2);
        if (t.length !== 5 || axis === null || !a || !(a[0] >= 0 && a[0] <= a[1] && a[1] <= 1000)) return null;
        return { axis, args: a };
      }
      case 'LIM': {
        const a = fl(3, 2);
        if (t.length !== 5 || axis === null || !a || !(a[0] >= 0 && a[0] < a[1] && a[1] <= AXIS_MAX_DEG[AXIS_NAMES[axis]])) {
          return null;
        }
        return { axis, args: a };
      }
      case 'STALL': {
        const p = pInt(t[3]);
        const ms = pInt(t[4]);
        if (t.length !== 5 || axis === null || p === null || ms === null) return null;
        return p >= 0 && p <= 1000 && ms >= 20 && ms <= 5000 ? { axis, args: [p, ms] } : null;
      }
      case 'DIR': {
        const a = fl(3, 2);
        if (t.length !== 5 || axis === null || !a || a.some((v) => v !== 1 && v !== -1)) return null;
        return { axis, args: a };
      }
      case 'SGZERO': {
        const a = fl(2, 1);
        return t.length === 3 && a && a[0] >= -45 && a[0] <= 45 ? { axis: null, args: a } : null;
      }
      case 'CLRSTALL':
        return t.length === 3 && axis !== null ? { axis, args: [] } : null;
      case 'SAVE':
        return t.length === 2 ? { axis: null, args: [] } : null;
      default:
        return null;
    }
  }

  private cmdTune(cmd: TuneCmd, t: string[]): void {
    const bad = `ERR: bad arguments for ${cmd} (type HELP)`;
    const p = this.parseTune(cmd, t);
    if (!p) return this.emit(bad);
    const id = Number(t[1]);
    const n = this.nodes.get(id);
    if (n && n.queue.length >= this.queueDepth) return this.emit(bad);
    const entry = this.makeEntry(id, cmd, p.axis, p.args, n?.lastTxn ?? 0);
    if (n) {
      n.queue.push(entry);
      this.pump(n);
    } else {
      this.arm(entry, null);
    }
    this.emit(`${cmd} sent to F${id} (result follows as @TUNE ... ACK|REJECTED|TIMEOUT)`);
  }

  private makeEntry(id: number, cmd: TuneCmd, axis: AxisIdx | null, args: number[], last: number): TuneEntry {
    return {
      id, cmd, axis, args, txn: this.nextTxn(last),
      deadline: 0, cancelled: false, done: false,
    };
  }

  private pump(n: NodeSim): void {
    if (n.inFlight || n.queue.length === 0) return;
    const e = n.queue.shift() as TuneEntry;
    n.inFlight = e;
    this.arm(e, n);
  }

  /** Marks an entry as sent: starts the hub ACK timeout and the node execution. */
  private arm(e: TuneEntry, n: NodeSim | null): void {
    e.deadline = this.now + (e.cmd === 'SAVE' ? 2500 : 1500);
    if (n) this.schedule(this.latencyMs, () => this.execute(e, n));
    this.schedule(e.deadline - this.now, () => {
      if (e.done) return;
      e.done = true;
      this.emitTune(e, 'TIMEOUT');
      if (n && n.inFlight === e) {
        n.inFlight = null;
        this.pump(n);
      }
    });
  }

  private consume(list: Fault[], e: TuneEntry): boolean {
    const i = list.findIndex((f) => f.id === e.id && (f.cmd === undefined || f.cmd === e.cmd));
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  }

  private execute(e: TuneEntry, n: NodeSim): void {
    if (e.done || e.cancelled) return;
    if (this.consume(this.rejects, e)) {
      n.lastTxn = e.txn;
      n.tuneErr = true;
      return this.finish(e, n, 'REJECTED');
    }
    n.tuneErr = false;
    n.lastTxn = e.txn;
    const i = e.axis ?? 0;
    if (e.cmd === 'LIM') {
      n.limMin[i] = e.args[0];
      n.limMax[i] = e.args[1];
    } else if (e.cmd === 'SGZERO') n.sgZero = e.args[0];
    else if (e.cmd === 'SAVE') n.savedSgZero = n.sgZero;
    else if (e.cmd === 'CLRSTALL') n.stall[i] = false;
    if (this.consume(this.drops, e)) return; // ack lost: the hub deadline reports TIMEOUT
    this.finish(e, n, 'ACK');
  }

  private finish(e: TuneEntry, n: NodeSim, result: 'ACK' | 'REJECTED'): void {
    e.done = true;
    this.emitTune(e, result);
    if (n.inFlight === e) {
      n.inFlight = null;
      this.pump(n);
    }
  }

  private emitTune(e: TuneEntry, result: 'ACK' | 'REJECTED' | 'TIMEOUT'): void {
    this.emit(`@TUNE id=${e.id} cmd=${e.cmd} txn=${e.txn} result=${result}`);
  }

  /** STOP preemption: queued one-shots vanish; a sent one is cancelled and later reports TIMEOUT. */
  private purgeTunes(n: NodeSim): void {
    n.queue = [];
    if (n.inFlight) {
      n.inFlight.cancelled = true; // its hub deadline still emits TIMEOUT
      n.inFlight = null;
    }
  }

  private queueStop(id: number): void {
    const n = this.nodes.get(id) ?? null;
    const e = this.makeEntry(id, 'STOP', null, [], n?.lastTxn ?? 0);
    this.arm(e, null);
    if (n) {
      this.schedule(this.latencyMs, () => {
        if (e.done) return;
        n.lastTxn = e.txn;
        n.tuneErr = this.consume(this.rejects, e);
        if (this.consume(this.drops, e)) return;
        e.done = true;
        this.emitTune(e, n.tuneErr ? 'REJECTED' : 'ACK');
      });
    }
  }

  // ---- calibration ------------------------------------------------------------------------------

  private cmdCal(t: string[]): void {
    const usage =
      'ERR: usage CAL ENTER <id> <A|B> | EXIT <id> | JOG <id> <A|B> <pwm> | NUDGE <id> <A|B> <pwm> <ms> | ' +
      `CAP <id> A <${CAL_POINT_DEG_BY_AXIS.A.join('|')}> | CAP <id> B <${CAL_POINT_DEG_BY_AXIS.B.join('|')}> | ` +
      'SAVE <id> <A|B>';
    const sub = t[1]?.toUpperCase() as CalCmd | undefined;
    const id = pNodeId(t[2]);
    if (!sub || id === null) return this.emit(usage);
    const axisTok = t[3];
    const axis = pAxis(axisTok);
    const exact = (len: number): boolean => t.length === len;
    let ok = false;
    let pwm: number | null = null;
    let ms: number | null = null;
    let slot = -1;
    switch (sub) {
      case 'ENTER': case 'SAVE': ok = exact(4) && axis !== null; break;
      case 'EXIT': ok = exact(3); break;
      case 'JOG':
        pwm = pInt(t[4]);
        ok = exact(5) && axis !== null && pwm !== null && Math.abs(pwm) <= 450;
        break;
      case 'NUDGE':
        pwm = pInt(t[4]);
        ms = pInt(t[5]);
        ok = exact(6) && axis !== null && pwm !== null && Math.abs(pwm) <= 450 && ms !== null && ms >= 1 && ms <= 1000;
        break;
      case 'CAP': {
        const a = pInt(t[4]);
        slot = a === null || axis === null ? -1 : calPointIndex(AXIS_NAMES[axis], a);
        ok = exact(5) && axis !== null && slot >= 0;
        break;
      }
      default: ok = false;
    }
    if (!ok) return this.emit(usage);
    const n = this.nodes.get(id);
    this.emit(`CAL ${sub} sent to F${id} (result follows as @CAL ...)`);
    if (!n) return;
    const ax: AxisIdx = axis ?? n.calAxis;
    const inj = this.calRejects.findIndex((r) => r.id === id);
    if (inj >= 0) {
      const { status } = this.calRejects.splice(inj, 1)[0];
      if (status === 'ERR_BAD_STATE') this.emit(this.refusedLine(id));
      return this.emitCal(n, ax, sub, status);
    }
    if (sub === 'EXIT') {
      this.haltNode(n); // EXIT only stops motion; the failsafe latch is unchanged
      n.cmd = 'IDLE';
      return this.emitCal(n, ax, 'EXIT', 'CAL_OK');
    }
    if (n.latched) {
      this.emit(this.refusedLine(id));
      return this.emitCal(n, ax, sub, 'ERR_BAD_STATE');
    }
    if (sub === 'ENTER') return this.calEnter(n, ax);
    if (n.mode !== 'CALIB') return this.emitCal(n, ax, sub, 'ERR_BAD_STATE');
    if (axis !== null && axis !== n.calAxis) {
      // Switching axis: the previous axis must not be left driven.
      n.pwm[n.calAxis] = 0;
      n.jogPwm = 0;
      n.jogUntil = 0;
      n.calAxis = axis;
    }
    // Scheduled completions are bound to this token: STOP / CAL EXIT / MODE IDLE bump enterTok and cancel them.
    const tok = this.enterTok.get(n.id) ?? 0;
    const alive = (): boolean => (this.enterTok.get(n.id) ?? 0) === tok && n.mode === 'CALIB';
    const axisMoving = (n.jogPwm !== 0 && this.now < n.jogUntil) || n.pwm[0] !== 0 || n.pwm[1] !== 0;
    if (sub === 'JOG') {
      if (n.calBusy) return;
      n.jogPwm = clamp(pwm as number, -450, 450);
      n.jogUntil = n.jogPwm === 0 ? 0 : this.now + 150; // hold-to-jog deadman
      if (n.jogPwm === 0) n.pwm[ax] = 0;
    } else if (sub === 'NUDGE') {
      if (pwm === 0) return this.emitCal(n, ax, 'NUDGE', 'ERR_INCOMPLETE');
      if (n.calBusy) return this.emitCal(n, ax, 'NUDGE', 'ERR_NOT_STOPPED');
      const dur = clamp(ms as number, 15, 120);
      n.calBusy = true;
      n.jogPwm = clamp(pwm as number, -450, 450);
      n.jogUntil = this.now + dur;
      this.schedule(dur + 5, () => {
        if (!alive()) return;
        n.calBusy = false;
        n.jogPwm = 0;
        n.pwm[ax] = 0;
        this.emitCal(n, ax, 'NUDGE', 'CAL_OK');
      });
    } else if (sub === 'CAP') {
      // Capture answers only with all axes stopped.
      if (n.calBusy || axisMoving) return this.emitCal(n, ax, 'CAP', 'ERR_NOT_STOPPED');
      n.calBusy = true;
      this.schedule(80, () => {
        if (!alive()) return;
        n.calBusy = false;
        n.calMask |= 1 << slot;
        n.calPoint = slot;
        this.emitCal(n, ax, 'CAP', 'CAL_OK');
      });
    } else if (sub === 'SAVE') {
      if (n.calBusy || axisMoving) return this.emitCal(n, ax, 'SAVE', 'ERR_NOT_STOPPED');
      n.calBusy = true;
      this.schedule(120, () => {
        if (!alive()) return;
        n.calBusy = false;
        const status: CalStatus = n.calMask === 15 ? 'CAL_OK' : 'ERR_INCOMPLETE';
        if (status === 'CAL_OK') n.calValid[ax] = true;
        this.emitCal(n, ax, 'SAVE', status);
      });
    }
  }

  private refusedLine(id: number): string {
    return `ERR: node F${id} refused CAL (failsafe latch set): send MODE ${id} IDLE or STOP ${id}, then retry`;
  }

  private calEnter(n: NodeSim, axis: AxisIdx): void {
    const tok = (this.enterTok.get(n.id) ?? 0) + 1;
    this.enterTok.set(n.id, tok); // cancels any in-flight NUDGE / CAP / SAVE completion...
    n.calBusy = false; // ...so it must not leave the node stuck busy
    n.jogPwm = 0;
    n.jogUntil = 0;
    n.pwm = [0, 0];
    n.calAxis = axis;
    // Deferred: the node waits for the hub's MODE_CALIB heartbeat (<= 300 ms) before replying.
    this.schedule(60, () => {
      if (this.enterTok.get(n.id) !== tok) return; // cancelled by STOP / EXIT / MODE IDLE
      if (n.latched) return this.emitCal(n, axis, 'ENTER', 'ERR_BAD_STATE');
      n.mode = 'CALIB';
      n.cmd = 'CALIB';
      n.pwm = [0, 0];
      n.calBusy = false;
      n.jogPwm = 0;
      n.jogUntil = 0;
      n.calMask = 0;
      n.calPoint = 0;
      this.emitCal(n, axis, 'ENTER', 'CAL_OK');
    });
  }
}
