// Stage 4-B (v1.0.0_s4b): Calibration & Tune, Realtime Graph, Raw CLI. Node only (no DOM).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeStore, type NodeStoreEvent } from '../src/core/nodeStore';
import { ArbiterError, CommandArbiter, type SgResult } from '../src/protocol/arbiter';
import { parseLine } from '../src/protocol/parser';
import type { CalAxis } from '../src/protocol/types';
import { MockHandTransport } from '../src/transport/mockHand';
import type { ITransport, SendOptions } from '../src/transport/types';
import {
  CalibrationController,
  FAILSAFE_HINT,
  NUDGE_MS,
  describeSg,
  validateTune,
  type CalibrationPort,
} from '../src/ui/calibrationController';
import {
  CommandHistory,
  ConsoleBuffer,
  MAX_CONSOLE_LINES,
  classifyCommand,
  visibleLines,
} from '../src/ui/cliModel';
import { tapTransport } from '../src/ui/consoleTap';
import { GraphBuffer, csvField, toCsv, toPlotData } from '../src/ui/graphBuffer';
import { HardwareSession } from '../src/ui/hardwareSession';
import { computeGates, computeNodeGate } from '../src/ui/uiGating';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ---- line builders -----------------------------------------------------------------------------------

const telem = (id: number, over: Record<string, string | number> = {}): string => {
  const f: Record<string, string | number> = {
    id, online: 1, proto: 1, fw: 'v1.1.3', mode: 'IDLE', cmd: 'IDLE', flags: '0x000F', sg90: 0, mcp: 0, pip: 0,
    pwma: 0, pwmb: 0, txn: 0, rssi: -60, per: 0, age: 20, ...over,
  };
  return '@TELEM ' + Object.entries(f).map(([k, v]) => `${k}=${v}`).join(' ');
};

const cal = (id: number, axis: CalAxis, cmd: string, mask: number, status = 'CAL_OK'): string =>
  `@CAL id=${id} axis=${axis} cmd=${cmd} status=${status} code=${status === 'CAL_OK' ? 0 : 6} ` +
  `mask=${mask} point=0 plane=0 bx=1 by=2 bz=3 deg=4`;

/** Real NodeStore events for hand-written lines. */
function eventFeed() {
  const clock = { now: 1000 };
  const store = new NodeStore(() => clock.now);
  const events: NodeStoreEvent[] = [];
  store.subscribeEvents((ev) => events.push(ev));
  const push = (line: string, dt = 100): NodeStoreEvent => {
    clock.now += dt;
    store.ingest(parseLine(line));
    return events[events.length - 1];
  };
  return { store, push };
}

// ---- 1. graphBuffer ----------------------------------------------------------------------------------

describe('graphBuffer', () => {
  it('stores each real event once and ignores @TUNE', () => {
    const { push } = eventFeed();
    const g = new GraphBuffer();
    const a = push(telem(1));
    expect(g.ingest(a)).toBe(true);
    expect(g.ingest(a)).toBe(false);
    expect(g.ingest(push('@TUNE id=1 cmd=PID txn=1 result=ACK'))).toBe(false);
    expect(g.samples(1, 'telem')).toHaveLength(1);
    g.clear(1, 'telem');
    expect(g.ingest(a), 'a cleared event is not re-added').toBe(false);
  });

  it('keeps relative time non-decreasing', () => {
    const { push } = eventFeed();
    const g = new GraphBuffer();
    const first = push(telem(1));
    const second = push(telem(1), 500);
    g.ingest(first);
    g.ingest(second);
    g.ingest({ ...second, seq: second.seq + 1, atMs: first.atMs - 1000 });
    expect(g.samples(1, 'telem').map((s) => s.tSec)).toEqual([0, 0.5, 0.5]);
  });

  it('uses one ring per node and stream, so telemetry never evicts @CAL', () => {
    const { push } = eventFeed();
    const g = new GraphBuffer(3);
    g.ingest(push(cal(1, 'A', 'STREAM', 0)));
    for (let i = 0; i < 10; i++) g.ingest(push(telem(1)));
    g.ingest(push(telem(2)));
    expect(g.samples(1, 'telem')).toHaveLength(3);
    expect(g.samples(1, 'cal')).toHaveLength(1);
    expect(g.samples(2, 'telem')).toHaveLength(1);
  });

  it('windows by time and can freeze at a sequence number', () => {
    const { push } = eventFeed();
    const g = new GraphBuffer();
    for (let i = 0; i < 30; i++) g.ingest(push(telem(1, { mcp: i }), 1000));
    expect(g.window(1, 'telem', 10)).toHaveLength(11);
    const frozen = g.latestSeq();
    g.ingest(push(telem(1, { mcp: 99 }), 1000));
    const held = g.window(1, 'telem', 10, frozen);
    expect(held[held.length - 1].seq).toBe(frozen);
    expect(g.samples(1, 'telem')).toHaveLength(31);
  });

  it('breaks the drawn line across silences and axis changes without inventing samples', () => {
    const { push } = eventFeed();
    const g = new GraphBuffer();
    g.ingest(push(telem(1, { mcp: 1 })));
    g.ingest(push(telem(1, { mcp: 2 }), 2000));
    const [x, , mcp] = toPlotData('telem', g.samples(1, 'telem'));
    expect(x).toHaveLength(3);
    expect(mcp).toEqual([1, null, 2]);
    g.ingest(push(cal(1, 'A', 'STREAM', 0)));
    g.ingest(push(cal(1, 'B', 'STREAM', 0)));
    expect(toPlotData('cal', g.samples(1, 'cal'))[1]).toEqual([1, null, 1]);
  });

  it('exports CSV with the commanded SG90 column and RFC 4180 quoting', () => {
    const { push } = eventFeed();
    const g = new GraphBuffer();
    g.ingest(push(telem(1, { sg90: 12.5 })));
    g.ingest(push(cal(1, 'A', 'CAP', 1)));
    const t = toCsv(1, 'telem', g.samples(1, 'telem')).split('\r\n');
    expect(t[0].split(',')).toContain('sg90_cmd_rel_deg');
    expect(t[1].split(',')).toHaveLength(t[0].split(',').length);
    const c = toCsv(1, 'cal', g.samples(1, 'cal')).split('\r\n');
    expect(c[0]).toBe('node_id,stream,seq,t_rel_s,at_ms,axis,cmd,status,mask,point,plane,bx,by,bz,deg');
    expect(c[1]).toContain(',A,CAP,CAL_OK,1,0,0,1,2,3,4');
    expect(csvField('a,"b"\n')).toBe('"a,""b""\n"');
  });
});

