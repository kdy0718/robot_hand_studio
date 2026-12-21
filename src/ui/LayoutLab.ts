// Tab 2 Layout Lab: thin DOM binding over LayoutDraftController + LayoutAnalysisScheduler.
// HARD INVARIANT: no arbiter, no transport. Edits mutate only a cloned draft and drive local FK / analysis.

import type { InterferenceResult, SnapshotComparisonRow, TestObject, WorkspaceResult } from '../analysis/graspAnalyzer';
import { FLEX_MAX_DEG, FLEX_MIN_DEG, type HandProfile, type PoseTargets } from '../core/profileSchema';
import { button, downloadText, el, fmt, numberPair, type NumberPair } from './dom';
import { LayoutAnalysisScheduler, type AnalysisRunner, type CompareState, type LiveState } from './layoutAnalysis';
import { EDITABLE_JOINTS, LayoutDraftController, type EditResult } from './layoutLabController';

/** Structural subset of HandViewer used by Layout Lab. */
export interface LayoutViewerPort {
  setProfile(p: HandProfile): void;
  setGhostTarget(t: PoseTargets | null): void;
  setWorkspaceOverlay(r: WorkspaceResult | null): void;
  setTestObject(o: TestObject | null): void;
  setInterferenceRings(r: InterferenceResult | null): void;
}

export interface LayoutLabHost {
  viewer: LayoutViewerPort;
  baseProfiles: ReadonlyArray<{ id: string; label: string }>;
  initialBase: HandProfile;
  loadBase(id: string): Promise<HandProfile>;
  live: AnalysisRunner;
  compare: AnalysisRunner;
  say(text: string, error?: boolean): void;
}

export class LayoutLab {
  private readonly ctl: LayoutDraftController;
  private readonly sched: LayoutAnalysisScheduler;
  private active = false;
  private profileDirty = true;
  private overlayDirty = true;
  private workspaceOn = false;
  private loadToken = 0;
  private liveState: LiveState = { pending: false, metrics: { workspace: null, grasp: null }, error: null };
  private compareRows: SnapshotComparisonRow[] | null = null;
  private compareErr: string | null = null;
  private syncers: Array<(force?: boolean) => void> = [];
  private readonly fingerBox = el('div', 'lab-fingers');
  private readonly globalBox = el('div', 'lab-global');
  private readonly previewBox = el('div', 'lab-preview');
  private readonly metricsEl = el('div', 'metrics');
  private readonly snapBox = el('div', 'lab-snaps');
  private readonly baseSel = el('select');
  private readonly presetSel = el('select');
  private readonly wsBtn = button('Workspace Overlay');
  private readonly objBtn = button('Test Object');
  private readonly nameInput = el('input');

  constructor(
    container: HTMLElement,
    private readonly host: LayoutLabHost,
  ) {
    this.ctl = new LayoutDraftController(host.initialBase);
    this.sched = new LayoutAnalysisScheduler({
      live: host.live,
      compare: host.compare,
      onLive: (s) => this.onLive(s),
      onCompare: (s) => this.onCompare(s),
    });
    for (const p of host.baseProfiles) this.baseSel.add(new Option(p.label, p.id));
    this.baseSel.value = host.initialBase.id;
    this.wsBtn.setAttribute('aria-pressed', 'false');
    this.objBtn.setAttribute('aria-pressed', 'false');
    this.nameInput.type = 'text';
    this.nameInput.placeholder = 'snapshot name';
    this.nameInput.maxLength = 40;
    const reset = button('Reset Draft', '', 'Restore the loaded base profile');
    const exportBtn = button('Export Profile JSON', '', 'Validate with parseHandProfile, then download');
    const saveSnap = button('Save snapshot');
    const top = el('div', 'row');
    top.append(el('span', 'pair-label', 'Base'), this.baseSel, reset, exportBtn);
    const toggles = el('div', 'row');
    toggles.append(this.wsBtn, this.objBtn);
    const snapRow = el('div', 'row');
    snapRow.append(this.nameInput, saveSnap);
    const note = el('div', 'hint', 'Draft only: nothing on this tab is ever sent to hardware.');
    container.append(el('h2', '', 'Layout Lab'), note, top, toggles, this.metricsEl, this.previewBox, this.globalBox, this.fingerBox, el('h3', '', 'Snapshots'), snapRow, this.snapBox);

    this.baseSel.addEventListener('change', () => void this.switchBase(this.baseSel.value));
    reset.addEventListener('click', () => {
      this.ctl.resetDraft();
      this.rebuild();
      this.changed();
      host.say('Draft reset to the loaded base profile');
    });
    exportBtn.addEventListener('click', () => {
      const r = this.ctl.exportProfileJson();
      if (!r.ok) return host.say(`Export refused: ${r.error}`, true);
      downloadText(r.filename, r.json);
      host.say(`Exported ${r.filename}`);
    });
    this.wsBtn.addEventListener('click', () => {
      this.workspaceOn = this.wsBtn.getAttribute('aria-pressed') !== 'true';
      this.wsBtn.setAttribute('aria-pressed', String(this.workspaceOn));
      this.overlayDirty = true;
    });
    this.objBtn.addEventListener('click', () => {
      const on = this.objBtn.getAttribute('aria-pressed') !== 'true';
      this.objBtn.setAttribute('aria-pressed', String(on));
      this.ctl.setTestObjectEnabled(on);
      this.overlayDirty = true;
      this.sched.scheduleLive(this.ctl.draft, this.ctl.getTestObject());
    });
    this.presetSel.addEventListener('change', () => this.applyPreviewEdit(this.ctl.selectPreviewPreset(this.presetSel.value), true));
    saveSnap.addEventListener('click', () => {
      const r = this.ctl.saveSnapshot(this.nameInput.value);
      if (!r.ok) return host.say(`Snapshot refused: ${r.error}`, true);
      this.nameInput.value = '';
      this.afterSnapshotChange();
    });
    this.rebuild();
    this.renderMetrics();
    this.renderSnapshots();
  }

