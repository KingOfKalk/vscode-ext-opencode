// What a chat editor shows, built from the session store (SPEC-CHAT-01, -02, SPEC-API-10): the tab
// title, the header, the messages (Markdown source, tool blocks; tools.ts), the paging of the
// history, and the patch with what changed since the last one. No VS Code API here: the unit
// tests drive it with a real store.
import type { ConnectionStatus } from '../api/connection';
import { modelLabel, type PickAgent, type PickModel, providerLabel } from '../api/pickers';
import { COMMANDS } from '../ids';
import type { Translate } from '../instance/messages';
import {
  compactedOf,
  type CompactedContext,
  type AssistantMessage,
  type FormRequest,
  type InboxItem,
  isInstructionsNotice,
  type Message,
  type ModelRef,
  type Part,
  type PermissionRequest,
  type RetryInfo,
  type ServerStatus,
  type Tokens,
  type ToolPart,
} from '../store/model';
import type { DisplayStatus } from '../store/status';
import { statusIcon, statusLabel } from '../ui/sessionRows';
import { statusBarView } from '../ui/statusBarText';
import type {
  PatchMessage,
  ViewAgentList,
  ViewApprovalMode,
  ViewCommand,
  ViewCommandPart,
  ViewConnection,
  ViewHistory,
  ViewMessage,
  ViewParent,
  ViewPart,
  ViewPending,
  ViewQueued,
  ViewReviewMode,
  ViewSavedEdits,
  ViewReview,
  ViewReviewFile,
  ViewSession,
  ViewSlashCommand,
  ViewStep,
  ViewTokens,
  ViewUsage,
} from './protocol';
import {
  PARENT_CHAIN_NAMES,
  PARENT_NAME_LENGTH,
  PENDING_LIST_LENGTH,
  PROTOCOL,
  QUEUE_LIST_LENGTH,
  QUEUE_TEXT_LENGTH,
} from './protocol';
import { treeUsage } from './metrics';
import { attachmentCount, cutText, queuedItems } from './queue';
import { historyChips } from './context';
import {
  asksAboutAll,
  type CommandPart,
  commandParts,
  SHELL_ACTION,
  type ShellInput,
  shellInputOfCall,
  toolCallOf,
} from '../permissions/command';
import { canSave, type CardListing, groupKeyOf, groupsOf, listingOf } from '../permissions/broker';
import { cardGrantPatterns } from '../permissions/grants';
import { heldToolOf, REVIEW_PATH_LENGTH, reviewListingOf } from '../permissions/held';
import type { HeldFilesState } from '../review/heldFiles';
import { isRecord } from '../api/json';
import { shownPath } from './toolDiffs';
import { isBroad } from '../permissions/wildcard';
import { ABORTED, viewError } from './errors';
import { formText, isQuestion, viewFormFields } from './forms';
import { limitSubagentText } from './subagents';
import { displayJson, type SubagentSource, viewTool } from './tools';
import { runningAgents } from './runningAgents';
import { sessionTodo, type TodoList, viewTodo } from './todo';

/** SPEC-CHAT-01: the tab title is cut at 40 characters. */
export const TITLE_LENGTH = 40;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The title, cut to 40 characters, the last one an ellipsis. Characters are graphemes, so no
 * emoji, flag or accented letter is split.
 */
export function tabTitle(title: string): string {
  const chars = [...graphemes.segment(title)].map((part) => part.segment);
  return chars.length <= TITLE_LENGTH ? title : `${chars.slice(0, TITLE_LENGTH - 1).join('')}…`;
}

/** What the view needs of the session store (`SessionStore` has all of it). */
export interface ViewSource {
  session(id: string):
    | {
        title?: string;
        agent?: string;
        model?: ModelRef;
        parentID?: string;
        tokens?: Tokens;
        cost?: number;
        /** When it was created and when its latest run began (the list of the running subagents). */
        time?: { created?: number; busy?: number };
        /** The staged revert (SPEC-CHG-07). */
        revert?: { messageID: string };
      }
    | undefined;
  /** The context window of a model (`SessionStore.modelLimit`, SPEC-CHAT-14). */
  modelLimit?(model: ModelRef): number | undefined;
  /** What the latest compaction left of the context of a session (`SessionStore.compactedContext`, #192). */
  compactedContext?(sessionID: string): CompactedContext | undefined;
  displayStatus(id: string): DisplayStatus;
  messages(sessionID: string): readonly Message[];
  serverStatus(id: string): ServerStatus;
  retryOf(sessionID: string): RetryInfo | undefined;
  /** The session compacts now (SPEC-SES-02). */
  compacting?(sessionID: string): boolean;
  /** How the compactions of the session went (`SessionStore.compactionOf`). */
  compactionOf?(sessionID: string): 'ended' | 'failed' | undefined;
  descendants(id: string): { id: string }[];
  permissions(sessionID?: string): readonly PermissionRequest[];
  forms(sessionID?: string): readonly FormRequest[];
  /** The tool call loaded for a pending shell request of a session not open here (#145). */
  loadedCall(request: PermissionRequest): ToolPart | undefined;
  /** The undelivered inbox items of a session, oldest first: the queue (SPEC-CHAT-05). */
  inbox(sessionID: string): readonly InboxItem[];
}

/**
 * The queue of the pending area (SPEC-CHAT-05, -07): the user messages of the session's inbox,
 * oldest first, the first `QUEUE_LIST_LENGTH` with their text cut to `QUEUE_TEXT_LENGTH`, and how
 * many more there are. Held while the session itself is idle or a Stop is under way (`stopping`).
 */
export function viewQueue(
  source: Pick<ViewSource, 'inbox' | 'serverStatus'>,
  sessionID: string,
  stopping: boolean,
): Pick<ViewSession, 'queue' | 'moreQueued' | 'held'> {
  const items = queuedItems(source.inbox(sessionID));
  if (items.length === 0) return {};
  const queue: ViewQueued[] = items.slice(0, QUEUE_LIST_LENGTH).map((item) => {
    const text = item.text ?? '';
    const view: ViewQueued = { id: item.id, text: cutText(text, QUEUE_TEXT_LENGTH) };
    if (text.length > QUEUE_TEXT_LENGTH) view.length = text.length;
    const attachments = attachmentCount(item);
    if (attachments > 0) view.attachments = attachments;
    return view;
  });
  const view: Pick<ViewSession, 'queue' | 'moreQueued' | 'held'> = { queue };
  if (items.length > queue.length) view.moreQueued = items.length - queue.length;
  if (stopping || source.serverStatus(sessionID) === 'idle') view.held = true;
  return view;
}

