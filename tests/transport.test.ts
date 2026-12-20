import { describe, expect, it, vi } from 'vitest';
import { LineSplitter, MAX_INCOMING_LINE_CHARS, validateOutgoingLine } from '../src/transport/types';
import { WebSerialTransport } from '../src/transport/webSerial';

describe('validateOutgoingLine', () => {
  it('accepts normal lines, tabs, and exactly 127 bytes', () => {
    expect(validateOutgoingLine('STOP').ok).toBe(true);
    expect(validateOutgoingLine('POS\t1 0 0 0').ok).toBe(true);
    expect(validateOutgoingLine('A'.repeat(127)).ok).toBe(true);
  });

  it('rejects 128 bytes and counts UTF-8 bytes, not characters', () => {
    expect(validateOutgoingLine('A'.repeat(128)).ok).toBe(false);
    expect(validateOutgoingLine('\u00e9'.repeat(64)).ok).toBe(false); // 64 chars = 128 bytes
    expect(validateOutgoingLine('\u00e9'.repeat(63)).ok).toBe(true); // 126 bytes
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['embedded LF', 'STOP\nSTOP'],
    ['embedded CR', 'STOP\rSTOP'],
    ['trailing CRLF', 'STOP\r\n'],
    ['NUL', 'ST\u0000OP'],
    ['control char', 'ST\u0007OP'],
    ['DEL', 'ST\u007fOP'],
  ])('rejects %s', (_n, line) => {
    const v = validateOutgoingLine(line);
    expect(v.ok).toBe(false);
    expect(v.reason).toBeTruthy();
  });
});

describe('LineSplitter', () => {
  it('splits on CR, LF and CRLF', () => {
    const s = new LineSplitter();
    expect(s.push('a\nb\rc\r\nd\n')).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps partial frames across chunks', () => {
    const s = new LineSplitter();
    expect(s.push('@TELEM id=1 on')).toEqual([]);
    expect(s.push('line=1\r')).toEqual(['@TELEM id=1 online=1']);
    expect(s.push('\nnext')).toEqual([]); // LF of a CRLF split across chunks is swallowed
    expect(s.push('\n')).toEqual(['next']);
  });

  it('drops blank lines', () => {
    expect(new LineSplitter().push('\n\r\n\r')).toEqual([]);
  });

  it('discards an unterminated frame over MAX_INCOMING_LINE_CHARS and resyncs on the next newline', () => {
    const s = new LineSplitter();
    expect(s.push('X'.repeat(MAX_INCOMING_LINE_CHARS + 10))).toEqual([]);
    expect(s.push('more junk without a terminator')).toEqual([]);
    expect(s.push('\nok\n')).toEqual(['ok']); // the oversized frame is dropped, not emitted
  });

  it('keeps memory bounded across many oversized chunks', () => {
    const s = new LineSplitter(64);
    for (let i = 0; i < 100; i++) expect(s.push('Z'.repeat(1000))).toEqual([]);
    expect(s.push('\r\nnext\r\n')).toEqual(['next']);
  });

  it('accepts a frame of exactly the maximum length and rejects one char more', () => {
    const s = new LineSplitter(8);
    expect(s.push('12345678\n')).toEqual(['12345678']);
    expect(s.push('123456789\nok\n')).toEqual(['ok']);
  });

  it('counts UTF-16 code units exactly: a surrogate pair that would exceed the bound is rejected', () => {
    const s = new LineSplitter(4);
    expect(s.push('abc\u{1F600}\nok\n')).toEqual(['ok']); // 3 + 2 units = 5 > 4: frame dropped
    expect(s.push('ab\u{1F600}\n')).toEqual(['ab\u{1F600}']); // 2 + 2 units = 4: accepted
  });

  it('reset() clears an in-progress overflow', () => {
    const s = new LineSplitter(4);
    s.push('toolong');
    s.reset();
    expect(s.push('ok\n')).toEqual(['ok']);
  });
});

interface FakePort {
  port: SerialPort;
  open: ReturnType<typeof vi.fn>;
  setSignals: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  feed: (s: string | Uint8Array) => void;
  error: (e: Error) => void;
  written: () => string;
  failWrites: () => void;
}

function makeFakePort(setSignalsImpl?: () => Promise<void>): FakePort {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
  });
  const chunks: Uint8Array[] = [];
  let fail = false;
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      if (fail) throw new Error('write boom');
      chunks.push(chunk);
    },
  });
  const open = vi.fn(async () => {});
  const setSignals = vi.fn(setSignalsImpl ?? (async () => {}));
  const close = vi.fn(async () => {});
  const port = { open, setSignals, close, readable, writable } as unknown as SerialPort;
  const enc = new TextEncoder();
  return {
    port, open, setSignals, close,
    feed: (s) => ctrl.enqueue(typeof s === 'string' ? enc.encode(s) : s),
    error: (e) => ctrl.error(e),
    written: () => chunks.map((c) => new TextDecoder().decode(c)).join(''),
    failWrites: () => {
      fail = true;
    },
  };
}

