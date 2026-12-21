// Stage 2.5 (v1.0.0_s2_5) extensibility boundaries: transport kinds/baud rate, arbiter cadence + control authority,
// isolated aux sensor store, profile schema versioning / coordinate frame / wrist slot.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUX_SENSOR_SOURCES, AuxSensorStore, type AuxSensorInput } from '../src/core/auxSensorStore';
import { NodeStore } from '../src/core/nodeStore';
import {
  cloneProfile,
  COORDINATE_FRAMES,
  FINGER_LINK_NAMES,
  HAND_TYPES,
  parseHandProfile,
  ProfileValidationError,
} from '../src/core/profileSchema';
import {
  ArbiterError,
  CommandArbiter,
  type ArbiterOptions,
  TIMING,
  type CalOutcome,
  type SgResult,
  type StopResult,
} from '../src/protocol/arbiter';
import { MockHandTransport } from '../src/transport/mockHand';
import {
  DEFAULT_TRANSPORT_CAPABILITIES,
  getTransportCapabilities,
  type ITransport,
  type SendOptions,
  type TransportKind,
} from '../src/transport/types';
import { MAX_BAUD_RATE, MIN_BAUD_RATE, WebSerialTransport } from '../src/transport/webSerial';
import { loadProfileFile, readProfileJson } from './helpers';

type Json = Record<string, any>;
const rawProfile = (name: string): Json => structuredClone(readProfileJson(name)) as Json;

// ---- transport -------------------------------------------------------------------------------------------

function fakePort(): { port: SerialPort; open: ReturnType<typeof vi.fn>; setSignals: ReturnType<typeof vi.fn> } {
  const open = vi.fn(async () => {});
  const setSignals = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const readable = new ReadableStream<Uint8Array>({ start() {} });
  const writable = new WritableStream<Uint8Array>({ write() {} });
  return { port: { open, setSignals, close, readable, writable } as unknown as SerialPort, open, setSignals };
}

/** Minimal 'websocket'-kind transport double (no capabilities declared). */
class WsStub implements ITransport {
  readonly kind: TransportKind = 'websocket';
  readonly sent: string[] = [];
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
  async sendLine(line: string, options?: SendOptions): Promise<void> {
    options?.onWriteStart?.();
    this.sent.push(line);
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

/** Link that can drop without notifying: isConnected() turns false and every write rejects. */
class DropStub extends WsStub {
  dropped = false;
  override isConnected(): boolean {
    return !this.dropped && super.isConnected();
  }
  override async sendLine(line: string, options?: SendOptions): Promise<void> {
    if (this.dropped) throw new Error('Transport is not connected');
    return super.sendLine(line, options);
  }
}


describe('transport extensibility', () => {
  it("TransportKind accepts 'websocket' and an undeclared capability set falls back to frozen defaults", () => {
    const ws = new WsStub();
    expect(ws.kind).toBe('websocket');
    expect(getTransportCapabilities(ws)).toBe(DEFAULT_TRANSPORT_CAPABILITIES);
    expect(DEFAULT_TRANSPORT_CAPABILITIES).toEqual({ supportsRawSerialConfig: false, supportsExternalBridge: false });
    expect(Object.isFrozen(DEFAULT_TRANSPORT_CAPABILITIES)).toBe(true);
    // Existing transports keep working without declaring anything new.
    expect(new MockHandTransport({ autoStep: false }).kind).toBe('mock');
    expect(getTransportCapabilities(new MockHandTransport({ autoStep: false }))).toBe(DEFAULT_TRANSPORT_CAPABILITIES);
  });

  it('WebSerialTransport defaults to 115200 and declares serial capabilities', async () => {
    const f = fakePort();
    const t = new WebSerialTransport({ requestPort: async () => f.port });
    expect(t.baudRate).toBe(115200);
    expect(t.kind).toBe('serial');
    expect(t.capabilities).toEqual({ supportsRawSerialConfig: true, supportsExternalBridge: false });
    expect(getTransportCapabilities(t).supportsRawSerialConfig).toBe(true);
    await t.connect();
    expect(f.open).toHaveBeenCalledWith({ baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' });
    expect(f.setSignals).toHaveBeenCalledWith({ dataTerminalReady: true, requestToSend: false });
    await t.disconnect();
  });

  it('WebSerialTransport opens with a custom baud rate and keeps 8N1 + DTR/RTS signalling', async () => {
    const f = fakePort();
    const t = new WebSerialTransport({ requestPort: async () => f.port, baudRate: 921600 });
    expect(t.baudRate).toBe(921600);
    await t.connect();
    expect(f.open).toHaveBeenCalledWith({ baudRate: 921600, dataBits: 8, stopBits: 1, parity: 'none' });
    expect(f.setSignals).toHaveBeenCalledWith({ dataTerminalReady: true, requestToSend: false });
    await expect(t.sendLine('A'.repeat(128))).rejects.toThrow(/Invalid outgoing line/); // 127-byte guard intact
    await t.disconnect();
  });

  it('accepts the baud rate boundaries and rejects everything else with RangeError', () => {
    expect(new WebSerialTransport({ baudRate: MIN_BAUD_RATE }).baudRate).toBe(9600);
    expect(new WebSerialTransport({ baudRate: MAX_BAUD_RATE }).baudRate).toBe(2000000);
    const invalid = [0, -9600, 9599, 2000001, 115200.5, Number.NaN, Infinity, -Infinity, '115200', null];
    for (const bad of invalid as unknown as number[]) {
      expect(() => new WebSerialTransport({ baudRate: bad }), String(bad)).toThrow(RangeError);
    }
  });
});

// ---- arbiter helpers -------------------------------------------------------------------------------------

async function rig(opts: ArbiterOptions = {}) {
  const mock = new MockHandTransport({ autoStep: false });
  const arb = new CommandArbiter(mock, opts);
  const advance = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 10) {
      mock.step(10);
      await vi.advanceTimersByTimeAsync(10);
    }
  };
  await arb.connect();
  await advance(150); // TELEM ALL answered: nodes 1..3 are known online
  return { mock, arb, advance };
}
type Rig = Awaited<ReturnType<typeof rig>>;

const sent = (r: Rig, prefix: string): string[] => r.mock.hostLines.filter((l) => l.startsWith(prefix));

function errCode(e: unknown): string {
  return e instanceof ArbiterError ? e.code : `OTHER:${String(e)}`;
}

/** Catches ONLY a synchronous throw. A call that returns (even a rejecting promise) yields 'RETURNED'. */
function syncCodeOf(fn: () => unknown): string {
  try {
    const r = fn();
    if (r instanceof Promise) r.then(undefined, () => undefined); // keep a rejecting promise from going unhandled
    return 'RETURNED';
  } catch (e) {
    return errCode(e);
  }
}

/** Runs `fn`; returns the ArbiterError code if it throws synchronously or returns a promise that rejects. */
async function codeOf(fn: () => unknown): Promise<string | undefined> {
  let code: string | undefined;
  try {
    const r = fn();
    if (r instanceof Promise) r.then(undefined, (e: unknown) => (code = errCode(e)));
  } catch (e) {
    return errCode(e);
  }
  await vi.advanceTimersByTimeAsync(0);
  return code;
}

function track<T>(p: Promise<T>): { done: boolean; value: T | undefined } {
  const s: { done: boolean; value: T | undefined } = { done: false, value: undefined };
  void p.then((v) => {
    s.done = true;
    s.value = v;
  });
  return s;
}

const TUNE_ACK = (id: number, cmd: string, txn = 1): string => `@TUNE id=${id} cmd=${cmd} txn=${txn} result=ACK`;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('arbiter posFlushIntervalMs', () => {
  it('defaults to 100 ms (10 Hz) and exposes the value', async () => {
    const r = await rig();
    expect(r.arb.getPosFlushIntervalMs()).toBe(100);
    r.arb.armMotion();
    r.arb.pos(1, 0, 10, 20);
    await vi.advanceTimersByTimeAsync(90);
    expect(sent(r, 'POS')).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent(r, 'POS')).toEqual(['POS 1 0 10 20']);
  });

  it('flushes at a custom 20 ms (50 Hz) cadence and still coalesces to the latest value', async () => {
    const r = await rig({ posFlushIntervalMs: 20 });
    expect(r.arb.getPosFlushIntervalMs()).toBe(20);
    r.arb.armMotion();
    for (let i = 1; i <= 5; i++) r.arb.pos(1, 0, i, i);
    await vi.advanceTimersByTimeAsync(19);
    expect(sent(r, 'POS')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent(r, 'POS')).toEqual(['POS 1 0 5 5']);
    r.arb.pos(1, 0, 30, 30);
    await vi.advanceTimersByTimeAsync(20);
    expect(sent(r, 'POS')).toEqual(['POS 1 0 5 5', 'POS 1 0 30 30']);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent(r, 'POS')).toHaveLength(2); // nothing new buffered, nothing re-sent
  });

  it('accepts the 10 and 1000 ms boundaries', () => {
    const mk = (ms: number): number =>
      new CommandArbiter(new MockHandTransport({ autoStep: false }), { posFlushIntervalMs: ms }).getPosFlushIntervalMs();
    expect(mk(10)).toBe(10);
    expect(mk(1000)).toBe(1000);
  });

  it('rejects invalid intervals with INVALID_ARGUMENT and leaves no transport subscription behind', () => {
    for (const bad of [0, 9, 1001, -20, 20.5, Number.NaN, Infinity, '20', null] as unknown as number[]) {
      const t = new MockHandTransport({ autoStep: false });
      const lineSub = vi.spyOn(t, 'onLine');
      let code: string | undefined;
      try {
        new CommandArbiter(t, { posFlushIntervalMs: bad });
      } catch (e) {
        code = errCode(e);
      }
      expect(code, String(bad)).toBe('INVALID_ARGUMENT');
      expect(lineSub).not.toHaveBeenCalled();
    }
  });
});