  // ---- viewer / analysis plumbing ---------------------------------------------------------------

  /** Called when the Layout Lab tab becomes (in)active; the single viewer is re-pointed at the draft. */
  setActive(active: boolean): void {
    this.active = active;
    if (active) {
      this.profileDirty = true;
      this.overlayDirty = true;
      this.sched.scheduleLive(this.ctl.draft, this.ctl.getTestObject());
      this.sched.runCompare(this.ctl.getCompareSnapshots());
    }
  }

  /** Per-frame hook (cheap): coalesces rig rebuilds and overlay updates to at most one per frame. */
  frame(): void {
    if (!this.active) return;
    const v = this.host.viewer;
    if (this.profileDirty) {
      this.profileDirty = false;
      v.setProfile(this.ctl.draft); // clears overlays + ghost, so overlays are re-applied below
      this.overlayDirty = true;
    }
    if (this.overlayDirty) {
      this.overlayDirty = false;
      v.setGhostTarget(this.ctl.getPreviewPose());
      v.setInterferenceRings(this.ctl.getInterference());
      v.setWorkspaceOverlay(this.workspaceOn ? this.liveState.metrics.workspace : null);
      v.setTestObject(this.ctl.getTestObject());
    }
  }

  /** The preview pose the viewer should show as the actual pose while this tab is active. */
  getPreviewPose(): PoseTargets {
    return this.ctl.getPreviewPose();
  }

  getController(): LayoutDraftController {
    return this.ctl;
  }

  private changed(): void {
    this.profileDirty = true;
    this.overlayDirty = true;
    this.sched.scheduleLive(this.ctl.draft, this.ctl.getTestObject());
    this.renderMetrics();
  }

  private applyEdit(r: EditResult, reclamped: boolean): void {
    if (!r.ok) {
      this.host.say(`Layout edit rejected: ${r.error}`, true);
      this.syncAll(true); // force the inputs (even a focused one) back to the accepted values
      return;
    }
    if (reclamped) this.syncAll();
    this.changed();
  }

  /** Preview-only edits (preset / angle sliders): update ghost + FK overlay without a rig rebuild or analysis rerun. */
  private applyPreviewEdit(r: EditResult, syncControls: boolean): void {
    if (!r.ok) {
      this.host.say(`Layout edit rejected: ${r.error}`, true);
      this.syncAll(true);
      return;
    }
    if (syncControls) this.syncAll();
    this.overlayDirty = true;
  }

  private syncAll(force = false): void {
    for (const s of this.syncers) s(force);
  }

  private onLive(s: LiveState): void {
    this.liveState = s;
    if (s.error) this.host.say(`Analysis failed: ${s.error}`, true);
    if (!s.pending) this.overlayDirty = true;
    this.renderMetrics();
  }

  private onCompare(s: CompareState): void {
    this.compareRows = s.rows;
    this.compareErr = s.error;
    if (s.error) this.host.say(`Comparison failed: ${s.error}`, true);
    this.renderSnapshots();
  }

