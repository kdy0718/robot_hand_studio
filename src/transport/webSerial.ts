/// <reference types="w3c-web-serial" />
import {
  LineSplitter,
  validateOutgoingLine,
  type ITransport,
  type SendOptions,
  type TransportCapabilities,
  type Unsubscribe,
} from './types';

export const SERIAL_OPTIONS = {
  baudRate: 115200,
  dataBits: 8,
  stopBits: 1,
  parity: 'none',
} as const;

export const DEFAULT_BAUD_RATE = 115200;
export const MIN_BAUD_RATE = 9600;
export const MAX_BAUD_RATE = 2000000;

function validateBaudRate(baudRate: number): number {
  if (typeof baudRate !== 'number' || !Number.isInteger(baudRate) || baudRate < MIN_BAUD_RATE || baudRate > MAX_BAUD_RATE) {
    throw new RangeError(`baudRate must be an integer ${MIN_BAUD_RATE}..${MAX_BAUD_RATE}`);
  }
  return baudRate;
}

export interface WebSerialOptions {
  /** Serial baud rate: integer 9600..2000000, default 115200. Data bits/stop bits/parity stay 8N1. */
  baudRate?: number;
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
  /** Invoked right before the bytes are handed to writer.write(). */
  onWriteStart?: () => void;
  /** Detaches the AbortSignal listener (set only while the item is still queued). */
  cleanupAbort?: () => void;
  /** True once resolve/reject has been called; settlement is once-only. */
  settled: boolean;
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

/** Once-only success settlement of a queued write. */
function resolveWriteItem(item: WriteItem): void {
  if (item.settled) return;
  item.settled = true;
  item.cleanupAbort?.();
  item.cleanupAbort = undefined;
  item.resolve();
}

/** Once-only failure settlement of a queued write. */
function rejectWriteItem(item: WriteItem, err: Error): void {
  if (item.settled) return;
  item.settled = true;
  item.cleanupAbort?.();
  item.cleanupAbort = undefined;
  item.reject(err);
}

/** Longest time teardown waits for a writer that is stuck on a stalled in-flight write before moving on. */
export const WRITER_RELEASE_TIMEOUT_MS = 500;

/** Resolves when `p` settles OR after `ms`, whichever is first; never rejects. */
function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    p.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

export class WebSerialTransport implements ITransport {
  readonly kind = 'serial' as const;
  readonly capabilities: TransportCapabilities = Object.freeze({
    supportsRawSerialConfig: true,
    supportsExternalBridge: false,
  });
  /** Validated baud rate used when the port is opened. */
  readonly baudRate: number;

  private port: SerialPort | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private connected = false;
  private sessionId = 0;
  private connecting: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private disconnectRequested = false;
  /** Session whose pumpWrites() currently owns the writer (null when idle). Scoped so a wedged old session cannot block a new one. */
  private writingSid: number | null = null;
  private writeQueue: WriteItem[] = [];
  /** Item currently handed to writer.write() (null when idle); settled by teardown() if the sink wedges. */
  private activeWrite: WriteItem | null = null;
  private readonly encoder = new TextEncoder();
  private readonly lineCbs = new Set<(line: string) => void>();
  private readonly stateCbs = new Set<(connected: boolean) => void>();
  /** Connection transitions committed but not yet delivered (strict FIFO commit order). */
  private readonly pendingStates: boolean[] = [];
  private notifyingState = false;

  constructor(private readonly options: WebSerialOptions = {}) {
    this.baudRate = validateBaudRate(options.baudRate === undefined ? DEFAULT_BAUD_RATE : options.baudRate);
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
    await port.open({ ...SERIAL_OPTIONS, baudRate: this.baudRate });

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
    // The closing barrier is checked first (as in connect()): a re-entrant disconnect() raised from an
    // onStateChange(true) subscriber while openSession() is still draining must await the teardown in flight.
    if (this.closing) {
      await this.closing;
      return;
    }
    if (this.connecting && !this.connected) {
      await this.connecting.catch(() => undefined);
      return;
    }
    if (!this.port && !this.connected) return;
    await this.teardown(this.sessionId);
  }