// ---- 2. cliModel and the transport tap ---------------------------------------------------------------

describe('cliModel', () => {
  it.each(['STATUS\n', 'STATUS\r', 'STA\0TUS', 'HELP\nSTOP', '\nSTATUS'])('rejects multiline input %j', (line) => {
    expect(classifyCommand(line, 'local')).toEqual({ ok: false, reason: 'multiline' });
  });

  it.each([
    ['', 'empty'], ['  \t ', 'empty'], ['scan', 'admin'], ['Reboot', 'admin'], ['setwifi a b', 'admin'],
    ['stop', 'structured'], ['  pid 1 A 1 0 0', 'structured'], ['CAL EXIT 1', 'structured'],
    ['DASH', 'not_allowlisted'], ['TELEM 9', 'not_allowlisted'], ['bogus', 'not_allowlisted'],
  ])('rejects %j as %s', (line, reason) => {
    expect(classifyCommand(line, 'local')).toEqual({ ok: false, reason });
  });

  it('normalises spacing and case, and flags TELEM OFF', () => {
    expect(classifyCommand(' telem \t all ', 'local')).toEqual({ ok: true, normalized: 'telem all', requiresConfirm: false });
    expect(classifyCommand('telem off', 'local')).toMatchObject({ ok: true, requiresConfirm: true });
    expect(classifyCommand('telem off', 'observe_only')).toEqual({ ok: false, reason: 'telem_off_observe' });
    expect(classifyCommand('status', 'observe_only')).toMatchObject({ ok: true });
  });

  it('accepts exactly what the arbiter sendRaw() accepts', async () => {
    const mock = new MockHandTransport({ autoStep: false });
    const arb = new CommandArbiter(mock);
    await arb.connect();
    const lines = [
      'STATUS', 'status', 'HELP', '?', 'TELEM ALL', 'telem 3', 'TELEM OFF', ' TELEM   1 ', 'TELEM 6', 'TELEM',
      'DASH', 'STOP', 'MODE ALL IDLE', 'POS 1 0 0 0', 'RAW 1 0 0', 'CAL ENTER 1 A', 'PID 1 A 1 0 0', 'PWM 1 A 0 1',
      'LIM 1 A 0 90', 'STALL 1 A 1 20', 'DIR 1 A 1 1', 'SGZERO 1 0', 'CLRSTALL 1 A', 'SAVE 1', 'WIFI x', 'OTA', 'CH 1',
      'SETWIFI a', 'SETID 1', 'SETCH 1', 'SCAN', 'REBOOT', 'STATUS\nSTOP', '',
    ];
    for (const authority of ['local', 'observe_only'] as const) {
      arb.setControlAuthority(authority);
      for (const line of lines) {
        let accepted = true;
        try {
          await arb.sendRaw(line);
        } catch (e) {
          expect(e).toBeInstanceOf(ArbiterError);
          accepted = false;
        }
        expect(classifyCommand(line, authority).ok, `${authority} ${JSON.stringify(line)}`).toBe(accepted);
      }
    }
    arb.dispose();
  });

  it('walks history, restores the draft and keeps at most 50 entries', () => {
    const h = new CommandHistory();
    expect(h.prev('draft')).toBe('draft');
    h.push('STATUS');
    h.push('HELP');
    expect(h.prev('dr')).toBe('HELP');
    expect(h.prev('HELP')).toBe('STATUS');
    expect(h.prev('STATUS')).toBe('STATUS');
    expect(h.next('STATUS')).toBe('HELP');
    expect(h.next('HELP')).toBe('dr');
    for (let i = 0; i < 60; i++) h.push(`TELEM ${i}`);
    let oldest = '';
    for (let i = 0; i < 80; i++) oldest = h.prev(oldest);
    expect(oldest).toBe('TELEM 10');
  });

  it('caps the buffer, evicting high-rate lines first, and filters @TELEM', () => {
    const b = new ConsoleBuffer();
    b.add('tx', 'STATUS', 0);
    b.add('rx', '[F1] ONLINE', 0);
    for (let i = 0; i < 2000; i++) b.add('rx', i % 2 ? telem(1) : cal(1, 'A', 'STREAM', 0), i);
    const all = b.all();
    expect(all).toHaveLength(MAX_CONSOLE_LINES);
    expect(all.slice(0, 2).map((l) => l.text)).toEqual(['STATUS', '[F1] ONLINE']);
    expect(visibleLines(all, false).every((l) => !l.text.startsWith('@TELEM'))).toBe(true);
    expect(visibleLines(all, true)).toHaveLength(MAX_CONSOLE_LINES);
    for (let i = 0; i < 600; i++) b.add('rx', `ERR: ${i}`, i);
    expect(b.all()).toHaveLength(MAX_CONSOLE_LINES);
    expect(b.all()[MAX_CONSOLE_LINES - 1].text).toBe('ERR: 599');
    b.clear();
    expect(b.all()).toEqual([]);
  });
});

