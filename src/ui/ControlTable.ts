// Tab 1 control table: one card per finger of the active profile (3..5, no hard-coded count). Cards are built once per
// profile and updated in place. Hardware actions go through the HardwareSession facade only.

import type { FingerDef, HandProfile, PoseTarget } from '../core/profileSchema';
import { PROTOCOL_POS_BOUNDS } from '../protocol/types';
import type { HardwareSession } from './hardwareSession';
import { button, el, fmt, numberPair, type NumberPair } from './dom';
import { computeGates, computeNodeGate, flagBadges, type Gates } from './uiGating';

export interface ControlTableHost {
  session: HardwareSession;
  /** The user's final (not rate-limited) target for a finger. */
  getDestination(nodeId: number): PoseTarget | undefined;
  /** Sets a target through PoseEngine (rate-limited; streamed by the PoseStreamer when live). */
  setTarget(nodeId: number, target: PoseTarget): void;
}

type Joint = 'sg90' | 'mcp' | 'pip';
const JOINTS: Joint[] = ['sg90', 'mcp', 'pip'];
const JOINT_LABELS: Record<Joint, string> = { sg90: 'SG90 (rel°, cmd)', mcp: 'MCP', pip: 'PIP' };

interface Card {
  finger: FingerDef;
  root: HTMLElement;
  state: HTMLElement;
  badges: Map<string, HTMLElement>;
  readout: HTMLElement;
  idle: HTMLButtonElement;
  pid: HTMLButtonElement;
  raw: HTMLButtonElement;
  pairs: Record<Joint, NumberPair>;
  rawA: HTMLInputElement;
  rawB: HTMLInputElement;
  rawZero: HTMLButtonElement;
  rawBox: HTMLElement;
  host: HTMLElement;
  link: HTMLElement;
  sgReady: HTMLElement;
  clrStall: HTMLButtonElement;
}

export class ControlTable {
  private cards: Card[] = [];
  private readonly list = el('div', 'cards');
  private readonly allIdle = button('ALL IDLE', '', 'Broadcast MODE ALL IDLE (stops motion)');
  private readonly allPid = button('ALL PID', '', 'Seeds each online finger from telemetry, then MODE <id> PID');
  private readonly note = el('div', 'hint');
  private profile: HandProfile | null = null;

  constructor(
    container: HTMLElement,
    private readonly host: ControlTableHost,
  ) {
    const head = el('div', 'row');
    head.append(el('h2', '', 'Control & Twin'), el('span', 'spacer'), this.allIdle, this.allPid);
    container.append(head, this.note, this.list);
    this.allIdle.addEventListener('click', () => void this.host.session.idle('ALL'));
    this.allPid.addEventListener('click', () => {
      const ids = (this.profile?.fingers ?? []).map((f) => f.nodeId);
      void this.host.session.allPid(ids);
    });
  }

  /** Rebuilds the cards for a profile (any finger count). */
  setProfile(profile: HandProfile): void {
    this.profile = profile;
    this.list.textContent = '';
    this.cards = profile.fingers.map((f) => this.buildCard(f));
    for (const c of this.cards) this.list.appendChild(c.root);
    this.syncTargets();
    this.update(performance.now());
  }

  /** Pulls slider/number values from the host destination (after presets, custom poses, profile switch). */
  syncTargets(): void {
    for (const c of this.cards) {
      const d = this.host.getDestination(c.finger.nodeId);
      if (!d) continue;
      for (const j of JOINTS) c.pairs[j].set(d[j]);
    }
  }

  /** Zeroes every RAW PWM input (leaving RAW, DISARMED, E-STOP). */
  resetRawInputs(): void {
    for (const c of this.cards) {
      c.rawA.value = '0';
      c.rawB.value = '0';
    }
  }

  /** Profile joint range intersected with the protocol bounds. */
  private bounds(f: FingerDef, j: Joint): [number, number] {
    const jj = f.joints[j];
    const p = PROTOCOL_POS_BOUNDS[j];
    return [Math.max(p.min, jj.minDeg), Math.min(p.max, jj.maxDeg)];
  }

