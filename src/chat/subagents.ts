// The block of a `subagent` call in its parent's stream (SPEC-SUB-02, FR-SUB-01, FR-SUB-02, issue 300):
// what it says of the call (agent, task, prompt), of its child (status, run time, usage, whether
// Open works) and of the results the child sent. Pure: the host passes the store. The prompt and
// the results are outside text: the page draws them as Markdown source or plain text only, never as
// HTML, and they reach it cut and with the bidi controls shown as escapes. No VS Code API here.
import { isRecord, str } from '../api/json';
import {
  type SubagentResult,
  subagentChild,
  type ToolPart,
  type TurnOutcome,
  type Tokens,
} from '../store/model';
import type { DisplayStatus } from '../store/status';
import { treeUsage } from './metrics';
import {
  MAX_SUBAGENT_LENGTH,
  MAX_SUBAGENT_LINES,
  MAX_SUBAGENT_RESULTS,
  SUBAGENT_AGENT_LENGTH,
  SUBAGENT_PREVIEW_LENGTH,
  SUBAGENT_TASK_LENGTH,
  type ViewSubagentBlock,
  type ViewSubagentBlockStatus,
  type ViewSubagentResult,
  type ViewSubagentStatus,
  type ViewTool,
} from './protocol';

/**
 * What the block of a `subagent` call needs of the session store (`SessionStore` has all of it):
 * the child's record, the results of the call, and the sessions below the child for its usage.
 */
export interface SubagentBlockSource {
  session(id: string):
    | {
        parentID?: string;
        agent?: string;
        outcome?: TurnOutcome;
        tokens?: Tokens;
        cost?: number;
        time: { busy?: number; idle?: number };
      }
    | undefined;
  displayStatus(id: string): DisplayStatus;
  /** Every session below `id`, at any depth (`SessionStore.descendants`). */
  descendants?(id: string): { id: string }[];
  /**
   * The results of a call, the session that holds its message, and whether the call is the newest of
   * its child (`SessionStore.subagentResults`); undefined while no open session holds the message.
   */
  subagentResults?(
    messageID: string,
    partID: string,
    childID: string,
  ): { parentID: string; results: SubagentResult[]; current: boolean } | undefined;
}

