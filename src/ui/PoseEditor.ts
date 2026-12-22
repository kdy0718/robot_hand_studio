// Tab 1 pose editor: profile selector, mesh reload, presets, speed, ghost overlay, custom poses and pose JSON.
// It talks to PoseEngine / viewer through the host; it never touches the arbiter or a transport.

import type { PoseTargets } from '../core/profileSchema';
import { button, downloadText, el } from './dom';

export interface PoseEditorHost {
  profiles: ReadonlyArray<{ id: string; label: string }>;
  getProfileId(): string;
  /** Switch profile (refused while connected: the caller reports why and returns false). */
  selectProfile(id: string): Promise<boolean>;
  reloadMeshes(): Promise<number>;
  listPresets(): Array<{ id: string; name: string }>;
  applyPreset(id: string): boolean;
  applyTargets(targets: PoseTargets): boolean;
  getMaxDegPerSec(): number;
  setMaxDegPerSec(v: number): void;
  setGhostVisible(v: boolean): void;
  getCurrentTargets(): PoseTargets;
  setCustom(name: string, targets: PoseTargets): void;
  getCustom(name: string): PoseTargets | undefined;
  listCustom(): string[];
  exportPoseJson(name: string, targets: PoseTargets): string;
  importPoseJson(text: string): { name: string; targets: PoseTargets };
  say(text: string, error?: boolean): void;
  /** True when the session is connected (profile cannot change). */
  isConnected(): boolean;
}

export class PoseEditor {
  private readonly profileSel = el('select');
  private readonly presetSel = el('select');
  private readonly customSel = el('select');
  private readonly speed = el('input', 'num');
  private readonly ghost = button('Ghost Target');
  private readonly nameInput = el('input');
  private readonly fileInput = el('input');
  private readonly reloadBtn = button('Reload Meshes');
  private readonly saveBtn = button('Save pose');
  private readonly applyCustomBtn = button('Apply');
  private readonly exportBtn = button('Export JSON');
  private readonly importBtn = button('Import JSON');

  constructor(
    container: HTMLElement,
    private readonly host: PoseEditorHost,
  ) {
    for (const p of host.profiles) this.profileSel.add(new Option(p.label, p.id));
    this.profileSel.value = host.getProfileId();
    this.speed.type = 'number';
    this.speed.min = '5';
    this.speed.max = '360';
    this.speed.step = '5';
    this.speed.value = String(host.getMaxDegPerSec());
    this.speed.title = 'Motion speed limit (deg/s)';
    this.ghost.setAttribute('aria-pressed', 'true');
    this.nameInput.type = 'text';
    this.nameInput.placeholder = 'pose name';
    this.nameInput.maxLength = 40;
    this.fileInput.type = 'file';
    this.fileInput.accept = 'application/json,.json';
    this.fileInput.hidden = true;
    const row = (label: string, ...nodes: HTMLElement[]): HTMLElement => {
      const r = el('div', 'row');
      r.append(el('span', 'pair-label', label), ...nodes);
      return r;
    };
    container.append(
      el('h2', '', 'Pose Editor'),
      row('Profile', this.profileSel, this.reloadBtn),
      row('Preset', this.presetSel),
      row('Speed deg/s', this.speed, this.ghost),
      row('Custom', this.nameInput, this.saveBtn),
      row('Saved', this.customSel, this.applyCustomBtn),
      row('Pose JSON', this.exportBtn, this.importBtn, this.fileInput),
    );
    this.refreshLists();
    this.bind();
  }

  private bind(): void {
    const h = this.host;
    this.profileSel.addEventListener('change', () => {
      void h.selectProfile(this.profileSel.value).then((ok) => {
        if (!ok) this.profileSel.value = h.getProfileId();
        else this.refreshLists();
      });
    });
    this.reloadBtn.addEventListener('click', () => {
      void h.reloadMeshes().then(
        (n) => h.say(`Reloaded meshes: ${n} STL replaced primitives`),
        (e) => h.say(`Mesh reload failed: ${e instanceof Error ? e.message : String(e)}`, true),
      );
    });
    this.presetSel.addEventListener('change', () => {
      if (!h.applyPreset(this.presetSel.value)) h.say('Preset not applied (E-STOP, observe-only, DISARMED or no controllable finger)', true);
    });
    this.speed.addEventListener('change', () => {
      const raw = this.speed.value.trim();
      const v = Number(raw);
      if (raw === '' || !Number.isFinite(v) || v <= 0) {
        this.speed.value = String(h.getMaxDegPerSec());
        h.say('Speed limit must be a positive number (5..360 deg/s)', true);
        return;
      }
      h.setMaxDegPerSec(Math.min(360, Math.max(5, v)));
      this.speed.value = String(h.getMaxDegPerSec());
    });
    this.ghost.addEventListener('click', () => {
      const on = this.ghost.getAttribute('aria-pressed') !== 'true';
      this.ghost.setAttribute('aria-pressed', String(on));
      h.setGhostVisible(on);
    });
    this.saveBtn.addEventListener('click', () => {
      const n = this.nameInput.value.trim();
      if (!n) return h.say('Enter a pose name first', true);
      h.setCustom(n, h.getCurrentTargets());
      this.refreshLists();
      this.customSel.value = n;
      h.say(`Saved pose '${n}'`);
    });
    this.applyCustomBtn.addEventListener('click', () => {
      const t = h.getCustom(this.customSel.value);
      if (!t) return h.say('No saved pose selected', true);
      if (!h.applyTargets(t)) h.say('Pose not applied (E-STOP, observe-only, DISARMED or no controllable finger)', true);
    });
    this.exportBtn.addEventListener('click', () => {
      const n = this.nameInput.value.trim() || this.customSel.value || 'pose';
      downloadText(`${n.replace(/[^\w-]+/g, '_')}.pose.json`, h.exportPoseJson(n, h.getCurrentTargets()));
    });
    this.importBtn.addEventListener('click', () => this.fileInput.click());
    this.fileInput.addEventListener('change', () => void this.importFile());
  }

  /** Rebuilds the preset / custom dropdowns, keeping the current selection when it still exists. */
  refreshLists(): void {
    const prevPreset = this.presetSel.value;
    const prevCustom = this.customSel.value;
    this.presetSel.length = 0;
    for (const p of this.host.listPresets()) this.presetSel.add(new Option(p.name, p.id));
    this.customSel.length = 0;
    for (const n of this.host.listCustom()) this.customSel.add(new Option(n, n));
    if (Array.from(this.presetSel.options).some((o) => o.value === prevPreset)) this.presetSel.value = prevPreset;
    if (Array.from(this.customSel.options).some((o) => o.value === prevCustom)) this.customSel.value = prevCustom;
    this.syncConnectionState();
  }

  /** Cheap per-session-event update: profile selector value + lock state only (dropdown selections untouched). */
  syncConnectionState(): void {
    this.profileSel.value = this.host.getProfileId();
    const locked = this.host.isConnected();
    this.profileSel.disabled = locked;
    this.profileSel.title = locked ? 'Disconnect to change the profile' : '';
  }

  private async importFile(): Promise<void> {
    const f = this.fileInput.files?.[0];
    this.fileInput.value = '';
    if (!f) return;
    try {
      const { name, targets } = this.host.importPoseJson(await f.text());
      this.host.setCustom(name, targets);
      this.refreshLists();
      this.customSel.value = name;
      this.host.say(`Imported pose '${name}'`);
    } catch (err) {
      this.host.say(`Import failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }
}
