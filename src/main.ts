// Stage 3 composition root: 4-tab studio shell, ONE HandViewer / WebGL context, one rAF loop.
// transport -> CommandArbiter(store) -> NodeStore is wired inside HardwareSession (single ingest path).
// Layout Lab never receives the session; Control & Twin components only receive the HardwareSession facade.

import './style.css';
import { GraspWorkerClient } from './analysis/graspWorkerClient';
import { VisualInterpolator } from './core/interpolator';
import type { JointAngles } from './core/kinematics';
import { PoseEngine } from './core/poseEngine';
import { loadProfileByPath, type HandProfile, type PoseTarget, type PoseTargets } from './core/profileSchema';
import { HandViewer } from './viewer/handViewer';
import type { LinkStatusInput } from './viewer/statusColors';
import { AppShell, type TabId } from './ui/AppShell';
import { Calibration } from './ui/Calibration';
import { ControlTable } from './ui/ControlTable';
import { EstopBar } from './ui/EstopBar';
import { LayoutLab } from './ui/LayoutLab';
import { PoseEditor } from './ui/PoseEditor';
import { RawCLI } from './ui/RawCLI';
import { RealtimeGraph } from './ui/RealtimeGraph';
import { el } from './ui/dom';
import { HardwareSession } from './ui/hardwareSession';
import { PoseStreamer, splitControllable, type TelemetryAngles } from './ui/poseStreamer';
import { STALE_TELEM_MS } from './ui/uiGating';

const PROFILES = [
  { id: '3f_human', label: '3F Human', path: 'profiles/3f_human.json' },
  { id: '3f_sym120', label: '3F Sym 120', path: 'profiles/3f_sym120.json' },
] as const;

const SAMPLE_INTERVAL_MS = 50;
const UI_INTERVAL_MS = 100;

const cloneTargets = (t: PoseTargets): PoseTargets => JSON.parse(JSON.stringify(t)) as PoseTargets;

