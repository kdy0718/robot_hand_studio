// Articulated hand rig: one holder Group per link, positioned each frame from FK matrices
// (World -> Wrist -> Palm -> FingerBase -> SG90 -> MCP -> PIP -> DIP -> Tip, Z-up, mm).
// Each holder starts with a procedural CAD-style primitive; an STL (if present) replaces it in place.

import {
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  Line,
  LineBasicMaterial,
  MeshStandardMaterial,
} from 'three';
import type { FingerFK, HandFK } from '../core/kinematics';
import type { FingerDef, FingerLinkName, HandProfile, LinkVisual } from '../core/profileSchema';
import {
  alarmPulse,
  COLOR_CRIMSON,
  COLOR_CRIMSON_DARK,
  resolveFingerLinkStatuses,
  statusBaseColor,
  type LinkStatus,
  type LinkStatusInput,
} from './statusColors';
import { buildProceduralLink, buildProceduralPalm, disposeObject, type MeshLoader } from './meshLoader';

export const LINK_ORDER: readonly FingerLinkName[] = ['sg90', 'proximal', 'middle', 'distal'];
type FrameName = 'sg90' | 'mcp' | 'pip' | 'dip';
const LINK_FRAME: Record<FingerLinkName, FrameName> = {
  sg90: 'sg90',
  proximal: 'mcp',
  middle: 'pip',
  distal: 'dip',
};
const DEFAULT_RADIUS: Record<FingerLinkName, number> = { sg90: 7, proximal: 5, middle: 4.5, distal: 4 };

interface LinkNode {
  holder: Group;
  content: Group;
  material: MeshStandardMaterial;
  frame: FrameName;
  index: number;
  unregister: (() => void) | null;
  /** True while `content` is an STL-backed group (so a later miss can restore the procedural primitive). */
  usingStl: boolean;
}

interface FingerRig {
  finger: FingerDef;
  links: Record<FingerLinkName, LinkNode>;
  couplerAttr: BufferAttribute | null;
  statuses: Record<FingerLinkName, LinkStatus>;
}

export interface HandRigOptions {
  /** Ghost rigs are translucent, primitives-only, and never colour-coded by status. */
  ghost?: boolean;
  loader?: MeshLoader;
}

const _c1 = new Color();
const _c2 = new Color();

function makeMaterial(ghost: boolean): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: '#9E9E9E',
    metalness: 0,
    roughness: 0.85,
    flatShading: true,
    transparent: ghost,
    opacity: ghost ? 0.28 : 1,
    depthWrite: !ghost,
  });
}

export class HandRig {
  readonly root = new Group();
  private readonly ghost: boolean;
  private readonly loader: MeshLoader | undefined;
  private readonly edgeMaterial: LineBasicMaterial;
  private readonly couplerMaterial: LineBasicMaterial;
  private readonly palmHolder = new Group();
  private palmContent = new Group();
  private readonly palmMaterial: MeshStandardMaterial;
  private palmUnregister: (() => void) | null = null;
  private palmUsingStl = false;
  private readonly fingers = new Map<number, FingerRig>();
  private readonly materials: MeshStandardMaterial[] = [];
  private readonly lines: Line[] = [];

  constructor(profile: HandProfile, options: HandRigOptions = {}) {
    this.ghost = options.ghost ?? false;
    this.loader = this.ghost ? undefined : options.loader;
    this.edgeMaterial = new LineBasicMaterial({
      color: '#1C1C1C',
      transparent: this.ghost,
      opacity: this.ghost ? 0.2 : 1,
    });
    this.couplerMaterial = new LineBasicMaterial({
      color: this.ghost ? '#6E6E6E' : '#7A7A7A',
      transparent: this.ghost,
      opacity: this.ghost ? 0.35 : 1,
    });
    this.palmMaterial = makeMaterial(this.ghost);
    this.materials.push(this.palmMaterial);
    this.palmHolder.matrixAutoUpdate = false;
    this.palmHolder.add(this.palmContent);
    this.root.add(this.palmHolder);
    this.buildPalm(profile);
    for (const f of profile.fingers) this.buildFinger(profile, f);
  }

  private buildPalm(profile: HandProfile): void {
    const dims = profile.palm.fallbackDimensionsMm;
    const makeFallbackPalm = (): Group => {
      const prim = buildProceduralPalm(dims, this.palmMaterial, this.edgeMaterial);
      prim.position.set(0, 0, dims[2] / 2);
      return prim;
    };
    // visuals.palm takes precedence; palm.mesh / palm.meshAlignXyzRpy remain the fallback source.
    const palmMesh = profile.visuals.palm?.mesh ?? profile.palm.mesh;
    const palmAlign = profile.visuals.palm?.meshAlignXyzRpy ?? profile.palm.meshAlignXyzRpy;
    this.setPalmContent(makeFallbackPalm());
    this.palmUsingStl = false;
    if (this.loader && palmMesh) {
      this.palmUnregister = this.loader.registerSlot({
        meshPath: palmMesh,
        meshAlignXyzRpy: palmAlign,
        material: this.palmMaterial,
        edgeMaterial: this.edgeMaterial,
        onLoaded: (g) => {
          this.setPalmContent(g);
          this.palmUsingStl = true;
        },
        onMiss: () => {
          if (this.palmUsingStl) {
            this.setPalmContent(makeFallbackPalm());
            this.palmUsingStl = false;
          }
        },
      });
    }
  }

  private setPalmContent(g: Group): void {
    this.palmHolder.remove(this.palmContent);
    disposeObject(this.palmContent);
    this.palmContent = g;
    this.palmHolder.add(g);
  }