/** The bidi controls: they can reorder the text round a block, so they show as escapes. */
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** `\u{202E}` for a bidi control, as the permission card shows hidden characters. */
export function escapeBidi(text: string): string {
  return text.replace(
    BIDI,
    (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}}`,
  );
}

/** A name or task cut to `max` UTF-16 units, never inside a surrogate pair, with "…". */
export function cutName(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

/**
 * A text cut after `maxLines` lines or `maxLength` UTF-16 units, whichever comes first (never inside
 * a surrogate pair), and how many lines the cut left out: a line it cut through counts as left out
 * (it is not whole), the line break at the very end of a text is no line. Linear in the text, with
 * no array of its lines.
 */
export function cutText(
  text: string,
  maxLines = MAX_SUBAGENT_LINES,
  maxLength = MAX_SUBAGENT_LENGTH,
): { text: string; more: number } {
  const { text: shown, more } = cutLines(text, maxLines, maxLength);
  return { text: shown, more };
}

/** `cutText`, and whether the cut went through a line (that line is part of `more`, and is not whole). */
function cutLines(
  text: string,
  maxLines: number,
  maxLength: number,
): { text: string; more: number; partial: boolean } {
  // The end of the last line that stays: the break that ends line number `maxLines`, if any.
  let end = text.length;
  let position = 0;
  for (let line = 0; line < maxLines; line++) {
    const next = text.indexOf('\n', position);
    if (next === -1) break;
    if (line === maxLines - 1) end = next;
    position = next + 1;
  }
  if (end > maxLength) {
    end = maxLength;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  if (end >= text.length) return { text, more: 0, partial: false };
  // Lines of the rest: the breaks after `end`, one more for the line `end` is inside of.
  const partial = text[end] !== '\n';
  let rest = partial ? 1 : 0;
  for (let index = text.indexOf('\n', end); index !== -1; index = text.indexOf('\n', index + 1)) {
    if (index < text.length - 1) rest++;
  }
  return { text: text.slice(0, end), more: rest, partial };
}

/**
 * A text cut like `cutText` and with its bidi controls shown as escapes. It is cut before the
 * escapes are made, so no copy of a text longer than the cut is made, and again after them, which
 * can make it longer.
 */
export function cutEscaped(text: string): { text: string; more: number } {
  const { text: shown, more } = cutEscapedLines(text);
  return { text: shown, more };
}

function cutEscapedLines(text: string): { text: string; more: number; partial: boolean } {
  const first = cutLines(text, MAX_SUBAGENT_LINES, MAX_SUBAGENT_LENGTH);
  const escaped = escapeBidi(first.text);
  if (escaped.length === first.text.length) return first;
  const second = cutLines(escaped, MAX_SUBAGENT_LINES, MAX_SUBAGENT_LENGTH);
  if (second.more === 0) return { text: second.text, more: first.more, partial: first.partial };
  // The line the first cut went through is in both counts: once is enough.
  const more = first.more + second.more - (first.partial ? 1 : 0);
  return { text: second.text, more, partial: second.partial };
}

/** The empty answer of OpenCode (2.4.1–2.4.3, `probes-subagents-results`): no text to show. */
const NO_TEXT = 'Subagent completed without a text response.';

/**
 * The answer inside OpenCode's wrapper
 * `<background-result kind="subagent" sessionID="…" state="…" description="…">\n…\n</background-result>`.
 * The attributes are not escaped, so the end of the opening tag is not found by looking for `>`:
 * the prefix is built from what the message itself says (its child, state and description), and
 * has to be there exactly. Nothing is read out of it: the wrapper's `sessionID` is the child ID the
 * metadata already has. Without that prefix (another format) the text is shown whole.
 */
export function resultBody(
  text: string,
  childID: string,
  state: string,
  description: string | undefined,
): string {
  const close = '\n</background-result>';
  const open =
    description === undefined
      ? undefined
      : `<background-result kind="subagent" sessionID="${childID}" state="${state}" description="${description}">\n`;
  if (open === undefined || !text.startsWith(open)) return text;
  const body = text.slice(open.length);
  return body.endsWith(close) ? body.slice(0, -close.length) : body;
}

/** The views of the results seen so far: a delivered result never changes, so its view is made once. */
const VIEWS = new WeakMap<SubagentResult, { view: ViewSubagentResult; partial: boolean }>();

/** Whether the cut that made a view went through a line: of every view made, also the cut ones. */
const PARTIAL = new WeakMap<ViewSubagentResult, boolean>();

function madeOf(result: SubagentResult): { view: ViewSubagentResult; partial: boolean } {
  const known = VIEWS.get(result);
  if (known) return known;
  const body = resultBody(result.text, result.childID, result.state, result.description);
  const empty = body.trim() === '' || (result.state === 'completed' && body.trim() === NO_TEXT);
  const view: ViewSubagentResult = { id: result.id, state: result.state, text: '' };
  let partial = false;
  if (empty) view.empty = true;
  else {
    const cut = cutEscapedLines(body);
    view.text = cut.text;
    partial = cut.partial;
    if (cut.more > 0) view.more = cut.more;
  }
  const made = { view, partial };
  VIEWS.set(result, made);
  PARTIAL.set(view, partial);
  return made;
}

/**
 * One result as the block shows it, cut to `MAX_SUBAGENT_LENGTH` (a block keeps its results within
 * that together, `viewSubagentBlock`). Made once per result: the view is shared, never changed.
 */
export function viewSubagentResult(result: SubagentResult): ViewSubagentResult {
  return madeOf(result).view;
}

/** The cut views made so far, one per view: its cut to `max` characters, made again for another `max`. */
const TRIMMED = new WeakMap<ViewSubagentResult, { max: number; shown: ViewSubagentResult }>();

/** A view cut to `max` characters for the block's budget, with `trimmed`; made once per view and `max`. */
function trimmedView(view: ViewSubagentResult, max: number): ViewSubagentResult {
  const known = TRIMMED.get(view);
  if (known?.max === max) return known.shown;
  const partial = PARTIAL.get(view) ?? false;
  const cut = cutLines(view.text, MAX_SUBAGENT_LINES, max);
  // The line the first cut went through is in both counts: once is enough.
  const more = (view.more ?? 0) + cut.more - (partial && cut.more > 0 ? 1 : 0);
  const shown: ViewSubagentResult = { ...view, text: cut.text, trimmed: true };
  if (more > 0) shown.more = more;
  else delete shown.more;
  PARTIAL.set(shown, cut.more > 0 ? cut.partial : partial);
  TRIMMED.set(view, { max, shown });
  return shown;
}

/**
 * The results of a block, newest last, with all their text together within `MAX_SUBAGENT_LENGTH`:
 * the newest keep their text, the older ones are cut to what is left, but to the length of the
 * collapsed preview at least, with the lines the cut left out counted, so a block stays small
 * whatever its child sent. A result the budget cut says so (`trimmed`).
 */
function viewResults(results: readonly SubagentResult[]): ViewSubagentResult[] {
  let left = MAX_SUBAGENT_LENGTH;
  const views: ViewSubagentResult[] = [];
  for (let index = results.length - 1; index >= 0; index--) {
    const result = results[index];
    if (!result) continue;
    const { view } = madeOf(result);
    const max = Math.max(left, SUBAGENT_PREVIEW_LENGTH);
    const shown = view.text.length <= max ? view : trimmedView(view, max);
    left = Math.max(0, left - shown.text.length);
    views.unshift(shown);
  }
  return views;
}

/** A prompt as cut for the block: its text, the lines the cut left out, whether it went through a line. */
interface PromptCut {
  text: string;
  more: number;
  partial: boolean;
}

/** The prompts cut so far, by the input record of their call: a rebuild does not cut them again. */
const PROMPTS = new WeakMap<object, { source: string; cut: PromptCut }>();

/** The prompt of a block cut like a result, once per input record. */
function promptCut(input: unknown, prompt: string): PromptCut {
  const known = isRecord(input) ? PROMPTS.get(input) : undefined;
  if (known?.source === prompt) return known.cut;
  const cut = cutEscapedLines(prompt);
  if (isRecord(input)) PROMPTS.set(input, { source: prompt, cut });
  return cut;
}

/** The prompt cut of each block made, for the budget of its message. */
const PROMPT_OF = new WeakMap<ViewSubagentBlock, PromptCut>();

/** The cut prompts cut again: per prompt its cut to `max` characters, made again for another `max`. */
const PROMPTS_TRIMMED = new WeakMap<PromptCut, { max: number; shown: PromptCut }>();

function trimmedPrompt(cut: PromptCut, max: number): PromptCut {
  const known = PROMPTS_TRIMMED.get(cut);
  if (known?.max === max) return known.shown;
  const more = cutLines(cut.text, MAX_SUBAGENT_LINES, max);
  const shown = {
    text: more.text,
    // The line the first cut went through is in both counts: once is enough.
    more: cut.more + more.more - (cut.partial && more.more > 0 ? 1 : 0),
    partial: more.more > 0 ? more.partial : cut.partial,
  };
  PROMPTS_TRIMMED.set(cut, { max, shown });
  return shown;
}

/**
 * One text budget for the prompts and results of all the subagent blocks of a message (`tools` are
 * its tool views, oldest first), so a message with many calls stays small whatever its children
 * sent, however often a usage update builds it again: `MAX_SUBAGENT_LENGTH` characters together.
 * The newest call comes first, in it the newest result first, then its prompt: the older ones are
 * cut to what is left, but to `SUBAGENT_PREVIEW_LENGTH` at least, with the lines the cut left out
 * counted; a result the budget cut says so (`trimmed`). A block keeps the per-block budget of its own
 * results (`viewSubagentBlock`). Changes the views of the blocks it cuts, never the shared result
 * views, and makes each cut once (a rebuild with the same texts and the same budgets is the same cut).
 */
export function limitSubagentText(tools: readonly ViewTool[]): void {
  let left = MAX_SUBAGENT_LENGTH;
  for (let at = tools.length - 1; at >= 0; at--) {
    const tool = tools[at];
    const block = tool?.subagentBlock;
    if (!tool || !block) continue;
    let results: ViewSubagentResult[] | undefined;
    const own = block.results;
    for (let index = (own?.length ?? 0) - 1; own && index >= 0; index--) {
      const view = own[index];
      if (!view) continue;
      const max = Math.max(left, SUBAGENT_PREVIEW_LENGTH);
      const shown = view.text.length <= max ? view : trimmedView(view, max);
      left = Math.max(0, left - shown.text.length);
      if (shown === view) continue;
      results ??= [...own];
      results[index] = shown;
    }
    let prompt: PromptCut | undefined;
    const cut = PROMPT_OF.get(block);
    if (block.prompt !== undefined && cut) {
      const max = Math.max(left, SUBAGENT_PREVIEW_LENGTH);
      const shown = block.prompt.length <= max ? cut : trimmedPrompt(cut, max);
      left = Math.max(0, left - shown.text.length);
      if (shown !== cut) prompt = shown;
    }
    if (!results && !prompt) continue;
    const limited: ViewSubagentBlock = { ...block };
    if (results) limited.results = results;
    if (prompt) {
      limited.prompt = prompt.text;
      if (prompt.more > 0) limited.promptMore = prompt.more;
      else delete limited.promptMore;
    }
    tool.subagentBlock = limited;
  }
}

/** The fields of a call's input the block shows: its agent, task and prompt. */
export function subagentInput(input: unknown): {
  agent?: string;
  task?: string;
  prompt?: string;
} {
  if (!isRecord(input)) return {};
  const found: { agent?: string; task?: string; prompt?: string } = {};
  const agent = str(input.agent);
  if (agent !== undefined && agent !== '')
    found.agent = cutName(escapeBidi(agent), SUBAGENT_AGENT_LENGTH);
  const task = str(input.description);
  if (task !== undefined && task !== '')
    found.task = cutName(escapeBidi(task), SUBAGENT_TASK_LENGTH);
  const prompt = str(input.prompt);
  if (prompt !== undefined) found.prompt = prompt;
  return found;
}

/**
 * The status and duration of a subagent's child session for the row and the block of its call
 * (SPEC-SUB-02): from the child's display status, and once it ended from its outcome and its busy
 * and idle times. Live events and a resync's session record both set these (2.4.1–2.4.3, contract
 * test `probes-session` "SPEC-SUB-02: ..."). Undefined while the store does not know the child, or
 * the child has not run yet.
 */
export function viewSubagent(
  source: Pick<SubagentBlockSource, 'session' | 'displayStatus'>,
  childID: string,
): { status: ViewSubagentStatus; duration?: number } | undefined {
  const record = source.session(childID);
  if (!record) return undefined;
  let status: ViewSubagentStatus;
  switch (source.displayStatus(childID)) {
    case 'waiting-permission':
    case 'waiting-answer':
    case 'waiting-review':
      status = 'waiting';
      break;
    case 'working':
      status = 'working';
      break;
    case 'error':
      status = 'failed';
      break;
    case 'cancelled':
      status = 'cancelled';
      break;
    case 'interrupted':
      status = 'interrupted';
      break;
    case 'done':
    case 'idle':
      // A child that has not run yet has no outcome: the call is still starting it.
      if (record.outcome !== 'succeeded') return undefined;
      status = 'done';
  }
  const { busy, idle } = record.time;
  if (status === 'working' || status === 'waiting' || busy === undefined || idle === undefined) {
    return { status };
  }
  // An idle time before the busy one is that of an earlier run: no duration.
  return idle >= busy ? { status, duration: idle - busy } : { status };
}

/** How a result ended, as a status. */
const RESULT_STATUS: Readonly<Record<SubagentResult['state'], ViewSubagentStatus>> = {
  completed: 'done',
  error: 'failed',
  cancelled: 'cancelled',
};

/**
 * The block of a `subagent` call (SPEC-SUB-02): `interrupted` is a call the instance never ended
 * (SPEC-API-09). `messageID` names the call's message, which the results are found by; without it
 * (or without a source that has the results) the block has none. The duration of the child's latest
 * run, once it ended, is the row's (`ViewTool.duration`).
 */
export function viewSubagentBlock(
  part: ToolPart,
  interrupted: boolean,
  source: SubagentBlockSource | undefined,
  messageID: string | undefined,
): ViewSubagentBlock {
  const { agent, task, prompt } = subagentInput(part.input);
  const childID = interrupted ? undefined : subagentChild(part);
  const record = childID === undefined ? undefined : source?.session(childID);
  const held =
    childID === undefined || messageID === undefined
      ? undefined
      : source?.subagentResults?.(messageID, part.id, childID);
  // A child of another tree (its parent is not the session that holds this call) is not this
  // call's child: no status, no usage, no results, and Open stays off. A child the store no longer
  // has cannot be told apart, and shows its results (the message is this session's own).
  const foreign =
    record !== undefined &&
    held !== undefined &&
    (record.parentID === undefined || record.parentID !== held.parentID);
  const known = childID !== undefined && record !== undefined && !foreign;
  const ownAgent = known ? record.agent : undefined;
  const deleted = childID !== undefined && record === undefined;
  const child = known && source ? viewSubagent(source, childID) : undefined;
  const results = !foreign && held ? held.results : [];
  // Only the newest call of a child owns its run: an earlier block of a resumed child shows its own
  // results and no live time. One value says it for the mark and the live time.
  const current = held !== undefined && !foreign && held.current;

  let status: ViewSubagentBlockStatus;
  if (child) status = child.status;
  else if (deleted) {
    // OpenCode's delete of a working child gives its parent a `cancelled` result (P6).
    const last = results.at(-1);
    status = last ? RESULT_STATUS[last.state] : 'cancelled';
  } else if (part.status === 'error') status = 'failed';
  else if (interrupted) status = 'interrupted';
  else status = 'starting';

  const block: ViewSubagentBlock = { status };
  if (agent !== undefined) block.agent = agent;
  else if (ownAgent !== undefined && ownAgent !== '')
    block.agent = cutName(escapeBidi(ownAgent), SUBAGENT_AGENT_LENGTH);
  if (task !== undefined) block.task = task;
  if (prompt !== undefined) {
    const cut = promptCut(part.input, prompt);
    block.prompt = cut.text;
    if (cut.more > 0) block.promptMore = cut.more;
    PROMPT_OF.set(block, cut);
  }
  if (known) block.open = true;
  if (deleted) block.deleted = true;
  if (current) block.current = true;
  // The live duration of a run that goes on: it began at the child's busy time.
  const since = record?.time.busy;
  if (
    current &&
    (child?.status === 'working' || child?.status === 'waiting') &&
    since !== undefined
  ) {
    block.since = since;
  }
  if (known && source) {
    const { total } = treeUsage(
      {
        session: (id) => source.session(id),
        descendants: (id) => source.descendants?.(id) ?? [],
      },
      childID,
    );
    const { tokens } = total;
    const sum =
      tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;
    if (total.cost > 0 || sum > 0) block.usage = total;
  }
  if (part.status === 'error' && !known && part.error) {
    block.error = cutName(escapeBidi(part.error.message || part.error.type), SUBAGENT_TASK_LENGTH);
  }
  if (results.length > 0) {
    const shown = results.slice(-MAX_SUBAGENT_RESULTS);
    block.results = viewResults(shown);
    if (results.length > shown.length) block.omitted = results.length - shown.length;
  }
  return block;
}