describe("arbiter control authority: 'observe_only' blocking", () => {
  it("defaults to 'local', is idempotent, notifies once per change, and isolates listener errors", async () => {
    const r = await rig();
    expect(r.arb.getControlAuthority()).toBe('local');
    const events: string[] = [];
    r.arb.onControlAuthorityChange(() => {
      throw new Error('bad listener');
    });
    const off = r.arb.onControlAuthorityChange((a) => events.push(a));
    r.arb.setControlAuthority('local'); // unchanged: no event
    r.arb.setControlAuthority('observe_only');
    r.arb.setControlAuthority('observe_only'); // unchanged: no event
    expect(events).toEqual(['observe_only']);
    r.arb.setControlAuthority('local');
    expect(events).toEqual(['observe_only', 'local']);
    off();
    r.arb.setControlAuthority('observe_only');
    expect(events).toEqual(['observe_only', 'local']);
    expect(() => r.arb.setControlAuthority('bogus' as never)).toThrow(ArbiterError);
  });

  it('blocks POS/RAW/arm/MODE PID|RAW/tunes/CAL/jog/raw motion locally without touching the transport', async () => {
    const r = await rig();
    r.arb.setControlAuthority('observe_only');
    const before = r.mock.hostLines.length;
    const attempts: Array<[string, () => unknown]> = [
      ['armMotion', () => r.arb.armMotion()],
      ['pos', () => r.arb.pos(1, 0, 10, 10)],
      ['raw', () => r.arb.raw(1, 10, 10)],
      ['MODE PID', () => r.arb.setMode(1, 'PID')],
      ['MODE RAW', () => r.arb.setMode('ALL', 'RAW')],
      ['pid', () => r.arb.pid(1, 'A', 1, 2, 3)],
      ['pwm', () => r.arb.pwm(1, 'A', 10, 500)],
      ['lim', () => r.arb.lim(1, 'A', 5, 100)],
      ['stall', () => r.arb.stall(1, 'A', 300, 100)],
      ['dir', () => r.arb.dir(1, 'A', 1, 1)],
      ['clrstall', () => r.arb.clrstall(1, 'A')],
      ['save', () => r.arb.save(1)],
      ['sgzeroAndSave', () => r.arb.sgzeroAndSave(1, 5)],
      ['calEnter', () => r.arb.calEnter(1, 'A')],
      ['calExit', () => r.arb.calExit(1)],
      ['calNudge', () => r.arb.calNudge(1, 'A', 100, 50)],
      ['calCap', () => r.arb.calCap(1, 'A', 0)],
      ['calSave', () => r.arb.calSave(1, 'A')],
      ['startJog', () => r.arb.startJog(1, 'A', 100)],
      ['sendRaw POS', () => r.arb.sendRaw('POS 1 0 1 1')],
      ['sendRaw MODE', () => r.arb.sendRaw('MODE 1 PID')],
      ['sendRaw unknown', () => r.arb.sendRaw('FOO')],
    ];
    // Every gated method throws synchronously (startJog included), not through a rejected promise.
    for (const [name, fn] of attempts) expect(syncCodeOf(fn), name).toBe('OBSERVE_ONLY');
    // Authority wins over argument validation: malformed arguments still report OBSERVE_ONLY while observing.
    const malformed: Array<[string, () => unknown]> = [
      ['pid', () => r.arb.pid(99 as never, 'Z' as never, -1, 0, 0)],
      ['pwm', () => r.arb.pwm(99 as never, 'Z' as never, -1, 0)],
      ['lim', () => r.arb.lim(99 as never, 'Z' as never, 50, 10)],
      ['stall', () => r.arb.stall(99 as never, 'Z' as never, -1, 0)],
      ['dir', () => r.arb.dir(99 as never, 'Z' as never, 0 as never, 0 as never)],
      ['clrstall', () => r.arb.clrstall(99 as never, 'Z' as never)],
      ['save', () => r.arb.save(99 as never)],
      ['calEnter', () => r.arb.calEnter(99 as never, 'Z' as never)],
      ['calCap', () => r.arb.calCap(99 as never, 'Z' as never, 7 as never)],
      ['calSave', () => r.arb.calSave(99 as never, 'Z' as never)],
      ['startJog', () => r.arb.startJog(99 as never, 'Z' as never, 9999)],
      ['setMode PID', () => r.arb.setMode(99 as never, 'PID')],
      ['setMode RAW', () => r.arb.setMode(99 as never, 'RAW')],
    ];
    for (const [name, fn] of malformed) expect(syncCodeOf(fn), `malformed ${name}`).toBe('OBSERVE_ONLY');
    expect(syncCodeOf(() => r.arb.setMode(1, 'BOGUS' as never))).toBe('INVALID_ARGUMENT'); // enum check stays first
    expect(r.arb.getArmState()).toBe('DISARMED');
    expect(r.mock.hostLines).toHaveLength(before);
    await r.advance(300);
    expect(r.mock.hostLines).toHaveLength(before);
  });

  it('keeps read-only monitoring and fail-safe stop actions allowed', async () => {
    const r = await rig();
    r.arb.setControlAuthority('observe_only');
    await r.arb.requestTelem('ALL');
    await r.arb.requestStatus();
    await r.arb.setMode(1, 'IDLE'); // only stops motion
    await r.arb.stopJog(); // no jog active: no-op, never throws
    expect(r.mock.hostLines.slice(-3)).toEqual(['TELEM ALL', 'STATUS', 'MODE 1 IDLE']);
  });

  it('sendRaw allows only exact read-only TELEM <1-5|ALL>/STATUS/HELP/? forms (trimmed, case-insensitive)', async () => {
    const r = await rig();
    r.arb.setControlAuthority('observe_only');
    const okLines = ['TELEM ALL', '  telem   all ', 'TELEM 3', 'status', 'HELP', '?', '\tstatus\t'];
    for (const ok of okLines) expect(await codeOf(() => r.arb.sendRaw(ok)), ok).toBeUndefined();
    const noLines = ['STATUS 1', 'TELEM 100', 'TELEM', 'TELEM ALL x', 'TELEM 6', 'TELEM 0', 'HELP POS', '? x', 'STOP', 'STOP 1', ''];
    for (const no of noLines) expect(await codeOf(() => r.arb.sendRaw(no)), no).toBe('OBSERVE_ONLY');
    expect(await codeOf(() => r.arb.sendRaw('WIFI x'))).toBe('ADMIN_BLOCKED'); // admin verbs stay refused regardless
    expect(r.mock.hostLines.slice(-7)).toEqual(okLines);
  });

  it('blocks TELEM OFF and every mutating TELEM <arg> form in observe_only (no hub-wide telemetry shutdown)', async () => {
    const r = await rig();
    const lines: string[] = [];
    r.mock.onLine((l) => lines.push(l));
    await r.advance(150); // telemetry is streaming (TELEM ALL was sent on connect)
    expect(lines.some((l) => l.startsWith('@TELEM'))).toBe(true);
    r.arb.setControlAuthority('observe_only');
    const before = r.mock.hostLines.length;
    const offForms = ['TELEM OFF', 'telem off', '  Telem   OFF  ', '\tTELEM\tOFF\t', 'TELEM  off'];
    for (const f of offForms) expect(syncCodeOf(() => r.arb.sendRaw(f)), f).toBe('OBSERVE_ONLY');
    const otherArgs = ['TELEM ON', 'TELEM 100', 'TELEM 0', 'TELEM 6', 'TELEM -1', 'TELEM ALL OFF', 'TELEM OFF ALL', 'TELEM 1 2', 'TELEM1', 'TELEM'];
    for (const f of otherArgs) expect(syncCodeOf(() => r.arb.sendRaw(f)), f).toBe('OBSERVE_ONLY');
    // The structured API is gated the same way, synchronously, before any write.
    expect(syncCodeOf(() => r.arb.requestTelem('OFF'))).toBe('OBSERVE_ONLY');
    expect(r.mock.hostLines).toHaveLength(before); // nothing reached the transport
    await r.advance(300);
    expect(r.mock.hostLines).toHaveLength(before);
    lines.length = 0;
    await r.advance(200);
    expect(lines.some((l) => l.startsWith('@TELEM'))).toBe(true); // the stream is still running
    expect(r.mock.hostLines.filter((l) => /telem\s+off/i.test(l))).toEqual([]);
    // Enabling telemetry remains monitoring and is still allowed.
    await r.arb.requestTelem('ALL');
    await r.arb.requestTelem(2);
    await r.arb.sendRaw('TELEM 3');
    expect(r.mock.hostLines.slice(-3)).toEqual(['TELEM ALL', 'TELEM 2', 'TELEM 3']);
  });

  it("TELEM OFF is permitted again after returning to 'local'", async () => {
    const r = await rig();
    const lines: string[] = [];
    r.mock.onLine((l) => lines.push(l));
    r.arb.setControlAuthority('observe_only');
    expect(syncCodeOf(() => r.arb.requestTelem('OFF'))).toBe('OBSERVE_ONLY');
    expect(syncCodeOf(() => r.arb.sendRaw('TELEM OFF'))).toBe('OBSERVE_ONLY');
    r.arb.setControlAuthority('local');
    await r.arb.requestTelem('OFF');
    await r.arb.sendRaw('TELEM OFF');
    expect(r.mock.hostLines.slice(-2)).toEqual(['TELEM OFF', 'TELEM OFF']);
    await r.advance(300);
    lines.length = 0;
    await r.advance(300);
    expect(lines.filter((l) => l.startsWith('@TELEM'))).toEqual([]); // the mock hub stopped streaming
  });
});

