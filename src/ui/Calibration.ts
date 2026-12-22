// Tab 3 view: DOM bindings only. State and guards live in CalibrationController; hardware actions go through the
// HardwareSession facade.

import type { HandProfile } from '../core/profileSchema';
import { CAL_POINT_DEG_BY_AXIS, PROTOCOL_LIMITS, type CalAxis } from '../protocol/types';
import {
  CalibrationController,
  DEFAULT_PWM,
  MAX_CAL_PWM,
  NUDGE_MS,
  type CalibrationView,
  type StatusText,
  type TuneKind,
} from './calibrationController';
import { button, el, fmt } from './dom';
import type { HardwareSession } from './hardwareSession';

const AXIS_LABELS: Record<CalAxis, string> = { A: 'A: MCP 0/30/60/90°', B: 'B: PIP 0/45/90/115°' };
const STEPS = [
  '1. Sensor Inspect (CAL ENTER)',
  '2. Motion Unlock',
  '3. NUDGE / DIR',
  '4. CAP 4 Points',
  '5. CAL SAVE',
  '6. CAL EXIT',
];

function numInput(min: number, max: number, step: number, title: string): HTMLInputElement {
  const i = el('input', 'num');
  i.type = 'number';
  i.min = String(min);
  i.max = String(max);
  i.step = String(step);
  i.title = title;
  i.placeholder = title;
  return i;
}

function signSelect(title: string): HTMLSelectElement {
  const s = el('select');
  s.add(new Option(`${title} +1`, '1'));
  s.add(new Option(`${title} -1`, '-1'));
  s.title = title;
  return s;
}

const readNum = (i: HTMLInputElement): number => (i.value.trim() === '' ? NaN : Number(i.value));
const sign = (s: HTMLSelectElement): 1 | -1 => (s.value === '-1' ? -1 : 1);

function showStatus(e: HTMLElement, s: StatusText | null | undefined): void {
  e.textContent = s?.text ?? '';
  e.className = `hint status ${s?.level ?? 'info'}`;
}

export class Calibration {
  readonly points = [0, 1, 2, 3] as const;

  private readonly ctrl: CalibrationController;
  private readonly cleanups: Array<() => void> = [];
  private readonly renderers: Array<(v: CalibrationView) => void> = [];
  private readonly nodeSel = el('select');
  private readonly axisSel = el('select');
  private readonly pwmInput = numInput(1, MAX_CAL_PWM, 1, 'PWM magnitude');
  private jogPointer: number | null = null;
  private jogPointerType: string | null = null;
  private jogKey: string | null = null;
  private renderQueued = false;
  private disposed = false;

  constructor(
    container: HTMLElement,
    private readonly session: HardwareSession,
  ) {
    this.ctrl = new CalibrationController(session, () => this.queueRender());
    container.textContent = '';
    this.buildHeader(container);
    this.buildCalibration(container);
    this.buildTune(container);
    this.bindSafety();
  }

  private listen<T extends EventTarget>(target: T, type: string, fn: (e: Event) => void): void {
    target.addEventListener(type, fn);
    this.cleanups.push(() => target.removeEventListener(type, fn));
  }

  /** Deferred so a safety event (E-STOP is announced before STOP is written) never waits for DOM work. */
  private queueRender(): void {
    if (this.renderQueued || this.disposed) return;
    this.renderQueued = true;
    queueMicrotask(() => {
      this.renderQueued = false;
      if (!this.disposed) this.render();
    });
  }

