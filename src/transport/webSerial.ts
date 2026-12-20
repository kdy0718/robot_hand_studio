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

interface WriteItem {
  bytes: Uint8Array;
  isStop: boolean;
  sid: number;
  resolve: () => void;
  reject: (e: Error) => void;
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

export class WebSerialTransport implements ITransport {
  readonly kind = 'serial' as const;

  private port: SerialPort | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private connected = false;
  private sessionId = 0;
  private connecting: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private disconnectRequested = false;
  private writing = false;
  private writeQueue: WriteItem[] = [];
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

  /** Concurrent calls share one open attempt; a pending close is awaited first. */
  async connect(): Promise<void> {
    if (this.closing) await this.closing;
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.disconnectRequested = false;
    this.connecting = this.openSession().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async openSession(): Promise<void> {
    let requestPort = this.options.requestPort;
    if (!requestPort) {
      if (!isWebSerialAvailable()) throw new Error('Web Serial is not available in this environment');
      requestPort = () => navigator.serial.requestPort();
    }
    const port = await requestPort();
    if (this.disconnectRequested) throw new Error('Connection aborted');
    await port.open({ ...SERIAL_OPTIONS });

    let streams: {
      writer: WritableStreamDefaultWriter<Uint8Array>;
      reader: ReadableStreamDefaultReader<Uint8Array>;
    };
    try {
      if (this.disconnectRequested) throw new Error('Connection aborted');
      // ESP32-S3 USB-CDC: assert DTR, release RTS. Not all ports/environments support this.
      try {
        await port.setSignals({ dataTerminalReady: true, requestToSend: false });
      } catch {
        /* setSignals unsupported: ignore */
      }
      if (this.disconnectRequested) throw new Error('Connection aborted');
      if (!port.readable || !port.writable) throw new Error('Serial port has no readable/writable stream');
      const writer = port.writable.getWriter();
      let reader: ReadableStreamDefaultReader<Uint8Array>;
      try {
        reader = port.readable.getReader();
      } catch (e) {
        writer.releaseLock();
        throw e;
      }
      if (this.disconnectRequested) {
        reader.releaseLock();
        writer.releaseLock();
        throw new Error('Connection aborted');
      }
      streams = { writer, reader };
    } catch (e) {
      await port.close().catch(() => undefined);
      throw e;
    }

    // Commit the session (no await between the last abort check and here).
    const sid = ++this.sessionId;
    this.port = port;
    this.writer = streams.writer;
    this.reader = streams.reader;
    this.connected = true;
    void this.runReadLoop(streams.reader, sid);
    this.emitState(true);
  }

  async disconnect(): Promise<void> {
    this.disconnectRequested = true;
    if (this.connecting && !this.connected) {
      await this.connecting.catch(() => undefined);
      return;
    }
    if (this.closing) {
      await this.closing;
      return;
    }
    if (!this.port && !this.connected) return;
    await this.teardown(this.sessionId);
  }

  /**
   * Frames go through an application-level queue with one active writer.write(). A STOP evicts every
   * queued, not-yet-written non-STOP frame (rejecting it) so it is the next frame on the wire.
   */
  sendLine(line: string): Promise<void> {
    const v = validateOutgoingLine(line);
    if (!v.ok) return Promise.reject(new Error(`Invalid outgoing line: ${v.reason}`));
    if (!this.connected || !this.writer) return Promise.reject(new Error('Transport is not connected'));
    const isStop = /^STOP(?:[ \t]|$)/i.test(line.trim());
    const bytes = this.encoder.encode(line + '\n');
    const sid = this.sessionId;
    return new Promise<void>((resolve, reject) => {
      const item: WriteItem = { bytes, isStop, sid, resolve, reject };
      if (isStop) {
        const evicted = this.writeQueue.filter((q) => !q.isStop);
        this.writeQueue = this.writeQueue.filter((q) => q.isStop);
        this.writeQueue.push(item);
        for (const q of evicted) q.reject(new Error('Preempted by STOP'));
      } else {
        this.writeQueue.push(item);
      }
      void this.pumpWrites();
    });
  }

  private async pumpWrites(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.writeQueue.length > 0) {
        const item = this.writeQueue.shift() as WriteItem;
        const writer = this.writer;
        if (!this.connected || !writer || this.sessionId !== item.sid) {
          item.reject(new Error('Transport is not connected'));
          continue;
        }
        try {
          await writer.write(item.bytes);
          item.resolve();
        } catch (e) {
          item.reject(toError(e));
        }
      }
    } finally {
      this.writing = false;
    }
  }

  private async runReadLoop(reader: ReadableStreamDefaultReader<Uint8Array>, sid: number): Promise<void> {
    const decoder = new TextDecoder('utf-8');
    const splitter = new LineSplitter();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (this.sessionId !== sid) break;
        if (value && value.length > 0) this.emitLines(splitter.push(decoder.decode(value, { stream: true })));
      }
    } catch {
      /* abrupt disconnect / abort: fall through to teardown */
    } finally {
      if (this.sessionId === sid) await this.teardown(sid);
    }
  }

  private emitLines(lines: string[]): void {
    for (const line of lines) {
      for (const cb of [...this.lineCbs]) {
        try {
          cb(line);
        } catch {
          /* a faulty subscriber must not break the stream */
        }
      }
    }
  }

  /** Detaches the session and reports "disconnected" immediately; resource release finishes in `closing`. */
  private teardown(sid: number): Promise<void> {
    if (this.sessionId !== sid || (!this.port && !this.connected)) return this.closing ?? Promise.resolve();
    const { port, reader, writer } = this;
    this.port = null;
    this.reader = null;
    this.writer = null;
    const wasConnected = this.connected;
    this.connected = false;
    this.sessionId++;
    const queued = this.writeQueue.splice(0);
    for (const q of queued) q.reject(new Error('Transport disconnected'));
    if (wasConnected) this.emitState(false);

    const release = async (): Promise<void> => {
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
    };
    const closing = release().finally(() => {
      if (this.closing === closing) this.closing = null;
    });
    this.closing = closing;
    return closing;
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
