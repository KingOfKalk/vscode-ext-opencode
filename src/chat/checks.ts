// The untrusted sender (overview Â§3.4): the webview renders model output, so the host checks every
// message it gets from a chat editor before it acts on it.
// 1. Shape: a known `type` with fields of the right types and sizes; anything else is dropped.
//    Only the known fields are copied, nothing else of the message is passed on.
// 2. Session: a session ID must be the one of the chat editor that sent it, and exist in the store
//    (except for the actions that do not need it, `needsSession`: Retry, Close and the actions on
//    the rendered history).
// 3. Command: only the commands of the webview's buttons (`WEBVIEW_ACTIONS`), each with exactly
//    the argument its action takes (`arg`), of the right type and size; a message to retry must
//    be one of the session's in the store; a permission request to answer must be pending in the
//    session tree of the chat editor (the broker checks it again, permissions/broker.ts); of the
//    requests of a card ("Allow all", #98) at least one, the broker answers those that are, and
//    the confirmation that the card does not list all its commands with "Allow all" only (#135); an
//    approval mode (SPEC-PERM-04) only `asConfigured` or `unattended`, and only with the picker; a
//    review mode (SPEC-CHG-11) only `perChange`, `perTask` or `none`, and only with its picker; an
//    agent (SPEC-CFG-07) a name of at most `MAX_AGENT_NAME_LENGTH` characters, only with the agent
//    picker's action, and a model a provider ID and a model ID of at most `MAX_MODEL_ID_LENGTH`
//    characters each, only with the model list's action (the host checks both against the lists the
//    pickers offer; a `modelsQuery` is for the chat editor's session, with a number and, if it has
//    one, a `filter` string of at most `MAX_MODEL_FILTER_LENGTH` characters); a
//    form to answer or dismiss (SPEC-PERM-05) must be pending in the session tree, an answer is a
//    record of at most `MAX_FORM_FIELDS` keys with strings, finite numbers, booleans or lists of
//    strings, at most `MAX_ANSWER_LENGTH` characters in all (the form broker checks the keys and
//    types against the form, permissions/forms.ts); a message to edit or remove must be queued in
//    the chat editor's session (SPEC-CHAT-05); the row of the running subagents' list (issue 301)
//    names its subagent by session ID (`child`), which must be a descendant of the chat editor's
//    session in the host's own store (`hasDescendant`), else nothing opens.
// A message to send (SPEC-CHAT-05) is not empty and at most `MAX_PROMPT_LENGTH` long, its choice for
// held messages `send` or `remove` (SPEC-CHAT-07); its text is passed to OpenCode as it is and never
// logged; so are a form's answer and a dismiss reason. Its context items (SPEC-CHAT-09) are at most
// `MAX_CONTEXT_ITEMS`, each a context item, or the send is dropped; what they name is checked again
// before it is sent (chat/context.ts), also when it is queued.
// 4. Link: only http and https URLs open (SPEC-CHAT-11). A file link (`openFile` with `path`) and
//    the candidates of a message (`resolvePaths`: 1 to `MAX_PATH_CANDIDATES` of at most
//    `MAX_PATH_LENGTH` characters, for a message of the chat editor's session) are only checked for
//    their shape here: whether a path names a file in a workspace folder, the host decides itself,
//    for each batch and again on every click (chat/files.ts, SPEC-CHAT-12).
// 5. Mention: a query (`mentionQuery`) is at most `MAX_MENTION_QUERY_LENGTH` characters with a
//    rising number, a pick (`mentionPick`) names an entry of an answer by its key, for the chat
//    editor's session (SPEC-CHAT-09, #169). What a query finds and what a pick adds, the host decides
//    from what it offered itself (chat/mentions.ts); a pick never names a path.
// 6. Diff: a query (`diffQuery`, SPEC-CHG-03) names a turn and a path that the review manager lists
//    for the chat editor's session (`hasChange`), with a rising number; the host reads the patch
//    from what OpenCode sent it, never from the path (review/manager.ts). A query of the chat
//    editor's session that names no listed change (`unknown-change`: a path the turn's read no
//    longer lists, a turn ID past 256 or a path past 4,096 characters) comes back with the query,
//    so that the host answers it `gone` and its row does not wait for good (#249); a turn or a
//    path past `MAX_DIFF_QUERY_FIELD` characters is no query at all.
//    A query with a `call` (#234: the diff of a file of an `edit` or `patch` call) names a message,
//    a call and an index; the host looks them up in its store for the chat editor's session and
//    answers `gone` for one it does not have; it never reads `turn` or `path` of such a query.
//    Open diff (`change`) and Open all (`turn`, SPEC-CHG-04, #232) go with their actions only: a
//    change the review manager lists (`hasChange`), a turn of an answer the chat editor shows
//    (`hasTurn`); any other is dropped (`unknown-change`), nothing opens. A task result's row, its
//    Open all, Accept all and Discard all (#235) add the task's last user turn (`to`): the host
//    takes it only for a task its summary recorded, and only a path that task lists.
//    A task row with subagents (#303) adds `task`: any source of the task that lists the path; a
//    diff query adds `source`, the subagent whose own change it shows, and Open of a subagent's
//    line names the task and the subagent (`hasSubagent`): only a source the summary took.
// 7. Panel: a `changesQuery` (SPEC-CHG-02 per session, #254) is for the chat editor's session, with a
//    rising number, at most `MAX_QUERY_GROUPS` groups of a turn ID, a flag and a page of 0 to
//    `MAX_GROUP_PAGE`. The host builds the panel from the turns of its own history only; a turn of
//    the query it does not list is ignored, never read.
// The caller logs a dropped message at debug level with its type and reason, never its content.
// No VS Code API here: the unit tests drive it with plain objects.
import { isRecord } from '../api/json';
import { contextItemsOf, isContextSeq, sentContextItems } from './contextItems';
import {
  type ChangesGroupQuery,
  type CommandMessage,
  type DiffQueryMessage,
  type HeldFileRef,
  type ToolDiffCall,
  type FormValue,
  MAX_ANSWER_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_BLOCK_LENGTH,
  MAX_FEEDBACK_LENGTH,
  MAX_FORM_FIELDS,
  MAX_FORM_OPTIONS,
  MAX_GROUP_PAGE,
  MAX_MENTION_KEY_LENGTH,
  MAX_MENTION_QUERY_LENGTH,
  MAX_MODEL_FILTER_LENGTH,
  MAX_MODEL_ID_LENGTH,
  MAX_PROMPT_LENGTH,
  MAX_QUERY_GROUPS,
  type ModelKey,
  MAX_STEP,
  MAX_TEXT_LENGTH,
  type SavedState,
  type ScrollAnchor,
  WEBVIEW_ACTIONS,
  type WebviewAction,
  type WebviewMessage,
} from './protocol';
import { MAX_PATH_CANDIDATES, MAX_PATH_LENGTH } from './paths';

