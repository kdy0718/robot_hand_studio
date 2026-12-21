// Persistent top bar (all tabs): transport, connection, authority, arming, global E-STOP and the node strip.
// E-STOP is never disabled by any state. All hardware actions go through the HardwareSession facade.

import type { HardwareSession } from './hardwareSession';
import { button, el } from './dom';
import { TRANSPORT_DESCRIPTORS, BAUD_PRESETS, findDescriptor } from './transportRegistry';
import { computeGates, nodePill, shouldEscapeTriggerEstop } from './uiGating';
import type { TransportKind } from '../transport/types';

export interface EstopBarHost {
  session: HardwareSession;
  /** Active profile fingers (drives the node strip and the mock hand's node ids). */
  getFingers(): Array<{ nodeId: number; label: string }>;
  /** Halts LOCAL playback immediately (poseEngine.emergencyStop + streamer clear). Called before the hardware STOP. */
  onLocalEstop(): void;
}

export class EstopBar {
  private readonly estop = button('E-STOP', 'estop', 'Emergency stop (Esc). Always enabled.');
  private readonly transportSel = el('select');
  private readonly baudSel = el('select');
  private readonly connectBtn = button('Connect');
  private readonly connState = el('span', 'badge', 'DISCONNECTED');
  private readonly authSel = el('select');
  private readonly observeBadge = el('span', 'badge observe', 'OBSERVE ONLY');
  private readonly armBadge = el('span', 'badge', 'DISARMED');
  private readonly armBtn = button('ARM MOTION');
  private readonly resumeBtn = button('Resume preview', '', 'Clear the local E-STOP latch (offline preview only)');
  private readonly strip = el('div', 'nodestrip');
  private readonly stopNote = el('span', 'stopnote');
  private keydownHandler: ((ev: KeyboardEvent) => void) | null = null;
  private unsubSession: (() => void) | null = null;

  constructor(
    container: HTMLElement,
    private readonly host: EstopBarHost,
  ) {
    for (const d of TRANSPORT_DESCRIPTORS) {
      const o = new Option(d.label, d.kind);
      const av = d.available();
      if (!av.ok) {
        o.disabled = true;
        o.title = av.reason ?? '';
      }
      this.transportSel.add(o);
    }
    this.transportSel.title = 'Transport';
    for (const b of BAUD_PRESETS) this.baudSel.add(new Option(String(b), String(b)));
    this.baudSel.title = 'Baud rate (Web Serial)';
    this.authSel.add(new Option('Local control', 'local'));
    this.authSel.add(new Option('Observe only', 'observe_only'));
    this.authSel.title = 'Control authority';
    container.append(
      el('h1', '', 'Robot Hand Studio'),
      this.transportSel, this.baudSel, this.connectBtn, this.connState,
      this.authSel, this.observeBadge, this.armBadge, this.armBtn, this.resumeBtn,
      el('span', 'spacer'), this.stopNote, this.strip, this.estop,
    );
    this.bind();
    this.refresh();
  }

