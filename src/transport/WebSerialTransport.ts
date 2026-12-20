import type { ITransport } from './ITransport';

export class WebSerialTransport implements ITransport {
  isConnected = false;

  async connect(): Promise<void> {
    throw new Error('Web Serial transport is not implemented in Stage 0');
  }

  async disconnect(): Promise<void> {
    this.isConnected = false;
  }

  async send(_line: string): Promise<void> {
    throw new Error('Web Serial transport is not implemented in Stage 0');
  }

  onReceive(_handler: (line: string) => void): () => void {
    return () => undefined;
  }
}
