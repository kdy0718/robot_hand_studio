// Stage 4 placeholder: calibration controls are NOT built in Stage 3.
import { el } from './dom';

export class Calibration {
  readonly points = [0, 1, 2, 3] as const;

  render(container: HTMLElement): void {
    container.textContent = '';
    const box = el('div', 'placeholder');
    box.append(
      el('h2', '', 'Calibration & Tune'),
      el('p', '', 'Stage 4: calibration and tuning controls are not available in this build.'),
    );
    container.appendChild(box);
  }
}