describe('tapTransport', () => {
  it('forwards every member and records RX plus low-rate TX that reached the writer', async () => {
    const sent: Array<[string, SendOptions | undefined]> = [];
    let rx: (l: string) => void = () => undefined;
    const state = vi.fn(() => () => undefined);
    const caps = { supportsRawSerialConfig: true, supportsExternalBridge: false };
    let fail = false;
    const inner: ITransport = {
      kind: 'serial',
      capabilities: caps,
      isConnected: () => true,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      sendLine: async (line, options) => {
        sent.push([line, options]);
        if (fail) throw new Error('never written');
        options?.onWriteStart?.();
      },
      onLine: (cb) => {
        rx = cb;
        return () => undefined;
      },
      onStateChange: state,
    };
    const log: string[] = [];
    const t = tapTransport(inner, (dir, text) => log.push(`${dir} ${text}`));
    expect([t.kind, t.capabilities, t.isConnected()]).toEqual(['serial', caps, true]);
    await t.connect();
    await t.disconnect();
    expect(inner.connect).toHaveBeenCalledTimes(1);
    expect(inner.disconnect).toHaveBeenCalledTimes(1);
    const got: string[] = [];
    t.onLine((l) => got.push(l));
    t.onStateChange(() => undefined);
    expect(state).toHaveBeenCalledTimes(1);
    rx('ERR: x');
    const signal = new AbortController().signal;
    const onWriteStart = vi.fn();
    await t.sendLine('STATUS', { signal, onWriteStart });
    expect(onWriteStart).toHaveBeenCalledTimes(1);
    expect(sent[0][1]?.signal).toBe(signal);
    for (const line of ['POS 1 0 0 0', 'RAW 1 0 0', 'CAL JOG 1 A 150']) await t.sendLine(line);
    fail = true;
    await expect(t.sendLine('HELP')).rejects.toThrow('never written');
    expect(got).toEqual(['ERR: x']);
    expect(log).toEqual(['rx ERR: x', 'tx STATUS']);
    expect(sent).toHaveLength(5);
  });
});

// ---- 3. calibrationController with a fake port -------------------------------------------------------

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const okCal = { ok: true as const, value: { id: 1, cmd: 'CAP' as const, ok: true, status: 'CAL_OK' as const } };
const okTune = { ok: true as const, value: { id: 1, cmd: 'PID' as const, result: 'ACK' as const, confirmed: true, source: 'hub' as const } };
const okVoid = { ok: true as const, value: undefined };

function rig() {
  const feed = eventFeed();
  const clock = { now: 0 };
  const state = { connected: true, authority: 'local' as 'local' | 'observe_only', arm: 'ARMED' as 'ARMED' | 'DISARMED', estopped: false, jogging: false, sgPending: false };
  const gates = () => computeGates(state);
  const port = {
    get connected() { return state.connected; },
    get authority() { return state.authority; },
    get arm() { return state.arm; },
    get estopped() { return state.estopped; },
    getNode: (id: number) => feed.store.get(id),
    getNodeGate: (id: number, nowMs: number = clock.now) => computeNodeGate(gates(), feed.store.get(id), nowMs),
    canClearStall: (id: number) => {
      const g = computeNodeGate(gates(), feed.store.get(id), clock.now);
      return g.stall && g.mode === 'IDLE';
    },
    clearStall: vi.fn(async (_id: number) => true),
    idle: vi.fn(async (id: number) => ({ sent: true, confirmed: true, nodes: { [id]: { nodeId: id, confirmed: true, reason: 'confirmed' as const } } })),
    calEnter: vi.fn(async (_id: number, _a: CalAxis) => okCal),
    calExit: vi.fn(async (_id: number) => okCal),
    calNudge: vi.fn(async (_id: number, _a: CalAxis, _p: number, _ms: number) => okCal),
    calCap: vi.fn(async (_id: number, _a: CalAxis, _d: number) => okCal),
    calSave: vi.fn(async (_id: number, _a: CalAxis) => okCal),
    startJog: vi.fn(async (_id: number, _a: CalAxis, _p: number) => {
      state.jogging = true;
      return okVoid;
    }),
    stopJog: vi.fn(async () => {
      state.jogging = false;
      return okVoid;
    }),
    isJogging: () => state.jogging,
    pid: vi.fn(async () => okTune),
    pwm: vi.fn(async () => okTune),
    lim: vi.fn(async () => okTune),
    stall: vi.fn(async () => okTune),
    dir: vi.fn(async () => okTune),
    save: vi.fn(async () => okTune),
    sgzeroAndSave: vi.fn(async (id: number, deg: number) => ({ ok: true as const, value: { id, deg, outcome: 'SAVED', persisted: true, ramOnly: false } as SgResult })),
    hasPendingSgSave: () => state.sgPending,
  } satisfies CalibrationPort;
  const ctrl = new CalibrationController(port);
  feed.store.subscribeEvents((ev) => ctrl.onNodeEvent(ev));
  const push = (line: string): void => {
    feed.push(line);
    clock.now = (feed.store.get(1)?.lastCalMs ?? 0) > clock.now ? (feed.store.get(1)?.lastCalMs as number) : (feed.store.get(1)?.lastTelemMs ?? clock.now);
  };
  const node = (over: Record<string, string | number> = {}): void => push(telem(1, { mode: 'CALIB', cmd: 'CALIB', ...over }));
  const view = () => ctrl.view(clock.now);
  /** ENTER confirmed on `axis`, fresh CALIB telemetry. */
  const enter = async (axis: CalAxis = 'A'): Promise<void> => {
    ctrl.selectAxis(axis);
    await ctrl.enter();
    push(cal(1, axis, 'ENTER', 0));
    node();
  };
  node({ mode: 'IDLE' });
  ctrl.selectNode(1);
  return { ctrl, port, state, clock, push, node, view, enter };
}