  private async switchBase(id: string): Promise<void> {
    const token = ++this.loadToken;
    try {
      const p = await this.host.loadBase(id);
      if (token !== this.loadToken) return;
      this.ctl.loadBase(p);
      this.rebuild();
      this.changed();
      this.host.say(`Layout Lab base: ${p.name}`);
    } catch (err) {
      if (token === this.loadToken) this.host.say(`Base profile load failed: ${err instanceof Error ? err.message : String(err)}`, true);
      this.baseSel.value = this.ctl.baseProfile.id;
    }
  }

  // ---- control panels ------------------------------------------------------------------------------

  private pair(label: string, lo: number, hi: number, step: number, get: () => number, set: (v: number) => EditResult, reclamp = false): NumberPair {
    const p = numberPair(label, lo, hi, step, (v) => this.applyEdit(set(v), reclamp));
    const sync = (force = false): void => p.set(get(), force);
    this.syncers.push(sync);
    sync();
    return p;
  }

  private rebuild(): void {
    this.syncers = [];
    this.fingerBox.textContent = '';
    this.globalBox.textContent = '';
    this.previewBox.textContent = '';
    const draft = (): HandProfile => this.ctl.draft;
    const fingerOf = (id: number) => draft().fingers.find((f) => f.nodeId === id);

    // Palm + clearance
    this.globalBox.append(el('h3', '', 'Palm & clearance (mm)'));
    (['W', 'D', 'H'] as const).forEach((n, i) => {
      const ax = i as 0 | 1 | 2;
      this.globalBox.appendChild(
        this.pair(`Palm ${n}`, 10, 250, 1, () => draft().palm.fallbackDimensionsMm[ax], (v) => this.ctl.setPalmDimension(ax, v)).root,
      );
    });
    this.globalBox.appendChild(
      this.pair('Clearance', 0, 80, 0.5, () => draft().moduleClearanceMm, (v) => this.ctl.setModuleClearance(v)).root,
    );

    // Preview preset + angles (local only)
    this.presetSel.length = 0;
    for (const p of draft().presets) this.presetSel.add(new Option(p.name, p.id));
    this.presetSel.value = this.ctl.getPreviewPresetId();
    const presetRow = el('div', 'row');
    presetRow.append(el('span', 'pair-label', 'Preview preset'), this.presetSel);
    this.previewBox.append(el('h3', '', 'Preview pose (local only)'), presetRow);
    for (const f of draft().fingers) {
      const box = el('div', 'card');
      box.appendChild(el('strong', '', `${f.label} (F${f.nodeId})`));
      for (const j of EDITABLE_JOINTS) {
        const flex = j !== 'sg90';
        const p = numberPair(
          j.toUpperCase(), flex ? FLEX_MIN_DEG : -180, flex ? FLEX_MAX_DEG : 180, 1,
          (v) => this.applyPreviewEdit(this.ctl.setPreviewAngle(f.nodeId, j, v), false),
        );
        // Bounds are applied BEFORE the value so a narrowed range cannot clip the freshly assigned value.
        const syncPreview = (force = false): void => {
          const jj = fingerOf(f.nodeId)?.joints[j];
          if (jj) p.setBounds(Math.max(jj.minDeg, flex ? FLEX_MIN_DEG : -180), Math.min(jj.maxDeg, flex ? FLEX_MAX_DEG : 180));
          p.set(this.ctl.getPreviewPose()[f.nodeId]?.[j] ?? 0, force);
        };
        this.syncers.push(syncPreview);
        syncPreview();
        box.appendChild(p.root);
      }
      this.previewBox.appendChild(box);
    }

    // Per-finger base pose and joint limits
    this.fingerBox.appendChild(el('h3', '', 'Fingers (draft)'));
    for (const f of draft().fingers) this.fingerBox.appendChild(this.fingerPanel(f.nodeId, f.label));
  }