/** The short text of a pending request (its accessible name, the announcement) is cut here. */
export const PENDING_TEXT_LENGTH = 200;
/**
 * A target or pattern on a permission card is cut here only: the card shows the whole command or
 * path the user allows, also a long one (it wraps and scrolls).
 */
export const PENDING_TARGET_LENGTH = 4000;
/** How many targets, patterns and commands a card lists at most (protocol.ts, #98). */
export { PENDING_LIST_LENGTH };

/** The first `PENDING_LIST_LENGTH` of `items`, each cut, and how many more there are. */
function listOf(items: Iterable<string>): { list: string[]; more: number } {
  const list: string[] = [];
  let more = 0;
  for (const item of items) {
    if (list.length < PENDING_LIST_LENGTH) list.push(cutTo(item, PENDING_TARGET_LENGTH));
    else more++;
  }
  return { list, more };
}

/** The resources of `requests`, in order, without building one list of all. */
function* resourcesOf(requests: readonly PermissionRequest[]): Generator<string> {
  for (const request of requests) yield* request.resources;
}

const cutTo = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1)}…`;

/** What a request is about in its card's name: its resources, or a shell request's command. */
type Described = (request: PermissionRequest) => readonly string[];

/**
 * "read .env, a.ts": the action and what the requests (of one card) are about, cut to `length`.
 * Stops reading once it is long enough, so a card of 1000 requests costs no more than one.
 */
function requestText(
  requests: readonly PermissionRequest[],
  described: Described,
  length = PENDING_TEXT_LENGTH,
): string {
  const action = requests[0]?.action ?? '';
  let text = '';
  for (const request of requests) {
    for (const resource of described(request)) {
      text = text === '' ? resource : `${text}, ${resource}`;
      if (text.length >= length) break;
    }
    if (text.length >= length) break;
  }
  return cutTo([action, text].filter((s) => s !== '').join(' '), length);
}

/**
 * The shell input of a request (`shellInputOf`), with the tool calls of a session looked up once
 * for all its requests: a card of 1000 requests in a step of 1000 calls costs no more than a
 * walk over the session's messages. A call the messages do not have is the one loaded for the
 * request (#145), as `toolCallOf` looks it up.
 */
function shellInputs(source: ViewSource): (request: PermissionRequest) => ShellInput | undefined {
  const sessions = new Map<string, Map<string, Map<string, ToolPart>>>();
  const callsOf = (sessionID: string) => {
    let messages = sessions.get(sessionID);
    if (messages) return messages;
    messages = new Map();
    // The first message and the first call of an ID, as `toolCallOf` finds them.
    for (const message of source.messages(sessionID)) {
      if (message.kind !== 'assistant' || messages.has(message.id)) continue;
      const calls = new Map<string, ToolPart>();
      for (const part of message.parts) {
        if (part.kind === 'tool' && !calls.has(part.id)) calls.set(part.id, part);
      }
      messages.set(message.id, calls);
    }
    sessions.set(sessionID, messages);
    return messages;
  };
  return (request) => {
    const call = request.source;
    if (!call || call.messageID === '' || call.toolID === '') return undefined;
    return shellInputOfCall(
      callsOf(request.sessionID).get(call.messageID)?.get(call.toolID) ??
        source.loadedCall(request),
    );
  };
}

/** The parts of a command cut after `length` characters, and how many are cut off. */
function cutParts(
  parts: readonly CommandPart[],
  length: number,
): { parts: ViewCommandPart[]; more: number } {
  const cut: ViewCommandPart[] = [];
  let left = length;
  let more = 0;
  for (const part of parts) {
    const text = left >= part.text.length ? part.text : part.text.slice(0, left);
    more += part.text.length - text.length;
    left -= text.length;
    if (text !== '') cut.push(part.kind ? { text, kind: part.kind } : { text });
  }
  return { parts: cut, more };
}

/** How many items of a warning list a command sends (`ViewCommand.also`, `asked`, `other`). */
export const COMMAND_LIST_LENGTH = 20;
/** After how many characters an item of such a list is cut. */
export const COMMAND_ITEM_LENGTH = 200;

/** The first `COMMAND_LIST_LENGTH` of `items`, each cut, and how many more there are. */
function shortList(items: readonly string[]): { list: string[]; more: number } {
  const list = items.slice(0, COMMAND_LIST_LENGTH).map((item) => cutTo(item, COMMAND_ITEM_LENGTH));
  return { list, more: items.length - list.length };
}

/** `key=value` of an input key the shell tool does not have: the value as JSON unless text. */
const otherText = ([key, value]: [string, unknown]) =>
  `${key}=${typeof value === 'string' ? value : displayJson(value)}`;

/**
 * What a shell card shows of one request (#138), from its shell input (`shellInputOf`): its whole
 * command in pieces, cut after `PENDING_TARGET_LENGTH`, with the lists its warnings name taken
 * from the whole command, so that they never depend on what is cut off: what runs besides what
 * OpenCode asks about, what OpenCode asks about, the keys of the input the shell tool does not
 * have, and the folder it runs in. Without the input, the first `shown` of its resources: the
 * card shows `PENDING_LIST_LENGTH` of them in all, as it does targets (`listingOf`).
 */
export function viewCommand(
  input: ShellInput | undefined,
  resources: readonly string[],
  shown: number = Math.min(resources.length, PENDING_LIST_LENGTH),
): ViewCommand {
  if (input === undefined) {
    const list = resources
      .slice(0, shown)
      .map((resource) => cutTo(resource, PENDING_TARGET_LENGTH));
    const view: ViewCommand = {};
    if (list.length > 0) view.resources = list;
    const more = resources.length - list.length;
    if (more > 0) view.moreResources = more;
    return view;
  }
  const parts = commandParts(input.command, resources);
  const cut = cutParts(parts, PENDING_TARGET_LENGTH);
  const view: ViewCommand = { parts: cut.parts };
  if (cut.more > 0) view.more = cut.more;
  const also = shortList(parts.filter((part) => part.kind === 'also').map((part) => part.text));
  if (also.list.length > 0) {
    view.also = also.list;
    if (also.more > 0) view.moreAlso = also.more;
    const asked = shortList(parts.filter((part) => part.kind === 'asked').map((part) => part.text));
    view.asked = asked.list;
    if (asked.more > 0) view.moreAsked = asked.more;
  }
  if (input.other !== undefined) {
    const other = shortList(input.other.map(otherText));
    view.other = other.list;
    if (other.more > 0) view.moreOther = other.more;
  }
  if (input.folder !== undefined) {
    const folder = input.folder;
    view.workdir = cutTo(
      typeof folder === 'string' ? folder : displayJson(folder),
      PENDING_TARGET_LENGTH,
    );
  }
  return view;
}

/**
 * The whole commands of a shell card (#138): the first `PENDING_LIST_LENGTH`, and of all of them
 * how many run more than OpenCode asks about and how many are not available. Whether OpenCode
 * asks about all of every command (neither), the condition for "Save for this project"
 * (`canSaveCommand` of permissions/command.ts, which the broker checks again).
 */
function addCommands(
  card: ViewPending,
  group: readonly PermissionRequest[],
  shellInput: (request: PermissionRequest) => ShellInput | undefined,
  listing: CardListing,
): boolean {
  const commands: ViewCommand[] = [];
  let more = 0;
  let also = 0;
  let missing = 0;
  for (const [index, request] of group.entries()) {
    const input = shellInput(request);
    if (input === undefined) missing++;
    else if (!asksAboutAll(input, request.resources)) also++;
    // As `listingOf` decided: the command, or the resources it counted as shown.
    const listed = listing.listed[index];
    if (listed === undefined) more++;
    else commands.push(viewCommand(input, request.resources, listed === 'command' ? 0 : listed));
  }
  card.commands = commands;
  if (more > 0) card.moreCommands = more;
  if (also > 0) card.commandsAlso = also;
  if (missing > 0) card.commandsMissing = missing;
  return also === 0 && missing === 0;
}

/** What the view knows of held edits (#358, `PerChangeRules.held`, `HeldFiles.state`). */
export interface HeldView {
  held(request: PermissionRequest): boolean;
  /** What the guard read of the request's files; undefined until it read them. */
  files?(requestID: string): HeldFilesState | undefined;
  /**
   * Whether a held request may be accepted yet: its agent's rules were checked (the race, F5).
   * Until then the card waits and Accept is refused; Reject stays possible. Without it, always.
   */
  allowable?(request: PermissionRequest): boolean;
  /** Whether that check keeps failing (`PerChangeRules.checkFailing`): the card says only Reject goes. */
  checkFailing?(request: PermissionRequest): boolean;
  /** The folder of a session, for the paths a card shows (`SessionStore.session().directory`). */
  directory?(sessionID: string): string | undefined;
}

/** The call's input of a held edit that cannot be shown: at most this many keys, each cut here. */
export const REVIEW_INPUT_KEYS = 10;
export const REVIEW_INPUT_LENGTH = 4000;

/**
 * A review card of a held edit (SPEC-CHG-09, #358), as `reviewListingOf` decides what it shows:
 * the tool, the first `REVIEW_LIST_LENGTH` files with their counts, what the guard knows of them,
 * how many files follow and how many are not shown in full; for a request without a change, the
 * call's input. Never grouped: one card per call (decision 2 of #18).
 */
function viewReview(source: ViewSource, request: PermissionRequest, held: HeldView): ViewReview {
  const call = toolCallOf(source, request);
  const directory = held.directory?.(request.sessionID);
  const listing = reviewListingOf(request, directory);
  const state = held.files?.(request.id);
  const unsaved = new Set(state?.unsaved ?? []);
  const changed = new Set(state?.changed ?? []);
  const unknown = new Set(state?.unknown ?? []);
  // Files whose text is not UTF-8 as read (the guard): every one is confirmed (`overwrite`); a
  // listed one the card shows in full so far is one more not shown in full (not counted twice).
  const lossy = new Set(state?.lossy ?? []);
  const lossyShown = [...lossy].filter(
    (index) => index < listing.listed && !listing.cut.has(index) && !listing.lossy.has(index),
  ).length;
  const files: ViewReviewFile[] = (listing.files ?? [])
    .slice(0, listing.listed)
    .map((file, index) => {
      const view: ViewReviewFile = {
        path: cutTo(file.path === '' ? '' : shownPath(directory, file.path), REVIEW_PATH_LENGTH),
        kind: file.kind,
        added: file.added,
        removed: file.removed,
      };
      if (file.from !== undefined)
        view.from = cutTo(shownPath(directory, file.from), REVIEW_PATH_LENGTH);
      if (listing.cut.has(index)) view.cut = true;
      if (listing.lossy.has(index) || lossy.has(index)) view.lossy = true;
      if (unsaved.has(index)) view.unsaved = true;
      if (changed.has(index)) view.changed = true;
      else if (unknown.has(index)) view.unknown = true;
      return view;
    });
  const review: ViewReview = { tool: heldToolOf(request, call), files };
  const more = (listing.files?.length ?? 0) - files.length;
  if (more > 0) review.moreFiles = more;
  if (listing.unshown + lossyShown > 0) review.unshown = listing.unshown + lossyShown;
  if (changed.size > 0) review.changed = changed.size;
  const cannot = unknown.size + (state?.untracked ?? 0);
  if (cannot > 0) review.unknown = cannot;
  // What the confirmation of Accept names: exactly these files (the broker refuses any other).
  const overwrite = [...new Set([...changed, ...unknown, ...lossy])].sort((a, b) => a - b);
  if (overwrite.length > 0) review.overwrite = overwrite;
  if (held.allowable?.(request) === false) {
    review.checking = true;
    if (held.checkFailing?.(request) === true) review.checkFailed = true;
  } else if (held.files !== undefined && state === undefined && (listing.files?.length ?? 0) > 0) {
    // The guard's first read of its files is on its way: Accept waits, as for the rule check.
    review.checking = true;
    review.reading = true;
  }
  if (listing.missing) {
    review.missing = true;
    const input = call?.input;
    if (isRecord(input)) {
      review.input = Object.entries(input)
        .slice(0, REVIEW_INPUT_KEYS)
        .map(([key, value]) => ({
          key: cutTo(key, PENDING_TEXT_LENGTH),
          value: cutTo(typeof value === 'string' ? value : displayJson(value), REVIEW_INPUT_LENGTH),
        }));
    }
  }
  return review;
}
/** The key of a step: the requests of one session and one assistant message (`stepOf`). */
const stepKey = (request: PermissionRequest) =>
  request.source?.messageID ? JSON.stringify([request.sessionID, request.source.messageID]) : '';

/**
 * The permission requests and questions the session or one of its subagents waits for, in arrival
 * order (SPEC-PERM-02, -08, SPEC-SUB-03). The permission requests of one session, step and action
 * are one card (#98; `groupsOf`), at most `MAX_STEP` requests; a request alone is a card of its own.
 * A card has the tool or action, the targets (of a shell card also the whole command of each request,
 * #138), the patterns "Allow for this session" would grant
 * (#86) and "Save for this project" would save (only where every request of it offers it; a grant
 * only where the card lists all its patterns, with a warning for those of wildcards only), the
 * subagent that asks, the other pending requests
 * of its step that are not on it (what a deny rejects too), and whether a reply is on its way.
 * Each form (the questions of a `question` call, SPEC-PERM-05) is a card of its own, after the
 * permission cards: its fields, the subagent that asks, and whether its answer is on its way.
 * Linear in the number of requests.
 */
export function viewPending(
  source: ViewSource,
  sessionID: string,
  replying: (requestID: string) => boolean = () => false,
  held?: HeldView,
): ViewPending[] {
  const tree = new Set([sessionID, ...source.descendants(sessionID).map((d) => d.id)]);
  const pending: ViewPending[] = [];
  const requests = source.permissions().filter((request) => tree.has(request.sessionID));
  // The steps, once: a step is in one session, so it is in the tree or not at all.
  const steps = new Map<string, PermissionRequest[]>();
  for (const request of requests) {
    const key = stepKey(request);
    if (key === '') continue;
    const step = steps.get(key);
    if (step) step.push(request);
    else steps.set(key, [request]);
  }
  const shellInput = shellInputs(source);
  /** Who asks, once per subagent session: 200 cards of 50 subagents walk 50 chains (#304). */
  const requesters = new Map<string, ReturnType<typeof requesterOf>>();
  const requesterIn = (id: string) => {
    let found = requesters.get(id);
    if (!found) {
      found = requesterOf(source, sessionID, id);
      requesters.set(id, found);
    }
    return found;
  };
  /** A shell request's whole command (#138), else its resources: what the card's name says. */
  const described: Described = (request) => {
    const command = request.action === SHELL_ACTION ? shellInput(request)?.command : undefined;
    return command === undefined ? request.resources : [command];
  };
  /** How many cards a group key has had, for the key of the next (a group over `MAX_STEP`). */
  const parts = new Map<string, number>();
  // Held edits (#358) are review cards, one per request, never on a permission card; the cards
  // stay in the order of their first requests.
  const isHeld = (request: PermissionRequest) => held?.held(request) === true;
  const order = new Map(requests.map((request, index) => [request.id, index]));
  const units: PermissionRequest[][] = [
    ...groupsOf(requests.filter((request) => !isHeld(request))),
    ...requests.filter(isHeld).map((request) => [request]),
  ].sort((a, b) => (order.get(a[0]?.id ?? '') ?? 0) - (order.get(b[0]?.id ?? '') ?? 0));
  for (const group of units) {
    const [request] = group;
    if (!request) continue;
    if (held && isHeld(request)) {
      const card: ViewPending = {
        id: request.id,
        kind: 'review',
        text: requestText([request], described),
        action: request.action,
        review: viewReview(source, request, held),
      };
      if (request.sessionID !== sessionID) Object.assign(card, requesterIn(request.sessionID));
      const others = (steps.get(stepKey(request)) ?? []).filter((other) => other.id !== request.id);
      if (others.length > 0) {
        card.step = others.map((other) => ({
          id: other.id,
          action: other.action,
          text: requestText([other], described),
        }));
      }
      if (replying(request.id)) card.sending = true;
      pending.push(card);
      continue;
    }
    const targets = listOf(resourcesOf(group));
    const card: ViewPending = {
      id: request.id,
      kind: 'permission',
      text: requestText(group, described),
      action: request.action,
      targets: targets.list,
    };
    if (targets.more > 0) card.moreTargets = targets.more;
    // What the card shows of its requests (issue 135): the broker decides it the same way.
    const listing = listingOf(group, shellInput);
    // Save only where OpenCode asks about all of every command (#138, `canSaveCommand`).
    const asksAll =
      request.action !== SHELL_ACTION || addCommands(card, group, shellInput, listing);
    const groupKey = groupKeyOf(request);
    if (groupKey !== undefined) {
      const part = parts.get(groupKey) ?? 0;
      parts.set(groupKey, part + 1);
      card.key = part === 0 ? groupKey : `${groupKey}#${String(part)}`;
    }
    if (group.length > 1) card.group = group.slice(1).map((one) => one.id);
    const savable = asksAll && group.every(canSave);
    // What the card does not show (issue 135): "Allow all" and Save confirm it first.
    const unlisted = listing.unlisted.length;
    if (unlisted > 0) card.unlisted = unlisted;
    // "Allow for this session" (#86): only where the card lists every pattern it grants, in full,
    // and every request it answers (issue 135): its one click allows them all.
    const granted = unlisted === 0 ? cardGrantPatterns(group) : undefined;
    if (granted !== undefined) {
      card.canGrant = true;
      card.patterns = granted;
      const broad = granted.filter(isBroad);
      if (broad.length > 0) card.broad = broad;
      if (savable) card.canSave = true;
    } else if (savable) {
      card.canSave = true;
      const patterns = listOf(new Set(group.flatMap((one) => one.save)));
      card.patterns = patterns.list;
      if (patterns.more > 0) card.morePatterns = patterns.more;
    }
    if (request.sessionID !== sessionID) Object.assign(card, requesterIn(request.sessionID));
    const mine = new Set(group.map((one) => one.id));
    const others = (steps.get(stepKey(request)) ?? []).filter((other) => !mine.has(other.id));
    if (others.length > 0) {
      card.step = others.map((other) => ({
        id: other.id,
        action: other.action,
        text: requestText([other], described),
      }));
    }
    if (group.some((one) => replying(one.id))) card.sending = true;
    pending.push(card);
  }
  for (const form of source.forms()) {
    if (!tree.has(form.sessionID)) continue;
    const { fields, more } = viewFormFields(form);
    const card: ViewPending = {
      id: form.id,
      kind: 'question',
      text: cutTo(formText(form, fields), PENDING_TEXT_LENGTH),
      fields,
    };
    if (more > 0) card.moreFields = more;
    if (isQuestion(form)) card.questions = true;
    if (form.sessionID !== sessionID) Object.assign(card, requesterIn(form.sessionID));
    if (replying(form.id)) card.sending = true;
    pending.push(card);
  }
  return pending;
}

