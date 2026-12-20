export class VisualInterpolator {
  readonly frameIntervalMs: number;

  constructor(private readonly fps = 60) {
    this.frameIntervalMs = 1000 / this.fps;
  }

  step(deltaSeconds: number, from: number, to: number): number {
    const alpha = Math.min(1, deltaSeconds * this.fps);
    return from + (to - from) * alpha;
  }
}