  private buildHeader(container: HTMLElement): void {
    for (const a of ['A', 'B'] as const) this.axisSel.add(new Option(AXIS_LABELS[a], a));
    this.nodeSel.title = 'Node';
    this.axisSel.title = 'Axis';
    this.nodeSel.addEventListener('change', () => {
      if (!this.ctrl.selectNode(Number(this.nodeSel.value))) this.queueRender();
    });
    this.axisSel.addEventListener('change', () => this.ctrl.selectAxis(this.axisSel.value === 'B' ? 'B' : 'A'));

    const head = el('div', 'row');
    head.append(el('h2', '', 'Calibration & Tune'), el('span', 'spacer'), this.nodeSel, this.axisSel);
    const pills = el('div', 'row');
    const link = el('span', 'pill');
    const mode = el('span', 'pill');
    const failsafe = el('span', 'flag', 'FAILSAFE');
    const stallA = el('span', 'flag', 'STALL_A');
    const stallB = el('span', 'flag', 'STALL_B');
    pills.append(link, mode, failsafe, stallA, stallB);

    const sgRow = el('div', 'row');
    const sg = el('span', 'readout');
    const ready = el('span', 'badge', 'SG90 Ready');
    ready.title = 'SG90 output is driven (PID or RAW, fresh, no FAILSAFE). The angle is commanded, not measured.';
    const idle = button('IDLE', '', 'MODE IDLE: stops motion, clears a failsafe latch');
    idle.addEventListener('click', () => void this.ctrl.idle());
    sgRow.append(sg, ready, el('span', 'spacer'), idle);
    const idleStatus = el('div');
    container.append(head, pills, sgRow, idleStatus);

    this.renderers.push((v) => {
      const g = v.gate;
      const online = !!g?.online;
      this.nodeSel.value = String(v.nodeId ?? '');
      this.nodeSel.disabled = v.nodeLocked;
      this.axisSel.value = v.axis;
      link.textContent = !online ? 'OFFLINE' : g?.fresh ? 'ONLINE' : 'STALE';
      link.className = `pill ${!online ? 'offline' : g?.fresh ? 'online' : 'fault'}`;
      mode.textContent = `mode ${g?.mode ?? '-'}`;
      failsafe.hidden = !g?.failsafe;
      stallA.hidden = !(online && v.node?.statusFlags.STALL_A);
      stallB.hidden = !(online && v.node?.statusFlags.STALL_B);
      sg.textContent = `SG90 (rel°, cmd) ${online && v.node ? fmt(v.node.sg90, 1) : '-'}`;
      ready.hidden = !g?.sg90OutputReady;
      idle.disabled = !v.can.idle;
      showStatus(idleStatus, v.status.idle);
    });
  }