/** SPEC-SUB-03: the agent of a subagent session, else its title, else its ID; cut (a title can be any length). */
function subagentName(source: Pick<ViewSource, 'session'>, sessionID: string): string {
  const child = source.session(sessionID);
  return cutText(child?.agent || child?.title?.trim() || sessionID, PARENT_NAME_LENGTH);
}

/**
 * The subagent that asks and where it sits (SPEC-SUB-03, FR-SUB-04, #304): its name, and for a
 * subagent of a subagent the names of the sessions between the chat's session and it, the one
 * nearest the chat's session first: "from subagent general (under explore)". Read up from the
 * requester through `parentID`, each session once (a loop ends it, and so does a parent the store lacks);
 * more than `PARENT_CHAIN_NAMES` keep the first and the last ones, with `more` for the left-out.
 */
export function requesterOf(
  source: Pick<ViewSource, 'session'>,
  rootID: string,
  sessionID: string,
): { subagent: string; under?: string[]; underMore?: true } {
  const subagent = subagentName(source, sessionID);
  const up: string[] = [];
  const seen = new Set([sessionID, rootID]);
  let current = source.session(sessionID)?.parentID;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const ancestor = source.session(current);
    if (!ancestor) break;
    up.push(subagentName(source, current));
    current = ancestor.parentID;
  }
  if (up.length === 0) return { subagent };
  const names = up.reverse();
  if (names.length <= PARENT_CHAIN_NAMES) return { subagent, under: names };
  return {
    subagent,
    under: [names[0] ?? '', ...names.slice(names.length - (PARENT_CHAIN_NAMES - 1))],
    underMore: true,
  };
}

