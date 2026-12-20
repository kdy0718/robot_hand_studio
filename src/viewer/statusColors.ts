// Per-link status colour resolution (pure, no WebGL). Precedence:
//   FAILSAFE flag / mode (whole finger) or STALL_A / STALL_B (that axis' links)  ->  alarm (crimson, pulsing)
//   |pwm| >= 700 per-mille                                                       ->  highPwm (amber)
//   otherwise                                                                    ->  normal (monochrome)
// Axis mapping per Protocol P1: mcp = axis A (pwma, STALL_A) drives the proximal link;
// pip/dip = axis B (pwmb, STALL_B) drive the middle and distal links. The sg90 link has no PWM axis.

import { STATUS_FLAGS } from '../protocol/types';
import type { FingerLinkName } from '../core/profileSchema';

export const COLOR_NORMAL_A = '#9E9E9E';
export const COLOR_NORMAL_B = '#BDBDBD';
export const COLOR_AMBER = '#C28A2E';
export const COLOR_CRIMSON = '#C93B3B';
export const COLOR_CRIMSON_DARK = '#7A2424';
export const HIGH_PWM_THRESHOLD = 700;

export type LinkStatus = 'normal' | 'highPwm' | 'alarm';

export interface LinkStatusInput {
  flags: number;
  mode?: string;
  pwma: number;
  pwmb: number;
}

export type LinkAxis = 'A' | 'B' | null;

export function linkAxis(link: FingerLinkName): LinkAxis {
  switch (link) {
    case 'proximal':
      return 'A';
    case 'middle':
    case 'distal':
      return 'B';
    default:
      return null;
  }
}

export function isFailsafe(input: Pick<LinkStatusInput, 'flags' | 'mode'>): boolean {
  const flags = Number.isFinite(input.flags) ? Math.trunc(input.flags) : 0;
  return (flags & STATUS_FLAGS.FAILSAFE) !== 0 || input.mode === 'FAILSAFE';
}

/** Status of a single link. `axis` null (sg90) can only be in alarm via FAILSAFE. */
export function resolveLinkStatus(input: LinkStatusInput, axis: LinkAxis): LinkStatus {
  if (isFailsafe(input)) return 'alarm';
  const flags = Number.isFinite(input.flags) ? Math.trunc(input.flags) : 0;
  if (axis === 'A' && (flags & STATUS_FLAGS.STALL_A) !== 0) return 'alarm';
  if (axis === 'B' && (flags & STATUS_FLAGS.STALL_B) !== 0) return 'alarm';
  const pwm = axis === 'A' ? input.pwma : axis === 'B' ? input.pwmb : 0;
  if (Number.isFinite(pwm) && Math.abs(pwm) >= HIGH_PWM_THRESHOLD) return 'highPwm';
  return 'normal';
}

export function resolveFingerLinkStatuses(input: LinkStatusInput | null): Record<FingerLinkName, LinkStatus> {
  const links: FingerLinkName[] = ['sg90', 'proximal', 'middle', 'distal'];
  const out = {} as Record<FingerLinkName, LinkStatus>;
  for (const l of links) out[l] = input ? resolveLinkStatus(input, linkAxis(l)) : 'normal';
  return out;
}

/** Base colour (hex string) for a status. Normal alternates A/B shades by link index for CAD-like contrast. */
export function statusBaseColor(status: LinkStatus, linkIndex: number): string {
  if (status === 'alarm') return COLOR_CRIMSON;
  if (status === 'highPwm') return COLOR_AMBER;
  return linkIndex % 2 === 0 ? COLOR_NORMAL_A : COLOR_NORMAL_B;
}

/** Pulse factor in 0..1 for the alarm colour (1 = full crimson, 0 = dark crimson), ~1.25 Hz. */
export function alarmPulse(timeMs: number): number {
  const t = Number.isFinite(timeMs) ? timeMs : 0;
  return 0.5 + 0.5 * Math.sin((t / 1000) * 2 * Math.PI * 1.25);
}
