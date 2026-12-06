// The context items of the input box (SPEC-CHAT-09): the typed chips the chips row shows and a
// message carries. This version only keeps them in the view state; the sub-issues that add chips
// (Send to OpenCode, @-mentions) render and send them.
import { type ContextItem, MAX_CONTEXT_ITEMS } from '../../chat/protocol';

/** A label, a URI or a name longer than this is no context item of ours. */
const MAX_FIELD_LENGTH = 4096;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isField = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_FIELD_LENGTH;

const isLine = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** The item `value` stands for, a copy with its known fields only; undefined if it is none. */
export function contextItemOf(value: unknown): ContextItem | undefined {
  if (!isRecord(value) || !isField(value.label)) return undefined;
  const { kind, label } = value;
  if (kind === 'agent') return isField(value.name) ? { kind, name: value.name, label } : undefined;
  if (!isField(value.uri) || !value.uri.startsWith('file:')) return undefined;
  if (kind === 'file' || kind === 'folder') return { kind, uri: value.uri, label };
  if (kind !== 'selection' || !isLine(value.start) || !isLine(value.end)) return undefined;
  if (value.end < value.start) return undefined;
  return { kind, uri: value.uri, label, start: value.start, end: value.end };
}

/**
 * The context items of a saved view state: those that are items, in order, at most
 * `MAX_CONTEXT_ITEMS`; anything else (not a list, an older shape) is none.
 */
export function restoredContextItems(value: unknown): ContextItem[] {
  if (!Array.isArray(value)) return [];
  const items: ContextItem[] = [];
  for (const raw of value) {
    if (items.length >= MAX_CONTEXT_ITEMS) break;
    const item = contextItemOf(raw);
    if (item) items.push(item);
  }
  return items;
}