/** Longer IDs are no OpenCode IDs. */
const MAX_ID_LENGTH = 256;
/** Longer URLs are not opened. */
const MAX_URL_LENGTH = 8192;
/** The allowed commands and their actions. */
const ALLOWED_COMMANDS: ReadonlyMap<string, WebviewAction> = new Map(
  Object.values(WEBVIEW_ACTIONS).map((action) => [action.command, action]),
);
const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

/** The action of an allowed command, or undefined. */
export function actionOf(command: string): WebviewAction | undefined {
  return ALLOWED_COMMANDS.get(command);
}

export type DropReason =
  | 'shape'
  | 'wrong-session'
  | 'unknown-session'
  | 'unknown-message'
  | 'unknown-request'
  | 'unknown-item'
  | 'unknown-change'
  | 'command-not-allowed'
  | 'argument-not-allowed'
  | 'scheme-not-allowed';

export type Checked =
  | { ok: true; message: WebviewMessage }
  | { ok: false; reason: DropReason; query?: DiffQueryMessage };

/**
 * The longest turn or path a `diffQuery` may name to be answered at all (#249): one past the
 * limit of an ID (256) or a path (`MAX_PATH_LENGTH`) is answered `gone`, one past this is dropped.
 */
export const MAX_DIFF_QUERY_FIELD = 65_536;

const isQueryField = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_DIFF_QUERY_FIELD;

/** The call of a `diffQuery` (#234): a message and a call ID, and the index of a file, from 0. */
function toolDiffCallOf(value: unknown): ToolDiffCall | undefined {
  if (!isRecord(value)) return undefined;
  const { messageID, callID, index } = value;
  return isId(messageID) &&
    isId(callID) &&
    typeof index === 'number' &&
    Number.isSafeInteger(index) &&
    index >= 0
    ? { messageID, callID, index }
    : undefined;
}

/**
 * A file of a held edit (#358): a request ID and a file index, nothing else of it is passed on.
 * The index is below `MAX_HELD_INDEX`: a call has no more files the host would list or watch.
 */
export function heldFileRefOf(value: unknown): HeldFileRef | undefined {
  if (!isRecord(value)) return undefined;
  const { request, index } = value;
  return isId(request) &&
    typeof index === 'number' &&
    Number.isSafeInteger(index) &&
    index >= 0 &&
    index < MAX_HELD_INDEX
    ? { request, index }
    : undefined;
}

/** A file index of a held edit is below this (the files a host lists or watches, and more). */
export const MAX_HELD_INDEX = 100_000;

/** The files an overwrite confirmation names at most: those the guard reads (`MAX_TRACKED_FILES`). */
export const MAX_OVERWRITE_FILES = 1000;

/**
 * The files an Accept's overwrite confirmation names (#358): ascending, distinct file indexes below
 * `MAX_OVERWRITE_FILES`, at least one; undefined for anything else.
 */
export function overwriteOf(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OVERWRITE_FILES) {
    return undefined;
  }
  const indexes: number[] = [];
  for (const index of value as unknown[]) {
    if (typeof index !== 'number' || !Number.isSafeInteger(index)) return undefined;
    if (index <= (indexes.at(-1) ?? -1) || index >= MAX_OVERWRITE_FILES) return undefined;
    indexes.push(index);
  }
  return indexes;
}

