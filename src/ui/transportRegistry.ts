// Transport registry (no DOM, no arbiter). The selector UI is built from these descriptors, so a future 'websocket'
// bridge adapter is just one more descriptor here (intentionally NOT implemented in Stage 3).

import { MockHandTransport, type MockHandOptions } from '../transport/mockHand';
import type { ITransport, TransportKind } from '../transport/types';
import { WebSerialTransport, isWebSerialAvailable } from '../transport/webSerial';

export const BAUD_PRESETS: readonly number[] = Object.freeze([115200, 921600]);

export interface TransportContext {
  nodeIds: number[];
  baudRate: number;
  mockOptions?: MockHandOptions;
}

export interface TransportDescriptor {
  kind: TransportKind;
  label: string;
  supportsBaud: boolean;
  available(): { ok: boolean; reason?: string };
  create(ctx: TransportContext): ITransport;
}

export const WEB_SERIAL_UNAVAILABLE_REASON =
  'Web Serial is not available in this browser (use Chrome or Edge on HTTPS or localhost)';

export const TRANSPORT_DESCRIPTORS: readonly TransportDescriptor[] = [
  {
    kind: 'mock',
    label: 'Mock Hand',
    supportsBaud: false,
    available: () => ({ ok: true }),
    create: (ctx) => new MockHandTransport({ ...ctx.mockOptions, nodes: ctx.nodeIds }),
  },
  {
    kind: 'serial',
    label: 'Web Serial',
    supportsBaud: true,
    available: () => (isWebSerialAvailable() ? { ok: true } : { ok: false, reason: WEB_SERIAL_UNAVAILABLE_REASON }),
    create: (ctx) => new WebSerialTransport({ baudRate: ctx.baudRate }),
  },
];

export function findDescriptor(kind: TransportKind): TransportDescriptor | undefined {
  return TRANSPORT_DESCRIPTORS.find((d) => d.kind === kind);
}
