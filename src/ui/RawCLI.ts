// Tab 4 console: a view of the HardwareSession console feed plus the allowlisted read-only commands.

import {
  CommandHistory,
  REJECTION_TEXT,
  classifyCommand,
  formatClock,
  hasLineBreak,
  visibleLines,
  type ConsoleLine,
} from './cliModel';
import { button, el } from './dom';
import type { HardwareSession } from './hardwareSession';
import type { ActionResult } from './safeAction';

const BLOCKED_NOTE =
  'Allowed: STATUS, HELP, ?, TELEM <1-5|ALL|OFF>. Blocked: SCAN, REBOOT, STOP, WIFI/OTA/CH/SET*, POS/RAW/MODE/CAL/PID/PWM/LIM/STALL/DIR/SGZERO/CLRSTALL/SAVE, DASH.';
const TELEM_OFF_WARNING =
  'TELEM OFF stops telemetry hub-wide: other observers lose data, freshness checks mark nodes STALE (motion controls lock) and the Realtime Graph stops.';

export class RawCLI {
  private readonly authority = el('span', 'badge');
  private readonly showTelem = el('input');
  private readonly pauseBtn = button('Pause scroll');
  private readonly log = el('div', 'console');
  private readonly input = el('input', 'cli-input');
  private readonly confirmBar = el('div', 'confirm');
  private readonly status = el('div', 'hint status');
  private readonly history = new CommandHistory();
  private readonly rows = new Map<number, HTMLElement>();
  private readonly unsub: () => void;
  private paused = false;
  private dirty = true;
  private wasVisible = false;

  constructor(
    container: HTMLElement,
    private readonly session: HardwareSession,
  ) {
    this.showTelem.type = 'checkbox';
    const telemLabel = el('label', 'field');
    telemLabel.append(this.showTelem, el('span', '', 'Show @TELEM'));
    this.showTelem.addEventListener('change', () => {
      this.dirty = true;
      this.update();
    });
    this.pauseBtn.addEventListener('click', () => {
      this.paused = !this.paused;
      this.pauseBtn.textContent = this.paused ? 'Resume scroll' : 'Pause scroll';
      this.pauseBtn.setAttribute('aria-pressed', String(this.paused));
    });
    const clear = button('Clear', '', 'Clear the console display only');
    clear.addEventListener('click', () => {
      this.session.clearConsole();
      this.dirty = true;
      this.update();
    });
    const head = el('div', 'row');
    head.append(el('h2', '', 'Raw CLI'), this.authority, el('span', 'spacer'), telemLabel, this.pauseBtn, clear);
    container.append(head, this.log);
    this.buildInput(container);

    this.unsub = session.subscribeConsole((line) => {
      if (this.showTelem.checked || !line.isTelem) this.dirty = true;
    });
    this.update();
  }

  private buildInput(container: HTMLElement): void {
    this.input.type = 'text';
    this.input.autocomplete = 'off';
    this.input.spellcheck = false;
    this.input.placeholder = 'command';
    this.input.addEventListener('keydown', (e) => this.onKey(e));
    // A text input silently strips line breaks, so a multiline paste or drop is refused before that can happen.
    const refuseMultiline = (e: Event, data: DataTransfer | null): void => {
      if (!hasLineBreak(data?.getData('text') ?? '')) return;
      e.preventDefault();
      this.say(REJECTION_TEXT.multiline, true);
    };
    this.input.addEventListener('paste', (e) => refuseMultiline(e, e.clipboardData));
    this.input.addEventListener('drop', (e) => refuseMultiline(e, e.dataTransfer));
    const send = button('Send');
    send.addEventListener('click', () => this.submit());
    const tx = el('div', 'row');
    tx.append(this.input, send);

    const quick = el('div', 'row');
    const quickButton = (label: string, action: () => Promise<ActionResult<void>>): void => {
      const b = button(label);
      b.addEventListener('click', () => void this.run(label, action()));
      quick.append(b);
    };
    quickButton('STATUS', () => this.session.requestStatus());
    quickButton('TELEM ALL', () => this.session.requestTelem('ALL'));
    quickButton('HELP', () => this.session.sendRawCommand('HELP'));

    const confirm = button('Send TELEM OFF');
    const cancel = button('Cancel');
    confirm.addEventListener('click', () => {
      this.confirmBar.hidden = true;
      void this.run('TELEM OFF', this.session.sendRawCommand('TELEM OFF'));
    });
    cancel.addEventListener('click', () => {
      this.confirmBar.hidden = true;
      this.say('TELEM OFF cancelled: nothing was sent.');
    });
    this.confirmBar.append(el('span', '', TELEM_OFF_WARNING), confirm, cancel);
    this.confirmBar.hidden = true;
    container.append(tx, quick, this.confirmBar, this.status, el('div', 'hint', BLOCKED_NOTE));
  }

