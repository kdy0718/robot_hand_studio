// Stage 4-A (v1.0.0_s4a) regressions: firmware v1.1.3 sync and DEF-01..DEF-13. Categories A..G follow the spec.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeStore, type NodeStoreEvent } from '../src/core/nodeStore';
import { PoseEngine } from '../src/core/poseEngine';
import { ArbiterError, CommandArbiter } from '../src/protocol/arbiter';
import { parseLine } from '../src/protocol/parser';
import { CAL_POINT_DEG_BY_AXIS, calPointIndex, isValidCalPointDeg, type CalAxis } from '../src/protocol/types';
import { MOCK_HUB_FW, MOCK_NODE_FW, MockHandTransport, type NodeSim } from '../src/transport/mockHand';
import type { ITransport, SendOptions } from '../src/transport/types';
import { HardwareSession } from '../src/ui/hardwareSession';
import { PoseStreamer, splitControllable } from '../src/ui/poseStreamer';
import { canCalExit, computeGates, computeNodeGate } from '../src/ui/uiGating';
import { loadProfileFile } from './helpers';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ---- helpers ---------------------------------------------------------------------------------------

function errCode(fn: () => unknown): string {
  try {
    const r = fn();
    if (r instanceof Promise) r.then(undefined, () => undefined);
    return 'ACCEPTED';
  } catch (e) {
    return e instanceof ArbiterError ? e.code : `OTHER:${String(e)}`;
  }
}

async function arbRig(armed = true) {
  const mock = new MockHandTransport({ autoStep: false });
  const arb = new CommandArbiter(mock);
  const lines: string[] = [];
  mock.onLine((l) => lines.push(l));
  const advance = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 10) {
      mock.step(10);
      await vi.advanceTimersByTimeAsync(10);
    }
  };
  await arb.connect();
  await advance(150);
  if (armed) arb.armMotion();
  return { mock, arb, lines, advance };
}

/** Writes are held until release(); aborting a held write removes it, like the real serial writer queue. */
class HeldTransport implements ITransport {
  readonly kind = 'serial' as const;
  readonly sent: string[] = [];
  hold = false;
  private held: Array<{ line: string; options?: SendOptions; resolve: () => void }> = [];
  private connected = false;
  private readonly lineCbs = new Set<(l: string) => void>();
  private readonly stateCbs = new Set<(c: boolean) => void>();
  isConnected(): boolean {
    return this.connected;
  }
  async connect(): Promise<void> {
    this.connected = true;
    for (const cb of [...this.stateCbs]) cb(true);
  }
  async disconnect(): Promise<void> {
    this.connected = false;
    for (const cb of [...this.stateCbs]) cb(false);
  }
  sendLine(line: string, options?: SendOptions): Promise<void> {
    if (!this.hold) {
      options?.onWriteStart?.();
      this.sent.push(line);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const item = { line, options, resolve };
      this.held.push(item);
      options?.signal?.addEventListener('abort', () => {
        this.held = this.held.filter((h) => h !== item);
        reject(new Error('Write aborted'));
      });
    });
  }
  release(): void {
    this.hold = false;
    for (const h of this.held.splice(0)) {
      h.options?.onWriteStart?.();
      this.sent.push(h.line);
      h.resolve();
    }
  }
  onLine(cb: (l: string) => void): () => void {
    this.lineCbs.add(cb);
    return () => this.lineCbs.delete(cb);
  }
  onStateChange(cb: (c: boolean) => void): () => void {
    this.stateCbs.add(cb);
    return () => this.stateCbs.delete(cb);
  }
  emit(line: string): void {
    for (const cb of [...this.lineCbs]) cb(line);
  }
}

const telem = (id: number, over: Record<string, string | number> = {}): string => {
  const f: Record<string, string | number> = {
    id, online: 1, proto: 1, fw: 'v1.1.3', mode: 'IDLE', cmd: 'IDLE', flags: '0x000F', sg90: 0, mcp: 0, pip: 0,
    pwma: 0, pwmb: 0, txn: 0, rssi: -60, per: 0, age: 20, ...over,
  };
  return '@TELEM ' + Object.entries(f).map(([k, v]) => `${k}=${v}`).join(' ');
};

const calOk = (axis: CalAxis, cmd: string, point: number): string =>
  `@CAL id=1 axis=${axis} cmd=${cmd} status=CAL_OK code=0 mask=1 point=${point} plane=0 bx=0 by=0 bz=0 deg=0`;

/** HardwareSession over the mock hub with an injected clock. `hooks.sleep` replaces every internal wait. */
async function sessionRig(options: { connect?: boolean; arm?: boolean } = {}) {
  const clock = { now: 1000 };
  const hooks = {
    sleep: async (ms: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms);
    },
  };
  const s = new HardwareSession({
    now: () => clock.now,
    sleep: (ms) => hooks.sleep(ms),
    mockOptions: { autoStep: false },
  });
  expect(s.configure('mock', [1, 2, 3])).toBeNull();
  const mock = (s as unknown as { transport: MockHandTransport }).transport;
  const messages: string[] = [];
  s.subscribe((e) => {
    if (e.type === 'message') messages.push(e.text);
  });
  const feed = (ms = 100): void => {
    clock.now += ms;
    mock.step(ms);
  };
  const pump = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 10) {
      clock.now += 10;
      mock.step(10);
      await vi.advanceTimersByTimeAsync(10);
    }
  };
  const emit = (line: string): void => (mock as unknown as { emit: (l: string) => void }).emit(line);
  const node = (id: number): NodeSim => mock.getNode(id) as NodeSim;
  /** Stops this node's @TELEM stream; the node itself stays in the mock hub. */
  const silence = (id: number): void => {
    (mock as unknown as { telemTargets: Set<number> }).telemTargets.delete(id);
  };
  const sent = (prefix: string): string[] => mock.hostLines.filter((l) => l.startsWith(prefix));
  if (options.connect !== false) {
    expect(await s.connect()).toBe(true);
    feed();
    if (options.arm !== false) expect(await s.armMotion()).toBe(true);
  }
  return { s, mock, clock, hooks, messages, feed, pump, emit, node, silence, sent };
}

