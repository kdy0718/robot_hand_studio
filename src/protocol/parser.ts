// Tolerant Protocol P1 line parser (docs/protocol_p1_contract.md sections 2-3).
// Never throws: malformed @TELEM/@CAL/@TUNE lines yield a structured `malformed` result.

import {
  CAL_CMDS,
  CAL_STATUS_NAMES,
  MAX_NODE_ID,
  MIN_NODE_ID,
  NODE_MODES,
  TUNE_CMDS,
  TUNE_RESULTS,
  type CalAxis,
  type CalCmd,
  type CalStatus,
  type CalStatusCode,
  type MalformedLine,
  type NodeMode,
  type ParsedLine,
  type TuneCmd,
  type TuneResult,
} from './types';

interface RawField {
  rawKey: string;
  value: string;
}

/** Internal view: keyed by lower-cased key, keeping the original key spelling for extras. */
type Fields = Map<string, RawField>;

/** Split on spaces/tabs and keep `key=value` tokens; first occurrence (case-insensitive) wins. */
function tokenizeRawFields(body: string): Fields {
  const fields: Fields = new Map();
  for (const tok of body.split(/[ \t]+/)) {
    if (tok.length === 0) continue;
    const eq = tok.indexOf('=');
    if (eq <= 0) continue; // ignore tokens that are not key=value
    const rawKey = tok.slice(0, eq);
    const key = rawKey.toLowerCase();
    if (!fields.has(key)) fields.set(key, { rawKey, value: tok.slice(eq + 1) });
  }
  return fields;
}

/** Split on spaces/tabs and keep `key=value` tokens (lower-cased keys); first occurrence wins. */
export function tokenizeFields(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, f] of tokenizeRawFields(body)) out.set(k, f.value);
  return out;
}

class FieldError extends Error {}

const DEC_INT = /^[+-]?\d+$/;
const DEC_NUM = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function reqRaw(f: Fields, key: string): string {
  const v = f.get(key)?.value;
  if (v === undefined || v === '') throw new FieldError(`missing ${key}`);
  return v;
}

function reqInt(f: Fields, key: string, min?: number, max?: number): number {
  const v = reqRaw(f, key);
  if (!DEC_INT.test(v)) throw new FieldError(`bad integer ${key}`);
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new FieldError(`bad integer ${key}`);
  if ((min !== undefined && n < min) || (max !== undefined && n > max)) {
    throw new FieldError(`${key} out of range`);
  }
  return n;
}

