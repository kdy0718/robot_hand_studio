// App shell: persistent top bar, 4-tab bar, ONE viewport element (never reparented, so one WebGL context), tab panels
// and the status line. Tabs only toggle `hidden` on the side panels.

import { button, el } from './dom';

export type TabId = 'control' | 'layout' | 'calibration' | 'graph';

export const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: 'control', label: 'Control & Twin' },
  { id: 'layout', label: 'Layout Lab' },
  { id: 'calibration', label: 'Calibration & Tune' },
  { id: 'graph', label: 'Graph & CLI' },
];

export class AppShell {
  readonly topbar: HTMLElement;
  readonly viewport: HTMLElement;
  readonly panels = {} as Record<TabId, HTMLElement>;
  private readonly tabButtons = new Map<TabId, HTMLButtonElement>();
  private readonly status: HTMLElement;
  private readonly listeners = new Set<(t: TabId) => void>();
  private current: TabId = 'control';

  constructor(root: HTMLElement) {
    root.textContent = '';
    const shell = el('main', 'stage-shell');
    this.topbar = el('header', 'topbar');
    const tabbar = el('nav', 'tabbar');
    tabbar.setAttribute('role', 'tablist');
    const work = el('div', 'workspace');
    this.viewport = el('section', 'viewport');
    this.viewport.id = 'viewport';
    const side = el('aside', 'side');
    for (const t of TABS) {
      const b = button(t.label, 'tab');
      b.setAttribute('role', 'tab');
      b.addEventListener('click', () => this.setTab(t.id));
      tabbar.appendChild(b);
      this.tabButtons.set(t.id, b);
      const p = el('div', 'panel');
      p.setAttribute('role', 'tabpanel');
      p.hidden = t.id !== this.current;
      side.appendChild(p);
      this.panels[t.id] = p;
    }
    work.append(this.viewport, side);
    this.status = el('footer', 'statusline', 'Ready');
    this.status.id = 'statusline';
    shell.append(this.topbar, tabbar, work, this.status);
    root.appendChild(shell);
    this.setTab('control');
  }

  getTab(): TabId {
    return this.current;
  }

  onTab(cb: (t: TabId) => void): void {
    this.listeners.add(cb);
  }

  setTab(id: TabId): void {
    this.current = id;
    for (const [tid, b] of this.tabButtons) {
      b.setAttribute('aria-selected', String(tid === id));
      b.classList.toggle('active', tid === id);
      this.panels[tid].hidden = tid !== id;
    }
    for (const cb of [...this.listeners]) cb(id);
  }

  setStatus(text: string, error = false): void {
    this.status.textContent = text;
    this.status.classList.toggle('error', error);
  }
}