// ---- C. per-node control gate (DEF-01) -------------------------------------------------------------

type Rig = Awaited<ReturnType<typeof sessionRig>>;

const FAULTS: Array<[string, (r: Rig) => void]> = [
  ['FAILSAFE', (r) => (r.mock.injectFailsafe(2), r.feed())],
  ['STALL', (r) => (r.mock.injectStall(2, 'A'), r.feed())],
  ['STALE', (r) => (r.silence(2), r.feed(600))],
  ['OFFLINE', (r) => (r.silence(2), r.feed(), r.emit(telem(2, { online: 0 })))],
];

describe('C. per-node control gate', () => {
  it.each(FAULTS)('a %s node blocks POS/RAW/mode for itself only', async (reason, fault) => {
    const r = await sessionRig();
    fault(r);
    expect(r.s.getNodeGate(2).blockReason).toBe(reason);
    expect([1, 2, 3].map((id) => r.s.canControlNode(id))).toEqual([true, false, true]);
    expect(await r.s.pos(2, 0, 10, 10)).toBe(false);
    expect(await r.s.raw(2, 100, 100)).toBe(false);
    expect(await r.s.enterPid(2)).toBe(false);
    expect(await r.s.enterRaw(2)).toBe(false);
    expect(await r.s.pos(1, 0, 10, 10)).toBe(true);
    expect(await r.s.allPid([1, 2, 3])).toBe(false);
    expect(r.messages.at(-1)).toMatch(/^ALL PID: skipped .*F2/);
    expect(r.sent('MODE')).toEqual(['MODE 1 PID', 'MODE 3 PID']);
    expect(r.mock.hostLines.filter((l) => /^(POS|RAW|MODE) 2/.test(l))).toEqual([]);
  });

  it('computeNodeGate treats old node data (age) as stale', () => {
    const store = new NodeStore(() => 1000);
    store.ingest(parseLine(telem(1, { mode: 'RAW', age: 501 })));
    const g = computeGates({ connected: true, authority: 'local', arm: 'ARMED' });
    expect(computeNodeGate(g, store.get(1), 1000)).toMatchObject({ fresh: false, canControl: false, blockReason: 'STALE' });
    store.ingest(parseLine(telem(1, { mode: 'RAW' })));
    expect(computeNodeGate(g, store.get(1), 1000)).toMatchObject({ canControl: true, canEditRaw: true, blockReason: null });
    expect(computeNodeGate(g, undefined, 1000)).toMatchObject({ online: false, canControl: false, mode: null });
  });

  const fakePort = () => {
    const sent: string[] = [];
    const faulted = new Set<number>();
    return {
      sent,
      faulted,
      isLive: () => true,
      canControlNode: (id: number) => !faulted.has(id),
      pos: async (id: number, sg90: number, mcp: number, pip: number) => {
        sent.push(`${id}:${sg90}/${mcp}/${pip}`);
        return true;
      },
    };
  };
  const zero = { online: true, fresh: true, sg90: 0, mcp: 0, pip: 0 };
  const streamRig = () => {
    const engine = new PoseEngine(loadProfileFile('3f_human'), { maxDegPerSec: 100 });
    const port = fakePort();
    const streamer = new PoseStreamer(port, engine);
    streamer.seedFromTelemetry(new Map([[1, zero], [2, zero]]));
    const to = (mcp: number) => ({ sg90: 0, mcp, pip: 0 });
    engine.startTarget({ 1: to(80), 2: to(80) });
    streamer.markTargeted([1, 2]);
    const of = (id: number) => port.sent.filter((l) => l.startsWith(`${id}:`));
    return { engine, port, streamer, to, of };
  };

  it('a faulted node stops streaming at once and recovery never replays the old target', () => {
    const { engine, port, streamer, to, of } = streamRig();
    streamer.step(100);
    expect([of(1).length, of(2).length]).toEqual([1, 1]);
    port.faulted.add(2);
    streamer.step(100);
    expect(streamer.isTracked(2)).toBe(false);
    expect([of(1).length, of(2).length]).toEqual([2, 1]); // the healthy node keeps streaming
    port.faulted.delete(2);
    streamer.step(1000);
    expect(of(2)).toHaveLength(1);
    expect(engine.getCurrent()[2].mcp).toBeCloseTo(10, 6); // frozen where it was blocked
    engine.startTarget({ 2: to(20) });
    streamer.markTargeted([2]);
    streamer.step(1000);
    expect(of(2).at(-1)).toBe('2:0/20/0');
  });

  it('adoptNode() re-bases a recovered node on live angles without sending anything', () => {
    const { engine, streamer, of } = streamRig();
    streamer.step(100);
    const before = of(2).length;
    streamer.adoptNode(2, { sg90: 1, mcp: 33, pip: 44 });
    streamer.step(1000);
    expect(of(2)).toHaveLength(before);
    expect(engine.getCurrent()[2]).toEqual({ sg90: 1, mcp: 33, pip: 44 });
  });

  it('drops a target that fails validateTarget instead of retrying it, and splits preset targets', () => {
    const { engine, port, streamer } = streamRig();
    const checked = new PoseStreamer({ ...port, validateTarget: () => 'out of range' }, engine);
    checked.markTargeted([1]);
    checked.step(100);
    expect(checked.isTracked(1)).toBe(false);
    expect(port.sent).toEqual([]);
    streamer.clear();
    const t = { sg90: 0, mcp: 0, pip: 0 };
    expect(splitControllable({ 1: t, 2: t }, (id) => id === 1)).toEqual({ allowed: { 1: t }, skipped: [2] });
  });

  it.each(FAULTS)('a POS buffered before a node turns %s never reaches the wire', async (_reason, fault) => {
    const r = await sessionRig();
    expect(await r.s.pos(1, 0, 10, 10)).toBe(true);
    expect(await r.s.pos(2, 0, 10, 10)).toBe(true);
    fault(r);
    await vi.advanceTimersByTimeAsync(150);
    expect(r.sent('POS')).toEqual(['POS 1 0 10 10']);
  });

  it('cancelNodeMotion() recalls the queued POS and MODE writes of one node only', async () => {
    const t = new HeldTransport();
    const arb = new CommandArbiter(t);
    await arb.connect();
    arb.armMotion();
    t.hold = true;
    arb.pos(1, 0, 10, 10);
    arb.pos(2, 0, 10, 10);
    await vi.advanceTimersByTimeAsync(100);
    const mode = arb.setMode(2, 'PID').then(
      () => 'sent',
      () => 'aborted',
    );
    arb.cancelNodeMotion(2);
    t.release();
    expect(await mode).toBe('aborted');
    expect(t.sent.filter((l) => /^(POS|MODE)/.test(l))).toEqual(['POS 1 0 10 10']);
  });

  it.each([
    ['PID', 'POS'],
    ['RAW', 'RAW'],
  ] as const)('sends no MODE %s when the %s seed write fails', async (mode, seed) => {
    const r = await sessionRig();
    r.mock.setFailNextWrite();
    expect(await (mode === 'PID' ? r.s.enterPid(1) : r.s.enterRaw(1))).toBe(false);
    expect(r.sent('MODE')).toEqual([]);
    expect(r.sent(seed)).toEqual([]);
  });

});