  private buildCard(f: FingerDef): Card {
    const s = this.host.session;
    const root = el('div', 'card');
    const title = el('div', 'row');
    const state = el('span', 'pill offline', 'OFFLINE');
    const host = el('span', 'badge', 'HOST DISARMED');
    title.append(el('strong', '', `${f.label} (F${f.nodeId})`), state, host);
    const badges = new Map<string, HTMLElement>();
    const badgeRow = el('div', 'row');
    for (const b of flagBadges(0)) {
      const e = el('span', 'flag', b.name);
      e.hidden = true;
      badges.set(b.name, e);
      badgeRow.appendChild(e);
    }
    const link = el('span', 'flag');
    link.hidden = true;
    const sgReady = el('span', 'badge', 'SG90 Ready');
    sgReady.title = 'SG90 output is driven (PID or RAW, fresh, no FAILSAFE). The angle is commanded, not measured.';
    sgReady.hidden = true;
    const clrStall = button('CLR STALL', '', 'CLRSTALL for the stalled axis only (A, then B if both are stalled)');
    clrStall.hidden = true;
    clrStall.addEventListener('click', () => void s.clearStall(f.nodeId));
    badgeRow.append(link, sgReady, clrStall);
    const readout = el('div', 'readout');
    const modes = el('div', 'row');
    const idle = button('IDLE', '', 'MODE IDLE: stops motion, clears a failsafe latch');
    const pid = button('PID');
    const raw = button('RAW');
    modes.append(idle, pid, raw);
    idle.addEventListener('click', () => void s.idle(f.nodeId));
    pid.addEventListener('click', () => void s.enterPid(f.nodeId));
    raw.addEventListener('click', () => void s.enterRaw(f.nodeId));

    const pairs = {} as Record<Joint, NumberPair>;
    const sliders = el('div', 'sliders');
    for (const j of JOINTS) {
      const [lo, hi] = this.bounds(f, j);
      const p = numberPair(JOINT_LABELS[j], lo, hi, 1, (v) => {
        const cur = this.host.getDestination(f.nodeId) ?? { sg90: 0, mcp: 0, pip: 0 };
        this.host.setTarget(f.nodeId, { ...cur, [j]: v });
      });
      pairs[j] = p;
      sliders.appendChild(p.root);
    }

    const rawBox = el('div', 'row rawbox');
    const mkRaw = (label: string): HTMLInputElement => {
      const i = el('input', 'num');
      i.type = 'number';
      i.min = '-1000';
      i.max = '1000';
      i.step = '10';
      i.value = '0';
      i.title = `RAW PWM ${label} (-1000..1000), Enter to send`;
      return i;
    };
    const rawA = mkRaw('A');
    const rawB = mkRaw('B');
    const rawZero = button('N20 ZERO', '', 'N20 A/B PWM 0 only — does not change SG90 target');
    /** Live check at submission time (never trusts the last render): node gate open and the node reports RAW. */
    const rawReady = (): boolean => s.getNodeGate(f.nodeId, performance.now()).canEditRaw;
    const sendRaw = (): void => {
      if (!rawReady()) {
        s.reportError(`RAW F${f.nodeId} refused: requires live RAW mode with fresh telemetry`);
        return;
      }
      const a = Number(rawA.value);
      const b = Number(rawB.value);
      const filled = rawA.value.trim() !== '' && rawB.value.trim() !== '';
      if (!filled || !Number.isFinite(a) || !Number.isFinite(b) || a < -1000 || a > 1000 || b < -1000 || b > 1000) {
        s.reportError('RAW PWM must be two finite numbers in -1000..1000');
        return;
      }
      void s.raw(f.nodeId, Math.round(a), Math.round(b));
    };
    for (const i of [rawA, rawB]) i.addEventListener('keydown', (e) => e.key === 'Enter' && sendRaw());
    rawZero.addEventListener('click', () => {
      rawA.value = '0';
      rawB.value = '0';
      if (!rawReady()) {
        s.reportError(`RAW F${f.nodeId} refused: not in live RAW mode`);
        return;
      }
      void s.raw(f.nodeId, 0, 0);
    });
    rawBox.append(el('span', 'pair-label', 'RAW A/B'), rawA, rawB, rawZero);

    root.append(title, badgeRow, readout, modes, sliders, rawBox);
    return { finger: f, root, state, badges, readout, idle, pid, raw, pairs, rawA, rawB, rawZero, rawBox, host, link, sgReady, clrStall };
  }
  private prevMode = new Map<number, string>();

