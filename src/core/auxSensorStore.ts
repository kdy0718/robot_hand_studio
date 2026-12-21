// AuxSensorStore: bounded per-channel store for auxiliary sensor streams (separate tactile MCU, vision, VR, custom).
// Deliberately self-contained: it must not import NodeStore, CommandArbiter or ITransport (see tests/extensibility.test.ts).
// It is a passive data holder; it parses no wire format and sends nothing.

export type AuxSensorSource = 'tactile_mcu' | 'vision' | 'vr' | 'custom';

export const AUX_SENSOR_SOURCES: readonly AuxSensorSource[] = Object.freeze(['tactile_mcu', 'vision', 'vr', 'custom'] as const);
export const DEFAULT_MAX_SAMPLES_PER_CHANNEL = 600;
export const AUX_MIN_NODE_ID = 1;
export const AUX_MAX_NODE_ID = 5;

export type AuxMetaValue = string | number | boolean;

export interface AuxSensorSample {
  /** Non-empty trimmed identifier, e.g. 'tactile.f1.tip'. */
  channelId: string;
  source: AuxSensorSource;
  /** Monotonic host timestamp (ms) used to align this stream with other MCUs. */
  hostTimestampMs: number;
  deviceTimestampMs?: number;
  /** Optional finger module (integer 1..5) this sensor belongs to. */
  nodeId?: number;
  unit?: string;
  values: readonly number[];
  meta?: Readonly<Record<string, AuxMetaValue>>;
}

export type AuxSensorInput = Omit<AuxSensorSample, 'hostTimestampMs'> & { hostTimestampMs?: number };

export interface AuxSensorStoreOptions {
  /** Ring-buffer capacity per channel: positive integer, default 600. */
  maxSamplesPerChannel?: number;
  /** Injectable clock (ms) used to stamp samples without a hostTimestampMs. Default Date.now. */
  now?: () => number;
}

export interface AuxChannelFilter {
  source?: AuxSensorSource;
  nodeId?: number;
}

interface ChannelRecord {
  source: AuxSensorSource;
  nodeId: number | undefined;
  /** Ring buffer: `buf` holds at most `max` samples, `head` is the index of the oldest one once full. */
  buf: AuxSensorSample[];
  head: number;
}

function normId(channelId: unknown): string {
  return typeof channelId === 'string' ? channelId.trim() : '';
}

function isNodeId(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= AUX_MIN_NODE_ID && n <= AUX_MAX_NODE_ID;
}

function bad(message: string): never {
  throw new RangeError(message);
}

/**
 * Validates a sample and returns a snapshot of every field. Each input property is read exactly once, so getters or
 * later mutation of the caller's object cannot change what is stored.
 */
function validateInput(sample: AuxSensorInput): {
  channelId: string;
  source: AuxSensorSource;
  values: readonly number[];
  nodeId?: number;
  deviceTimestampMs?: number;
  hostTimestampMs?: number;
  unit?: string;
  meta?: Readonly<Record<string, AuxMetaValue>>;
} {
  if (typeof sample !== 'object' || sample === null) throw new TypeError('sample must be an object');
  const {
    channelId: rawChannelId,
    source,
    values: rawValues,
    nodeId,
    deviceTimestampMs,
    hostTimestampMs,
    unit,
    meta: rawMeta,
  } = sample;
  const channelId = normId(rawChannelId);
  if (channelId.length === 0) bad('channelId must be a non-empty string');
  if (!AUX_SENSOR_SOURCES.includes(source)) bad(`source must be one of ${AUX_SENSOR_SOURCES.join(', ')}`);
  if (!Array.isArray(rawValues) || rawValues.length === 0) {
    bad('values must be a non-empty array of finite numbers');
  }
  const values: number[] = [];
  for (let i = 0; i < rawValues.length; i++) {
    const v: unknown = i in rawValues ? rawValues[i] : undefined; // sparse holes are rejected too
    if (typeof v !== 'number' || !Number.isFinite(v)) bad(`values[${i}] must be a finite number`);
    values.push(v);
  }
  if (nodeId !== undefined && !isNodeId(nodeId)) {
    bad(`nodeId must be an integer ${AUX_MIN_NODE_ID}..${AUX_MAX_NODE_ID}`);
  }
  if (deviceTimestampMs !== undefined && (typeof deviceTimestampMs !== 'number' || !Number.isFinite(deviceTimestampMs))) {
    bad('deviceTimestampMs must be a finite number');
  }
  if (hostTimestampMs !== undefined && (typeof hostTimestampMs !== 'number' || !Number.isFinite(hostTimestampMs))) {
    bad('hostTimestampMs must be a finite number');
  }
  if (unit !== undefined && (typeof unit !== 'string' || unit.trim().length === 0)) {
    bad('unit must be a non-empty string');
  }
  let meta: Record<string, AuxMetaValue> | undefined;
  if (rawMeta !== undefined) {
    if (typeof rawMeta !== 'object' || rawMeta === null || Array.isArray(rawMeta)) {
      bad('meta must be a plain object');
    }
    meta = {};
    for (const [k, v] of Object.entries(rawMeta)) {
      const ok = typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
      if (!ok) bad(`meta.${k} must be a string, finite number or boolean`);
      // defineProperty keeps an own '__proto__' key as plain data (plain assignment would hit the prototype setter).
      Object.defineProperty(meta, k, { value: v, enumerable: true, configurable: true, writable: true });
    }
    Object.freeze(meta);
  }
  return { channelId, source, values: Object.freeze(values), nodeId, deviceTimestampMs, hostTimestampMs, unit, meta };
}

