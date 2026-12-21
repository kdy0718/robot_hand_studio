// Stage 4 placeholder: no uPlot graph is built in Stage 3.
import { el } from './dom';

export class RealtimeGraph {
  render(container: HTMLElement): void {
    const box = el('div', 'placeholder');
    box.append(el('h3', '', 'Realtime Graph'), el('p', '', 'Stage 4: realtime graph is not available in this build.'));
    container.appendChild(box);
  }
}
