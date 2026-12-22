// Tab 4 graph: uPlot over real NodeStore events. Recording is continuous; drawing happens only from update() while
// the tab is visible.

import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import type { HandProfile } from '../core/profileSchema';
import { button, downloadText, el } from './dom';
import { GraphBuffer, SERIES, WINDOW_CHOICES_S, toCsv, toPlotData, type GraphStream } from './graphBuffer';
import type { HardwareSession } from './hardwareSession';

const CHART_HEIGHT = 260;
const STROKES = ['#c28a2e', '#e0e0e0', '#6f9fd8', '#c93b3b', '#7fae7a'];

export class RealtimeGraph {
  private readonly buffer = new GraphBuffer();
  private readonly nodeSel = el('select');
  private readonly streamSel = el('select');
  private readonly windowSel = el('select');
  private readonly pauseBtn = button('Pause View', '', 'Freeze the chart; recording continues');
  private readonly toggles = el('div', 'row');
  private readonly chartHost = el('div', 'chart');
  private readonly note = el('div', 'hint');
  private readonly hidden = new Set<string>();
  private readonly unsub: () => void;
  private readonly resizeObserver: ResizeObserver;
  private plot: uPlot | null = null;
  private plotStream: GraphStream | null = null;
  private active = false;
  /** Frozen copy of the samples shown while paused; null = live. */
  private pausedBuffer: GraphBuffer | null = null;
  private wasConnected: boolean;
  private readonly unsubSession: () => void;
  private dataDirty = true;
  private viewDirty = true;

  constructor(
    container: HTMLElement,
    private readonly session: HardwareSession,
  ) {
    this.streamSel.add(new Option('Telemetry: Angles & PWM', 'telem'));
    this.streamSel.add(new Option('Sensor: CAL bx/by/bz/deg', 'cal'));
    for (const s of WINDOW_CHOICES_S) this.windowSel.add(new Option(`${s}s`, String(s)));
    this.windowSel.value = '30';
    this.nodeSel.title = 'Node';
    this.streamSel.title = 'Stream';
    this.windowSel.title = 'Time window';
    const clear = button('Clear', '', 'Discard the recorded samples of this node and stream');
    const csv = button('Export CSV');

    this.nodeSel.addEventListener('change', () => this.invalidate());
    this.windowSel.addEventListener('change', () => this.invalidate());
    this.streamSel.addEventListener('change', () => {
      this.buildToggles();
      this.invalidate();
    });
    this.pauseBtn.addEventListener('click', () => {
      this.pausedBuffer = this.pausedBuffer === null ? this.buffer.snapshot() : null;
      const paused = this.pausedBuffer !== null;
      this.pauseBtn.textContent = paused ? 'Resume' : 'Pause View';
      this.pauseBtn.setAttribute('aria-pressed', String(paused));
      this.invalidate();
    });
    clear.addEventListener('click', () => {
      const id = this.nodeId();
      const stream = this.stream();
      this.buffer.clear(id, stream);
      this.pausedBuffer?.clear(id, stream);
      this.invalidate();
    });
    csv.addEventListener('click', () => {
      const id = this.nodeId();
      const stream = this.stream();
      downloadText(`graph_F${id}_${stream}.csv`, toCsv(id, stream, this.buffer.samples(id, stream)), 'text/csv');
    });

    const head = el('div', 'row');
    head.append(el('h2', '', 'Realtime Graph'), el('span', 'spacer'), this.nodeSel, this.streamSel);
    const controls = el('div', 'row');
    controls.append(this.windowSel, this.pauseBtn, clear, csv);
    container.append(head, controls, this.toggles, this.chartHost, this.note);
    this.buildToggles();

    this.unsub = session.subscribeNodeEvents((ev) => {
      if (this.buffer.ingest(ev)) this.dataDirty = true;
    });
    // A new link starts a new recording. A dropped link keeps it, for inspection and CSV export.
    this.wasConnected = session.connected;
    this.unsubSession = session.subscribe(() => {
      const connected = this.session.connected;
      if (!this.wasConnected && connected) {
        this.resetData();
        this.update();
      }
      this.wasConnected = connected;
    });
    this.resizeObserver = new ResizeObserver(() => this.onResize());
    this.resizeObserver.observe(this.chartHost);
  }

  private nodeId(): number {
    return Number(this.nodeSel.value);
  }

  private stream(): GraphStream {
    return this.streamSel.value === 'cal' ? 'cal' : 'telem';
  }

  private invalidate(): void {
    this.viewDirty = true;
    this.update();
  }

