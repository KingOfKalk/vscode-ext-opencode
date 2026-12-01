// Lenient reading of OpenCode's JSON (NFR-COMP-02, SPEC-API-08): the client and the store read
// plain objects and check only the fields they need. Nothing here validates a whole shape.
export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

export function records(value: unknown): Json[] {
  return list(value).filter(isRecord);
}

/** `value[key]` of a record, `undefined` of anything else. */
export function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}
