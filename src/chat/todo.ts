// The agent's todo list (SPEC-CHAT-13, FR-CHAT-16.1, #392). OpenCode has no todo route or event
// (F5; `probes-todo` P6, 2.4.1–2.4.3): the list exists only as `todowrite` tool parts, each with the
// whole list (`{todos: [{content, status}]}`, no IDs). A completed call replaces the list, a failed
// call changes nothing, and a call from the boundary of a staged revert on does not count (the
// parts stay in the history; OpenCode's message IDs ascend, so a boundary off the loaded pages
// counts too). After a load the host reads back up to `TODO_LOOKBACK_PAGES` older pages for the
// latest call, once per chat editor (`findTodo`). Pure: no VS Code API, no I/O but the page reader
// it is given. Logs name counts only, never todo text.
import { isRecord, type Json, str } from '../api/json';
import { type Message, parseMessage, type ToolPart } from '../store/model';
import { isBefore } from '../store/state';
import {
  MAX_TODO_CHANGES,
  MAX_TODO_ITEMS,
  TODO_TEXT_LENGTH,
  type ViewTodo,
  type ViewTodoChange,
  type ViewTodoChanges,
  type ViewTodoItem,
  type ViewTodoStatus,
} from './protocol';
import { cutText } from './queue';
import { escapeBidi } from './subagents';

/** The tool that writes the list; there is no `todoread` (P5). */
export const TODO_TOOL = 'todowrite';

/** At most this many older pages (of 50 messages) are read back for the latest list. */
export const TODO_LOOKBACK_PAGES = 10;

/** One item as the call wrote it, its text whole; a status OpenCode does not name is `pending`. */
export interface TodoEntry {
  content: string;
  status: ViewTodoStatus;
}

/** The list of a completed `todowrite` call, and where it comes from. */
export interface TodoList {
  message: string;
  call: string;
  todos: readonly TodoEntry[];
  /** Read back from older pages than the loaded history (`findTodo`). */
  found?: true;
  /** When the call ended (the store's time of its result), if known. */
  completed?: number;
}

const STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed', 'cancelled']);

/**
 * The items of a list as the call holds them: `metadata.todos` of its result, else `input.todos`.
 * An item that is no record is left out; a text that is no string is empty; an unknown status is
 * `pending` (over-mark: never shown as done). Undefined without a list.
 */
function entriesOf(raw: unknown): TodoEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: TodoEntry[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) continue;
    const status = str(item.status);
    entries.push({
      content: str(item.content) ?? '',
      status: status !== undefined && STATUSES.has(status) ? (status as ViewTodoStatus) : 'pending',
    });
  }
  return entries;
}

/** The list each completed part holds, with what it was read from. */
const lists = new WeakMap<
  ToolPart,
  { metadata: unknown; input: unknown; todos: readonly TodoEntry[] | undefined }
>();

/** The list a part wrote: only a completed `todowrite` call has one (a failed call changes nothing). */
export function todosOf(part: ToolPart): readonly TodoEntry[] | undefined {
  if (part.name !== TODO_TOOL || part.status !== 'completed') return undefined;
  // The same list while the part holds the same result and input: its view is made once.
  const known = lists.get(part);
  if (known && known.metadata === part.metadata && known.input === part.input) return known.todos;
  const todos =
    entriesOf(part.metadata?.todos) ??
    (isRecord(part.input) ? entriesOf(part.input.todos) : undefined);
  lists.set(part, { metadata: part.metadata, input: part.input, todos });
  return todos;
}

/** Whether a message counts: it is before the boundary of a staged revert, if there is one. */
const counts = (messageID: string, boundary: string | undefined) =>
  boundary === undefined || isBefore(messageID, boundary);

/**
 * The newest list of these messages (oldest first): the last completed `todowrite` call of a
 * message before the revert boundary. Undefined if there is none.
 */
export function latestTodo(
  messages: readonly Message[],
  boundary: string | undefined,
): TodoList | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.kind !== 'assistant' || !counts(message.id, boundary)) continue;
    for (let at = message.parts.length - 1; at >= 0; at--) {
      const part = message.parts[at];
      if (part?.kind !== 'tool') continue;
      const todos = todosOf(part);
      if (!todos) continue;
      const list: TodoList = { message: message.id, call: part.id, todos };
      if (part.time.completed !== undefined) list.completed = part.time.completed;
      return list;
    }
  }
  return undefined;
}

/**
 * The list a session shows: the newest in its loaded messages, else the one `findTodo` found in
 * older pages, if that one is before the revert boundary too.
 */
export function sessionTodo(
  messages: readonly Message[],
  boundary: string | undefined,
  found: TodoList | undefined,
): TodoList | undefined {
  return (
    latestTodo(messages, boundary) ?? (found && counts(found.message, boundary) ? found : undefined)
  );
}

/** An item's text as the page shows it: cut, its bidi controls as escapes, cut again. */
export const todoText = (content: string): string =>
  cutText(escapeBidi(cutText(content, TODO_TEXT_LENGTH)), TODO_TEXT_LENGTH);

/** The views made, by the list they were made of: a list is made once, then sent as it is. */
const views = new WeakMap<readonly TodoEntry[], ViewTodo>();

/**
 * The todo line of a session (SPEC-CHAT-13): the first `MAX_TODO_ITEMS` items, cut and escaped,
 * the counts per status over the whole list, and the first item in progress. `since`: when the
 * chat editor opened; a call that ended then or later is `live` (announced), one read back never.
 */