/**
 * The model and the agent a session uses (SPEC-CHAT-02, SPEC-CFG-07): its own selection, else what
 * its latest answer used; each is undefined while unknown. The model has a third source, the last
 * one (AC-1, #468): the model its agent has in the config (`agents`, the agent list of the pickers),
 * which OpenCode applies to the first request, so the header names it before the first answer.
 */
export function sessionChoice(
  source: Pick<ViewSource, 'session' | 'messages'>,
  sessionID: string,
  agents: readonly Pick<PickAgent, 'name' | 'model'>[] = [],
): { model?: ModelRef; agent?: string } {
  const record = source.session(sessionID);
  const answer = source
    .messages(sessionID)
    .findLast((message) => message.kind === 'assistant' && (message.model || message.agent));
  const used = answer?.kind === 'assistant' ? answer : undefined;
  const choice: { model?: ModelRef; agent?: string } = {};
  const agent = record?.agent || used?.agent;
  if (agent) choice.agent = agent;
  const configured = agent ? agents.find((one) => one.name === agent)?.model : undefined;
  const model = [record?.model, used?.model, configured].find((one) => one?.id);
  if (model) choice.model = model;
  return choice;
}

export interface SessionInput {
  sessionID: string;
  /** The session was in the store and is gone, or the instance says it does not exist. */
  deleted: boolean;
  /** The folder name in multi-root workspaces (`viewDescription`), else undefined. */
  folder: string | undefined;
  t: Translate;
  /** The host's clock (epoch ms), for the time left until a retry; `Date.now()` if not given. */
  now?: number;
  /** A Stop of the session is under way (`ChatActionRunner.stopping`). */
  stopping?: boolean;
  /**
   * A reply to a permission request, or the answer to a form, is on its way
   * (`PermissionBroker.replying`, `FormBroker.replying`).
   */
  replying?: (requestID: string) => boolean;
  /**
   * The held edits of review mode "per change" (#358): which pending requests are held, and what
   * the data-loss guard and the hold note know of their files. Without it no request is held.
   */
  held?: HeldView;
  /** The approval mode that counts for a session (`ApprovalModes.mode`); none: no picker. */
  approval?: (sessionID: string) => ViewApprovalMode;
  /** The review mode of a session (`ReviewModes.mode`); none: no picker (SPEC-CHG-11). */
  review?: (sessionID: string) => ViewReviewMode;
  /**
   * The warning of saved edit approvals of a session in review mode "per change" (`SavedEdits.view`,
   * SPEC-PERM-06, #360); none, or undefined for a session: no warning.
   */
  savedEdits?: (sessionID: string) => ViewSavedEdits | undefined;
  /**
   * The model lists of the pickers (`PickerCatalog.state`); none: no pickers (SPEC-CFG-07). The
   * agents are no part of the session view: `viewAgents`, sent beside it (#188).
   */
  pickers?: {
    models: readonly PickModel[];
    /** The agents with their configured models: the header's model before the first answer. */
    agents?: readonly PickAgent[];
  };
  /**
   * How many session grants (patterns) one session has (`SessionGrants.count`); the view adds up
   * the session and its subagent sessions. None: no button (SPEC-PERM-09, #177).
   */
  grants?: (sessionID: string) => number;
  /**
   * The latest todo list the chat editor read back from older pages than its history (#392,
   * `findTodo`): the line shows it while the loaded messages have none.
   */
  foundTodo?: TodoList;
  /** When the chat editor opened (epoch ms): a todo list written since is announced (`live`). */
  todoSince?: number;
}