  private say(text: string, error = false): void {
    this.status.textContent = text;
    this.status.className = `hint status ${error ? 'error' : 'info'}`;
  }

  private async run(what: string, action: Promise<ActionResult<void>>): Promise<void> {
    const r = await action;
    if (r.ok) this.say(`${what}: sent`);
    else this.say(`${what} refused (${r.code}): ${r.message}`, true);
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const v = this.input.value;
      this.input.value = e.key === 'ArrowUp' ? this.history.prev(v) : this.history.next(v);
    } else if (e.key === 'Enter' && !e.repeat && !e.isComposing) {
      e.preventDefault();
      this.submit();
    }
  }

  private submit(): void {
    const text = this.input.value;
    const check = classifyCommand(text, this.session.authority);
    this.confirmBar.hidden = true;
    if (!check.ok) {
      // Admin lines may carry credentials: never kept in history and removed from the field.
      if (check.reason === 'admin') this.input.value = '';
      else if (check.reason !== 'multiline') this.history.push(text.trim());
      this.say(REJECTION_TEXT[check.reason], true);
      return;
    }
    this.history.push(check.normalized);
    this.input.value = '';
    if (check.requiresConfirm) {
      this.confirmBar.hidden = false;
      this.say('TELEM OFF needs confirmation.');
      return;
    }
    void this.run(check.normalized, this.session.sendRawCommand(check.normalized));
  }

  private row(line: ConsoleLine): HTMLElement {
    const error = line.dir === 'rx' && /^(?:ERR|WARN)\b/.test(line.text);
    const tag = error ? 'ERR' : line.dir.toUpperCase();
    return el('div', `line ${line.dir}${error ? ' err' : ''}`, `${formatClock(line.atMs)} ${tag} ${line.text}`);
  }

  update(): void {
    try {
      this.draw();
    } catch (err) {
      this.say(`Console error: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }

  private draw(): void {
    const authority = this.session.authority;
    this.authority.textContent = authority === 'local' ? 'LOCAL' : 'OBSERVE_ONLY';
    if (authority !== 'local' || !this.session.connected) this.confirmBar.hidden = true;
    // Scrolling has no effect while the tab is hidden: redraw once when the log becomes visible again.
    const visible = this.log.clientHeight > 0;
    if (visible && !this.wasVisible) this.dirty = true;
    this.wasVisible = visible;
    if (!this.dirty) return;
    this.dirty = false;
    const lines = visibleLines(this.session.getConsoleLines(), this.showTelem.checked);
    // Incremental: drop evicted / filtered rows, then insert the missing ones in order.
    const wanted = new Set(lines.map((l) => l.seq));
    for (const [seq, node] of this.rows) {
      if (wanted.has(seq)) continue;
      node.remove();
      this.rows.delete(seq);
    }
    let after: ChildNode | null = this.log.firstChild;
    for (const l of lines) {
      let node = this.rows.get(l.seq);
      if (!node) {
        node = this.row(l);
        this.rows.set(l.seq, node);
        this.log.insertBefore(node, after);
      } else after = node.nextSibling;
    }
    if (!this.paused) this.log.scrollTop = this.log.scrollHeight;
  }

  dispose(): void {
    this.unsub();
    this.rows.clear();
  }
}