/** What the checks need to know about the chat editor that sent the message. */
export interface SenderContext {
  /** The session of the chat editor. */
  sessionID: string;
  /** Whether the store has the session. */
  exists(sessionID: string): boolean;
  /** Whether the store has the message in the session's history. */
  hasMessage?(sessionID: string, messageID: string): boolean;
  /**
   * Whether the permission request is pending in the session tree of the chat editor (the session
   * and its subagents, SPEC-SUB-03).
   */
  hasRequest?(sessionID: string, requestID: string): boolean;
  /** Whether the form is pending in the session tree of the chat editor (SPEC-PERM-05). */
  hasForm?(sessionID: string, formID: string): boolean;
  /** Whether the message is queued in the chat editor's session (SPEC-CHAT-05). */
  hasQueued?(sessionID: string, inboxID: string): boolean;
  /**
   * Whether the session's own history has a `subagent` call with this part ID in this message
   * (the Open of a subagent block, SPEC-SUB-02, issue 300).
   */
  hasSubagentCall?(sessionID: string, messageID: string, partID: string): boolean;
  /**
   * Whether the session is a descendant, at any depth, of the chat editor's session in the store
   * (the row of the running subagents' list, issue 301).
   */
  hasDescendant?(sessionID: string, childID: string): boolean;
  /**
   * Whether the review manager lists this change: the path in the changes of the session's turn
   * (SPEC-CHG-02, the rule of #16 for every webview message).
   */
  hasChange?(
    sessionID: string,
    turn: string,
    path: string,
    to?: string,
    /**
     * A task row (#303): `task`, any source of the task that has the path; `source`, the subagent
     * whose own change it is (a source of the task in the host's store).
     */
    row?: { task?: true; source?: string },
  ): boolean;
  /** Whether the turn is one of an answer the chat editor shows (Open all, SPEC-CHG-04). */
  hasTurn?(sessionID: string, turn: string, to?: string): boolean;
  /** Whether `child` is a subagent whose changes the task took (#303: Open of its line). */
  hasSubagent?(sessionID: string, turn: string, to: string | undefined, child: string): boolean;
}

/** A plausible ID of OpenCode (a message, a request, an inbox item): a string, not empty, not huge. */
export const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;

/** The requests of a step or a card: 1 to `MAX_STEP` IDs. */
const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= MAX_STEP && value.every(isId);

/**
 * The characters of an OpenCode session ID (`ses_` and letters and digits in 2.4.1–2.4.3, pinned by
 * the contract test `baseline` "creates, gets, lists, ... sessions"): anything else is no session.
 */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,256}$/;

const isSessionID = (value: unknown): value is string =>
  typeof value === 'string' && SESSION_ID.test(value);

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_TEXT_LENGTH;

/** A provider or model ID (SPEC-CFG-07): 1 to `MAX_MODEL_ID_LENGTH` characters. */
const isModelID = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_MODEL_ID_LENGTH;

/** A model a switch names (SPEC-CFG-07, #204), a copy of its two IDs; undefined if none. */
function modelKeyOf(value: unknown): ModelKey | undefined {
  if (!isRecord(value)) return undefined;
  const { providerID, id } = value;
  return isModelID(providerID) && isModelID(id) ? { providerID, id } : undefined;
}

/** The number of a mention query or answer (SPEC-CHAT-09): a safe integer from 0. */
const isMentionSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The key of a mention entry: what the host made it (`MentionSession`), `0-9` and `a-z`. */
const MENTION_KEY = new RegExp(`^[0-9a-z]{1,${String(MAX_MENTION_KEY_LENGTH)}}$`);

/** A candidate of a file link (SPEC-CHAT-12): 1 to `MAX_PATH_LENGTH` characters. */
const isPath = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_LENGTH;

/**
 * The answer of a form (SPEC-PERM-05): a record of at most `MAX_FORM_FIELDS` keys (1 to 256
 * characters each), every value a string, a finite number, a boolean or a list of at most
 * `MAX_FORM_OPTIONS` + 1 strings (the choices and an own answer), at most `MAX_ANSWER_LENGTH`
 * characters in all. A copy without a prototype's keys, or undefined.
 */
export function parseAnswer(value: unknown): Record<string, FormValue> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MAX_FORM_FIELDS) return undefined;
  let length = 0;
  const copy: [string, FormValue][] = [];
  for (const [key, item] of entries) {
    if (!isId(key)) return undefined;
    if (typeof item === 'string') length += item.length;
    else if (Array.isArray(item)) {
      if (item.length > MAX_FORM_OPTIONS + 1) return undefined;
      for (const one of item as unknown[]) {
        if (typeof one !== 'string') return undefined;
        length += one.length;
      }
    } else if (!(
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item))
    )) {
      return undefined;
    }
    if (length > MAX_ANSWER_LENGTH) return undefined;
    copy.push([key, Array.isArray(item) ? [...(item as string[])] : item]);
  }
  // `fromEntries` defines own properties: a key `__proto__` sets no prototype.
  return Object.fromEntries(copy);
}

function scrollAnchor(value: unknown): ScrollAnchor | undefined | false {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !isId(value.messageID)) return false;
  const { offset } = value;
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return false;
  return { messageID: value.messageID, offset };
}