  private fingerPanel(nodeId: number, label: string): HTMLElement {
    const box = el('div', 'card');
    box.appendChild(el('strong', '', `${label} (F${nodeId})`));
    const finger = () => this.ctl.draft.fingers.find((f) => f.nodeId === nodeId);
    (['X', 'Y', 'Z'] as const).forEach((n, i) => {
      const ax = i as 0 | 1 | 2;
      box.appendChild(
        this.pair(`${n} mm`, -150, 150, 0.5, () => finger()?.basePose.offsetMm[ax] ?? 0, (v) => this.ctl.setBasePoseOffset(nodeId, ax, v)).root,
      );
    });
    (['Roll', 'Pitch', 'Yaw'] as const).forEach((n, i) => {
      const ax = i as 0 | 1 | 2;
      box.appendChild(
        this.pair(`${n} deg`, -180, 180, 1, () => finger()?.basePose.rpyDeg[ax] ?? 0, (v) => this.ctl.setBasePoseRpy(nodeId, ax, v)).root,
      );
    });
    // Joint limits: sg90, mcp, pip only (DIP is coupled through the four-bar linkage and is not editable).
    for (const j of EDITABLE_JOINTS) {
      const flex = j !== 'sg90';
      const lo = flex ? FLEX_MIN_DEG : -180;
      const hi = flex ? FLEX_MAX_DEG : 180;
      const get = (k: 'minDeg' | 'maxDeg') => (): number => finger()?.joints[j][k] ?? 0;
      const setMin = (v: number): EditResult => this.ctl.setJointLimits(nodeId, j, v, get('maxDeg')());
      const setMax = (v: number): EditResult => this.ctl.setJointLimits(nodeId, j, get('minDeg')(), v);
      box.appendChild(this.pair(`${j.toUpperCase()} min`, lo, hi, 1, get('minDeg'), setMin, true).root);
      box.appendChild(this.pair(`${j.toUpperCase()} max`, lo, hi, 1, get('maxDeg'), setMax, true).root);
    }
    return box;
  }

  // ---- metrics / snapshots rendering (textContent only) ---------------------------------------------

  private renderMetrics(): void {
    const ws = this.liveState.metrics.workspace;
    const grasp = this.liveState.metrics.grasp;
    const interf = this.ctl.getInterference().count;
    const pending = this.liveState.pending;
    const cell = (label: string, value: string, warn = false): HTMLElement => {
      const s = el('span', '', `${label} `);
      s.appendChild(el('b', warn ? 'warn' : '', value));
      return s;
    };
    this.metricsEl.textContent = '';
    this.metricsEl.append(
      cell('J', ws ? fmt(ws.opposabilityJ, 3) + (ws.mode === 'symmetric' ? ' (sym)' : '') : '-'),
      cell('Overlap cm3', ws ? fmt(ws.totalOverlapCm3, 1) : '-'),
      cell('Interference', String(interf), interf > 0),
      cell('Grasp', this.ctl.isTestObjectEnabled() && grasp ? `${fmt(grasp.score, 0)} (${grasp.contacts})` : '-'),
    );
    if (pending) this.metricsEl.appendChild(el('span', 'hint', 'computing...'));
  }

  private afterSnapshotChange(): void {
    this.renderSnapshots();
    this.sched.runCompare(this.ctl.getCompareSnapshots());
  }

  private renderSnapshots(): void {
    this.snapBox.textContent = '';
    const snaps = this.ctl.listSnapshots();
    if (snaps.length === 0) {
      this.snapBox.appendChild(el('div', 'hint', 'No snapshots yet. Save one to compare layouts A/B.'));
      return;
    }
    const table = el('table', 'cmp');
    const head = el('tr');
    for (const h of ['Name', 'J', 'Overlap cm3', 'Interference', 'Contacts', 'Grasp Score', '']) head.appendChild(el('th', '', h));
    table.appendChild(head);
    for (const s of snaps) {
      const row = this.compareRows?.find((r) => r.name === s.name);
      const tr = el('tr');
      const cells = row
        ? [s.name, fmt(row.opposabilityJ, 3), fmt(row.totalOverlapCm3, 1), String(row.interferenceCount), String(row.objectContactCount), fmt(row.graspScore, 0)]
        : [s.name, '...', '...', '...', '...', '...'];
      for (const c of cells) tr.appendChild(el('td', '', c));
      const act = el('td');
      const load = button('Load');
      const del = button('Delete');
      load.addEventListener('click', () => {
        const r = this.ctl.loadSnapshotToDraft(s.id);
        if (!r.ok) return this.host.say(`Load refused: ${r.error}`, true);
        this.rebuild();
        this.changed();
        this.host.say(`Loaded snapshot '${s.name}' into the draft`);
      });
      del.addEventListener('click', () => {
        this.ctl.deleteSnapshot(s.id);
        this.afterSnapshotChange();
      });
      act.append(load, del);
      tr.appendChild(act);
      table.appendChild(tr);
    }
    this.snapBox.appendChild(table);
    if (this.compareErr) this.snapBox.appendChild(el('div', 'hint error', `Comparison failed: ${this.compareErr}`));
  }

  dispose(): void {
    this.sched.dispose();
  }

}
