import { describe, expect, it, vi } from 'vitest';
import { LineSplitter, validateOutgoingLine } from '../src/transport/types';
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