async function main(): Promise<void> {
  const root = document.querySelector<HTMLDivElement>('#app');
  if (!root) throw new Error('#app not found');
  const shell = new AppShell(root);
  const say = (text: string, error = false): void => shell.setStatus(text, error);

  const first = PROFILES[0];
  let profile: HandProfile;
  try {
    profile = await loadProfileByPath(first.path);
  } catch (err) {
    say(`Profile load failed: ${err instanceof Error ? err.message : String(err)}`, true);
    return;
  }

  const viewer = new HandViewer(shell.viewport); // the ONLY HandViewer / WebGL context
  const interpolator = new VisualInterpolator({ timeConstantMs: 80 });
  const poseEngine = new PoseEngine(profile);
  const session = new HardwareSession();
  const streamer = new PoseStreamer(session, poseEngine);
  let destination: PoseTargets = poseEngine.getCurrent();
  const customs = new Map<string, Map<string, PoseTargets>>();
  let viewerMode: 'twin' | 'layout' = 'twin';

  const fingers = (): Array<{ nodeId: number; label: string }> =>
    profile.fingers.map((f) => ({ nodeId: f.nodeId, label: f.label }));
  const customMap = (): Map<string, PoseTargets> => {
    let m = customs.get(profile.id);
    if (!m) customs.set(profile.id, (m = new Map()));
    return m;
  };

  /** Pose-changing controls: offline preview needs no hardware; connected needs live (ARMED, local, no E-STOP latch). */
  const canDrivePose = (): boolean =>
    session.authority === 'local' && !session.estopped && (session.connected ? session.isLive() : true);

  const telemetry = (): Map<number, TelemetryAngles> => {
    const out = new Map<number, TelemetryAngles>();
    const now = performance.now();
    for (const f of profile.fingers) {
      const n = session.store.get(f.nodeId);
      if (n) out.set(f.nodeId, { online: n.online, fresh: session.getNodeGate(f.nodeId, now).fresh, sg90: n.sg90, mcp: n.mcp, pip: n.pip });
    }
    return out;
  };

  const refreshGhost = (): void => {
    if (viewerMode === 'twin') viewer.setGhostTarget(destination);
  };

  /** Connected fingers currently offline / stale / faulted. */
  const blocked = new Set<number>();
  /**
   * While a finger is blocked its old destination is forgotten; when it recovers, live angles replace it (all three
   * joints), so moving one slider afterwards cannot resend a previous target.
   */
  const syncBlockedNodes = (): void => {
    if (!session.connected) return blocked.clear();
    const now = performance.now();
    for (const f of profile.fingers) {
      const id = f.nodeId;
      const gate = session.getNodeGate(id, now);
      const healthy = gate.online && gate.fresh && !gate.failsafe && !gate.stall;
      if (!healthy) {
        blocked.add(id);
        continue;
      }
      if (!blocked.delete(id)) continue;
      const n = session.store.get(id);
      if (!n) continue;
      streamer.adoptNode(id, { sg90: n.sg90, mcp: n.mcp, pip: n.pip });
      const current = poseEngine.getCurrent()[id];
      if (current) destination = { ...destination, [id]: current };
      refreshGhost();
      table.syncTargets();
    }
  };

  // ---- Tab 1: Control & Twin ----------------------------------------------------------------------
  const controlPanel = shell.panels.control;
  const poseHost = el('div', 'section');
  const tableHost = el('div', 'section');
  controlPanel.append(poseHost, tableHost);

  const resetPlayback = (): void => {
    streamer.clear();
  };

  const table = new ControlTable(tableHost, {
    session,
    getDestination: (id) => destination[id],
    setTarget: (id, target: PoseTarget) => {
      if (!canDrivePose()) return say('Motion controls are disabled (observe-only, DISARMED or E-STOP)', true);
      if (session.connected) {
        const gate = session.getNodeGate(id);
        if (!gate.canControl) return say(`F${id} is not controllable (${gate.blockReason})`, true);
      }
      // Validate with the engine FIRST: a rejected target must not mutate destination / streamer.
      if (!poseEngine.startTarget({ [id]: target })) return say('Target rejected', true);
      destination = { ...destination, [id]: target };
      streamer.markTargeted([id]);
      refreshGhost();
    },
  });

  const applyTargets = (t: PoseTargets): boolean => {
    if (!canDrivePose()) return false;
    let next = cloneTargets(t);
    if (session.connected) {
      const { allowed, skipped } = splitControllable(next, (id) => session.canControlNode(id));
      if (skipped.length > 0) {
        const names = skipped.map((id) => `F${id} (${session.getNodeGate(id).blockReason})`);
        say(`Pose skipped ${names.join(', ')}`, true);
      }
      if (Object.keys(allowed).length === 0) return false;
      next = allowed;
    }
    if (!poseEngine.startTarget(next)) return false;
    destination = { ...destination, ...next };
    streamer.markTargeted(Object.keys(next).map(Number));
    refreshGhost();
    table.syncTargets();
    return true;
  };

  let profileLoadToken = 0;

  async function selectProfile(id: string): Promise<boolean> {
    const entry = PROFILES.find((p) => p.id === id);
    if (!entry) return false;
    if (session.connected || session.connecting) {
      say('Disconnect before switching profile', true);
      return false;
    }
    const token = ++profileLoadToken;
    try {
      const loaded = await loadProfileByPath(entry.path);
      if (token !== profileLoadToken) return false; // a newer profile request owns the switch
      if (session.connected || session.connecting) {
        say('Profile switch aborted: connection active', true);
        poseEditor.syncConnectionState();
        return false;
      }
      const cfgErr = session.configure(session.transportKind, loaded.fingers.map((f) => f.nodeId), session.baudRate);
      if (cfgErr) {
        say(`Profile switch refused: ${cfgErr}`, true);
        poseEditor.syncConnectionState();
        return false;
      }
      profile = loaded;
      session.setProfileLimits(loaded.fingers);
      blocked.clear();
      poseEngine.setProfile(loaded);
      for (const [name, targets] of customMap()) poseEngine.setCustom(name, cloneTargets(targets)); // restore this profile's saved poses
      destination = poseEngine.getCurrent();
      interpolator.clear();
      for (const f of loaded.fingers) interpolator.snapTo(f.nodeId, { sg90: 0, mcp: 0, pip: 0 });
      streamer.clear();
      if (viewerMode === 'twin') viewer.setProfile(loaded);
      table.setProfile(loaded);
      calibration.setProfile(loaded);
      realtimeGraph.setProfile(loaded);
      poseEditor.refreshLists();
      estopBar.refresh();
      say(`${loaded.name} | ${loaded.fingers.length} fingers | clearance ${loaded.moduleClearanceMm} mm`);
      return true;
    } catch (err) {
      say(`Profile load failed: ${err instanceof Error ? err.message : String(err)}`, true);
      return false;
    }
  }

  const poseEditor = new PoseEditor(poseHost, {
    profiles: PROFILES,
    getProfileId: () => profile.id,
    selectProfile,
    reloadMeshes: () => viewer.reloadMeshes(),
    listPresets: () => poseEngine.listPresets(),
    applyPreset: (id) => {
      const t = poseEngine.getPreset(id);
      return t ? applyTargets(t) : false;
    },
    applyTargets,
    getMaxDegPerSec: () => poseEngine.getMaxDegPerSec(),
    setMaxDegPerSec: (v) => poseEngine.setMaxDegPerSec(v),
    setGhostVisible: (v) => viewer.setGhostVisible(v),
    getCurrentTargets: () => cloneTargets(destination),
    setCustom: (n, t) => {
      poseEngine.setCustom(n, t);
      customMap().set(n, cloneTargets(t));
    },
    getCustom: (n) => poseEngine.getCustom(n),
    listCustom: () => poseEngine.listCustom(),
    exportPoseJson: (n, t) => poseEngine.exportPoseJson(n, t),
    importPoseJson: (text) => poseEngine.importPoseJson(text),
    say,
    isConnected: () => session.connected || session.connecting,
  });

  // ---- persistent top bar ---------------------------------------------------------------------------
  const estopBar = new EstopBar(shell.topbar, {
    session,
    getFingers: fingers,
    onLocalEstop: () => {
      poseEngine.emergencyStop(); // halts LOCAL playback immediately; hardware STOP follows in the same tick
      resetPlayback();
      table.resetRawInputs();
    },
  });

  // ---- Tab 2: Layout Lab (no session / arbiter / transport is passed in) ----------------------------
  const live = new GraspWorkerClient();
  const compare = new GraspWorkerClient();
  const labHost = el('div', 'section');
  shell.panels.layout.appendChild(labHost);
  const lab = new LayoutLab(labHost, {
    viewer,
    baseProfiles: PROFILES,
    initialBase: profile,
    loadBase: (id) => {
      const e = PROFILES.find((p) => p.id === id);
      if (!e) return Promise.reject(new Error(`unknown profile '${id}'`));
      return loadProfileByPath(e.path);
    },
    live,
    compare,
    say,
  });

  // ---- Tabs 3 / 4: they receive only the HardwareSession facade ------------------------------------
  const calibration = new Calibration(shell.panels.calibration, session);
  const graphSection = el('div', 'section');
  const cliSection = el('div', 'section');
  shell.panels.graph.append(graphSection, cliSection);
  const realtimeGraph = new RealtimeGraph(graphSection, session);
  const rawCli = new RawCLI(cliSection, session);

  // ---- single viewer: scene mode switch --------------------------------------------------------------
  let sinceSampleMs = 0; // declared before enterMode so a tab switch can reset the sample clock
  const enterMode = (mode: 'twin' | 'layout'): void => {
    viewerMode = mode;
    sinceSampleMs = 0; // the Layout Lab dwell time must never be replayed into streamer.step() on return
    if (mode === 'layout' && poseEngine.isActive()) {
      resetPlayback();
      destination = poseEngine.getCurrent();
      table.syncTargets();
      say('Active pose transition stopped on entering Layout Lab');
    }
    lab.setActive(mode === 'layout');
    if (mode === 'twin') {
      viewer.setProfile(profile); // clears the lab overlays and ghost
      viewer.setGhostTarget(destination);
    }
  };
  let currentTab: TabId = shell.getTab();
  shell.onTab((t) => {
    if (currentTab === 'calibration' && t !== 'calibration') calibration.onHide(); // stops a jog, relocks motion
    currentTab = t;
    realtimeGraph.setActive(t === 'graph');
    const mode = t === 'layout' ? 'layout' : 'twin';
    if (mode !== viewerMode) enterMode(mode);
  });

  // ---- session events ---------------------------------------------------------------------------------
  let wasConnected = session.connected;
  const unsubSession = session.subscribe((e) => {
    if (e.type === 'message') say(e.text, e.error);
    if (
      e.type === 'disarmed' ||
      e.type === 'estop' ||
      session.authority === 'observe_only' ||
      (wasConnected && !session.connected)
    ) {
      resetPlayback(); // pose streaming cleared on E-STOP / DISARMED / observe_only / disconnect
      table.resetRawInputs();
    }
    wasConnected = session.connected;
    if (e.type === 'estopCleared') {
      poseEngine.clearEmergencyStop();
      // Arming never moves the hand: copy live telemetry into the engine before anything can be streamed.
      if (session.arm === 'ARMED') {
        streamer.seedFromTelemetry(telemetry());
        destination = poseEngine.getCurrent();
        table.syncTargets();
      }
      refreshGhost();
    }
    estopBar.refresh();
    table.update(performance.now());
    poseEditor.syncConnectionState(); // never rebuild the dropdowns on every session event
  });

  // Every @TELEM is checked too: the rAF loop pauses in a hidden tab, and a fault or gap there must not be missed.
  const unsubNodes = session.subscribeNodeEvents((ev) => {
    if (ev.kind !== 'telem') return;
    if ((ev.state.dtMs ?? 0) > STALE_TELEM_MS) blocked.add(ev.nodeId);
    syncBlockedNodes();
  });

  const cfgErr = session.configure('mock', profile.fingers.map((f) => f.nodeId));
  if (cfgErr) say(cfgErr, true);
  session.setProfileLimits(profile.fingers);
  table.setProfile(profile);
  calibration.setProfile(profile);
  realtimeGraph.setProfile(profile);
  viewer.setProfile(profile);
  for (const f of profile.fingers) interpolator.snapTo(f.nodeId, { sg90: 0, mcp: 0, pip: 0 });
  viewer.setGhostTarget(destination);
  const resizeObserver = new ResizeObserver(() => viewer.resize());
  resizeObserver.observe(shell.viewport);
  say(`${profile.name} | ${profile.fingers.length} fingers | offline preview`);

  // ---- render loop: one rAF for the single viewer ---------------------------------------------------
  let lastFrameMs = performance.now();
  let sinceUiMs = 0;
  let rafId = 0;
  const statusMap = new Map<number, LinkStatusInput | null>();

  function frame(nowMs: number): void {
    try {
      const dt = Math.min(100, Math.max(0, nowMs - lastFrameMs));
      lastFrameMs = nowMs;
      sinceUiMs += dt;
      if (viewerMode === 'layout') {
        lab.frame();
        const preview = new Map<number, JointAngles>();
        for (const [k, t] of Object.entries(lab.getPreviewPose())) preview.set(Number(k), t);
        viewer.setStatuses(null);
        viewer.applyPose(preview); // local FK only: the draft preview never reaches hardware
      } else {
        sinceSampleMs += dt; // only the twin tab accumulates sample time (Layout Lab dwell is never replayed)
        if (sinceSampleMs >= SAMPLE_INTERVAL_MS) {
          const stepDt = Math.min(sinceSampleMs, 100); // never let one step exceed the speed-limit window
          sinceSampleMs = 0;
          syncBlockedNodes(); // before step(): a recovered finger is re-based before anything can be streamed
          const pose = streamer.step(stepDt); // streams to pos() only while live (connected + local + ARMED)
          statusMap.clear();
          for (const f of profile.fingers) {
            const n = session.connected ? session.store.get(f.nodeId) : undefined;
            if (n && n.online) {
              interpolator.pushSample(f.nodeId, { sg90: n.sg90, mcp: n.mcp, pip: n.pip }, nowMs); // live telemetry
              statusMap.set(f.nodeId, { flags: n.flags, mode: n.mode, pwma: n.pwma, pwmb: n.pwmb });
            } else {
              const t = pose[f.nodeId]; // offline preview (or an offline node): local PoseEngine
              if (t) interpolator.pushSample(f.nodeId, t, nowMs);
              statusMap.set(f.nodeId, null);
            }
          }
          viewer.setStatuses(statusMap);
        }
        interpolator.step(dt);
        viewer.applyPose(interpolator.getAll());
      }
      if (sinceUiMs >= UI_INTERVAL_MS) {
        sinceUiMs = 0;
        syncBlockedNodes(); // also outside the twin tab, so a fault seen from Layout Lab still drops old destinations
        table.update(nowMs);
        estopBar.refresh();
        const tab = shell.getTab();
        if (tab === 'calibration') calibration.update(nowMs);
        if (tab === 'graph') realtimeGraph.update(); // catches its own errors: a chart fault must not E-STOP
        rawCli.update(); // likewise
      }
      viewer.renderFrame(nowMs);
      rafId = requestAnimationFrame(frame);
    } catch (err) {
      // A fatal render error stops the loop: halt local playback AND hardware motion instead of abandoning a live hand.
      poseEngine.emergencyStop();
      resetPlayback();
      table.resetRawInputs();
      void session.emergencyStop();
      say(`Render loop halted: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }
  rafId = requestAnimationFrame(frame);

  // ---- teardown (idempotent): releases every handle this composition root retained ---------------------
  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    cancelAnimationFrame(rafId);
    resizeObserver.disconnect();
    unsubSession();
    unsubNodes();
    estopBar.dispose();
    lab.dispose();
    realtimeGraph.dispose();
    rawCli.dispose();
    session.dispose();
    // After the session: a jog release still being written must not block the final STOP on Web Serial.
    calibration.dispose();
  };
  window.addEventListener('pagehide', cleanup, { once: true });
  // A page restored from the back/forward cache is already disposed: reload into a clean, disarmed studio.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && cleanedUp) window.location.reload();
  });
}

main().catch((err: unknown) => {
  const text = `Startup failed: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
  const status = document.querySelector<HTMLElement>('#statusline');
  if (status) {
    status.textContent = text;
    status.classList.add('error');
  }
});