async function connected(fake: FakePort): Promise<{ t: WebSerialTransport; lines: string[] }> {
  const t = new WebSerialTransport({ requestPort: async () => fake.port });
  const lines: string[] = [];
  t.onLine((l) => lines.push(l));
  await t.connect();
  return { t, lines };
}

describe('WebSerialTransport', () => {
  it('opens at 115200 8N1 and asserts DTR / releases RTS', async () => {
    const fake = makeFakePort();
    const { t } = await connected(fake);
    expect(t.kind).toBe('serial');
    expect(t.isConnected()).toBe(true);
    expect(fake.open).toHaveBeenCalledWith({ baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' });
    expect(fake.setSignals).toHaveBeenCalledWith({ dataTerminalReady: true, requestToSend: false });
    await t.disconnect();
  });

  it('still connects when setSignals is unsupported', async () => {
    const fake = makeFakePort(async () => {
      throw new Error('NotSupportedError');
    });
    const { t } = await connected(fake);
    expect(t.isConnected()).toBe(true);
    await t.disconnect();
  });

  it('reassembles UTF-8 and line frames split across chunks', async () => {
    const fake = makeFakePort();
    const { t, lines } = await connected(fake);
    const bytes = new TextEncoder().encode('caf\u00e9 ok\r\nsecond\n');
    fake.feed(bytes.slice(0, 4)); // splits the 2-byte e-acute
    fake.feed(bytes.slice(4, 9));
    fake.feed(bytes.slice(9));
    await vi.waitFor(() => expect(lines).toEqual(['caf\u00e9 ok', 'second']));
    await t.disconnect();
  });

  it('appends LF and validates outgoing lines', async () => {
    const fake = makeFakePort();
    const { t } = await connected(fake);
    await t.sendLine('TELEM ALL');
    expect(fake.written()).toBe('TELEM ALL\n');
    await expect(t.sendLine('')).rejects.toThrow();
    await expect(t.sendLine('A'.repeat(128))).rejects.toThrow();
    await expect(t.sendLine('A\nB')).rejects.toThrow();
    expect(fake.written()).toBe('TELEM ALL\n');
    await t.disconnect();
  });

  it('propagates write failures as rejections', async () => {
    const fake = makeFakePort();
    const { t } = await connected(fake);
    fake.failWrites();
    await expect(t.sendLine('STOP')).rejects.toThrow('write boom');
    await t.disconnect();
  });

  it('rejects sendLine when not connected', async () => {
    const t = new WebSerialTransport({ requestPort: async () => makeFakePort().port });
    await expect(t.sendLine('STOP')).rejects.toThrow(/not connected/i);
  });

  it('handles an abrupt device loss by emitting disconnected', async () => {
    const fake = makeFakePort();
    const { t } = await connected(fake);
    const states: boolean[] = [];
    t.onStateChange((c) => states.push(c));
    fake.error(new Error('device lost'));
    await vi.waitFor(() => expect(t.isConnected()).toBe(false));
    expect(states).toEqual([false]);
    await expect(t.sendLine('STOP')).rejects.toThrow(/not connected/i);
  });

  it('disconnect closes the port once and emits one state change', async () => {
    const fake = makeFakePort();
    const { t } = await connected(fake);
    const states: boolean[] = [];
    t.onStateChange((c) => states.push(c));
    await t.disconnect();
    await t.disconnect();
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(states).toEqual([false]);
  });

  it('fails cleanly when navigator.serial is unavailable (Node)', async () => {
    const t = new WebSerialTransport();
    await expect(t.connect()).rejects.toThrow(/not available/i);
    expect(t.isConnected()).toBe(false);
  });
});

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

describe('WebSerialTransport sessions and write preemption', () => {
  it('deduplicates concurrent connect() calls', async () => {
    const fake = makeFakePort();
    const requestPort = vi.fn(async () => fake.port);
    const t = new WebSerialTransport({ requestPort });
    await Promise.all([t.connect(), t.connect(), t.connect()]);
    expect(requestPort).toHaveBeenCalledTimes(1);
    expect(fake.open).toHaveBeenCalledTimes(1);
    expect(t.isConnected()).toBe(true);
    await t.disconnect();
  });

  it('releases the writer lock and closes the port if getReader() throws', async () => {
    const writable = new WritableStream<Uint8Array>({ write() {} });
    const close = vi.fn(async () => {});
    const port = {
      open: vi.fn(async () => {}),
      setSignals: vi.fn(async () => {}),
      close,
      writable,
      readable: {
        getReader: () => {
          throw new Error('reader boom');
        },
      },
    } as unknown as SerialPort;
    const t = new WebSerialTransport({ requestPort: async () => port });
    await expect(t.connect()).rejects.toThrow('reader boom');
    expect(writable.locked).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(t.isConnected()).toBe(false);
  });

  it('aborts an in-progress connect() when disconnect() is called, without opening the port', async () => {
    const fake = makeFakePort();
    const gate = deferred();
    const t = new WebSerialTransport({
      requestPort: async () => {
        await gate.promise;
        return fake.port;
      },
    });
    const c = t.connect();
    const d = t.disconnect();
    gate.release();
    await expect(c).rejects.toThrow(/aborted/i);
    await d;
    expect(fake.open).not.toHaveBeenCalled();
    expect(t.isConnected()).toBe(false);
  });

  it('reports disconnected immediately even if port.close() stalls', async () => {
    const fake = makeFakePort();
    const closeGate = deferred();
    fake.close.mockImplementation(() => closeGate.promise);
    const { t } = await connected(fake);
    const states: boolean[] = [];
    t.onStateChange((c) => states.push(c));
    const d = t.disconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(t.isConnected()).toBe(false);
    expect(states).toEqual([false]);
    closeGate.release();
    await d;
  });

  it('keeps a new session isolated from the previous one', async () => {
    const first = makeFakePort();
    const second = makeFakePort();
    const ports = [first.port, second.port];
    const t = new WebSerialTransport({ requestPort: async () => ports.shift() as SerialPort });
    const lines: string[] = [];
    const states: boolean[] = [];
    t.onLine((l) => lines.push(l));
    t.onStateChange((c) => states.push(c));
    await t.connect();
    first.feed('one\n');
    await vi.waitFor(() => expect(lines).toEqual(['one']));
    await t.disconnect();
    await t.connect();
    second.feed('two\r\n');
    await vi.waitFor(() => expect(lines).toEqual(['one', 'two']));
    expect(states).toEqual([true, false, true]);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();
    expect(t.isConnected()).toBe(true);
    await t.disconnect();
  });

  it('lets STOP preempt queued, unsent motion lines while a write is stalled', async () => {
    const gate = deferred();
    const chunks: string[] = [];
    let first = true;
    const writable = new WritableStream<Uint8Array>({
      async write(chunk) {
        if (first) {
          first = false;
          await gate.promise;
        }
        chunks.push(new TextDecoder().decode(chunk));
      },
    });
    const port = {
      open: vi.fn(async () => {}),
      setSignals: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      writable,
      readable: new ReadableStream<Uint8Array>({ start() {} }),
    } as unknown as SerialPort;
    const t = new WebSerialTransport({ requestPort: async () => port });
    await t.connect();

    const inFlight = t.sendLine('POS 1 0 10 10');
    const queuedA = t.sendLine('POS 2 0 20 20');
    const queuedB = t.sendLine('RAW 1 5 5');
    const rejA = expect(queuedA).rejects.toThrow(/Preempted by STOP/);
    const rejB = expect(queuedB).rejects.toThrow(/Preempted by STOP/);
    const stop = t.sendLine('stop 1');
    await rejA;
    await rejB;
    gate.release();
    await inFlight;
    await stop;
    expect(chunks).toEqual(['POS 1 0 10 10\n', 'stop 1\n']);
    await t.disconnect();
  });

  it('rejects queued writes when the session ends', async () => {
    const gate = deferred();
    const writable = new WritableStream<Uint8Array>({
      async write() {
        await gate.promise;
      },
    });
    const port = {
      open: vi.fn(async () => {}),
      setSignals: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      writable,
      readable: new ReadableStream<Uint8Array>({ start() {} }),
    } as unknown as SerialPort;
    const t = new WebSerialTransport({ requestPort: async () => port });
    await t.connect();
    void t.sendLine('POS 1 0 1 1').catch(() => undefined);
    const queued = t.sendLine('POS 2 0 2 2');
    const rej = expect(queued).rejects.toThrow(/disconnected/i);
    const d = t.disconnect();
    await rej;
    gate.release();
    await d;
  });
});

describe('WebSerialTransport hardening (second audit)', () => {
  function gatedPort(opts: { abortable?: boolean } = {}): {
    port: SerialPort;
    gate: { promise: Promise<void>; release: () => void };
    writerAbort: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    chunks: string[];
    feed: (s: string) => void;
  } {
    const gate = deferred();
    const chunks: string[] = [];
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    let first = true;
    const writable = new WritableStream<Uint8Array>({
      async write(chunk) {
        if (first) {
          first = false;
          await gate.promise;
        }
        chunks.push(new TextDecoder().decode(chunk));
      },
    });
    const close = vi.fn(async () => {});
    const port = {
      open: vi.fn(async () => {}),
      setSignals: vi.fn(async () => {}),
      close,
      readable,
      writable,
    } as unknown as SerialPort;
    const writerAbort = vi.fn();
    if (opts.abortable) {
      const orig = writable.getWriter.bind(writable);
      (writable as unknown as { getWriter: () => unknown }).getWriter = () => {
        const w = orig();
        const origAbort = w.abort.bind(w);
        w.abort = (reason?: unknown) => {
          writerAbort(reason);
          return origAbort(reason);
        };
        return w;
      };
    }
    return { port, gate, writerAbort, close, chunks, feed: (s) => ctrl.enqueue(new TextEncoder().encode(s)) };
  }

  it('disconnect() aborts a stalled writer instead of waiting for it, and the next session still writes', async () => {
    const g = gatedPort({ abortable: true });
    const second = makeFakePort();
    const ports = [g.port, second.port];
    const t = new WebSerialTransport({ requestPort: async () => ports.shift() as SerialPort });
    await t.connect();
    const stalled = t.sendLine('POS 1 0 1 1');
    void stalled.catch(() => undefined);
    await t.disconnect(); // must resolve although the first write never completes
    expect(g.writerAbort).toHaveBeenCalledTimes(1);
    await t.connect();
    await t.sendLine('STOP');
    expect(second.written()).toBe('STOP\n');
    await t.disconnect();
  });

  it('a synchronous connect() inside onStateChange(false) waits for the old port to close', async () => {
    const first = makeFakePort();
    const second = makeFakePort();
    const closeGate = deferred();
    first.close.mockImplementation(() => closeGate.promise);
    const ports = [first.port, second.port];
    const t = new WebSerialTransport({ requestPort: async () => ports.shift() as SerialPort });
    let reconnect: Promise<void> | null = null;
    await t.connect();
    t.onStateChange((c) => {
      if (!c && !reconnect) reconnect = t.connect();
    });
    const d = t.disconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(second.open).not.toHaveBeenCalled(); // still waiting for the old port to be released
    closeGate.release();
    await d;
    await reconnect;
    expect(second.open).toHaveBeenCalledTimes(1);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(t.isConnected()).toBe(true);
    await t.disconnect();
  });

  it('disconnect() inside onLine on line 1 of a multi-line chunk suppresses line 2', async () => {
    const g = gatedPort();
    g.gate.release();
    const t = new WebSerialTransport({ requestPort: async () => g.port });
    const lines: string[] = [];
    await t.connect();
    t.onLine((l) => {
      lines.push(l);
      if (l === 'one') void t.disconnect();
    });
    g.feed('one\ntwo\nthree\n');
    await vi.waitFor(() => expect(t.isConnected()).toBe(false));
    expect(lines).toEqual(['one']);
  });

  it('aborting SendOptions.signal removes an unsent item from the write queue', async () => {
    const g = gatedPort();
    const t = new WebSerialTransport({ requestPort: async () => g.port });
    await t.connect();
    const inFlight = t.sendLine('POS 1 0 1 1'); // takes the writer and stalls on the gate
    const ctl = new AbortController();
    const started = vi.fn();
    const queued = t.sendLine('POS 2 0 2 2', { signal: ctl.signal, onWriteStart: started });
    const rej = expect(queued).rejects.toThrow(/aborted/i);
    ctl.abort();
    await rej;
    g.gate.release();
    await inFlight;
    await vi.waitFor(() => expect(g.chunks).toEqual(['POS 1 0 1 1\n']));
    expect(started).not.toHaveBeenCalled();
    await t.disconnect();
  });

  it('onWriteStart fires when the bytes reach the writer; an already-aborted signal rejects immediately', async () => {
    const fake = makeFakePort();
    const { t } = await connected(fake);
    const started = vi.fn();
    await t.sendLine('STATUS', { onWriteStart: started });
    expect(started).toHaveBeenCalledTimes(1);
    const ctl = new AbortController();
    ctl.abort();
    await expect(t.sendLine('STATUS', { signal: ctl.signal })).rejects.toThrow(/aborted/i);
    await t.disconnect();
  });

  it('a STOP is never cancellable by a signal', async () => {
    const fake = makeFakePort();
    const { t } = await connected(fake);
    const ctl = new AbortController();
    ctl.abort();
    await t.sendLine('STOP', { signal: ctl.signal });
    expect(fake.written()).toBe('STOP\n');
    await t.disconnect();
  });
});