describe('calibrationController: motion unlock', () => {
  it('starts locked and only unlocks on a proven CALIB axis', async () => {
    const r = rig();
    expect(r.view().motionUnlock).toBe(false);
    r.node();
    expect(r.ctrl.setMotionUnlock(true), 'CALIB without ENTER proof').toBe(false);
    await r.enter('A');
    expect(r.ctrl.setMotionUnlock(true)).toBe(true);
  });

  it.each<[string, (r: ReturnType<typeof rig>) => void]>([
    ['disarm', (r) => ((r.state.arm = 'DISARMED'), r.ctrl.onSessionEvent({ type: 'disarmed' }))],
    ['estop', (r) => ((r.state.estopped = true), r.ctrl.onSessionEvent({ type: 'estop', confirmed: false, phase: 'pending' }))],
    ['disconnect', (r) => ((r.state.connected = false), r.ctrl.onSessionEvent({ type: 'state' }))],
    ['observe_only', (r) => ((r.state.authority = 'observe_only'), r.ctrl.onSessionEvent({ type: 'state' }))],
    ['node switch', (r) => void r.ctrl.selectNode(2)],
    ['axis switch', (r) => r.ctrl.selectAxis('B')],
    ['tab hide', (r) => r.ctrl.cancelMotion('hide')],
    ['FAILSAFE', (r) => r.node({ flags: '0x004F' })],
    ['STALL', (r) => r.node({ flags: '0x001F' })],
    ['offline', (r) => r.node({ online: 0 })],
    ['stale', (r) => r.ctrl.tick(r.clock.now + 1000)],
    ['mode left CALIB', (r) => r.node({ mode: 'IDLE', age: 0 })],
  ])('relocks on %s', async (_name, trigger) => {
    const r = rig();
    await r.enter('A');
    expect(r.ctrl.setMotionUnlock(true)).toBe(true);
    trigger(r);
    expect(r.view().motionUnlock).toBe(false);
  });
});

describe('calibrationController: per-(node, axis) mask', () => {
  it('enables CAL SAVE only for mask 0x0F on the active axis and never leaks it', async () => {
    const r = rig();
    await r.enter('A');
    r.push(cal(1, 'A', 'CAP', 7));
    expect(r.view().can.save).toBe(false);
    r.push(cal(1, 'A', 'CAP', 15));
    expect(r.view().can.save).toBe(true);

    r.ctrl.selectAxis('B');
    expect(r.view()).toMatchObject({ entry: { mask: 0 }, can: { save: false, cap: false } });
    expect(r.view().hint).toContain('Run CAL EXIT first');
    await r.ctrl.enter();
    r.push(cal(1, 'B', 'STREAM', 15)); // the hub's single mask still holds A's bits
    r.node();
    expect(r.view()).toMatchObject({ entry: { mask: 0 }, can: { save: false } });
    r.push(cal(1, 'B', 'ENTER', 0));
    r.node();
    expect(r.view()).toMatchObject({ activeAxis: 'B', entry: { mask: 0 }, can: { save: false } });

    r.ctrl.selectAxis('A');
    expect(r.view()).toMatchObject({ entry: { mask: 0 }, can: { save: false } });
    await r.ctrl.saveCal();
    expect(r.port.calSave).not.toHaveBeenCalled();
  });

  it('forgets the @CAL reading and saved mark on disconnect', async () => {
    const r = rig();
    await r.enter('A');
    r.push(cal(1, 'A', 'SAVE', 15));
    expect(r.view().entry).toMatchObject({ savedOk: true, mask: 15 });
    r.state.connected = false;
    r.ctrl.onSessionEvent({ type: 'state' });
    expect(r.view().entry).toMatchObject({ lastCal: null, savedOk: false, mask: 0 });
  });

  it('keeps each node separate', async () => {
    const r = rig();
    await r.enter('A');
    r.push(cal(1, 'A', 'CAP', 15));
    r.push(telem(2, { mode: 'CALIB' }));
    r.ctrl.selectNode(2);
    expect(r.view()).toMatchObject({ activeAxis: null, entry: { mask: 0 }, can: { save: false } });
  });
});

describe('calibrationController: gating', () => {
  it.each(['DISARMED', 'observe_only'] as const)('blocks ENTER / CAP / SAVE / NUDGE / JOG while %s', async (what) => {
    const r = rig();
    await r.enter('A');
    r.push(cal(1, 'A', 'CAP', 15));
    r.ctrl.setMotionUnlock(true);
    if (what === 'DISARMED') r.state.arm = 'DISARMED';
    else r.state.authority = 'observe_only';
    r.port.calEnter.mockClear();
    await r.ctrl.enter();
    await r.ctrl.cap(0);
    await r.ctrl.saveCal();
    await r.ctrl.nudge(1, 30, 150);
    await r.ctrl.beginJog(150);
    for (const f of [r.port.calEnter, r.port.calCap, r.port.calSave, r.port.calNudge, r.port.startJog]) {
      expect(f).not.toHaveBeenCalled();
    }
  });

  it('allows CAL EXIT while DISARMED, but not in observe_only', async () => {
    const r = rig();
    r.state.arm = 'DISARMED';
    expect(r.view().can.exit).toBe(true);
    await r.ctrl.exit();
    expect(r.port.calExit).toHaveBeenCalledWith(1);
    expect(r.view().status.cal?.text).toBe('CAL EXIT F1: CAL_OK');
    r.state.authority = 'observe_only';
    expect(r.view().can.exit).toBe(false);
  });

  it('explains FAILSAFE before CAL ENTER', async () => {
    const r = rig();
    r.node({ mode: 'IDLE', flags: '0x004F' });
    expect(r.view()).toMatchObject({ hint: FAILSAFE_HINT, can: { enter: false } });
  });

  it('limits NUDGE to the preset durations and a nonzero PWM up to 450', async () => {
    const r = rig();
    await r.enter('A');
    r.ctrl.setMotionUnlock(true);
    for (const [ms, pwm] of [[14, 150], [121, 150], [30, 0], [30, 451], [30, 1.5]]) await r.ctrl.nudge(1, ms, pwm);
    expect(r.port.calNudge).not.toHaveBeenCalled();
    for (const ms of NUDGE_MS) await r.ctrl.nudge(-1, ms, 450);
    expect(r.port.calNudge.mock.calls.map((c) => [c[2], c[3]])).toEqual(NUDGE_MS.map((ms) => [-450, ms]));
  });
});

