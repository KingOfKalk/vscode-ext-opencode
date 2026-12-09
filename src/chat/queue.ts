// The queued messages of a session (SPEC-CHAT-05, -07): the user messages of its inbox, which
// OpenCode delivers one turn each after the running one, or holds after a Stop. Pure: no VS Code
// API, no DOM; the actions, the view and the unit tests share it.
import type { InboxItem } from '../store/model';
import { storedContextItems } from './context';
import { sentContextItems } from './contextItems';
import type { ContextItem } from './protocol';

/**
 * The messages of the inbox the queue shows, oldest first: the user's (sent from here, the TUI or
 * any other client). A subagent's result, a compaction and the other control items are OpenCode's
 * own and are not shown.
 */
export function queuedItems(inbox: readonly InboxItem[]): InboxItem[] {
  return inbox.filter((item) => item.type === 'user');
}

/**
 * How many files, subagents and skills a queued message carries, chips sent with it included
 * (SPEC-CHAT-09): what its row shows. Edit puts back only what `restorableAttachments` names.
 */
export function attachmentCount(item: InboxItem): number {
  return item.attachments ?? 0;
}

/**
 * The attachments of a queued message that Edit puts back as context chips (SPEC-CHAT-05, -09,
 * #194): its files and subagents as the items they were sent as (`storedContextItems`: a folder by
 * its type, lines by `?start=&end=`), but only when the store kept every attachment OpenCode
 * counted (`attachments` equals the files and agents kept) and they are items the input box takes
 * (`sentContextItems`: every file a `file:` URI, at most `MAX_CONTEXT_ITEMS`). Undefined when any
 * cannot come back: a skill, an inline (`data:`) or `http` file, one past what the store kept (100
 * each), more than one message holds; Edit then refuses the message, which can only be removed.
 * None for a message without attachments. They come from OpenCode's inbox, which any client may
 * have filled: nothing here is checked on disk or granted. Edit checks each again before anything
 * is removed (`ActionDeps.restore`), and only the checked copies become chips.
 */
export function restorableAttachments(item: InboxItem): ContextItem[] | undefined {
  const count = attachmentCount(item);
  if (count === 0) return [];
  const files = item.files ?? [];
  const agents = item.agents ?? [];
  if (files.length + agents.length !== count) return undefined;
  return sentContextItems(storedContextItems(files, agents));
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