describe("arbiter control authority: switching to 'observe_only'", () => {
  it('clears buffered POS so nothing leaks, and notifies DISARMED once', async () => {
    const r = await rig();
    const arms: string[] = [];
    r.arb.onArmStateChange((s) => arms.push(s));
    r.arb.armMotion();
    r.arb.pos(1, 0, 40, 50);
    r.arb.raw(2, 100, 100);
    r.arb.setControlAuthority('observe_only');
    expect(r.arb.getArmState()).toBe('DISARMED');
    expect(arms).toEqual(['ARMED', 'DISARMED']);
    await r.advance(500);
    expect(sent(r, 'POS')).toEqual([]);
    expect(sent(r, 'RAW')).toEqual([]);
  });

  it('stops an active CAL JOG with pwm 0 and the jog stream ends', async () => {
    const r = await rig();
    r.arb.armMotion();
    const enter = track(r.arb.calEnter(1, 'A'));
    await r.advance(200);
    expect(enter.value?.ok).toBe(true);
    await r.arb.startJog(1, 'A', 120);
    expect(r.arb.isJogActive()).toBe(true);
    r.arb.setControlAuthority('observe_only');
    expect(r.arb.isJogActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(r, 'CAL JOG').at(-1)).toBe('CAL JOG 1 A 0');
    const count = sent(r, 'CAL JOG').length;
    await r.advance(400);
    expect(sent(r, 'CAL JOG')).toHaveLength(count); // no further jog frames
  });

  it('never rejects unhandled when the jog release fails (write error or dropped link)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      // (a) write failure while still connected: reported through onError
      const r = await rig();
      const errors: Error[] = [];
      r.arb.onError((e) => errors.push(e));
      r.arb.armMotion();
      void r.arb.calEnter(1, 'A');
      await r.advance(200);
      await r.arb.startJog(1, 'A', 100);
      r.mock.setFailNextWrite(new Error('release boom'));
      r.arb.setControlAuthority('observe_only');
      await vi.advanceTimersByTimeAsync(10);
      expect(errors.map((e) => e.message)).toEqual(['release boom']);

      // (b) the link is gone: the failure is expected and silently ignored
      const d = new DropStub();
      const arb = new CommandArbiter(d);
      const errs: Error[] = [];
      arb.onError((e) => errs.push(e));
      await arb.connect();
      arb.armMotion();
      await arb.startJog(1, 'A', 100);
      d.dropped = true;
      arb.setControlAuthority('observe_only');
      await vi.advanceTimersByTimeAsync(10);
      expect(errs).toEqual([]);
      expect(arb.getControlAuthority()).toBe('observe_only');
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('settles a pending sgzeroAndSave during SAVE as CANCELLED/OBSERVE_ONLY with ramOnly: true', async () => {
    const t = new WsStub();
    const arb = new CommandArbiter(t);
    await arb.connect();
    t.emit('@TELEM id=1 online=1 proto=1 fw=v1.1.1 mode=IDLE cmd=IDLE flags=0x000F sg90=0 mcp=0 pip=0 pwma=0 pwmb=0 txn=0 rssi=-60 per=0.0 age=20');
    const sg = track<SgResult>(arb.sgzeroAndSave(1, 5));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toContain('SGZERO 1 5');
    t.emit(TUNE_ACK(1, 'SGZERO', 7));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toContain('SAVE 1'); // stage 2 is now on the wire (nothing left to cancel before this point)
    arb.setControlAuthority('observe_only');
    await vi.advanceTimersByTimeAsync(0);
    expect(sg.done).toBe(true);
    expect(sg.value).toMatchObject({ outcome: 'CANCELLED', reason: 'OBSERVE_ONLY', persisted: false, ramOnly: true });
    expect(arb.hasPendingSgSave()).toBe(false);
  });

  it('cancels SGZERO before it is acknowledged: promise settles and SAVE is never sent', async () => {
    const t = new WsStub();
    const arb = new CommandArbiter(t);
    await arb.connect();
    const sg = track<SgResult>(arb.sgzeroAndSave(1, 5));
    await vi.advanceTimersByTimeAsync(0);
    arb.setControlAuthority('observe_only');
    await vi.advanceTimersByTimeAsync(0);
    expect(sg.value).toMatchObject({ outcome: 'CANCELLED', reason: 'OBSERVE_ONLY', persisted: false, ramOnly: false });
    t.emit(TUNE_ACK(1, 'SGZERO', 7)); // the late reply drains the slot, it must not trigger SAVE
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent.filter((l) => l.startsWith('SAVE'))).toEqual([]);
  });

  it('purges tunes that are queued but unsent (PURGED) and leaves the in-flight one alone', async () => {
    const t = new WsStub();
    const arb = new CommandArbiter(t);
    await arb.connect();
    const a = track(arb.pid(1, 'A', 1, 2, 3)); // in flight
    const b = track(arb.lim(1, 'A', 5, 100)); // queued behind it
    const c = track(arb.pwm(1, 'A', 10, 500)); // queued behind it
    await vi.advanceTimersByTimeAsync(0);
    arb.setControlAuthority('observe_only');
    await vi.advanceTimersByTimeAsync(0);
    expect(b.value).toMatchObject({ result: 'PURGED', source: 'host', confirmed: false });
    expect(c.value).toMatchObject({ result: 'PURGED', source: 'host', confirmed: false });
    expect(a.done).toBe(false); // already on the wire: it still resolves from the hub / its own timeout
    t.emit(TUNE_ACK(1, 'PID', 3));
    await vi.advanceTimersByTimeAsync(0);
    expect(a.value).toMatchObject({ result: 'ACK', confirmed: true });
    expect(t.sent.filter((l) => /^(LIM|PWM)/.test(l))).toEqual([]);
  });
});

describe("arbiter control authority: P0 E-STOP and return to 'local'", () => {
  it("emergencyStop() stays permitted in 'observe_only' and is confirmed only by @TUNE STOP ACK", async () => {
    const r = await rig();
    r.arb.setControlAuthority('observe_only');
    const stop = track(r.arb.emergencyStop());
    expect(r.mock.hostLines.at(-1)).toBe('STOP'); // written immediately, never gated by authority
    expect(stop.done).toBe(false); // a written STOP is not a confirmation
    await r.advance(100);
    expect(stop.done).toBe(true);
    expect(stop.value).toMatchObject({ target: 'ALL', confirmed: true, outcome: 'ACK', expected: [1, 2, 3] });
    expect(stop.value?.nodes).toEqual({ 1: 'ACK', 2: 'ACK', 3: 'ACK' });
    expect(r.arb.getControlAuthority()).toBe('observe_only'); // E-STOP does not change authority
  });

  it("a targeted emergencyStop(2) also works in 'observe_only'", async () => {
    const r = await rig();
    r.arb.setControlAuthority('observe_only');
    const stop = track(r.arb.emergencyStop(2));
    expect(r.mock.hostLines.at(-1)).toBe('STOP 2');
    await r.advance(100);
    expect(stop.value).toMatchObject({ target: 2, confirmed: true, outcome: 'ACK' });
  });

  it('E-STOP preempts a pending tune queue while observing and still needs the ACK', async () => {
    const t = new WsStub();
    const arb = new CommandArbiter(t);
    await arb.connect();
    t.emit('@TELEM id=1 online=1 proto=1 fw=v1.1.1 mode=IDLE cmd=IDLE flags=0x000F sg90=0 mcp=0 pip=0 pwma=0 pwmb=0 txn=0 rssi=-60 per=0.0 age=20');
    void arb.pid(1, 'A', 1, 2, 3);
    arb.setControlAuthority('observe_only');
    const stop = track(arb.emergencyStop());
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.at(-1)).toBe('STOP');
    expect(stop.done).toBe(false);
    t.emit('@TUNE id=1 cmd=STOP txn=9 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(stop.value).toMatchObject({ confirmed: true, outcome: 'ACK' });
  });

  it("returns to 'local' DISARMED without replaying anything, and arming works again", async () => {
    const r = await rig();
    r.arb.armMotion();
    r.arb.pos(1, 0, 40, 50); // buffered, not yet flushed
    r.arb.setControlAuthority('observe_only');
    r.arb.setControlAuthority('local');
    expect(r.arb.getArmState()).toBe('DISARMED');
    expect(await codeOf(() => r.arb.pos(1, 0, 40, 50))).toBe('DISARMED');
    await r.advance(500);
    expect(sent(r, 'POS')).toEqual([]);
    r.arb.armMotion();
    await r.advance(300);
    expect(sent(r, 'POS')).toEqual([]); // still nothing replayed after re-arming
    r.arb.pos(1, 0, 1, 2);
    await r.advance(100);
    expect(sent(r, 'POS')).toEqual(['POS 1 0 1 2']);
  });

  it('a reconnect always starts DISARMED and does not change the authority', async () => {
    const r = await rig();
    r.arb.armMotion();
    r.arb.setControlAuthority('observe_only');
    await r.arb.disconnect();
    await r.arb.connect();
    expect(r.arb.getArmState()).toBe('DISARMED');
    expect(r.arb.getControlAuthority()).toBe('observe_only');
  });

  it("a 'websocket' transport counts a tune as on the wire only once its write starts (not like 'mock')", async () => {
    class DeferredWs extends WsStub {
      starts: Array<() => void> = [];
      override async sendLine(line: string, options?: SendOptions): Promise<void> {
        this.sent.push(line);
        if (options?.onWriteStart) this.starts.push(options.onWriteStart);
      }
    }
    const t = new DeferredWs();
    const arb = new CommandArbiter(t);
    await arb.connect();
    const p = track(arb.pid(1, 'A', 1, 2, 3));
    await vi.advanceTimersByTimeAsync(0);
    t.emit(TUNE_ACK(1, 'PID', 4)); // the hub cannot be answering a frame that has not started writing
    await vi.advanceTimersByTimeAsync(0);
    expect(p.done).toBe(false);
    for (const s of t.starts.splice(0)) s();
    t.emit(TUNE_ACK(1, 'PID', 4));
    await vi.advanceTimersByTimeAsync(0);
    expect(p.value).toMatchObject({ result: 'ACK', confirmed: true });
  });
});

