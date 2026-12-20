import { HUB_MAX_LINE_BYTES } from '../protocol/types';

export type TransportKind = 'serial' | 'mock';
export type Unsubscribe = () => void;

export interface ITransport {
  readonly kind: TransportKind;
  isConnected(): boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Sends one text line (terminator appended by the transport). Rejects on invalid line or write failure. */
  sendLine(line: string): Promise<void>;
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

/** Incremental line splitter: handles CR, LF, CRLF and keeps partial frames buffered. */
export class LineSplitter {
  private buf = '';
  private lastWasCR = false;

  push(chunk: string): string[] {
    const out: string[] = [];
    for (const ch of chunk) {
      if (ch === '\n') {
        if (this.lastWasCR) {
          this.lastWasCR = false; // second half of CRLF
          continue;
        }
        out.push(this.buf);
        this.buf = '';
      } else if (ch === '\r') {
        out.push(this.buf);
        this.buf = '';
        this.lastWasCR = true;
      } else {
        this.lastWasCR = false;
        this.buf += ch;
      }
    }
    // Blank lines (e.g. the LF of an LF after CR handled above, or idle CR/LF) carry no frame.
    return out.filter((l) => l.length > 0);
  }

  reset(): void {
    this.buf = '';
    this.lastWasCR = false;
  }
}
