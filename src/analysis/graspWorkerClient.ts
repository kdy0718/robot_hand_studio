// Main-thread client for the Layout Lab analysis worker.
// - A new request supersedes (rejects) any pending one; the worker is terminated and recreated so
//   long-running stale computations are really cancelled.
// - Falls back to direct in-thread calls when `Worker` is unavailable or fails to start.

import {
  runGraspTask,
  type GraspTask,
  type GraspTaskResult,
  type GraspWorkerRequest,
  type GraspWorkerResponse,
} from './graspTasks';

export class AnalysisCancelledError extends Error {
  constructor(message = 'Analysis request superseded or cancelled') {
    super(message);
    this.name = 'AnalysisCancelledError';
  }
}

interface Pending {
  id: number;
  resolve: (r: GraspTaskResult) => void;
  reject: (e: Error) => void;
}

export interface WorkerLike {
  onmessage: ((ev: MessageEvent<GraspWorkerResponse>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  /** Optional so minimal test doubles stay compatible; real Workers fire it on structured-clone failures. */
  onmessageerror?: ((ev: MessageEvent) => void) | null;
  postMessage(message: GraspWorkerRequest): void;
  terminate(): void;
}

export type WorkerFactory = () => WorkerLike;

function defaultFactory(): WorkerLike {
  return new Worker(new URL('./graspWorker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;
}

export class GraspWorkerClient {
  private worker: WorkerLike | null = null;
  private pending: Pending | null = null;
  private nextId = 1;
  private disposed = false;
  private useFallback: boolean;
  private readonly factory: WorkerFactory;

  /** `factory` is injectable for tests; pass `null` to force direct-call mode. */
  constructor(factory: WorkerFactory | null = typeof Worker === 'undefined' ? null : defaultFactory) {
    this.factory = factory ?? defaultFactory;
    // The default argument already yields null when `Worker` is unavailable; an injected factory is always used.
    this.useFallback = factory === null;
  }

  get isUsingWorker(): boolean {
    return !this.useFallback && !this.disposed;
  }

  /** Run a task. Any previously pending request is rejected with AnalysisCancelledError. */
  run(task: GraspTask): Promise<GraspTaskResult> {
    if (this.disposed) return Promise.reject(new Error('GraspWorkerClient disposed'));
    this.cancel();

    if (!this.useFallback) {
      try {
        return this.runInWorker(task);
      } catch {
        this.useFallback = true;
        this.killWorker();
      }
    }
    return this.runDirect(task);
  }

  /** Reject the pending request (if any) and terminate the worker so stale work stops. */
  cancel(): void {
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(new AnalysisCancelledError());
      this.killWorker();
    }
  }

  dispose(): void {
    this.cancel();
    this.killWorker();
    this.disposed = true;
  }

  private runDirect(task: GraspTask): Promise<GraspTaskResult> {
    // Defer so a following run() can supersede before the (synchronous) computation starts.
    const id = this.nextId++;
    return new Promise<GraspTaskResult>((resolve, reject) => {
      this.pending = { id, resolve, reject };
      queueMicrotask(() => {
        if (!this.pending || this.pending.id !== id) return;
        this.pending = null;
        try {
          resolve(runGraspTask(task));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  private runInWorker(task: GraspTask): Promise<GraspTaskResult> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    let resolve!: (r: GraspTaskResult) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<GraspTaskResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.pending = { id, resolve, reject };
    try {
      // Outside the Promise executor: a synchronous send failure must reach run()'s catch and fall back.
      worker.postMessage({ id, task });
    } catch (err) {
      if (this.pending?.id === id) this.pending = null;
      throw err;
    }
    return promise;
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const w = this.factory();
    w.onmessage = (ev) => {
      const msg = ev.data;
      const p = this.pending;
      if (!p || p.id !== msg.id) return; // stale response from a superseded request
      this.pending = null;
      if (msg.ok) p.resolve(msg.payload);
      else p.reject(new Error(msg.error));
    };
    const fail = () => {
      const p = this.pending;
      this.pending = null;
      this.killWorker();
      this.useFallback = true;
      if (p) p.reject(new Error('Analysis worker failed; falling back to direct calls'));
    };
    w.onerror = fail;
    w.onmessageerror = fail;
    this.worker = w;
    return w;
  }

  private killWorker(): void {
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.onmessageerror = null;
      this.worker.terminate();
      this.worker = null;
    }
  }
}