  /** Updates every card in place from the live NodeStore and the gating state. */
  update(nowMs: number): void {
    const s = this.host.session;
    const g: Gates = computeGates({ connected: s.connected, authority: s.authority, arm: s.arm, estopped: s.estopped });
    // Offline preview needs no hardware, so it is allowed unless observe_only or the local E-STOP latch is set.
    const previewOk = !s.connected && !g.observeOnly && !s.estopped;
    this.allIdle.disabled = !g.canIdle;
    this.allPid.disabled = !g.canSetMotionMode || s.sequenceBusy;
    this.note.textContent = g.observeOnly
      ? 'OBSERVE ONLY: motion, mode and pose controls are disabled. E-STOP stays active.'
      : s.estopped
        ? s.connected
          ? 'E-STOP latched: press ARM MOTION when safe to resume control.'
          : 'E-STOP latched: press Resume preview in the top bar to re-enable offline preview.'
        : !s.connected
          ? 'Offline preview: targets drive the 3D twin only; nothing is sent.'
          : s.arm !== 'ARMED'
            ? 'DISARMED: press ARM MOTION to enable motion controls.'
            : '';
    for (const c of this.cards) {
      const n = s.connected ? s.store.get(c.finger.nodeId) : undefined;
      const gate = computeNodeGate(g, n, nowMs);
      const { online, fresh } = gate;
      const mode = gate.mode ?? 'OFF';
      const fault = gate.failsafe || gate.stall;
      c.state.className = `pill ${!online ? 'offline' : fault ? 'fault' : 'online'}`;
      c.state.textContent = `${mode}${online && !fresh ? ' STALE' : ''}`;
      c.host.textContent = `HOST ${s.arm}`;
      c.host.classList.toggle('armed', s.arm === 'ARMED');
      c.link.textContent = !online ? 'OFFLINE' : 'STALE';
      c.link.hidden = !s.connected || (online && fresh);
      c.sgReady.hidden = !gate.sg90OutputReady;
      c.clrStall.hidden = !gate.stall;
      c.clrStall.disabled = !s.canClearStall(c.finger.nodeId, nowMs);
      for (const b of flagBadges(n?.flags ?? 0)) (c.badges.get(b.name) as HTMLElement).hidden = !(online && b.active);
      c.readout.textContent = n
        ? `SG90 (rel°, cmd) ${fmt(n.sg90, 1)}  mcp ${fmt(n.mcp, 1)}  pip ${fmt(n.pip, 1)} deg | pwm ${n.pwma}/${n.pwmb} | rssi ${n.rssi} per ${fmt(n.per, 1)} age ${n.age}`
        : 'no telemetry';
      c.idle.disabled = !g.canIdle;
      c.pid.disabled = !gate.canSetMotionMode || s.sequenceBusy || mode === 'PID';
      c.raw.disabled = !gate.canSetMotionMode || s.sequenceBusy || mode === 'RAW';
      // Connected: each finger follows its own gate, so one faulted node never locks the healthy ones.
      const moveOk = s.connected ? gate.canControl : previewOk;
      for (const j of JOINTS) c.pairs[j].setDisabled(!moveOk);
      const rawOk = gate.canEditRaw;
      for (const i of [c.rawA, c.rawB, c.rawZero]) i.disabled = !rawOk;
      c.rawBox.hidden = !(rawOk || mode === 'RAW');
      // Leaving RAW (or any disarm/E-STOP/disconnect that drops the node out of RAW) resets the PWM inputs to 0.
      if (this.prevMode.get(c.finger.nodeId) === 'RAW' && (mode !== 'RAW' || !g.canMove)) {
        c.rawA.value = '0';
        c.rawB.value = '0';
      }
      this.prevMode.set(c.finger.nodeId, mode);
      // A blocked node must not keep PWM values that could be re-sent after it recovers.
      if (!g.canMove || (s.connected && !gate.canControl)) {
        c.rawA.value = '0';
        c.rawB.value = '0';
      }
    }
  }
}
