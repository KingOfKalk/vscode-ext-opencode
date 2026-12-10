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
  const at = messages.findIndex((message) => message.id === messageID);
  const message = messages[at];
  if (message?.kind !== 'assistant') return [];
  const index = message.parts.findIndex((part) => part.kind === 'tool' && part.id === partID);
  const call = message.parts[index];
  if (call?.kind !== 'tool' || subagentChild(call) !== childID) return [];
  const later = message.parts
    .slice(index + 1)
    .some((part) => part.kind === 'tool' && subagentChild(part) === childID);
  if (later) return [];
  const results: SubagentResult[] = [];
  for (const next of messages.slice(at + 1)) {
    if (namesChild(next, childID)) break;
    const result = subagentResultOf(next);
    if (result?.childID === childID) results.push(result);
  }
  return results;
}
