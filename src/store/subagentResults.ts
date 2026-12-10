// Which results of a subagent belong to which call (SPEC-SUB-02, issue 300). A child that is called
// again (a later `subagent` call with its `sessionID`) sends a result for each run, all of them to
// the same parent; a block shows the results that came after its call and before the next call
// that names the same child. Results are matched by `metadata.childID` only: the text of the
// wrapper is never read for an ID. Pure: no VS Code API.
import { type Message, type SubagentResult, subagentChild, subagentResultOf } from './model';

/** Whether the message has a `subagent` call that names `childID`. */
const namesChild = (message: Message, childID: string): boolean =>
  message.kind === 'assistant' &&
  message.parts.some((part) => part.kind === 'tool' && subagentChild(part) === childID);

/**
 * Where a call is, if it is a call of `childID`: the index of its message, whether another call of
 * the child follows it in the same message, and the index of the next message that names the child
 * (-1 for none). Undefined for a message the list does not have, a part that is none, and a call
 * of another child.
 */
function locate(
  messages: readonly Message[],
  messageID: string,
  partID: string,
  childID: string,
): { at: number; inMessage: boolean; next: number } | undefined {
  const at = messages.findIndex((message) => message.id === messageID);
  const message = messages[at];
  if (message?.kind !== 'assistant') return undefined;
  const index = message.parts.findIndex((part) => part.kind === 'tool' && part.id === partID);
  const call = message.parts[index];
  if (call?.kind !== 'tool' || subagentChild(call) !== childID) return undefined;
  const inMessage = message.parts
    .slice(index + 1)
    .some((part) => part.kind === 'tool' && subagentChild(part) === childID);
  let next = -1;
  for (let later = at + 1; later < messages.length && next === -1; later++) {
    const following = messages[later];
    if (following && namesChild(following, childID)) next = later;
  }
  return { at, inMessage, next };
}

/**
 * Whether the call is the newest of its child: no later call names it, in its own message or after
 * it. Its block owns the child's live run and its newest results; the earlier blocks show their own.
 */
export function isNewestCall(
  messages: readonly Message[],
  messageID: string,
  partID: string,
  childID: string,
): boolean {
  const found = locate(messages, messageID, partID, childID);
  return found !== undefined && !found.inMessage && found.next === -1;
}

/**
 * The results of the `subagent` call `partID` of message `messageID` (named in `messages`, oldest
 * first), which started `childID`: those of its child that came after the message and before the
 * next message with a call that names the same child, oldest first. A call that is followed in its
 * own message by another call of the same child has none: the later call gets them. None for a
 * message the list does not have, and for a call that is no call of `childID`.
 */
export function resultsOfCall(
  messages: readonly Message[],
  messageID: string,
  partID: string,
  childID: string,
): SubagentResult[] {
  const found = locate(messages, messageID, partID, childID);
  if (!found || found.inMessage) return [];
  const end = found.next === -1 ? messages.length : found.next;
  const results: SubagentResult[] = [];
  for (const message of messages.slice(found.at + 1, end)) {
    const result = subagentResultOf(message);
    if (result?.childID === childID) results.push(result);
  }
  return results;
}
