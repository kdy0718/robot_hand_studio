import { BoxGeometry, EdgesGeometry, Group, LineBasicMaterial, MeshStandardMaterial } from 'three';

// EdgesGeometry.dispose lives on BufferGeometry's prototype; spy on it through the instance prototype chain.
const EdgesGeometryProto = Object.getPrototypeOf(EdgesGeometry.prototype) as { dispose: () => void };
import { describe, expect, it } from 'vitest';
import { cloneProfile } from '../src/core/profileSchema';
import { STATUS_FLAGS } from '../src/protocol/types';
import { HandRig } from '../src/viewer/handRig';
import { loadProfileFile } from './helpers';
import { MeshLoader, buildProceduralLink, buildProceduralPalm, type FetchFn } from '../src/viewer/meshLoader';
import {
  COLOR_AMBER,
  COLOR_CRIMSON,
  COLOR_NORMAL_A,
  COLOR_NORMAL_B,
  HIGH_PWM_THRESHOLD,
  alarmPulse,
  linkAxis,
  resolveFingerLinkStatuses,
  resolveLinkStatus,
  statusBaseColor,
  type LinkStatusInput,
} from '../src/viewer/statusColors';

const input = (o: Partial<LinkStatusInput> = {}): LinkStatusInput => ({ flags: 0, mode: 'PID', pwma: 0, pwmb: 0, ...o });

describe('status colour constants', () => {
  it('match the monochrome / amber / crimson spec', () => {
    expect(COLOR_NORMAL_A).toBe('#9E9E9E');
    expect(COLOR_NORMAL_B).toBe('#BDBDBD');
    expect(COLOR_AMBER).toBe('#C28A2E');
    expect(COLOR_CRIMSON).toBe('#C93B3B');
    expect(HIGH_PWM_THRESHOLD).toBe(700);
  });
});

describe('status precedence: FAILSAFE/STALL > |pwm| >= 700 > monochrome', () => {
  it('is normal with no flags and low PWM', () => {
    for (const l of ['sg90', 'proximal', 'middle', 'distal'] as const) {
      expect(resolveLinkStatus(input({ pwma: 699, pwmb: -699 }), linkAxis(l))).toBe('normal');
    }
  });

  it('uses the >= 700 per-mille threshold on |pwm| of the link axis (A=proximal, B=middle/distal)', () => {
    expect(resolveLinkStatus(input({ pwma: 700 }), 'A')).toBe('highPwm');
    expect(resolveLinkStatus(input({ pwma: -700 }), 'A')).toBe('highPwm');
    expect(resolveLinkStatus(input({ pwma: 699 }), 'A')).toBe('normal');
    expect(resolveLinkStatus(input({ pwmb: 1000 }), 'B')).toBe('highPwm');
    expect(resolveLinkStatus(input({ pwma: 900 }), 'B')).toBe('normal');
    expect(resolveLinkStatus(input({ pwmb: 900 }), 'A')).toBe('normal');
    expect(resolveLinkStatus(input({ pwma: 900, pwmb: 900 }), null)).toBe('normal');
  });

  it('STALL_A / STALL_B turn only their own axis crimson', () => {
    const a = resolveFingerLinkStatuses(input({ flags: STATUS_FLAGS.STALL_A }));
    expect(a).toEqual({ sg90: 'normal', proximal: 'alarm', middle: 'normal', distal: 'normal' });
    const b = resolveFingerLinkStatuses(input({ flags: STATUS_FLAGS.STALL_B }));
    expect(b).toEqual({ sg90: 'normal', proximal: 'normal', middle: 'alarm', distal: 'alarm' });
  });

  it('FAILSAFE (flag or mode) turns every link crimson', () => {
    const all = { sg90: 'alarm', proximal: 'alarm', middle: 'alarm', distal: 'alarm' };
    expect(resolveFingerLinkStatuses(input({ flags: STATUS_FLAGS.FAILSAFE }))).toEqual(all);
    expect(resolveFingerLinkStatuses(input({ mode: 'FAILSAFE' }))).toEqual(all);
  });

  it('alarm wins over high PWM', () => {
    expect(resolveLinkStatus(input({ flags: STATUS_FLAGS.STALL_A, pwma: 1000 }), 'A')).toBe('alarm');
    expect(resolveLinkStatus(input({ flags: STATUS_FLAGS.FAILSAFE, pwmb: 1000 }), 'B')).toBe('alarm');
    expect(resolveLinkStatus(input({ flags: STATUS_FLAGS.STALL_A, pwmb: 1000 }), 'B')).toBe('highPwm');
  });

  it('ignores unrelated flags and tolerates non-finite input', () => {
    const unrelated = STATUS_FLAGS.SENS_A_OK | STATUS_FLAGS.CAL_B_VALID | STATUS_FLAGS.TUNE_ERR | STATUS_FLAGS.CALIB_ACTIVE;
    expect(resolveLinkStatus(input({ flags: unrelated }), 'A')).toBe('normal');
    expect(resolveLinkStatus(input({ flags: NaN, pwma: NaN }), 'A')).toBe('normal');
    expect(resolveFingerLinkStatuses(null)).toEqual({ sg90: 'normal', proximal: 'normal', middle: 'normal', distal: 'normal' });
  });

  it('maps statuses to colours and pulses the alarm within 0..1', () => {
    expect(statusBaseColor('alarm', 0)).toBe(COLOR_CRIMSON);
    expect(statusBaseColor('highPwm', 1)).toBe(COLOR_AMBER);
    expect(statusBaseColor('normal', 0)).toBe(COLOR_NORMAL_A);
    expect(statusBaseColor('normal', 1)).toBe(COLOR_NORMAL_B);
    const samples = Array.from({ length: 200 }, (_, i) => alarmPulse(i * 10));
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...samples)).toBeLessThanOrEqual(1);
    expect(new Set(samples.map((s) => s.toFixed(3))).size).toBeGreaterThan(10);
    expect(alarmPulse(NaN)).toBe(0.5);
  });
});

