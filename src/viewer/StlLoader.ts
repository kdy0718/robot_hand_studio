export class StlLoader {
  async load(_url: string): Promise<unknown> {
    throw new Error('STL loading is not implemented in Stage 0');
  }
}
