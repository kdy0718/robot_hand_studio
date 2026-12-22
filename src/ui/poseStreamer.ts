// Pose streamer (pure, no DOM, no arbiter import). Steps the local PoseEngine and, ONLY while the session is live
// (connected && local && ARMED && !estopped), forwards changed targets through the facade's pos(). Arming never moves
// the hand: seedFromTelemetry() copies the live angles into the engine first, so the first streamed pose equals reality.

import type { PoseEngine } from '../core/poseEngine';
import type { PoseTarget, PoseTargets } from '../core/profileSchema';

export interface StreamPort {
  isLive(): boolean;
  /** False while this node is offline, stale, in FAILSAFE or stalled: it is then never streamed. */
  canControlNode(id: number): boolean;
  /** Optional bounds check: a reason means the target must be dropped, not retried. */
  validateTarget?(id: number, target: PoseTarget): string | null;
  pos(id: number, sg90: number, mcp: number, pip: number): Promise<boolean>;
}

/** Splits pose targets into controllable nodes and skipped node ids. */
export function splitControllable(
  targets: PoseTargets,
  can: (id: number) => boolean,
): { allowed: PoseTargets; skipped: number[] } {
  const allowed: PoseTargets = {};
  const skipped: number[] = [];
  for (const [k, t] of Object.entries(targets)) {
    const id = Number(k);
    if (can(id)) allowed[id] = t;
    else skipped.push(id);
  }
  return { allowed, skipped };
}

export interface TelemetryAngles {
  online: boolean;
  fresh: boolean;
  sg90: number;
  mcp: number;
  pip: number;
}

const key = (t: { sg90: number; mcp: number; pip: number }): string =>
  `${t.sg90.toFixed(2)}|${t.mcp.toFixed(2)}|${t.pip.toFixed(2)}`;

export class PoseStreamer {
  private readonly lastSent = new Map<number, string>();
  /** Nodes the user explicitly targeted since the last clear(); unseeded nodes are never streamed implicitly. */
  private readonly targeted = new Set<number>();
  sentCount = 0;
  /** Bumped by clear() / seedFromTelemetry() so a late refused pos() can never touch the new epoch. */
  private gen = 0;

  constructor(
    private readonly port: StreamPort,
    private readonly engine: PoseEngine,
  ) {}

  /** Cancels active playback immediately and forgets what was sent (E-STOP, DISARMED, observe_only, disconnect). */
  clear(): void {
    this.gen++;
    this.engine.abort();
    this.lastSent.clear();
    this.targeted.clear();
  }

  /** Records an explicit user target so these nodes may be streamed even if they were not seeded from telemetry. */
  markTargeted(ids: number[]): void {
    for (const id of ids) this.targeted.add(id);
  }

  /** Copies fresh telemetry into the engine and records it as already sent, so arming cannot move the hand. */
  seedFromTelemetry(live: Map<number, TelemetryAngles>): void {
    this.gen++;
    const seeded: PoseTargets = {};
    for (const [id, t] of live) {
      if (t.online && t.fresh) seeded[id] = { sg90: t.sg90, mcp: t.mcp, pip: t.pip };
    }
    this.engine.abort();
    this.engine.setCurrent(seeded);
    this.lastSent.clear();
    this.targeted.clear();
    const cur = this.engine.getCurrent();
    for (const id of Object.keys(seeded)) {
      const c = cur[Number(id)];
      if (c) this.lastSent.set(Number(id), key(c));
    }
  }

  /** True while the node is seeded or explicitly targeted. */
  isTracked(id: number): boolean {
    return this.targeted.has(id) || this.lastSent.has(id);
  }

  /** Re-bases one node on its live angles without targeting it: nothing is sent until new user input. */
  adoptNode(id: number, angles: PoseTarget): void {
    this.engine.setNodeCurrent(id, { sg90: angles.sg90, mcp: angles.mcp, pip: angles.pip });
    this.targeted.delete(id);
    const cur = this.engine.getCurrent()[id];
    if (cur) this.lastSent.set(id, key(cur));
  }

  /** Forgets a node and freezes its playback, so its old target is never replayed. */
  private drop(id: number): void {
    this.targeted.delete(id);
    this.lastSent.delete(id);
    const cur = this.engine.getCurrent()[id];
    if (cur) this.engine.setNodeCurrent(id, cur);
  }

  /** Advances the engine; streams changed targets when live. Returns the engine pose. */
  step(dtMs: number): PoseTargets {
    // Blocked nodes are dropped BEFORE the engine advances, so they freeze at the last streamed pose.
    if (this.port.isLive()) {
      for (const id of new Set([...this.targeted, ...this.lastSent.keys()])) {
        if (!this.port.canControlNode(id)) this.drop(id);
      }
    }
    const pose = this.engine.step(dtMs);
    if (!this.port.isLive()) return pose;
    for (const [k, t] of Object.entries(pose)) {
      const id = Number(k);
      if (!this.lastSent.has(id) && !this.targeted.has(id)) continue; // never stream an unseeded, untargeted node
      const sig = key(t);
      if (this.lastSent.get(id) === sig) continue;
      if (this.port.validateTarget?.(id, t)) {
        this.drop(id);
        continue;
      }
      const callGen = this.gen;
      this.lastSent.set(id, sig);
      this.sentCount++;
      // The facade never rejects; a refused (false) setpoint is rolled back so the next live step() retries it.
      void this.port.pos(id, t.sg90, t.mcp, t.pip).then((ok) => {
        if (!ok) {
          this.sentCount = Math.max(0, this.sentCount - 1);
          if (this.gen === callGen && this.lastSent.get(id) === sig) this.lastSent.delete(id);
        }
      });
    }
    return pose;
  }
}