/** The tokens of the store as the webview gets them: `cache` flattened. */
export const viewTokens = (tokens: Tokens): ViewTokens => ({
  input: tokens.input,
  output: tokens.output,
  reasoning: tokens.reasoning,
  cacheRead: tokens.cache.read,
  cacheWrite: tokens.cache.write,
});

/** All token kinds together; what the context window holds of an answer step. */
export const tokenTotal = (tokens: ViewTokens | Tokens): number =>
  'cache' in tokens
    ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
    : tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;

/**
 * What the session and its subagents used (SPEC-CHAT-14, FR-CHAT-08): the totals as OpenCode
 * reports them, not re-summed from messages, of the session plus every subagent session below it
 * (`treeUsage`), with the split into the session's own part and the subagents' part where it has
 * subagents; and the context fill, the session's own (decision 6 of #17): the tokens of its latest
 * answer step that has any, over the context window of that step's model. A compaction newer than
 * that step (#192) replaces it: the fill is the summary it left, not the whole old context the
 * step held, until the next answer says more; a summary of unknown size (no tokens) shows no fill
 * rather than the old one. Undefined while there is nothing to show: no tokens, no cost, no fill
 * in the whole tree.
 */
export function viewUsage(source: ViewSource, sessionID: string): ViewUsage | undefined {
  const tree = treeUsage(source, sessionID);
  const { tokens, cost } = tree.total;
  const messages = source.messages(sessionID);
  const last = messages.findLast(
    (message) =>
      message.kind === 'assistant' &&
      message.tokens !== undefined &&
      tokenTotal(message.tokens) > 0,
  );
  const step = last?.kind === 'assistant' ? last : undefined;
  // The newest compaction that ended well: seen live (the store) or in the history it loaded.
  const recorded = messages.findLast((message) => compactedOf(message) !== undefined);
  const history = recorded ? compactedOf(recorded) : undefined;
  const live = source.compactedContext?.(sessionID);
  const compaction = live && (!history || live.at > history.at) ? live : history;
  const compacted = compaction !== undefined && (!step || compaction.at > step.time.created);
  const used = compacted ? compaction.used : step?.tokens ? tokenTotal(step.tokens) : 0;
  if (tokenTotal(tokens) === 0 && cost <= 0 && used === 0) return undefined;
  const usage: ViewUsage = { tokens, cost };
  // The split only where there are subagents: with 0 the tooltip has no "Subagents" line.
  if (tree.subagents.count > 0) usage.split = { own: tree.own, subagents: tree.subagents };
  if (used > 0) {
    const model = compacted ? compaction.model : step?.model;
    const limit = model ? source.modelLimit?.(model) : undefined;
    usage.context = limit === undefined ? { used } : { used, limit };
  }
  return usage;
}