// ---- remediation regressions (arbiter) -------------------------------------------------------------------

/**
 * A 'websocket' transport under backpressure: every write is held (never started) until release() is called.
 * Aborting a held write's signal rejects it without ever starting it, like the real serial writer queue.
 */
class QueuedWs extends WsStub {
  private held: Array<{ line: string; options?: SendOptions; resolve: () => void; reject: (e: Error) => void }> = [];
  override async sendLine(line: string, options?: SendOptions): Promise<void> {
    if (options?.signal?.aborted) throw new Error('Write aborted');
    return new Promise<void>((resolve, reject) => {
      const item = { line, options, resolve, reject };
      this.held.push(item);
      options?.signal?.addEventListener(
        'abort',
        () => {
          const i = this.held.indexOf(item);
          if (i >= 0) {
            this.held.splice(i, 1);
            reject(new Error('Write aborted'));
          }
        },
        { once: true },
      );
    });
  }
  heldLines(): string[] {
    return this.held.map((h) => h.line);
  }
  /** Starts every held write in FIFO order: onWriteStart fires and the line reaches `sent`. */
  release(): void {
    for (const h of this.held.splice(0)) {
      h.options?.onWriteStart?.();
      this.sent.push(h.line);
      h.resolve();
    }
  }
}

async function queuedRig(opts: ArbiterOptions = {}) {
  const t = new QueuedWs();
  const arb = new CommandArbiter(t, opts);
  await arb.connect();
  t.release(); // the TELEM ALL sent on connect
  return { t, arb };
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

describe('observe_only handoff under transport backpressure', () => {
  it('cancelling an unwritten SGZERO purges the tune queued behind it and nothing ever reaches the wire', async () => {
    const { t, arb } = await queuedRig();
    const sg = track<SgResult>(arb.sgzeroAndSave(1, 5));
    const pid = track(arb.pid(1, 'A', 1, 2, 3)); // queued behind the unwritten SGZERO
    await flush();
    expect(t.heldLines()).toEqual(['SGZERO 1 5']);
    arb.setControlAuthority('observe_only');
    await flush();
    expect(sg.value).toMatchObject({ outcome: 'CANCELLED', reason: 'OBSERVE_ONLY', persisted: false, ramOnly: false });
    expect(pid.value).toMatchObject({ result: 'PURGED', source: 'host', confirmed: false });
    expect(t.heldLines()).toEqual([]);
    t.release(); // the transport drains
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent.filter((l) => /^(SGZERO|SAVE|PID)/.test(l))).toEqual([]);
  });

  it('aborts unwritten in-flight tunes, CAL frames and MODE PID writes but leaves a started tune alone', async () => {
    const { t, arb } = await queuedRig();
    const started = track(arb.pid(2, 'A', 4, 5, 6));
    await flush();
    t.release(); // PID 2 is now on the wire
    expect(t.sent).toContain('PID 2 A 4 5 6');
    arb.armMotion();
    const unwrittenTune = track(arb.pid(1, 'A', 1, 2, 3)); // in flight but still held by the transport
    const unwrittenCal = track<CalOutcome>(arb.calNudge(1, 'A', 100, 50));
    const modeResult = arb.setMode(1, 'PID').then(
      () => 'written',
      (e: Error) => e.message,
    );
    await flush();
    expect(t.heldLines()).toEqual(['PID 1 A 1 2 3', 'CAL NUDGE 1 A 100 50', 'MODE 1 PID']);
    arb.setControlAuthority('observe_only');
    await flush();
    expect(unwrittenTune.value).toMatchObject({ result: 'PURGED', source: 'host', confirmed: false });
    expect(unwrittenCal.value).toMatchObject({ ok: false, status: 'PURGED' });
    expect(await modeResult).toBe('Write aborted');
    expect(t.heldLines()).toEqual([]);
    t.release();
    expect(t.sent.filter((l) => /^(PID 1|CAL|MODE)/.test(l))).toEqual([]);
    expect(started.done).toBe(false); // already written: its outcome still belongs to the hub
    t.emit(TUNE_ACK(2, 'PID', 3));
    await flush();
    expect(started.value).toMatchObject({ result: 'ACK', confirmed: true });
  });

  it('a tune queued behind a started one is purged, and the late reply does not pump anything', async () => {
    const { t, arb } = await queuedRig();
    const first = track(arb.pid(1, 'A', 1, 2, 3));
    await flush();
    t.release(); // first is on the wire
    const second = track(arb.lim(1, 'A', 5, 100)); // queued behind it
    arb.setControlAuthority('observe_only');
    await flush();
    expect(second.value).toMatchObject({ result: 'PURGED' });
    t.emit(TUNE_ACK(1, 'PID', 3));
    await flush();
    expect(first.value).toMatchObject({ result: 'ACK', confirmed: true });
    expect(t.heldLines()).toEqual([]);
    expect(t.sent.filter((l) => l.startsWith('LIM'))).toEqual([]);
  });
});

describe('queued MODE PID|RAW writes are aborted by disarm and E-STOP', () => {
  const settle = (p: Promise<void>): Promise<string> =>
    p.then(
      () => 'written',
      (e: Error) => e.message,
    );

  it('disarmMotion() aborts a held MODE PID so releasing the transport sends nothing', async () => {
    const { t, arb } = await queuedRig();
    arb.armMotion();
    const mode = settle(arb.setMode(1, 'PID'));
    await flush();
    expect(t.heldLines()).toEqual(['MODE 1 PID']);
    await arb.disarmMotion();
    expect(await mode).toBe('Write aborted');
    expect(t.heldLines()).toEqual([]);
    t.release();
    expect(t.sent.filter((l) => l.startsWith('MODE'))).toEqual([]);
  });

  it('emergencyStop() aborts a held MODE ALL RAW so only STOP is transmitted', async () => {
    const { t, arb } = await queuedRig();
    arb.armMotion();
    const mode = settle(arb.setMode('ALL', 'RAW'));
    await flush();
    expect(t.heldLines()).toEqual(['MODE ALL RAW']);
    const stop = track<StopResult>(arb.emergencyStop());
    await flush();
    expect(await mode).toBe('Write aborted');
    expect(t.heldLines()).toEqual(['STOP']); // the STOP itself is never abortable
    t.release();
    expect(t.sent.filter((l) => /^(MODE|STOP)/.test(l))).toEqual(['STOP']);
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    await flush();
    expect(stop.done).toBe(false); // no node known online: nothing to confirm, but also nothing wrongly confirmed
  });

  it('a MODE PID that already started is left alone by disarm', async () => {
    const { t, arb } = await queuedRig();
    arb.armMotion();
    const mode = settle(arb.setMode(1, 'PID'));
    await flush();
    t.release();
    expect(await mode).toBe('written');
    await arb.disarmMotion();
    expect(t.sent.filter((l) => l.startsWith('MODE'))).toEqual(['MODE 1 PID']);
  });
});

describe('local-only raw writes queued before the handoff are aborted, monitoring ones are kept', () => {
  const settle = (p: Promise<void>): Promise<string> =>
    p.then(
      () => 'written',
      (e: Error) => e.message,
    );

  it('aborts TELEM OFF (both routes) but still transmits TELEM ALL and STATUS', async () => {
    const { t, arb } = await queuedRig();
    const off1 = settle(arb.requestTelem('OFF'));
    const off2 = settle(arb.sendRaw('  telem   off '));
    const all = settle(arb.requestTelem('ALL'));
    const status = settle(arb.sendRaw('STATUS'));
    await flush();
    expect(t.heldLines()).toEqual(['TELEM OFF', '  telem   off ', 'TELEM ALL', 'STATUS']);
    arb.setControlAuthority('observe_only');
    await flush();
    expect(await off1).toBe('Write aborted');
    expect(await off2).toBe('Write aborted');
    expect(t.heldLines()).toEqual(['TELEM ALL', 'STATUS']); // monitoring is untouched
    t.release();
    expect(await all).toBe('written');
    expect(await status).toBe('written');
    expect(t.sent.filter((l) => /off/i.test(l))).toEqual([]);
    expect(t.sent.slice(-2)).toEqual(['TELEM ALL', 'STATUS']);
  });

  it('leaves a TELEM OFF that already started untouched, and everything is allowed again in local', async () => {
    const { t, arb } = await queuedRig();
    const started = settle(arb.requestTelem('OFF'));
    await flush();
    t.release();
    expect(await started).toBe('written');
    arb.setControlAuthority('observe_only');
    arb.setControlAuthority('local');
    const again = settle(arb.requestTelem('OFF'));
    await flush();
    expect(t.heldLines()).toEqual(['TELEM OFF']);
    t.release();
    expect(await again).toBe('written');
  });

  it('a disconnect also aborts unwritten local-only writes', async () => {
    const { t, arb } = await queuedRig();
    const off = settle(arb.requestTelem('OFF'));
    await flush();
    await arb.disconnect();
    expect(await off).toBe('Write aborted');
    expect(t.heldLines()).toEqual([]);
  });
});

