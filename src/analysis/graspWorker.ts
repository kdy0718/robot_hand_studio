// Layout Lab analysis Web Worker (Vite ES module worker). Computation only: it never touches
// transports, the arbiter, or hardware commands.

import { runGraspTask, type GraspWorkerRequest, type GraspWorkerResponse } from './graspTasks';

interface WorkerScope {
  onmessage: ((ev: MessageEvent<GraspWorkerRequest>) => void) | null;
  postMessage(message: GraspWorkerResponse): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (ev: MessageEvent<GraspWorkerRequest>) => {
  const { id, task } = ev.data;
  try {
    scope.postMessage({ id, ok: true, payload: runGraspTask(task) });
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