/** Minimal valid binary STL: `triangles` copies of one triangle. */
function binaryStl(triangles = 1): ArrayBuffer {
  const buf = new ArrayBuffer(84 + 50 * triangles);
  const dv = new DataView(buf);
  dv.setUint32(80, triangles, true);
  for (let t = 0; t < triangles; t++) {
    const o = 84 + 50 * t;
    dv.setFloat32(o + 8, 1, true);
    [0, 0, 0, 10, 0, 0, 0, 10, 0].forEach((v, i) => dv.setFloat32(o + 12 + 4 * i, v, true));
  }
  return buf;
}

function respond(body: ArrayBuffer | string, status = 200, type = 'model/stl'): Response {
  return new Response(body, { status, headers: { 'content-type': type } });
}

function mats(): { m: MeshStandardMaterial; e: LineBasicMaterial } {
  return { m: new MeshStandardMaterial(), e: new LineBasicMaterial() };
}

function recorder(f: (u: string) => Response | Promise<Response>): { urls: string[]; fetchFn: FetchFn } {
  const urls: string[] = [];
  return {
    urls,
    fetchFn: async (u) => {
      urls.push(u);
      return f(u);
    },
  };
}

describe('MeshLoader fallback and caching', () => {
  it('loads a valid STL from BASE_URL/assets/<path>, applies meshAlignXyzRpy and caches the geometry', async () => {
    const c = recorder(() => respond(binaryStl()));
    const loader = new MeshLoader({ baseUrl: '/robot_hand_studio/', fetchFn: c.fetchFn });
    const { m, e } = mats();
    const g1 = await loader.loadMesh('meshes/3f_human/palm.stl', [1, 2, 3, 0, 0, 90], m, e);
    const g2 = await loader.loadMesh('meshes/3f_human/palm.stl', undefined, m, e);
    expect(g1).toBeInstanceOf(Group);
    expect(g1!.position.toArray()).toEqual([1, 2, 3]);
    expect(g1!.quaternion.z).toBeCloseTo(Math.SQRT1_2, 6);
    expect(g2!.position.toArray()).toEqual([0, 0, 0]);
    expect(c.urls).toEqual(['/robot_hand_studio/assets/meshes/3f_human/palm.stl']);
    expect(loader.cacheSize).toBe(1);
    loader.dispose();
  });

  it('falls back (null) on a 404 and caches the miss', async () => {
    const c = recorder(() => respond('Not found', 404, 'text/plain'));
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: c.fetchFn });
    expect(await loader.loadGeometry('meshes/missing.stl')).toBeNull();
    expect(await loader.loadGeometry('meshes/missing.stl')).toBeNull();
    expect(c.urls).toEqual(['/assets/meshes/missing.stl']);
    loader.dispose();
  });

  it('rejects a Vite dev 200 text/html index.html fallback without parsing it', async () => {
    const html = '<!doctype html><html><body><div id="app"></div></body></html>';
    const byType = new MeshLoader({ baseUrl: '/', fetchFn: async () => respond(html, 200, 'text/html; charset=utf-8') });
    expect(await byType.loadGeometry('meshes/a.stl')).toBeNull();
    // Even with a wrong content-type, an HTML body is detected by sniffing.
    const padded = html + ' '.repeat(80);
    const sniff = new MeshLoader({ baseUrl: '/', fetchFn: async () => respond(padded, 200, 'application/octet-stream') });
    expect(await sniff.loadGeometry('meshes/a.stl')).toBeNull();
    byType.dispose();
    sniff.dispose();
  });

  it('rejects a zero-vertex STL, truncated data and network errors', async () => {
    const zero = new MeshLoader({ baseUrl: '/', fetchFn: async () => respond(binaryStl(0)) });
    expect(await zero.loadGeometry('meshes/empty.stl')).toBeNull();
    const tiny = new MeshLoader({ baseUrl: '/', fetchFn: async () => respond(new ArrayBuffer(10)) });
    expect(await tiny.loadGeometry('meshes/tiny.stl')).toBeNull();
    const down = new MeshLoader({
      baseUrl: '/',
      fetchFn: async () => {
        throw new Error('network down');
      },
    });
    expect(await down.loadGeometry('meshes/x.stl')).toBeNull();
    for (const l of [zero, tiny, down]) l.dispose();
  });

  it('reloadMeshes() clears cached misses and swaps primitives for newly dropped STL files', async () => {
    let available = false;
    const c = recorder(() => (available ? respond(binaryStl()) : respond('nope', 404, 'text/plain')));
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: c.fetchFn });
    const { m, e } = mats();
    const loaded: Group[] = [];
    const path = 'meshes/3f_human/f2_proximal.stl';
    loader.registerSlot({ meshPath: path, material: m, edgeMaterial: e, onLoaded: (g) => loaded.push(g) });
    await loader.loadGeometry(path);
    expect(loaded).toHaveLength(0);

    expect(await loader.reloadMeshes()).toBe(0);
    expect(loaded).toHaveLength(0);

    available = true;
    expect(await loader.loadGeometry(path)).toBeNull(); // the miss is still cached
    expect(await loader.reloadMeshes()).toBe(1);
    expect(loaded).toHaveLength(1);
    expect(c.urls).toHaveLength(3);
    loader.dispose();
  });

  it('stops notifying unregistered slots and ignores reloads after dispose', async () => {
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: async () => respond(binaryStl()) });
    const { m, e } = mats();
    let hits = 0;
    const off = loader.registerSlot({ meshPath: 'meshes/a.stl', material: m, edgeMaterial: e, onLoaded: () => hits++ });
    await loader.loadGeometry('meshes/a.stl');
    await Promise.resolve();
    off();
    await loader.reloadMeshes();
    const before = hits;
    loader.dispose();
    expect(await loader.reloadMeshes()).toBe(0);
    expect(hits).toBe(before);
  });
});