/** The saved state of a chat editor, as the webview sends it or the serializer gets it back. */
export function parseSavedState(value: unknown): SavedState | undefined {
  if (!isRecord(value)) return undefined;
  const { protocol, sessionID, draft, contextItems } = value;
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) return undefined;
  if (!isSessionID(sessionID) || !isText(draft)) return undefined;
  // The chips (SPEC-CHAT-09): a list; an item that is none is dropped on its own, as the webview
  // does when it restores them (contextItems.ts), and at most MAX_CONTEXT_ITEMS stay.
  if (!Array.isArray(contextItems)) return undefined;
  const anchor = scrollAnchor(value.scrollAnchor);
  if (anchor === false) return undefined;
  // The number of the last add the webview applied (SPEC-CHAT-09): absent, or a safe integer from 0.
  const { contextSeq } = value;
  if (contextSeq !== undefined && !isContextSeq(contextSeq)) return undefined;
  const state: SavedState = {
    protocol,
    sessionID,
    draft,
    contextItems: contextItemsOf(contextItems),
  };
  if (contextSeq !== undefined) state.contextSeq = contextSeq;
  if (anchor) state.scrollAnchor = anchor;
  return state;
}

/** Rule 1: the shape. A copy with the known fields only, or undefined. */
export function parseWebviewMessage(raw: unknown): WebviewMessage | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw.type) {
    case 'ready':
      return { type: 'ready' };
    case 'send': {
      if (
        !isSessionID(raw.sessionID) ||
        typeof raw.text !== 'string' ||
        raw.text.length > MAX_PROMPT_LENGTH ||
        raw.text.trim() === ''
      ) {
        return undefined;
      }
      // The choice for held messages (SPEC-CHAT-07, decision 2.1): `send` or `remove` only.
      const held = raw.held === 'send' || raw.held === 'remove' ? raw.held : undefined;
      if (raw.held !== undefined && held === undefined) return undefined;
      // SPEC-CHAT-09: all of them items, or the send is none. Their shape only: the host sends only
      // items it added to this chat editor itself (chat/contextGrants.ts, in editors.ts).
      const items = sentContextItems(raw.contextItems);
      if (!items) return undefined;
      // SPEC-CHAT-08: OpenCode's command of a clashing name, chosen from the list; nothing else.
      if (raw.slash !== undefined && raw.slash !== 'opencode') return undefined;
      return {
        type: 'send',
        sessionID: raw.sessionID,
        text: raw.text,
        ...(held === undefined ? {} : { held }),
        ...(items.length > 0 ? { contextItems: items } : {}),
        ...(raw.slash === 'opencode' ? { slash: 'opencode' as const } : {}),
      };
    }
    case 'inputFocus':
      return typeof raw.focused === 'boolean'
        ? { type: 'inputFocus', focused: raw.focused }
        : undefined;
    case 'pageFocus':
      return typeof raw.focused === 'boolean'
        ? { type: 'pageFocus', focused: raw.focused }
        : undefined;
    case 'cancel':
      return isSessionID(raw.sessionID) ? { type: 'cancel', sessionID: raw.sessionID } : undefined;
    case 'command': {
      if (
        !isSessionID(raw.sessionID) ||
        typeof raw.command !== 'string' ||
        raw.command.length > 256
      ) {
        return undefined;
      }
      const command: CommandMessage = {
        type: 'command',
        command: raw.command,
        sessionID: raw.sessionID,
      };
      if (raw.text !== undefined) {
        if (!isText(raw.text)) return undefined;
        command.text = raw.text;
      }
      if (raw.block !== undefined) {
        if (typeof raw.block !== 'string' || raw.block.length > MAX_BLOCK_LENGTH) return undefined;
        command.block = raw.block;
      }
      if (raw.message !== undefined) {
        if (!isId(raw.message)) return undefined;
        command.message = raw.message;
      }
      if (raw.request !== undefined) {
        if (!isId(raw.request)) return undefined;
        command.request = raw.request;
      }
      if (raw.feedback !== undefined) {
        if (typeof raw.feedback !== 'string' || raw.feedback.length > MAX_FEEDBACK_LENGTH) {
          return undefined;
        }
        command.feedback = raw.feedback;
      }
      if (raw.requests !== undefined) {
        if (!isIdList(raw.requests)) return undefined;
        command.requests = [...raw.requests];
      }
      if (raw.overwrite !== undefined) {
        const overwrite = overwriteOf(raw.overwrite);
        if (!overwrite) return undefined;
        command.overwrite = overwrite;
      }
      if (raw.held !== undefined) {
        const held = heldFileRefOf(raw.held);
        if (!held) return undefined;
        command.held = held;
      }
      if (raw.unlisted !== undefined) {
        if (raw.unlisted !== true) return undefined;
        command.unlisted = true;
      }
      if (raw.step !== undefined) {
        if (!isIdList(raw.step)) return undefined;
        command.step = [...raw.step];
      }
      if (raw.mode !== undefined) {
        if (raw.mode !== 'asConfigured' && raw.mode !== 'unattended') return undefined;
        command.mode = raw.mode;
      }
      if (raw.reviewMode !== undefined) {
        // SPEC-CHG-11: the three review modes (v0.7.0, #360), nothing else.
        if (
          raw.reviewMode !== 'perChange' &&
          raw.reviewMode !== 'perTask' &&
          raw.reviewMode !== 'none'
        )
          return undefined;
        command.reviewMode = raw.reviewMode;
      }
      if (raw.agent !== undefined) {
        // SPEC-CFG-07: the name of an agent, at most `MAX_AGENT_NAME_LENGTH` characters.
        if (
          typeof raw.agent !== 'string' ||
          raw.agent === '' ||
          raw.agent.length > MAX_AGENT_NAME_LENGTH
        ) {
          return undefined;
        }
        command.agent = raw.agent;
      }
      if (raw.model !== undefined) {
        // SPEC-CFG-07 (#204): a provider ID and a model ID, nothing else of it is passed on.
        const model = modelKeyOf(raw.model);
        if (!model) return undefined;
        command.model = model;
      }
      if (raw.form !== undefined) {
        if (!isId(raw.form)) return undefined;
        command.form = raw.form;
      }
      if (raw.card !== undefined) {
        if (!isId(raw.card)) return undefined;
        command.card = raw.card;
      }
      if (raw.child !== undefined) {
        // Issue 301: a session ID, nothing else; the host looks the subagent up in its store.
        if (!isSessionID(raw.child)) return undefined;
        command.child = raw.child;
      }
      if (raw.call !== undefined) {
        // SPEC-SUB-02 (issue 300): the call's message and part ID, nothing else of it is passed on.
        if (!isRecord(raw.call) || !isId(raw.call.message) || !isId(raw.call.part)) {
          return undefined;
        }
        command.call = { message: raw.call.message, part: raw.call.part };
      }
      if (raw.answer !== undefined) {
        const answer = parseAnswer(raw.answer);
        if (!answer) return undefined;
        command.answer = answer;
      }
      if (raw.reason !== undefined) {
        if (typeof raw.reason !== 'string' || raw.reason.length > MAX_FEEDBACK_LENGTH) {
          return undefined;
        }
        command.reason = raw.reason;
      }
      if (raw.item !== undefined) {
        if (!isId(raw.item)) return undefined;
        command.item = raw.item;
      }
      if (raw.path !== undefined) {
        if (!isPath(raw.path)) return undefined;
        command.path = raw.path;
      }
      if (raw.change !== undefined) {
        // SPEC-CHG-04: a turn and a path, nothing else of it is passed on.
        if (!isRecord(raw.change) || !isId(raw.change.turn) || !isPath(raw.change.path)) {
          return undefined;
        }
        command.change = { turn: raw.change.turn, path: raw.change.path };
        // A task result's row (#235): the task's last user turn.
        if (raw.change.to !== undefined) {
          if (!isId(raw.change.to)) return undefined;
          command.change.to = raw.change.to;
        }
        // A task row with subagents (#303): only `true`.
        if (raw.change.task !== undefined) {
          if (raw.change.task !== true) return undefined;
          command.change.task = true;
        }
        // The row of a task result shown reverted (#334): only `true`, only of a task row.
        if (raw.change.reverted !== undefined) {
          if (raw.change.reverted !== true || command.change.task !== true) return undefined;
          command.change.reverted = true;
        }
      }
      // Open of a subagent's line in a task result (#303): the task and the subagent's session.
      if (raw.subagent !== undefined) {
        const { subagent } = raw;
        if (
          !isRecord(subagent) ||
          !isId(subagent.turn) ||
          !isId(subagent.child) ||
          (subagent.to !== undefined && !isId(subagent.to))
        ) {
          return undefined;
        }
        command.subagent = {
          turn: subagent.turn,
          ...(subagent.to === undefined ? {} : { to: subagent.to }),
          child: subagent.child,
        };
      }
      if (raw.turn !== undefined) {
        if (!isId(raw.turn)) return undefined;
        command.turn = raw.turn;
      }
      // A task of several user turns (#235): only with `turn`.
      if (raw.to !== undefined) {
        if (!isId(raw.to) || command.turn === undefined) return undefined;
        command.to = raw.to;
      }
      // Open all of a task result (#303): only `true`, only with `turn`.
      if (raw.task !== undefined) {
        if (raw.task !== true || command.turn === undefined) return undefined;
        command.task = true;
      }
      // Accept all and Discard all of a task result shown reverted (#334): only `true`, only with
      // `turn`.
      if (raw.reverted !== undefined) {
        if (raw.reverted !== true || command.turn === undefined) return undefined;
        command.reverted = true;
      }
      return command;
    }
    case 'resolvePaths':
      return isSessionID(raw.sessionID) &&
        isId(raw.messageID) &&
        Array.isArray(raw.paths) &&
        raw.paths.length > 0 &&
        raw.paths.length <= MAX_PATH_CANDIDATES &&
        raw.paths.every(isPath)
        ? {
            type: 'resolvePaths',
            sessionID: raw.sessionID,
            messageID: raw.messageID,
            paths: [...raw.paths],
          }
        : undefined;
    case 'loadOlder':
      return isSessionID(raw.sessionID)
        ? { type: 'loadOlder', sessionID: raw.sessionID }
        : undefined;
    case 'copy':
      return isText(raw.text) ? { type: 'copy', text: raw.text } : undefined;
    case 'openLink':
      return typeof raw.url === 'string' && raw.url.length <= MAX_URL_LENGTH
        ? { type: 'openLink', url: raw.url }
        : undefined;
    case 'stateSaved': {
      const state = parseSavedState(raw.state);
      return state ? { type: 'stateSaved', state } : undefined;
    }
    // SPEC-CHAT-09 (#169): a longer query is refused, not cut: the webview never sends one.
    case 'mentionQuery':
      return isSessionID(raw.sessionID) &&
        isMentionSeq(raw.seq) &&
        typeof raw.query === 'string' &&
        raw.query.length <= MAX_MENTION_QUERY_LENGTH
        ? { type: 'mentionQuery', sessionID: raw.sessionID, seq: raw.seq, query: raw.query }
        : undefined;
    case 'mentionPick':
      return isSessionID(raw.sessionID) &&
        isMentionSeq(raw.seq) &&
        typeof raw.key === 'string' &&
        MENTION_KEY.test(raw.key)
        ? { type: 'mentionPick', sessionID: raw.sessionID, seq: raw.seq, key: raw.key }
        : undefined;
    // SPEC-CFG-07 (#204): the model list opened.
    case 'modelsQuery':
      if (!isSessionID(raw.sessionID) || !isMentionSeq(raw.seq)) return undefined;
      if (raw.filter === undefined) {
        return { type: 'modelsQuery', sessionID: raw.sessionID, seq: raw.seq };
      }
      // #218: a filter is a string of at most MAX_MODEL_FILTER_LENGTH characters; a query with any
      // other is dropped, never cut (the page limits its field).
      return typeof raw.filter === 'string' && raw.filter.length <= MAX_MODEL_FILTER_LENGTH
        ? { type: 'modelsQuery', sessionID: raw.sessionID, seq: raw.seq, filter: raw.filter }
        : undefined;
    // SPEC-CHG-02 per session (#254): the panel's state; its turns are only looked up by the host.
    case 'changesQuery': {
      if (
        !isSessionID(raw.sessionID) ||
        !isMentionSeq(raw.seq) ||
        typeof raw.open !== 'boolean' ||
        !Array.isArray(raw.groups) ||
        raw.groups.length > MAX_QUERY_GROUPS
      ) {
        return undefined;
      }
      const groups: ChangesGroupQuery[] = [];
      for (const group of raw.groups as unknown[]) {
        if (
          !isRecord(group) ||
          !isId(group.turn) ||
          typeof group.open !== 'boolean' ||
          typeof group.page !== 'number' ||
          !Number.isSafeInteger(group.page) ||
          group.page < 0 ||
          group.page > MAX_GROUP_PAGE ||
          (group.all !== undefined && typeof group.all !== 'boolean')
        ) {
          return undefined;
        }
        const parsed: ChangesGroupQuery = { turn: group.turn, open: group.open, page: group.page };
        if (group.all === true) parsed.all = true;
        groups.push(parsed);
      }
      return {
        type: 'changesQuery',
        sessionID: raw.sessionID,
        seq: raw.seq,
        open: raw.open,
        groups,
      };
    }
    // SPEC-CHG-03: a change's diff, by the turn and the path the host listed.
    case 'diffQuery': {
      // Any turn and path up to `MAX_DIFF_QUERY_FIELD`: one the host cannot have listed is
      // answered `gone` (#249). A `call` (#234) must have its shape: one that has not is no query.
      if (
        !isSessionID(raw.sessionID) ||
        !isQueryField(raw.turn) ||
        !isQueryField(raw.path) ||
        (raw.view !== 'compact' && raw.view !== 'whole') ||
        !isMentionSeq(raw.seq)
      ) {
        return undefined;
      }
      const query: DiffQueryMessage = {
        type: 'diffQuery',
        sessionID: raw.sessionID,
        turn: raw.turn,
        path: raw.path,
        view: raw.view,
        seq: raw.seq,
      };
      // A task result's row (#235): a `to` of the query's shape, checked against the summary.
      if (raw.to !== undefined) {
        if (!isQueryField(raw.to) || raw.call !== undefined) return undefined;
        query.to = raw.to;
      }
      // A task row's subagent (#303): its session ID, checked against the summary.
      if (raw.source !== undefined) {
        if (!isQueryField(raw.source) || raw.call !== undefined) return undefined;
        query.source = raw.source;
      }
      // A file of a held edit (#358): its request and index, alone (no `to`, `source` or `call`).
      if (raw.held !== undefined) {
        const held = heldFileRefOf(raw.held);
        if (!held || raw.call !== undefined || raw.to !== undefined || raw.source !== undefined) {
          return undefined;
        }
        return { ...query, held };
      }
      if (raw.call === undefined) return query;
      const call = toolDiffCallOf(raw.call);
      return call ? { ...query, call } : undefined;
    }
    default:
      return undefined;
  }
}

