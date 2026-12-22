// Protocol P1 types. Source of truth: docs/protocol_p1_contract.md (firmware v1.1.3).

export type NodeId = number; // integer 1..5 in v1.1.3

export const MIN_NODE_ID = 1;
export const MAX_NODE_ID = 5;

export type NodeMode = 'IDLE' | 'CALIB' | 'RAW' | 'PID' | 'OTA' | 'FAILSAFE' | '?';

export const NODE_MODES: readonly NodeMode[] = ['IDLE', 'CALIB', 'RAW', 'PID', 'OTA', 'FAILSAFE', '?'];

export const STATUS_FLAGS = {
  SENS_A_OK: 0x0001,
  SENS_B_OK: 0x0002,
  CAL_A_VALID: 0x0004,
  CAL_B_VALID: 0x0008,
  STALL_A: 0x0010,
  STALL_B: 0x0020,
  FAILSAFE: 0x0040,
  CALIB_ACTIVE: 0x0080,
  TUNE_ERR: 0x0100,
} as const;

export type StatusFlagName = keyof typeof STATUS_FLAGS;

export type StatusFlags = Record<StatusFlagName, boolean>;

export function decodeStatusFlags(mask: number): StatusFlags {
  const m = Number.isFinite(mask) ? Math.trunc(mask) : 0;
  const out = {} as StatusFlags;
  for (const name of Object.keys(STATUS_FLAGS) as StatusFlagName[]) {
    out[name] = (m & STATUS_FLAGS[name]) !== 0;
  }
  return out;
}

export type CalAxis = 'A' | 'B';

/** Single source of truth for the per-axis 4-point LUT angles (array index = wire `point` slot 0..3). */
export const CAL_POINT_DEG_BY_AXIS = { A: [0, 30, 60, 90] as const, B: [0, 45, 90, 115] as const } as const;
export type CalPointDegA = (typeof CAL_POINT_DEG_BY_AXIS.A)[number];
export type CalPointDegB = (typeof CAL_POINT_DEG_BY_AXIS.B)[number];
export type CalPointDeg = CalPointDegA | CalPointDegB;

/** Protocol angle bounds in degrees. SG90 is neutral-relative; axis A = MCP, axis B = PIP. */
export const PROTOCOL_LIMITS = {
  sg90Min: -25,
  sg90Max: 90,
  mcpMin: 0,
  mcpMax: 90,
  pipMin: 0,
  pipMax: 115,
  sgzeroMin: -45,
  sgzeroMax: 45,
} as const;

/** Upper LIM bound per axis. */
export const AXIS_MAX_DEG: Readonly<Record<CalAxis, number>> = {
  A: PROTOCOL_LIMITS.mcpMax,
  B: PROTOCOL_LIMITS.pipMax,
};

/** LUT slot of `deg` on `axis`, or -1 when `deg` is not one of that axis' four angles. */
export function calPointIndex(axis: CalAxis, deg: number): 0 | 1 | 2 | 3 | -1 {
  const points: readonly number[] | undefined = CAL_POINT_DEG_BY_AXIS[axis];
  return (points ? points.indexOf(deg) : -1) as 0 | 1 | 2 | 3 | -1;
}

export function isValidCalPointDeg(axis: CalAxis, deg: number): boolean {
  return calPointIndex(axis, deg) >= 0;
}

export interface AngleRange {
  min: number;
  max: number;
}

export interface PosBounds {
  sg90: AngleRange;
  mcp: AngleRange;
  pip: AngleRange;
}

export const PROTOCOL_POS_BOUNDS: PosBounds = {
  sg90: { min: PROTOCOL_LIMITS.sg90Min, max: PROTOCOL_LIMITS.sg90Max },
  mcp: { min: PROTOCOL_LIMITS.mcpMin, max: PROTOCOL_LIMITS.mcpMax },
  pip: { min: PROTOCOL_LIMITS.pipMin, max: PROTOCOL_LIMITS.pipMax },
};

/**
 * Why a POS angle triple must be rejected (non-finite, float32 overflow or out of `bounds`), or null when valid.
 * Never clamps. Shared by the arbiter, the mock hub and the UI facade so they cannot disagree.
 */
