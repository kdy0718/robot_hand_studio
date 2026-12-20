import type { ITransport } from './ITransport';

export class MockHandTransport implements ITransport {
  isConnected = false;
  private handlers = new Set<(line: string) => void>();

  async connect(): Promise<void> {
    this.isConnected = true;
  }

  async disconnect(): Promise<void> {
    this.isConnected = false;
  }

  async send(line: string): Promise<void> {
    for (const handler of this.handlers) {
      handler(line);
    }
  }

  onReceive(handler: (line: string) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}
