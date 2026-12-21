// Pose streamer (pure, no DOM, no arbiter import). Steps the local PoseEngine and, ONLY while the session is live
// (connected && local && ARMED && !estopped), forwards changed targets through the facade's pos(). Arming never moves
// the hand: seedFromTelemetry() copies the live angles into the engine first, so the first streamed pose equals reality.

import type { PoseEngine } from '../core/poseEngine';
import type { PoseTargets } from '../core/profileSchema';

export interface StreamPort {
  isLive(): boolean;
  pos(id: number, sg90: number, mcp: number, pip: number): Promise<boolean>;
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

  /** Advances the engine; streams changed targets when live. Returns the engine pose. */
  step(dtMs: number): PoseTargets {
    const pose = this.engine.step(dtMs);
    if (!this.port.isLive()) return pose;
    for (const [k, t] of Object.entries(pose)) {
      const id = Number(k);
      if (!this.lastSent.has(id) && !this.targeted.has(id)) continue; // never stream an unseeded, untargeted node
      const sig = key(t);
      if (this.lastSent.get(id) === sig) continue;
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