describe('procedural CAD primitives (fallback geometry)', () => {
  it('builds a link whose bar reaches the inter-axis end point, plus a chamfered hub', () => {
    const { m, e } = mats();
    const g = buildProceduralLink({ hubAxis: 'y', endMm: [0, 0, 40], radiusMm: 5, tip: true }, m, e);
    expect(g.children.length).toBeGreaterThanOrEqual(4);
    let min = Infinity;
    let max = -Infinity;
    g.traverse((o) => {
      const pos = (o as unknown as { geometry?: BoxGeometry }).geometry?.getAttribute('position');
      if (!pos) return;
      for (let i = 0; i < pos.count; i++) {
        min = Math.min(min, pos.getZ(i));
        max = Math.max(max, pos.getZ(i));
      }
    });
    expect(max).toBeGreaterThanOrEqual(40);
    expect(max).toBeLessThan(45);
    expect(min).toBeLessThanOrEqual(0);
  });

  it('builds a palm box from fallbackDimensionsMm and tolerates a zero-length link', () => {
    const { m, e } = mats();
    expect(buildProceduralPalm([24, 90, 60], m, e).children).toHaveLength(2);
    expect(buildProceduralLink({ hubAxis: 'x', endMm: [0, 0, 0], radiusMm: 4 }, m, e).children).toHaveLength(2);
  });
});

