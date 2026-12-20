/// <reference types="w3c-web-serial" />
import { LineSplitter, validateOutgoingLine, type ITransport, type Unsubscribe } from './types';

export const SERIAL_OPTIONS = {
  baudRate: 115200,
  dataBits: 8,
  stopBits: 1,
  parity: 'none',
} as const;

export interface WebSerialOptions {
  /** Injectable port source (tests). Defaults to navigator.serial.requestPort(). */
  requestPort?: () => Promise<SerialPort>;
}

export function isWebSerialAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator as Navigator & { serial?: unknown }).serial;
}

export class WebSerialTransport implements ITransport {
  readonly kind = 'serial' as const;

  private port: SerialPort | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private connected = false;
  private readonly splitter = new LineSplitter();
  private readonly encoder = new TextEncoder();
  private readonly lineCbs = new Set<(line: string) => void>();
  private readonly stateCbs = new Set<(connected: boolean) => void>();

  constructor(private readonly options: WebSerialOptions = {}) {}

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
    let requestPort = this.options.requestPort;
    if (!requestPort) {
      if (!isWebSerialAvailable()) throw new Error('Web Serial is not available in this environment');
      requestPort = () => navigator.serial.requestPort();
    }
    const port = await requestPort();
    await port.open({ ...SERIAL_OPTIONS });

    // ESP32-S3 USB-CDC: assert DTR, release RTS. Not all ports/environments support this.
    try {
      await port.setSignals({ dataTerminalReady: true, requestToSend: false });
    } catch {
      /* setSignals unsupported: ignore */
    }

    if (!port.readable || !port.writable) {
      try {
        await port.close();
      } catch {
        /* ignore */
      }
      throw new Error('Serial port has no readable/writable stream');
    }

    this.port = port;
    this.writer = port.writable.getWriter();
    this.reader = port.readable.getReader();
    this.splitter.reset();
    this.connected = true;
    this.emitState(true);
    void this.runReadLoop(this.reader);
  }

  async disconnect(): Promise<void> {
    if (!this.port) return;
    await this.teardown();
  }

  async sendLine(line: string): Promise<void> {
    const v = validateOutgoingLine(line);
    if (!v.ok) throw new Error(`Invalid outgoing line: ${v.reason}`);
    if (!this.connected || !this.writer) throw new Error('Transport is not connected');
    try {
      await this.writer.write(this.encoder.encode(line + '\n'));
    } catch (e) {
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  private async runReadLoop(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder('utf-8');
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length > 0) this.emitChunk(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* abrupt disconnect / abort: fall through to teardown */
    } finally {
      if (this.port && this.reader === reader) await this.teardown();
    }
  }

  private emitChunk(text: string): void {
    for (const line of this.splitter.push(text)) {
      for (const cb of [...this.lineCbs]) {
        try {
          cb(line);
        } catch {
          /* a faulty subscriber must not break the stream */
        }
      }
    }
  }

  private async teardown(): Promise<void> {
    const { port, reader, writer } = this;
    this.port = null;
    this.reader = null;
    this.writer = null;
    const wasConnected = this.connected;
    this.connected = false;
    try {
      await reader?.cancel();
    } catch {
      /* ignore */
    }
    try {
      reader?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await writer?.close();
    } catch {
      /* ignore */
    }
    try {
      writer?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await port?.close();
    } catch {
      /* ignore */
    }
    this.splitter.reset();
    if (wasConnected) this.emitState(false);
  }

  private emitState(connected: boolean): void {
    for (const cb of [...this.stateCbs]) {
      try {
        cb(connected);
      } catch {
        /* ignore subscriber errors */
      }
    }
  }
}