  private buildCalibration(container: HTMLElement): void {
    const box = el('div', 'card');
    box.append(el('h3', '', 'Sensor Inspect (Read-Only) & 4-Point LUT Calibration'));
    const steps = el('div', 'row steps');
    for (const s of STEPS) steps.append(el('span', 'badge', s));

    const enterRow = el('div', 'row');
    const enter = button('Sensor Inspect (CAL ENTER)');
    enter.addEventListener('click', () => void this.ctrl.enter());
    enterRow.append(enter);
    const hint = el('div', 'hint warn');

    const live = el('div', 'readout');
    const health = el('div', 'row');
    const [sensA, sensB, lutA, lutB] = [0, 1, 2, 3].map(() => el('span', 'pill'));
    health.append(sensA, sensB, lutA, lutB);
    const mask = el('div', 'row');
    const maskPills = this.points.map(() => el('span', 'pill'));
    mask.append(el('span', 'pair-label', 'CAP mask'), ...maskPills);

    const unlockLabel = el('label', 'field unlock');
    const unlock = el('input');
    unlock.type = 'checkbox';
    unlockLabel.append(unlock, el('span', '', 'Motion Unlock: the finger WILL move. Keep clear and keep E-STOP ready.'));
    unlock.addEventListener('change', () => {
      unlock.checked = this.ctrl.setMotionUnlock(unlock.checked);
    });

    this.pwmInput.value = String(DEFAULT_PWM);
    const jogRow = el('div', 'row');
    const jogMinus = this.jogButton(-1);
    const jogPlus = this.jogButton(1);
    jogRow.append(el('span', 'pair-label', 'JOG (hold)'), jogMinus, jogPlus, el('span', 'pair-label', 'PWM'), this.pwmInput);

    const nudgeRow = el('div', 'row');
    nudgeRow.append(el('span', 'pair-label', 'NUDGE (ms)'));
    const nudges: HTMLButtonElement[] = [];
    for (const ms of NUDGE_MS) {
      for (const d of [-1, 1] as const) {
        const b = button(`${d < 0 ? '-' : '+'}${ms}`);
        b.addEventListener('click', () => void this.ctrl.nudge(d, ms, Number(this.pwmInput.value)));
        nudges.push(b);
        nudgeRow.append(b);
      }
    }

    const dirRow = el('div', 'row');
    const motorSign = signSelect('motorSign');
    const sensorSign = signSelect('sensorSign');
    const applyDir = button('Apply DIR');
    applyDir.addEventListener('click', () => void this.ctrl.applyDir(sign(motorSign), sign(sensorSign)));
    dirRow.append(el('span', 'pair-label', 'DIR'), motorSign, sensorSign, applyDir);

    const capRow = el('div', 'row');
    capRow.append(el('span', 'pair-label', 'CAP'));
    const caps = this.points.map((i) => {
      const b = button('CAP');
      b.addEventListener('click', () => void this.ctrl.cap(CAL_POINT_DEG_BY_AXIS[this.ctrl.view().axis][i]));
      capRow.append(b);
      return b;
    });

    const saveRow = el('div', 'row');
    const save = button('CAL SAVE');
    const exit = button('CAL EXIT');
    save.addEventListener('click', () => void this.ctrl.saveCal());
    exit.addEventListener('click', () => void this.ctrl.exit());
    saveRow.append(save, exit);
    const note = el('div', 'hint', 'CAL SAVE persists LUT only (requires mask=0x0F). Use Tune SAVE for PID/PWM/LIM/STALL/DIR.');
    const status = el('div');

    box.append(steps, enterRow, hint, live, health, mask, unlockLabel, jogRow, nudgeRow, dirRow, capRow, saveRow, note, status);
    container.append(box);

    this.renderers.push((v) => {
      enter.disabled = !v.can.enter;
      hint.textContent = v.hint;
      const c = v.entry.lastCal;
      live.textContent = c
        ? `@CAL axis ${c.axis} cmd ${c.cmd} status ${c.status} plane ${c.plane} | bx ${fmt(c.bx, 3)} by ${fmt(c.by, 3)} bz ${fmt(c.bz, 3)} | deg ${fmt(c.deg, 2)}`
        : `No @CAL data yet for axis ${v.axis}`;
      const flags = v.gate?.online ? v.node?.statusFlags : undefined;
      const flag = (e: HTMLElement, name: string, ok: boolean | undefined, yes: string, no: string): void => {
        e.textContent = `${name} ${ok === undefined ? '-' : ok ? yes : no}`;
        e.className = `pill ${ok === undefined ? 'offline' : ok ? 'online' : 'fault'}`;
      };
      flag(sensA, 'SENS_A', flags?.SENS_A_OK, 'OK', 'FAIL');
      flag(sensB, 'SENS_B', flags?.SENS_B_OK, 'OK', 'FAIL');
      flag(lutA, 'CAL_A', flags?.CAL_A_VALID, 'VALID', 'INVALID');
      flag(lutB, 'CAL_B', flags?.CAL_B_VALID, 'VALID', 'INVALID');
      const angles = CAL_POINT_DEG_BY_AXIS[v.axis];
      for (const i of this.points) {
        const done = (v.entry.mask & (1 << i)) !== 0;
        maskPills[i].textContent = `${angles[i]}°${done ? ' ✓' : ''}`;
        maskPills[i].className = `pill ${done ? 'online' : 'offline'}`;
        caps[i].textContent = `CAP ${angles[i]}°${done ? ' ✓' : ''}`;
        caps[i].disabled = !v.can.cap;
      }
      unlock.checked = v.motionUnlock;
      unlock.disabled = !v.motionUnlock && !v.can.unlock;
      // A safety cancel can disable a held button, whose release event may then never arrive: drop the press lock.
      if (!v.jogActive) {
        this.jogPointer = null;
        this.jogPointerType = null;
        this.jogKey = null;
      }
      // A held button must stay enabled, otherwise its release events are not delivered.
      for (const b of [jogMinus, jogPlus]) b.disabled = !(v.can.motion || v.jogActive);
      for (const b of nudges) b.disabled = !v.can.motion;
      applyDir.disabled = !v.can.dirInCalib;
      save.disabled = !v.can.save;
      save.textContent = v.entry.savedOk ? 'CAL SAVE ✓' : 'CAL SAVE';
      exit.disabled = !v.can.exit;
      showStatus(status, v.status.cal);
    });
  }