describe('emergencyStop confirmation requires the STOP write to have started', () => {
  it('ignores a STOP reply that arrives before the STOP bytes are written, accepts it afterwards', async () => {
    const { t, arb } = await queuedRig();
    const stop = track<StopResult>(arb.emergencyStop(1));
    await flush();
    expect(t.heldLines()).toEqual(['STOP 1']);
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK'); // a stale reply of an earlier, unrelated STOP
    await flush();
    expect(stop.done).toBe(false);
    t.release(); // onWriteStart fires
    t.emit('@TUNE id=1 cmd=STOP txn=2 result=ACK');
    await flush();
    expect(stop.value).toMatchObject({ target: 1, confirmed: true, outcome: 'ACK' });
  });

  it("works in 'observe_only' too, and a mock transport still confirms immediately", async () => {
    const { t, arb } = await queuedRig();
    arb.setControlAuthority('observe_only');
    const stop = track<StopResult>(arb.emergencyStop(2));
    await flush();
    expect(t.heldLines()).toEqual(['STOP 2']);
    t.release();
    t.emit('@TUNE id=2 cmd=STOP txn=5 result=ACK');
    await flush();
    expect(stop.value).toMatchObject({ confirmed: true });
    const r = await rig();
    const mockStop = track<StopResult>(r.arb.emergencyStop());
    await r.advance(100);
    expect(mockStop.value).toMatchObject({ confirmed: true, outcome: 'ACK' });
  });
});

