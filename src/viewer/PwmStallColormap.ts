export function pwmStallColor(pwm: number, stalled: boolean): string {
  if (stalled) return '#ff3355';
  const normalized = Math.max(0, Math.min(255, pwm));
  return `rgb(${normalized}, ${255 - normalized}, 128)`;
}
