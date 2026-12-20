export type JointPose = Record<string, number>;

export class PoseEngine {
  private poses = new Map<string, JointPose>();

  set(name: string, pose: JointPose): void {
    this.poses.set(name, { ...pose });
  }

  get(name: string): JointPose | undefined {
    const pose = this.poses.get(name);
    return pose ? { ...pose } : undefined;
  }

  list(): string[] {
    return Array.from(this.poses.keys());
  }
}