describe('calibrationController: concurrency', () => {
  async function unlocked() {
    const r = rig();
    await r.enter('A');
    r.ctrl.setMotionUnlock(true);
    return r;
  }

  it('never revives a jog released while startJog() is in flight', async () => {
    const r = await unlocked();
    const d = deferred<typeof okVoid>();
    r.port.startJog.mockImplementationOnce(() => d.promise);
    const p = r.ctrl.beginJog(150);
    expect(r.view().jogActive).toBe(true);
    r.ctrl.cancelMotion('release');
    expect(r.port.stopJog).toHaveBeenCalledTimes(1);
    await r.ctrl.beginJog(150); // a quick re-press must not overlap the unsettled start
    expect(r.port.startJog).toHaveBeenCalledTimes(1);
    d.resolve(okVoid);
    await p;
    expect(r.port.stopJog).toHaveBeenCalledTimes(2);
    expect(r.view()).toMatchObject({ jogActive: false, motionUnlock: true });
  });

  it('drops a jog the arbiter already ended', async () => {
    const r = await unlocked();
    await r.ctrl.beginJog(150);
    r.state.jogging = false;
    r.ctrl.tick(r.clock.now);
    expect(r.view()).toMatchObject({ jogActive: false, motionUnlock: false });
  });

  it('does not queue a jog release on E-STOP', async () => {
    const r = await unlocked();
    await r.ctrl.beginJog(150);
    r.state.estopped = true;
    r.ctrl.onSessionEvent({ type: 'estop', confirmed: false, phase: 'pending' });
    expect(r.port.stopJog).not.toHaveBeenCalled();
    expect(r.view().jogActive).toBe(false);
  });

  it('ignores the outcome of a cancelled request but stays busy until it settles', async () => {
    const r = await unlocked();
    const d = deferred<typeof okCal>();
    r.port.calCap.mockImplementationOnce(() => d.promise);
    const p = r.ctrl.cap(0);
    r.ctrl.cancelMotion('hide');
    expect(r.view()).toMatchObject({ busy: true, can: { cap: false, exit: true } });
    d.resolve(okCal);
    await p;
    expect(r.view().busy).toBe(false);
    expect(r.view().status.cal?.text).toContain('interrupted');
  });
});

describe('calibrationController: tune, stall and SGZERO', () => {
  it('validates tune values before calling the port', () => {
    const range = { min: 0, max: 90 };
    expect(validateTune('PID', [1, 0, 1000], range)).toBeNull();
    expect(validateTune('PID', [1, 0, 1001], range)).not.toBeNull();
    expect(validateTune('PWM', [100, 100], range)).toBeNull();
    expect(validateTune('PWM', [101, 100], range)).not.toBeNull();
    expect(validateTune('LIM', [0, 90], range)).toBeNull();
    expect(validateTune('LIM', [10, 10], range)).not.toBeNull();
    expect(validateTune('LIM', [0, 91], range)).not.toBeNull();
    expect(validateTune('STALL', [1000, 20], range)).toBeNull();
    expect(validateTune('STALL', [100, 19], range)).not.toBeNull();
    expect(validateTune('DIR', [1, -1], range)).toBeNull();
    expect(validateTune('DIR', [1, 0], range)).not.toBeNull();
    expect(validateTune('PWM', [NaN, 1], range)).not.toBeNull();
  });

  it('CLR STALL goes through clearStall() only, and only in IDLE', async () => {
    const r = rig();
    r.node({ mode: 'PID', flags: '0x001F' });
    expect(r.view()).toMatchObject({ stallHint: 'Switch node to IDLE first', can: { clearStall: false } });
    await r.ctrl.clearStall();
    expect(r.port.clearStall).not.toHaveBeenCalled();
    r.node({ mode: 'IDLE', flags: '0x001F' });
    expect(r.view().can.clearStall).toBe(true);
    await r.ctrl.clearStall();
    expect(r.port.clearStall).toHaveBeenCalledWith(1);
  });

  it('warns on ramOnly, locks the node selector and refuses overlap while pending', async () => {
    const r = rig();
    const d = deferred<{ ok: true; value: SgResult }>();
    r.port.sgzeroAndSave.mockImplementationOnce(() => d.promise);
    await r.ctrl.sgzeroAndSave(46);
    expect(r.port.sgzeroAndSave).not.toHaveBeenCalled();
    const p = r.ctrl.sgzeroAndSave(5);
    expect(r.view().nodeLocked).toBe(true);
    expect(r.ctrl.selectNode(2)).toBe(false);
    await r.ctrl.sgzeroAndSave(6);
    expect(r.port.sgzeroAndSave).toHaveBeenCalledTimes(1);
    r.ctrl.cancelMotion('hide'); // the warning must survive a tab switch
    d.resolve({ ok: true, value: { id: 1, deg: 5, outcome: 'SAVE_TIMEOUT', persisted: false, ramOnly: true } });
    await p;
    expect(r.view().sgStatus).toMatchObject({ level: 'error' });
    expect(r.view().sgStatus?.text).toContain('RAM-only / NOT persisted');
    expect(r.ctrl.selectNode(2)).toBe(true);
    r.state.sgPending = true;
    r.ctrl.selectNode(1);
    expect(r.view().can.sgzero).toBe(false);
  });

  it.each(['SAVED', 'SGZERO_REJECTED', 'SGZERO_TIMEOUT', 'SAVE_REJECTED', 'SAVE_TIMEOUT', 'WRITE_ERROR', 'CANCELLED'] as const)(
    'describes SGZERO outcome %s and follows ramOnly',
    (outcome) => {
      const base: SgResult = { id: 1, deg: 1, outcome, persisted: outcome === 'SAVED', ramOnly: false };
      expect(describeSg(base).text).not.toContain('RAM-only');
      expect(describeSg(base).text).not.toContain('undefined');
      expect(describeSg({ ...base, ramOnly: true }).text).toContain('RAM-only');
    },
  );
});

// ---- 4. HardwareSession + mock hub -------------------------------------------------------------------