export class AuxSensorStore {
  private readonly max: number;
  private readonly clock: () => number;
  private readonly channels = new Map<string, ChannelRecord>();
  private readonly listeners = new Set<(sample: AuxSensorSample) => void>();
  /** Highest auto-stamped hostTimestampMs; explicitly supplied timestamps never move it. */
  private lastAutoStampMs = -Infinity;

  constructor(options: AuxSensorStoreOptions = {}) {
    // Only `undefined` selects the default: an explicit null must reach the validation below.
    const max =
      options.maxSamplesPerChannel === undefined ? DEFAULT_MAX_SAMPLES_PER_CHANNEL : options.maxSamplesPerChannel;
    if (typeof max !== 'number' || !Number.isInteger(max) || max <= 0) {
      bad('maxSamplesPerChannel must be a positive integer');
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new TypeError('now must be a function');
    }
    this.max = max;
    this.clock = options.now ?? (() => Date.now());
  }

  /** Validates and stores a defensive, frozen copy; returns that stored sample. */
  ingest(sample: AuxSensorInput): AuxSensorSample {
    const snap = validateInput(sample);
    const { channelId, source, values, nodeId, deviceTimestampMs, unit, meta } = snap;
    const clash = (r: ChannelRecord | undefined): boolean => r !== undefined && (r.source !== source || r.nodeId !== nodeId);
    const lockError = `channel '${channelId}' is registered with a different source/nodeId; clear() it first`;
    // A lock mismatch fails before the clock is consulted, so it never advances the auto-stamp watermark.
    if (clash(this.channels.get(channelId))) bad(lockError);

    // Auto-stamping is monotonic; an explicit finite host timestamp is preserved verbatim.
    let hostTimestampMs: number;
    if (snap.hostTimestampMs !== undefined) {
      hostTimestampMs = snap.hostTimestampMs;
    } else {
      const now = this.clock();
      if (typeof now !== 'number' || !Number.isFinite(now)) bad('clock returned a non-finite timestamp');
      // The clock callback may have re-entered clear()/ingest(): look the channel up again and re-check its lock.
      if (clash(this.channels.get(channelId))) bad(lockError);
      hostTimestampMs = Math.max(now, this.lastAutoStampMs);
      this.lastAutoStampMs = hostTimestampMs;
    }

    const stored: AuxSensorSample = { channelId, source, hostTimestampMs, values };
    if (deviceTimestampMs !== undefined) stored.deviceTimestampMs = deviceTimestampMs;
    if (nodeId !== undefined) stored.nodeId = nodeId;
    if (unit !== undefined) stored.unit = unit;
    if (meta !== undefined) stored.meta = meta;
    Object.freeze(stored);

    let rec = this.channels.get(channelId); // no user code runs between this lookup and the insert below
    if (!rec) {
      rec = { source, nodeId, buf: [], head: 0 };
      this.channels.set(channelId, rec);
    }
    if (rec.buf.length < this.max) {
      rec.buf.push(stored);
    } else {
      rec.buf[rec.head] = stored; // evict the oldest
      rec.head = (rec.head + 1) % this.max;
    }

    for (const cb of [...this.listeners]) {
      try {
        const res: unknown = cb(stored);
        if (typeof (res as PromiseLike<unknown> | null | undefined)?.then === 'function') {
          (res as PromiseLike<unknown>).then(undefined, () => {
            /* a faulty async subscriber must not escape listener isolation */
          });
        }
      } catch {
        /* a faulty subscriber must not break ingestion */
      }
    }
    return stored;
  }

  getLatest(channelId: string): AuxSensorSample | undefined {
    const rec = this.channels.get(normId(channelId));
    if (!rec || rec.buf.length === 0) return undefined;
    return rec.buf[(rec.head + rec.buf.length - 1) % rec.buf.length];
  }

  /** Oldest -> newest. `limit` keeps only the newest N samples; 0 returns []; invalid limits throw RangeError. */
  getHistory(channelId: string, limit?: number): readonly AuxSensorSample[] {
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0)) {
      bad('limit must be a non-negative integer');
    }
    const rec = this.channels.get(normId(channelId));
    if (!rec || rec.buf.length === 0 || limit === 0) return Object.freeze([] as AuxSensorSample[]);
    const n = rec.buf.length;
    const ordered: AuxSensorSample[] = [];
    for (let i = 0; i < n; i++) ordered.push(rec.buf[(rec.head + i) % n]);
    return Object.freeze(limit === undefined || limit >= n ? ordered : ordered.slice(n - limit));
  }

  listChannels(filter: AuxChannelFilter = {}): string[] {
    const out: string[] = [];
    for (const [id, rec] of this.channels) {
      if (filter.source !== undefined && rec.source !== filter.source) continue;
      if (filter.nodeId !== undefined && rec.nodeId !== filter.nodeId) continue;
      out.push(id);
    }
    return out.sort();
  }

  subscribe(listener: (sample: AuxSensorSample) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Drops one channel (samples AND its locked source/nodeId) or, without an argument, every channel. */
  clear(channelId?: string): void {
    if (channelId === undefined) {
      this.channels.clear();
      return;
    }
    this.channels.delete(normId(channelId));
  }
}
