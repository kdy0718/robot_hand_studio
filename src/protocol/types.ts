// Protocol P1 types. Source of truth: docs/protocol_p1_contract.md (firmware v1.1.1).

export type NodeId = number; // integer 1..5 in v1.1.1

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
