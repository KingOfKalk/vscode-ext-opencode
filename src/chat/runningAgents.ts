// The running subagents of a chat's session, for the "N agents" pill, its list and the Quick Pick of
// `opencode.subagents.show` (SPEC-SUB-04, FR-SUB-01, FR-SUB-02, issue 301). Pure: the host passes the
// store. A subagent runs while its server status is `busy` or `retry` (as the Status Bar
// counts); the list holds them in the order of the tree, a subagent and then those below it,
// each indented by its depth below the chat's session.
//
// The agent and the task are outside text (the model chose them): they are cut and have their bidi
// controls shown as escapes here, and the page draws them as text nodes. The task is the `description`
// of the parent's `subagent` call where the parent's messages are loaded (a chat editor of the parent
// is open), else the title of the child's session, which OpenCode sets to that description.
import { subagentChild, type Message, type ServerStatus, type ToolPart } from '../store/model';
import { type DisplayStatus, WAITING_STATUSES } from '../store/status';
import {
  AGENT_ROW_NAME_LENGTH,
  AGENT_ROW_TASK_LENGTH,
  MAX_AGENT_LEVEL,
  MAX_AGENT_ROWS,
  type ViewRunningAgent,
} from './protocol';
import { cutName, escapeBidi, subagentInput } from './subagents';

/** What the list needs of the session store (`SessionStore` has all of it). */
export interface RunningAgentsSource {
  session(id: string):
    | {
        parentID?: string;
        agent?: string;
        title?: string;
        time?: { created?: number; busy?: number };
      }
    | undefined;
  serverStatus(id: string): ServerStatus;
  displayStatus(id: string): DisplayStatus;
  messages(sessionID: string): readonly Message[];
}

/** The running subagents of a session: the first `limit` rows, and the counts of all of them. */
export interface RunningAgents {
  rows: ViewRunningAgent[];
  /** How many subagents run in all, at any depth. */
  total: number;
  /** How many of them wait for the user. */
  waiting: number;
}

/**
 * The newest `subagent` call of each of the `wanted` children in these messages, by the child's ID:
 * a child that ran again has several calls, and the newest one has the task it works on now. The scan
 * goes from the newest message back and stops once every wanted child has its call, so a long history
 * is not read through for calls that stand near its end.
 */
function callsOf(messages: readonly Message[], wanted: ReadonlySet<string>): Map<string, ToolPart> {
  const calls = new Map<string, ToolPart>();
  if (wanted.size === 0) return calls;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.kind !== 'assistant') continue;
    for (let part = message.parts.length - 1; part >= 0; part--) {
      const found = message.parts[part];
      if (found?.kind !== 'tool') continue;
      const child = subagentChild(found);
      if (child === undefined || !wanted.has(child) || calls.has(child)) continue;
      calls.set(child, found);
      if (calls.size === wanted.size) return calls;
    }
  }
  return calls;
}

/** A text of OpenCode as a row shows it: its bidi controls as escapes, cut; none for a blank one. */
function shown(text: string | undefined, max: number): string | undefined {
  const trimmed = text?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : cutName(escapeBidi(trimmed), max);
}

/**
 * The running subagents below `sessionID` (`below`: every session below it, at any depth, as
 * `SessionStore.descendants` lists them): the first `limit` of them in tree order as rows, and how
 * many there are and how many wait. Children of a session are in the order they were created; a
 * subagent below a session that does not run is listed all the same. A loop in the sessions' parent
 * links is cut where it closes, and a session whose parent is not below `sessionID` is not listed.
 */
export function runningAgents(
  source: RunningAgentsSource,
  sessionID: string,
  below: readonly { id: string }[],
  limit: number = MAX_AGENT_ROWS,
): RunningAgents {
  const running = below.filter((descendant) => source.serverStatus(descendant.id) !== 'idle');
  if (running.length === 0) return { rows: [], total: 0, waiting: 0 };
  const ids = new Set(below.map((descendant) => descendant.id));
  const children = new Map<string, string[]>();
  for (const { id } of below) {
    const parent = source.session(id)?.parentID;
    if (parent === undefined || (parent !== sessionID && !ids.has(parent))) continue;
    const siblings = children.get(parent);
    if (siblings) siblings.push(id);
    else children.set(parent, [id]);
  }
  const created = (id: string) => source.session(id)?.time?.created ?? 0;
  for (const siblings of children.values()) {
    siblings.sort((a, b) => created(a) - created(b) || (a < b ? -1 : a > b ? 1 : 0));
  }
  const calls = new Map<string, Map<string, ToolPart>>();
  const callOf = (parent: string, child: string): ToolPart | undefined => {
    let known = calls.get(parent);
    if (!known) {
      const running = (children.get(parent) ?? []).filter(
        (id) => source.serverStatus(id) !== 'idle',
      );
      known = callsOf(source.messages(parent), new Set(running));
      calls.set(parent, known);
    }
    return known.get(child);
  };
  const rows: ViewRunningAgent[] = [];
  let total = 0;
  let waiting = 0;
  const seen = new Set([sessionID]);
  // Pre-order, without recursion: a chain of 1,000 subagents must not overflow the stack.
  const stack: { id: string; depth: number }[] = [];
  const push = (parent: string, depth: number) => {
    const siblings = children.get(parent) ?? [];
    for (let index = siblings.length - 1; index >= 0; index--) {
      stack.push({ id: siblings[index] ?? '', depth });
    }
  };
  push(sessionID, 1);
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { id, depth } = next;
    if (seen.has(id)) continue;
    seen.add(id);
    push(id, depth + 1);
    if (source.serverStatus(id) === 'idle') continue;
    total++;
    const status = WAITING_STATUSES.includes(source.displayStatus(id)) ? 'waiting' : 'working';
    if (status === 'waiting') waiting++;
    if (rows.length >= limit) continue;
    const record = source.session(id);
    const call = record?.parentID === undefined ? undefined : callOf(record.parentID, id);
    const input = call === undefined ? {} : subagentInput(call.input);
    const row: ViewRunningAgent = {
      id,
      status,
      level: Math.min(depth, MAX_AGENT_LEVEL),
    };
    const agent = shown(input.agent ?? record?.agent, AGENT_ROW_NAME_LENGTH);
    if (agent !== undefined) row.agent = agent;
    const task = shown(input.task ?? record?.title, AGENT_ROW_TASK_LENGTH);
    if (task !== undefined) row.task = task;
    const since = record?.time?.busy;
    if (since !== undefined && Number.isFinite(since)) row.since = since;
    rows.push(row);
  }
  return { rows, total, waiting };
}