function reqNum(f: Fields, key: string): number {
  const v = reqRaw(f, key);
  if (!DEC_NUM.test(v)) throw new FieldError(`bad number ${key}`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new FieldError(`non-finite ${key}`);
  return n;
}

function reqFlags(f: Fields, key: string): number {
  const v = reqRaw(f, key);
  const m = /^0[xX]([0-9a-fA-F]{1,4})$/.exec(v);
  if (!m) throw new FieldError(`bad hex ${key}`);
  return parseInt(m[1], 16);
}

function reqMode(f: Fields, key: string): NodeMode {
  const v = reqRaw(f, key).toUpperCase();
  if (!(NODE_MODES as readonly string[]).includes(v)) throw new FieldError(`bad mode ${key}`);
  return v as NodeMode;
}

function reqNodeId(f: Fields): number {
  return reqInt(f, 'id', MIN_NODE_ID, MAX_NODE_ID);
}

function collectExtras(f: Fields, known: readonly string[]): Record<string, string> {
  const extras: Record<string, string> = {};
  for (const [lowerKey, { rawKey, value }] of f) {
    if (known.includes(lowerKey)) continue;
    // defineProperty keeps `__proto__` (and friends) as an own data property instead of mutating the prototype.
    Object.defineProperty(extras, rawKey, { value, enumerable: true, configurable: true, writable: true });
  }
  return extras;
}

const TELEM_KEYS = [
  'id', 'online', 'proto', 'fw', 'mode', 'cmd', 'flags', 'sg90', 'mcp', 'pip',
  'pwma', 'pwmb', 'txn', 'rssi', 'per', 'age',
] as const;
const CAL_KEYS = [
  'id', 'axis', 'cmd', 'status', 'code', 'mask', 'point', 'plane', 'bx', 'by', 'bz', 'deg',
] as const;
const TUNE_KEYS = ['id', 'cmd', 'txn', 'result'] as const;

function malformed(tag: MalformedLine['tag'], err: unknown, raw: string): MalformedLine {
  const reason = err instanceof FieldError ? err.message : 'unparseable';
  return { kind: 'malformed', tag, reason, raw };
}

function parseTelem(body: string, raw: string): ParsedLine {
  try {
    const f = tokenizeRawFields(body);
    const online = reqInt(f, 'online', 0, 1);
    return {
      kind: 'telem',
      id: reqNodeId(f),
      online: online === 1,
      proto: reqInt(f, 'proto', 0),
      fw: reqRaw(f, 'fw'),
      mode: reqMode(f, 'mode'),
      cmd: reqMode(f, 'cmd'),
      flags: reqFlags(f, 'flags'),
      sg90: reqNum(f, 'sg90'),
      mcp: reqNum(f, 'mcp'),
      pip: reqNum(f, 'pip'),
      pwma: reqInt(f, 'pwma', -1000, 1000),
      pwmb: reqInt(f, 'pwmb', -1000, 1000),
      txn: reqInt(f, 'txn', 0, 255),
      rssi: reqNum(f, 'rssi'),
      per: reqNum(f, 'per'),
      age: reqNum(f, 'age'),
      extras: collectExtras(f, TELEM_KEYS),
      raw,
    };
  } catch (e) {
    return malformed('@TELEM', e, raw);
  }
}

function parseCal(body: string, raw: string): ParsedLine {
  try {
    const f = tokenizeRawFields(body);
    const axis = reqRaw(f, 'axis').toUpperCase();
    if (axis !== 'A' && axis !== 'B') throw new FieldError('bad axis');
    const cmd = reqRaw(f, 'cmd').toUpperCase();
    if (!(CAL_CMDS as readonly string[]).includes(cmd)) throw new FieldError('bad cmd');
    const status = reqRaw(f, 'status').toUpperCase();
    if (!(CAL_STATUS_NAMES as readonly string[]).includes(status)) throw new FieldError('bad status');
    const code = reqInt(f, 'code', 0, 7);
    if (CAL_STATUS_NAMES[code] !== status) throw new FieldError('status/code mismatch');
    return {
      kind: 'cal',
      id: reqNodeId(f),
      axis: axis as CalAxis,
      cmd: cmd as CalCmd,
      status: status as CalStatus,
      code: code as CalStatusCode,
      mask: reqInt(f, 'mask', 0, 15),
      point: reqInt(f, 'point', 0, 3),
      plane: reqInt(f, 'plane', 0, 2),
      bx: reqNum(f, 'bx'),
      by: reqNum(f, 'by'),
      bz: reqNum(f, 'bz'),
      deg: reqNum(f, 'deg'),
      extras: collectExtras(f, CAL_KEYS),
      raw,
    };
  } catch (e) {
    return malformed('@CAL', e, raw);
  }
}

function parseTune(body: string, raw: string): ParsedLine {
  try {
    const f = tokenizeRawFields(body);
    const cmd = reqRaw(f, 'cmd').toUpperCase();
    if (!(TUNE_CMDS as readonly string[]).includes(cmd)) throw new FieldError('bad cmd');
    const result = reqRaw(f, 'result').toUpperCase();
    if (!(TUNE_RESULTS as readonly string[]).includes(result)) throw new FieldError('bad result');
    return {
      kind: 'tune',
      id: reqNodeId(f),
      cmd: cmd as TuneCmd,
      txn: reqInt(f, 'txn', 1, 255),
      result: result as TuneResult,
      extras: collectExtras(f, TUNE_KEYS),
      raw,
    };
  } catch (e) {
    return malformed('@TUNE', e, raw);
  }
}

const BOOT_RE = /^\[BOOT\]\s+robot_hand_3f\s+(hub|node)\s+(\S+)\s+\(proto\s+(\d+)\)/i;

/** Parse one received line (terminators already stripped). Never throws. */
export function parseLine(input: string): ParsedLine {
  const raw = input.replace(/[\r\n]+$/g, '');
  const line = raw.trim();

  const tagMatch = /^(@TELEM|@CAL|@TUNE)(?:[ \t]+(.*))?$/i.exec(line);
  if (tagMatch) {
    const tag = tagMatch[1].toUpperCase();
    const body = tagMatch[2] ?? '';
    if (tag === '@TELEM') return parseTelem(body, raw);
    if (tag === '@CAL') return parseCal(body, raw);
    return parseTune(body, raw);
  }

  const boot = BOOT_RE.exec(line);
  if (boot) {
    return {
      kind: boot[1].toLowerCase() === 'hub' ? 'boot_hub' : 'boot_node',
      version: boot[2],
      proto: Number(boot[3]),
      raw,
    };
  }

  if (/^ERR:/i.test(line)) return { kind: 'err', message: line.replace(/^ERR:\s*/i, ''), raw };
  if (/^WARN:/i.test(line)) return { kind: 'warn', message: line.replace(/^WARN:\s*/i, ''), raw };
  return { kind: 'log', text: line, raw };
}
