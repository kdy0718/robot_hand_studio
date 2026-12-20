// Zero-code STL swap: try `${BASE_URL}assets/${meshPath}`; on any failure (404, Vite dev 200 text/html
// fallback, parse error, zero vertices) keep sharp procedural CAD-style primitives sized from the profile.
// Misses are cached; reloadMeshes() clears the cache and retries every registered slot, so newly dropped
// STL files replace primitives without code edits. Nothing here throws to the caller or logs errors.

import {
  BoxGeometry,
  BufferGeometry,
  CylinderGeometry,
  EdgesGeometry,
  Group,
  LatheGeometry,
  LineBasicMaterial,
  LineSegments,
  Material,
  Mesh,
  Object3D,
  Quaternion,
  SphereGeometry,
  Vector2,
  Vector3,
} from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { resolveAssetUrl } from '../core/assetUrl';
import { makeTransform } from '../core/kinematics';
import type { JointAxis, Vec3, Vec6 } from '../core/profileSchema';

export type FetchFn = (url: string) => Promise<Response>;

export interface MeshLoaderOptions {
  fetchFn?: FetchFn;
  baseUrl?: string;
}

const EDGE_COLOR = '#1C1C1C';
const MAX_STL_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------- procedural primitives

/** Hub (cylinder with chamfered rims) with its axis along local Y. */
export function chamferedHubGeometry(radius: number, width: number, chamfer: number): BufferGeometry {
  const c = Math.min(chamfer, radius * 0.4, width * 0.4);
  const h = width / 2;
  const pts = [
    new Vector2(0, -h),
    new Vector2(radius - c, -h),
    new Vector2(radius, -h + c),
    new Vector2(radius, h - c),
    new Vector2(radius - c, h),
    new Vector2(0, h),
  ];
  return new LatheGeometry(pts, 32);
}

function orientToAxis(g: BufferGeometry, axis: JointAxis): BufferGeometry {
  if (axis === 'x') g.rotateZ(-Math.PI / 2);
  else if (axis === 'z') g.rotateX(Math.PI / 2);
  return g;
}

function addWithEdges(group: Group, geometry: BufferGeometry, material: Material, edgeMaterial: LineBasicMaterial): void {
  group.add(new Mesh(geometry, material));
  group.add(new LineSegments(new EdgesGeometry(geometry, 35), edgeMaterial));
}

export interface ProceduralLinkSpec {
  /** Axis of the joint at the link origin (hub axis). */
  hubAxis: JointAxis;
  /** Vector from link origin to its distal end, in the link frame (mm). */
  endMm: Vec3;
  radiusMm: number;
  /** Draw a rounded fingertip at the end. */
  tip?: boolean;
}

/** Link bar sized from the inter-axis vector plus a chamfered joint hub; shares `material` with the viewer. */
export function buildProceduralLink(spec: ProceduralLinkSpec, material: Material, edgeMaterial: LineBasicMaterial): Group {
  const g = new Group();
  const r = Math.max(0.5, spec.radiusMm);
  addWithEdges(g, orientToAxis(chamferedHubGeometry(r * 1.35, r * 2.2, r * 0.3), spec.hubAxis), material, edgeMaterial);

  const end = new Vector3(spec.endMm[0], spec.endMm[1], spec.endMm[2]);
  const len = end.length();
  if (len > 1e-6) {
    const bar = new CylinderGeometry(r * 0.8, r * 0.8, len, 20, 1);
    bar.applyQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), end.clone().normalize()));
    bar.translate(end.x / 2, end.y / 2, end.z / 2);
    addWithEdges(g, bar, material, edgeMaterial);
    if (spec.tip) {
      const tip = new SphereGeometry(r * 0.8, 20, 12);
      tip.translate(end.x, end.y, end.z);
      g.add(new Mesh(tip, material));
    }
  }
  return g;
}

export function buildProceduralPalm(dimsMm: Vec3, material: Material, edgeMaterial: LineBasicMaterial): Group {
  const g = new Group();
  addWithEdges(g, new BoxGeometry(dimsMm[0], dimsMm[1], dimsMm[2]), material, edgeMaterial);
  return g;
}

export function disposeObject(root: Object3D): void {
  root.traverse((o) => {
    const m = o as Mesh;
    if (m.geometry && !(m.userData as { sharedGeometry?: boolean }).sharedGeometry) m.geometry.dispose();
  });
}

// ---------------------------------------------------------------- STL loading

/** A place in the scene that shows a procedural primitive until its STL becomes available. */
export interface MeshSlot {
  meshPath: string;
  meshAlignXyzRpy?: Vec6;
  material: Material;
  edgeMaterial: LineBasicMaterial;
  /** Called with the STL-backed group when it loads (initially or after reloadMeshes()). */
  onLoaded(group: Group): void;
  /** Optional: called when a load/reload misses (e.g. the STL was removed) so the consumer can restore a primitive. */
  onMiss?(): void;
}

function looksLikeHtml(buf: ArrayBuffer): boolean {
  const head = new TextDecoder('utf-8').decode(new Uint8Array(buf, 0, Math.min(64, buf.byteLength))).trimStart().toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml');
}

