// Pure console / CLI logic (no DOM, no arbiter or transport runtime imports).

import type { ControlAuthority } from '../protocol/arbiter';

export const MAX_CONSOLE_LINES = 500;
export const MAX_HISTORY = 50;

export interface ConsoleLine {
  readonly seq: number;
  readonly atMs: number;
  readonly dir: 'rx' | 'tx';
  readonly text: string;
  readonly isTelem: boolean;
}

/** Continuous streams and their echoes: evicted before anything a user would want to read. */
const HIGH_RATE_RE = /^(?:@TELEM\b|@CAL\b.*\bcmd=(?:STREAM|JOG)\b|POS F\d|RAW F\d|CAL JOG\b)/;

export class ConsoleBuffer {
  private lines: ConsoleLine[] = [];
  private seq = 0;

  constructor(private readonly maxLines: number = MAX_CONSOLE_LINES) {}

  add(dir: 'rx' | 'tx', text: string, atMs: number): ConsoleLine {
    const line: ConsoleLine = Object.freeze({ seq: ++this.seq, atMs, dir, text, isTelem: text.startsWith('@TELEM') });
    this.lines.push(line);
    if (this.lines.length > this.maxLines) {
      // Never the line just added: otherwise a buffer full of replies could not take a new telemetry frame at all.
      const i = this.lines.findIndex((l, n) => n < this.lines.length - 1 && HIGH_RATE_RE.test(l.text));
      this.lines.splice(i >= 0 ? i : 0, 1);
    }
    return line;
  }

  all(): readonly ConsoleLine[] {
    return [...this.lines];
  }

  clear(): void {
    this.lines = [];
  }
}

export function visibleLines(lines: readonly ConsoleLine[], showTelem: boolean): readonly ConsoleLine[] {
  return showTelem ? lines : lines.filter((l) => !l.isTelem);
}

export function formatClock(epochMs: number): string {
  const d = new Date(epochMs);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

// The arbiter's sendRaw() is authoritative. These mirror it for UX only (it does not export them); a test keeps parity.
const ADMIN = ['WIFI', 'OTA', 'CH', 'SETWIFI', 'SETID', 'SETCH', 'SCAN', 'REBOOT'];
const STRUCTURED = ['PID', 'PWM', 'LIM', 'STALL', 'DIR', 'SGZERO', 'CLRSTALL', 'SAVE', 'CAL', 'POS', 'RAW', 'MODE', 'STOP'];
const OBSERVE_RE = /^(?:STATUS|HELP|\?|TELEM (?:ALL|[1-5]))$/i;
const LOCAL_RE = /^(?:STATUS|HELP|\?|TELEM (?:ALL|[1-5]|OFF))$/i;

export type RejectReason = 'empty' | 'multiline' | 'admin' | 'structured' | 'telem_off_observe' | 'not_allowlisted';

export type CommandCheck =
  | { ok: true; normalized: string; requiresConfirm: boolean }
  | { ok: false; reason: RejectReason };

export function hasLineBreak(text: string): boolean {
  return /[\r\n\0]/.test(text);
}

export function classifyCommand(line: string, authority: ControlAuthority): CommandCheck {
  if (hasLineBreak(line)) return { ok: false, reason: 'multiline' }; // before trimming: never strip or join
  const normalized = line.replace(/^[ \t]+|[ \t]+$/g, '').replace(/[ \t]+/g, ' ');
  if (normalized === '') return { ok: false, reason: 'empty' };
  const verb = line.trim().split(/\s+/)[0]?.toUpperCase() ?? '';
  if (ADMIN.includes(verb)) return { ok: false, reason: 'admin' };
  if (STRUCTURED.includes(verb)) return { ok: false, reason: 'structured' };
  if (!LOCAL_RE.test(normalized)) return { ok: false, reason: 'not_allowlisted' };
  if (authority !== 'local' && !OBSERVE_RE.test(normalized)) return { ok: false, reason: 'telem_off_observe' };
  return { ok: true, normalized, requiresConfirm: /^TELEM OFF$/i.test(normalized) };
}

export const REJECTION_TEXT: Readonly<Record<RejectReason, string>> = {
  empty: 'Nothing to send.',
  multiline: 'Rejected: one command per line (CR, LF and NUL are not allowed).',
  admin: 'Blocked: admin commands are not available in the studio.',
  structured: 'Blocked: use the dedicated controls (E-STOP, Control & Twin, Calibration & Tune).',
  telem_off_observe: 'Blocked: TELEM OFF is not allowed in observe-only.',
  not_allowlisted: 'Blocked: only STATUS, HELP, ? and TELEM <1-5|ALL|OFF> can be sent.',
};

/** ArrowUp / ArrowDown history. Stepping past the newest entry restores the unsent draft. */
export class CommandHistory {
  private items: string[] = [];
  private cursor: number | null = null;
  private draft = '';

  constructor(private readonly max: number = MAX_HISTORY) {}

  push(command: string): void {
    this.cursor = null;
    if (command === '' || this.items[this.items.length - 1] === command) return;
    this.items.push(command);
    if (this.items.length > this.max) this.items.shift();
  }

  prev(current: string): string {
    if (this.items.length === 0) return current;
    if (this.cursor === null) {
      this.draft = current;
      this.cursor = this.items.length - 1;
    } else this.cursor = Math.max(0, this.cursor - 1);
    return this.items[this.cursor];
  }

  next(current: string): string {
    if (this.cursor === null) return current;
    if (this.cursor < this.items.length - 1) return this.items[++this.cursor];
    this.cursor = null;
    return this.draft;
  }
}