describe('synchronous NodeStore subscribers that switch authority on a tune reply', () => {
  async function storeRig(switchOn: 'SGZERO' | 'SAVE') {
    const t = new WsStub();
    const store = new NodeStore(() => Date.now());
    const arb = new CommandArbiter(t, { store });
    await arb.connect();
    store.subscribe((n) => {
      if (n.lastTune?.cmd === switchOn && n.lastTune.result === 'ACK') arb.setControlAuthority('observe_only');
    });
    return { t, arb };
  }

  it('SGZERO ACK: the sequence settles CANCELLED/OBSERVE_ONLY with ramOnly true and SAVE is never sent', async () => {
    const { t, arb } = await storeRig('SGZERO');
    const sg = track<SgResult>(arb.sgzeroAndSave(1, 5));
    await flush();
    t.emit('@TUNE id=1 cmd=SGZERO txn=7 result=ACK');
    expect(arb.getControlAuthority()).toBe('observe_only');
    await flush();
    expect(sg.value).toMatchObject({ outcome: 'CANCELLED', reason: 'OBSERVE_ONLY', persisted: false, ramOnly: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent.filter((l) => l.startsWith('SAVE'))).toEqual([]);
  });

  it('SAVE ACK: the sequence is already SAVED/persisted when the subscriber runs', async () => {
    const { t, arb } = await storeRig('SAVE');
    const sg = track<SgResult>(arb.sgzeroAndSave(1, 5));
    await flush();
    t.emit('@TUNE id=1 cmd=SGZERO txn=7 result=ACK');
    await flush();
    expect(t.sent).toContain('SAVE 1');
    t.emit('@TUNE id=1 cmd=SAVE txn=8 result=ACK');
    expect(arb.getControlAuthority()).toBe('observe_only');
    await flush();
    expect(sg.value).toMatchObject({ outcome: 'SAVED', persisted: true, ramOnly: false });
  });
});

describe('re-entrant setControlAuthority keeps causal order', () => {
  it("a 'local' request from an arm-state listener is delivered after the 'observe_only' that caused it", async () => {
    const r = await rig();
    r.arb.armMotion();
    const events: string[] = [];
    r.arb.onControlAuthorityChange((a) => events.push(a));
    r.arb.onArmStateChange((s) => {
      if (s === 'DISARMED') r.arb.setControlAuthority('local');
    });
    r.arb.setControlAuthority('observe_only');
    expect(events).toEqual(['observe_only', 'local']);
    expect(r.arb.getControlAuthority()).toBe('local');
    expect(r.arb.getArmState()).toBe('DISARMED');
  });

  it("a 'local' request from an authority listener is delivered in commit order to every subscriber", async () => {
    const r = await rig();
    const seen: string[] = [];
    r.arb.onControlAuthorityChange((a) => {
      if (a === 'observe_only') r.arb.setControlAuthority('local');
    });
    r.arb.onControlAuthorityChange((a) => seen.push(a));
    r.arb.setControlAuthority('observe_only');
    expect(seen).toEqual(['observe_only', 'local']);
    expect(r.arb.getControlAuthority()).toBe('local');
    r.arb.setControlAuthority('observe_only'); // the queue was reset: later transitions behave normally
    expect(seen).toEqual(['observe_only', 'local', 'observe_only', 'local']);
  });

  it('a throwing listener does not wedge the notification queue', async () => {
    const r = await rig();
    r.arb.onControlAuthorityChange(() => {
      throw new Error('bad listener');
    });
    const seen: string[] = [];
    r.arb.onControlAuthorityChange((a) => seen.push(a));
    r.arb.setControlAuthority('observe_only');
    r.arb.setControlAuthority('local');
    expect(seen).toEqual(['observe_only', 'local']);
  });
});

describe('a STOP that timed out while still queued is quarantined once it is written', () => {
  const TELEM_1 =
    '@TELEM id=1 online=1 proto=1 fw=v1.1.1 mode=IDLE cmd=IDLE flags=0x000F sg90=0 mcp=0 pip=0 pwma=0 pwmb=0 txn=0 rssi=-60 per=0.0 age=20';
  const PAST_TTL = TIMING.STOP_HOST_TIMEOUT_MS + TIMING.STALE_TTL_MS + 1000;

  async function scenario(firstTarget: 'ALL' | 1) {
    const { t, arb } = await queuedRig();
    t.emit(TELEM_1); // node 1 is known online, so a STOP ALL expects it
    const first = track<StopResult>(arb.emergencyStop(firstTarget));
    await flush();
    expect(t.heldLines()).toEqual([firstTarget === 'ALL' ? 'STOP' : 'STOP 1']);
    await vi.advanceTimersByTimeAsync(PAST_TTL); // the STOP never reaches the wire; its waiter times out
    expect(first.value).toMatchObject({ confirmed: false, outcome: 'TIMEOUT' });
    const second = track<StopResult>(arb.emergencyStop(1));
    await flush();
    t.release(); // both STOP frames are written now (first, then second)
    await flush();
    return { t, second };
  }

  it.each([1, 'ALL'] as const)('the reply to the timed-out STOP %s does not confirm the newer STOP 1', async (firstTarget) => {
    const { t, second } = await scenario(firstTarget);
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK'); // answers the first (timed-out) STOP
    await flush();
    expect(second.done).toBe(false);
    t.emit('@TUNE id=1 cmd=STOP txn=2 result=ACK'); // answers the second STOP
    await flush();
    expect(second.value).toMatchObject({ target: 1, confirmed: true, outcome: 'ACK' });
  });

  it('a STOP that started before timing out is quarantined at the timeout (unchanged behaviour)', async () => {
    const { t, arb } = await queuedRig();
    const first = track<StopResult>(arb.emergencyStop(1));
    await flush();
    t.release(); // written immediately
    await vi.advanceTimersByTimeAsync(TIMING.STOP_HOST_TIMEOUT_MS + 10);
    expect(first.value).toMatchObject({ outcome: 'TIMEOUT' });
    const second = track<StopResult>(arb.emergencyStop(1));
    await flush();
    t.release();
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK'); // late reply of the first STOP
    await flush();
    expect(second.done).toBe(false);
    t.emit('@TUNE id=1 cmd=STOP txn=2 result=ACK');
    await flush();
    expect(second.value).toMatchObject({ confirmed: true });
  });
});

describe('a finished SGZERO/SAVE stage is recorded before the next queued tune is pumped', () => {
  /** Answers a PID write synchronously with an ACK line, like a hub whose reply is delivered inside sendLine. */
  class ReplyingWs extends WsStub {
    override async sendLine(line: string, options?: SendOptions): Promise<void> {
      options?.onWriteStart?.();
      this.sent.push(line);
      if (line.startsWith('PID')) this.emit('@TUNE id=1 cmd=PID txn=9 result=ACK');
    }
  }

  async function rigWithSwitchOnPid() {
    const t = new ReplyingWs();
    const store = new NodeStore(() => Date.now());
    const arb = new CommandArbiter(t, { store });
    await arb.connect();
    store.subscribe((n) => {
      if (n.lastTune?.cmd === 'PID' && n.lastTune.result === 'ACK') arb.setControlAuthority('observe_only');
    });
    return { t, arb };
  }

  it('SGZERO ACK: the PID pumped behind it triggers the switch, and the sequence still reports ramOnly true', async () => {
    const { t, arb } = await rigWithSwitchOnPid();
    const sg = track<SgResult>(arb.sgzeroAndSave(1, 5));
    const pid = track(arb.pid(1, 'A', 1, 2, 3)); // queued behind SGZERO
    await flush();
    expect(t.sent).toContain('SGZERO 1 5');
    t.emit('@TUNE id=1 cmd=SGZERO txn=7 result=ACK');
    expect(arb.getControlAuthority()).toBe('observe_only'); // switched synchronously inside the PID reply
    await flush();
    expect(sg.value).toMatchObject({ outcome: 'CANCELLED', reason: 'OBSERVE_ONLY', persisted: false, ramOnly: true });
    expect(pid.value).toMatchObject({ result: 'ACK', confirmed: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent.filter((l) => l.startsWith('SAVE'))).toEqual([]);
  });

  it('SAVE ACK: the sequence is already SAVED/persisted when the PID pumped behind it triggers the switch', async () => {
    const { t, arb } = await rigWithSwitchOnPid();
    const sg = track<SgResult>(arb.sgzeroAndSave(1, 5));
    await flush();
    t.emit('@TUNE id=1 cmd=SGZERO txn=7 result=ACK');
    await flush();
    expect(t.sent).toContain('SAVE 1');
    const pid = track(arb.pid(1, 'A', 1, 2, 3)); // queued behind the in-flight SAVE
    await flush();
    t.emit('@TUNE id=1 cmd=SAVE txn=8 result=ACK');
    expect(arb.getControlAuthority()).toBe('observe_only');
    await flush();
    expect(sg.value).toMatchObject({ outcome: 'SAVED', persisted: true, ramOnly: false });
    expect(pid.value).toMatchObject({ result: 'ACK' });
  });
});

describe('a re-entrant disconnect() from a connect notification keeps state events in order', () => {
  it('later subscribers see [true, false]; the arbiter writes no TELEM ALL to the closed session and reports no error', async () => {
    const f = fakePort();
    const t = new WebSerialTransport({ requestPort: async () => f.port });
    t.onStateChange((c) => {
      if (c) void t.disconnect(); // an early subscriber closes the session as soon as it opens
    });
    const arb = new CommandArbiter(t);
    const errors: Error[] = [];
    arb.onError((e) => errors.push(e));
    const seen: boolean[] = [];
    t.onStateChange((c) => seen.push(c));
    await t.connect();
    await vi.advanceTimersByTimeAsync(600); // let the asynchronous port release finish
    expect(seen).toEqual([true, false]);
    expect(t.isConnected()).toBe(false);
    expect(errors).toEqual([]);
    expect(arb.getArmState()).toBe('DISARMED');
  });

  it('non-re-entrant connect and disconnect still notify synchronously and isolate a throwing subscriber', async () => {
    const f = fakePort();
    const t = new WebSerialTransport({ requestPort: async () => f.port });
    const seen: boolean[] = [];
    t.onStateChange(() => {
      throw new Error('bad subscriber');
    });
    t.onStateChange((c) => seen.push(c));
    await t.connect();
    expect(seen).toEqual([true]);
    await t.disconnect();
    await vi.advanceTimersByTimeAsync(600);
    expect(seen).toEqual([true, false]);
  });
});

describe('wrist.joints count is checked before any element is read', () => {
  const pathOf = (raw: Json): string | undefined => {
    try {
      parseHandProfile(raw);
    } catch (e) {
      return e instanceof ProfileValidationError ? e.path : `OTHER:${String(e)}`;
    }
    return undefined;
  };

  it('an oversized array fails at wrist.dof without touching a single element', () => {
    const reads: string[] = [];
    const trap = (prop: string | symbol): void => {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        reads.push(prop);
        throw new Error('element accessed');
      }
    };
    const guarded = new Proxy(new Array(5), {
      get(target, prop, receiver) {
        trap(prop);
        return Reflect.get(target, prop, receiver);
      },
      has(target, prop) {
        trap(prop);
        return Reflect.has(target, prop);
      },
    });
    const r = rawProfile('3f_human');
    r.wrist.dof = 1;
    r.wrist.joints = guarded;
    expect(pathOf(r)).toBe('wrist.dof');
    expect(reads).toEqual([]);
  });

  it('keeps the other wrist error paths and the valid dof 0 forms', () => {
    const at = (mutate: (w: Json) => void): string | undefined => {
      const r = rawProfile('3f_human');
      mutate(r.wrist);
      return pathOf(r);
    };
    expect(at((w) => (w.dof = 1))).toBe('wrist.dof'); // joints omitted
    expect(at((w) => (w.joints = [wristJoint()]))).toBe('wrist.dof'); // dof 0 with one joint
    expect(at((w) => ((w.dof = 2), (w.joints = [wristJoint()])))).toBe('wrist.dof');
    expect(at((w) => (w.joints = 'x'))).toBe('wrist.joints');
    expect(at((w) => ((w.dof = 1), (w.joints = [null])))).toBe('wrist.joints[0]');
    expect(at((w) => ((w.dof = 1), (w.joints = new Array(1))))).toBe('wrist.joints[0]');
    expect(at((w) => ((w.dof = 2), (w.joints = [wristJoint(), wristJoint()])))).toBe('wrist.joints');
    expect(at((w) => ((w.dof = 1), (w.joints = [wristJoint({ axis: 'w' })])))).toBe('wrist.joints[0].axis');
    expect(at((w) => (w.joints = []))).toBeUndefined(); // dof 0 with an empty array is still valid
    expect(at(() => undefined)).toBeUndefined();
    const empty = rawProfile('3f_human');
    empty.wrist.joints = [];
    expect(parseHandProfile(empty).wrist).toEqual({ offsetMm: [0, 0, 0], rpyDeg: [0, 0, 0], dof: 0 });
  });
});

// ---- AuxSensorStore --------------------------------------------------------------------------------------

function makeAux(opts: { max?: number; start?: number } = {}) {
  const clock = { t: opts.start ?? 1000 };
  const store = new AuxSensorStore({ maxSamplesPerChannel: opts.max, now: () => clock.t });
  return { store, clock };
}

const tactile = (over: Partial<AuxSensorInput> = {}): AuxSensorInput => ({
  channelId: 'tactile.f1.tip',
  source: 'tactile_mcu',
  values: [1, 2, 3],
  ...over,
});

describe('AuxSensorStore', () => {
  it('rejects invalid constructor capacities', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, '5', null] as unknown as number[]) {
      expect(() => new AuxSensorStore({ maxSamplesPerChannel: bad }), String(bad)).toThrow(RangeError);
    }
    expect(() => new AuxSensorStore({ now: 5 as unknown as () => number })).toThrow(TypeError);
    expect(() => new AuxSensorStore({ now: null as unknown as () => number })).toThrow(TypeError);
  });

  it('validates channelId, values, nodeId and optional fields', () => {
    const { store } = makeAux();
    const rejects: Array<[string, AuxSensorInput]> = [
      ['empty channelId', tactile({ channelId: '' })],
      ['blank channelId', tactile({ channelId: '   ' })],
      ['non-string channelId', tactile({ channelId: 5 as unknown as string })],
      ['unknown source', tactile({ source: 'lidar' as never })],
      ['empty values', tactile({ values: [] })],
      ['NaN value', tactile({ values: [1, Number.NaN] })],
      ['Infinity value', tactile({ values: [Infinity] })],
      ['string value', tactile({ values: ['1' as unknown as number] })],
      ['sparse values', tactile({ values: new Array(2) as number[] })],
      ['nodeId 0', tactile({ nodeId: 0 })],
      ['nodeId 6', tactile({ nodeId: 6 })],
      ['nodeId 1.5', tactile({ nodeId: 1.5 })],
      ['nodeId NaN', tactile({ nodeId: Number.NaN })],
      ['NaN deviceTimestampMs', tactile({ deviceTimestampMs: Number.NaN })],
      ['NaN hostTimestampMs', tactile({ hostTimestampMs: Number.NaN })],
      ['empty unit', tactile({ unit: ' ' })],
      ['bad meta value', tactile({ meta: { a: Number.NaN } })],
      ['object meta value', tactile({ meta: { a: {} as unknown as string } })],
    ];
    for (const [name, sample] of rejects) expect(() => store.ingest(sample), name).toThrow(RangeError);
    expect(() => store.ingest(null as unknown as AuxSensorInput)).toThrow(TypeError);
    expect(store.listChannels()).toEqual([]); // nothing was registered by a failed ingest
    for (const id of [1, 2, 3, 4, 5]) expect(() => store.ingest(tactile({ nodeId: id, channelId: `n${id}` }))).not.toThrow();
  });

  it('stamps hostTimestampMs from now(), monotonically, and trims the channelId', () => {
    const { store, clock } = makeAux({ start: 1000 });
    expect(store.ingest(tactile({ channelId: '  tactile.f1.tip  ' })).hostTimestampMs).toBe(1000);
    clock.t = 1500;
    expect(store.ingest(tactile()).hostTimestampMs).toBe(1500);
    clock.t = 1200; // clock stepped backwards: the auto stamp must not
    const back = store.ingest(tactile());
    expect(back.hostTimestampMs).toBe(1500);
    expect(back.channelId).toBe('tactile.f1.tip');
    clock.t = 1600;
    expect(store.ingest(tactile()).hostTimestampMs).toBe(1600);
    const stamps = store.getHistory('tactile.f1.tip').map((s) => s.hostTimestampMs);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
  });

  it('keeps an own "__proto__" meta entry as plain data (not swallowed by the prototype setter)', () => {
    const { store } = makeAux();
    const meta = JSON.parse('{"__proto__":"tag","gain":2}') as Record<string, string | number | boolean>;
    const stored = store.ingest(tactile({ meta }));
    expect(Object.prototype.hasOwnProperty.call(stored.meta, '__proto__')).toBe(true);
    expect((stored.meta as Record<string, unknown>)['__proto__']).toBe('tag');
    expect(stored.meta?.gain).toBe(2);
    expect(Object.getPrototypeOf(stored.meta)).toBe(Object.prototype); // still a plain object
    expect(Object.isFrozen(stored.meta)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(meta, '__proto__')).toBe(true); // the caller's object is untouched
  });

  it('snapshots every input field exactly once, so a getter cannot change what is stored', () => {
    const { store } = makeAux();
    let reads = 0;
    const sample = tactile({ unit: 'N' });
    Object.defineProperty(sample, 'channelId', {
      enumerable: true,
      get: () => (reads++ === 0 ? 'tactile.f1.tip' : 'other.channel'),
    });
    const stored = store.ingest(sample);
    expect(stored.channelId).toBe('tactile.f1.tip');
    expect(reads).toBe(1);
    expect(store.listChannels()).toEqual(['tactile.f1.tip']);
  });

  it('a clock that re-entrantly clear()s the channel still stores the sample', () => {
    const clock = { t: 1000, hook: null as null | (() => void) };
    const store = new AuxSensorStore({
      now: () => {
        clock.hook?.();
        return clock.t;
      },
    });
    store.ingest(tactile({ values: [1] }));
    clock.hook = () => {
      clock.hook = null;
      store.clear('tactile.f1.tip');
    };
    const stored = store.ingest(tactile({ values: [2] }));
    expect(stored.values).toEqual([2]);
    expect(store.getLatest('tactile.f1.tip')?.values).toEqual([2]); // not lost on a detached record
    expect(store.getHistory('tactile.f1.tip')).toHaveLength(1);
  });

  it('a clock that re-entrantly registers the channel with a conflicting source is rejected, not overwritten', () => {
    const clock = { t: 1000, hook: null as null | (() => void) };
    const store = new AuxSensorStore({
      now: () => {
        clock.hook?.();
        return clock.t;
      },
    });
    clock.hook = () => {
      clock.hook = null;
      store.ingest({ channelId: 'tactile.f1.tip', source: 'vision', values: [9], hostTimestampMs: 1 });
    };
    expect(() => store.ingest(tactile({ values: [2] }))).toThrow(RangeError);
    expect(store.listChannels({ source: 'vision' })).toEqual(['tactile.f1.tip']);
    expect(store.getHistory('tactile.f1.tip').map((s) => s.values[0])).toEqual([9]); // the conflicting registration survives
    expect(store.listChannels({ source: 'tactile_mcu' })).toEqual([]);
  });

  it('a lock mismatch fails before the clock is consulted and does not advance the auto-stamp watermark', () => {
    const { store, clock } = makeAux({ start: 1000 });
    store.ingest(tactile({ nodeId: 1 }));
    clock.t = 5000;
    expect(() => store.ingest(tactile({ nodeId: 2 }))).toThrow(RangeError);
    clock.t = 1100;
    expect(store.ingest(tactile({ nodeId: 1 })).hostTimestampMs).toBe(1100); // not clamped up to 5000
  });

  it('a clock returning a non-number is rejected', () => {
    const store = new AuxSensorStore({ now: () => '5' as unknown as number });
    expect(() => store.ingest(tactile())).toThrow(RangeError);
  });

  it('exports frozen runtime allowlists', () => {
    expect(Object.isFrozen(AUX_SENSOR_SOURCES)).toBe(true);
    expect(Object.isFrozen(COORDINATE_FRAMES)).toBe(true);
    expect(Object.isFrozen(HAND_TYPES)).toBe(true);
    expect(Object.isFrozen(FINGER_LINK_NAMES)).toBe(true);
    expect(() => (AUX_SENSOR_SOURCES as unknown as string[]).push('lidar')).toThrow(TypeError);
    expect(() => (COORDINATE_FRAMES as unknown as string[]).push('lhs_y_up_m')).toThrow(TypeError);
    expect([...AUX_SENSOR_SOURCES]).toEqual(['tactile_mcu', 'vision', 'vr', 'custom']);
    expect([...COORDINATE_FRAMES]).toEqual(['rhs_z_up_mm']);
    // validation still behaves after the failed mutation attempts
    expect(() => makeAux().store.ingest(tactile({ source: 'lidar' as never }))).toThrow(RangeError);
    const r = rawProfile('3f_human');
    r.coordinateFrame = 'lhs_y_up_m';
    expect(() => parseHandProfile(r)).toThrow(/coordinateFrame/);
  });

  it('keeps an explicit hostTimestampMs verbatim and it never moves the auto-stamp watermark', () => {
    const { store, clock } = makeAux({ start: 1000 });
    expect(store.ingest(tactile({ hostTimestampMs: 5 })).hostTimestampMs).toBe(5);
    expect(store.ingest(tactile({ hostTimestampMs: 99999 })).hostTimestampMs).toBe(99999);
    expect(store.ingest(tactile({ hostTimestampMs: -3 })).hostTimestampMs).toBe(-3);
    expect(store.ingest(tactile()).hostTimestampMs).toBe(clock.t); // not clamped up to 99999
  });

  it('evicts the oldest sample from a bounded ring buffer per channel', () => {
    const { store } = makeAux({ max: 3 });
    for (let i = 1; i <= 5; i++) store.ingest(tactile({ values: [i], hostTimestampMs: i }));
    store.ingest(tactile({ channelId: 'other', source: 'custom', values: [9], hostTimestampMs: 1 }));
    expect(store.getHistory('tactile.f1.tip').map((s) => s.values[0])).toEqual([3, 4, 5]);
    expect(store.getLatest('tactile.f1.tip')?.values).toEqual([5]);
    expect(store.getHistory('other')).toHaveLength(1); // capacity is per channel
  });

  it('getHistory honours limit: newest N, 0 -> empty frozen array, invalid -> RangeError', () => {
    const { store } = makeAux({ max: 4 });
    for (let i = 1; i <= 6; i++) store.ingest(tactile({ values: [i], hostTimestampMs: i }));
    expect(store.getHistory('tactile.f1.tip', 2).map((s) => s.values[0])).toEqual([5, 6]);
    expect(store.getHistory('tactile.f1.tip', 100)).toHaveLength(4);
    expect(store.getHistory('tactile.f1.tip', undefined)).toHaveLength(4);
    const zero = store.getHistory('tactile.f1.tip', 0);
    expect(zero).toEqual([]);
    expect(Object.isFrozen(zero)).toBe(true);
    for (const bad of [-1, 1.5, Number.NaN, Infinity, '2' as unknown as number]) {
      expect(() => store.getHistory('tactile.f1.tip', bad), String(bad)).toThrow(RangeError);
    }
    expect(store.getHistory('missing')).toEqual([]);
    expect(store.getHistory('missing', 0)).toEqual([]);
    expect(store.getLatest('missing')).toBeUndefined();
    expect(store.getLatest('   ')).toBeUndefined();
    expect(Object.isFrozen(store.getHistory('tactile.f1.tip'))).toBe(true);
  });

  it('normalises channelId.trim() in getLatest, getHistory and clear', () => {
    const { store } = makeAux();
    store.ingest(tactile());
    expect(store.getLatest('  tactile.f1.tip ')?.channelId).toBe('tactile.f1.tip');
    expect(store.getHistory('\ttactile.f1.tip\n')).toHaveLength(1);
    store.clear('  tactile.f1.tip  ');
    expect(store.getLatest('tactile.f1.tip')).toBeUndefined();
    expect(() => store.clear('   ')).not.toThrow();
  });

  it('filters channels by source and nodeId (sorted, combinable)', () => {
    const { store } = makeAux();
    store.ingest(tactile({ channelId: 'tactile.f2.tip', nodeId: 2 }));
    store.ingest(tactile({ channelId: 'tactile.f1.tip', nodeId: 1 }));
    store.ingest({ channelId: 'cam.main', source: 'vision', values: [0] });
    store.ingest({ channelId: 'vr.hand', source: 'vr', nodeId: 2, values: [0] });
    expect(store.listChannels()).toEqual(['cam.main', 'tactile.f1.tip', 'tactile.f2.tip', 'vr.hand']);
    expect(store.listChannels({ source: 'tactile_mcu' })).toEqual(['tactile.f1.tip', 'tactile.f2.tip']);
    expect(store.listChannels({ nodeId: 2 })).toEqual(['tactile.f2.tip', 'vr.hand']);
    expect(store.listChannels({ source: 'vr', nodeId: 2 })).toEqual(['vr.hand']);
    expect(store.listChannels({ source: 'custom' })).toEqual([]);
    expect(store.listChannels({ nodeId: 5 })).toEqual([]);
  });

  it('stores defensive, frozen copies isolated from caller mutation', () => {
    const { store } = makeAux();
    const values = [1, 2, 3];
    const meta: Record<string, string | number | boolean> = { gain: 2 };
    const stored = store.ingest(tactile({ values, meta, unit: 'kPa' }));
    values[0] = 999;
    meta.gain = 999;
    values.push(4);
    expect(store.getLatest('tactile.f1.tip')?.values).toEqual([1, 2, 3]);
    expect(store.getLatest('tactile.f1.tip')?.meta).toEqual({ gain: 2 });
    expect(stored.unit).toBe('kPa');
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored.values)).toBe(true);
    expect(Object.isFrozen(stored.meta)).toBe(true);
    expect(() => (stored.values as number[]).push(1)).toThrow(TypeError);
    const h = store.getHistory('tactile.f1.tip') as unknown[];
    expect(() => h.push(1)).toThrow(TypeError); // the returned container is frozen too
  });

  it('rejects a source/nodeId mismatch on an existing channel until clear() resets that lock', () => {
    const { store } = makeAux();
    store.ingest(tactile({ nodeId: 1 }));
    expect(() => store.ingest(tactile({ nodeId: 2 }))).toThrow(RangeError);
    expect(() => store.ingest(tactile({ nodeId: undefined }))).toThrow(RangeError);
    expect(() => store.ingest(tactile({ source: 'vision', nodeId: 1 }))).toThrow(RangeError);
    store.clear('tactile.f1.tip');
    expect(() => store.ingest(tactile({ source: 'vision', nodeId: 3 }))).not.toThrow();
    expect(store.listChannels({ source: 'vision', nodeId: 3 })).toEqual(['tactile.f1.tip']);
    store.clear(); // clear-all resets every lock as well
    expect(store.listChannels()).toEqual([]);
    expect(() => store.ingest(tactile({ source: 'custom' }))).not.toThrow();
  });

  it('subscribe delivers each stored sample, unsubscribes cleanly, and isolates faulty listeners', () => {
    const { store } = makeAux();
    const got: number[] = [];
    store.subscribe(() => {
      throw new Error('bad listener');
    });
    const off = store.subscribe((s) => got.push(s.values[0]));
    store.ingest(tactile({ values: [1] }));
    store.ingest(tactile({ values: [2] }));
    off();
    off(); // double unsubscribe is harmless
    store.ingest(tactile({ values: [3] }));
    expect(got).toEqual([1, 2]);
    expect(store.getHistory('tactile.f1.tip')).toHaveLength(3); // a throwing listener never blocks ingestion
  });

  it('is architecturally isolated: auxSensorStore.ts imports nothing from the arbiter, transport or node store', () => {
    const file = fileURLToPath(new URL('../src/core/auxSensorStore.ts', import.meta.url));
    const text = readFileSync(file, 'utf8');
    const codeOnly = text
      .split(/\r?\n/)
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    const specs = [...codeOnly.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specs).toEqual([]); // fully self-contained
    expect(codeOnly).not.toMatch(/\b(CommandArbiter|ITransport|NodeStore)\b/);
    expect(codeOnly).not.toMatch(/arbiter|nodeStore|transport/i);
  });
});

