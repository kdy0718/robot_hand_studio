// Stage 2 live 3D preview shell. Fully offline: local PoseEngine + VisualInterpolator drive the HandViewer.
// No transport, arbiter or hardware command is created here (Control/Calibration/Graph/Layout tabs: Stage 3).

import './style.css';
import { GraspWorkerClient, AnalysisCancelledError } from './analysis/graspWorkerClient';
import type { InterferenceResult, TestObject, WorkspaceResult } from './analysis/graspAnalyzer';
import type { GraspTask, GraspTaskResult } from './analysis/graspTasks';
import { VisualInterpolator } from './core/interpolator';
import { PoseEngine } from './core/poseEngine';
import { loadProfileByPath, type HandProfile } from './core/profileSchema';
import { HandViewer } from './viewer/handViewer';

const PROFILES = [
  { id: '3f_human', label: '3F Human', path: 'profiles/3f_human.json' },
  { id: '3f_sym120', label: '3F Sym 120', path: 'profiles/3f_sym120.json' },
] as const;

const TEST_OBJECT: TestObject = { kind: 'sphere', centerMm: [30, 0, 80], radiusMm: 22 };
const SAMPLE_INTERVAL_MS = 50; // preview telemetry cadence (variable dt is measured, not assumed)

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <main class="stage-shell">
    <header class="topbar">
      <h1>Robot Hand Studio</h1>
      <span class="badge">Stage 2</span>
      <label class="field">Profile <select id="profile-select"></select></label>
      <label class="field">Preset <select id="preset-select"></select></label>
      <button id="toggle-ghost" type="button" aria-pressed="true">Ghost Target</button>
      <button id="toggle-workspace" type="button" aria-pressed="false">Workspace Overlay</button>
      <button id="toggle-object" type="button" aria-pressed="false">Test Object</button>
      <button id="reload-meshes" type="button">Reload Meshes</button>
      <span class="spacer"></span>
      <div class="metrics" aria-label="Layout metrics">
        <span>J <b id="m-j">-</b></span>
        <span>Overlap <b id="m-overlap">-</b> cm3</span>
        <span>Interference <b id="m-interf">-</b></span>
        <span>Grasp <b id="m-grasp">-</b></span>
      </div>
    </header>
    <section id="viewport" class="viewport"></section>
    <footer id="statusline" class="statusline">Loading profile...</footer>
  </main>
`;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const profileSelect = $<HTMLSelectElement>('profile-select');
const presetSelect = $<HTMLSelectElement>('preset-select');
const statusLine = $<HTMLElement>('statusline');
const toggles = {
  ghost: $<HTMLButtonElement>('toggle-ghost'),
  workspace: $<HTMLButtonElement>('toggle-workspace'),
  object: $<HTMLButtonElement>('toggle-object'),
};

for (const p of PROFILES) profileSelect.add(new Option(p.label, p.id));

const viewer = new HandViewer($<HTMLElement>('viewport'));
const interpolator = new VisualInterpolator({ timeConstantMs: 80 });
const poseEngine = new PoseEngine();
const analysis = new GraspWorkerClient();

let profile: HandProfile | null = null;
let workspace: WorkspaceResult | null = null;
let interference: InterferenceResult | null = null;
let loadToken = 0;
let analysisToken = 0;
let graspToken = 0;

function setStatus(text: string, isError = false): void {
  statusLine.textContent = text;
  statusLine.classList.toggle('error', isError);
}

function setMetric(id: string, text: string, warn = false): void {
  const el = $<HTMLElement>(id);
  el.textContent = text;
  el.classList.toggle('warn', warn);
}

function isOn(btn: HTMLButtonElement): boolean {
  return btn.getAttribute('aria-pressed') === 'true';
}

function flip(btn: HTMLButtonElement): boolean {
  const next = !isOn(btn);
  btn.setAttribute('aria-pressed', String(next));
  return next;
}

function fmt(n: number, digits: number): string {
  return Number.isFinite(n) ? n.toFixed(digits) : '-';
}

function refreshOverlays(): void {
  viewer.setWorkspaceOverlay(isOn(toggles.workspace) ? workspace : null);
  viewer.setInterferenceRings(isOn(toggles.workspace) ? interference : null);
  viewer.setTestObject(isOn(toggles.object) ? TEST_OBJECT : null);
}

/**
 * Runs one analysis task. If the worker failed to start asynchronously (the client then switched itself to
 * direct mode and rejected the in-flight request), retry the same task once in direct mode instead of dropping it.
 */
async function runTask(task: GraspTask): Promise<GraspTaskResult> {
  const startedOnWorker = analysis.isUsingWorker;
  try {
    return await analysis.run(task);
  } catch (err) {
    if (!(err instanceof AnalysisCancelledError) && startedOnWorker && !analysis.isUsingWorker) {
      return analysis.run(task);
    }
    throw err;
  }
}

/** Layout Lab metrics: computed in the worker on the loaded (immutable, read-only) profile. */
async function runAnalysis(p: HandProfile): Promise<void> {
  const lToken = loadToken;
  const token = ++analysisToken;
  ++graspToken;
  const stale = (): boolean => token !== analysisToken || lToken !== loadToken;
  setMetric('m-j', '...');
  setMetric('m-overlap', '...');
  setMetric('m-interf', '...');
  setMetric('m-grasp', '-');
  try {
    const interf = await runTask({ kind: 'interference', profile: p });
    if (stale() || interf.kind !== 'interference') return;
    interference = interf.result;
    setMetric('m-interf', String(interference.count), interference.count > 0);
    const w = await runTask({ kind: 'workspace', profile: p, options: { voxelSizeMm: 6 } });
    if (stale() || w.kind !== 'workspace') return;
    workspace = w.result;
    setMetric('m-j', fmt(workspace.opposabilityJ, 3) + (workspace.mode === 'symmetric' ? ' (sym)' : ''));
    setMetric('m-overlap', fmt(workspace.totalOverlapCm3, 1));
    refreshOverlays();
    if (isOn(toggles.object)) void runGrasp(p);
  } catch (err) {
    if (err instanceof AnalysisCancelledError || stale()) return;
    setStatus(`Analysis failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

