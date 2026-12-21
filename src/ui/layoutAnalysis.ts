// Layout Lab analysis scheduler (pure, no DOM). Debounces slider-triggered runs, guards every result with monotonic
// tokens and treats AnalysisCancelledError as silent. No arbiter / transport imports (Layout Lab isolation).

import { AnalysisCancelledError } from '../analysis/graspWorkerClient';
import type { SnapshotComparisonRow, TestObject, WorkspaceResult } from '../analysis/graspAnalyzer';
import type { GraspTask, GraspTaskResult } from '../analysis/graspTasks';
import type { HandProfile } from '../core/profileSchema';
import type { LayoutSnapshot } from '../analysis/graspAnalyzer';

export const DEFAULT_DEBOUNCE_MS = 150;

/** Structural subset of GraspWorkerClient (so tests can inject fakes). */
export interface AnalysisRunner {
  readonly isUsingWorker: boolean;
  run(task: GraspTask): Promise<GraspTaskResult>;
  cancel(): void;
}

export interface LiveMetrics {
  workspace: WorkspaceResult | null;
  /** Grasp score and contact count; null when no test object or not yet computed. */
  grasp: { score: number; contacts: number } | null;
}

export interface LiveState {
  pending: boolean;
  metrics: LiveMetrics;
  error: string | null;
}

export interface CompareState {
  pending: boolean;
  rows: SnapshotComparisonRow[] | null;
  error: string | null;
}

export interface SchedulerOptions {
  live: AnalysisRunner;
  compare: AnalysisRunner;
  onLive: (s: LiveState) => void;
  onCompare: (s: CompareState) => void;
  debounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class LayoutAnalysisScheduler {
  private liveToken = 0;
  private compareToken = 0;
  private timer: unknown = null;
  private disposed = false;
  private metrics: LiveMetrics = { workspace: null, grasp: null };
  private readonly debounceMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(private readonly o: SchedulerOptions) {
    this.debounceMs = o.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** Last good metrics stay visible while a newer run is pending. */
  getMetrics(): LiveMetrics {
    return this.metrics;
  }

  /** Invalidates in-flight live work right away and (re)starts the debounce. */
  scheduleLive(profile: HandProfile, testObject: TestObject | null): void {
    if (this.disposed) return;
    const token = ++this.liveToken;
    this.o.live.cancel();
    if (this.timer !== null) this.clearTimer(this.timer);
    this.o.onLive({ pending: true, metrics: this.metrics, error: null });
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.runLive(token, profile, testObject);
    }, this.debounceMs);
  }

  private async runTask(runner: AnalysisRunner, task: GraspTask): Promise<GraspTaskResult> {
    const startedOnWorker = runner.isUsingWorker;
    try {
      return await runner.run(task);
    } catch (err) {
      // A worker that failed to start asynchronously switches the client to direct mode: retry once there.
      if (!(err instanceof AnalysisCancelledError) && startedOnWorker && !runner.isUsingWorker) return runner.run(task);
      throw err;
    }
  }

  private async runLive(token: number, profile: HandProfile, testObject: TestObject | null): Promise<void> {
    const stale = (): boolean => this.disposed || token !== this.liveToken;
    try {
      const w = await this.runTask(this.o.live, { kind: 'workspace', profile, options: { voxelSizeMm: 6 } });
      if (stale()) return;
      if (w.kind !== 'workspace') {
        this.o.onLive({ pending: false, metrics: this.metrics, error: `unexpected analysis result '${w.kind}'` });
        return;
      }
      let grasp: LiveMetrics['grasp'] = null;
      if (testObject) {
        const g = await this.runTask(this.o.live, { kind: 'grasp', profile, testObject });
        if (stale()) return;
        if (g.kind !== 'grasp') {
          this.o.onLive({ pending: false, metrics: this.metrics, error: `unexpected analysis result '${g.kind}'` });
          return;
        }
        grasp = { score: g.result.graspScore, contacts: g.result.contactCount };
      }
      this.metrics = { workspace: w.result, grasp };
      this.o.onLive({ pending: false, metrics: this.metrics, error: null });
    } catch (err) {
      if (stale()) return; // superseded or disposed: stay silent
      if (err instanceof AnalysisCancelledError) {
        // The current request was cancelled without a replacement: clear "computing..." without flashing an error.
        this.o.onLive({ pending: false, metrics: this.metrics, error: null });
        return;
      }
      this.o.onLive({ pending: false, metrics: this.metrics, error: msg(err) });
    }
  }

  /** Runs the A/B comparison of the given snapshots. A newer call supersedes an older one. */
  runCompare(snapshots: LayoutSnapshot[]): void {
    if (this.disposed) return;
    const token = ++this.compareToken;
    if (snapshots.length === 0) {
      this.o.compare.cancel();
      this.o.onCompare({ pending: false, rows: [], error: null });
      return;
    }
    this.o.onCompare({ pending: true, rows: null, error: null });
    void (async () => {
      const stale = (): boolean => this.disposed || token !== this.compareToken;
      try {
        const r = await this.runTask(this.o.compare, { kind: 'compare', snapshots });
        if (stale()) return;
        if (r.kind !== 'compare') {
          this.o.onCompare({ pending: false, rows: null, error: `unexpected analysis result '${r.kind}'` });
          return;
        }
        this.o.onCompare({ pending: false, rows: r.result, error: null });
      } catch (err) {
        if (stale()) return;
        if (err instanceof AnalysisCancelledError) {
          this.o.onCompare({ pending: false, rows: null, error: null });
          return;
        }
        this.o.onCompare({ pending: false, rows: null, error: msg(err) });
      }
    })();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.o.live.cancel();
    this.o.compare.cancel();
  }
}