/**
 * The list of the agent picker as the webview gets it (SPEC-CFG-07, #188): copies of the catalog's
 * agents (name, description where there is one), and how many more there are, from 1. 0 agents is an
 * empty list, the empty picker.
 */
export function viewAgents(agents: readonly PickAgent[], more: number): ViewAgentList {
  const view: ViewAgentList = {
    list: agents.map((one) =>
      one.description === undefined
        ? { name: one.name }
        : { name: one.name, description: one.description },
    ),
  };
  if (more > 0) view.more = more;
  return view;
}

/**
 * The header of a subagent's chat editor (SPEC-SUB-06, FR-SUB-03, #299), from the store: the
 * subagent's name (its agent, else its title, else its ID), and the chain of names from the main
 * session to its parent. A parent the store does not hold is `deleted`. Ancestors are read up from
 * the parent through `parentID`, each once (a loop ends it); more than `PARENT_CHAIN_NAMES` keep the
 * first and the last ones, with `more` for the left-out. Every name is cut to `PARENT_NAME_LENGTH`:
 * a title can be any length. None for a session without a `parentID`.
 */
export function viewParent(
  source: Pick<ViewSource, 'session'>,
  sessionID: string,
  t: Translate,
): ViewParent | undefined {
  const record = source.session(sessionID);
  if (record?.parentID === undefined) return undefined;
  const nameOf = (title: string | undefined) =>
    cutText(title?.trim() || t('Untitled session'), PARENT_NAME_LENGTH);
  const agent = cutText(record.agent || record.title?.trim() || sessionID, PARENT_NAME_LENGTH);
  // From the parent up to the main session.
  const up: string[] = [];
  const seen = new Set([sessionID]);
  let current: string | undefined = record.parentID;
  let deleted = false;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const ancestor = source.session(current);
    if (!ancestor) {
      deleted = up.length === 0;
      break;
    }
    up.push(nameOf(ancestor.title));
    current = ancestor.parentID;
  }
  if (deleted) return { agent, chain: [], deleted: true };
  const names = up.reverse();
  if (names.length <= PARENT_CHAIN_NAMES) return { agent, chain: names };
  return {
    agent,
    chain: [names[0] ?? '', ...names.slice(names.length - (PARENT_CHAIN_NAMES - 1))],
    more: true,
  };
}

export function viewSession(source: ViewSource, input: SessionInput): ViewSession {
  const { sessionID, t } = input;
  const record = source.session(sessionID);
  const status = record ? source.displayStatus(sessionID) : 'idle';
  const view: ViewSession = {
    id: sessionID,
    // An empty title (a rename to nothing) is none, as in the Sessions view.
    title: record?.title?.trim() ? record.title : t('Untitled session'),
    status,
    statusText: statusLabel(status, t),
    icon: statusIcon(status).icon,
    presence: input.deleted ? 'deleted' : record ? 'known' : 'loading',
  };
  if (input.folder !== undefined) view.folder = input.folder;
  if (record && !input.deleted) {
    // The header's "model · agent" (SPEC-CHAT-02, SPEC-CFG-07): the session's selection, else what
    // its latest answer used, else the model its agent has in the config.
    const choice = sessionChoice(source, sessionID, input.pickers?.agents);
    const model = choice.model?.id;
    const agent = choice.agent;
    if (model) view.model = model;
    if (agent) view.agent = agent;
    // The model as it reads (its catalog name, its variant unless `default`); the ID where that is
    // all there is.
    const label = modelLabel(choice.model, input.pickers?.models ?? []);
    if (label !== undefined && label !== model) view.modelLabel = label;
    const provider = providerLabel(choice.model, input.pickers?.models ?? []);
    if (provider !== undefined) view.provider = provider;
    // The agent picker (SPEC-CFG-07): a known root session of a host with the pickers. The list is
    // not here (#188): `viewAgents`, sent once per chat editor. None for a subagent's session,
    // whose model and agent its parent chose.
    if (input.pickers && record.parentID === undefined) view.agentPicker = true;
    // SPEC-SUB-06: a subagent's chat shows whose it is, and its input is locked while it works.
    const parent = viewParent(source, sessionID, t);
    if (parent) view.parent = parent;
    // SPEC-CHAT-05, -07: Send waits for the session itself only; Stop is offered while anything
    // of the tree works.
    const busy = source.serverStatus(sessionID) !== 'idle';
    const below = source.descendants(sessionID);
    const running = runningAgents(source, sessionID, below);
    if (busy) view.busy = true;
    if (running.total > 0) {
      // The count and the rows of the "N agents" pill and its list (issue 301).
      view.subagents = running.total;
      view.runningAgents = { rows: running.rows };
      if (running.total > running.rows.length)
        view.runningAgents.more = running.total - running.rows.length;
      if (running.waiting > 0) view.runningAgents.waiting = running.waiting;
    }
    // SPEC-INST-07: Continue for a main session only; its subagents go on from its new turn.
    if (status === 'interrupted' && record.parentID === undefined) view.continuable = true;
    // Passed on as it is, also while the tree is idle for a moment (a cancelled subagent's result
    // starts a parent turn during the watch): "Stopping..." is said once. The Stop of the
    // toolbar stays while it holds (issue 219).
    if (input.stopping) view.stopping = true;
    if (source.compacting?.(sessionID)) view.compacting = true;
    else {
      const compaction = source.compactionOf?.(sessionID);
      if (compaction !== undefined) view.compaction = compaction;
    }
    const retry = source.retryOf(sessionID);
    if (retry) {
      const now = input.now ?? Date.now();
      view.retry = { attempt: retry.attempt, remainingMs: Math.max(0, retry.at - now) };
    }
    const pending = viewPending(source, sessionID, input.replying, input.held);
    if (pending.length > 0) view.pending = pending;
    // SPEC-CHAT-05, -07: the queued and held messages.
    Object.assign(view, viewQueue(source, sessionID, input.stopping === true));
    // SPEC-CHG-07: a staged revert, also one of another client or from before a reload.
    if (record.revert) view.revert = { messageID: record.revert.messageID };
    // SPEC-PERM-01, -04: the picker, and the badge while unattended.
    if (input.approval) view.approval = input.approval(sessionID);
    // SPEC-CHG-11: the review mode picker.
    if (input.review) view.review = input.review(sessionID);
    // SPEC-PERM-06 (#360): saved approvals that let edits past the review cards.
    const savedEdits = input.savedEdits?.(sessionID);
    if (savedEdits) view.savedEdits = savedEdits;
    // SPEC-CHAT-14: the usage indicator of the input toolbar.
    const usage = viewUsage(source, sessionID);
    if (usage) view.usage = usage;
    // SPEC-PERM-09 (#177): the grants of the session and of its subagents, as the list counts them.
    const grants = input.grants;
    if (grants) {
      const count = below.reduce(
        (sum, descendant) => sum + grants(descendant.id),
        grants(sessionID),
      );
      if (count > 0) view.grants = count;
    }
    // SPEC-CHAT-13 (#392): the latest todo list, before a staged revert.
    const todo = sessionTodo(source.messages(sessionID), record.revert?.messageID, input.foundTodo);
    if (todo) view.todo = viewTodo(todo, input.todoSince);
  }
  return view;
}