async function runGrasp(p: HandProfile): Promise<void> {
  const lToken = loadToken;
  const aToken = analysisToken;
  const gToken = ++graspToken;
  const stale = (): boolean =>
    lToken !== loadToken || aToken !== analysisToken || gToken !== graspToken || !isOn(toggles.object);
  try {
    const g = await runTask({ kind: 'grasp', profile: p, testObject: TEST_OBJECT });
    if (stale() || g.kind !== 'grasp') return;
    setMetric('m-grasp', `${fmt(g.result.graspScore, 0)} (${g.result.contactCount})`);
  } catch (err) {
    if (err instanceof AnalysisCancelledError || stale()) return;
    setStatus(`Grasp analysis failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

function populatePresets(p: HandProfile): void {
  presetSelect.length = 0;
  for (const preset of poseEngine.listPresets()) presetSelect.add(new Option(preset.name, preset.id));
  if (p.presets.length > 0) presetSelect.value = p.presets[0].id;
}

function selectPreset(id: string): void {
  const target = poseEngine.getPreset(id);
  if (!target) {
    viewer.setGhostTarget(null);
    return;
  }
  // Fingers a preset does not list hold their current angles, so the ghost shows the same destination.
  const destination = { ...poseEngine.getCurrent(), ...target };
  if (poseEngine.startPreset(id)) viewer.setGhostTarget(destination);
}

async function loadProfile(id: string): Promise<void> {
  const entry = PROFILES.find((p) => p.id === id);
  if (!entry) return;
  const token = ++loadToken;
  // Invalidate in-flight analysis for the previous profile right away.
  ++analysisToken;
  ++graspToken;
  analysis.cancel();
  setStatus(`Loading ${entry.path}...`);
  try {
    const loaded = await loadProfileByPath(entry.path);
    if (token !== loadToken) return;
    profile = loaded;
    poseEngine.setProfile(loaded);
    interpolator.clear();
    for (const f of loaded.fingers) interpolator.snapTo(f.nodeId, { sg90: 0, mcp: 0, pip: 0 });
    viewer.setProfile(loaded);
    populatePresets(loaded);
    workspace = null;
    interference = null;
    refreshOverlays(); // restores an active Test Object right away; analysis overlays follow when it finishes
    selectPreset(presetSelect.value);
    setStatus(`${loaded.name} | ${loaded.fingers.length} fingers | clearance ${loaded.moduleClearanceMm} mm | offline preview`);
    void runAnalysis(loaded);
  } catch (err) {
    if (token !== loadToken) return;
    setStatus(`Profile load failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

profileSelect.addEventListener('change', () => void loadProfile(profileSelect.value));
presetSelect.addEventListener('change', () => selectPreset(presetSelect.value));
toggles.ghost.addEventListener('click', () => viewer.setGhostVisible(flip(toggles.ghost)));
toggles.workspace.addEventListener('click', () => {
  flip(toggles.workspace);
  refreshOverlays();
});
toggles.object.addEventListener('click', () => {
  const on = flip(toggles.object);
  ++graspToken; // invalidates any in-flight grasp so a stale score cannot overwrite the cleared metric
  refreshOverlays();
  // Only start the grasp now if the workspace analysis has finished; otherwise runAnalysis() starts it
  // (a second request would supersede and cancel the in-flight workspace analysis).
  if (on && profile && workspace) void runGrasp(profile);
  if (!on) setMetric('m-grasp', '-');
});
$<HTMLButtonElement>('reload-meshes').addEventListener('click', () => {
  void viewer.reloadMeshes().then((n) => setStatus(`Reloaded meshes: ${n} STL replaced primitives`));
});

new ResizeObserver(() => viewer.resize()).observe($<HTMLElement>('viewport'));

// Render loop: telemetry-like samples are produced at SAMPLE_INTERVAL_MS with the *measured* dt, then the
// interpolator smooths them every animation frame (~60 FPS). Raw samples never feed back anywhere.
let lastFrameMs = performance.now();
let sinceSampleMs = 0;
function frame(nowMs: number): void {
  const dt = Math.min(100, Math.max(0, nowMs - lastFrameMs));
  lastFrameMs = nowMs;
  sinceSampleMs += dt;
  if (profile && sinceSampleMs >= SAMPLE_INTERVAL_MS) {
    const pose = poseEngine.step(sinceSampleMs);
    sinceSampleMs = 0;
    for (const f of profile.fingers) {
      const t = pose[f.nodeId];
      if (t) interpolator.pushSample(f.nodeId, t, nowMs);
    }
  }
  interpolator.step(dt);
  viewer.applyPose(interpolator.getAll());
  viewer.renderFrame(nowMs);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

void loadProfile(PROFILES[0].id);

