// Shared request/response types and dispatch for Layout Lab analysis. Used by the Web Worker and by the
// direct-call fallback so both paths behave identically. Pure computation: no transport, no arbiter.

import {
  analyzeWorkspaceAndOpposability,
  checkModuleInterference,
  compareLayoutSnapshots,
  evaluateTestObjectGrasp,
  type CompareOptions,
  type GraspOptions,
  type GraspResult,
  type InterferenceResult,
  type LayoutSnapshot,
  type SnapshotComparisonRow,
  type TestObject,
  type WorkspaceOptions,
  type WorkspaceResult,
} from './graspAnalyzer';
import type { HandProfile } from '../core/profileSchema';

export type GraspTask =
  | { kind: 'interference'; profile: HandProfile }
  | { kind: 'workspace'; profile: HandProfile; options?: WorkspaceOptions }
  | { kind: 'grasp'; profile: HandProfile; testObject: TestObject; options?: GraspOptions }
  | { kind: 'compare'; snapshots: LayoutSnapshot[]; options?: CompareOptions };

export type GraspTaskResult =
  | { kind: 'interference'; result: InterferenceResult }
  | { kind: 'workspace'; result: WorkspaceResult }
  | { kind: 'grasp'; result: GraspResult }
  | { kind: 'compare'; result: SnapshotComparisonRow[] };

export interface GraspWorkerRequest {
  id: number;
  task: GraspTask;
}

export type GraspWorkerResponse =
  | { id: number; ok: true; payload: GraspTaskResult }
  | { id: number; ok: false; error: string };

export function runGraspTask(task: GraspTask): GraspTaskResult {
  switch (task.kind) {
    case 'interference':
      return { kind: 'interference', result: checkModuleInterference(task.profile) };
    case 'workspace':
      return { kind: 'workspace', result: analyzeWorkspaceAndOpposability(task.profile, task.options) };
    case 'grasp':
      return { kind: 'grasp', result: evaluateTestObjectGrasp(task.profile, task.testObject, task.options) };
    case 'compare':
      return { kind: 'compare', result: compareLayoutSnapshots(task.snapshots, task.options) };
  }
}
