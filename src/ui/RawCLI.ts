// Stage 4 placeholder: no raw CLI is built in Stage 3.
import { el } from './dom';

export class RawCLI {
  render(container: HTMLElement): void {
    const box = el('div', 'placeholder');
    box.append(el('h3', '', 'Raw CLI'), el('p', '', 'Stage 4: raw CLI is not available in this build.'));
    container.appendChild(box);
  }
}