  /**
   * Frames go through an application-level queue with one active writer.write(). A STOP evicts every
   * queued, not-yet-written non-STOP frame (rejecting it) so it is the next frame on the wire.
   */
  sendLine(line: string, options?: SendOptions): Promise<void> {
    const v = validateOutgoingLine(line);
    if (!v.ok) return Promise.reject(new Error(`Invalid outgoing line: ${v.reason}`));
    if (!this.connected || !this.writer) return Promise.reject(new Error('Transport is not connected'));
    const isStop = /^STOP(?:[ \t]|$)/i.test(line.trim());
    const signal = isStop ? undefined : options?.signal; // STOP is never cancellable
    if (signal?.aborted) return Promise.reject(new Error('Write aborted'));
    const bytes = this.encoder.encode(line + '\n');
    const sid = this.sessionId;
    return new Promise<void>((resolve, reject) => {
      const item: WriteItem = {
        bytes,
        isStop,
        sid,
        resolve,
        reject,
        onWriteStart: options?.onWriteStart,
        settled: false,
      };
      if (signal) {
        const onAbort = (): void => {
          const idx = this.writeQueue.indexOf(item);
          item.cleanupAbort?.();
          item.cleanupAbort = undefined;
          if (idx >= 0) {
            this.writeQueue.splice(idx, 1); // still queued: it never reaches the wire
            rejectWriteItem(item, new Error('Write aborted'));
          } // already handed to the writer: its outcome is genuinely uncertain, let it finish
        };
        signal.addEventListener('abort', onAbort, { once: true });
        item.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      if (isStop) {
        const evicted = this.writeQueue.filter((q) => !q.isStop);
        this.writeQueue = this.writeQueue.filter((q) => q.isStop);
        this.writeQueue.push(item);
        for (const q of evicted) rejectWriteItem(q, new Error('Preempted by STOP'));
      } else {
        this.writeQueue.push(item);
      }
      void this.pumpWrites(sid);
    });
  }

  private async pumpWrites(sid: number): Promise<void> {
    if (this.writingSid === sid) return;
    this.writingSid = sid;
    try {
      while (this.sessionId === sid && this.writeQueue.length > 0) {
        const item = this.writeQueue.shift() as WriteItem;
        item.cleanupAbort?.();
        item.cleanupAbort = undefined;
        const writer = this.writer;
        if (!this.connected || !writer || this.sessionId !== item.sid) {
          rejectWriteItem(item, new Error('Transport is not connected'));
          continue;
        }
        this.activeWrite = item;
        try {
          item.onWriteStart?.();
          if (!this.connected || this.sessionId !== item.sid) {
            rejectWriteItem(item, new Error('Transport disconnected'));
            continue;
          }
          await writer.write(item.bytes);
          resolveWriteItem(item);
        } catch (e) {
          rejectWriteItem(item, toError(e));
        } finally {
          if (this.activeWrite === item) this.activeWrite = null;
        }
      }
    } finally {
      if (this.writingSid === sid) this.writingSid = null;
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
        if (value && value.length > 0) {
          this.emitLines(splitter.push(decoder.decode(value, { stream: true })), sid);
        }
      }
    } catch {
      /* abrupt disconnect / abort: fall through to teardown */
    } finally {
      if (this.sessionId === sid) await this.teardown(sid);
    }
  }

  /** Stops delivering as soon as a callback ends the session (e.g. disconnect() inside onLine). */
  private emitLines(lines: string[], sid: number): void {
    for (const line of lines) {
      if (this.sessionId !== sid) return;
      for (const cb of [...this.lineCbs]) {
        if (this.sessionId !== sid) return;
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
    for (const q of queued) rejectWriteItem(q, new Error('Transport disconnected'));
    // A write already handed to writer.write() is no longer in the queue; if the sink wedges it must still settle.
    const inFlight = this.activeWrite && this.activeWrite.sid === sid ? this.activeWrite : null;
    if (inFlight && this.activeWrite === inFlight) this.activeWrite = null;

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
        if (writer) {
          // abort() discards queued chunks (close() would flush them). Per WHATWG Streams it can still wait for
          // an in-flight sink write, so the wait is bounded: a wedged USB-CDC must not block disconnect/reconnect.
          const done =
            typeof writer.abort === 'function'
              ? writer.abort(new Error('Transport disconnected'))
              : writer.close();
          await settleWithin(done, WRITER_RELEASE_TIMEOUT_MS);
        }
      } catch {
        /* ignore */
      }
      try {
        writer?.releaseLock();
      } catch {
        /* ignore */
      }
      if (inFlight && !inFlight.settled) {
        // Give pumpWrites() one microtask turn in case writer.write() settled alongside writer.abort().
        await Promise.resolve();
        rejectWriteItem(inFlight, new Error('Transport disconnected while write was in flight (outcome uncertain)'));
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
    // Publish the closing barrier BEFORE notifying, so a synchronous connect() inside onStateChange(false)
    // awaits it instead of opening a port while the old one is still being released.
    this.closing = closing;
    if (wasConnected) this.emitState(false);
    return closing;
  }

  /**
   * A transition raised from inside a subscriber (e.g. disconnect() in an onStateChange(true) listener) is queued and
   * delivered by the outermost call, so every subscriber observes the transitions in the order they were committed.
   */
  private emitState(connected: boolean): void {
    this.pendingStates.push(connected);
    if (this.notifyingState) return;
    this.notifyingState = true;
    try {
      while (this.pendingStates.length > 0) {
        const next = this.pendingStates.shift() as boolean;
        for (const cb of [...this.stateCbs]) {
          try {
            cb(next);
          } catch {
            /* ignore subscriber errors */
          }
        }
      }
    } finally {
      this.pendingStates.length = 0;
      this.notifyingState = false;
    }
  }
}
