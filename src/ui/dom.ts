// Thin DOM helpers shared by the Stage 3 bindings. Dynamic strings always go through textContent (never innerHTML).

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function button(text: string, className = '', title = ''): HTMLButtonElement {
  const b = el('button', className, text);
  b.type = 'button';
  if (title) b.title = title;
  return b;
}

export function setDisabled(e: HTMLElement & { disabled: boolean }, disabled: boolean, reason = ''): void {
  e.disabled = disabled;
  if (reason) e.title = disabled ? reason : '';
}

export interface NumberPair {
  root: HTMLElement;
  slider: HTMLInputElement;
  number: HTMLInputElement;
  set(value: number, force?: boolean): void;
  setBounds(min: number, max: number): void;
  setDisabled(d: boolean): void;
}

/** Slider + numeric input kept in sync. `onInput` fires only for user edits with a finite value. */
export function numberPair(
  label: string,
  min: number,
  max: number,
  step: number,
  onInput: (value: number) => void,
): NumberPair {
  const root = el('label', 'pair');
  root.append(el('span', 'pair-label', label));
  const slider = el('input');
  slider.type = 'range';
  const number = el('input', 'num');
  number.type = 'number';
  for (const i of [slider, number]) {
    i.min = String(min);
    i.max = String(max);
    i.step = String(step);
  }
  const fire = (src: HTMLInputElement): void => {
    const v = Number(src.value);
    if (src.value.trim() === '' || !Number.isFinite(v)) return;
    if (src === slider) number.value = String(v);
    else slider.value = String(v);
    onInput(v);
  };
  slider.addEventListener('input', () => fire(slider));
  number.addEventListener('change', () => fire(number));
  root.append(slider, number);
  return {
    root,
    slider,
    number,
    set(v, force = false) {
      const s = String(Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
      if (force || document.activeElement !== number) number.value = s;
      if (force || document.activeElement !== slider) slider.value = s;
    },
    setBounds(lo, hi) {
      for (const i of [slider, number]) {
        i.min = String(lo);
        i.max = String(hi);
      }
    },
    setDisabled(d) {
      slider.disabled = d;
      number.disabled = d;
    },
  };
}

export function downloadText(filename: string, text: string, mime = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = el('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function fmt(n: number, digits: number): string {
  return Number.isFinite(n) ? n.toFixed(digits) : '-';
}
