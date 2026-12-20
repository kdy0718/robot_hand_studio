export interface ITransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(line: string): Promise<void>;
  onReceive(handler: (line: string) => void): () => void;
  readonly isConnected: boolean;
}
