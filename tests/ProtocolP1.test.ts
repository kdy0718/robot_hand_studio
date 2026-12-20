import { describe, expect, it } from 'vitest';
import { parseKeyValueLine } from '../src/protocol/ProtocolP1';

describe('Protocol P1 tolerant parser', () => {
  it('parses key=value fields and ignores tokens without a key', () => {
    expect(parseKeyValueLine('@TUNE P0=120 unknown P1=45')).toEqual({
      P0: '120',
      P1: '45',
    });
  });
});