async function sessionRig() {
  const clock = { now: 1000 };
  const s = new HardwareSession({
    now: () => clock.now,
    sleep: async (ms) => {
      await vi.advanceTimersByTimeAsync(ms);
    },
    mockOptions: { autoStep: false },
  });
  expect(s.configure('mock', [1, 2, 3])).toBeNull();
  const mock = (s as unknown as { transport: MockHandTransport }).transport;
  const pump = async (ms: number, each?: () => void): Promise<void> => {
    for (let t = 0; t < ms; t += 10) {
      clock.now += 10;
      mock.step(10);
      await vi.advanceTimersByTimeAsync(10);
      each?.();
    }
  };
  expect(await s.connect()).toBe(true);
  await pump(200);
  expect(await s.armMotion()).toBe(true);
  return { s, mock, clock, pump };
}

describe('HardwareSession console feed and getters', () => {
  const texts = (s: HardwareSession, dir: 'rx' | 'tx'): string[] =>
    s.getConsoleLines().filter((l) => l.dir === dir).map((l) => l.text);

  it('captures boot, STATUS, HELP and ERR lines once, in order, through the single RX subscription', async () => {
    const r = await sessionRig();
    expect((r.mock as unknown as { lineCbs: Set<unknown> }).lineCbs.size).toBe(1);
    const seen: number[] = [];
    r.s.subscribeConsole((l) => seen.push(l.seq));
    await r.s.requestStatus();
    await r.s.sendRawCommand('HELP');
    r.mock.injectHostLine('FOO');
    const rx = texts(r.s, 'rx');
    for (const prefix of ['[BOOT]', '[HUB]', '--- HUB', 'Commands:', "ERR: unknown command 'FOO'"]) {
      expect(rx.filter((l) => l.startsWith(prefix)), prefix).toHaveLength(1);
    }
    const all = r.s.getConsoleLines();
    const at = (text: string): number => all.findIndex((l) => l.text.startsWith(text));
    expect(at('[BOOT]')).toBeLessThan(at('[HUB]'));
    expect(at('STATUS')).toBeLessThan(at('--- HUB'));
    expect(all.map((l) => l.seq)).toEqual(all.map((l) => l.seq).sort((a, b) => a - b));
    expect(seen.length).toBeGreaterThan(5);
    expect(texts(r.s, 'tx')).toEqual(expect.arrayContaining(['TELEM ALL', 'STATUS', 'HELP']));
    expect(all.filter((l) => l.isTelem).every((l) => l.text.startsWith('@TELEM'))).toBe(true);
    expect(all.some((l) => l.isTelem)).toBe(true);
  });

  it('does not record POS or JOG frames as TX, and keeps replies within the 500-line cap', async () => {
    const r = await sessionRig();
    await r.s.requestStatus();
    expect(await r.s.pos(1, 0, 10, 0)).toBe(true);
    await r.pump(300);
    expect(r.mock.hostLines.some((l) => l.startsWith('POS 1'))).toBe(true);
    expect(texts(r.s, 'tx').some((l) => l.startsWith('POS'))).toBe(false);
    await r.pump(20000);
    expect(r.s.getConsoleLines()).toHaveLength(MAX_CONSOLE_LINES);
    expect(texts(r.s, 'rx').some((l) => l.startsWith('--- HUB'))).toBe(true);
  });

  it('clearConsole() leaves the store alone and getNode() returns a detached snapshot', async () => {
    const r = await sessionRig();
    r.s.clearConsole();
    expect(r.s.getConsoleLines()).toEqual([]);
    expect(r.s.connected).toBe(true);
    expect(r.s.getNodeIds()).toEqual([1, 2, 3]);
    const snap = r.s.getNode(1)!;
    snap.mcp = 55;
    snap.statusFlags.FAILSAFE = true;
    expect(r.s.store.get(1)?.mcp).toBe(0);
    expect(r.s.store.get(1)?.statusFlags.FAILSAFE).toBe(false);
    expect(r.s.getNode(5)).toBeUndefined();
  });
});

describe('calibration against the mock hub', () => {
  async function calRig() {
    const r = await sessionRig();
    const ctrl = new CalibrationController(r.s);
    r.s.subscribe((e) => ctrl.onSessionEvent(e));
    r.s.subscribeNodeEvents((ev) => ctrl.onNodeEvent(ev));
    ctrl.selectNode(1);
    const settle = async (p: Promise<void>, ms = 200): Promise<void> => {
      await r.pump(ms);
      await p;
    };
    await settle(ctrl.enter());
    return { ...r, ctrl, settle };
  }

  it('captures four points, saves, and never offers CAL SAVE for the other axis', async () => {
    const r = await calRig();
    expect(r.ctrl.view()).toMatchObject({ activeAxis: 'A', gate: { mode: 'CALIB' } });
    for (const deg of [0, 30, 60, 90]) await r.settle(r.ctrl.cap(deg));
    expect(r.ctrl.view()).toMatchObject({ entry: { mask: 15 }, can: { save: true } });
    await r.settle(r.ctrl.saveCal());
    expect(r.ctrl.view().entry.savedOk).toBe(true);

    r.ctrl.selectAxis('B');
    const p = r.ctrl.enter();
    await r.pump(200, () => expect(r.ctrl.view().can.save).toBe(false));
    await p;
    expect(r.ctrl.view()).toMatchObject({ activeAxis: 'B', entry: { mask: 0 } });
  });

  it('releases a held jog with exactly one zero frame', async () => {
    const r = await calRig();
    expect(r.ctrl.setMotionUnlock(true)).toBe(true);
    await r.settle(r.ctrl.beginJog(150));
    expect(r.s.isJogging()).toBe(true);
    r.ctrl.cancelMotion('release');
    await r.pump(200);
    expect(r.s.isJogging()).toBe(false);
    expect(r.mock.hostLines.filter((l) => l === 'CAL JOG 1 A 0')).toHaveLength(1);
    expect(r.s.getConsoleLines().some((l) => l.dir === 'tx' && l.text.startsWith('CAL JOG'))).toBe(false);
  });

  it('writes STOP with no jog release ahead of it on E-STOP', async () => {
    const r = await calRig();
    r.ctrl.setMotionUnlock(true);
    await r.settle(r.ctrl.beginJog(150));
    const before = r.mock.hostLines.length;
    const stop = r.s.emergencyStop();
    expect(r.mock.hostLines.slice(before)).toEqual(['STOP']);
    await r.pump(300);
    await stop;
    expect(r.mock.hostLines.slice(before).some((l) => l.startsWith('CAL JOG'))).toBe(false);
    expect(r.ctrl.view()).toMatchObject({ jogActive: false, motionUnlock: false, activeAxis: null });
  });

  it('can still CAL EXIT after DISARM', async () => {
    const r = await calRig();
    await r.s.disarmMotion();
    await r.settle(r.ctrl.exit());
    expect(r.ctrl.view().status.cal?.text).toBe('CAL EXIT F1: CAL_OK');
    expect(r.mock.getNode(1)?.mode).toBe('IDLE');
  });
});