export function posBoundsError(
  t: { sg90: number; mcp: number; pip: number },
  bounds: PosBounds = PROTOCOL_POS_BOUNDS,
): string | null {
  for (const joint of ['sg90', 'mcp', 'pip'] as const) {
    const v = t[joint];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isFinite(Math.fround(v))) {
      return `${joint} must be a finite 32-bit float`;
    }
    const { min, max } = bounds[joint];
    if (v < min || v > max) return `${joint} ${v} is outside ${min}..${max} deg`;
  }
  return null;
}

export const CAL_STATUS_NAMES = [
  'CAL_OK',
  'ERR_NOT_STOPPED',
  'ERR_NON_MONOTONIC',
  'ERR_LOW_SPAN',
  'ERR_INCOMPLETE',
  'ERR_SENSOR_FAIL',
  'ERR_BAD_STATE',
  'ERR_NVS_FAIL',
] as const;

export type CalStatus = (typeof CAL_STATUS_NAMES)[number];
export type CalStatusCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type CalCmd = 'ENTER' | 'EXIT' | 'JOG' | 'NUDGE' | 'CAP' | 'SAVE' | 'STREAM' | '?';
export const CAL_CMDS: readonly CalCmd[] = ['ENTER', 'EXIT', 'JOG', 'NUDGE', 'CAP', 'SAVE', 'STREAM', '?'];

export type TuneCmd = 'PID' | 'PWM' | 'LIM' | 'STALL' | 'DIR' | 'SGZERO' | 'CLRSTALL' | 'SAVE' | 'STOP' | '?';
export const TUNE_CMDS: readonly TuneCmd[] = [
  'PID',
  'PWM',
  'LIM',
  'STALL',
  'DIR',
  'SGZERO',
  'CLRSTALL',
  'SAVE',
  'STOP',
  '?',
];

export type TuneResult = 'ACK' | 'REJECTED' | 'TIMEOUT';
export const TUNE_RESULTS: readonly TuneResult[] = ['ACK', 'REJECTED', 'TIMEOUT'];

export interface TelemLine {
  kind: 'telem';
  id: NodeId;
  online: boolean;
  proto: number;
  fw: string;
  mode: NodeMode;
  cmd: NodeMode;
  flags: number;
  sg90: number;
  mcp: number;
  pip: number;
  pwma: number;
  pwmb: number;
  txn: number;
  rssi: number;
  per: number;
  age: number;
  extras: Record<string, string>;
  raw: string;
}

export interface CalLine {
  kind: 'cal';
  id: NodeId;
  axis: CalAxis;
  cmd: CalCmd;
  status: CalStatus;
  code: CalStatusCode;
  mask: number;
  point: number;
  plane: number;
  bx: number;
  by: number;
  bz: number;
  deg: number;
  extras: Record<string, string>;
  raw: string;
}

export interface TuneLine {
  kind: 'tune';
  id: NodeId;
  cmd: TuneCmd;
  txn: number;
  result: TuneResult;
  extras: Record<string, string>;
  raw: string;
}

export interface BootHubLine {
  kind: 'boot_hub';
  version: string;
  proto: number;
  raw: string;
}

export interface BootNodeLine {
  kind: 'boot_node';
  version: string;
  proto: number;
  raw: string;
}

export interface ErrLine {
  kind: 'err';
  message: string;
  raw: string;
}

export interface WarnLine {
  kind: 'warn';
  message: string;
  raw: string;
}

export interface LogLine {
  kind: 'log';
  text: string;
  raw: string;
}

export interface MalformedLine {
  kind: 'malformed';
  tag: '@TELEM' | '@CAL' | '@TUNE';
  reason: string;
  raw: string;
}

export type ParsedLine =
  | TelemLine
  | CalLine
  | TuneLine
  | BootHubLine
  | BootNodeLine
  | ErrLine
  | WarnLine
  | LogLine
  | MalformedLine;

/** Maximum hub CLI text bytes (128-byte buffer incl. NUL). */
export const HUB_MAX_LINE_BYTES = 127;
