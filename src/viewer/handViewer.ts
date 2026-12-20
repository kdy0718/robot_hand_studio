// Monochrome CAD viewport for the 3D digital twin (Z-up, mm): articulated hand, translucent Ghost Target,
// per-link status colours and optional Layout Lab overlays. Display only: no commands, no transport refs.

import {
  AmbientLight,
  AxesHelper,
  BoxGeometry,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineLoop,
  Material,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Scene,
  SphereGeometry,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { InterferenceResult, TestObject, WorkspaceResult } from '../analysis/graspAnalyzer';
import { computeHandFK, makeTransform, type HandFK, type JointAngles } from '../core/kinematics';
import type { HandProfile, PoseTargets, Vec3 } from '../core/profileSchema';
import { HandRig } from './handRig';
import { MeshLoader } from './meshLoader';
import type { LinkStatusInput } from './statusColors';

export const VIEW_BACKGROUND = '#121212';
export const GRID_COLOR = '#2A2A2A';
const FINGER_CLOUD_COLORS = ['#6F7F8F', '#8F7F6F', '#7F8F6F', '#8F6F85', '#6F8F8A'];
const OVERLAP_COLOR = '#D9D9D9';
const RING_COLOR = '#C93B3B';

export interface HandViewerOptions {
  loader?: MeshLoader;
  /** Grid extent / divisions (default 400 mm / 40, i.e. 10 mm cells). */
  gridSizeMm?: number;
  gridDivisions?: number;
}

function disposeMaterial(m: Material | Material[]): void {
  if (Array.isArray(m)) m.forEach((x) => x.dispose());
  else m.dispose();
}

export class HandViewer {
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly renderer: WebGLRenderer;
  readonly controls: OrbitControls;
  readonly loader: MeshLoader;

  private readonly container: HTMLElement;
  private readonly ownsLoader: boolean;
  private readonly grid: GridHelper;
  private readonly axes: AxesHelper;
  private readonly overlays = new Group();
  private rig: HandRig | null = null;
  private ghost: HandRig | null = null;
  private profile: HandProfile | null = null;
  private lastFk: HandFK | null = null;
  private ghostVisible = true;
  private ghostTargets: PoseTargets | null = null;
  private statuses: Map<number, LinkStatusInput | null> | null = null;
  private raf = 0;
  private running = false;
  private disposed = false;
  private workspaceGroup: Group | null = null;
  private objectMesh: Mesh | null = null;
  private ringGroup: Group | null = null;

  constructor(container: HTMLElement, options: HandViewerOptions = {}) {
    this.container = container;
    this.ownsLoader = !options.loader;
    this.loader = options.loader ?? new MeshLoader();

    this.scene.background = new Color(VIEW_BACKGROUND);

    // Z-up must be configured BEFORE OrbitControls reads camera.up.
    this.camera = new PerspectiveCamera(40, 1, 1, 5000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(260, -300, 200);
    this.camera.lookAt(0, 0, 60);

    this.renderer = new WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.domElement.style.display = 'block';
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0, 60);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.update();

    // GridHelper is built in the XZ plane; rotate about X so the metric grid lies on XY (Z-up).
    this.grid = new GridHelper(options.gridSizeMm ?? 400, options.gridDivisions ?? 40, GRID_COLOR, GRID_COLOR);
    this.grid.rotation.x = Math.PI / 2;
    this.scene.add(this.grid);

    this.axes = new AxesHelper(50); // X red, Y green, Z blue
    this.scene.add(this.axes);

    this.scene.add(new AmbientLight('#FFFFFF', 0.55));
    const key = new DirectionalLight('#FFFFFF', 0.9);
    key.position.set(200, -150, 300);
    this.scene.add(key);
    const fill = new DirectionalLight('#FFFFFF', 0.35);
    fill.position.set(-200, 200, 100);
    this.scene.add(fill);

    this.scene.add(this.overlays);
    this.resize();
  }

  // ---- profile / pose ------------------------------------------------------------------------

  setProfile(profile: HandProfile): void {
    if (this.disposed) return;
    this.profile = profile;
    // A ghost target belongs to the previous profile's preset; the caller re-applies one for the new profile.
    this.ghostTargets = null;
    if (this.rig) this.scene.remove(this.rig.root);
    if (this.ghost) this.scene.remove(this.ghost.root);
    this.rig?.dispose();
    this.ghost?.dispose();
    this.rig = new HandRig(profile, { loader: this.loader });
    this.ghost = new HandRig(profile, { ghost: true });
    this.ghost.setVisible(this.ghostVisible && this.ghostTargets !== null);
    this.scene.add(this.rig.root);
    this.scene.add(this.ghost.root);
    this.clearOverlays();
    this.applyPose(new Map());
  }

  /** Update the actual (interpolated) articulated pose. */
  applyPose(angles: Map<number, Partial<JointAngles>>): void {
    if (this.disposed || !this.profile || !this.rig) return;
    this.lastFk = computeHandFK(this.profile, angles);
    this.rig.update(this.lastFk);
  }

  /** Commanded target pose rendered as a translucent ghost; null hides it. */
  setGhostTarget(targets: PoseTargets | null): void {
    if (this.disposed) return;
    this.ghostTargets = targets;
    if (!this.profile || !this.ghost) return;
    if (targets) this.ghost.update(computeHandFK(this.profile, targets));
    this.ghost.setVisible(this.ghostVisible && targets !== null);
  }

  setGhostVisible(visible: boolean): void {
    this.ghostVisible = visible;
    this.ghost?.setVisible(visible && this.ghostTargets !== null);
  }

  /** Per-finger PWM / flag status (null clears to neutral monochrome). */
  setStatuses(statuses: Map<number, LinkStatusInput | null> | null): void {
    this.statuses = statuses;
  }

  async reloadMeshes(): Promise<number> {
    return this.loader.reloadMeshes();
  }

  // ---- Layout Lab overlays -------------------------------------------------------------------

  /** Per-finger workspace voxel clouds (distinct muted colours) plus highlighted overlap volume. */
  setWorkspaceOverlay(result: WorkspaceResult | null): void {
    this.disposeGroup(this.workspaceGroup);
    this.workspaceGroup = null;
    if (!result || this.disposed) return;
    const group = new Group();
    const size = result.voxelSizeMm * 0.55;
    result.fingers.forEach((f, i) => {
      group.add(this.makeCloud(f.voxelsMm, FINGER_CLOUD_COLORS[i % FINGER_CLOUD_COLORS.length], size, 0.45));
    });
    if (result.overlapVoxelsMm.length > 0) group.add(this.makeCloud(result.overlapVoxelsMm, OVERLAP_COLOR, size * 1.3, 0.9));
    this.workspaceGroup = group;
    this.overlays.add(group);
  }

  private makeCloud(points: Vec3[], color: string, size: number, opacity: number): Points {
    const geo = new BufferGeometry();
    const arr = new Float32Array(points.length * 3);
    points.forEach((p, i) => arr.set(p, i * 3));
    geo.setAttribute('position', new Float32BufferAttribute(arr, 3));
    return new Points(geo, new PointsMaterial({ color, size, sizeAttenuation: true, transparent: true, opacity, depthWrite: false }));
  }

  /** Virtual sphere / cylinder / prism test object; null removes it. Z-up: cylinder axis rotated from three's Y. */
  setTestObject(obj: TestObject | null): void {
    if (this.objectMesh) {
      this.overlays.remove(this.objectMesh);
      this.objectMesh.geometry.dispose();
      disposeMaterial(this.objectMesh.material);
      this.objectMesh = null;
    }
    if (!obj || this.disposed) return;
    let geo: BufferGeometry;
    if (obj.kind === 'sphere') geo = new SphereGeometry(obj.radiusMm, 32, 20);
    else if (obj.kind === 'cylinder') {
      geo = new CylinderGeometry(obj.radiusMm, obj.radiusMm, obj.heightMm, 40);
      if (obj.axis === 'x') geo.rotateZ(Math.PI / 2);
      else if (obj.axis === 'z') geo.rotateX(Math.PI / 2);
    } else geo = new BoxGeometry(obj.sizeMm[0], obj.sizeMm[1], obj.sizeMm[2]);
    const mat = new MeshBasicMaterial({ color: '#B0B0B0', wireframe: true, transparent: true, opacity: 0.55 });
    this.objectMesh = new Mesh(geo, mat);
    this.objectMesh.position.set(obj.centerMm[0], obj.centerMm[1], obj.centerMm[2]);
    this.overlays.add(this.objectMesh);
  }

  /**
   * Warning ring (in the XY plane, at each base) around every finger pair that violates clearance.
   * Rings are built in palm-local coordinates and the group carries the wrist transform, like the hand rig.
   */
  setInterferenceRings(result: InterferenceResult | null): void {
    this.disposeGroup(this.ringGroup);
    this.ringGroup = null;
    if (!result || !this.profile || this.disposed || result.pairs.length === 0) return;
    const group = new Group();
    const byId = new Map(this.profile.fingers.map((f) => [f.nodeId, f.basePose.offsetMm] as const));
    const mat = new LineBasicMaterial({ color: RING_COLOR });
    const seen = new Set<number>();
    for (const p of result.pairs) {
      for (const id of [p.nodeA, p.nodeB]) {
        const o = byId.get(id);
        if (!o || seen.has(id)) continue;
        seen.add(id);
        const pts: number[] = [];
        const r = result.clearanceMm / 2;
        for (let i = 0; i < 48; i++) {
          const a = (i / 48) * Math.PI * 2;
          pts.push(o[0] + Math.cos(a) * r, o[1] + Math.sin(a) * r, o[2]);
        }
        const g = new BufferGeometry();
        g.setAttribute('position', new Float32BufferAttribute(pts, 3));
        group.add(new LineLoop(g, mat));
      }
    }
    if (group.children.length === 0) {
      mat.dispose(); // no ring owns it, so disposeGroup() would never reach it
      return;
    }
    group.matrixAutoUpdate = false;
    group.matrix.copy(makeTransform(this.profile.wrist.offsetMm, this.profile.wrist.rpyDeg));
    group.matrixWorldNeedsUpdate = true;
    this.ringGroup = group;
    this.overlays.add(group);
  }

  clearOverlays(): void {
    this.setWorkspaceOverlay(null);
    this.setTestObject(null);
    this.setInterferenceRings(null);
  }

  private disposeGroup(group: Group | null): void {
    if (!group) return;
    this.overlays.remove(group);
    const mats = new Set<Material>();
    group.traverse((o) => {
      const m = o as Mesh;
      if (m.geometry) m.geometry.dispose();
      if (m.material) (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => mats.add(x));
    });
    mats.forEach((m) => m.dispose());
  }

  // ---- loop / lifecycle ----------------------------------------------------------------------

  /** Render one frame (also used by the internal rAF loop). */
  renderFrame(timeMs: number): void {
    if (this.disposed) return;
    this.rig?.setStatus(this.statuses, timeMs);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    const tick = (t: number) => {
      if (!this.running) return;
      this.renderFrame(t);
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    this.clearOverlays();
    if (this.rig) this.scene.remove(this.rig.root);
    if (this.ghost) this.scene.remove(this.ghost.root);
    this.rig?.dispose();
    this.ghost?.dispose();
    this.rig = null;
    this.ghost = null;
    this.grid.geometry.dispose();
    disposeMaterial(this.grid.material);
    this.axes.geometry.dispose();
    disposeMaterial(this.axes.material);
    this.controls.dispose();
    if (this.ownsLoader) this.loader.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