// ---- audit remediation (plan v1.0.0_s4b e0a5b83) -----------------------------------------------------

describe('s4b remediation: E-STOP, disconnect and dispose', () => {
  it.each(['estop', 'disconnect'] as const)('GEM-01: writes no jog release when %s lands during startJog()', async (what) => {
    const r = rig();
    await r.enter('A');
    r.ctrl.setMotionUnlock(true);
    const d = deferred<typeof okVoid>();
    r.port.startJog.mockImplementationOnce(() => d.promise);
    const p = r.ctrl.beginJog(150);
    if (what === 'estop') {
      r.state.estopped = true;
      r.ctrl.onSessionEvent({ type: 'estop', confirmed: false, phase: 'pending' });
    } else {
      r.state.connected = false;
      r.ctrl.onSessionEvent({ type: 'state' });
    }
    r.ctrl.cancelMotion('escape'); // the same Escape keydown also reaches the Calibration view
    d.resolve(okVoid);
    await p;
    expect(r.port.stopJog).not.toHaveBeenCalled();
  });

  it('GEM-02: dispose() during a jog writes STOP and no jog release', async () => {
    const r = await sessionRig();
    const ctrl = new CalibrationController(r.s);
    r.s.subscribe((e) => ctrl.onSessionEvent(e));
    r.s.subscribeNodeEvents((ev) => ctrl.onNodeEvent(ev));
    ctrl.selectNode(1);
    const entered = ctrl.enter();
    await r.pump(200);
    await entered;
    expect(ctrl.setMotionUnlock(true)).toBe(true);
    const jog = ctrl.beginJog(150);
    await r.pump(200);
    await jog;
    expect(r.s.isJogging()).toBe(true);
    const before = r.mock.hostLines.length;
    r.s.dispose();
    ctrl.cancelMotion('dispose');
    await r.pump(300);
    const after = r.mock.hostLines.slice(before);
    expect(after).toContain('STOP');
    expect(after).not.toContain('CAL JOG 1 A 0');
  });
});

describe('s4b remediation: calibration controller', () => {
  async function inCalib() {
    const r = rig();
    await r.enter('A');
    return r;
  }
  const idleOk = { sent: true, confirmed: true, nodes: {} };
  type Idle = Awaited<ReturnType<CalibrationPort['idle']>>;

  it('GEM-04: Apply DIR reports in the calibration section, Send DIR in the tune section', async () => {
    const r = await inCalib();
    await r.ctrl.applyDir(-1, 1);
    expect(r.view().status.cal?.text).toBe('DIR F1 A: ACK');
    expect(r.view().status.tune).toBeUndefined();
    await r.ctrl.tune('DIR', [-1, 1]);
    expect(r.view().status.tune?.text).toBe('DIR F1 A: ACK');
  });

  it('GEM-05: a new CAP clears the saved mark', async () => {
    const r = await inCalib();
    r.push(cal(1, 'A', 'SAVE', 15));
    expect(r.view().entry.savedOk).toBe(true);
    r.push(cal(1, 'A', 'CAP', 15));
    expect(r.view().entry.savedOk).toBe(false);
  });

  it('CDX-03: a pending IDLE drops the CALIB proof and blocks motion', async () => {
    const r = await inCalib();
    r.ctrl.setMotionUnlock(true);
    const d = deferred<Idle>();
    r.port.idle.mockImplementationOnce(() => d.promise as ReturnType<typeof r.port.idle>);
    const p = r.ctrl.idle();
    r.node(); // telemetry still says CALIB
    expect(r.view()).toMatchObject({
      activeAxis: null,
      motionUnlock: false,
      busy: true,
      can: { unlock: false, enter: false, motion: false, idle: true },
    });
    d.resolve(idleOk);
    await p;
    expect(r.view()).toMatchObject({ busy: false, status: { idle: { text: 'IDLE F1: sent and confirmed' } } });
  });

  it('GEM-06: late IDLE and CLR STALL results do not reach another node', async () => {
    const r = rig();
    const idle = deferred<Idle>();
    r.port.idle.mockImplementationOnce(() => idle.promise as ReturnType<typeof r.port.idle>);
    const a = r.ctrl.idle();
    r.ctrl.selectNode(2);
    idle.resolve(idleOk);
    await a;
    expect(r.view().status).toEqual({});

    r.ctrl.selectNode(1);
    r.node({ mode: 'IDLE', flags: '0x001F' });
    const clear = deferred<boolean>();
    r.port.clearStall.mockImplementationOnce(() => clear.promise);
    const b = r.ctrl.clearStall();
    r.ctrl.selectNode(2);
    clear.resolve(true);
    await b;
    expect(r.view()).toMatchObject({ busy: false, status: {} });
  });

  it('GEM-06: a same-node cancel replaces the waiting text', async () => {
    const r = rig();
    const d = deferred<Idle>();
    r.port.idle.mockImplementationOnce(() => d.promise as ReturnType<typeof r.port.idle>);
    const p = r.ctrl.idle();
    r.ctrl.cancelMotion('hide');
    d.resolve(idleOk);
    await p;
    expect(r.view().status.idle?.text).toBe('IDLE F1: interrupted, result ignored');
  });

  it('CDX-02: the frame that ends a telemetry gap relocks motion without a tick()', async () => {
    const r = await inCalib();
    expect(r.ctrl.setMotionUnlock(true)).toBe(true);
    r.push(telem(1, { mode: 'CALIB', cmd: 'CALIB' })); // control: a normal interval keeps the unlock
    expect(r.view().motionUnlock).toBe(true);
    const ev = eventFeed().push(telem(1, { mode: 'CALIB' }));
    r.ctrl.onNodeEvent({ ...ev, state: { ...ev.state, dtMs: 501 } } as NodeStoreEvent);
    expect(r.view().motionUnlock).toBe(false);
  });

  it('CDX-05: an unsolicited ENTER reply proves nothing', () => {
    const r = rig();
    r.node();
    r.push(cal(1, 'A', 'ENTER', 0));
    expect(r.view().activeAxis).toBeNull();
  });

  it.each(['estop', 'hide'] as const)('CDX-05: an ENTER reply after cancelMotion(%s) proves nothing', async (reason) => {
    const r = rig();
    r.node();
    const d = deferred<typeof okCal>();
    r.port.calEnter.mockImplementationOnce(() => d.promise);
    const p = r.ctrl.enter();
    r.ctrl.cancelMotion(reason);
    r.push(cal(1, 'A', 'ENTER', 0));
    d.resolve(okCal);
    await p;
    expect(r.view().activeAxis).toBeNull();
  });
});

