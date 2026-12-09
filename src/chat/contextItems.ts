// The context items of the input box (SPEC-CHAT-09): the typed chips the chips row shows and a
// message carries. Both sides read them with these functions: the host when the webview saves its
// state or sends (checks.ts), the webview when it restores its state or the host adds chips
// (state.ts), so an item one side keeps the other keeps too. In a saved state an item that is none
// is dropped on its own; the rest stay, in order, at most `MAX_CONTEXT_ITEMS`. A send is stricter
// (`sentContextItems`): one item that is none, or one too many, and the send is none. No DOM and no
// VS Code API.
import { type ContextItem, MAX_CONTEXT_ITEMS, MAX_VIEW_CHIPS, type ViewChip } from './protocol';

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

/** The badges of a file, folder or selection item: only `true` counts. */
function flags(value: Record<string, unknown>): {
  ignored?: true;
  unsaved?: true;
  sensitive?: true;
} {
  return {
    ...(value.ignored === true ? { ignored: true as const } : {}),
    ...(value.unsaved === true ? { unsaved: true as const } : {}),
    ...(value.sensitive === true ? { sensitive: true as const } : {}),
  };
}

/** The item `value` stands for, a copy with its known fields only; undefined if it is none. */
export function contextItemOf(value: unknown): ContextItem | undefined {
  if (!isRecord(value) || !isField(value.label)) return undefined;
  const { kind, label } = value;
  if (kind === 'agent') return isField(value.name) ? { kind, name: value.name, label } : undefined;
  if (!isField(value.uri) || !isFileUri(value.uri)) return undefined;
  if (kind === 'file' || kind === 'folder') return { kind, uri: value.uri, label, ...flags(value) };
  if (kind !== 'selection' || !isLine(value.start) || !isLine(value.end)) return undefined;
  if (value.end < value.start) return undefined;
  return { kind, uri: value.uri, label, start: value.start, end: value.end, ...flags(value) };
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

/**
 * The context items of a send (SPEC-CHAT-09): a list of at most `MAX_CONTEXT_ITEMS` items, every
 * one an item, copied; undefined (the send is dropped) for anything else. Without a list: none.
 */
export function sentContextItems(value: unknown): ContextItem[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CONTEXT_ITEMS) return undefined;
  const items: ContextItem[] = [];
  for (const raw of value as unknown[]) {
    const item = contextItemOf(raw);
    if (!item) return undefined;
    items.push(item);
  }
  return items;
}

/**
 * What tells two items apart: the same file, folder, lines or agent is the same item, whatever its
 * label or badges. The chips row holds each once.
 */
export function contextKey(item: ContextItem): string {
  switch (item.kind) {
    case 'agent':
      return `agent\u0000${item.name}`;
    case 'selection':
      return `selection\u0000${item.uri}\u0000${String(item.start)}\u0000${String(item.end)}`;
    default:
      return `${item.kind}\u0000${item.uri}`;
  }
}

/**
 * `items` after `added`, each one not there yet, in order, as long as the row holds at most
 * `MAX_CONTEXT_ITEMS`; `dropped` counts the new ones that did not fit.
 */
export function mergeContextItems(
  items: readonly ContextItem[],
  added: readonly ContextItem[],
): { items: ContextItem[]; dropped: number } {
  const keys = new Set(items.map(contextKey));
  const merged = [...items];
  let dropped = 0;
  for (const item of added) {
    const key = contextKey(item);
    if (keys.has(key)) continue;
    if (merged.length >= MAX_CONTEXT_ITEMS) {
      dropped++;
      continue;
    }
    keys.add(key);
    merged.push(item);
  }
  return { items: merged, dropped };
}

/**
 * The number of an `addContext` (its `seq`) or the one a saved state echoes (`contextSeq`): a safe
 * integer from 0 (SPEC-CHAT-09).
 */
export const isContextSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The chip of a sent message `value` stands for (SPEC-CHAT-09, #195), a copy with its known fields
 * only; undefined if it is none. A kind of the four, a label of 1 to `MAX_CONTEXT_FIELD_LENGTH`
 * characters; a `selection` names its lines as safe integers from 1 with `end >= start` (the other
 * kinds have none); `sensitive` only as `true`, on a file, folder or selection (#196). The webview
 * renders what the host sends, so it takes nothing on trust.
 */
export function viewChipOf(value: unknown): ViewChip | undefined {
  if (!isRecord(value) || !isField(value.label)) return undefined;
  const { kind, label } = value;
  const badge = kind !== 'agent' && value.sensitive === true ? { sensitive: true as const } : {};
  if (kind === 'file' || kind === 'folder' || kind === 'agent') return { kind, label, ...badge };
  if (kind !== 'selection' || !isLine(value.start) || !isLine(value.end)) return undefined;
  if (value.end < value.start) return undefined;
  return { kind, label, start: value.start, end: value.end, ...badge };
}

/**
 * The chips of a sent message: those that are chips, in order, at most `MAX_VIEW_CHIPS`; each one
 * that is none is dropped. Anything but a list, or a list without a chip, is none: `undefined`.
 */
export function viewChipsOf(value: unknown): ViewChip[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const chips: ViewChip[] = [];
  for (const raw of value as unknown[]) {
    if (chips.length >= MAX_VIEW_CHIPS) break;
    const chip = viewChipOf(raw);
    if (chip) chips.push(chip);
  }
  return chips.length > 0 ? chips : undefined;
}
