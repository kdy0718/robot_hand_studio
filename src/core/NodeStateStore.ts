export type NodeId = string;

export interface NodeState {
  nodeId: NodeId;
  fields: Record<string, unknown>;
}

export class NodeStateStore {
  private nodes = new Map<NodeId, NodeState>();

  set(nodeId: NodeId, state: Partial<Omit<NodeState, 'nodeId'>>): void {
    this.nodes.set(nodeId, { nodeId, fields: state.fields ?? {} });
  }

  get(nodeId: NodeId): NodeState | undefined {
    return this.nodes.get(nodeId);
  }

  all(): Map<NodeId, NodeState> {
    return new Map(this.nodes);
  }

  clear(): void {
    this.nodes.clear();
  }
}