// ---- profile schema --------------------------------------------------------------------------------------

const wristJoint = (over: Json = {}): Json => ({ name: 'flexion', axis: 'y', sign: 1, minDeg: -60, maxDeg: 60, ...over });

describe('profile schema versioning, coordinate frame and wrist slot', () => {
  it.each(['3f_human', '3f_sym120'] as const)('built-in %s JSON explicitly declares schemaVersion 1 and rhs_z_up_mm', (name) => {
    const raw = readProfileJson(name) as Json;
    expect(raw.schemaVersion).toBe(1);
    expect(raw.coordinateFrame).toBe('rhs_z_up_mm');
    const p = loadProfileFile(name);
    expect(p.schemaVersion).toBe(1);
    expect(p.coordinateFrame).toBe('rhs_z_up_mm');
    expect(p.wrist.dof).toBe(0);
    expect(p.wrist.joints).toBeUndefined();
  });

  it('keeps the built-in finger dimensions and presets unchanged', () => {
    const human = loadProfileFile('3f_human');
    expect(human.fingers.map((f) => f.joints.mcp.lengthMm)).toEqual([44, 44, 44]);
    expect(human.presets.map((x) => x.id)).toEqual(['open', 'pinch', 'tripod', 'power_grip']);
    const sym = loadProfileFile('3f_sym120');
    expect(sym.fingers.map((f) => f.joints.mcp.lengthMm)).toEqual([44, 44, 44]);
    expect(sym.presets.map((x) => x.id)).toEqual(['open', 'concentric_grip', 'parallel_pinch']);
  });

  it('defaults schemaVersion and coordinateFrame when omitted (backward compatible)', () => {
    const r = rawProfile('3f_human');
    delete r.schemaVersion;
    delete r.coordinateFrame;
    const p = parseHandProfile(r);
    expect(p.schemaVersion).toBe(1);
    expect(p.coordinateFrame).toBe('rhs_z_up_mm');
    expect(parseHandProfile(cloneProfile(p)).coordinateFrame).toBe('rhs_z_up_mm'); // round-trips through cloneProfile
  });

  it('rejects unsupported schemaVersion and unknown coordinateFrame values', () => {
    for (const v of [0, 2, 1.5, '1', null, Number.NaN, true]) {
      const r = rawProfile('3f_human');
      r.schemaVersion = v;
      expect(() => parseHandProfile(r), String(v)).toThrow(/schemaVersion/);
    }
    for (const v of ['lhs_y_up_m', 'rhs_y_up_m', '', 'RHS_Z_UP_MM', 1, null]) {
      const r = rawProfile('3f_human');
      r.coordinateFrame = v;
      expect(() => parseHandProfile(r), String(v)).toThrow(/coordinateFrame/);
    }
    const r = rawProfile('3f_sym120');
    r.schemaVersion = 2;
    expect(() => parseHandProfile(r)).toThrow(ProfileValidationError);
  });

  it('accepts dof 0 with omitted or empty wrist.joints', () => {
    const omitted = rawProfile('3f_human');
    expect(parseHandProfile(omitted).wrist).toEqual({ offsetMm: [0, 0, 0], rpyDeg: [0, 0, 0], dof: 0 });
    const empty = rawProfile('3f_human');
    empty.wrist.joints = [];
    expect(parseHandProfile(empty).wrist.joints).toBeUndefined();
  });

  it('accepts dof 1..3 only when wrist.joints matches dof, and keeps the joints', () => {
    for (const dof of [1, 2, 3]) {
      const r = rawProfile('3f_human');
      r.wrist.dof = dof;
      r.wrist.joints = Array.from({ length: dof }, (_, i) => wristJoint({ name: `j${i}`, offsetFromPrevMm: [0, 0, i] }));
      const w = parseHandProfile(r).wrist;
      expect(w.dof).toBe(dof);
      expect(w.joints).toHaveLength(dof);
      expect(w.joints?.[dof - 1]).toEqual({
        name: `j${dof - 1}`, axis: 'y', sign: 1, minDeg: -60, maxDeg: 60, offsetFromPrevMm: [0, 0, dof - 1],
      });
    }
    const r = rawProfile('3f_human');
    r.wrist.dof = 1;
    r.wrist.joints = [wristJoint()];
    expect(parseHandProfile(r).wrist.joints?.[0].offsetFromPrevMm).toBeUndefined();
  });

  it('rejects mismatched, missing, duplicate, out-of-range and malformed wrist joints', () => {
    const bad = (mutate: (w: Json) => void, re: RegExp, label: string): void => {
      const r = rawProfile('3f_human');
      mutate(r.wrist);
      expect(() => parseHandProfile(r), label).toThrow(re);
    };
    const one = (over: Json): ((w: Json) => void) => (w) => {
      w.dof = 1;
      w.joints = [wristJoint(over)];
    };
    bad((w) => (w.dof = 1), /dof/, 'dof 1 without joints'); // same style as the Stage 2 assertion
    bad((w) => ((w.dof = 2), (w.joints = [wristJoint()])), /dof/, 'dof 2 with 1 joint');
    bad((w) => (w.joints = [wristJoint()]), /dof/, 'dof 0 with 1 joint');
    bad((w) => ((w.dof = 4), (w.joints = [1, 2, 3, 4].map((i) => wristJoint({ name: `j${i}` })))), /dof/, 'dof 4');
    bad((w) => (w.dof = -1), /dof/, 'dof -1');
    bad((w) => (w.dof = 1.5), /dof/, 'dof 1.5');
    bad((w) => (w.dof = '0'), /dof/, "dof '0'");
    bad((w) => delete w.dof, /dof/, 'missing dof');
    bad((w) => (w.joints = 'x'), /wrist\.joints/, 'joints not an array');
    bad((w) => ((w.dof = 2), (w.joints = [wristJoint(), wristJoint()])), /duplicate joint name/, 'duplicate names');
    bad(one({ minDeg: 10, maxDeg: 10 }), /minDeg must be < maxDeg/, 'degenerate range');
    bad(one({ maxDeg: 181 }), /-180\.\.180/, 'range beyond 180');
    bad(one({ axis: 'w' }), /axis/, 'bad axis');
    bad(one({ sign: 2 }), /sign/, 'bad sign');
    bad(one({ name: ' ' }), /name/, 'blank name');
    bad(one({ minDeg: Number.NaN }), /finite/, 'NaN limit');
    bad(one({ offsetFromPrevMm: [0, 0] }), /offsetFromPrevMm/, 'bad offset');
    bad((w) => ((w.dof = 1), (w.joints = [null])), /wrist\.joints\[0\]/, 'null joint');
    bad((w) => ((w.dof = 1), (w.joints = new Array(1))), /wrist\.joints\[0\]/, 'sparse joints');
  });
});