// ---- A. per-axis CAL CAP (DEF-02, DEF-08) ----------------------------------------------------------

describe('A. per-axis CAL CAP', () => {
  it('has one LUT source and maps each angle to point_idx 0..3', () => {
    expect([...CAL_POINT_DEG_BY_AXIS.A]).toEqual([0, 30, 60, 90]);
    expect([...CAL_POINT_DEG_BY_AXIS.B]).toEqual([0, 45, 90, 115]);
    for (const axis of ['A', 'B'] as const) {
      CAL_POINT_DEG_BY_AXIS[axis].forEach((deg, slot) => expect(calPointIndex(axis, deg)).toBe(slot));
    }
    expect(calPointIndex('A', 45)).toBe(-1);
    expect(isValidCalPointDeg('B', 30)).toBe(false);
  });

  it.each([
    ['A', [0, 30, 60, 90], [45, 115, -1, 100, 30.5, Number.NaN]],
    ['B', [0, 45, 90, 115], [30, 60, 120, -1, Number.NaN]],
  ] as const)('arbiter and mock hub agree on axis %s', async (axis, good, bad) => {
    for (const deg of good) {
      const r = await arbRig();
      void r.arb.calCap(1, axis, deg);
      expect(r.mock.hostLines.at(-1)).toBe(`CAL CAP 1 ${axis} ${deg}`);
      expect(r.lines.some((l) => l.startsWith('ERR: usage CAL'))).toBe(false);
    }
    for (const deg of bad) {
      const r = await arbRig();
      expect(errCode(() => r.arb.calCap(1, axis, deg)), String(deg)).toBe('INVALID_ARGUMENT');
      expect(r.mock.hostLines.filter((l) => l.startsWith('CAL CAP'))).toEqual([]);
      await r.mock.sendLine(`CAL CAP 1 ${axis} ${deg}`);
      expect(r.lines.at(-1), String(deg)).toMatch(/^ERR: usage CAL/);
    }
  });

  it('the mock hub reports the LUT slot of each captured angle', async () => {
    for (const axis of ['A', 'B'] as const) {
      const r = await arbRig();
      void r.arb.calEnter(1, axis);
      await r.advance(100);
      for (const [slot, deg] of CAL_POINT_DEG_BY_AXIS[axis].entries()) {
        const cap = r.arb.calCap(1, axis, deg);
        await r.advance(100);
        expect(await cap).toMatchObject({ ok: true, line: { point: slot } });
      }
      expect(r.mock.getNode(1)?.calMask).toBe(15);
    }
  });

  it('a stale CAL_OK for another slot does not resolve the current capture', async () => {
    const t = new HeldTransport();
    const arb = new CommandArbiter(t);
    await arb.connect();
    arb.armMotion();
    let done = false;
    const cap = arb.calCap(1, 'A', 60).then((o) => {
      done = true;
      return o;
    });
    t.emit(calOk('A', 'CAP', 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    t.emit(calOk('A', 'CAP', 2));
    expect(await cap).toMatchObject({ ok: true, status: 'CAL_OK' });
  });
});

// ---- B. POS and LIM ranges (DEF-03, DEF-08) --------------------------------------------------------

describe('B. POS and LIM ranges', () => {
  it.each([
    [-25, 0, 0, true], [90, 90, 115, true], [0, 90, 0, true], [0, 0, 115, true],
    [-25.01, 0, 0, false], [90.01, 0, 0, false], [0, -0.3, 0, false], [0, 91, 0, false], [0, 115, 0, false],
    [0, 0, -1, false], [0, 0, 115.5, false], [Number.NaN, 0, 0, false], [0, Infinity, 0, false], [1e39, 0, 0, false],
  ])('POS sg90=%s mcp=%s pip=%s accepted=%s by both arbiter and mock', async (sg, mcp, pip, ok) => {
    const r = await arbRig();
    expect(errCode(() => r.arb.pos(1, sg, mcp, pip))).toBe(ok ? 'ACCEPTED' : 'INVALID_ARGUMENT');
    await r.advance(150);
    expect(r.mock.hostLines.filter((l) => l.startsWith('POS'))).toHaveLength(ok ? 1 : 0);
    await r.mock.sendLine(`POS 1 ${sg} ${mcp} ${pip}`);
    expect(r.lines.some((l) => l.startsWith('ERR: usage POS'))).toBe(!ok);
  });

  it.each([
    ['A', 0, 90, true], ['A', 0, 91, false], ['A', 0, 115, false], ['B', 0, 115, true], ['B', 0, 116, false],
    ['A', -1, 50, false], ['B', 50, 50, false],
  ] as const)('LIM %s %s..%s accepted=%s by both arbiter and mock', async (axis, min, max, ok) => {
    const r = await arbRig();
    expect(errCode(() => r.arb.lim(1, axis, min, max))).toBe(ok ? 'ACCEPTED' : 'INVALID_ARGUMENT');
    await r.advance(100);
    await r.mock.sendLine(`LIM 1 ${axis} ${min} ${max}`);
    expect(r.lines.includes('ERR: bad arguments for LIM (type HELP)')).toBe(!ok);
  });

  it('falls back to protocol bounds until profile limits are set', async () => {
    const { s } = await sessionRig({ connect: false });
    expect(s.validateTarget(2, { sg90: 90, mcp: 90, pip: 115 })).toBeNull();
    expect(s.validateTarget(2, { sg90: 91, mcp: 0, pip: 0 })).toMatch(/sg90/);
  });

  it('enforces profile SG90 limits per finger on top of the protocol range', async () => {
    const { s, pump, sent } = await sessionRig();
    s.setProfileLimits(loadProfileFile('3f_human').fingers);
    const at = (sg90: number) => ({ sg90, mcp: 0, pip: 0 });
    expect(s.validateTarget(1, at(90))).toBeNull();
    expect(s.validateTarget(1, at(-11))).toMatch(/-10\.\.90/);
    expect(s.validateTarget(2, at(26))).toMatch(/-25\.\.25/);
    expect(await s.pos(2, 26, 0, 0)).toBe(false);
    await pump(150);
    expect(sent('POS')).toEqual([]);
    s.setProfileLimits(loadProfileFile('3f_sym120').fingers);
    expect(s.validateTarget(3, at(21))).toMatch(/-20\.\.20/);
    expect(s.validateTarget(3, at(20))).toBeNull();
  });

  it('PID entry clamps a live seed within 2 deg of a limit, while pos() still rejects it', async () => {
    const r = await sessionRig();
    r.s.setProfileLimits(loadProfileFile('3f_human').fingers);
    r.node(1).pos = [-0.3, 116.5];
    r.node(1).sg90 = -11.5;
    r.node(1).sg90Target = -11.5;
    r.feed();
    expect(await r.s.pos(1, -11.5, -0.3, 116.5)).toBe(false);
    expect(await r.s.enterPid(1)).toBe(true);
    expect(r.sent('POS 1')).toEqual(['POS 1 -10 0 115']);
    expect(r.sent('MODE')).toEqual(['MODE 1 PID']);
  });

  it('PID entry and ALL PID refuse a live seed more than 2 deg out of range', async () => {
    const r = await sessionRig();
    r.node(2).pos = [-2.5, 0];
    r.feed();
    expect(await r.s.enterPid(2)).toBe(false);
    expect(r.messages.at(-1)).toMatch(/F2 live mcp -2\.5 deg/);
    expect(await r.s.allPid([1, 2, 3])).toBe(false);
    expect(r.sent('MODE')).toEqual(['MODE 1 PID', 'MODE 3 PID']);
    expect(r.sent('POS 2')).toEqual([]);
  });
});

// ---- D. Host / firmware state and IDLE confirmation (DEF-04, DEF-06) --------------------------------

describe('D. Host/FW state and IDLE confirmation', () => {
  it('Host ARMED does not clear a node FAILSAFE or make it ready', async () => {
    const r = await sessionRig({ arm: false });
    r.mock.injectFailsafe(2);
    r.feed();
    expect(await r.s.armMotion()).toBe(true);
    r.feed();
    expect(r.s.localEstopLatched).toBe(false);
    expect(r.s.store.get(2)?.statusFlags.FAILSAFE).toBe(true);
    expect(r.s.getNodeGate(2)).toMatchObject({ canControl: false, sg90OutputReady: false, blockReason: 'FAILSAFE' });
    expect(r.messages.at(-1)).toMatch(/does not clear a node FAILSAFE/);
  });

  it('a successful write alone is sent but not confirmed', async () => {
    const r = await sessionRig();
    r.hooks.sleep = async () => undefined; // no telemetry arrives
    const res = await r.s.idle(1);
    expect(res).toMatchObject({ sent: true, confirmed: false, nodes: { 1: { confirmed: false, reason: 'timeout' } } });
  });

  it('confirms only from node data newer than the send (arrival minus age)', async () => {
    const r = await sessionRig();
    r.hooks.sleep = async () => {
      r.clock.now += 10;
      r.mock.step(100); // arrives 10 ms after the send, but the data is 20 ms old
    };
    expect((await r.s.idle(1)).confirmed).toBe(false);
    r.hooks.sleep = async () => r.feed();
    expect((await r.s.idle(1)).confirmed).toBe(true);
  });

  it('confirms FAILSAFE recovery once a newer frame shows IDLE without the latch', async () => {
    const r = await sessionRig();
    r.mock.injectFailsafe(2);
    r.feed();
    r.hooks.sleep = async () => r.feed();
    expect(await r.s.idle(2)).toMatchObject({ confirmed: true, nodes: { 2: { reason: 'confirmed' } } });
    expect(r.s.canControlNode(2)).toBe(true);
  });

  it('ALL IDLE with one offline finger reports the breakdown and is never confirmed', async () => {
    const r = await sessionRig({ connect: false });
    await r.s.connect();
    r.silence(3);
    r.feed();
    r.hooks.sleep = async () => r.feed();
    const res = await r.s.idle('ALL');
    expect(res).toMatchObject({ sent: true, confirmed: false });
    expect(res.nodes[1]).toEqual({ nodeId: 1, confirmed: true, reason: 'confirmed' });
    expect(res.nodes[2].confirmed).toBe(true);
    expect(res.nodes[3]).toEqual({ nodeId: 3, confirmed: false, reason: 'offline' });
    expect(r.messages.at(-1)).toMatch(/Confirmed: F1, F2\. Unconfirmed: F3 \(offline\)/);
  });

  it.each([
    ['stale', (r: Rig) => (r.silence(1), r.feed(600))],
    ['failsafe_still_active', (r: Rig) => (r.mock.injectFailsafe(1), r.feed())],
    ['mode_mismatch', (r: Rig) => (r.mock.injectHostLine('MODE 1 PID'), r.feed())],
  ] as const)('reports %s', async (reason, after) => {
    const r = await sessionRig();
    r.hooks.sleep = async () => after(r);
    expect(await r.s.idle(1)).toMatchObject({ confirmed: false, nodes: { 1: { reason } } });
  });

  it.each([
    ['?', true], ['IDLE', true], ['PID', false], ['RAW', false], ['CALIB', false],
  ])('with mode=IDLE, cmd=%s confirms=%s', async (cmd, ok) => {
    const r = await sessionRig();
    r.hooks.sleep = async () => {
      r.clock.now += 100;
      r.emit(telem(1, { cmd }));
    };
    expect((await r.s.idle(1)).confirmed).toBe(ok);
  });

  it('accepts a frame that arrives while the IDLE write is still completing', async () => {
    const r = await sessionRig();
    const send = r.mock.sendLine.bind(r.mock);
    vi.spyOn(r.mock, 'sendLine').mockImplementation(async (line, options) => {
      await send(line, options);
      if (line !== 'MODE 1 IDLE') return;
      r.clock.now += 100;
      r.emit(telem(1));
    });
    r.hooks.sleep = async () => undefined;
    expect((await r.s.idle(1)).confirmed).toBe(true);
  });

  it('rejects node data older than the stale window even if it is newer than the send', async () => {
    const r = await sessionRig();
    r.hooks.sleep = async () => {
      r.clock.now += 700;
      r.emit(telem(1, { age: 600 }));
    };
    expect(await r.s.idle(1)).toMatchObject({ confirmed: false, nodes: { 1: { reason: 'stale' } } });
  });

  it('revokes an early confirmation that ages out while other nodes are still pending', async () => {
    const r = await sessionRig();
    r.hooks.sleep = async () => {
      r.clock.now += 100;
      r.emit(telem(1));
      r.clock.now += 600;
      r.emit(telem(2));
      r.emit(telem(3));
    };
    const res = await r.s.idle('ALL');
    expect(res.confirmed).toBe(false);
    expect(res.nodes[1]).toMatchObject({ confirmed: false, reason: 'stale' });
    expect(res.nodes[2].confirmed).toBe(true);
  });

  it('ends at once, unconfirmed, when the link drops', async () => {
    const r = await sessionRig();
    r.hooks.sleep = () => new Promise<void>(() => undefined); // only the disconnect can end the wait
    const pending = r.s.idle(1);
    await vi.advanceTimersByTimeAsync(0);
    await r.mock.disconnect();
    expect(await pending).toMatchObject({ sent: true, confirmed: false, nodes: { 1: { reason: 'offline' } } });
  });

});

// ---- E. DISARM / E-STOP / CAL permissions (DEF-05, DEF-13) ------------------------------------------

describe('E. DISARM, E-STOP and CAL permissions', () => {
  it('disarmMotion() sends no STOP and does not claim a physical halt', async () => {
    const r = await sessionRig();
    expect(await r.s.disarmMotion()).toBe(true);
    expect(r.sent('STOP')).toEqual([]);
    expect(r.messages.at(-1)).toMatch(/No STOP was sent/);
  });

  it('an unconfirmed STOP still blocks re-arming', async () => {
    const r = await sessionRig();
    const stop = r.s.emergencyStop(); // the mock is not stepped, so no ACK arrives
    await vi.advanceTimersByTimeAsync(2100);
    expect((await stop)?.confirmed).toBe(false);
    expect(await r.s.armMotion()).toBe(false);
    expect(r.s.localEstopLatched).toBe(true);
  });

  const stateChanging = (arb: CommandArbiter): Array<[string, () => unknown]> => [
    ['calEnter', () => arb.calEnter(1, 'A')],
    ['calCap', () => arb.calCap(1, 'A', 0)],
    ['calSave', () => arb.calSave(1, 'A')],
    ['calNudge', () => arb.calNudge(1, 'A', 100, 50)],
  ];

  it('DISARMED: only calExit is allowed', async () => {
    const r = await arbRig(false);
    for (const [name, fn] of stateChanging(r.arb)) expect(errCode(fn), name).toBe('DISARMED');
    await expect(r.arb.startJog(1, 'A', 100)).rejects.toThrow(/DISARMED/);
    void r.arb.calExit(1);
    expect(r.mock.hostLines.filter((l) => l.startsWith('CAL'))).toEqual(['CAL EXIT 1']);
  });

  it('OBSERVE_ONLY: every CAL call is blocked, including calExit', async () => {
    const r = await arbRig();
    r.arb.setControlAuthority('observe_only');
    for (const [name, fn] of stateChanging(r.arb)) expect(errCode(fn), name).toBe('OBSERVE_ONLY');
    expect(errCode(() => r.arb.startJog(1, 'A', 100))).toBe('OBSERVE_ONLY');
    expect(errCode(() => r.arb.calExit(1))).toBe('OBSERVE_ONLY');
    const gates = (authority: 'local' | 'observe_only') => computeGates({ connected: true, authority, arm: 'DISARMED' });
    expect([canCalExit(gates('local')), canCalExit(gates('observe_only'))]).toEqual([true, false]);
  });

  it('ARMED: every CAL call is accepted', async () => {
    const r = await arbRig();
    for (const [name, fn] of stateChanging(r.arb)) expect(errCode(fn), name).toBe('ACCEPTED');
  });

  it('disarm drops still-queued ENTER/CAP/SAVE but never a queued CAL EXIT', async () => {
    const t = new HeldTransport();
    const arb = new CommandArbiter(t);
    await arb.connect();
    arb.armMotion();
    t.hold = true;
    const armedOnly = [arb.calEnter(1, 'A'), arb.calCap(2, 'A', 0), arb.calSave(3, 'A')];
    void arb.calExit(1);
    await arb.disarmMotion();
    for (const p of armedOnly) expect(await p).toMatchObject({ ok: false, status: 'PURGED' });
    t.release();
    expect(t.sent.filter((l) => l.startsWith('CAL'))).toEqual(['CAL EXIT 1']);
  });

  it('a broadcast STOP rejected by a node outside the online set keeps ARM blocked', async () => {
    const t = new HeldTransport();
    const arb = new CommandArbiter(t);
    await arb.connect();
    t.emit(telem(1));
    const stop = arb.emergencyStop('ALL');
    await vi.advanceTimersByTimeAsync(0); // let the STOP write settle, or ARM is BUSY for that reason alone
    t.emit('@TUNE id=2 cmd=STOP txn=1 result=REJECTED');
    t.emit('@TUNE id=1 cmd=STOP txn=2 result=ACK');
    expect(await stop).toMatchObject({ confirmed: false, outcome: 'REJECTED' });
    expect(errCode(() => arb.armMotion())).toBe('BUSY');
  });

});

// ---- F. raw CLI protection (DEF-07) -----------------------------------------------------------------

describe('F. raw CLI protection', () => {
  it.each([
    ['ADMIN_BLOCKED', ['SCAN', '  sCaN  ', 'SCAN extra', 'REBOOT 1', 'REBOOT ALL', 'reboot   all', '\treboot\t1', 'WIFI a b']],
    ['USE_STRUCTURED_API', ['STOP', '  stop   all ', 'PID 1 A 1 2 3', 'pwm 1 A 1 2', 'LIM 1 A 0 1', 'STALL 1 A 1 20',
      'DIR 1 A 1 1', 'SGZERO 1 0', 'CLRSTALL 1 A', 'SAVE 1', 'CAL EXIT 1', 'POS 1 0 0 0', 'RAW 1 0 0', ' mode  1 pid']],
    ['RAW_BLOCKED', ['DASH ON', 'OTA2', 'FOO', 'STATUS 1', 'HELP me', 'TELEM', 'TELEM 6', 'TELEM ALL x', '']],
  ])('local authority: %s', async (code, list) => {
    const r = await arbRig();
    const before = r.mock.hostLines.length;
    for (const line of list) expect(errCode(() => r.arb.sendRaw(line)), JSON.stringify(line)).toBe(code);
    expect(r.mock.hostLines).toHaveLength(before);
  });

  it('allows the read-only allowlist; TELEM OFF only in local', async () => {
    const r = await arbRig();
    for (const line of ['HELP', '?', ' status ', 'telem   all', 'TELEM 5', 'TELEM OFF']) {
      expect(errCode(() => r.arb.sendRaw(line)), line).toBe('ACCEPTED');
    }
    r.arb.setControlAuthority('observe_only');
    for (const line of ['HELP', '?', 'STATUS', 'TELEM 1']) expect(errCode(() => r.arb.sendRaw(line))).toBe('ACCEPTED');
    expect(errCode(() => r.arb.sendRaw('  telem  off '))).toBe('OBSERVE_ONLY');
  });

  it('the facade returns the refusal instead of throwing', async () => {
    const r = await sessionRig();
    expect(await r.s.sendRawCommand('SCAN')).toMatchObject({ ok: false, code: 'ADMIN_BLOCKED' });
    expect(await r.s.sendRawCommand('STATUS')).toMatchObject({ ok: true });
  });

  it.each(['STATUS\n', '\rHELP', 'TELEM 1\r\n', 'HELP\v'])('rejects %j synchronously and sends nothing', async (line) => {
    const r = await arbRig();
    const before = r.mock.hostLines.length;
    expect(errCode(() => r.arb.sendRaw(line))).toBe('RAW_BLOCKED');
    expect(r.mock.hostLines).toHaveLength(before);
  });

});

// ---- G. SG90 semantics, versions and NodeStore events (DEF-09, DEF-10, DEF-11) ----------------------

describe('G. SG90 semantics, versions and NodeStore events', () => {
  it('reports the split v1.1.3 mock versions', async () => {
    expect([MOCK_HUB_FW, MOCK_NODE_FW]).toEqual(['v1.1.3', 'v1.1.3']);
    const r = await sessionRig();
    expect(r.s.store.get(1)?.fw).toBe(MOCK_NODE_FW);
  });

  it('RAW 0 0 leaves the SG90 target alone', async () => {
    const r = await arbRig();
    r.arb.pos(1, -20, 10, 10);
    await r.advance(150);
    await r.arb.setMode(1, 'RAW');
    r.arb.raw(1, 0, 0);
    await r.advance(150);
    expect(r.mock.getNode(1)?.sg90Target).toBe(-20);
  });

  it('a FAILSAFE latch keeps sg90OutputReady false', () => {
    const store = new NodeStore(() => 0);
    const g = computeGates({ connected: true, authority: 'local', arm: 'ARMED' });
    for (const mode of ['PID', 'RAW']) {
      store.ingest(parseLine(telem(1, { mode })));
      expect(computeNodeGate(g, store.get(1), 0).sg90OutputReady).toBe(true);
      store.ingest(parseLine(telem(1, { mode, flags: '0x004F' })));
      expect(computeNodeGate(g, store.get(1), 0).sg90OutputReady).toBe(false);
    }
  });

  it('emits one typed event per line with monotonic seq/atMs, without changing subscribe()', () => {
    let now = 100;
    const store = new NodeStore(() => now);
    const events: NodeStoreEvent[] = [];
    let states = 0;
    store.subscribe(() => states++);
    store.subscribeEvents(() => {
      throw new Error('bad subscriber');
    });
    const off = store.subscribeEvents((e) => events.push(e));
    store.ingest(parseLine(telem(1)));
    now = 50; // a clock step backwards must not reorder events
    store.ingest(parseLine(calOk('A', 'ENTER', 0)));
    now = 200;
    store.ingest(parseLine('@TUNE id=1 cmd=PID txn=3 result=ACK'));
    store.setLabel(1, 'Thumb');
    store.markAllOffline();
    expect(events.map((e) => [e.kind, e.seq, e.atMs])).toEqual([['telem', 1, 100], ['cal', 2, 100], ['tune', 3, 200]]);
    expect(states).toBe(5);
    expect(store.get(1)).toMatchObject({ telemSeq: 1, lastCalSeq: 2, lastCalMs: 100, lastTuneSeq: 3, lastTuneMs: 200 });
    store.clear();
    store.ingest(parseLine(telem(1)));
    expect(events.at(-1)?.seq).toBe(4);
    off();
    store.ingest(parseLine(telem(1)));
    expect(events).toHaveLength(4);
  });

  it('keeps event order when a subscriber ingests re-entrantly', () => {
    const store = new NodeStore(() => 0);
    const seen: number[] = [];
    store.subscribeEvents((e) => {
      if (e.seq === 1) store.ingest(parseLine(telem(2)));
    });
    store.subscribeEvents((e) => seen.push(e.seq));
    store.ingest(parseLine(telem(1)));
    expect(seen).toEqual([1, 2]);
  });

  it('event payloads stay frame-consistent when a legacy subscriber ingests re-entrantly', () => {
    const store = new NodeStore(() => 0);
    const seen: Array<[number, number]> = [];
    let reentered = false;
    store.subscribe(() => {
      if (reentered) return;
      reentered = true;
      store.ingest(parseLine(telem(1, { mcp: 20, flags: '0x004F' })));
    });
    store.subscribeEvents((e) => seen.push([e.state.mcp, e.state.flags]));
    store.ingest(parseLine(telem(1, { mcp: 10 })));
    expect(seen).toEqual([[10, 0x000f], [20, 0x004f]]);
  });

  it('isolates a rejecting async event subscriber', async () => {
    const store = new NodeStore(() => 0);
    const seen: number[] = [];
    store.subscribeEvents(async () => {
      throw new Error('async subscriber');
    });
    store.subscribeEvents((e) => seen.push(e.seq));
    store.ingest(parseLine(telem(1)));
    await vi.advanceTimersByTimeAsync(0); // an unhandled rejection would fail the run
    expect(seen).toEqual([1]);
  });

});

// ---- Stage 4 facade and CLR STALL -------------------------------------------------------------------

describe('Stage 4 facade', () => {
  it('passes tune calls through and reports CAL refusals as results', async () => {
    const r = await sessionRig({ arm: false });
    const pid = r.s.pid(1, 'A', 1, 2, 3);
    await r.pump(100);
    expect(await pid).toMatchObject({ ok: true, value: { confirmed: true } });
    expect(await r.s.calEnter(1, 'A')).toMatchObject({ ok: false, code: 'DISARMED' });
    const exit = r.s.calExit(1);
    await r.pump(50);
    expect(await exit).toMatchObject({ ok: true, value: { ok: true } });
    expect([r.s.isJogging(), r.s.hasPendingSgSave()]).toEqual([false, false]);
  });

  it.each([
    ['A', ['CLRSTALL 2 A']],
    ['B', ['CLRSTALL 2 B']],
  ] as const)('CLR STALL sends only the stalled axis %s, also while DISARMED', async (axis, expected) => {
    const r = await sessionRig({ arm: false });
    r.mock.injectStall(2, axis);
    r.feed();
    const done = r.s.clearStall(2);
    await r.pump(100);
    expect(await done).toBe(true);
    expect(r.sent('CLRSTALL')).toEqual(expected);
  });

  it('CLR STALL with both axes waits for the A ACK before B, and stops if A is rejected', async () => {
    const r = await sessionRig();
    r.mock.injectStall(2, 'A');
    r.mock.injectStall(2, 'B');
    r.feed();
    const done = r.s.clearStall(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.sent('CLRSTALL')).toEqual(['CLRSTALL 2 A']);
    expect(r.s.canClearStall(2)).toBe(false); // no duplicate click while in flight
    await r.pump(150);
    expect(await done).toBe(true);
    expect(r.sent('CLRSTALL')).toEqual(['CLRSTALL 2 A', 'CLRSTALL 2 B']);

    r.mock.injectStall(1, 'A');
    r.mock.injectStall(1, 'B');
    r.feed();
    r.mock.rejectNextTune(1, 'CLRSTALL');
    const failed = r.s.clearStall(1);
    await r.pump(150);
    expect(await failed).toBe(false);
    expect(r.sent('CLRSTALL 1')).toEqual(['CLRSTALL 1 A']);
  });

  it('CLR STALL is refused in observe_only and for a node that is not stalled', async () => {
    const r = await sessionRig();
    expect(await r.s.clearStall(1)).toBe(false);
    r.mock.injectStall(1, 'A');
    r.feed();
    await r.s.setAuthority('observe_only');
    expect(await r.s.clearStall(1)).toBe(false);
    expect(r.sent('CLRSTALL')).toEqual([]);
  });

  it('CLR STALL is refused while the stalled node is still in PID, and allowed once IDLE', async () => {
    const r = await sessionRig();
    expect(await r.s.enterPid(2)).toBe(true);
    r.mock.injectStall(2, 'A');
    r.feed();
    expect(r.s.store.get(2)?.mode).toBe('PID');
    expect(r.s.canClearStall(2)).toBe(false);
    expect(await r.s.clearStall(2)).toBe(false);
    expect(r.sent('CLRSTALL')).toEqual([]);

    r.hooks.sleep = async () => r.feed();
    expect((await r.s.idle(2)).confirmed).toBe(true);
    expect(r.s.canClearStall(2)).toBe(true);
    const done = r.s.clearStall(2);
    await r.pump(100);
    expect(await done).toBe(true);
    expect(r.sent('CLRSTALL')).toEqual(['CLRSTALL 2 A']);
  });

  it("another finger's mode entry does not abort a two-axis CLR STALL", async () => {
    const r = await sessionRig();
    r.mock.injectStall(2, 'A');
    r.mock.injectStall(2, 'B');
    r.feed();
    const done = r.s.clearStall(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.sent('CLRSTALL')).toEqual(['CLRSTALL 2 A']);
    r.hooks.sleep = async () => undefined;
    expect(await r.s.enterPid(1)).toBe(true);
    await r.pump(150);
    expect(await done).toBe(true);
    expect(r.sent('CLRSTALL')).toEqual(['CLRSTALL 2 A', 'CLRSTALL 2 B']);
  });

  it('dispose() writes STOP, disconnects the transport and leaves no timer running', async () => {
    const s = new HardwareSession({ mockOptions: { autoStep: true } });
    expect(s.configure('mock', [1, 2, 3])).toBeNull();
    const mock = (s as unknown as { transport: MockHandTransport }).transport;
    expect(await s.connect()).toBe(true);
    s.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.hostLines).toContain('STOP');
    expect(mock.isConnected()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

});
