// Safe UI action helper (pure, no DOM). CommandArbiter throws ArbiterError synchronously (e.g. OBSERVE_ONLY) on some
// paths and returns rejected Promises on others. Every arbiter call in the UI goes through runArbiterAction, which uses
// `try { await fn() } catch`, so neither kind can become an uncaught exception.

import { ArbiterError, type StopResult } from '../protocol/arbiter';

export type ActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

/** Human-readable text for any thrown value; ArbiterError keeps its machine-readable code. */
export function describeArbiterError(err: unknown): { code: string; message: string } {
  if (err instanceof ArbiterError) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: 'ERROR', message: err.message };
  return { code: 'ERROR', message: String(err) };
}

/**
 * Runs `fn` and never throws or rejects. `fn` is invoked synchronously (before the first await), so a P0 action such
 * as emergencyStop() still reaches the transport in the caller's own tick.
 */
export async function runArbiterAction<T>(fn: () => T | Promise<T>): Promise<ActionResult<T>> {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (err) {
    const d = describeArbiterError(err);
    return { ok: false, code: d.code, message: d.message };
  }
}

export interface StopReport {
  /** True only when the hub confirmed STOP with @TUNE STOP ACK from every expected node. */
  confirmed: boolean;
  text: string;
}

/** Reports a StopResult clearly: "confirmed" appears only for confirmed === true. */
export function describeStopResult(r: StopResult): StopReport {
  if (r.confirmed) return { confirmed: true, text: `STOP CONFIRMED (${String(r.target)}): ACK from nodes ${r.expected.join(', ') || '-'}` };
  const detail = r.error ? ` - ${r.error}` : '';
  return { confirmed: false, text: `STOP NOT CONFIRMED (${String(r.target)}): ${r.outcome}${detail}` };
}