  private buildTune(container: HTMLElement): void {
    const box = el('div', 'card');
    const title = el('h3');
    box.append(title);
    box.append(el('div', 'hint', 'Write-only parameters — Protocol P1 @TELEM does not read back current NVS values.'));
    const sendButtons: HTMLButtonElement[] = [];
    const form = (kind: TuneKind, fields: HTMLElement[], values: () => number[]): HTMLElement => {
      const row = el('div', 'row');
      const send = button(`Send ${kind}`);
      send.addEventListener('click', () => void this.ctrl.tune(kind, values()));
      sendButtons.push(send);
      row.append(el('span', 'pair-label', kind), ...fields, send);
      box.append(row);
      return row;
    };
    const numbers = (kind: TuneKind, inputs: HTMLInputElement[]): HTMLElement =>
      form(kind, inputs, () => inputs.map(readNum));
    numbers('PID', [numInput(0, 1000, 0.1, 'kp'), numInput(0, 1000, 0.1, 'ki'), numInput(0, 1000, 0.1, 'kd')]);
    numbers('PWM', [numInput(0, 1000, 1, 'min'), numInput(0, 1000, 1, 'max')]);
    const limInputs = [numInput(0, 115, 1, 'min°'), numInput(0, 115, 1, 'max°')];
    const limRange = el('span', 'hint');
    numbers('LIM', limInputs).append(limRange);
    numbers('STALL', [numInput(0, 1000, 1, 'pwm'), numInput(20, 5000, 10, 'ms')]);
    const motorSign = signSelect('motorSign');
    const sensorSign = signSelect('sensorSign');
    form('DIR', [motorSign, sensorSign], () => [sign(motorSign), sign(sensorSign)]);

    const stallRow = el('div', 'row');
    const clear = button('CLR STALL', '', 'CLRSTALL for the stalled axis only (A, then B if both are stalled)');
    clear.addEventListener('click', () => void this.ctrl.clearStall());
    const stallHint = el('span', 'hint warn');
    stallRow.append(clear, stallHint);
    const tuneStatus = el('div');

    const saveRow = el('div', 'row');
    const save = button('Tune SAVE', '', 'SAVE <id>: persists tuning to NVS (not the calibration LUT)');
    save.addEventListener('click', () => void this.ctrl.saveTune());
    saveRow.append(el('span', 'pair-label', 'NVS'), save);
    const nvsStatus = el('div');

    const sgRow = el('div', 'row');
    const { sgzeroMin, sgzeroMax } = PROTOCOL_LIMITS;
    const deg = numInput(sgzeroMin, sgzeroMax, 1, 'offset°');
    const sg = button('SGZERO → SAVE');
    sg.addEventListener('click', () => void this.ctrl.sgzeroAndSave(readNum(deg)));
    sgRow.append(el('span', 'pair-label', 'SG90 neutral'), deg, sg);
    const sgStatus = el('div');

    box.append(stallRow, tuneStatus, saveRow, nvsStatus, sgRow, sgStatus);
    container.append(box);

    this.renderers.push((v) => {
      title.textContent = `Tune: F${v.nodeId ?? '-'} axis ${v.axis} (${v.axis === 'A' ? 'MCP' : 'PIP'})`;
      for (const b of sendButtons) b.disabled = !v.can.tune;
      const range = this.ctrl.rangeFor(v.axis);
      limRange.textContent = `${range.min}..${range.max}°`;
      clear.disabled = !v.can.clearStall;
      stallHint.textContent = v.stallHint;
      save.disabled = !v.can.tune;
      sg.disabled = !v.can.sgzero;
      showStatus(tuneStatus, v.status.tune);
      showStatus(nvsStatus, v.status.nvs);
      showStatus(sgStatus, v.sgStatus);
    });
  }

