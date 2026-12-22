import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeStore } from '../src/core/nodeStore';
import { ArbiterError, CommandArbiter } from '../src/protocol/arbiter';
import { parseLine } from '../src/protocol/parser';
import { MockHandTransport, type MockHandOptions } from '../src/transport/mockHand';
import type { ITransport, SendOptions, TransportKind } from '../src/transport/types';

interface Rig {
  mock: MockHandTransport;
  store: NodeStore;
  arb: CommandArbiter;
  lines: string[];
  /** Advances fake timers and the mock's virtual clock together, in 10 ms slices. */
  advance: (ms: number) => Promise<void>;
}

async function rig(opts: MockHandOptions = {}, connect = true): Promise<Rig> {
  const mock = new MockHandTransport({ autoStep: false, ...opts });
  const store = new NodeStore(() => Date.now());
  const arb = new CommandArbiter(mock, { store });
  const lines: string[] = [];
  mock.onLine((l) => lines.push(l));
  const advance = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 10) {
      mock.step(10);
      await vi.advanceTimersByTimeAsync(10);
    }
  };
  if (connect) {
    await arb.connect();
    await advance(10);
  }
  return { mock, store, arb, lines, advance };
}

const sent = (r: Rig, prefix: string): string[] => r.mock.hostLines.filter((l) => l.startsWith(prefix));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('connect, DISARMED and dynamic node map', () => {
  it('emits exact hub boot banners on connect', async () => {
    const r = await rig();
    expect(r.lines[0]).toBe('[BOOT] robot_hand_3f hub v1.1.3 (proto 1)');
    expect(r.lines[1]).toMatch(/^\[HUB\] ESP-NOW ready \| MAC 02:52:48:00:00:00 \| CH \d+ \| v1\.1\.3$/);
  });

  it('starts DISARMED, sends TELEM ALL, and populates the map from node ids', async () => {
    const r = await rig();
    expect(r.arb.getArmState()).toBe('DISARMED');
    expect(r.mock.hostLines[0]).toBe('TELEM ALL');
    await r.advance(250);
    expect(r.store.ids()).toEqual([1, 2, 3]);
    expect(r.arb.getOnlineNodes()).toEqual([1, 2, 3]);
    expect(r.store.get(2)?.dtMs).toBeCloseTo(100, 0);
  });

  it('supports a configurable subset including node id 5 without hard-coding three fingers', async () => {
    const r = await rig({ nodes: [2, 5] });
    await r.advance(150);
    expect(r.store.ids()).toEqual([2, 5]);
    expect(r.store.get(5)?.label).toBe('F5');
    r.store.setLabel(5, 'Thumb');
    expect(r.store.get(5)?.label).toBe('Thumb');
    expect(r.store.get(1)).toBeUndefined();
  });

  it('rejects invalid node subsets', () => {
    expect(() => new MockHandTransport({ nodes: [6] })).toThrow();
    expect(() => new MockHandTransport({ nodes: [] })).toThrow();
    expect(() => new MockHandTransport({ nodes: [1, 1] })).toThrow();
  });

  it('reconnect re-enters DISARMED and never replays old setpoints', async () => {
    const r = await rig();
    r.arb.armMotion();
    r.arb.pos(1, 0, 40, 50);
    await r.arb.disconnect();
    expect(r.arb.getArmState()).toBe('DISARMED');
    r.mock.hostLines.length = 0;
    await r.arb.connect();
    await r.advance(500);
    expect(r.arb.getArmState()).toBe('DISARMED');
    expect(r.mock.hostLines).toEqual(['TELEM ALL']);
  });

  it('tracks the failsafe latch as mode=IDLE with flag 0x0040 in the store', async () => {
    const r = await rig();
    await r.advance(150);
    r.mock.injectFailsafe(2);
    await r.advance(100);
    const n = r.store.get(2);
    expect(n?.mode).toBe('IDLE');
    expect(n?.statusFlags.FAILSAFE).toBe(true);
    expect(n && n.flags & 0x40).toBe(0x40);
  });

  it('supports latchReportsMode=FAILSAFE and host logic reads the flag only', async () => {
    const r = await rig({ latchReportsMode: 'FAILSAFE' });
    r.mock.injectFailsafe(1);
    await r.advance(100);
    expect(r.store.get(1)?.mode).toBe('FAILSAFE');
    expect(r.store.get(1)?.statusFlags.FAILSAFE).toBe(true);
  });
});

describe('P2 POS / RAW coalescing and limits', () => {
  it('rejects POS/RAW while DISARMED without buffering (arming later cannot replay)', async () => {
    const r = await rig();
    expect(() => r.arb.pos(1, 0, 10, 10)).toThrow(ArbiterError);
    expect(() => r.arb.raw(1, 10, 10)).toThrow(ArbiterError);
    r.arb.armMotion();
    await r.advance(300);
    expect(sent(r, 'POS')).toEqual([]);
    expect(sent(r, 'RAW')).toEqual([]);
  });

  it('coalesces to the latest value per node at a 100 ms cadence', async () => {
    const r = await rig();
    r.arb.armMotion();
    for (let i = 1; i <= 20; i++) r.arb.pos(1, 0, i, i);
    r.arb.pos(2, 0, 5, 5);
    await r.advance(100);
    expect(sent(r, 'POS')).toEqual(['POS 1 0 20 20', 'POS 2 0 5 5']);
    await r.advance(300);
    expect(sent(r, 'POS')).toHaveLength(2); // nothing new buffered, nothing re-sent
    r.arb.pos(1, 0, 33, 44, 500);
    await r.advance(100);
    expect(sent(r, 'POS').at(-1)).toBe('POS 1 0 33 44 500');
  });

  it('rejects out-of-range angles without clamping, clamps only max_pwm, and rejects non-finite values', async () => {
    const r = await rig();
    r.arb.armMotion();
    expect(() => r.arb.pos(1, 10, -20, 30)).toThrow(ArbiterError);
    expect(() => r.arb.pos(1, 10, 20, 200)).toThrow(ArbiterError);
    r.arb.pos(1, 10, 90, 115, 5000);
    await r.advance(100);
    expect(sent(r, 'POS')).toEqual(['POS 1 10 90 115 1000']);
    r.arb.pos(1, 10, 20, 30, -5);
    await r.advance(100);
    expect(sent(r, 'POS')[1]).toBe('POS 1 10 20 30 0');
    expect(() => r.arb.pos(1, 0, Number.NaN, 0)).toThrow(ArbiterError);
    expect(() => r.arb.pos(1, 0, 0, Infinity)).toThrow(ArbiterError);
    expect(() => r.arb.pos(1, 0, 0, 0, Number.NaN)).toThrow(ArbiterError);
    expect(() => r.arb.raw(1, Number.NaN, 0)).toThrow(ArbiterError);
    expect(() => r.arb.pos(9, 0, 0, 0)).toThrow(ArbiterError);
  });

  it('clamps RAW pwm and sends it with MODE RAW', async () => {
    const r = await rig();
    r.arb.armMotion();
    await r.arb.setMode(1, 'RAW');
    r.arb.raw(1, 5000, -5000);
    await r.advance(100);
    expect(sent(r, 'RAW')).toEqual(['RAW 1 1000 -1000']);
    expect(r.mock.getNode(1)?.mode).toBe('RAW');
  });

  it('refuses MODE PID/RAW while DISARMED but allows IDLE', async () => {
    const r = await rig();
    expect(() => r.arb.setMode(1, 'PID')).toThrow(ArbiterError);
    await expect(r.arb.setMode(1, 'IDLE')).resolves.toBeUndefined();
  });

  it('drives a joint toward the target with first-order convergence', async () => {
    const r = await rig();
    r.arb.armMotion();
    await r.arb.setMode(1, 'PID');
    r.arb.pos(1, 0, 90, 60);
    await r.advance(2000);
    const n = r.mock.getNode(1);
    expect(n?.pos[0]).toBeGreaterThan(85);
    expect(n?.pos[1]).toBeGreaterThan(55);
    expect(n?.pos[0]).toBeLessThanOrEqual(115);
  });

  it('enforces the 127-byte line limit in the hub and at the transport', async () => {
    const r = await rig();
    r.mock.injectHostLine('X'.repeat(128));
    expect(r.lines).toContain('ERR: line too long');
    await expect(r.mock.sendLine('X'.repeat(128))).rejects.toThrow();
    r.lines.length = 0;
    r.mock.injectHostLine('X'.repeat(127));
    expect(r.lines.at(-1)).toMatch(/^ERR: unknown command/);
  });

  it('answers malformed hub CLI usage with the exact contract error text', async () => {
    const r = await rig();
    await r.mock.sendLine('mode 9 pid');
    await r.mock.sendLine('POS 1 0 0');
    await r.mock.sendLine('stop 1 2');
    await r.mock.sendLine('telem');
    expect(r.lines).toContain('ERR: usage MODE <1-5|ALL> <IDLE|RAW|PID>');
    expect(r.lines).toContain('ERR: usage POS <1-5> <sg90_deg> <mcp_deg> <pip_deg> [max_pwm 0-1000]');
    expect(r.lines).toContain('ERR: usage STOP [1-5|ALL]');
    expect(r.lines).toContain('ERR: usage TELEM <1-5|ALL|OFF>');
  });
});

// ---- helpers for host-side-only paths (no hub replies) -------------------------------------------