  private bind(): void {
    const s = this.host.session;
    // E-STOP: local halt first, then the facade. Both run synchronously inside the click / keydown.
    // A local playback/UI exception must never prevent the hardware STOP: it is dispatched from `finally`.
    const fireEstop = (): void => {
      let localErr: unknown = null;
      try {
        this.host.onLocalEstop();
      } catch (err) {
        localErr = err;
      } finally {
        void s.emergencyStop();
      }
      if (localErr !== null) {
        s.reportError(`Local E-STOP handler error: ${localErr instanceof Error ? localErr.message : String(localErr)}`);
      }
    };
    this.estop.addEventListener('click', fireEstop);
    this.keydownHandler = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape' || ev.repeat) return;
      if (!shouldEscapeTriggerEstop(ev.target as HTMLElement | null)) return;
      fireEstop();
    };
    document.addEventListener('keydown', this.keydownHandler);
    const reconfigure = (): void => {
      const kind = this.transportSel.value as TransportKind;
      const err = s.configure(kind, this.host.getFingers().map((f) => f.nodeId), Number(this.baudSel.value));
      if (err) s.reportError(err);
      this.refresh();
    };
    this.transportSel.addEventListener('change', reconfigure);
    this.baudSel.addEventListener('change', reconfigure);
    this.connectBtn.addEventListener('click', () => {
      void (s.connected ? s.disconnect() : s.connect());
    });
    this.authSel.addEventListener('change', () => {
      void s.setAuthority(this.authSel.value === 'observe_only' ? 'observe_only' : 'local').then(() => this.refresh());
    });
    this.armBtn.addEventListener('click', () => {
      void (s.arm === 'ARMED' ? s.disarmMotion() : s.armMotion());
    });
    this.resumeBtn.addEventListener('click', () => s.resumeLocal());
    this.unsubSession = s.subscribe((e) => {
      if (e.type === 'estop') {
        if (e.phase === 'pending') {
          this.stopNote.textContent = 'STOP: awaiting hub ACK';
          this.stopNote.classList.toggle('error', false);
        } else if (e.phase === 'confirmed') {
          this.stopNote.textContent = 'last STOP: confirmed';
          this.stopNote.classList.toggle('error', false);
        } else if (e.phase === 'unconfirmed') {
          this.stopNote.textContent = `STOP NOT CONFIRMED${e.detail ? ` (${e.detail})` : ''}`;
          this.stopNote.classList.toggle('error', true);
        } else {
          this.stopNote.textContent = 'E-STOP: local preview halted';
          this.stopNote.classList.toggle('error', false);
        }
      } else if (e.type === 'estopCleared' && this.stopNote.textContent === 'E-STOP: local preview halted') {
        this.stopNote.textContent = '';
      }
      this.refresh();
    });
  }

  /** Removes the document-level Escape listener and the session subscription (idempotent). */
  dispose(): void {
    if (this.keydownHandler) document.removeEventListener('keydown', this.keydownHandler);
    this.keydownHandler = null;
    this.unsubSession?.();
    this.unsubSession = null;
  }
  /** Re-renders every state-dependent element (cheap; called on every session event and node update). */
  refresh(): void {
    const s = this.host.session;
    const g = computeGates({ connected: s.connected, authority: s.authority, arm: s.arm, estopped: s.estopped });
    // Re-sync the selectors first so a refused configure() reverts them to the session's real transport / baud.
    this.transportSel.value = s.transportKind;
    this.baudSel.value = String(s.baudRate);
    const d = findDescriptor(this.transportSel.value as TransportKind);
    this.estop.disabled = false; // E-STOP is never gated
    this.baudSel.hidden = !d?.supportsBaud;
    this.transportSel.disabled = s.connected || s.connecting;
    this.baudSel.disabled = s.connected || s.connecting;
    this.connectBtn.disabled = s.connecting;
    this.connectBtn.textContent = s.connected ? 'Disconnect' : 'Connect';
    this.connState.textContent = s.connected ? 'CONNECTED' : 'DISCONNECTED';
    this.authSel.value = s.authority;
    this.observeBadge.hidden = !g.observeOnly;
    this.armBadge.textContent = s.arm;
    this.armBadge.classList.toggle('armed', s.arm === 'ARMED');
    this.armBtn.textContent = s.arm === 'ARMED' ? 'DISARM' : 'ARM MOTION';
    this.armBtn.disabled = !(g.canArm || g.canDisarm);
    this.armBtn.title =
      s.arm === 'ARMED'
        ? 'DISARM drops buffered setpoints. It does NOT stop the hand (use E-STOP or IDLE).'
        : 'Enable POS/RAW/MODE PID|RAW. Requires a connection and local authority.';
    this.resumeBtn.hidden = !(s.estopped && !s.connected);
    this.renderStrip();
  }

  private renderStrip(): void {
    const now = performance.now();
    this.strip.textContent = '';
    for (const f of this.host.getFingers()) {
      const n = this.host.session.connected ? this.host.session.store.get(f.nodeId) : undefined;
      const p = nodePill(
        { id: f.nodeId, label: `F${f.nodeId}`, online: n?.online ?? false, mode: n?.mode ?? '?', flags: n?.flags ?? 0, lastTelemMs: n?.lastTelemMs ?? null },
        now,
      );
      const pill = el('span', `pill ${p.state}`, p.text);
      pill.title = f.label;
      this.strip.appendChild(pill);
    }
  }
}
