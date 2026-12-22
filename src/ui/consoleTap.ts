// Pass-through ITransport that feeds the console without a second line subscription: the arbiter's own (single) onLine
// call goes through this wrapper. It never alters, delays or reorders anything on the wire path.

import type { ITransport, SendOptions, Unsubscribe } from '../transport/types';

/** Continuous host streams: not recorded as TX, they would flood the console. */
const SILENT_TX_RE = /^(?:POS|RAW|CAL JOG)(?:\s|$)/i;

export function tapTransport(inner: ITransport, record: (dir: 'rx' | 'tx', text: string) => void): ITransport {
  const safeRecord = (dir: 'rx' | 'tx', text: string): void => {
    try {
      record(dir, text);
    } catch {
      /* the console display must never break a transport path */
    }
  };
  return {
    get kind() {
      return inner.kind;
    },
    get capabilities() {
      return inner.capabilities;
    },
    isConnected: (): boolean => inner.isConnected(),
    connect: (): Promise<void> => inner.connect(),
    disconnect: (): Promise<void> => inner.disconnect(),
    sendLine: (line: string, options?: SendOptions): Promise<void> => {
      if (SILENT_TX_RE.test(line)) return inner.sendLine(line, options);
      // Recorded at write start: only lines really handed to the writer appear, and before any reply to them.
      return inner.sendLine(line, {
        ...options,
        onWriteStart: () => {
          options?.onWriteStart?.();
          safeRecord('tx', line);
        },
      });
    },
    onLine: (cb: (line: string) => void): Unsubscribe =>
      inner.onLine((line) => {
        safeRecord('rx', line);
        cb(line);
      }),
    onStateChange: (cb: (connected: boolean) => void): Unsubscribe => inner.onStateChange(cb),
  };
}
