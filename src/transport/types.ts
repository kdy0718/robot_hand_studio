import { HUB_MAX_LINE_BYTES } from '../protocol/types';

export type TransportKind = 'serial' | 'mock' | 'websocket';

/** Read-only description of what a transport can do; lets UI and bridge adapters avoid hard-coding a kind toggle. */
export interface TransportCapabilities {
  /** The transport exposes raw serial line settings (e.g. baud rate). */
  readonly supportsRawSerialConfig: boolean;
  /** The transport is (or can be) owned by an external bridge such as a Unity/VR process. */
  readonly supportsExternalBridge: boolean;
}

/** Capabilities assumed for a transport that does not declare any. */
export const DEFAULT_TRANSPORT_CAPABILITIES: TransportCapabilities = Object.freeze({
  supportsRawSerialConfig: false,
  supportsExternalBridge: false,
});

/** Returns the declared capabilities, or the conservative defaults when the transport declares none. */
export function getTransportCapabilities(transport: ITransport): TransportCapabilities {
  return transport.capabilities ?? DEFAULT_TRANSPORT_CAPABILITIES;
}
export type Unsubscribe = () => void;

export interface SendOptions {
  /** Aborts a queued write if it has not yet been handed to the underlying stream writer. */
  signal?: AbortSignal;
  /** Invoked immediately before bytes are handed to the underlying writer/handler. */
  onWriteStart?: () => void;
}

export interface ITransport {
  readonly kind: TransportKind;
  /** Optional, read-only capability descriptor. Absent means getTransportCapabilities() defaults apply. */
  readonly capabilities?: TransportCapabilities;
  isConnected(): boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Sends one text line (terminator appended by the transport). Rejects on invalid line or write failure. */
  sendLine(line: string, options?: SendOptions): Promise<void>;
  /** Subscribes to complete received lines (terminators stripped). */
  onLine(cb: (line: string) => void): Unsubscribe;
  /** Subscribes to connection state changes (true = connected). */
  onStateChange(cb: (connected: boolean) => void): Unsubscribe;
}

export interface LineValidation {
  ok: boolean;
  reason?: string;
}

const encoder = new TextEncoder();

/** Shared outgoing-line guard: non-empty, no control characters, at most 127 UTF-8 bytes. */
export function validateOutgoingLine(line: string): LineValidation {
  if (typeof line !== 'string' || line.length === 0) return { ok: false, reason: 'empty line' };
  if (line.trim().length === 0) return { ok: false, reason: 'empty line' };
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 0x0d || c === 0x0a) return { ok: false, reason: 'embedded CR/LF' };
    if (c === 0x00) return { ok: false, reason: 'embedded NUL' };
    if (c < 0x20 && c !== 0x09) return { ok: false, reason: 'control character' };
    if (c === 0x7f) return { ok: false, reason: 'control character' };
  }
  if (encoder.encode(line).length > HUB_MAX_LINE_BYTES) {
    return { ok: false, reason: `line exceeds ${HUB_MAX_LINE_BYTES} bytes` };
  }
  return { ok: true };
}

/** Upper bound for one received (unterminated) frame; longer frames are discarded up to the next CR/LF. */
export const MAX_INCOMING_LINE_CHARS = 4096;

/** Incremental line splitter: handles CR, LF, CRLF and keeps partial frames buffered (bounded). */
export class LineSplitter {
  private buf = '';
  private lastWasCR = false;
  private overflowing = false;

  constructor(private readonly maxLen: number = MAX_INCOMING_LINE_CHARS) {}

  push(chunk: string): string[] {
    const out: string[] = [];
    for (const ch of chunk) {
      if (ch === '\n') {
        if (this.lastWasCR) {
          this.lastWasCR = false; // second half of CRLF
          continue;
        }
        this.endFrame(out);
      } else if (ch === '\r') {
        this.endFrame(out);
        this.lastWasCR = true;
      } else {
        this.lastWasCR = false;
        if (this.overflowing) continue; // discard the rest of an oversized frame
        // `ch` is a full code point (1 or 2 UTF-16 units): check the bound on code units, exactly.
        if (this.buf.length + ch.length > this.maxLen) {
          this.overflowing = true;
          this.buf = '';
          continue;
        }
        this.buf += ch;
      }
    }
    // Blank lines (e.g. the LF of an LF after CR handled above, or idle CR/LF) carry no frame.
    return out.filter((l) => l.length > 0);
  }

  private endFrame(out: string[]): void {
    if (this.overflowing) {
      this.overflowing = false; // resynchronise: the oversized frame is dropped, not emitted
    } else {
      out.push(this.buf);
    }
    this.buf = '';
  }

  reset(): void {
    this.buf = '';
    this.lastWasCR = false;
    this.overflowing = false;
  }
}