class SilentTransport implements ITransport {
  /** 'serial' models a transport whose writes may sit in a queue before reaching the wire. */
  kind: TransportKind = 'mock';
  readonly sentLines: string[] = [];
  failNext: Error | null = null;
  /** Hold every write until released (a stalled writer). Written lines are recorded only on release. */
  stall = false;
  private held: Array<{ line: string; options?: SendOptions; resolve: () => void; reject: (e: Error) => void }> = [];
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
  /** When set, the next sendLine() waits for this promise before it is recorded (a stalled writer). */
  gate: Promise<void> | null = null;
  async sendLine(line: string, options?: SendOptions): Promise<void> {
    if (options?.signal?.aborted) throw new Error('Write aborted');
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    if (this.stall) {
      // Queued, not yet on the wire: an abort removes it, otherwise release() writes it later.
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
    if (this.gate) {
      const g = this.gate;
      this.gate = null;
      await g;
    }
    options?.onWriteStart?.();
    this.sentLines.push(line);
  }
  /** Lines currently held back by `stall`. */
  heldLines(): string[] {
    return this.held.map((h) => h.line);
  }
  /** Stops stalling and flushes held writes to the wire in order (STOP frames first, like the real queue). */
  release(): void {
    this.stall = false;
    const items = this.held.splice(0);
    items.sort((a, b) => Number(/^STOP/.test(b.line)) - Number(/^STOP/.test(a.line)));
    for (const h of items) {
      h.options?.onWriteStart?.();
      this.sentLines.push(h.line);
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

function telemLine(id: number): string {
  return (
    `@TELEM id=${id} online=1 proto=1 fw=v1.1.3 mode=IDLE cmd=IDLE flags=0x000F sg90=0.00 mcp=0.00 ` +
    'pip=0.00 pwma=0 pwmb=0 txn=0 rssi=-60 per=0.0 age=20'
  );
}

async function silentRig(onlineIds: number[] = [1, 2, 3]): Promise<{ t: SilentTransport; arb: CommandArbiter }> {
  const t = new SilentTransport();
  const arb = new CommandArbiter(t);
  await arb.connect();
  for (const id of onlineIds) t.emit(telemLine(id));
  return { t, arb };
}

function track<T>(p: Promise<T>): { done: boolean; value: T | undefined } {
  const s: { done: boolean; value: T | undefined } = { done: false, value: undefined };
  void p.then((v) => {
    s.done = true;
    s.value = v;
  });
  return s;
}

describe('P1 per-node single in-flight tune scheduler', () => {
  it('serializes same-node tunes and lets other nodes proceed independently', async () => {
    const r = await rig();
    const a = track(r.arb.pid(1, 'A', 1, 2, 3));
    const b = track(r.arb.lim(1, 'A', 5, 80));
    const c = track(r.arb.pwm(2, 'A', 10, 500));
    expect(sent(r, 'PID 1')).toHaveLength(1);
    expect(sent(r, 'LIM 1')).toHaveLength(0); // queued behind PID
    expect(sent(r, 'PWM 2')).toHaveLength(1);
    await r.advance(50);
    expect(a.value).toMatchObject({ result: 'ACK', confirmed: true, source: 'hub' });
    expect(sent(r, 'LIM 1')).toHaveLength(1);
    await r.advance(50);
    expect(b.value?.result).toBe('ACK');
    expect(c.value?.result).toBe('ACK');
    expect(r.mock.getNode(1)?.limMax[0]).toBe(80);
  });

  it('reports hub REJECTED and keeps going with the queue', async () => {
    const r = await rig();
    r.mock.rejectNextTune(1, 'PID');
    const a = track(r.arb.pid(1, 'B', 1, 1, 1));
    const b = track(r.arb.clrstall(1, 'B'));
    await r.advance(120);
    expect(a.value).toMatchObject({ result: 'REJECTED', confirmed: false });
    expect(b.value?.result).toBe('ACK');
  });

  it('resolves a lost ACK as hub TIMEOUT at 1500 ms', async () => {
    const r = await rig();
    r.mock.dropNextTuneAck(1, 'PID');
    const a = track(r.arb.pid(1, 'A', 1, 2, 3));
    await r.advance(1400);
    expect(a.done).toBe(false);
    await r.advance(120);
    expect(a.value).toMatchObject({ result: 'TIMEOUT', confirmed: false, source: 'hub' });
  });

  it('uses the longer 2500 ms hub deadline for SAVE', async () => {
    const r = await rig();
    r.mock.dropNextTuneAck(1, 'SAVE');
    const a = track(r.arb.save(1));
    await r.advance(2400);
    expect(a.done).toBe(false);
    await r.advance(160);
    expect(a.value).toMatchObject({ result: 'TIMEOUT', source: 'hub' });
  });

  it('falls back to host timeouts of 2000 ms (tunes) and 3000 ms (SAVE) when the hub is silent', async () => {
    const { arb } = await silentRig();
    const a = track(arb.pwm(1, 'A', 1, 2));
    const b = track(arb.save(2));
    await vi.advanceTimersByTimeAsync(1990);
    expect(a.done).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(a.value).toMatchObject({ result: 'TIMEOUT', source: 'host', confirmed: false });
    await vi.advanceTimersByTimeAsync(980);
    expect(b.done).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    expect(b.value).toMatchObject({ result: 'TIMEOUT', source: 'host' });
  });

  it('turns transport write failures into WRITE_ERROR and moves on', async () => {
    const { t, arb } = await silentRig();
    t.failNext = new Error('usb unplugged');
    const a = track(arb.pwm(1, 'A', 1, 2));
    const b = track(arb.pwm(1, 'B', 3, 4));
    await vi.advanceTimersByTimeAsync(0);
    expect(a.value).toMatchObject({ result: 'WRITE_ERROR', confirmed: false, error: 'usb unplugged' });
    expect(t.sentLines).toContain('PWM 1 B 3 4');
    expect(b.done).toBe(false);
  });

  it('bounds the per-node queue and validates arguments before sending', async () => {
    const { t, arb } = await silentRig();
    for (let i = 0; i < 9; i++) void arb.stall(1, 'A', 100, 100 + i); // 1 in flight + 8 queued
    expect(() => arb.stall(1, 'A', 100, 500)).toThrow(/full/);
    expect(t.sentLines.filter((l) => l.startsWith('STALL'))).toHaveLength(1);
    expect(() => arb.pid(1, 'A', -1, 0, 0)).toThrow(ArbiterError);
    expect(() => arb.pid(1, 'A', Number.NaN, 0, 0)).toThrow(ArbiterError);
    expect(() => arb.pwm(1, 'A', 600, 500)).toThrow(ArbiterError);
    expect(() => arb.lim(1, 'A', 10, 116)).toThrow(ArbiterError);
    expect(() => arb.stall(1, 'A', 100, 19)).toThrow(ArbiterError);
    expect(() => arb.dir(1, 'A', 1, 0 as unknown as 1)).toThrow(ArbiterError);
    expect(() => arb.save(0)).toThrow(ArbiterError);
  });
});

describe('P0 global E-STOP', () => {
  it('purges queued P1/P2 work, sends STOP immediately and confirms only on @TUNE STOP ACK', async () => {
    const r = await rig();
    await r.advance(150); // learn which nodes are online from telemetry
    r.arb.armMotion();
    const a = track(r.arb.pid(1, 'A', 1, 2, 3));
    const b = track(r.arb.lim(1, 'A', 5, 80));
    const c = track(r.arb.pwm(2, 'A', 1, 2));
    r.arb.pos(1, 0, 40, 40);
    const stop = track(r.arb.emergencyStop());
    expect(r.mock.hostLines.at(-1)).toBe('STOP'); // sent right away, ahead of anything queued
    expect(sent(r, 'LIM 1')).toHaveLength(0);
    expect(r.arb.getArmState()).toBe('DISARMED');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.value).toMatchObject({ result: 'PURGED', confirmed: false, source: 'host' });
    expect(b.value?.result).toBe('PURGED');
    expect(c.value?.result).toBe('PURGED');
    expect(stop.done).toBe(false); // sendLine resolved, but that is NOT a confirmation
    await r.advance(60);
    expect(stop.value).toMatchObject({ confirmed: true, outcome: 'ACK', expected: [1, 2, 3] });
    expect(stop.value?.nodes).toEqual({ 1: 'ACK', 2: 'ACK', 3: 'ACK' });
    await r.advance(300);
    expect(sent(r, 'POS')).toEqual([]); // buffered setpoint was dropped, not flushed
    expect(sent(r, 'LIM 1')).toHaveLength(0);
  });

  it('targets a single node with STOP <id>', async () => {
    const r = await rig();
    await r.advance(150);
    const stop = track(r.arb.emergencyStop(2));
    expect(r.mock.hostLines.at(-1)).toBe('STOP 2');
    await r.advance(60);
    expect(stop.value).toMatchObject({ confirmed: true, expected: [2], target: 2 });
    expect(() => r.arb.emergencyStop(9)).toThrow(ArbiterError);
  });

  it('is not confirmed merely because sendLine resolved (silent hub -> unconfirmed TIMEOUT)', async () => {
    const { t, arb } = await silentRig();
    const stop = track(arb.emergencyStop());
    await vi.advanceTimersByTimeAsync(1990);
    expect(t.sentLines.at(-1)).toBe('STOP');
    expect(stop.done).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(stop.value).toMatchObject({ confirmed: false, outcome: 'TIMEOUT' });
  });

  it('ignores @TUNE ACKs for other commands and nodes', async () => {
    const { t, arb } = await silentRig();
    const stop = track(arb.emergencyStop(1));
    t.emit('@TUNE id=1 cmd=PID txn=5 result=ACK');
    t.emit('@TUNE id=2 cmd=STOP txn=6 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(stop.done).toBe(false);
    t.emit('@TUNE id=1 cmd=STOP txn=7 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(stop.value).toMatchObject({ confirmed: true, outcome: 'ACK' });
  });

  it('STOP ALL needs every online node to ACK', async () => {
    const { t, arb } = await silentRig();
    const stop = track(arb.emergencyStop());
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    t.emit('@TUNE id=2 cmd=STOP txn=2 result=ACK');
    await vi.advanceTimersByTimeAsync(2100);
    expect(stop.value).toMatchObject({ confirmed: false, outcome: 'TIMEOUT', nodes: { 1: 'ACK', 2: 'ACK' } });
  });

  it('reports REJECTED, hub TIMEOUT and WRITE_ERROR paths as unconfirmed', async () => {
    const r = await rig();
    await r.advance(150);
    r.mock.rejectNextTune(1, 'STOP');
    const rej = track(r.arb.emergencyStop(1));
    await r.advance(60);
    expect(rej.value).toMatchObject({ confirmed: false, outcome: 'REJECTED', nodes: { 1: 'REJECTED' } });

    r.mock.dropNextTuneAck(2, 'STOP');
    const to = track(r.arb.emergencyStop(2));
    await r.advance(1450);
    expect(to.done).toBe(false);
    await r.advance(100);
    expect(to.value).toMatchObject({ confirmed: false, outcome: 'TIMEOUT', nodes: { 2: 'TIMEOUT' } });

    r.mock.setFailNextWrite(new Error('port closed'));
    const we = track(r.arb.emergencyStop());
    await vi.advanceTimersByTimeAsync(0);
    expect(we.value).toMatchObject({ confirmed: false, outcome: 'WRITE_ERROR', error: 'port closed' });
  });

  it('still transmits STOP with no online nodes but never reports confirmed', async () => {
    const { t, arb } = await silentRig([]);
    const stop = track(arb.emergencyStop());
    expect(t.sentLines.at(-1)).toBe('STOP');
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK'); // stray replies do not make it confirmed
    await vi.advanceTimersByTimeAsync(2100);
    expect(stop.value).toMatchObject({ confirmed: false, outcome: 'NO_ONLINE_NODES', expected: [] });
  });

  it('swallows a late hub TIMEOUT for a purged tune without hitting a newer tune', async () => {
    const { t, arb } = await silentRig();
    const old = track(arb.pwm(1, 'A', 1, 2));
    void arb.emergencyStop(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(old.value).toMatchObject({ result: 'PURGED', confirmed: false, source: 'host' });
    t.emit('@TUNE id=1 cmd=PWM txn=9 result=TIMEOUT'); // belongs to the purged tune: swallowed
    const fresh = track(arb.pwm(1, 'A', 3, 4));
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.done).toBe(false);
    t.emit('@TUNE id=1 cmd=PWM txn=10 result=TIMEOUT'); // belongs to the fresh tune
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.value).toMatchObject({ result: 'TIMEOUT', txn: 10, source: 'hub' });
  });

  it('with the mock hub, a purged in-flight tune does not corrupt the next one', async () => {
    const r = await rig();
    await r.advance(150);
    const old = track(r.arb.pid(1, 'A', 1, 2, 3));
    void r.arb.emergencyStop(1); // PID was sent; STOP purges it on the hub
    await r.advance(60);
    expect(old.value?.result).toBe('PURGED');
    const fresh = track(r.arb.pid(1, 'A', 4, 5, 6));
    await r.advance(1600); // the hub's own TIMEOUT for the purged PID arrives in this window
    expect(fresh.value).toMatchObject({ result: 'ACK', confirmed: true });
  });
});

describe('P1 calibration', () => {
  it('CAL ENTER resolves ok on @CAL cmd=ENTER CAL_OK and enters CALIB', async () => {
    const r = await rig();
    r.arb.armMotion();

    const e = track(r.arb.calEnter(1, 'A'));
    expect(r.mock.hostLines.at(-1)).toBe('CAL ENTER 1 A');
    expect(e.done).toBe(false);
    await r.advance(100);
    expect(e.value).toMatchObject({ ok: true, status: 'CAL_OK', cmd: 'ENTER' });
    expect(r.mock.getNode(1)?.mode).toBe('CALIB');
  });

  it('CAL ENTER on a failsafe-latched node yields ERR_BAD_STATE plus the exact hub error line', async () => {
    const r = await rig();
    r.mock.injectFailsafe(1);
    r.arb.armMotion();

    const e = track(r.arb.calEnter(1, 'A'));
    await r.advance(100);
    expect(e.value).toMatchObject({ ok: false, status: 'ERR_BAD_STATE' });
    expect(r.lines).toContain(
      'ERR: node F1 refused CAL (failsafe latch set): send MODE 1 IDLE or STOP 1, then retry',
    );
    expect(r.mock.getNode(1)?.mode).toBe('IDLE');
  });

  it('CAL ENTER times out at 800 ms when nothing answers', async () => {
    const { arb } = await silentRig();
    arb.armMotion();

    const e = track(arb.calEnter(1, 'B'));
    await vi.advanceTimersByTimeAsync(790);
    expect(e.done).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(e.value).toMatchObject({ ok: false, status: 'TIMEOUT' });
  });

  it('CAL SAVE gets 2500 ms while other CAL commands get 800 ms', async () => {
    const { arb } = await silentRig();
    arb.armMotion();

    const cap = track(arb.calCap(1, 'A', 30));
    const sv = track(arb.calSave(1, 'A'));
    await vi.advanceTimersByTimeAsync(810);
    expect(cap.value?.status).toBe('TIMEOUT');
    expect(sv.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1700);
    expect(sv.value?.status).toBe('TIMEOUT');
  });

  it('a rejected CAL reply (rejectNextCal) is surfaced and never reported ok', async () => {
    const r = await rig();
    r.mock.rejectNextCal(1, 'ERR_SENSOR_FAIL');
    r.arb.armMotion();

    const e = track(r.arb.calEnter(1, 'A'));
    await r.advance(10);
    expect(e.value).toMatchObject({ ok: false, status: 'ERR_SENSOR_FAIL' });
  });

  it('CAL NUDGE pwm=0 is rejected locally; the mock hub also answers ERR_INCOMPLETE', async () => {
    const r = await rig();
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    expect(() => r.arb.calNudge(1, 'A', 0, 50)).toThrow(ArbiterError);
    expect(() => r.arb.calNudge(1, 'A', 451, 50)).toThrow(ArbiterError);
    expect(() => r.arb.calNudge(1, 'A', 100, 0)).toThrow(ArbiterError);
    expect(() => r.arb.calNudge(1, 'A', 100, 1001)).toThrow(ArbiterError);
    expect(sent(r, 'CAL NUDGE')).toEqual([]);
    await r.mock.sendLine('CAL NUDGE 1 A 0 50');
    expect(r.lines.some((l) => /^@CAL id=1 axis=A cmd=NUDGE status=ERR_INCOMPLETE code=4 /.test(l))).toBe(true);
    const ok = track(r.arb.calNudge(1, 'A', 100, 50));
    await r.advance(100);
    expect(ok.value).toMatchObject({ ok: true, status: 'CAL_OK', cmd: 'NUDGE' });
  });

  it('CAL NUDGE needs an armed arbiter', async () => {
    const r = await rig();
    expect(() => r.arb.calNudge(1, 'A', 100, 50)).toThrow(/DISARMED/);
  });

  it('CAL EXIT confirms ONLY on @CAL cmd=EXIT status=CAL_OK', async () => {
    const { t, arb } = await silentRig();
    const x = track(arb.calExit(1));
    t.emit('@CAL id=1 axis=A cmd=ENTER status=CAL_OK code=0 mask=0 point=0 plane=0 bx=0 by=0 bz=0 deg=0');
    t.emit('@CAL id=1 axis=A cmd=EXIT status=ERR_BAD_STATE code=6 mask=0 point=0 plane=0 bx=0 by=0 bz=0 deg=0');
    await vi.advanceTimersByTimeAsync(0);
    expect(x.value).toMatchObject({ ok: false, status: 'ERR_BAD_STATE' });
    const y = track(arb.calExit(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(y.done).toBe(false); // a bare write acknowledgement is not an exit confirmation
    t.emit('@CAL id=2 axis=A cmd=EXIT status=CAL_OK code=0 mask=0 point=0 plane=0 bx=0 by=0 bz=0 deg=0');
    await vi.advanceTimersByTimeAsync(0);
    expect(y.done).toBe(false);
    t.emit('@CAL id=1 axis=A cmd=EXIT status=CAL_OK code=0 mask=15 point=0 plane=0 bx=0 by=0 bz=0 deg=0');
    await vi.advanceTimersByTimeAsync(0);
    expect(y.value).toMatchObject({ ok: true, status: 'CAL_OK' });
  });

  it('CAL EXIT with the mock hub leaves CALIB and returns to IDLE', async () => {
    const r = await rig();
    r.arb.armMotion();

    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    const x = track(r.arb.calExit(1));
    await r.advance(10);
    expect(x.value?.ok).toBe(true);
    expect(r.mock.getNode(1)?.mode).toBe('IDLE');
  });
});

describe('CAL JOG hold-to-jog', () => {
  const jogs = (r: Rig): string[] => sent(r, 'CAL JOG');

  it('streams every 70 ms while held and sends pwm 0 on release', async () => {
    const r = await rig();
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.arb.startJog(1, 'A', 200);
    expect(jogs(r)).toEqual(['CAL JOG 1 A 200']);
    await vi.advanceTimersByTimeAsync(70);
    await vi.advanceTimersByTimeAsync(70);
    await vi.advanceTimersByTimeAsync(70);
    expect(jogs(r)).toEqual(Array(4).fill('CAL JOG 1 A 200'));
    expect(r.arb.isJogActive()).toBe(true);
    await r.arb.stopJog();
    expect(jogs(r).at(-1)).toBe('CAL JOG 1 A 0');
    const count = jogs(r).length;
    await vi.advanceTimersByTimeAsync(500);
    expect(jogs(r)).toHaveLength(count); // stream stopped
    expect(r.arb.isJogActive()).toBe(false);
  });

  it('release/blur sends nothing when no jog is active', async () => {
    const r = await rig();
    r.arb.armMotion();
    await r.arb.stopJog();
    await r.arb.stopJog();
    expect(jogs(r)).toEqual([]);
  });

  it('jog is refused while DISARMED and clamps are validated', async () => {
    const r = await rig();
    await expect(r.arb.startJog(1, 'A', 100)).rejects.toThrow(/DISARMED/);
    r.arb.armMotion();
    await expect(r.arb.startJog(1, 'A', 451)).rejects.toThrow(ArbiterError);
    await expect(r.arb.startJog(1, 'A', 1.5)).rejects.toThrow(ArbiterError);
  });

  it('mock node moves while jogged and the 150 ms deadman stops it without further packets', async () => {
    const r = await rig();
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.arb.startJog(1, 'A', 450);
    await r.advance(70);
    const moved = r.mock.getNode(1)?.pos[0] ?? 0;
    expect(moved).toBeGreaterThan(0);
    await r.arb.stopJog();
    await r.advance(200);
    expect(r.mock.getNode(1)?.jogPwm).toBe(0);
  });

  it('E-STOP cancels an active jog without sending a trailing release', async () => {
    const r = await rig();
    await r.advance(150);
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.arb.startJog(1, 'A', 100);
    void r.arb.emergencyStop();
    expect(r.arb.isJogActive()).toBe(false);
    const n = jogs(r).length;
    await r.advance(300);
    expect(jogs(r)).toHaveLength(n);
  });
});

describe('SGZERO -> SAVE sequencer', () => {
  it('success: SGZERO ACK then SAVE ACK persists to NVS', async () => {
    const r = await rig();
    const s = track(r.arb.sgzeroAndSave(1, 12.5));
    expect(sent(r, 'SGZERO')).toEqual(['SGZERO 1 12.5']);
    expect(sent(r, 'SAVE')).toEqual([]); // SAVE only after the SGZERO ACK
    expect(r.arb.hasPendingSgSave()).toBe(true);
    await r.advance(50);
    expect(sent(r, 'SAVE')).toEqual(['SAVE 1']);
    await r.advance(50);
    expect(s.value).toMatchObject({ outcome: 'SAVED', persisted: true, ramOnly: false });
    expect(r.arb.hasPendingSgSave()).toBe(false);
    expect(r.mock.getNode(1)?.savedSgZero).toBe(12.5);
  });

  it('blocks duplicate triggers while pending and validates the range', async () => {
    const r = await rig();
    void r.arb.sgzeroAndSave(1, 5);
    expect(() => r.arb.sgzeroAndSave(1, 6)).toThrow(/pending/);
    expect(() => r.arb.sgzeroAndSave(2, 6)).toThrow(/pending/);
    await r.advance(200);
    expect(() => r.arb.sgzeroAndSave(1, 45.01)).toThrow(ArbiterError);
    expect(() => r.arb.sgzeroAndSave(1, -45.01)).toThrow(ArbiterError);
    expect(() => r.arb.sgzeroAndSave(1, Number.NaN)).toThrow(ArbiterError);
    void r.arb.sgzeroAndSave(1, -45);
    await r.advance(200);
    expect(r.mock.getNode(1)?.savedSgZero).toBe(-45);
  });

  it('SGZERO REJECTED: no SAVE is ever sent', async () => {
    const r = await rig();
    r.mock.rejectNextTune(1, 'SGZERO');
    const s = track(r.arb.sgzeroAndSave(1, 5));
    await r.advance(5000);
    expect(s.value).toMatchObject({ outcome: 'SGZERO_REJECTED', persisted: false, ramOnly: false });
    expect(sent(r, 'SAVE')).toEqual([]);
    expect(r.arb.hasPendingSgSave()).toBe(false);
  });

  it('SGZERO TIMEOUT: no SAVE is ever sent', async () => {
    const r = await rig();
    r.mock.dropNextTuneAck(1, 'SGZERO');
    const s = track(r.arb.sgzeroAndSave(1, 5));
    await r.advance(1700);
    expect(s.value).toMatchObject({ outcome: 'SGZERO_TIMEOUT', persisted: false });
    expect(sent(r, 'SAVE')).toEqual([]);
  });

  it('SAVE TIMEOUT leaves the offset RAM-only', async () => {
    const r = await rig();
    r.mock.dropNextTuneAck(1, 'SAVE');
    const s = track(r.arb.sgzeroAndSave(1, 7));
    await r.advance(2800);
    expect(s.value).toMatchObject({ outcome: 'SAVE_TIMEOUT', persisted: false, ramOnly: true });
    expect(r.mock.getNode(1)?.sgZero).toBe(7);
    // A dropped ACK models a lost reply: the node may well have persisted, but the host cannot know,
    // so it must report the offset as unpersisted (RAM-only) rather than claim success.
    expect(r.arb.hasPendingSgSave()).toBe(false);
  });

  it('a SAVE the node never executed leaves the persisted offset untouched (RAM-only)', async () => {
    const r = await rig();
    void r.arb.sgzeroAndSave(1, 9);
    await r.advance(50); // SGZERO executed + ACKed at 40 ms; SAVE is in flight, executes at ~80 ms
    expect(sent(r, 'SAVE')).toEqual(['SAVE 1']);
    expect(r.mock.getNode(1)?.sgZero).toBe(9);
    expect(r.mock.getNode(1)?.savedSgZero).toBe(0);
  });

  it('SAVE REJECTED is also RAM-only', async () => {
    const r = await rig();
    r.mock.rejectNextTune(1, 'SAVE');
    const s = track(r.arb.sgzeroAndSave(1, 7));
    await r.advance(200);
    expect(s.value).toMatchObject({ outcome: 'SAVE_REJECTED', persisted: false, ramOnly: true });
  });

  it('a silent hub abandons the sequence after the 4000 ms stage timeout', async () => {
    const { t, arb } = await silentRig();
    const s = track(arb.sgzeroAndSave(1, 3));
    await vi.advanceTimersByTimeAsync(3990);
    expect(s.done).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(s.value).toMatchObject({ outcome: 'SGZERO_TIMEOUT', persisted: false });
    expect(t.sentLines.filter((l) => l.startsWith('SAVE'))).toEqual([]);
    expect(arb.hasPendingSgSave()).toBe(false);
  });

  it('E-STOP clears the pending state and never sends SAVE afterwards', async () => {
    const r = await rig();
    await r.advance(150);
    const s = track(r.arb.sgzeroAndSave(1, 5));
    void r.arb.emergencyStop();
    await r.advance(300);
    expect(s.value).toMatchObject({ outcome: 'CANCELLED', persisted: false });
    expect(sent(r, 'SAVE')).toEqual([]);
    expect(r.arb.hasPendingSgSave()).toBe(false);
  });

  it('disconnect clears the pending state', async () => {
    const r = await rig();
    const s = track(r.arb.sgzeroAndSave(1, 5));
    await r.arb.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.value?.outcome).toBe('CANCELLED');
    expect(r.arb.hasPendingSgSave()).toBe(false);
  });

  it('a target-node change clears it, but selecting the same node or changing axis does not', async () => {
    const r = await rig();
    await r.arb.setTargetNode(1);
    const s = track(r.arb.sgzeroAndSave(1, 5));
    await r.arb.setTargetNode(1);
    await r.arb.setActiveAxis('B');
    expect(r.arb.getActiveAxis()).toBe('B');
    expect(r.arb.hasPendingSgSave()).toBe(true);
    await r.advance(200);
    expect(s.value?.outcome).toBe('SAVED'); // axis change did not clear it

    const r2 = await rig();
    await r2.arb.setTargetNode(1);
    const s2 = track(r2.arb.sgzeroAndSave(1, 5));
    await r2.arb.setTargetNode(2);
    expect(r2.arb.hasPendingSgSave()).toBe(false);
    await r2.advance(300);
    expect(s2.value).toMatchObject({ outcome: 'CANCELLED', persisted: false });
    expect(sent(r2, 'SAVE')).toEqual([]);
  });
});

describe('failsafe latch', () => {
  it('blocks PID and RAW until a fresh MODE IDLE, then allows re-arming', async () => {
    const r = await rig();
    r.arb.armMotion();
    r.mock.injectFailsafe(1);
    await r.arb.setMode(1, 'PID');
    expect(r.mock.getNode(1)?.mode).toBe('IDLE');
    await r.arb.setMode(1, 'RAW');
    expect(r.mock.getNode(1)?.mode).toBe('IDLE');
    await r.advance(150);
    expect(r.store.get(1)?.statusFlags.FAILSAFE).toBe(true);
    await r.arb.setMode(1, 'IDLE'); // fresh MODE <id> IDLE clears the latch
    await r.arb.setMode(1, 'PID');
    expect(r.mock.getNode(1)?.latched).toBe(false);
    expect(r.mock.getNode(1)?.mode).toBe('PID');
    await r.advance(150);
    expect(r.store.get(1)?.statusFlags.FAILSAFE).toBe(false);
  });

  it('blocks CAL until STOP clears the latch', async () => {
    const r = await rig();
    await r.advance(150);
    r.mock.injectFailsafe(2);
    r.arb.armMotion();

    const bad = track(r.arb.calEnter(2, 'A'));
    await r.advance(100);
    expect(bad.value).toMatchObject({ ok: false, status: 'ERR_BAD_STATE' });
    const stop = track(r.arb.emergencyStop(2));
    await r.advance(60);
    expect(stop.value?.confirmed).toBe(true);
    expect(r.mock.getNode(2)?.latched).toBe(false);
    r.arb.armMotion(); // the confirmed STOP disarmed the host

    const good = track(r.arb.calEnter(2, 'A'));
    await r.advance(100);
    expect(good.value).toMatchObject({ ok: true, status: 'CAL_OK' });
  });

  it('does not let CAL EXIT clear the latch', async () => {
    const r = await rig();
    r.mock.injectFailsafe(1);
    const x = track(r.arb.calExit(1));
    await r.advance(10);
    expect(x.value?.ok).toBe(true);
    expect(r.mock.getNode(1)?.latched).toBe(true);
  });

  it('a stalled axis halts PID drive and is reported via flags; CLRSTALL clears it', async () => {
    const r = await rig();
    r.arb.armMotion();
    await r.arb.setMode(1, 'PID');
    r.arb.pos(1, 0, 90, 90);
    r.mock.injectStall(1, 'A');
    await r.advance(1000);
    const n = r.mock.getNode(1);
    expect(n?.pos[0]).toBe(0);
    expect(n?.pos[1]).toBeGreaterThan(50);
    expect(r.store.get(1)?.statusFlags.STALL_A).toBe(true);
    const c = track(r.arb.clrstall(1, 'A'));
    await r.advance(100);
    expect(c.value?.result).toBe('ACK');
    expect(r.mock.getNode(1)?.stall[0]).toBe(false);
  });

  it('STOP preemption clears a pending non-STOP tune on the hub', async () => {
    const r = await rig();
    await r.advance(150);
    r.mock.dropNextTuneAck(1, 'PID');
    void r.arb.pid(1, 'A', 1, 2, 3);
    await r.advance(100);
    const stop = track(r.arb.emergencyStop(1));
    await r.advance(60);
    expect(stop.value?.confirmed).toBe(true);
    expect(r.mock.getNode(1)?.inFlight).toBeNull();
    expect(r.lines.some((l) => /^@TUNE id=1 cmd=STOP txn=\d+ result=ACK$/.test(l))).toBe(true);
  });
});

describe('admin command guard', () => {
  it('has no structured API for WIFI / OTA / CH / SETWIFI / SETID / SETCH', async () => {
    const r = await rig();
    const api = r.arb as unknown as Record<string, unknown>;
    for (const name of ['wifi', 'ota', 'ch', 'setwifi', 'setid', 'setch', 'setWifi', 'setId', 'setCh']) {
      expect(api[name]).toBeUndefined();
    }
  });

  it.each(['WIFI ssid pass', 'ota 1', 'CH 6', 'SETWIFI ssid', 'setid 2', 'SETCH 3', '  wifi x y'])(
    'sendRaw refuses %s and nothing reaches the transport',
    async (line) => {
      const r = await rig();
      const before = r.mock.hostLines.length;
      expect(() => r.arb.sendRaw(line)).toThrow(/admin/i);
      expect(r.mock.hostLines).toHaveLength(before);
    },
  );

  it('sendRaw forces safety-relevant verbs through structured APIs, blocks SCAN/REBOOT and allows STATUS/HELP', async () => {
    const r = await rig();
    for (const line of ['POS 1 0 0 0', 'RAW 1 0 0', 'MODE 1 PID', 'STOP', 'CAL EXIT 1', 'SAVE 1', 'sgzero 1 0']) {
      expect(() => r.arb.sendRaw(line)).toThrow(/structured/i);
    }
    for (const line of ['scan', 'REBOOT 1']) {
      expect(() => r.arb.sendRaw(line)).toThrow(/admin/i);
    }
    for (const line of ['STATUS', 'HELP']) {
      await expect(r.arb.sendRaw(line)).resolves.toBeUndefined();
    }
    expect(r.mock.hostLines.slice(-2)).toEqual(['STATUS', 'HELP']);
    expect(r.mock.hostLines.filter((l) => /scan|reboot/i.test(l))).toEqual([]);
  });
});

describe('remediation: queue unlinking and stale-reply correlation', () => {
  it('a queued SGZERO cancelled behind an in-flight tune is never transmitted and the queue keeps working', async () => {
    const { t, arb } = await silentRig();
    const blocker = track(arb.pwm(1, 'A', 1, 2)); // occupies the node-1 slot
    const sg = track(arb.sgzeroAndSave(1, 5)); // SGZERO queues behind it
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO'))).toEqual([]);
    await arb.setTargetNode(1);
    await arb.setTargetNode(2); // target change cancels the sequence while SGZERO is still queued
    await vi.advanceTimersByTimeAsync(0);
    expect(sg.value).toMatchObject({ outcome: 'CANCELLED', persisted: false });
    t.emit('@TUNE id=1 cmd=PWM txn=1 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(blocker.value?.result).toBe('ACK');
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO') || l.startsWith('SAVE'))).toEqual([]);
    const next = track(arb.clrstall(1, 'A'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines).toContain('CLRSTALL 1 A'); // the slot is not wedged
    t.emit('@TUNE id=1 cmd=CLRSTALL txn=2 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(next.value?.result).toBe('ACK');
  });

  it('a queued SGZERO that times out never wedges the slot', async () => {
    const { t, arb } = await silentRig();
    void arb.pwm(1, 'A', 1, 2);
    const sg = track(arb.sgzeroAndSave(1, 5));
    await vi.advanceTimersByTimeAsync(2010); // the blocker's host timeout frees the slot first
    expect(t.sentLines).toContain('SGZERO 1 5');
    await vi.advanceTimersByTimeAsync(4100);
    expect(sg.value).toMatchObject({ outcome: 'SGZERO_TIMEOUT' });
    const next = track(arb.clrstall(1, 'B'));
    await vi.advanceTimersByTimeAsync(0);
    expect(next.done).toBe(false);
    expect(t.sentLines).toContain('CLRSTALL 1 B');
  });

  it('draining: the abandoned SGZERO reply cannot advance a replacement sequence to SAVE', async () => {
    const { t, arb } = await silentRig();
    await arb.setTargetNode(1);
    const old = track(arb.sgzeroAndSave(1, 5));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines).toContain('SGZERO 1 5');
    await arb.setTargetNode(2); // abandon the in-flight SGZERO without a STOP
    await vi.advanceTimersByTimeAsync(0);
    expect(old.value?.outcome).toBe('CANCELLED');
    await arb.setTargetNode(1);
    const fresh = track(arb.sgzeroAndSave(1, 6));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO'))).toEqual(['SGZERO 1 5']); // held back while draining
    t.emit('@TUNE id=1 cmd=SGZERO txn=1 result=ACK'); // the reply to the ABANDONED command
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines.filter((l) => l.startsWith('SAVE'))).toEqual([]); // did not advance to SAVE
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO'))).toEqual(['SGZERO 1 5', 'SGZERO 1 6']);
    t.emit('@TUNE id=1 cmd=SGZERO txn=2 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines).toContain('SAVE 1');
    t.emit('@TUNE id=1 cmd=SAVE txn=3 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.value).toMatchObject({ outcome: 'SAVED', persisted: true });
  });

  it('draining releases after the host deadline if the abandoned reply never arrives', async () => {
    const { t, arb } = await silentRig();
    await arb.setTargetNode(1);
    void arb.sgzeroAndSave(1, 5);
    await vi.advanceTimersByTimeAsync(0);
    await arb.setTargetNode(2);
    await arb.setTargetNode(1);
    void arb.sgzeroAndSave(1, 6);
    await vi.advanceTimersByTimeAsync(1900);
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO'))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO'))).toHaveLength(2);
  });

  it('single-node emergencyStop(1) leaves node 2 in-flight tune intact', async () => {
    const { t, arb } = await silentRig();
    const n1 = track(arb.pwm(1, 'A', 1, 2));
    const n2 = track(arb.pwm(2, 'A', 3, 4));
    void arb.emergencyStop(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(n1.value?.result).toBe('PURGED');
    expect(n2.done).toBe(false);
    t.emit('@TUNE id=2 cmd=PWM txn=5 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(n2.value).toMatchObject({ result: 'ACK', confirmed: true });
  });

  it('after a STOP reply, a late ACK for the purged tune is swallowed only until the reply, then TIMEOUT-only', async () => {
    const { t, arb } = await silentRig();
    void arb.pwm(1, 'A', 1, 2);
    const stop = track(arb.emergencyStop(1));
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(stop.value?.confirmed).toBe(true);
    const fresh = track(arb.pwm(1, 'A', 3, 4));
    t.emit('@TUNE id=1 cmd=PWM txn=2 result=ACK'); // legitimate reply to the NEW tune
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.value).toMatchObject({ result: 'ACK', confirmed: true });
  });
});

describe('remediation: jog retarget race, listeners and STOP correlation', () => {
  const nonzeroJogs = (lines: string[]): string[] =>
    lines.filter((l) => l.startsWith('CAL JOG') && !l.endsWith(' 0'));

  async function retargetRig(): Promise<{ t: SilentTransport; arb: CommandArbiter; start: Promise<void> }> {
    const { t, arb } = await silentRig();
    arb.armMotion();
    await arb.startJog(1, 'A', 100);
    let release!: () => void;
    t.gate = new Promise<void>((r) => {
      release = r;
    }); // the release frame for the old jog stalls
    const start = arb.startJog(2, 'A', 100); // retarget: suspends on the release write
    await vi.advanceTimersByTimeAsync(0);
    (t as unknown as { release: () => void }).release = release;
    return { t, arb, start };
  }

  it.each([
    ['emergencyStop()', (arb: CommandArbiter) => void arb.emergencyStop()],
    ['disarmMotion()', (arb: CommandArbiter) => void arb.disarmMotion()],
    ['stopJog()', (arb: CommandArbiter) => void arb.stopJog()],
  ])('%s during a retargeting startJog() leaves no new nonzero CAL JOG frames', async (_n, interrupt) => {
    const { t, arb, start } = await retargetRig();
    const before = nonzeroJogs(t.sentLines).length;
    interrupt(arb);
    (t as unknown as { release: () => void }).release();
    await start.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    expect(nonzeroJogs(t.sentLines).length).toBe(before);
    expect(arb.isJogActive()).toBe(false);
  });

  it('a retarget that is not interrupted still starts the new jog', async () => {
    const { t, arb, start } = await retargetRig();
    (t as unknown as { release: () => void }).release();
    await start;
    expect(arb.isJogActive()).toBe(true);
    expect(t.sentLines).toContain('CAL JOG 2 A 100');
  });

  it('a throwing onArmStateChange listener does not prevent emergencyStop() from sending STOP', async () => {
    const { t, arb } = await silentRig();
    arb.armMotion();
    let calls = 0;
    arb.onArmStateChange(() => {
      calls++;
      throw new Error('listener boom');
    });
    const stop = track(arb.emergencyStop());
    expect(t.sentLines.at(-1)).toBe('STOP');
    expect(calls).toBeGreaterThan(0);
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    t.emit('@TUNE id=2 cmd=STOP txn=2 result=ACK');
    t.emit('@TUNE id=3 cmd=STOP txn=3 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(stop.value?.confirmed).toBe(true);
  });

  it('a throwing onError listener does not break a disconnect reset', async () => {
    const { arb } = await silentRig();
    arb.onError(() => {
      throw new Error('err listener boom');
    });
    arb.armMotion();
    await expect(arb.disconnect()).resolves.toBeUndefined();
    expect(arb.getArmState()).toBe('DISARMED');
  });

  it('overlapping emergencyStop(1) calls need distinct STOP replies; armMotion() is BUSY meanwhile', async () => {
    const { t, arb } = await silentRig();
    const a = track(arb.emergencyStop(1));
    const b = track(arb.emergencyStop(1));
    expect(() => arb.armMotion()).toThrow(/pending/);
    try {
      arb.armMotion();
    } catch (e) {
      expect((e as ArbiterError).code).toBe('BUSY');
    }
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.value?.confirmed).toBe(true);
    expect(b.done).toBe(false); // the first reply must not also confirm the second STOP
    expect(() => arb.armMotion()).toThrow(/pending/);
    t.emit('@TUNE id=1 cmd=STOP txn=2 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(b.value?.confirmed).toBe(true);
    expect(() => arb.armMotion()).not.toThrow();
  });

  it('a late reply to a STOP that timed out is not given to a newer STOP', async () => {
    const { t, arb } = await silentRig();
    const a = track(arb.emergencyStop(1));
    await vi.advanceTimersByTimeAsync(2100);
    expect(a.value).toMatchObject({ confirmed: false, outcome: 'TIMEOUT' });
    const b = track(arb.emergencyStop(1));
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK'); // late reply to the first STOP
    await vi.advanceTimersByTimeAsync(0);
    expect(b.done).toBe(false);
    t.emit('@TUNE id=1 cmd=STOP txn=2 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(b.value?.confirmed).toBe(true);
  });

  it('a REJECTED reply from any node keeps STOP ALL unconfirmed', async () => {
    const { t, arb } = await silentRig();
    const s = track(arb.emergencyStop());
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    t.emit('@TUNE id=2 cmd=STOP txn=2 result=REJECTED');
    t.emit('@TUNE id=3 cmd=STOP txn=3 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(s.value).toMatchObject({ confirmed: false, outcome: 'REJECTED' });
  });
});

describe('remediation: CAL correlation, validation and store reset', () => {
  const calLine = (axis: string, cmd: string, point: number, status = 'CAL_OK', code = 0): string =>
    `@CAL id=1 axis=${axis} cmd=${cmd} status=${status} code=${code} mask=3 point=${point} plane=0 bx=0 by=0 bz=0 deg=0`;

  it('ignores a wrong-axis @CAL reply and accepts the matching axis', async () => {
    const { t, arb } = await silentRig();
    arb.armMotion();

    const e = track(arb.calEnter(1, 'B'));
    t.emit(calLine('A', 'ENTER', 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(e.done).toBe(false);
    t.emit(calLine('B', 'ENTER', 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(e.value).toMatchObject({ ok: true, status: 'CAL_OK' });
  });

  it('ignores a wrong-slot CAP CAL_OK but still surfaces a CAP error status', async () => {
    const { t, arb } = await silentRig();
    arb.armMotion();

    const cap = track(arb.calCap(1, 'A', 30)); // slot 1
    t.emit(calLine('A', 'CAP', 0)); // late reply for slot 0
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.done).toBe(false);
    t.emit(calLine('A', 'CAP', 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(cap.value).toMatchObject({ ok: true, status: 'CAL_OK' });
    const cap2 = track(arb.calCap(1, 'A', 90));
    t.emit(calLine('A', 'CAP', 0, 'ERR_NOT_STOPPED', 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(cap2.value).toMatchObject({ ok: false, status: 'ERR_NOT_STOPPED' });
  });

  it('STREAM frames never resolve a pending request', async () => {
    const { t, arb } = await silentRig();
    arb.armMotion();

    const e = track(arb.calEnter(1, 'A'));
    t.emit(calLine('A', 'STREAM', 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(e.done).toBe(false);
  });

  it('setMode(1, IDLE) does not cancel node 2 jog; setMode(2, IDLE) does', async () => {
    const { arb } = await silentRig();
    arb.armMotion();
    await arb.startJog(2, 'A', 100);
    await arb.setMode(1, 'IDLE');
    expect(arb.isJogActive()).toBe(true);
    await arb.setMode(2, 'IDLE');
    expect(arb.isJogActive()).toBe(false);
  });

  it('rejects float32-overflowing sg90 and lim/pwm values that collapse after wire rounding', async () => {
    const { arb } = await silentRig();
    arb.armMotion();
    expect(() => arb.pos(1, 1e100, 0, 0)).toThrow(ArbiterError);
    expect(() => arb.pos(1, -1e39, 0, 0)).toThrow(ArbiterError);
    expect(() => arb.pos(1, 1e30, 0, 0)).toThrow(ArbiterError); // finite float32, but outside the SG90 range
    expect(() => arb.pos(1, 90, 0, 0)).not.toThrow();
    expect(() => arb.lim(1, 'A', 10, 10.00001)).toThrow(ArbiterError);
    expect(() => arb.lim(1, 'A', 10, 10.0001)).not.toThrow();
    expect(() => arb.pwm(1, 'A', 5, 4.99999)).toThrow(ArbiterError);
    expect(() => arb.pwm(1, 'B', 5, 5)).not.toThrow();
  });

  it('markAllOffline() and online=0 telemetry reset dtMs so the next online frame reports null', () => {
    const store = new NodeStore();
    const frame = (online: number): ReturnType<typeof parseLine> =>
      parseLine(
        `@TELEM id=1 online=${online} proto=1 fw=v1.1.3 mode=IDLE cmd=IDLE flags=0x000F sg90=0 mcp=0 pip=0 ` +
          'pwma=0 pwmb=0 txn=0 rssi=-60 per=0.0 age=20',
      );
    store.ingest(frame(1), 1000);
    store.ingest(frame(1), 1100);
    expect(store.get(1)?.dtMs).toBe(100);
    store.markAllOffline();
    expect(store.get(1)).toMatchObject({ online: false, dtMs: null, lastTelemMs: null });
    expect(store.get(1)?.mcp).toBe(0); // last-known values are retained
    store.ingest(frame(1), 90000);
    expect(store.get(1)?.dtMs).toBeNull();
    store.ingest(frame(1), 90100);
    expect(store.get(1)?.dtMs).toBe(100);
    store.ingest(frame(0), 90200);
    expect(store.get(1)).toMatchObject({ online: false, dtMs: null, lastTelemMs: null });
    store.ingest(frame(1), 99999);
    expect(store.get(1)?.dtMs).toBeNull();
  });
});

describe('remediation: mock hub contract alignment', () => {
  it('converges when POS is sent before MODE 1 PID (the setpoint is preserved)', async () => {
    const r = await rig();
    r.arb.armMotion();
    r.arb.pos(1, 20, 80, 50);
    await r.advance(100); // POS reaches the hub while the node is still IDLE
    await r.arb.setMode(1, 'PID');
    await r.advance(2000);
    const n = r.mock.getNode(1);
    expect(n?.pos[0]).toBeGreaterThan(75);
    expect(n?.pos[1]).toBeGreaterThan(45);
    expect(n?.sg90).toBeGreaterThan(18);
  });

  it('does not slew sg90 while IDLE', async () => {
    const r = await rig();
    r.arb.armMotion();
    r.arb.pos(1, 40, 0, 0);
    await r.advance(1000);
    expect(r.mock.getNode(1)?.sg90).toBe(0);
  });

  it('rejects CAL CAP while the axis is moving (ERR_NOT_STOPPED)', async () => {
    const r = await rig();
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.arb.startJog(1, 'A', 300);
    await r.advance(20);
    const cap = track(r.arb.calCap(1, 'A', 0));
    await r.advance(20);
    expect(cap.value).toMatchObject({ ok: false, status: 'ERR_NOT_STOPPED' });
    expect(r.mock.getNode(1)?.calMask).toBe(0);
  });

  it('accepts CAL CAP when stopped and only sets the mask after the capture completes', async () => {
    const r = await rig();
    r.arb.armMotion();

    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    const cap = track(r.arb.calCap(1, 'A', 30));
    await r.advance(20);
    expect(r.mock.getNode(1)?.calMask).toBe(0); // not captured yet
    await r.advance(100);
    expect(cap.value).toMatchObject({ ok: true, status: 'CAL_OK' });
    expect(r.mock.getNode(1)?.calMask).toBe(2);
  });

  it('CAL EXIT cancels a pending CAP and a pending NUDGE (no late CAL_OK)', async () => {
    const r = await rig();
    r.arb.armMotion();

    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    void r.arb.calCap(1, 'A', 30);
    await r.advance(20);
    const exit = track(r.arb.calExit(1));
    await r.advance(300);
    expect(exit.value?.ok).toBe(true);
    expect(r.mock.getNode(1)?.calMask).toBe(0);
    expect(r.lines.filter((l) => /cmd=CAP status=CAL_OK/.test(l))).toEqual([]);

    const r2 = await rig();
    r2.arb.armMotion();
    void r2.arb.calEnter(1, 'A');
    await r2.advance(100);
    void r2.arb.calNudge(1, 'A', 200, 100);
    await r2.advance(20);
    void r2.arb.calExit(1);
    await r2.advance(300);
    expect(r2.lines.filter((l) => /cmd=NUDGE status=CAL_OK/.test(l))).toEqual([]);
    expect(r2.mock.getNode(1)?.calBusy).toBe(false);
  });

  it('STOP cancels a pending CAL SAVE', async () => {
    const r = await rig();
    await r.advance(150);
    r.arb.armMotion();

    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    void r.arb.calSave(1, 'A');
    await r.advance(20);
    void r.arb.emergencyStop(1);
    await r.advance(400);
    expect(r.lines.filter((l) => /cmd=SAVE status=(CAL_OK|ERR_INCOMPLETE)/.test(l))).toEqual([]);
  });

  it('the 150 ms jog deadman halts the node when stream packets cease without a zero release', async () => {
    const r = await rig();
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.mock.sendLine('CAL JOG 1 A 300'); // one frame, then silence
    await r.advance(100);
    expect(r.mock.getNode(1)?.jogPwm).toBe(300);
    await r.advance(100); // past the 150 ms deadman
    expect(r.mock.getNode(1)?.jogPwm).toBe(0);
    const pos = r.mock.getNode(1)?.pos[0] ?? 0;
    await r.advance(300);
    expect(r.mock.getNode(1)?.pos[0]).toBe(pos);
  });

  it('a second NUDGE while one is in progress is refused with ERR_NOT_STOPPED', async () => {
    const r = await rig();
    r.arb.armMotion();

    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.mock.sendLine('CAL NUDGE 1 A 200 100');
    await r.mock.sendLine('CAL NUDGE 1 A 200 100');
    expect(r.lines.some((l) => /cmd=NUDGE status=ERR_NOT_STOPPED code=1 /.test(l))).toBe(true);
  });
});


describe('second audit: stale replies, STOP waiters and event order', () => {
  it('a replacement sgzeroAndSave pumped after drain expiry completes SAVED on its own ACKs', async () => {
    const { t, arb } = await silentRig();
    await arb.setTargetNode(1);
    void arb.sgzeroAndSave(1, 5);
    await vi.advanceTimersByTimeAsync(0);
    await arb.setTargetNode(2); // abandon the in-flight SGZERO without STOP -> slot drains
    await arb.setTargetNode(1);
    const fresh = track(arb.sgzeroAndSave(1, 6));
    await vi.advanceTimersByTimeAsync(2100); // drain deadline passes; the replacement SGZERO is pumped
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO'))).toEqual(['SGZERO 1 5', 'SGZERO 1 6']);
    t.emit('@TUNE id=1 cmd=SGZERO txn=2 result=ACK'); // must NOT be swallowed as stale
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines).toContain('SAVE 1');
    t.emit('@TUNE id=1 cmd=SAVE txn=3 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.value).toMatchObject({ outcome: 'SAVED', persisted: true });
  });

  it('retrying a tune immediately after a host TIMEOUT succeeds on the retry ACK', async () => {
    const { t, arb } = await silentRig();
    const first = track(arb.pwm(1, 'A', 1, 2));
    await vi.advanceTimersByTimeAsync(2010);
    expect(first.value).toMatchObject({ result: 'TIMEOUT', source: 'host' });
    const retry = track(arb.pwm(1, 'A', 1, 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines.filter((l) => l.startsWith('PWM 1'))).toHaveLength(2);
    t.emit('@TUNE id=1 cmd=PWM txn=7 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(retry.value).toMatchObject({ result: 'ACK', confirmed: true });
  });

  it('an SG stage timeout does not swallow the replacement sequence ACK', async () => {
    const { t, arb } = await silentRig();
    const old = track(arb.sgzeroAndSave(1, 5));
    await vi.advanceTimersByTimeAsync(4010);
    expect(old.value?.outcome).toBe('SGZERO_TIMEOUT');
    const fresh = track(arb.sgzeroAndSave(1, 6));
    // The timed-out SGZERO was already written, so its slot drains until the host deadline: the replacement SGZERO is
    // pumped only afterwards and a late ACK of the first attempt can no longer be mistaken for the replacement's ACK.
    await vi.advanceTimersByTimeAsync(2100);
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO'))).toEqual(['SGZERO 1 5', 'SGZERO 1 6']);
    t.emit('@TUNE id=1 cmd=SGZERO txn=9 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sentLines).toContain('SAVE 1');
    t.emit('@TUNE id=1 cmd=SAVE txn=10 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.value?.outcome).toBe('SAVED');
  });

  it('an unsettled STOP ALL with no online nodes does not steal the reply of a later targeted STOP', async () => {
    const { t, arb } = await silentRig([]);
    const all = track(arb.emergencyStop()); // expected = [] -> stays unsettled for 2000 ms
    const one = track(arb.emergencyStop(1));
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    expect(one.value).toMatchObject({ confirmed: true, outcome: 'ACK', expected: [1] });
    expect(all.done).toBe(false);
    await vi.advanceTimersByTimeAsync(2100);
    expect(all.value).toMatchObject({ confirmed: false, outcome: 'NO_ONLINE_NODES' });
  });

  it('emergencyStop(ALL) inside a store subscriber on the first telemetry of node 3 includes node 3', async () => {
    const t = new SilentTransport();
    const store = new NodeStore(() => Date.now());
    const arb = new CommandArbiter(t, { store });
    await arb.connect();
    t.emit(telemLine(1));
    t.emit(telemLine(2));
    let stop: ReturnType<typeof track<Awaited<ReturnType<CommandArbiter['emergencyStop']>>>> | null = null;
    store.subscribe((n) => {
      if (n.id === 3 && !stop) stop = track(arb.emergencyStop());
    });
    t.emit(telemLine(3));
    await vi.advanceTimersByTimeAsync(0);
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    t.emit('@TUNE id=2 cmd=STOP txn=2 result=ACK');
    t.emit('@TUNE id=3 cmd=STOP txn=3 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    const s = stop as unknown as { value?: { expected: number[]; confirmed: boolean } } | null;
    expect(s?.value?.expected).toEqual([1, 2, 3]);
    expect(s?.value?.confirmed).toBe(true);
  });

  it('a store subscriber sees tune/cal state already applied (arbiter updates first)', async () => {
    const t = new SilentTransport();
    const store = new NodeStore(() => Date.now());
    const arb = new CommandArbiter(t, { store });
    await arb.connect();
    arb.armMotion();

    const e = track(arb.calEnter(1, 'A'));
    let seen: boolean | null = null;
    store.subscribe((n) => {
      if (n.lastCal) seen = e.done;
    });
    t.emit('@CAL id=1 axis=A cmd=ENTER status=CAL_OK code=0 mask=0 point=0 plane=0 bx=0 by=0 bz=0 deg=0');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).not.toBeNull();
    expect(e.value?.ok).toBe(true);
  });
});

describe('second audit: P2 re-entrancy and jog destination', () => {
  it('a re-entrant emergencyStop() during flushP2() stops the remaining buffered POS/RAW frames', async () => {
    const r = await rig();
    await r.advance(150);
    r.arb.armMotion();
    let fired = false;
    r.mock.onLine((l) => {
      if (!fired && l.startsWith('POS F1')) {
        fired = true;
        void r.arb.emergencyStop();
      }
    });
    r.arb.pos(1, 0, 10, 10);
    r.arb.pos(2, 0, 20, 20);
    r.arb.raw(3, 5, 5);
    await r.advance(100);
    expect(fired).toBe(true);
    expect(sent(r, 'POS 1')).toHaveLength(1);
    expect(sent(r, 'POS 2')).toEqual([]);
    expect(sent(r, 'RAW')).toEqual([]);
    expect(r.arb.getArmState()).toBe('DISARMED');
  });

  it('under backpressure P2 stays coalesced (one write in flight per key) and disarm evicts unsent frames', async () => {
    const { t, arb } = await silentRig();
    t.kind = 'serial';
    arb.armMotion();
    t.stall = true;
    arb.pos(1, 0, 1, 1);
    await vi.advanceTimersByTimeAsync(100); // POS 1 1 is now held in the transport queue
    for (let i = 2; i <= 6; i++) {
      arb.pos(1, 0, i, i);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(t.heldLines()).toEqual(['POS 1 0 1 1']); // later setpoints were coalesced, not piled up
    await arb.disarmMotion();
    expect(t.heldLines()).toEqual([]); // unsent motion frame evicted on disarm
    t.release();
    expect(t.sentLines.filter((l) => l.startsWith('POS'))).toEqual([]);
  });

  it('setMode(2, IDLE) and calExit(2) cancel a retargeting startJog(2); setMode(3, IDLE) does not', async () => {
    const cases: Array<[string, (arb: CommandArbiter) => void, boolean]> = [
      ['setMode(2,IDLE)', (arb) => void arb.setMode(2, 'IDLE'), false],
      ['calExit(2)', (arb) => void arb.calExit(2), false],
      ['setMode(3,IDLE)', (arb) => void arb.setMode(3, 'IDLE'), true],
    ];
    for (const [name, act, shouldStart] of cases) {
      const { t, arb } = await silentRig();
      arb.armMotion();
      await arb.startJog(1, 'A', 100);
      let release!: () => void;
      t.gate = new Promise<void>((res) => {
        release = res;
      });
      const start = arb.startJog(2, 'A', 100); // retarget, suspended on the release write of jog 1
      await vi.advanceTimersByTimeAsync(0);
      act(arb);
      release();
      await start.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(300);
      expect(t.sentLines.includes('CAL JOG 2 A 100'), name).toBe(shouldStart);
      expect(arb.isJogActive(), name).toBe(shouldStart);
    }
  });
});

describe('second audit: CAL quarantine and serial backpressure', () => {
  const ENTER_OK = '@CAL id=1 axis=A cmd=ENTER status=CAL_OK code=0 mask=0 point=0 plane=0 bx=0 by=0 bz=0 deg=0';

  it('a purged in-flight CAL reply before STOP does not confirm a retry; a post-STOP retry succeeds', async () => {
    const { t, arb } = await silentRig();
    arb.armMotion();
    const old = track(arb.calEnter(1, 'A'));
    void arb.emergencyStop(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(old.value).toMatchObject({ ok: false, status: 'PURGED' });
    t.emit('@TUNE id=1 cmd=STOP txn=1 result=ACK');
    await vi.advanceTimersByTimeAsync(0);
    arb.armMotion();
    const retry = track(arb.calEnter(1, 'A'));
    t.emit(ENTER_OK);
    await vi.advanceTimersByTimeAsync(0);
    expect(retry.value).toMatchObject({ ok: true, status: 'CAL_OK' });

    // CAL EXIT is the only CAL request possible before the node confirms STOP (re-arming is blocked until then).
    const { t: t2, arb: arb2 } = await silentRig();
    const old2 = track(arb2.calExit(1));
    void arb2.emergencyStop(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(old2.value?.status).toBe('PURGED');
    const retry2 = track(arb2.calExit(1)); // issued BEFORE the node confirmed STOP
    t2.emit('@CAL id=1 axis=A cmd=EXIT status=CAL_OK code=0 mask=0 point=0 plane=0 bx=0 by=0 bz=0 deg=0');
    await vi.advanceTimersByTimeAsync(0);
    expect(retry2.done).toBe(false); // the late reply of the purged command is swallowed
  });

  it('a CAL command queued behind a stalled writer that times out never reaches the wire', async () => {
    const { t, arb } = await silentRig();
    t.kind = 'serial';
    arb.armMotion();
    t.stall = true;
    const nudge = track(arb.calNudge(1, 'A', 100, 50));
    await vi.advanceTimersByTimeAsync(810);
    expect(nudge.value).toMatchObject({ ok: false, status: 'TIMEOUT' });
    expect(t.heldLines()).toEqual([]); // evicted from the transport queue
    t.release();
    expect(t.sentLines.filter((l) => l.startsWith('CAL NUDGE'))).toEqual([]);
  });

  it('a CAL reply cannot resolve a request whose frame has not been written yet', async () => {
    const { t, arb } = await silentRig();
    t.kind = 'serial';
    arb.armMotion();

    t.stall = true;
    const e = track(arb.calEnter(1, 'A'));
    t.emit(ENTER_OK);
    await vi.advanceTimersByTimeAsync(0);
    expect(e.done).toBe(false);
    t.release();
    t.emit(ENTER_OK);
    await vi.advanceTimersByTimeAsync(0);
    expect(e.value?.ok).toBe(true);
  });

  it('a cancelled queued SGZERO/SAVE never reaches the serial writer', async () => {
    const { t, arb } = await silentRig();
    t.kind = 'serial';
    await arb.setTargetNode(1);
    t.stall = true;
    void arb.pwm(1, 'A', 1, 2); // occupies the slot (held in the writer)
    const sg = track(arb.sgzeroAndSave(1, 5)); // SGZERO queued behind it in the arbiter
    await arb.setTargetNode(2); // cancels the sequence
    await vi.advanceTimersByTimeAsync(0);
    expect(sg.value?.outcome).toBe('CANCELLED');
    t.release();
    expect(t.sentLines.filter((l) => l.startsWith('SGZERO') || l.startsWith('SAVE'))).toEqual([]);
  });

  it('armMotion() stays BUSY while a STOP write is stalled past the host window, and after a write error', async () => {
    const { t, arb } = await silentRig();
    t.kind = 'serial';
    t.stall = true;
    const stop = track(arb.emergencyStop());
    await vi.advanceTimersByTimeAsync(2100);
    expect(stop.value).toMatchObject({ confirmed: false, outcome: 'TIMEOUT' });
    expect(() => arb.armMotion()).toThrow(/pending/); // STOP still not on the wire
    t.release();
    await vi.advanceTimersByTimeAsync(0);
    // The STOP is on the wire now, but it was never confirmed: motion stays blocked until a confirmed STOP covers it.
    expect(() => arb.armMotion()).toThrow(/pending/);
    const confirm = track(arb.emergencyStop());
    for (let round = 0; round < 2; round++) {
      // round 0 answers the quarantined first STOP, round 1 answers the confirming one
      for (const id of [1, 2, 3]) t.emit(`@TUNE id=${id} cmd=STOP txn=${id + round * 3} result=ACK`);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(confirm.value).toMatchObject({ confirmed: true, outcome: 'ACK' });
    expect(() => arb.armMotion()).not.toThrow();

    const { t: t2, arb: arb2 } = await silentRig();
    t2.failNext = new Error('port closed');
    const bad = track(arb2.emergencyStop());
    await vi.advanceTimersByTimeAsync(0);
    expect(bad.value).toMatchObject({ confirmed: false, outcome: 'WRITE_ERROR' });
    expect(() => arb2.armMotion()).toThrow(/pending/); // the hub may not have been stopped
  });
});

describe('second audit: mock hub CAL re-entry and PID limits', () => {
  it('CAL ENTER re-entry during an active NUDGE clears calBusy so later CAP works', async () => {
    const r = await rig();
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.mock.sendLine('CAL NUDGE 1 A 200 100'); // calBusy = true
    expect(r.mock.getNode(1)?.calBusy).toBe(true);
    await r.mock.sendLine('CAL ENTER 1 A'); // re-entry bumps the token and cancels the NUDGE completion
    expect(r.mock.getNode(1)?.calBusy).toBe(false);
    await r.advance(200);
    expect(r.mock.getNode(1)?.calBusy).toBe(false);
    const cap = track(r.arb.calCap(1, 'A', 30));
    await r.advance(150);
    expect(cap.value).toMatchObject({ ok: true, status: 'CAL_OK' });
  });

  it('CAL ENTER re-entry during a CAP or SAVE also clears calBusy', async () => {
    for (const sub of ['CAP 1 A 30', 'SAVE 1 A']) {
      const r = await rig();
      r.arb.armMotion();

      void r.arb.calEnter(1, 'A');
      await r.advance(100);
      await r.mock.sendLine('CAL ' + sub);
      expect(r.mock.getNode(1)?.calBusy, sub).toBe(true);
      await r.mock.sendLine('CAL ENTER 1 A');
      expect(r.mock.getNode(1)?.calBusy, sub).toBe(false);
    }
  });

  it('a cross-axis CAL JOG clears the previous axis drive', async () => {
    const r = await rig();
    r.arb.armMotion();
    void r.arb.calEnter(1, 'A');
    await r.advance(100);
    await r.mock.sendLine('CAL JOG 1 A 300');
    await r.advance(20);
    expect(r.mock.getNode(1)?.pwm[0]).toBe(300);
    await r.mock.sendLine('CAL JOG 1 B 200');
    expect(r.mock.getNode(1)?.pwm[0]).toBe(0);
    await r.advance(20);
    expect(r.mock.getNode(1)?.pwm[0]).toBe(0);
    expect(r.mock.getNode(1)?.pwm[1]).toBe(200);
    await r.mock.sendLine('CAL JOG 1 B 0');
    await r.advance(20);
    const cap = track(r.arb.calCap(1, 'A', 0)); // axisMoving must not be wedged by the stale A drive
    await r.advance(150);
    expect(cap.value).toMatchObject({ ok: true, status: 'CAL_OK' });
  });

  it('max_pwm = 0 produces zero PID motion and zero reported PWM', async () => {
    const r = await rig();
    r.arb.armMotion();
    await r.arb.setMode(1, 'PID');
    r.arb.pos(1, 0, 90, 90, 0);
    await r.advance(1000);
    const n = r.mock.getNode(1);
    expect(n?.pos).toEqual([0, 0]);
    expect(n?.pwm).toEqual([0, 0]);
  });

  it('a reduced max_pwm slows convergence proportionally', async () => {
    const fast = await rig();
    const slow = await rig();
    for (const [r, pwm] of [[fast, 1000], [slow, 250]] as const) {
      r.arb.armMotion();
      await r.arb.setMode(1, 'PID');
      r.arb.pos(1, 0, 90, 90, pwm);
      await r.advance(300);
    }
    expect(slow.mock.getNode(1)?.pos[0] ?? 0).toBeLessThan((fast.mock.getNode(1)?.pos[0] ?? 0) / 2);
  });

  it('PID clamps the target to LIM and reports no outward drive at the endpoint', async () => {
    const r = await rig();
    await r.advance(150);
    const lim = track(r.arb.lim(1, 'A', 10, 60));
    await r.advance(100);
    expect(lim.value?.result).toBe('ACK');
    r.arb.armMotion();
    await r.arb.setMode(1, 'PID');
    r.arb.pos(1, 0, 90, 0); // above lim_max: the node clamps to 60
    await r.advance(3000);
    const n = r.mock.getNode(1);
    expect(n?.pos[0]).toBeGreaterThan(55);
    expect(n?.pos[0]).toBeLessThanOrEqual(60);
    expect(n?.pwm[0]).toBe(0); // at the upper limit: outward drive zeroed
    r.arb.pos(1, 0, 0, 0); // target below lim_min: clamped to 10
    await r.advance(3000);
    expect(r.mock.getNode(1)?.pos[0]).toBeGreaterThanOrEqual(10);
    expect(r.mock.getNode(1)?.pos[0]).toBeLessThan(12);
    expect(r.mock.getNode(1)?.pwm[0]).toBe(0);
  });

  it('pwm() allows equality after wire rounding and rejects min > max; lim() needs a strict gap', async () => {
    const { arb } = await silentRig();
    expect(() => arb.pwm(1, 'B', 5, 5.00001)).not.toThrow();
    expect(() => arb.pwm(1, 'B', 5, 5)).not.toThrow();
    expect(() => arb.pwm(1, 'B', 5.0001, 5)).toThrow(ArbiterError);
    expect(() => arb.lim(1, 'B', 10, 10.00001)).toThrow(ArbiterError);
    expect(() => arb.lim(1, 'B', 10, 10.0001)).not.toThrow();
  });
});