describe('remediation: MeshLoader reload safety', () => {
  const stlResponder = (state: { ok: boolean }) => async () => (state.ok ? respond(binaryStl()) : respond('nope', 404, 'text/plain'));

  it('keeps the live shared geometry undisposed until replacements are in place', async () => {
    const state = { ok: true };
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: stlResponder(state) });
    const { m, e } = mats();
    const loaded: Group[] = [];
    loader.registerSlot({ meshPath: 'meshes/a.stl', material: m, edgeMaterial: e, onLoaded: (g) => loaded.push(g) });
    const geo = (await loader.loadGeometry('meshes/a.stl'))!;
    await Promise.resolve();
    let disposed = 0;
    geo.addEventListener('dispose', () => disposed++);
    const reload = loader.reloadMeshes();
    expect(disposed).toBe(0); // old geometry still referenced by the live mesh while the reload is pending
    expect(await reload).toBe(1);
    await Promise.resolve();
    expect(disposed).toBe(1); // released only after the replacement is in place
    loader.dispose();
  });

  it('discards a stale out-of-order load and releases its EdgesGeometry', async () => {
    const releases: (() => void)[] = [];
    const first = new Promise<void>((r) => releases.push(r));
    let calls = 0;
    const loader = new MeshLoader({
      baseUrl: '/',
      fetchFn: async () => {
        calls++;
        if (calls === 1) await first; // the initial load is held back past the reload
        return respond(binaryStl());
      },
    });
    const { m, e } = mats();
    const loaded: Group[] = [];
    loader.registerSlot({ meshPath: 'meshes/a.stl', material: m, edgeMaterial: e, onLoaded: (g) => loaded.push(g) });
    expect(await loader.reloadMeshes()).toBe(1); // generation 1 wins
    expect(loaded).toHaveLength(1);
    let edgeDisposed = 0;
    const origDispose = EdgesGeometryProto.dispose;
    EdgesGeometryProto.dispose = function (this: unknown) {
      edgeDisposed++;
      return origDispose.call(this);
    };
    try {
      releases[0]();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      EdgesGeometryProto.dispose = origDispose;
    }
    expect(loaded).toHaveLength(1); // the stale (generation 0) result never reached onLoaded
    expect(edgeDisposed).toBeGreaterThan(0);
    loader.dispose();
  });

  it('calls onMiss when a previously loaded STL becomes unavailable', async () => {
    const state = { ok: true };
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: stlResponder(state) });
    const { m, e } = mats();
    let loads = 0;
    let misses = 0;
    loader.registerSlot({ meshPath: 'meshes/a.stl', material: m, edgeMaterial: e, onLoaded: () => loads++, onMiss: () => misses++ });
    await loader.loadGeometry('meshes/a.stl');
    await Promise.resolve();
    expect(loads).toBe(1);
    state.ok = false;
    expect(await loader.reloadMeshes()).toBe(0);
    expect(misses).toBe(1);
    loader.dispose();
  });

  it('does not fetch or register after dispose()', async () => {
    let fetches = 0;
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: async () => (fetches++, respond(binaryStl())) });
    loader.dispose();
    expect(await loader.loadGeometry('meshes/a.stl')).toBeNull();
    const { m, e } = mats();
    let hits = 0;
    loader.registerSlot({ meshPath: 'meshes/a.stl', material: m, edgeMaterial: e, onLoaded: () => hits++ });
    expect(await loader.loadMesh('meshes/a.stl', undefined, m, e)).toBeNull();
    expect(await loader.reloadMeshes()).toBe(0);
    expect(fetches).toBe(0);
    expect(hits).toBe(0);
    expect(loader.cacheSize).toBe(0);
  });

  it('rejects an escaping mesh path without fetching', async () => {
    let fetches = 0;
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: async () => (fetches++, respond(binaryStl())) });
    expect(await loader.loadGeometry('../secret.stl')).toBeNull();
    expect(await loader.loadGeometry('%2e%2e/secret.stl')).toBeNull();
    expect(fetches).toBe(0);
    loader.dispose();
  });
});

