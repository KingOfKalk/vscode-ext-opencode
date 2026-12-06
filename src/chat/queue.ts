// The queued messages of a session (SPEC-CHAT-05, -07): the user messages of its inbox, which
// OpenCode delivers one turn each after the running one, or holds after a Stop. Pure: no VS Code
// API, no DOM; the actions, the view and the unit tests share it.
import type { InboxItem } from '../store/model';

/**
 * The messages of the inbox the queue shows, oldest first: the user's (sent from here, the TUI or
 * any other client). A subagent's result, a compaction and the other control items are OpenCode's
 * own and are not shown.
 */
export function queuedItems(inbox: readonly InboxItem[]): InboxItem[] {
  return inbox.filter((item) => item.type === 'user');
}

/**
 * How many files, subagents and skills a queued message carries. Edit refuses a message that has any: it
 * would lose them (no send path takes context items yet), so such a message can only be removed.
 */
export function attachmentCount(item: InboxItem): number {
  return item.attachments ?? 0;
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