export class MeshLoader {
  private readonly stl = new STLLoader();
  private readonly cache = new Map<string, Promise<BufferGeometry | null>>();
  private readonly slots = new Set<MeshSlot>();
  private readonly baseUrl: string | undefined;
  private readonly fetchFn: FetchFn;
  private disposed = false;
  /** Bumped by every reloadMeshes()/dispose() so stale in-flight slot loads are discarded. */
  private generation = 0;
  /** Cached geometries replaced by a reload; disposed only once their replacements are in place. */
  private retired: Promise<BufferGeometry | null>[] = [];

  constructor(options: MeshLoaderOptions = {}) {
    this.baseUrl = options.baseUrl;
    this.fetchFn = options.fetchFn ?? ((u: string) => fetch(u));
  }

  urlFor(meshPath: string): string {
    return resolveAssetUrl(meshPath, this.baseUrl ?? import.meta.env.BASE_URL);
  }

  /** Cached STL geometry, or null on any failure (misses are cached too). Never throws. */
  loadGeometry(meshPath: string): Promise<BufferGeometry | null> {
    if (this.disposed) return Promise.resolve(null);
    let p = this.cache.get(meshPath);
    if (!p) {
      p = this.fetchGeometry(meshPath);
      this.cache.set(meshPath, p);
    }
    return p;
  }

  private async fetchGeometry(meshPath: string): Promise<BufferGeometry | null> {
    try {
      const res = await this.fetchFn(this.urlFor(meshPath));
      if (!res.ok) return null;
      const type = res.headers?.get?.('content-type') ?? '';
      // Vite's dev server answers unknown paths with index.html and status 200.
      if (type.toLowerCase().includes('text/html')) return null;
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 15 || buf.byteLength > MAX_STL_BYTES || looksLikeHtml(buf)) return null;
      const geometry = this.stl.parse(buf);
      if (this.disposed) {
        geometry.dispose();
        return null;
      }
      const pos = geometry.getAttribute('position');
      if (!pos || pos.count === 0) {
        geometry.dispose();
        return null;
      }
      for (let i = 0; i < pos.array.length; i++) {
        if (!Number.isFinite(pos.array[i])) {
          geometry.dispose();
          return null;
        }
      }
      geometry.userData.sharedGeometry = true;
      return geometry;
    } catch {
      return null;
    }
  }

  /** Group holding a mesh of the cached STL, with `meshAlignXyzRpy` (mm, deg) applied; null if unavailable. */
  async loadMesh(
    meshPath: string,
    align: Vec6 | undefined,
    material: Material,
    edgeMaterial: LineBasicMaterial,
  ): Promise<Group | null> {
    if (this.disposed) return null;
    const geometry = await this.loadGeometry(meshPath);
    if (!geometry || this.disposed) return null;
    const group = new Group();
    const mesh = new Mesh(geometry, material);
    mesh.userData.sharedGeometry = true;
    group.add(mesh);
    const edges = new LineSegments(new EdgesGeometry(geometry, 35), edgeMaterial);
    group.add(edges);
    if (align) {
      const m = makeTransform([align[0], align[1], align[2]], [align[3], align[4], align[5]]);
      m.decompose(group.position, group.quaternion, group.scale);
    }
    return group;
  }

  /** Register a slot and try to load its STL now. Returns an unregister function. */
  registerSlot(slot: MeshSlot): () => void {
    if (this.disposed) return () => undefined;
    this.slots.add(slot);
    void this.applySlot(slot, this.generation);
    return () => {
      this.slots.delete(slot);
    };
  }

  private async applySlot(slot: MeshSlot, gen: number): Promise<boolean> {
    const group = await this.loadMesh(slot.meshPath, slot.meshAlignXyzRpy, slot.material, slot.edgeMaterial);
    if (this.disposed || gen !== this.generation || !this.slots.has(slot)) {
      // Stale or unregistered: release the per-group EdgesGeometry (shared STL geometry is released by the cache).
      if (group) disposeObject(group);
      return false;
    }
    if (!group) {
      slot.onMiss?.();
      return false;
    }
    slot.onLoaded(group);
    return true;
  }

  /**
   * Forget cached results (including misses) and retry every slot; newly dropped STLs replace primitives.
   * Replaced geometries stay alive until the replacements are in place, so live meshes never lose their buffers.
   */
  async reloadMeshes(): Promise<number> {
    if (this.disposed) return 0;
    for (const g of this.cache.values()) this.retired.push(g);
    this.cache.clear();
    const gen = ++this.generation;
    const results = await Promise.all(Array.from(this.slots).map((s) => this.applySlot(s, gen)));
    if (!this.disposed && gen === this.generation) {
      for (const g of this.retired.splice(0)) void g.then((geo) => geo?.dispose());
      return results.filter(Boolean).length;
    }
    return 0;
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    for (const g of this.cache.values()) void g.then((geo) => geo?.dispose());
    for (const g of this.retired.splice(0)) void g.then((geo) => geo?.dispose());
    this.cache.clear();
    this.slots.clear();
  }
}

export const MESH_EDGE_COLOR = EDGE_COLOR;
