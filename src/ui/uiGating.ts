// Pure UI gating logic (no DOM). One place decides which controls are enabled, so it is unit-testable in Node.

import type { NodeState } from '../core/nodeStore';
import type { ArmState, ControlAuthority } from '../protocol/arbiter';
import type { NodeMode } from '../protocol/types';

export interface GateInput {
  connected: boolean;
  authority: ControlAuthority;
  arm: ArmState;
  /** A local E-STOP latch is set (cleared by a successful ARM or an offline resume). */
  estopped?: boolean;
}

export interface Gates {
  /** Global E-STOP: a constant, never gated. */
  readonly estop: true;
  canArm: boolean;
  canDisarm: boolean;
  /** pos / sliders / numeric targets. */
  canMove: boolean;
  /** PID / RAW mode entry and RAW PWM inputs. */
  canSetMotionMode: boolean;
  /** IDLE / ALL IDLE: allowed when connected and local (any arm state); never in observe_only. */
  canIdle: boolean;
  observeOnly: boolean;
  connected: boolean;
  armed: boolean;
  estopLatched: boolean;
}

export function computeGates(i: GateInput): Gates {
  const local = i.authority === 'local';
  const armed = i.arm === 'ARMED';
  const live = i.connected && local && armed && !i.estopped;
  return {
    estop: true,
    canArm: i.connected && local && i.arm === 'DISARMED',
    canDisarm: i.connected && local && armed,
    canMove: live,
    canSetMotionMode: live,
    canIdle: i.connected && local,
    observeOnly: !local,
    connected: i.connected,
    armed,
    estopLatched: !!i.estopped,
  };
}

/** CAL EXIT is cleanup: it needs a link and local authority, but not ARMED. */
export function canCalExit(globalGate: Gates): boolean {
  return globalGate.connected && !globalGate.observeOnly;
}

export interface NodeGate {
  online: boolean;
  fresh: boolean;
  failsafe: boolean;
  stall: boolean;
  mode: NodeMode | null;
  canControl: boolean;
  canSetMotionMode: boolean;
  canEditRaw: boolean;
  /** The SG90 is being driven. Never true while the node reports FAILSAFE, whatever the Host arm state is. */
  sg90OutputReady: boolean;
  blockReason: string | null;
}

/**
 * Per-node gate on top of the global Host gates. A node is fresh only if its line arrived recently AND the hub says the
 * node data in it is recent (`age`).
 */
export function computeNodeGate(globalGate: Gates, node: NodeState | undefined, nowMs: number): NodeGate {
  const online = !!node && node.online;
  const fresh = !!node && online && isTelemFresh(node.lastTelemMs, nowMs) && node.age <= STALE_TELEM_MS;
  const mode = node && online ? node.mode : null;
  const failsafe = !!node && online && (node.statusFlags.FAILSAFE || node.mode === 'FAILSAFE');
  const stall = !!node && online && (node.statusFlags.STALL_A || node.statusFlags.STALL_B);
  const healthy = online && fresh && !failsafe && !stall;
  const canControl = globalGate.canMove && healthy;
  let blockReason: string | null = null;
  if (!globalGate.connected) blockReason = 'DISCONNECTED';
  else if (globalGate.observeOnly) blockReason = 'OBSERVE_ONLY';
  else if (globalGate.estopLatched) blockReason = 'ESTOP';
  else if (!online) blockReason = 'OFFLINE';
  else if (!fresh) blockReason = 'STALE';
  else if (failsafe) blockReason = 'FAILSAFE';
  else if (stall) blockReason = 'STALL';
  else if (!globalGate.armed) blockReason = 'DISARMED';
  return {
    online,
    fresh,
    failsafe,
    stall,
    mode,
    canControl,
    canSetMotionMode: globalGate.canSetMotionMode && healthy,
    canEditRaw: canControl && mode === 'RAW',
    sg90OutputReady: online && fresh && !failsafe && (mode === 'PID' || mode === 'RAW'),
    blockReason,
  };
}

/** RAW PWM A/B inputs are usable only for a node reporting RAW while motion is live. */
export function canEditRaw(g: Gates, nodeMode: NodeMode | undefined): boolean {
  return g.canMove && nodeMode === 'RAW';
}

/** Escape triggers E-STOP unless focus is in a text-like input, textarea, select or contenteditable (range sliders still fire). */
export function shouldEscapeTriggerEstop(target: {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
} | null): boolean {
  if (!target) return true;
  if (target.isContentEditable) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return false;
  if (tag === 'INPUT') {
    const type = (target.type ?? 'text').toLowerCase();
    const nonText = ['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'color', 'image'];
    return nonText.includes(type);
  }
  return true;
}

export const STALE_TELEM_MS = 500;

export interface NodePillInput {
  id: number;
  label: string;
  online: boolean;
  mode: string;
  flags: number;
  lastTelemMs: number | null;
}

export interface NodePill {
  id: number;
  text: string;
  state: 'offline' | 'online' | 'fault';
  stale: boolean;
}

const FAULT_MASK = 0x0010 | 0x0020 | 0x0040; // STALL_A | STALL_B | FAILSAFE

export function isTelemFresh(lastTelemMs: number | null, nowMs: number, maxAgeMs = STALE_TELEM_MS): boolean {
  return lastTelemMs !== null && nowMs - lastTelemMs <= maxAgeMs;
}

export function nodePill(n: NodePillInput, nowMs: number): NodePill {
  const fault = n.online && ((Number.isFinite(n.flags) ? Math.trunc(n.flags) : 0) & FAULT_MASK) !== 0;
  const stale = n.online && !isTelemFresh(n.lastTelemMs, nowMs);
  const state: NodePill['state'] = !n.online ? 'offline' : fault || n.mode === 'FAILSAFE' ? 'fault' : 'online';
  return { id: n.id, text: `${n.label} ${n.online ? n.mode : 'OFF'}${stale ? ' STALE' : ''}`, state, stale };
}

export interface FlagBadge {
  name: 'STALL_A' | 'STALL_B' | 'FAILSAFE' | 'CAL';
  active: boolean;
}

/** CAL badge = CALIB_ACTIVE flag. */
export function flagBadges(flags: number): FlagBadge[] {
  const f = Number.isFinite(flags) ? Math.trunc(flags) : 0;
  return [
    { name: 'STALL_A', active: (f & 0x0010) !== 0 },
    { name: 'STALL_B', active: (f & 0x0020) !== 0 },
    { name: 'FAILSAFE', active: (f & 0x0040) !== 0 },
    { name: 'CAL', active: (f & 0x0080) !== 0 },
  ];
}