/**
 * The connection state for the header; the texts and Retry as in the Status Bar (SPEC-API-04).
 * `noProvider`: the provider check found none (SPEC-CFG-09), a hint that never blocks Send.
 */
export function viewConnection(
  status: ConnectionStatus,
  t: Translate,
  noProvider = false,
): ViewConnection {
  let view: ViewConnection = { state: 'connected', text: '', retry: false };
  if (status.state !== 'connected') {
    const bar = statusBarView(status, t);
    view = {
      state: status.reason?.kind === 'untrusted' ? 'restricted' : status.state,
      text: bar.label,
      retry: bar.commands.includes(COMMANDS.retry),
    };
  }
  if (noProvider) view.noProvider = true;
  return view;
}

function viewPart(
  part: Part,
  messageID: string,
  t: Translate,
  children?: SubagentSource,
  directory?: string,
): ViewPart {
  switch (part.kind) {
    case 'text':
    case 'reasoning': {
      const view: ViewPart = { kind: part.kind, text: part.text, state: part.state };
      if (part.gap) view.gap = true;
      // "Thought for N s" (SPEC-CHAT-04): from the start to the end of the reasoning; the same
      // for the duration of an answer text (SPEC-CHAT-15).
      const { created, completed } = part.time ?? {};
      if (part.state !== 'streaming' && created !== undefined && completed !== undefined) {
        view.duration = Math.max(0, completed - created);
      }
      // FR-CHAT-23: the clock time of the step; 0 or none is unknown.
      if (created !== undefined && created > 0) view.at = created;
      return view;
    }
    case 'tool':
      return viewTool(part, t, children, messageID, directory);
    case 'unknown':
      return { kind: 'unknown', type: part.type, json: displayJson(part.raw) };
  }
}

/** The latest time any part of the message started, ran or ended; none if no part has one. */
function lastPartTime(message: AssistantMessage): number | undefined {
  let latest: number | undefined;
  const see = (at: number | undefined) => {
    if (at !== undefined && at > 0 && (latest === undefined || at > latest)) latest = at;
  };
  for (const part of message.parts) {
    if (part.kind === 'unknown') continue;
    see(part.time?.created);
    see(part.time?.completed);
    if (part.kind === 'tool') see(part.time.ran);
  }
  return latest;
}

/**
 * What a step used and took (SPEC-CHAT-15): its model, its start and, once it ended, its first
 * output, its end, its tokens and its cost. Undefined when it knows none of them. What changes
 * while the step streams (its first token) is held back, so that it costs no patch of its own.
 */
function viewStep(message: AssistantMessage): ViewStep | undefined {
  const step: ViewStep = {};
  if (message.model?.id) {
    step.model = message.model.id;
    // The provider too (#191): the same model ID under two providers is two models.
    if (message.model.providerID) step.provider = message.model.providerID;
  }
  if (message.time.created > 0) step.created = message.time.created;
  if (message.complete) {
    if (message.time.firstToken !== undefined) step.firstToken = message.time.firstToken;
    if (message.time.completed !== undefined) step.completed = message.time.completed;
  } else if (message.incomplete) {
    // The instance ended first (SPEC-API-09): no end was saved, so the answer ends with its last
    // part, else with the step's start (issue 203): its time is always the last of the answer.
    const ended =
      lastPartTime(message) ?? (message.time.created > 0 ? message.time.created : undefined);
    if (ended !== undefined) step.completed = ended;
  }
  if (message.tokens) step.tokens = viewTokens(message.tokens);
  if (message.cost !== undefined) step.cost = message.cost;
  return Object.keys(step).length > 0 ? step : undefined;
}

/**
 * A message as the history shows it: user and assistant messages; undefined for other durable
 * records (the end of a turn, compaction, shell), which come with the next sub-issues. `relative`
 * labels the `file:` paths of a user message's chips (SPEC-CHAT-09, #195); without it a path is
 * shown as it is.
 */
export function viewMessage(
  message: Message,
  t: Translate,
  children?: SubagentSource,
  directory?: string,
  relative: (path: string) => string = (path) => path,
): ViewMessage | undefined {
  if (message.kind === 'user') {
    const user: ViewMessage = { id: message.id, role: 'user', text: message.text };
    // FR-CTX-05: the chips it went with, display only; none for a message without files and agents.
    const context = historyChips(message.files, message.agents, relative);
    if (context.length > 0) user.context = context;
    // FR-CHAT-23: when it was sent; 0 is unknown.
    if (message.time.created > 0) user.at = message.time.created;
    return user;
  }
  // SPEC-CFG-04 (F3): an update of the client instructions is one quiet line, never its text.
  if (isInstructionsNotice(message)) {
    return { id: message.id, role: 'notice', notice: 'instructions' };
  }
  if (message.kind !== 'assistant') return undefined;
  const view: ViewMessage = {
    id: message.id,
    role: 'assistant',
    parts: message.parts.map((part) => viewPart(part, message.id, t, children, directory)),
  };
  // SPEC-SUB-02 (issue 318): one text budget for the prompts and results of all its subagent blocks.
  limitSubagentText(
    (view.parts ?? []).flatMap((part) =>
      part.kind === 'tool' && part.subagentBlock ? [part] : [],
    ),
  );
  const step = viewStep(message);
  if (step) view.step = step;
  // An incomplete message streams no more (SPEC-API-09): no busy state, Thinking collapses.
  if (message.incomplete) view.incomplete = true;
  else if (!message.complete && !message.ended) view.streaming = true;
  if (message.files && message.files.length > 0) view.files = [...message.files];
  // A stopped step is no error: it ends with "Cancelled" (SPEC-CHAT-07).
  if (message.error?.type === ABORTED) view.cancelled = true;
  else if (message.error) {
    view.error = viewError(message.error, message.overflow === true, t, hasContent(message));
  }
  return view;
}

