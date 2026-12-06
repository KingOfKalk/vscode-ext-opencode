// The context items of the input box (SPEC-CHAT-09): the typed chips the chips row shows and a
// message carries. Both sides read them with these functions: the host when the webview saves its
// state (checks.ts, `parseSavedState`), the webview when it restores it (state.ts), so an item one
// side keeps the other keeps too. An item that is none is dropped on its own; the rest stay, in
// order, at most `MAX_CONTEXT_ITEMS`. No DOM and no VS Code API.
import { type ContextItem, MAX_CONTEXT_ITEMS } from './protocol';

/** A label, a URI or a name longer than this is no context item of ours. */
export const MAX_CONTEXT_FIELD_LENGTH = 4096;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isField = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_CONTEXT_FIELD_LENGTH;

const isLine = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** A `file:` URI with a path: `file:` or `file:///` alone names no file. */
function isFileUri(value: string): boolean {
  if (!value.startsWith('file:')) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'file:' && url.pathname !== '' && url.pathname !== '/';
  } catch {
    return false;
  }
}

/** The item `value` stands for, a copy with its known fields only; undefined if it is none. */
export function contextItemOf(value: unknown): ContextItem | undefined {
  if (!isRecord(value) || !isField(value.label)) return undefined;
  const { kind, label } = value;
  if (kind === 'agent') return isField(value.name) ? { kind, name: value.name, label } : undefined;
  if (!isField(value.uri) || !isFileUri(value.uri)) return undefined;
  if (kind === 'file' || kind === 'folder') return { kind, uri: value.uri, label };
  if (kind !== 'selection' || !isLine(value.start) || !isLine(value.end)) return undefined;
  if (value.end < value.start) return undefined;
  return { kind, uri: value.uri, label, start: value.start, end: value.end };
}

/**
 * The context items of a saved view state: those that are items, in order, at most
 * `MAX_CONTEXT_ITEMS`; each one that is none is dropped. Anything but a list is no items.
 */
export function contextItemsOf(value: unknown): ContextItem[] {
  if (!Array.isArray(value)) return [];
  const items: ContextItem[] = [];
  for (const raw of value as unknown[]) {
    if (items.length >= MAX_CONTEXT_ITEMS) break;
    const item = contextItemOf(raw);
    if (item) items.push(item);
  }
  return items;
}
