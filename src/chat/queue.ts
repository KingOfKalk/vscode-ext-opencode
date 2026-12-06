// The queued messages of a session (SPEC-CHAT-05, -07): the user messages of its inbox, which
// OpenCode delivers one turn each after the running one, or holds after a Stop. Pure: no VS Code
// API, no DOM; the actions, the view and the unit tests share it.
import type { InboxItem } from '../store/model';
import { contextItemOf } from './contextItems';
import { type ContextItem, MAX_CONTEXT_ITEMS } from './protocol';

/**
 * The messages of the inbox the queue shows, oldest first: the user's (sent from here, the TUI or
 * any other client). A subagent's result, a compaction and the other control items are OpenCode's
 * own and are not shown.
 */
export function queuedItems(inbox: readonly InboxItem[]): InboxItem[] {
  return inbox.filter((item) => item.type === 'user');
}

/** The MIME type OpenCode gives an attached folder (SPEC-CHAT-09). */
const DIRECTORY = 'application/x-directory';

/** A positive line number of a `start` or `end` query value, else undefined. */
function line(value: string | null): number | undefined {
  if (value === null || !/^\d{1,9}$/.test(value)) return undefined;
  const number = Number(value);
  return number >= 1 ? number : undefined;
}

/** The last part of a path: what a chip of a file or folder says when the item has no name. */
function baseName(path: string): string {
  const parts = path.split('/').filter((part) => part !== '');
  return parts.at(-1) ?? path;
}

/**
 * The context items an Edit puts back (SPEC-CHAT-05, F3 of #15): each file of the item as a file,
 * folder or line range (`?start=&end=`, SPEC-CHAT-09), each subagent by name. Only what is a context
 * item of ours (`contextItemOf`: `file:` URIs, sizes) stays, without doubles, at most
 * `MAX_CONTEXT_ITEMS`.
 */
export function contextItemsOfQueued(item: InboxItem): ContextItem[] {
  const candidates: unknown[] = [];
  for (const file of item.files ?? []) {
    let url: URL;
    try {
      url = new URL(file.uri);
    } catch {
      continue;
    }
    if (url.protocol !== 'file:') continue;
    const [bare = file.uri] = file.uri.split(/[?#]/);
    const label = file.name ?? baseName(decodeURIComponent(url.pathname));
    const start = line(url.searchParams.get('start'));
    const end = line(url.searchParams.get('end'));
    if (start !== undefined && end !== undefined) {
      candidates.push({
        kind: 'selection',
        uri: bare,
        label: `${label}:${String(start)}-${String(end)}`,
        start,
        end,
      });
    } else {
      const folder = file.mime === DIRECTORY || url.pathname.endsWith('/');
      candidates.push({ kind: folder ? 'folder' : 'file', uri: bare, label });
    }
  }
  for (const name of item.agents ?? []) candidates.push({ kind: 'agent', name, label: name });
  const items: ContextItem[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (items.length >= MAX_CONTEXT_ITEMS) break;
    const parsed = contextItemOf(candidate);
    if (!parsed) continue;
    const key = JSON.stringify(parsed);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(parsed);
  }
  return items;
}

/** How many files and subagents a queued message carries. */
export function attachmentCount(item: InboxItem): number {
  return (item.files?.length ?? 0) + (item.agents?.length ?? 0);
}

/**
 * The first `length` UTF-16 units of `text`, the last one an ellipsis when it is longer; a
 * surrogate pair is never split.
 */
export function cutText(text: string, length: number): string {
  if (text.length <= length) return text;
  let end = length - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}