describe('s4b remediation: stall, graph snapshot and console records', () => {
  it.each([
    ['goes stale', null],
    ['leaves IDLE', telem(1, { mode: 'PID', flags: '0x003F' })],
  ])('CDX-04: does not send CLRSTALL B when the node %s', async (_name, line) => {
    const r = await sessionRig();
    r.s.store.ingest(parseLine(telem(1, { flags: '0x003F' })));
    const send = vi.spyOn(r.s, 'clrstall').mockImplementation(async () => {
      if (line === null) r.clock.now += 1000;
      else r.s.store.ingest(parseLine(line));
      return okTune;
    });
    expect(await r.s.clearStall(1)).toBe(false);
    expect(send.mock.calls).toEqual([[1, 'A']]);
  });

  it('CDX-08: a snapshot keeps its window after the live ring evicts it', () => {
    const { push } = eventFeed();
    const g = new GraphBuffer(3);
    for (let i = 0; i < 3; i++) g.ingest(push(telem(1, { mcp: i })));
    const frozen = g.snapshot();
    const held = frozen.window(1, 'telem', 10);
    for (let i = 0; i < 10; i++) g.ingest(push(telem(1, { mcp: 50 })));
    expect(frozen.window(1, 'telem', 10)).toEqual(held);
    expect(held).toHaveLength(3);
  });

  it('CDX-09: console records are frozen', () => {
    const b = new ConsoleBuffer();
    expect(Object.isFrozen(b.add('tx', 'STATUS', 0))).toBe(true);
    expect(b.all().every((l) => Object.isFrozen(l))).toBe(true);
  });
});

// ---- 5. architecture hygiene -------------------------------------------------------------------------

describe('Stage 4-B static scans', () => {
  const SRC = join(process.cwd(), 'src');
  const code = (rel: string): string =>
    readFileSync(join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  /** Module specifiers that survive compilation (`import type` and all-`type` braces are erased). */
  const runtimeImports = (rel: string): string[] =>
    [...code(rel).matchAll(/^(?:import|export)\s+(?!type\b)(?:([^;'"]*?)\s+from\s+)?['"]([^'"]+)['"]/gm)]
      .filter((m) => {
        const braces = /^\{([\s\S]*)\}$/.exec((m[1] ?? '').trim());
        if (!braces) return true;
        const names = braces[1].split(',').map((n) => n.trim()).filter(Boolean);
        return !names.every((n) => n.startsWith('type '));
      })
      .map((m) => m[2]);

  const FILES = ['Calibration.ts', 'RealtimeGraph.ts', 'RawCLI.ts', 'graphBuffer.ts', 'cliModel.ts', 'calibrationController.ts'];

  it('has no runtime path from Tab 3/4 modules to the arbiter, a transport or the node store', () => {
    const seen = new Set<string>();
    const stack = FILES.map((f) => `ui/${f}`);
    while (stack.length > 0) {
      const file = stack.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const spec of runtimeImports(file)) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/arbiter|transport|nodeStore|hardwareSession|safeAction/i);
        if (spec.startsWith('.') && !spec.endsWith('.css')) stack.push(join(file, '..', spec).replace(/\\/g, '/') + '.ts');
      }
    }
    expect(seen.has('ui/uiGating.ts')).toBe(true);
    expect(runtimeImports('ui/Calibration.ts')).toContain('./calibrationController');
  });

  it('never subscribes to lines outside the arbiter path and never runs its own jog timer', () => {
    for (const f of [...FILES, 'hardwareSession.ts']) expect(code(`ui/${f}`), f).not.toMatch(/\.onLine\(/);
    expect(code('ui/consoleTap.ts').match(/\.onLine\(/g)).toHaveLength(1);
    for (const f of ['Calibration.ts', 'calibrationController.ts']) expect(code(`ui/${f}`), f).not.toMatch(/setInterval\(/);
  });

  it('keeps Layout Lab isolated from the new modules', () => {
    for (const f of ['LayoutLab.ts', 'layoutLabController.ts', 'layoutAnalysis.ts']) {
      expect(code(`ui/${f}`), f).not.toMatch(/Calibration|RealtimeGraph|RawCLI|graphBuffer|cliModel|consoleTap/);
    }
  });

  it('wires two containers and disposes calibration after the session', () => {
    const main = code('main.ts');
    expect(main).toMatch(/shell\.panels\.graph\.append\(graphSection, cliSection\)/);
    expect(main.indexOf('session.dispose()')).toBeLessThan(main.indexOf('calibration.dispose()'));
    for (const d of ['realtimeGraph.dispose()', 'rawCli.dispose()']) {
      expect(main.indexOf(d)).toBeLessThan(main.indexOf('session.dispose()'));
    }
  });
});