  private jogButton(direction: 1 | -1): HTMLButtonElement {
    const b = button(direction < 0 ? 'JOG -' : 'JOG +', 'jog');
    const begin = (): void => {
      // A typed negative magnitude must never reverse the button's direction: 0 is refused by the controller.
      const magnitude = Number(this.pwmInput.value);
      void this.ctrl.beginJog(magnitude > 0 ? direction * magnitude : 0);
    };
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.jogPointer !== null || this.jogKey !== null) return;
      e.preventDefault();
      // preventDefault also blocks the focus change: left in the PWM box, Escape would not trigger E-STOP.
      b.focus({ preventScroll: true });
      // Touch pointers are captured implicitly, which would suppress pointerleave.
      if (b.hasPointerCapture(e.pointerId)) b.releasePointerCapture(e.pointerId);
      this.jogPointer = e.pointerId;
      this.jogPointerType = e.pointerType;
      begin();
    });
    b.addEventListener('pointerleave', (e) => {
      if (e.pointerId === this.jogPointer) this.endJog();
    });
    b.addEventListener('touchcancel', () => this.endJog());
    b.addEventListener('keydown', (e) => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      if (e.repeat || this.jogPointer !== null || this.jogKey !== null) return;
      this.jogKey = e.key;
      begin();
    });
    b.addEventListener('keyup', (e) => {
      if (e.key === this.jogKey) this.endJog();
    });
    b.addEventListener('blur', () => {
      if (this.jogKey !== null) this.endJog();
    });
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    return b;
  }

  private endJog(): void {
    this.jogPointer = null;
    this.jogPointerType = null;
    this.jogKey = null;
    this.ctrl.cancelMotion('release');
  }

  private bindSafety(): void {
    const pointerEnd = (e: Event): void => {
      if ((e as PointerEvent).pointerId === this.jogPointer) this.endJog();
    };
    const drop = (reason: 'blur' | 'hidden' | 'escape'): void => {
      this.jogPointer = null;
      this.jogPointerType = null;
      this.jogKey = null;
      this.ctrl.cancelMotion(reason);
    };
    this.listen(window, 'pointerup', pointerEnd);
    this.listen(window, 'pointercancel', pointerEnd);
    // Chorded mouse: releasing the primary button while another stays down fires no pointerup.
    this.listen(window, 'mouseup', (e) => {
      if (this.jogPointer !== null && this.jogPointerType === 'mouse' && (e as MouseEvent).button === 0) this.endJog();
    });
    this.listen(window, 'pointermove', (e) => {
      const pe = e as PointerEvent;
      if (pe.pointerId === this.jogPointer && pe.pointerType === 'mouse' && (pe.buttons & 1) === 0) this.endJog();
    });
    this.listen(window, 'blur', () => drop('blur'));
    this.listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') drop('hidden');
    });
    // On window, so the E-STOP bar's document listener has already run.
    this.listen(window, 'keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') drop('escape');
    });
    this.cleanups.push(
      this.session.subscribe((e) => {
        this.ctrl.onSessionEvent(e);
        this.queueRender();
      }),
      this.session.subscribeNodeEvents((ev) => this.ctrl.onNodeEvent(ev)),
    );
  }

  setProfile(profile: HandProfile): void {
    this.ctrl.setFingers(profile.fingers);
    const options = profile.fingers.length
      ? profile.fingers.map((f) => ({ id: f.nodeId, label: `${f.label} (F${f.nodeId})` }))
      : this.session.getNodeIds().map((id) => ({ id, label: `F${id}` }));
    this.nodeSel.textContent = '';
    for (const o of options) this.nodeSel.add(new Option(o.label, String(o.id)));
    this.ctrl.selectNode(options[0]?.id ?? null);
    this.render();
  }

  private render(nowMs?: number): void {
    const view = this.ctrl.view(nowMs);
    for (const r of this.renderers) r(view);
  }

  update(nowMs: number): void {
    this.ctrl.tick(nowMs);
    this.render(nowMs);
  }

  onHide(): void {
    this.jogPointer = null;
    this.jogPointerType = null;
    this.jogKey = null;
    this.ctrl.cancelMotion('hide');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.cleanups.splice(0)) off();
    this.ctrl.cancelMotion('dispose');
  }
}