/** The messages the history shows, oldest first. */
export function viewMessages(
  messages: readonly Message[],
  t: Translate,
  children?: SubagentSource,
  directory?: string,
  relative?: (path: string) => string,
): ViewMessage[] {
  return messages
    .map((message) => viewMessage(message, t, children, directory, relative))
    .filter((view): view is ViewMessage => view !== undefined);
}

/**
 * Whether an assistant message shows anything yet (its first token has arrived): a tool call, or
 * text, also reasoning. An empty text or reasoning part that has only started is nothing.
 */
export function hasContent(message: ViewMessage | Message): boolean {
  const parts: readonly (ViewPart | Part)[] = 'parts' in message ? (message.parts ?? []) : [];
  return parts.some((part) => part.kind === 'tool' || part.kind === 'unknown' || part.text !== '');
}

/** The paging state of the history (SPEC-API-10). */
export function viewHistory(older: boolean, loadingOlder: boolean): ViewHistory {
  return { older, loadingOlder: older && loadingOlder };
}

export interface ViewState {
  session: ViewSession;
  connection: ViewConnection;
  history: ViewHistory;
  messages: ViewMessage[];
  /**
   * The slash commands (SPEC-CHAT-08); none without them. The same array until the list changes:
   * a patch compares it by identity, as it can be long.
   */
  commands?: ViewSlashCommand[];
  /**
   * The agents of the agent picker (#188); none while the session has no `agentPicker`. The same
   * object until the agents change: a patch compares it by identity, as it can be long.
   */
  agents?: ViewAgentList;
}

/** The messages of the store for a patch, with what tells which changed. */
export interface PatchSource {
  messages: readonly Message[];
  /**
   * The version of a message in the store (`SessionStore.messageVersion`); with what the turn's
   * changes are at for the message that ends a turn (#228).
   */
  version(messageID: string): number | string;
  /** The message as the webview shows it. */
  view(message: Message): ViewMessage | undefined;
}

/**
 * What the webview was last sent, to make the next `patch` out of the difference. Only messages
 * whose version changed since then are built and compared, by their JSON: a flush costs the
 * changed messages, not the whole session (SPEC-API-10).
 */
export class PatchTracker {
  private session = '';
  private connection = '';
  private history = '';
  private commands: ViewSlashCommand[] | undefined;
  private agents: ViewAgentList | undefined;
  private order: string[] = [];
  private readonly sent = new Map<string, string>();
  /** The store version of each message when it was last compared. */
  private readonly versions = new Map<string, number | string>();
  /** Assistant messages whose first token was sent. */
  private readonly started = new Set<string>();

  /** The webview got everything (`init`); `version` gives the store versions it was built from. */
  reset(state: ViewState, version?: (messageID: string) => number | string): void {
    this.session = JSON.stringify(state.session);
    this.connection = JSON.stringify(state.connection);
    this.history = JSON.stringify(state.history);
    this.commands = state.commands;
    this.agents = state.agents;
    this.order = state.messages.map((message) => message.id);
    this.sent.clear();
    this.versions.clear();
    this.started.clear();
    for (const message of state.messages) {
      this.sent.set(message.id, JSON.stringify(message));
      if (version) this.versions.set(message.id, version(message.id));
      if (hasContent(message)) this.started.add(message.id);
    }
  }

  /**
   * Whether the store has the first token of a step the webview has not seen: SPEC-API-10 sends
   * that at once instead of after up to 50 ms. Reads only the messages still streaming at the end,
   * so it is cheap enough for every store change.
   */
  hasFirstToken(messages: readonly Message[]): boolean {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.kind !== 'assistant') continue;
      if (message.complete) break;
      if (hasContent(message) && !this.started.has(message.id)) return true;
    }
    return false;
  }

  /** The patch from what was sent to the store's state, undefined if nothing changed; then it counts as sent. */
  patch(
    head: Omit<ViewState, 'messages'>,
    source: PatchSource | ViewMessage[],
  ): PatchMessage | undefined {
    const patch: PatchMessage = { type: 'patch', protocol: PROTOCOL };
    let changed = false;
    const session = JSON.stringify(head.session);
    if (session !== this.session) {
      this.session = session;
      patch.session = head.session;
      changed = true;
    }
    const connection = JSON.stringify(head.connection);
    if (connection !== this.connection) {
      this.connection = connection;
      patch.connection = head.connection;
      changed = true;
    }
    const history = JSON.stringify(head.history);
    if (history !== this.history) {
      this.history = history;
      patch.history = head.history;
      changed = true;
    }
    // SPEC-CHAT-08: by identity; the host makes a new list only when it changed.
    if (head.commands !== undefined && head.commands !== this.commands) {
      this.commands = head.commands;
      patch.commands = head.commands;
      changed = true;
    }
    // #188: by identity too. While the session has no picker (loading, deleted, a subagent's) the
    // webview needs none, and the next one is sent when it has it.
    if (head.agents === undefined) this.agents = undefined;
    else if (head.agents !== this.agents) {
      this.agents = head.agents;
      patch.agents = head.agents;
      changed = true;
    }
    const messages: ViewMessage[] = [];
    const order: string[] = [];
    const compare = (view: ViewMessage) => {
      const json = JSON.stringify(view);
      if (this.sent.get(view.id) !== json) {
        this.sent.set(view.id, json);
        messages.push(view);
      }
      if (hasContent(view)) this.started.add(view.id);
    };
    if (Array.isArray(source)) {
      for (const view of source) {
        order.push(view.id);
        compare(view);
      }
    } else {
      for (const message of source.messages) {
        if (message.kind === 'other' && !isInstructionsNotice(message)) continue;
        order.push(message.id);
        const version = source.version(message.id);
        if (this.versions.get(message.id) === version && this.sent.has(message.id)) continue;
        this.versions.set(message.id, version);
        const view = source.view(message);
        if (view) compare(view);
      }
    }
    const ids = new Set(order);
    for (const id of [...this.sent.keys()]) {
      if (ids.has(id)) continue;
      this.sent.delete(id);
      this.versions.delete(id);
      this.started.delete(id);
    }
    if (messages.length > 0) {
      patch.messages = messages;
      changed = true;
    }
    if (order.length !== this.order.length || order.some((id, i) => id !== this.order[i])) {
      this.order = order;
      patch.order = order;
      changed = true;
    }
    return changed ? patch : undefined;
  }
}
