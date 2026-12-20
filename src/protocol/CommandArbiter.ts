export type CommandPriority = 'normal' | 'critical';

export class CommandArbiter {
  private queue: Array<{ priority: CommandPriority; command: string }> = [];

  enqueue(command: string, priority: CommandPriority = 'normal'): void {
    if (priority === 'critical') {
      this.queue.unshift({ priority, command });
    } else {
      this.queue.push({ priority, command });
    }
  }

  dequeue(): string | undefined {
    return this.queue.shift()?.command;
  }

  clear(): void {
    this.queue = [];
  }

  get length(): number {
    return this.queue.length;
  }
}