  private buildFinger(profile: HandProfile, finger: FingerDef): void {
    const j = finger.joints;
    const ends: Record<FingerLinkName, [number, number, number]> = {
      sg90: [j.mcp.offsetFromPrevMm[0], j.mcp.offsetFromPrevMm[1], j.mcp.offsetFromPrevMm[2]],
      proximal: [0, 0, j.mcp.lengthMm],
      middle: [0, 0, j.pip.lengthMm],
      distal: [0, 0, j.dip.lengthMm],
    };
    const axes = { sg90: j.sg90.axis, proximal: j.mcp.axis, middle: j.pip.axis, distal: j.dip.axis } as const;
    const links = {} as Record<FingerLinkName, LinkNode>;

    LINK_ORDER.forEach((name, index) => {
      const material = makeMaterial(this.ghost);
      this.materials.push(material);
      const holder = new Group();
      holder.matrixAutoUpdate = false;
      const visual: LinkVisual | undefined = profile.visuals.fingers[finger.nodeId]?.[name];
      const makeFallbackLink = (): Group =>
        buildProceduralLink(
          {
            hubAxis: axes[name],
            endMm: ends[name],
            radiusMm: visual?.fallbackRadiusMm ?? DEFAULT_RADIUS[name],
            tip: name === 'distal',
          },
          material,
          this.edgeMaterial,
        );
      const content = makeFallbackLink();
      holder.add(content);
      this.root.add(holder);
      const node: LinkNode = {
        holder,
        content,
        material,
        frame: LINK_FRAME[name],
        index,
        unregister: null,
        usingStl: false,
      };
      if (this.loader && visual?.mesh) {
        node.unregister = this.loader.registerSlot({
          meshPath: visual.mesh,
          meshAlignXyzRpy: visual.meshAlignXyzRpy,
          material,
          edgeMaterial: this.edgeMaterial,
          onLoaded: (g) => {
            node.holder.remove(node.content);
            disposeObject(node.content);
            node.content = g;
            node.holder.add(g);
            node.usingStl = true;
          },
          onMiss: () => {
            if (!node.usingStl) return;
            const prim = makeFallbackLink();
            node.holder.remove(node.content);
            disposeObject(node.content);
            node.content = prim;
            node.holder.add(prim);
            node.usingStl = false;
          },
        });
      }
      links[name] = node;
    });

    // PIP-DIP four-bar coupling made visible: a line from the PIP joint to the DIP joint.
    let couplerAttr: BufferAttribute | null = null;
    if (j.dip.coupling.type === 'four_bar') {
      const geom = new BufferGeometry();
      couplerAttr = new BufferAttribute(new Float32Array(6), 3);
      geom.setAttribute('position', couplerAttr);
      const line = new Line(geom, this.couplerMaterial);
      line.frustumCulled = false;
      this.root.add(line);
      this.lines.push(line);
    }
    this.fingers.set(finger.nodeId, {
      finger,
      links,
      couplerAttr,
      statuses: { sg90: 'normal', proximal: 'normal', middle: 'normal', distal: 'normal' },
    });
  }

  /** Position every link from FK. Joints absent from the FK (e.g. profile changed) are skipped. */
  update(fk: HandFK): void {
    this.palmHolder.matrix.copy(fk.palm);
    this.palmHolder.matrixWorldNeedsUpdate = true;
    for (const [id, rig] of this.fingers) {
      const f: FingerFK | undefined = fk.fingers.get(id);
      if (!f) continue;
      for (const name of LINK_ORDER) {
        const node = rig.links[name];
        node.holder.matrix.copy(f[node.frame]);
        node.holder.matrixWorldNeedsUpdate = true;
      }
      if (rig.couplerAttr) {
        const p = f.pointsMm.pip;
        const d = f.pointsMm.dip;
        rig.couplerAttr.setXYZ(0, p[0], p[1], p[2]);
        rig.couplerAttr.setXYZ(1, d[0], d[1], d[2]);
        rig.couplerAttr.needsUpdate = true;
      }
    }
  }

  /** Apply per-finger status colours. `statuses` null/absent -> neutral monochrome. Ghost rigs ignore status. */
  setStatus(statuses: Map<number, LinkStatusInput | null> | null, timeMs: number): void {
    if (this.ghost) return;
    const pulse = alarmPulse(timeMs);
    for (const [id, rig] of this.fingers) {
      const input = statuses?.get(id) ?? null;
      rig.statuses = resolveFingerLinkStatuses(input);
      for (const name of LINK_ORDER) {
        const node = rig.links[name];
        const status = rig.statuses[name];
        if (status === 'alarm') {
          _c1.set(COLOR_CRIMSON_DARK);
          _c2.set(COLOR_CRIMSON);
          node.material.color.copy(_c1).lerp(_c2, pulse);
        } else {
          node.material.color.set(statusBaseColor(status, node.index));
        }
      }
    }
  }

  getLinkStatuses(nodeId: number): Record<FingerLinkName, LinkStatus> | undefined {
    return this.fingers.get(nodeId)?.statuses;
  }

  setVisible(v: boolean): void {
    this.root.visible = v;
  }

  dispose(): void {
    this.palmUnregister?.();
    for (const rig of this.fingers.values()) {
      for (const name of LINK_ORDER) {
        rig.links[name].unregister?.();
        disposeObject(rig.links[name].content);
      }
    }
    disposeObject(this.palmContent);
    for (const l of this.lines) l.geometry.dispose();
    for (const m of this.materials) m.dispose();
    this.edgeMaterial.dispose();
    this.couplerMaterial.dispose();
    this.root.clear();
    this.fingers.clear();
  }
}