  /** Discards every sample and leaves pause: node ids are reused across profiles and links. */
  private resetData(): void {
    this.buffer.clear();
    this.pausedBuffer = null;
    this.pauseBtn.textContent = 'Pause View';
    this.pauseBtn.setAttribute('aria-pressed', 'false');
    this.dataDirty = true;
    this.viewDirty = true;
  }

  private buildToggles(): void {
    const stream = this.stream();
    this.toggles.textContent = '';
    SERIES[stream].forEach((s, i) => {
      const label = el('label', 'field');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = !this.hidden.has(`${stream}:${s.key}`);
      box.addEventListener('change', () => {
        if (box.checked) this.hidden.delete(`${stream}:${s.key}`);
        else this.hidden.add(`${stream}:${s.key}`);
        if (this.plotStream === stream) this.plot?.setSeries(i + 1, { show: box.checked });
      });
      label.append(box, el('span', '', s.label));
      this.toggles.append(label);
    });
  }

  private createPlot(stream: GraphStream, width: number): void {
    this.destroyPlot();
    const css = getComputedStyle(document.documentElement);
    const color = (name: string): string => css.getPropertyValue(name).trim();
    const axis = (scale: string, side: 1 | 2 | 3, grid: boolean): uPlot.Axis => ({
      scale,
      side,
      stroke: color('--text-dim'),
      grid: { show: grid, stroke: color('--border'), width: 1 },
      ticks: { stroke: color('--border'), width: 1 },
    });
    const [left, right] = stream === 'telem' ? ['deg', 'pwm'] : ['mag', 'deg'];
    const options: uPlot.Options = {
      width,
      height: CHART_HEIGHT,
      scales: { x: { time: false } },
      legend: { live: true },
      cursor: { drag: { x: false, y: false } },
      series: [
        { label: 't (s)' },
        ...SERIES[stream].map((s, i) => ({
          label: s.label,
          scale: s.scale,
          stroke: STROKES[i % STROKES.length],
          width: 1,
          show: !this.hidden.has(`${stream}:${s.key}`),
          points: { show: false },
        })),
      ],
      axes: [axis('x', 2, true), axis(left, 3, true), axis(right, 1, false)],
    };
    const empty = Array.from({ length: SERIES[stream].length + 1 }, () => [] as number[]);
    this.plot = new uPlot(options, empty as unknown as uPlot.AlignedData, this.chartHost);
    this.plotStream = stream;
  }

  private destroyPlot(): void {
    this.plot?.destroy();
    this.plot = null;
    this.plotStream = null;
  }

  private onResize(): void {
    const width = this.chartHost.clientWidth;
    if (!this.active || width <= 0) return;
    // A chart error must never escape: nothing here is allowed to reach a global safety handler.
    try {
      if (!this.plot) this.invalidate();
      else if (this.plot.width !== width) this.plot.setSize({ width, height: CHART_HEIGHT });
    } catch (err) {
      this.note.textContent = `Graph error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  setProfile(profile: HandProfile): void {
    const nodes = profile.fingers.length
      ? profile.fingers.map((f) => ({ id: f.nodeId, label: `${f.label} (F${f.nodeId})` }))
      : this.session.getNodeIds().map((id) => ({ id, label: `F${id}` }));
    this.resetData();
    this.nodeSel.textContent = '';
    for (const n of nodes) this.nodeSel.add(new Option(n.label, String(n.id)));
    this.invalidate();
  }

  setActive(visible: boolean): void {
    this.active = visible;
    if (visible) this.invalidate(); // safe while paused: the frozen copy never loses samples
  }

  update(): void {
    try {
      this.draw();
    } catch (err) {
      this.note.textContent = `Graph error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private draw(): void {
    const width = this.chartHost.clientWidth;
    // uPlot needs a measurable container: nothing is created or drawn while the tab is hidden.
    if (!this.active || width <= 0) return;
    const stream = this.stream();
    if (!this.plot || this.plotStream !== stream) {
      this.createPlot(stream, width);
      this.viewDirty = true;
    }
    if (!this.viewDirty && (this.pausedBuffer !== null || !this.dataDirty)) return;
    const source = this.pausedBuffer ?? this.buffer;
    const samples = source.window(this.nodeId(), stream, Number(this.windowSel.value));
    this.plot?.setData(toPlotData(stream, samples) as unknown as uPlot.AlignedData);
    this.note.textContent =
      samples.length > 0 ? '' : stream === 'cal' ? 'No samples: @CAL arrives only while the node is in CALIB.' : 'No samples yet.';
    this.viewDirty = false;
    if (this.pausedBuffer === null) this.dataDirty = false;
  }

  dispose(): void {
    this.active = false;
    this.unsub();
    this.unsubSession();
    this.resizeObserver.disconnect();
    this.destroyPlot();
  }
}