describe('remediation: HandRig palm visuals and fallback restore', () => {
  const stlFlag = (rig: HandRig): boolean | undefined => {
    const palmHolder = rig.root.children[0] as Group;
    const content = palmHolder.children[0] as Group;
    return (content.children[0] as { userData: { sharedGeometry?: boolean } }).userData.sharedGeometry;
  };
  const tick = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
  };

  it('uses profile.visuals.palm when profile.palm.mesh is omitted', async () => {
    const p = cloneProfile(loadProfileFile('3f_human'));
    delete p.palm.mesh;
    delete p.palm.meshAlignXyzRpy;
    p.visuals.palm = { mesh: 'meshes/custom/palm.stl', meshAlignXyzRpy: [1, 2, 3, 0, 0, 0] };
    const c = recorder(() => respond(binaryStl()));
    const loader = new MeshLoader({ baseUrl: '/', fetchFn: c.fetchFn });
    const rig = new HandRig(p, { loader });
    await tick();
    expect(c.urls).toContain('/assets/meshes/custom/palm.stl');
    expect(stlFlag(rig)).toBe(true);
    const content = (rig.root.children[0] as Group).children[0] as Group;
    expect(content.position.toArray()).toEqual([1, 2, 3]);
    rig.dispose();
    loader.dispose();
  });

  it('prefers visuals.palm over palm.mesh, and falls back to palm.mesh when visuals.palm has none', async () => {
    const both = cloneProfile(loadProfileFile('3f_human'));
    both.visuals.palm = { mesh: 'meshes/v/palm.stl' };
    const c1 = recorder(() => respond('nope', 404, 'text/plain'));
    const l1 = new MeshLoader({ baseUrl: '/', fetchFn: c1.fetchFn });
    new HandRig(both, { loader: l1 }).dispose();
    await tick();
    expect(c1.urls).toContain('/assets/meshes/v/palm.stl');
    expect(c1.urls).not.toContain('/assets/meshes/3f_human/palm.stl');
    l1.dispose();

    const only = cloneProfile(loadProfileFile('3f_human'));
    only.visuals.palm = { fallbackRadiusMm: 3 };
    const c2 = recorder(() => respond('nope', 404, 'text/plain'));
    const l2 = new MeshLoader({ baseUrl: '/', fetchFn: c2.fetchFn });
    new HandRig(only, { loader: l2 }).dispose();
    await tick();
    expect(c2.urls).toContain('/assets/meshes/3f_human/palm.stl');
    l2.dispose();
  });

  it('restores the procedural palm when a previously loaded STL disappears on reload', async () => {
    const state = { ok: true };
    const loader = new MeshLoader({
      baseUrl: '/',
      fetchFn: async () => (state.ok ? respond(binaryStl()) : respond('nope', 404, 'text/plain')),
    });
    const rig = new HandRig(loadProfileFile('3f_human'), { loader });
    await tick();
    expect(stlFlag(rig)).toBe(true);
    state.ok = false;
    await loader.reloadMeshes();
    expect(stlFlag(rig)).toBeUndefined(); // procedural box again
    state.ok = true;
    expect(await loader.reloadMeshes()).toBeGreaterThan(0);
    expect(stlFlag(rig)).toBe(true);
    rig.dispose();
    loader.dispose();
  });
});