export function viewTodo(list: TodoList, since?: number): ViewTodo {
  const known = views.get(list.todos);
  const view =
    known && known.message === list.message && known.call === list.call ? known : makeView(list);
  if (list.found) return { ...view, found: true };
  const live = since !== undefined && list.completed !== undefined && list.completed >= since;
  return live ? { ...view, live: true } : view;
}

function makeView(list: TodoList): ViewTodo {
  const counts: Record<ViewTodoStatus, number> = {
    pending: 0,
    in_progress: 0,
    completed: 0,
    cancelled: 0,
  };
  let current: string | undefined;
  for (const entry of list.todos) {
    counts[entry.status]++;
    if (current === undefined && entry.status === 'in_progress') current = todoText(entry.content);
  }
  const items: ViewTodoItem[] = list.todos
    .slice(0, MAX_TODO_ITEMS)
    .map((entry) => ({ content: todoText(entry.content), status: entry.status }));
  const view: ViewTodo = {
    message: list.message,
    call: list.call,
    items,
    total: list.todos.length,
    counts,
  };
  if (list.todos.length > items.length) view.more = list.todos.length - items.length;
  if (current !== undefined) view.current = current;
  views.set(list.todos, view);
  return view;
}

/**
 * What a list changed against the one before it (SPEC-CHAT-13, #392): items match by their text,
 * the first unmatched one of the same text in order (so duplicates pair up by position). A new
 * item is `added`, an old one left over is `removed`, a matched one with another status is
 * `changed`. Changes in the order of the new list, then the removed ones in the old order; the
 * first `MAX_TODO_CHANGES`, and how many more.
 */
export function todoChanges(
  before: readonly TodoEntry[],
  after: readonly TodoEntry[],
): ViewTodoChanges {
  const unmatched = new Map<string, number[]>();
  before.forEach((entry, index) => {
    const list = unmatched.get(entry.content);
    if (list) list.push(index);
    else unmatched.set(entry.content, [index]);
  });
  const matched = new Set<number>();
  const all: ViewTodoChange[] = [];
  for (const entry of after) {
    const index = unmatched.get(entry.content)?.shift();
    if (index === undefined) {
      all.push({ change: 'added', content: entry.content, status: entry.status });
      continue;
    }
    matched.add(index);
    const old = before[index];
    if (old && old.status !== entry.status) {
      all.push({
        change: 'changed',
        content: entry.content,
        status: entry.status,
        before: old.status,
      });
    }
  }
  before.forEach((entry, index) => {
    if (!matched.has(index)) {
      all.push({ change: 'removed', content: entry.content, status: entry.status });
    }
  });
  const items = all
    .slice(0, MAX_TODO_CHANGES)
    .map((change) => ({ ...change, content: todoText(change.content) }));
  return all.length > items.length ? { items, more: all.length - items.length } : { items };
}

/**
 * The list before a `todowrite` call of these messages (oldest first): the newest completed call
 * before it, else `found` if it is older, else the empty list when the whole history is loaded
 * (`complete`). Undefined when it is not known (an older page is not loaded). The revert boundary
 * does not count here: a row shows what its call changed when it ran.
 */
export function todoBefore(
  messages: readonly Message[],
  messageID: string,
  callID: string,
  found: TodoList | undefined,
  complete: boolean,
): readonly TodoEntry[] | undefined {
  const at = messages.findIndex((message) => message.id === messageID);
  if (at < 0) return undefined;
  let seen = false;
  for (let index = at; index >= 0; index--) {
    const message = messages[index];
    if (message?.kind !== 'assistant') continue;
    for (let part = message.parts.length - 1; part >= 0; part--) {
      const one = message.parts[part];
      if (one?.kind !== 'tool') continue;
      if (index === at && !seen) {
        if (one.id === callID) seen = true;
        continue;
      }
      const todos = todosOf(one);
      if (todos) return todos;
    }
  }
  if (found && isBefore(found.message, messageID)) return found.todos;
  return complete ? [] : undefined;
}

/** The changed items of a completed `todowrite` call, if the list before it is known. */
export function viewTodoChanges(
  part: ToolPart,
  before: readonly TodoEntry[] | undefined,
): ViewTodoChanges | undefined {
  const after = todosOf(part);
  return after && before ? todoChanges(before, after) : undefined;
}

/** A page of the history, newest first as the API lists it, and the cursor of the next older one. */
export type HistoryPage = { messages: Json[]; older?: string };

/**
 * Reads back older pages from `cursor` for the latest todo list (#392): at most
 * `TODO_LOOKBACK_PAGES`, newest first, stopping at the first page that has one. Messages from the
 * revert boundary on do not count. Undefined when none was found, the pages ran out or `signal`
 * was aborted (a read in flight is aborted with it).
 */
export async function findTodo(
  read: (cursor: string, signal: AbortSignal) => Promise<HistoryPage>,
  cursor: string | undefined,
  boundary: string | undefined,
  signal: AbortSignal,
): Promise<TodoList | undefined> {
  let next = cursor;
  for (let page = 0; page < TODO_LOOKBACK_PAGES && next !== undefined; page++) {
    if (signal.aborted) return undefined;
    const { messages, older } = await read(next, signal);
    if (signal.aborted) return undefined;
    const parsed = messages
      .map(parseMessage)
      .filter((message): message is Message => message !== undefined)
      .sort((a, b) => (isBefore(a.id, b.id) ? -1 : isBefore(b.id, a.id) ? 1 : 0));
    const list = latestTodo(parsed, boundary);
    if (list) return { ...list, found: true };
    next = older;
  }
  return undefined;
}