/** An http or https URL, normalized; undefined for any other scheme or no URL at all. */
export function externalUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  return ALLOWED_SCHEMES.has(parsed.protocol) ? parsed.href : undefined;
}

/** All four rules. */
export function checkWebviewMessage(raw: unknown, sender: SenderContext): Checked {
  const message = parseWebviewMessage(raw);
  if (!message) return { ok: false, reason: 'shape' };
  switch (message.type) {
    case 'send':
    case 'cancel':
    case 'loadOlder':
    case 'command': {
      if (message.sessionID !== sender.sessionID) return { ok: false, reason: 'wrong-session' };
      const action = message.type === 'command' ? ALLOWED_COMMANDS.get(message.command) : undefined;
      if (message.type === 'command') {
        if (!action) return { ok: false, reason: 'command-not-allowed' };
        // Only the argument of the action, and the action's own: nothing else is passed on.
        const text = message.text !== undefined;
        const block = message.block !== undefined;
        const retried = message.message !== undefined;
        const request = message.request !== undefined;
        // The requests of a card go with Allow once and Save only, instead of one request (#98).
        const requests = message.requests !== undefined;
        // The confirmation of what the card does not show goes with "Allow all" and Save of the
        // requests it names only (issue 135).
        const unlisted = message.unlisted !== undefined;
        // Feedback and the confirmed step go with a deny of a named request only.
        const denial = message.feedback !== undefined || message.step !== undefined;
        // The approval mode goes with the picker's option only.
        const mode = message.mode !== undefined;
        // The review mode goes with the review picker's option only (SPEC-CHG-11).
        const reviewMode = message.reviewMode !== undefined;
        // The agent goes with the agent picker's option only (SPEC-CFG-07).
        const agent = message.agent !== undefined;
        // The model goes with the model list's option only (SPEC-CFG-07, #204).
        const model = message.model !== undefined;
        // A form goes with Submit (and its answer, always) and Dismiss (and its reason, if any).
        const form = message.form !== undefined;
        const answer = message.answer !== undefined;
        const reason = message.reason !== undefined;
        // A queued message goes with its Edit and Remove only.
        const item = message.item !== undefined;
        // A path goes with the file link's command only (SPEC-CHAT-12).
        const path = message.path !== undefined;
        // A change goes with Open diff, Accept and Discard, and with Open file of a task result's row
        // of a file no diff lists (#235, review 1); a turn with Open all only (SPEC-CHG-04).
        const change = message.change !== undefined;
        const turn = message.turn !== undefined;
        // A subagent of a task goes with Open of its line only (#303).
        const subagent = message.subagent !== undefined;
        // The card of a subagent request goes with the link on its card only (#304).
        const card = message.card !== undefined;
        // The call of a subagent block goes with its Open only (SPEC-SUB-02, issue 300).
        const call = message.call !== undefined;
        // The subagent of a row of the running subagents' list goes with its Open only (issue 301).
        const child = message.child !== undefined;
        // A held file goes with Open diff of a review card only, the overwrite confirmation with its
        // Accept of one request only (#358).
        const held = message.held !== undefined;
        const overwrite = message.overwrite !== undefined;
        if (
          // These two actions are of one call or one card: without it there is nothing to do.
          (action.arg === 'call' && !call) ||
          (action.arg === 'card' && !card) ||
          (action.arg === 'child' && !child) ||
          (action.arg === 'held' && !held) ||
          (held && action.arg !== 'held') ||
          (overwrite && (action !== WEBVIEW_ACTIONS.acceptChange || !request)) ||
          (child && action.arg !== 'child') ||
          (call && action.arg !== 'call') ||
          (change && action.arg !== 'change' && action !== WEBVIEW_ACTIONS.openFile) ||
          (turn && action.arg !== 'turn') ||
          (subagent && action.arg !== 'subagent') ||
          (card && action.arg !== 'card') ||
          (item && action.arg !== 'item') ||
          (path && action.arg !== 'path') ||
          (text && action.arg !== 'text') ||
          (block && action.arg !== 'block') ||
          (retried && action.arg !== 'message') ||
          (request && action.arg !== 'request' && action.arg !== 'denial') ||
          (requests &&
            (action.arg !== 'request' || request || action === WEBVIEW_ACTIONS.acceptChange)) ||
          (unlisted &&
            (action === WEBVIEW_ACTIONS.acceptChange
              ? !request || requests
              : (action !== WEBVIEW_ACTIONS.allowOnce && action !== WEBVIEW_ACTIONS.allowAndSave) ||
                !requests)) ||
          (denial && (action.arg !== 'denial' || !request)) ||
          (mode && action.arg !== 'mode') ||
          (reviewMode && action.arg !== 'reviewMode') ||
          (agent && action.arg !== 'agent') ||
          (model && action.arg !== 'model') ||
          (form && action.arg !== 'answer' && action.arg !== 'dismissal') ||
          (action.arg === 'answer' && (form !== answer || reason)) ||
          (answer && action.arg !== 'answer') ||
          (reason && (action.arg !== 'dismissal' || !form))
        ) {
          return { ok: false, reason: 'argument-not-allowed' };
        }
      }
      const needsSession = action?.needsSession ?? true;
      if (needsSession && !sender.exists(message.sessionID)) {
        return { ok: false, reason: 'unknown-session' };
      }
      if (
        message.type === 'command' &&
        message.message !== undefined &&
        !(sender.hasMessage?.(message.sessionID, message.message) ?? false)
      ) {
        return { ok: false, reason: 'unknown-message' };
      }
      if (
        message.type === 'command' &&
        message.request !== undefined &&
        !(sender.hasRequest?.(message.sessionID, message.request) ?? false)
      ) {
        return { ok: false, reason: 'unknown-request' };
      }
      if (
        message.type === 'command' &&
        message.form !== undefined &&
        !(sender.hasForm?.(message.sessionID, message.form) ?? false)
      ) {
        return { ok: false, reason: 'unknown-request' };
      }
      // #358: a held file of a request pending in the session tree; the host then reads the file
      // from its own request, never a path from the message.
      if (
        message.type === 'command' &&
        message.held !== undefined &&
        !(sender.hasRequest?.(message.sessionID, message.held.request) ?? false)
      ) {
        return { ok: false, reason: 'unknown-request' };
      }
      // #304: a card that is a permission request or a form pending in the session tree of the chat
      // editor; the host then takes the subagent from that request, never from the message.
      if (
        message.type === 'command' &&
        message.card !== undefined &&
        !(
          (sender.hasRequest?.(message.sessionID, message.card) ?? false) ||
          (sender.hasForm?.(message.sessionID, message.card) ?? false)
        )
      ) {
        return { ok: false, reason: 'unknown-request' };
      }
      // SPEC-SUB-02 (issue 300): a `subagent` call of the chat editor's own session; the host then takes
      // the child from that stored part, never from the message.
      if (
        message.type === 'command' &&
        message.call !== undefined &&
        !(
          sender.hasSubagentCall?.(message.sessionID, message.call.message, message.call.part) ??
          false
        )
      ) {
        return { ok: false, reason: 'unknown-message' };
      }
      // Issue 301: a subagent that is a descendant of the chat editor's session in the store; a forged,
      // unknown or foreign ID is dropped, nothing opens.
      if (
        message.type === 'command' &&
        message.child !== undefined &&
        !(sender.hasDescendant?.(message.sessionID, message.child) ?? false)
      ) {
        return { ok: false, reason: 'unknown-session' };
      }
      if (
        message.type === 'command' &&
        message.item !== undefined &&
        !(sender.hasQueued?.(message.sessionID, message.item) ?? false)
      ) {
        return { ok: false, reason: 'unknown-item' };
      }
      // Of a card's requests, those settled meanwhile are skipped (the broker), but one must wait.
      if (
        message.type === 'command' &&
        message.requests !== undefined &&
        !message.requests.some((id) => sender.hasRequest?.(message.sessionID, id) ?? false)
      ) {
        return { ok: false, reason: 'unknown-request' };
      }
      // SPEC-CHG-04 (#232): only a change the review manager lists, a turn the chat editor shows.
      if (
        message.type === 'command' &&
        message.change !== undefined &&
        sender.hasChange?.(
          message.sessionID,
          message.change.turn,
          message.change.path,
          message.change.to,
          message.change.task === true ? { task: true } : undefined,
        ) !== true
      ) {
        return { ok: false, reason: 'unknown-change' };
      }
      if (
        message.type === 'command' &&
        message.turn !== undefined &&
        sender.hasTurn?.(message.sessionID, message.turn, message.to) !== true
      ) {
        return { ok: false, reason: 'unknown-change' };
      }
      if (
        message.type === 'command' &&
        message.subagent !== undefined &&
        sender.hasSubagent?.(
          message.sessionID,
          message.subagent.turn,
          message.subagent.to,
          message.subagent.child,
        ) !== true
      ) {
        return { ok: false, reason: 'unknown-change' };
      }
      return { ok: true, message };
    }
    case 'stateSaved':
      return message.state.sessionID === sender.sessionID
        ? { ok: true, message }
        : { ok: false, reason: 'wrong-session' };
    case 'resolvePaths':
      if (message.sessionID !== sender.sessionID) return { ok: false, reason: 'wrong-session' };
      return sender.hasMessage?.(message.sessionID, message.messageID) === true
        ? { ok: true, message }
        : { ok: false, reason: 'unknown-message' };
    case 'mentionQuery':
    case 'mentionPick':
    case 'modelsQuery':
    case 'changesQuery':
      if (message.sessionID !== sender.sessionID) return { ok: false, reason: 'wrong-session' };
      return sender.exists(message.sessionID)
        ? { ok: true, message }
        : { ok: false, reason: 'unknown-session' };
    case 'diffQuery':
      if (message.sessionID !== sender.sessionID) return { ok: false, reason: 'wrong-session' };
      if (!sender.exists(message.sessionID)) return { ok: false, reason: 'unknown-session' };
      // The diff of a tool call (#234): the host looks the call up in its store and answers `gone`
      // for one it has not (editors.ts); `turn` and `path` name only the answer, and are not read.
      if (message.call !== undefined) return { ok: true, message };
      // A file of a held edit (#358): the same, from the pending request (`gone` if not held).
      if (message.held !== undefined) return { ok: true, message };
      return isId(message.turn) &&
        isPath(message.path) &&
        sender.hasChange?.(
          message.sessionID,
          message.turn,
          message.path,
          message.to,
          message.source === undefined ? undefined : { source: message.source },
        ) === true
        ? { ok: true, message }
        : { ok: false, reason: 'unknown-change', query: message };
    case 'openLink':
      return externalUrl(message.url) === undefined
        ? { ok: false, reason: 'scheme-not-allowed' }
        : { ok: true, message };
    case 'ready':
    case 'copy':
    case 'inputFocus':
    case 'pageFocus':
      return { ok: true, message };
  }
}

/**
 * The session of a restored chat editor (SPEC-CHAT-01): the ID in its saved state, whatever its
 * `protocol`. The webview wrote that state, so it is checked like a message.
 */
export function savedSessionID(state: unknown): string | undefined {
  return isRecord(state) && isSessionID(state.sessionID) ? state.sessionID : undefined;
}

/** The draft in the saved state of a restored chat editor, if it has one, whatever its `protocol`. */
export function savedDraft(state: unknown): string | undefined {
  return isRecord(state) && isText(state.draft) && state.draft.trim() !== ''
    ? state.draft
    : undefined;
}
