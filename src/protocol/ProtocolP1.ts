export type ProtocolKeyValue = Record<string, string>;

export function parseKeyValueLine(line: string): ProtocolKeyValue {
  const fields: ProtocolKeyValue = {};
  for (const token of line.trim().split(/\s+/)) {
    const separator = token.indexOf('=');
    if (separator > 0) {
      fields[token.slice(0, separator)] = token.slice(separator + 1);
    }
  }
  return fields;
}
