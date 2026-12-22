// Bounded per-(node, stream) ring buffers over real NodeStore events (no DOM). No resampling and no interpolation.

import type { NodeStoreEvent } from '../core/nodeStore';
import type { CalLine, NodeId, TelemLine } from '../protocol/types';

export type GraphStream = 'telem' | 'cal';

export const DEFAULT_MAX_SAMPLES = 1200;
export const WINDOW_CHOICES_S = [10, 30, 60, 120] as const;
/** A silence longer than this breaks the drawn line (both streams are nominally 10 Hz). */
export const GAP_S = 0.5;

export const SERIES = {
  telem: [
    { key: 'sg90', label: 'SG90 cmd (rel°, slew-limited)', scale: 'deg' },
    { key: 'mcp', label: 'MCP (°)', scale: 'deg' },
    { key: 'pip', label: 'PIP (°)', scale: 'deg' },
    { key: 'pwma', label: 'PWM A', scale: 'pwm' },
    { key: 'pwmb', label: 'PWM B', scale: 'pwm' },
  ],
  cal: [
    { key: 'bx', label: 'bx', scale: 'mag' },
    { key: 'by', label: 'by', scale: 'mag' },
    { key: 'bz', label: 'bz', scale: 'mag' },
    { key: 'deg', label: 'deg', scale: 'deg' },
  ],
} as const;

export interface GraphSample {
  seq: number;
  atMs: number;
  /** Seconds since the first sample of this buffer; never decreases within one ring. */
  tSec: number;
  line: TelemLine | CalLine;
}

export class GraphBuffer {
  private readonly rings = new Map<string, GraphSample[]>();
  /** Survives clear(): an already seen event can never be re-added. */
  private readonly lastSeq = new Map<string, number>();
  private originMs: number | null = null;

  constructor(private readonly maxSamples: number = DEFAULT_MAX_SAMPLES) {}

  /** Adds one @TELEM / @CAL event. Returns false for other kinds and for duplicates. */
  ingest(ev: NodeStoreEvent): boolean {
    if (ev.kind !== 'telem' && ev.kind !== 'cal') return false;
    const key = `${ev.nodeId}:${ev.kind}`;
    if (ev.seq <= (this.lastSeq.get(key) ?? 0)) return false;
    this.lastSeq.set(key, ev.seq);
    this.originMs ??= ev.atMs;
    let ring = this.rings.get(key);
    if (!ring) this.rings.set(key, (ring = []));
    const prev = ring.length > 0 ? ring[ring.length - 1].tSec : 0;
    ring.push({ seq: ev.seq, atMs: ev.atMs, tSec: Math.max(prev, (ev.atMs - this.originMs) / 1000), line: ev.line });
    if (ring.length > this.maxSamples) ring.shift();
    return true;
  }

  /** A detached copy: later ingestion (and its eviction) never changes what a paused view holds. */
  snapshot(): GraphBuffer {
    const copy = new GraphBuffer(this.maxSamples);
    copy.originMs = this.originMs;
    for (const [k, v] of this.lastSeq) copy.lastSeq.set(k, v);
    for (const [k, ring] of this.rings) copy.rings.set(k, [...ring]);
    return copy;
  }

  samples(nodeId: NodeId, stream: GraphStream): readonly GraphSample[] {
    return this.rings.get(`${nodeId}:${stream}`) ?? [];
  }

  /** The last `windowS` seconds up to (and including) sample `maxSeq` (used to freeze a paused view). */
  window(nodeId: NodeId, stream: GraphStream, windowS: number, maxSeq = Infinity): GraphSample[] {
    const all = this.samples(nodeId, stream).filter((s) => s.seq <= maxSeq);
    if (all.length === 0) return [];
    const from = all[all.length - 1].tSec - windowS;
    return all.filter((s) => s.tSec >= from);
  }

  /** Highest event seq stored in any ring. */
  latestSeq(): number {
    return Math.max(0, ...this.lastSeq.values());
  }

  clear(nodeId?: NodeId, stream?: GraphStream): void {
    if (nodeId !== undefined && stream !== undefined) this.rings.delete(`${nodeId}:${stream}`);
    else {
      this.rings.clear();
      this.originMs = null;
    }
  }
}

/**
 * Column data for the chart: [x, series...]. A null row is inserted across silences and axis changes, and offline
 * telemetry is drawn as null. This only affects drawing: the stored samples and CSV keep what really arrived.
 */
export function toPlotData(stream: GraphStream, samples: readonly GraphSample[]): Array<Array<number | null>> {
  const keys: readonly string[] = SERIES[stream].map((s) => s.key);
  const x: number[] = [];
  const cols: Array<Array<number | null>> = keys.map(() => []);
  let prev: GraphSample | null = null;
  for (const s of samples) {
    const axisChanged = prev !== null && s.line.kind === 'cal' && prev.line.kind === 'cal' && s.line.axis !== prev.line.axis;
    if (prev !== null && (axisChanged || s.tSec - prev.tSec > GAP_S)) {
      x.push((prev.tSec + s.tSec) / 2);
      for (const c of cols) c.push(null);
    }
    x.push(s.tSec);
    const values = s.line as unknown as Record<string, number>;
    const offline = s.line.kind === 'telem' && !s.line.online;
    keys.forEach((k, i) => cols[i].push(!offline && Number.isFinite(values[k]) ? values[k] : null));
    prev = s;
  }
  return [x, ...cols];
}

/** RFC 4180 field quoting. */
export function csvField(value: string | number): string {
  const s = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CSV_HEADERS: Record<GraphStream, string> = {
  telem: 'node_id,stream,seq,t_rel_s,at_ms,online,mode,sg90_cmd_rel_deg,mcp_deg,pip_deg,pwma,pwmb',
  cal: 'node_id,stream,seq,t_rel_s,at_ms,axis,cmd,status,mask,point,plane,bx,by,bz,deg',
};

export function toCsv(nodeId: NodeId, stream: GraphStream, samples: readonly GraphSample[]): string {
  const rows = [CSV_HEADERS[stream]];
  for (const s of samples) {
    const l = s.line;
    const head: Array<string | number> = [nodeId, stream, s.seq, s.tSec.toFixed(3), Math.round(s.atMs)];
    const body: Array<string | number> =
      l.kind === 'telem'
        ? [l.online ? 1 : 0, l.mode, l.sg90, l.mcp, l.pip, l.pwma, l.pwmb]
        : [l.axis, l.cmd, l.status, l.mask, l.point, l.plane, l.bx, l.by, l.bz, l.deg];
    rows.push([...head, ...body].map(csvField).join(','));
  }
  return rows.join('\r\n') + '\r\n';
}
