// The state of the webview app: what the host sent (`init`, then `patch`), as signals, plus the
// view state the webview keeps itself (draft, scroll anchor; SPEC-CHAT-06) and the blocks the
// user expanded or collapsed (SPEC-CHAT-04).
import { batch, signal } from '@preact/signals';
import {
  type ChangesGroupQuery,
  type ChangesQueryMessage,
  type ChatStrings,
  type ContextItem,
  type ContextStrings,
  type DiffMessage,
  type DiffQueryMessage,
  type DiffReason,
  type DiffView,
  type HeldChoice,
  type HeldFileRef,
  type HostMessage,
  MAX_CONTEXT_ITEMS,
  MAX_DIFF_CHARS,
  MAX_FEEDBACK_LENGTH,
  MAX_GROUP_PAGE,
  MAX_MENTION_DESCRIPTION_LENGTH,
  MAX_MENTION_KEY_LENGTH,
  MAX_MENTION_RESULTS,
  MAX_QUERY_GROUPS,
  PROTOCOL,
  rangeKey,
  type ResolvePathsMessage,
  type SavedState,
  type ScrollAnchor,
  sourceKey,
  splitRange,
  splitSource,
  type ThemeKind,
  type ToolDiffCall,
  type ViewAgentList,
  type ViewChangesGroup,
  type ViewConnection,
  type ViewHistory,
  type ViewMention,
  type ViewMessage,
  type ViewSession,
  type ViewSlashCommand,
} from '../chat/protocol';
import { splitSlash } from '../chat/slashText';
import { blockKey } from './blocks';
import { plural } from '../plural';
import { type FormDraft, restoredDraft } from './formModel';
import {
  contextItemOf,
  contextItemsOf,
  contextKey,
  isContextSeq,
  mergeContextItems,
  viewChipsOf,
} from '../chat/contextItems';
import { NOT_RECALLING, type Recall } from './input/recall';
import { type ModelsAnswer, modelsAnswerOf } from './models';
import { fingerprint, messageCandidates } from './paths';

/** The diff of a change asked for (SPEC-CHG-03, issue 228): its newest query, and the answer to it once it came. */
export interface DiffEntry {
  seq: number;
  /** The change as it was when asked (its kind and counts): a change that changed again asks anew. */
  print: string;
  answer?: DiffAnswer;
}

/** What a `diff` answer holds, checked. */
export type DiffAnswer = Pick<DiffMessage, 'view' | 'patch' | 'moreLines' | 'cutLine' | 'reason'>;

/**
 * The diffs kept at most: each holds up to 1 MiB of patch, the least recently asked go first. Only
 * the diffs of open rows on screen are kept (`dropDiff`); this is the backstop, and it never drops
 * the diff of a row still on screen (`showDiff`), which would wait for its answer for good (issue 249):
 * with more rows open, as many are kept.
 */
export const MAX_KEPT_DIFFS = 50;

/** The key of a change's diff in one view. */
export const diffKey = (turn: string, path: string, view: DiffView): string =>
  JSON.stringify([turn, path, view]);

const DIFF_VIEWS: ReadonlySet<string> = new Set<DiffView>(['compact', 'whole']);
const DIFF_REASONS: ReadonlySet<string> = new Set<DiffReason>([
  'binary',
  'tooLarge',
  'truncated',
  'gone',
  'failed',
]);

/** A `diff` of the host as far as it is one: undefined for anything else. */
export function diffOf(
  value: unknown,
): { seq: number; turn: string; path: string; answer: DiffAnswer } | undefined {
  if (!isRecord(value)) return undefined;
  const { seq, turn, path, view, patch, moreLines, cutLine, reason, to, source } = value;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return undefined;
  if (typeof turn !== 'string' || typeof path !== 'string') return undefined;
  if (typeof view !== 'string' || !DIFF_VIEWS.has(view)) return undefined;
  const answer: DiffAnswer = { view: view as DiffView };
  // A patch past the cap is cut here too: the host never sends one, a bug must not hang the page.
  if (typeof patch === 'string') answer.patch = patch.slice(0, MAX_DIFF_CHARS);
  if (typeof moreLines === 'number' && Number.isSafeInteger(moreLines) && moreLines > 0) {
    answer.moreLines = moreLines;
  }
  if (cutLine === true) answer.cutLine = true;
  if (typeof reason === 'string' && DIFF_REASONS.has(reason)) answer.reason = reason as DiffReason;
  // The answer for a task result's row (issue 235) names its task: its key is the row's.
  const key = typeof to === 'string' && to !== '' ? rangeKey(turn, to) : turn;
  // A task row's subagent (issue 303): the key of that source's diff.
  const child = typeof source === 'string' && source !== '' ? source : undefined;
  return { seq, turn: sourceKey(key, child), path, answer };
}

/** The answer of the host the session's changes panel shows (`sessionChanges`, issue 254). */
export interface SessionChanges {
  groups: readonly ViewChangesGroup[];
  history: ViewHistory;
}

/** The key of a group of the changes panel (`toggleBlock`): unique in the session (issue 254). */
export const changesGroupKey = (turn: string): string => blockKey('changes-panel', 'group', turn);
export const CHANGES_GROUP_PREFIX = changesGroupKey('');
/** The key of a group's "Show all" (`showAll`): its whole page, not its first 50 rows (review 1). */
export const changesAllKey = (turn: string): string => blockKey('changes-panel', 'all', turn);
const CHANGES_ALL_PREFIX = changesAllKey('');

/** `acquireVsCodeApi()`, as far as the app uses it. */
export interface WebviewApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The view state VS Code kept for this webview, if it is one. With another protocol only the draft
 * stays: the rest is rebuilt from the store (overview §3.4). The draft is the user's text and
 * comes from no store.
 */
export function restoredState(value: unknown): Partial<KeptState> {
  if (!isRecord(value)) return {};
  const restored: Partial<KeptState> = {};
  if (typeof value.draft === 'string') restored.draft = value.draft;
  if (value.protocol !== PROTOCOL) return restored;
  const anchor = value.scrollAnchor;
  if (
    isRecord(anchor) &&
    typeof anchor.messageID === 'string' &&
    typeof anchor.offset === 'number'
  ) {
    restored.scrollAnchor = { messageID: anchor.messageID, offset: anchor.offset };
  }
  // The chips of the input box (SPEC-CHAT-09): only those that are context items.
  if (value.contextItems !== undefined) {
    restored.contextItems = contextItemsOf(value.contextItems);
  }
  // The number of the last add of the host applied, echoed to it (SPEC-CHAT-09).
  if (isContextSeq(value.contextSeq)) restored.contextSeq = value.contextSeq;
  if (isRecord(value.forms)) {
    const forms: Record<string, FormDraft> = {};
    for (const [id, raw] of Object.entries(value.forms)) {
      const draft = restoredDraft(raw);
      // The IDs are OpenCode's: letters, digits, `_` and `-`; nothing else is a form of it.
      if (draft && /^[\w-]{1,256}$/.test(id)) forms[id] = draft;
    }
    restored.forms = forms;
  }
  if (isRecord(value.feedback)) {
    const feedback: Record<string, string> = {};
    for (const [key, text] of Object.entries(value.feedback)) {
      // A card's key is a request ID or the JSON of its session, step and tool (`cardKey`).
      if (typeof text === 'string' && text.length <= MAX_FEEDBACK_LENGTH && key.length <= 1024) {
        Object.defineProperty(feedback, key, {
          value: text,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    restored.feedback = feedback;
  }
  const recall = value.recall;
  if (
    isRecord(recall) &&
    typeof recall.position === 'number' &&
    Number.isSafeInteger(recall.position) &&
    recall.position >= 0 &&
    typeof recall.draft === 'string' &&
    typeof recall.shown === 'string'
  ) {
    restored.recall = { position: recall.position, draft: recall.draft, shown: recall.shown };
  }
  return restored;
}

/**
 * What `setState` keeps: the state the host hears of (`stateSaved`), what the user did on the form
 * cards that wait, by form ID, and the feedback typed on the permission cards that wait, by card
 * key (issue 135). They stay in the webview: answers and feedback never go to the host before Submit,
 * Dismiss or Deny, nor into its log (SPEC-PLAT-04).
 */
export type KeptState = SavedState & {
  forms?: Record<string, FormDraft>;
  feedback?: Record<string, string>;
  /** The recall of earlier messages while one shows: the draft it keeps (SPEC-CHAT-18). */
  recall?: Recall;
};

/** OpenCode refused the answer to a field of a form (`result` of `form` with `field`). */
export interface FormError {
  form: string;
  field?: string;
  text: string;
  /** Counts the refusals, so that the same one again shows again. */
  count: number;
}

/** A mention's label (a path, a name) longer than this is none of the host's. */
const MAX_MENTION_LABEL_LENGTH = 4096;

/** The key of a mention entry, as the host makes it. */
const MENTION_KEY = new RegExp(`^[0-9a-z]{1,${String(MAX_MENTION_KEY_LENGTH)}}$`);

/**
 * A hidden character (control, bidi, zero-width, a Unicode tag of the U+E0000 block, a lone
 * surrogate): the class of `HIDDEN` in permission.tsx and ui/safeText.ts.
 */
const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/**
 * A mention entry of the host (SPEC-CHAT-09, issue 169), a copy of its known fields; undefined if
 * none. A label with a hidden character is none of the host's (it drops them): accepting the entry
 * would insert it into the message as it is. A description with one is left out; it is cut to
 * `MAX_MENTION_DESCRIPTION_LENGTH` code points, never inside a surrogate pair.
 */
export function viewMentionOf(value: unknown): ViewMention | undefined {
  if (!isRecord(value)) return undefined;
  const { key, kind, label, description } = value;
  if (typeof key !== 'string' || !MENTION_KEY.test(key)) return undefined;
  if (kind !== 'file' && kind !== 'folder' && kind !== 'agent') return undefined;
  if (
    typeof label !== 'string' ||
    label === '' ||
    label.length > MAX_MENTION_LABEL_LENGTH ||
    HIDDEN_CHARACTER.test(label)
  ) {
    return undefined;
  }
  return typeof description === 'string' &&
    description !== '' &&
    !HIDDEN_CHARACTER.test(description)
    ? {
        key,
        kind,
        label,
        description: [...description].slice(0, MAX_MENTION_DESCRIPTION_LENGTH).join(''),
      }
    : { key, kind, label };
}

/** `{0}` and on in a text of `ChatStrings`. */
export function format(template: string, ...args: string[]): string {
  return template.replace(/\{(\d+)\}/g, (match, index: string) => args[Number(index)] ?? match);
}

/**
 * A subagent that works (server status `busy` or `retry`): its chat editor's input box is read-only
 * and Send, Queue, `+` and `/` do nothing (SPEC-SUB-06, FR-SUB-07.4, issue 299). The user answers its
 * requests in the pending area, and Stop works. The draft stays. The host refuses a send the page
 * lets through (it may not know yet that the subagent works again).
 */
export function subagentLocked(session: ViewSession | undefined): boolean {
  return session?.parent !== undefined && session.busy === true;
}

export class ChatState {
  readonly sessionID = signal<string | undefined>(undefined);
  readonly strings = signal<ChatStrings | undefined>(undefined);
  readonly theme = signal<ThemeKind | undefined>(undefined);
  readonly session = signal<ViewSession | undefined>(undefined);
  readonly connection = signal<ViewConnection | undefined>(undefined);
  readonly messages = signal<readonly ViewMessage[]>([]);
  /** The paging of the history (SPEC-API-10). */
  readonly history = signal<ViewHistory>({ older: false, loadingOlder: false });
  /** Blocks the user expanded (true) or collapsed (false), by key; the others have their default. */
  readonly expanded = signal<ReadonlyMap<string, boolean>>(new Map());
  /** Tool blocks whose whole output is shown ("Show all"). */
  readonly showAll = signal<ReadonlySet<string>>(new Set());
  readonly draft = signal('');
  /** The chips of the input box (SPEC-CHAT-09), kept with the draft. */
  readonly contextItems = signal<readonly ContextItem[]>([]);
  /**
   * The `seq` of the last `addContext` applied (SPEC-CHAT-09): the saved state echoes it, so the host
   * drops the items of that add and earlier that the row does not hold. Undefined before the first.
   */
  contextSeq: number | undefined = undefined;
  /** Where to scroll to once the history has rendered; taken by the history. */
  readonly scrollAnchor = signal<ScrollAnchor | undefined>(undefined);
  /** The host asked for focus in the input box (`focusInput`), maybe before it exists. */
  readonly focusRequest = signal(0);
  /** The last focus request the input box carried out: each one focuses once, not on a remount. */
  focusHandled = 0;
  /**
   * The header's agent asks for the agent picker's list (SPEC-CFG-07); the picker opens it on every
   * increase.
   */
  readonly agentPickerRequest = signal(0);
  /** The header's model asks for the model list the same way (SPEC-CFG-07, issue 204). */
  readonly modelPickerRequest = signal(0);
  /**
   * The host's last answer to a query of the model list (SPEC-CFG-07, issue 204): the list applies it
   * only if `seq` is its newest query's.
   */
  readonly modelsAnswer = signal<ModelsAnswer | undefined>(undefined);
  /** The number of the next query of the model list: rising, from 0 on every (re)load. */
  modelsSeq = 0;
  /**
   * The slash commands of the host (SPEC-CHAT-08): undefined from a host that sends none, then the
   * input box offers no command.
   */
  readonly commands = signal<readonly ViewSlashCommand[] | undefined>(undefined);
  /**
   * The agents of the agent picker (SPEC-CFG-07, issue 188): set by `init` (absent: none) and by a
   * patch that carries them. The picker needs this and `ViewSession.agentPicker`.
   */
  readonly agents = signal<ViewAgentList | undefined>(undefined);
  /** The `/` button or the Command Palette (`run` `slashCommands`) asks for the list (SPEC-CHAT-08). */
  readonly slashRequest = signal(0);
  /** The last `slashRequest` carried out: each one opens the list once, not on a remount. */
  slashHandled = 0;
  /**
   * The name of OpenCode's command chosen from the list whose name the extension has too (a clash,
   * SPEC-CHAT-08): a send of a draft that starts with it says so (`SendMessage.slash`).
   */
  slashPick: string | undefined = undefined;
  /**
   * The input box or the toolbar's Stop had the focus when it went: what replaces it takes
   * the focus.
   */
  focusLost = false;
  /**
   * When the last answer command came from the Command Palette or a keybinding (`Date.now()`): one
   * that comes again before `GRANT_SETTLE_MS` (a held key) does not act from a step (issue 135).
   */
  lastAnswerRun = Number.NEGATIVE_INFINITY;
  /** A `send` is on its way to the host; its `result` ends it (SPEC-CHAT-05). */
  readonly sending = signal(false);
  /**
   * The text of that `send`. The host's `result` names it too, so that a chat editor that was hidden
   * or reloaded since still takes it out of the draft.
   */
  sentText: string | undefined;
  /** The context items of that `send` (SPEC-CHAT-09); the `result` names them too. */
  sentItems: readonly ContextItem[] = [];
  /**
   * A chip was removed while its remove button had the focus: the index of the chip that takes it
   * (the next one, else the one before), or -1 for the text area (SPEC-CHAT-09).
   */
  readonly chipFocus = signal<{ index: number; count: number } | undefined>(undefined);
  /** Why the last send, stop or retry failed, until the next one works. */
  readonly actionError = signal<string | undefined>(undefined);
  /** OpenCode's refusal of the answer to a form field (SPEC-PERM-05): its card shows it there. */
  readonly formError = signal<FormError | undefined>(undefined);
  /** A Retry or "Compact and retry" is on its way; its `result` ends it. Its buttons wait. */
  readonly retrying = signal(false);
  /** A Continue of an interrupted session is on its way (SPEC-INST-07); its `result` ends it. */
  readonly continuing = signal(false);
  /**
   * A revert or its undo is on its way (SPEC-CHG-07): the host asks first (the pre-check's modal),
   * and its `revert` result ends it. The revert buttons and "Undo revert" wait.
   */
  readonly reverting = signal(false);
  /** The input box has the focus, as last told to the host (`inputFocus`). */
  inputFocused = false;
  /** The recall of earlier messages with the arrow keys (SPEC-CHAT-18); not part of the saved view state. */
  recall: Recall = NOT_RECALLING;
  /**
   * A list of the input box (slash commands, mentions) is open and takes the arrow keys: the recall
   * stands back (SPEC-CHAT-18). The completion popup of the input box sets it while it is open
   * (input/inputBox.tsx, SPEC-CHAT-02).
   */
  listOpen = false;
  /** What the input box tells a screen reader through the polite announcer; `count` counts. */
  readonly inputSaid = signal({ text: '', count: 0 });
  /**
   * A send found held messages (SPEC-CHAT-07, decision 2.1 of #15): the queue asks whether they go
   * first. Closes on its Cancel, on a choice, and once no message is held.
   */
  readonly heldQuestion = signal(false);
  /** The queued messages an Edit or Remove is on its way for (SPEC-CHAT-05): their buttons wait. */
  readonly queueBusy = signal<ReadonlyMap<string, QueueAction>>(new Map());
  /**
   * "Send queue now" or "Remove all" is on its way: both buttons wait for the host's `queue`
   * result, so a double click sends and removes once (SPEC-CHAT-05, -07).
   */
  readonly queueCardBusy = signal<'sendNow' | 'removeAll' | undefined>(undefined);
  /**
   * What was asked of each queued message, until its result: the message may leave the queue before
   * the result comes, and the result still says whether a Remove worked.
   */
  private readonly queueAsked = new Map<string, QueueAction>();
  /** The display language, for `lang`. */
  readonly language = signal('en');
  /**
   * The host's last answer to an @-mention query (SPEC-CHAT-09, issue 169): the mention source applies it
   * only if `seq` is its newest query's (input/mentions.ts).
   */
  readonly mentionResults = signal<{ seq: number; entries: readonly ViewMention[] } | undefined>(
    undefined,
  );

  /**
   * What the user did on the form cards that wait, by form ID (SPEC-PERM-05): kept by `setState`,
   * so a hidden chat editor shows it again; a form that went takes its draft with it.
   */
  readonly formDrafts = signal<ReadonlyMap<string, FormDraft>>(new Map());
  /**
   * The feedback typed on the permission cards that wait, by card key (issue 135): kept by `setState`
   * as the form drafts are; a card that went takes its feedback with it.
   */
  readonly feedbackDrafts = signal<ReadonlyMap<string, string>>(new Map());
  /**
   * The file links of each message, by message ID (SPEC-CHAT-12): the candidates the host said are
   * files in a workspace folder, its last answer (`paths`) for the message.
   */
  readonly fileLinks = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  /** Counts the turns that ended (the session went from busy to idle): answers ask again then. */
  readonly turnsEnded = signal(0);
  /** What each message asked last (`pathsRequest`): the turn and a fingerprint of its candidates. */
  private readonly askedPaths = new Map<string, { turn: number; print: string }>();
  /**
   * The diffs of changes asked for (SPEC-CHG-03, issue 228), by `diffKey`: at most `MAX_KEPT_DIFFS`, the
   * least recently asked first. A row that opens again asks again.
   */
  readonly diffs = signal<ReadonlyMap<string, DiffEntry>>(new Map());
  /** How many diff panels show each diff (`showDiff`, `dropDiff`): those are never evicted (issue 249). */
  private readonly diffsShown = new Map<string, number>();
  /** The number of the next diff query: rising, from 0 on every (re)load. */
  diffSeq = 0;
  /** The change rows that show the whole file in place of the compact diff (`toggleWhole`). */
  readonly whole = signal<ReadonlySet<string>>(new Set());
  /** The session's changes panel is open (SPEC-CHG-02 per session, issue 254). */
  readonly changesOpen = signal(false);
  /** The host's newest answer to the panel's query (`sessionChanges`); none while it is on its way. */
  readonly sessionChanges = signal<SessionChanges | undefined>(undefined);
  /** The page each group shows, by turn, where it is not the first (`<turn>/page/<n>`). */
  readonly changesPages = signal<ReadonlyMap<string, number>>(new Map());
  /** The group to show and focus once it is drawn: a link of an answer's note, a page button. */
  readonly changesTarget = signal<string | undefined>(undefined);
  /** Counts up when the header's Changes button takes the focus back (Escape closed the panel). */
  readonly changesButtonFocus = signal(0);
  /** The todo line under the header shows its list (SPEC-CHAT-13, issue 392); in this page only. */
  readonly todoOpen = signal(false);
  /** Counts up when the todo line's button takes the focus back (Escape closed its list). */
  readonly todoButtonFocus = signal(0);
  /** Counts up on every `init`: the host forgot the panel's query, so the page asks again. */
  private readonly changesEpoch = signal(0);
  /** The number of the next panel query, and what the newest one asked (`changesQuery`). */
  changesSeq = 0;
  private changesAsked = '';

  constructor(saved: Partial<KeptState> = {}) {
    this.draft.value = saved.draft ?? '';
    this.contextItems.value = saved.contextItems ?? [];
    this.contextSeq = saved.contextSeq;
    this.scrollAnchor.value = saved.scrollAnchor;
    this.formDrafts.value = new Map(Object.entries(saved.forms ?? {}));
    this.feedbackDrafts.value = new Map(Object.entries(saved.feedback ?? {}));
    this.recall = saved.recall ?? NOT_RECALLING;
  }

  /**
   * What `setState` keeps, with the form drafts when `forms`; undefined before `init` said which
   * session this is. The host gets it without them.
   */
  saved(anchor: ScrollAnchor | undefined, forms = false): KeptState | undefined {
    const sessionID = this.sessionID.value;
    if (sessionID === undefined) return undefined;
    const state: KeptState = {
      protocol: PROTOCOL,
      sessionID,
      draft: this.draft.value,
      contextItems: [...this.contextItems.value],
    };
    if (this.contextSeq !== undefined) state.contextSeq = this.contextSeq;
    if (anchor) state.scrollAnchor = anchor;
    if (forms && this.formDrafts.value.size > 0) {
      state.forms = Object.fromEntries(this.formDrafts.value);
    }
    if (forms && this.feedbackDrafts.value.size > 0) {
      state.feedback = Object.fromEntries(this.feedbackDrafts.value);
    }
    // The draft a recalled message replaced is the user's text too: a reload keeps it (SPEC-CHAT-18).
    if (forms && this.recall.position >= 0) state.recall = this.recall;
    return state;
  }

  /** Keeps what the user did on the card of form `id`. */
  setFormDraft(id: string, draft: FormDraft): void {
    this.formDrafts.value = new Map(this.formDrafts.value).set(id, draft);
  }

  /** Keeps the feedback typed on the permission card `key` (issue 135); an empty one is dropped. */
  setFeedbackDraft(key: string, feedback: string): void {
    const drafts = new Map(this.feedbackDrafts.value);
    if (feedback === '') drafts.delete(key);
    else drafts.set(key, feedback);
    this.feedbackDrafts.value = drafts;
  }

  /**
   * Drops the drafts of forms and permission cards that no longer wait (answered, dismissed, denied
   * or gone), once connected.
   */
  private pruneFormDrafts(): void {
    // While not connected the list of what waits may be stale: nothing is dropped.
    if (this.connection.peek()?.state !== 'connected') return;
    const pending = this.session.peek()?.pending ?? [];
    const prune = <T>(drafts: ReadonlyMap<string, T>, waiting: ReadonlySet<string>) =>
      drafts.size === 0 || [...drafts.keys()].every((id) => waiting.has(id))
        ? drafts
        : new Map([...drafts].filter(([id]) => waiting.has(id)));
    const forms = prune(
      this.formDrafts.peek(),
      new Set(pending.filter((item) => item.kind === 'question').map((item) => item.id)),
    );
    if (forms !== this.formDrafts.peek()) this.formDrafts.value = forms;
    const feedback = prune(
      this.feedbackDrafts.peek(),
      new Set(
        pending.filter((item) => item.kind === 'permission').map((item) => item.key ?? item.id),
      ),
    );
    if (feedback !== this.feedbackDrafts.peek()) this.feedbackDrafts.value = feedback;
  }

  /**
   * The `resolvePaths` to post for a message on screen (SPEC-CHAT-12, decision 8.2 of issue 172): an
   * answer that has ended and has candidates asks once, and again when its turn ends, so a file the
   * agent wrote later in the turn gets its link; an answer of an earlier turn asks again only when
   * its candidates change. Undefined if it asked that already.
   */
  pathsRequest(message: ViewMessage): ResolvePathsMessage | undefined {
    const sessionID = this.sessionID.peek();
    if (sessionID === undefined || message.role !== 'assistant' || message.streaming) {
      return undefined;
    }
    const paths = messageCandidates(message);
    if (paths.length === 0) return undefined;
    const turn = this.turnsEnded.peek();
    const print = fingerprint(paths);
    const before = this.askedPaths.get(message.id);
    if (before?.print === print && (before.turn === turn || !this.inLastTurn(message.id))) {
      return undefined;
    }
    this.askedPaths.set(message.id, { turn, print });
    return { type: 'resolvePaths', sessionID, messageID: message.id, paths };
  }

  /** Whether a message comes after the last message of the user: an answer of the latest turn. */
  private inLastTurn(id: string): boolean {
    const messages = this.messages.peek();
    const user = messages.findLastIndex((each) => each.role === 'user');
    return messages.findIndex((each) => each.id === id) > user;
  }

  /** Expands or collapses a block: the user's choice, which wins over the default. */
  setExpanded(block: string, open: boolean): void {
    const expanded = new Map(this.expanded.value);
    // A group of the changes panel goes last: the newest choice gets its rows first (review 1).
    if (block.startsWith(CHANGES_GROUP_PREFIX)) expanded.delete(block);
    this.expanded.value = expanded.set(block, open);
  }

  /**
   * The `diffQuery` to post for a change on screen (SPEC-CHG-03, issue 228), or undefined if its newest
   * query is for the change as it is (`print`: its kind and counts) already. A `call` (issue 234)
   * asks for the diff of a file of a tool call: `turn` and `path` are then only the key of the
   * answer, which the host echoes.
   */
  diffQuery(
    turn: string,
    path: string,
    view: DiffView,
    print: string,
    call?: ToolDiffCall,
    held?: HeldFileRef,
  ): DiffQueryMessage | undefined {
    const sessionID = this.sessionID.peek();
    if (sessionID === undefined) return undefined;
    const key = diffKey(turn, path, view);
    const before = this.diffs.peek().get(key);
    // Asked already: nothing changes, so a render that asks again changes nothing either.
    if (before?.print === print) return undefined;
    const diffs = new Map(this.diffs.peek());
    const seq = this.diffSeq++;
    diffs.delete(key);
    // The answer to the query before stays until the new one comes, so the diff does not flicker.
    diffs.set(key, before?.answer ? { seq, print, answer: before.answer } : { seq, print });
    // Past the bound the least recently asked go, but never one a panel shows (issue 249).
    for (const old of diffs.keys()) {
      if (diffs.size <= MAX_KEPT_DIFFS) break;
      if (old === key || (this.diffsShown.get(old) ?? 0) > 0) continue;
      diffs.delete(old);
    }
    this.diffs.value = diffs;
    // A file of a held edit (issue 358): the host answers from its own pending request, by its index.
    if (held !== undefined) return { type: 'diffQuery', sessionID, turn, path, view, seq, held };
    if (call !== undefined) return { type: 'diffQuery', sessionID, turn, path, view, seq, call };
    // A task result's row (issue 235) names its task: the first user turn and the last; the diff of
    // a subagent's change to it (issue 303), the subagent as `source`.
    const { key: rows, source } = splitSource(turn);
    const range = splitRange(rows);
    return {
      type: 'diffQuery',
      sessionID,
      turn: range.turn,
      ...(range.to === undefined ? {} : { to: range.to }),
      ...(source === undefined ? {} : { source }),
      path,
      view,
      seq,
    };
  }

  /** A diff panel shows the diff (it mounted, or switched view): its entry stays until it goes. */
  showDiff(turn: string, path: string, view: DiffView): void {
    const key = diffKey(turn, path, view);
    this.diffsShown.set(key, (this.diffsShown.get(key) ?? 0) + 1);
  }

  /**
   * A diff left the screen (its row closed, switched view, or scrolled away): it is asked for again.
   * Its entry goes once no panel shows it.
   */
  dropDiff(turn: string, path: string, view: DiffView): void {
    const key = diffKey(turn, path, view);
    const shown = (this.diffsShown.get(key) ?? 0) - 1;
    if (shown > 0) {
      this.diffsShown.set(key, shown);
      return;
    }
    this.diffsShown.delete(key);
    if (!this.diffs.peek().has(key)) return;
    const diffs = new Map(this.diffs.peek());
    diffs.delete(key);
    this.diffs.value = diffs;
  }

  /** Switches a change row between the whole file and the compact diff (`toggleWhole`). */
  toggleWhole(block: string): void {
    const whole = new Set(this.whole.value);
    if (!whole.delete(block)) whole.add(block);
    this.whole.value = whole;
  }

  /**
   * Opens the session's changes panel at a turn's group and page (issue 254): the group opens, shows that
   * page, and takes the focus once it is drawn.
   */
  showChangesAt(turn: string, page: number): void {
    batch(() => {
      this.changesOpen.value = true;
      this.setExpanded(changesGroupKey(turn), true);
      const pages = new Map(this.changesPages.peek());
      if (page > 0) pages.set(turn, Math.min(page, MAX_GROUP_PAGE));
      else pages.delete(turn);
      this.changesPages.value = pages;
      this.changesTarget.value = turn;
    });
  }

  /** Closes the session's changes panel; its answer goes, a panel that opens again asks anew. */
  closeChanges(): void {
    batch(() => {
      this.changesOpen.value = false;
      this.sessionChanges.value = undefined;
      this.changesTarget.value = undefined;
    });
  }

  /**
   * The `changesQuery` to post (SPEC-CHG-02 per session, issue 254): the panel opened or closed, or a
   * group of it was opened, closed or paged; undefined if the newest query asked that already.
   * Nothing while the panel was never open. Reads the signals it depends on, so an effect that
   * calls it runs again when one changes.
   */
  changesQuery(): ChangesQueryMessage | undefined {
    const sessionID = this.sessionID.value;
    const open = this.changesOpen.value;
    const expanded = this.expanded.value;
    const pages = this.changesPages.value;
    const showAll = this.showAll.value;
    const epoch = this.changesEpoch.value;
    if (sessionID === undefined) return undefined;
    const groups: ChangesGroupQuery[] = [];
    if (open) {
      const all = new Set<string>();
      for (const key of showAll) {
        if (key.startsWith(CHANGES_ALL_PREFIX)) all.add(key.slice(CHANGES_ALL_PREFIX.length));
      }
      const named = new Set<string>();
      const add = (turn: string, isOpen: boolean | undefined) => {
        if (turn === '' || turn.length > 256 || named.has(turn)) return;
        named.add(turn);
        const group: ChangesGroupQuery = { turn, open: isOpen ?? true, page: pages.get(turn) ?? 0 };
        if (all.has(turn)) group.all = true;
        groups.push(group);
      };
      // A group shown whole that the user never opened or closed: open, as by default.
      for (const turn of all) {
        if (!expanded.has(changesGroupKey(turn))) add(turn, undefined);
      }
      for (const [key, isOpen] of expanded) {
        if (key.startsWith(CHANGES_GROUP_PREFIX))
          add(key.slice(CHANGES_GROUP_PREFIX.length), isOpen);
      }
    }
    const asked = JSON.stringify([sessionID, epoch, open, groups.slice(-MAX_QUERY_GROUPS)]);
    if (asked === this.changesAsked) return undefined;
    const first = this.changesAsked === '';
    this.changesAsked = asked;
    // A panel that was never open has nothing to close.
    if (!open && first) return undefined;
    return {
      type: 'changesQuery',
      sessionID,
      seq: this.changesSeq++,
      open,
      groups: groups.slice(-MAX_QUERY_GROUPS),
    };
  }

  /** Shows the whole output of a tool block. */
  showAllOf(block: string): void {
    if (this.showAll.value.has(block)) return;
    this.showAll.value = new Set(this.showAll.value).add(block);
  }

  /**
   * Applies a message of the host; false for one of another protocol or an unknown type. `run`
   * is the app's part (it acts on the DOM).
   */
  apply(message: unknown): boolean {
    if (!isRecord(message) || message.protocol !== PROTOCOL) return false;
    const typed = message as unknown as HostMessage;
    switch (typed.type) {
      case 'init':
        batch(() => {
          // Another session's view state is not this one's (a panel only ever shows one).
          if (this.sessionID.value !== undefined && this.sessionID.value !== typed.sessionID) {
            this.draft.value = '';
            this.contextItems.value = [];
            this.contextSeq = undefined;
            this.recall = NOT_RECALLING;
            this.scrollAnchor.value = undefined;
            this.expanded.value = new Map();
            this.showAll.value = new Set();
            this.formDrafts.value = new Map();
            this.feedbackDrafts.value = new Map();
            this.fileLinks.value = new Map();
            this.askedPaths.clear();
            this.diffs.value = new Map();
            this.whole.value = new Set();
            this.queueBusy.value = new Map();
            this.queueCardBusy.value = undefined;
            this.queueAsked.clear();
            this.slashPick = undefined;
            this.changesOpen.value = false;
            this.changesPages.value = new Map();
          }
          // The host forgot the panel's query (issue 254): an open panel asks again, its answer comes anew.
          this.sessionChanges.value = undefined;
          this.changesTarget.value = undefined;
          this.changesEpoch.value++;
          this.sessionID.value = typed.sessionID;
          this.language.value = typed.language;
          this.strings.value = typed.strings;
          this.theme.value = typed.theme;
          this.session.value = typed.session;
          this.connection.value = typed.connection;
          this.history.value = typed.history ?? { older: false, loadingOlder: false };
          this.messages.value = typed.messages.map(readMessage);
          // SPEC-CHAT-08: a host without slash commands sends none, and the list is gone.
          this.commands.value = slashCommandsOf(typed.commands);
          // issue 188: the agent list comes with `init` (absent: none), then in a patch when it changes.
          this.agents.value = agentListOf(typed.agents);
          this.pruneFormDrafts();
          this.pruneQueue();
        });
        return true;
      case 'patch':
        batch(() => {
          // A turn ended: the answers on screen ask for their files again (SPEC-CHAT-12).
          if (typed.session && this.session.peek()?.busy === true && !typed.session.busy) {
            this.turnsEnded.value++;
          }
          if (typed.session) this.session.value = typed.session;
          if (typed.connection) this.connection.value = typed.connection;
          if (typed.history) this.history.value = typed.history;
          if (typed.commands !== undefined) this.commands.value = slashCommandsOf(typed.commands);
          // issue 188: the agents of the picker, whole, when they changed; a patch without them keeps
          // the list the webview has.
          if (typed.agents !== undefined) this.agents.value = agentListOf(typed.agents);
          if (typed.messages || typed.order) {
            const byId = new Map(this.messages.value.map((item) => [item.id, item]));
            // Without an order the host added nothing; a new message goes last all the same.
            const order = typed.order ?? [
              ...byId.keys(),
              ...(typed.messages ?? []).map((item) => item.id).filter((id) => !byId.has(id)),
            ];
            for (const item of typed.messages ?? []) byId.set(item.id, readMessage(item));
            this.messages.value = order
              .map((id) => byId.get(id))
              .filter((item): item is ViewMessage => item !== undefined);
          }
          if (typed.session || typed.connection) this.pruneFormDrafts();
          if (typed.session) this.pruneQueue();
        });
        return true;
      case 'theme':
        this.theme.value = typed.theme;
        return true;
      case 'focusInput':
        this.focusRequest.value++;
        return true;
      case 'addDraft':
        if (typeof typed.text !== 'string' || typed.text === '') return false;
        this.appendDraft(typed.text);
        return true;
      case 'addContext': {
        // SPEC-CHAT-09: the host checked them; the webview takes only items, and each once.
        if (!Array.isArray(typed.items)) return false;
        const added = (typed.items as unknown[])
          .map(contextItemOf)
          .filter((item): item is ContextItem => item !== undefined);
        batch(() => {
          const before = this.contextItems.peek();
          const { items, dropped } = mergeContextItems(before, added);
          if (items.length !== before.length) this.contextItems.value = items;
          // Applied: the saved state tells the host so, with the row as it is now.
          if (isContextSeq(typed.seq)) this.contextSeq = typed.seq;
          if (typeof typed.text === 'string' && typed.text !== '') this.appendDraft(typed.text);
          const strings = this.strings.peek()?.context;
          if (dropped > 0 && strings) {
            this.actionError.value = format(
              plural(dropped, strings.tooMany, this.language.peek()),
              MAX_CONTEXT_ITEMS.toLocaleString(this.language.peek()),
              dropped.toLocaleString(this.language.peek()),
            );
          }
          const shown = items.slice(before.length);
          if (shown.length > 0 && strings) {
            // Up to three by name; more by count, so 100 chips are no long announcement.
            const text =
              shown.length <= 3
                ? format(
                    strings.added,
                    shown.map((item) => chipSpoken(item, strings, this.language.peek())).join('; '),
                  )
                : format(strings.addedCount, shown.length.toLocaleString(this.language.peek()));
            this.inputSaid.value = { text, count: this.inputSaid.peek().count + 1 };
          }
        });
        return true;
      }
      case 'result':
        batch(() => {
          if (typed.action === 'send') {
            // SPEC-CHAT-09: the chips that went with it leave the chips row, after a send that worked.
            const items = Array.isArray(typed.contextItems)
              ? contextItemsOf(typed.contextItems)
              : this.sentItems;
            if (typed.ok && items.length > 0) {
              const sentKeys = new Set(items.map(contextKey));
              const kept = this.contextItems
                .peek()
                .filter((item) => !sentKeys.has(contextKey(item)));
              if (kept.length !== this.contextItems.peek().length) this.contextItems.value = kept;
            }
            this.sentItems = [];
            // SPEC-CHAT-06: the draft loses the text sent, only after a send that worked.
            const sent = typeof typed.text === 'string' ? typed.text : this.sentText;
            if (typed.ok && sent !== undefined) {
              // A recalled message sent unchanged: the draft it replaced comes back (SPEC-CHAT-18).
              const kept = this.recalling() && this.draft.peek() === sent ? this.recall : undefined;
              this.draft.value = withoutSent(this.draft.value, sent);
              if (kept) {
                this.draft.value = kept.draft;
                this.recall = NOT_RECALLING;
              }
            }
            this.sending.value = false;
            this.sentText = undefined;
            if (typed.ok) this.slashPick = undefined;
            // SPEC-CHAT-05: the message went to the queue; a screen reader hears it once.
            const said = this.strings.peek()?.queue?.queued;
            if (typed.ok && typed.queued === true && said !== undefined) {
              this.inputSaid.value = { text: said, count: this.inputSaid.peek().count + 1 };
            }
            if (typed.ok) this.heldQuestion.value = false;
            // SPEC-CHAT-07: messages are held; the queue asks what happens to them. A webview with
            // a queue asks instead of showing the error.
            if (
              !typed.ok &&
              typeof typed.held === 'number' &&
              typed.held > 0 &&
              this.session.peek()?.queue !== undefined
            ) {
              this.heldQuestion.value = true;
              this.actionError.value = undefined;
              return;
            }
          }
          if (typed.action === 'queue') this.queueResult(typed);
          if (typed.action === 'retry') this.retrying.value = false;
          if (typed.action === 'continue') this.continuing.value = false;
          if (typed.action === 'revert') this.reverting.value = false;
          // SPEC-PERM-05: OpenCode refused the answer to a field; the card shows it there.
          if (
            typed.action === 'form' &&
            !typed.ok &&
            typeof typed.form === 'string' &&
            typeof typed.field === 'string'
          ) {
            this.formError.value = {
              form: typed.form,
              field: typed.field,
              text: typed.error ?? '',
              count: (this.formError.peek()?.count ?? 0) + 1,
            };
            this.actionError.value = undefined;
            return;
          }
          this.actionError.value = typed.ok ? undefined : (typed.error ?? '');
        });
        return true;
      case 'paths': {
        // SPEC-CHAT-12: the host's answer replaces what the message linked before.
        if (typeof typed.messageID !== 'string' || !Array.isArray(typed.paths)) return false;
        const paths = new Set(
          (typed.paths as unknown[]).filter((path): path is string => typeof path === 'string'),
        );
        this.fileLinks.value = new Map(this.fileLinks.value).set(typed.messageID, paths);
        return true;
      }
      case 'mentionResults': {
        // SPEC-CHAT-09 (issue 169): the entries that are entries, at most `MAX_MENTION_RESULTS`.
        const seq: unknown = typed.seq;
        if (
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          !Array.isArray(typed.entries)
        ) {
          return false;
        }
        const entries = (typed.entries as unknown[])
          .slice(0, MAX_MENTION_RESULTS)
          .map(viewMentionOf)
          .filter((entry): entry is ViewMention => entry !== undefined);
        this.mentionResults.value = { seq, entries };
        return true;
      }
      case 'diff': {
        // SPEC-CHG-03 (issue 228): only the answer to the newest query of that change.
        const diff = diffOf(message);
        if (!diff) return false;
        // A whole file past OpenCode's cap comes as `compact` (`truncated`): the query's view counts.
        for (const view of DIFF_VIEWS) {
          const key = diffKey(diff.turn, diff.path, view as DiffView);
          const entry = this.diffs.peek().get(key);
          if (entry?.seq !== diff.seq) continue;
          this.diffs.value = new Map(this.diffs.peek()).set(key, { ...entry, answer: diff.answer });
          return true;
        }
        // An answer to an older query, or to a row that closed since: not shown.
        return true;
      }
      case 'sessionChanges': {
        // SPEC-CHG-02 per session (issue 254): only the answer to the newest query, while the panel is open.
        if (typeof typed.seq !== 'number' || !Array.isArray(typed.groups)) return false;
        if (typed.seq !== this.changesSeq - 1 || !this.changesOpen.peek()) return true;
        this.sessionChanges.value = {
          groups: typed.groups,
          history: isRecord(typed.history) ? typed.history : { older: false, loadingOlder: false },
        };
        return true;
      }
      case 'models': {
        // SPEC-CFG-07 (issue 204): the entries that are entries (models.ts).
        const answer = modelsAnswerOf(message);
        if (!answer) return false;
        // Never back to an older query's answer (issue 218): the host answers the newest query only,
        // and a message that comes late is dropped here too. The same seq again is the lists changing.
        // An answer to a query this page never sent is none of its.
        const previous = this.modelsAnswer.peek();
        if (answer.seq >= this.modelsSeq) return true;
        if (previous !== undefined && answer.seq < previous.seq) return true;
        this.modelsAnswer.value = answer;
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * The draft `addDraft` appends to: the one a recalled message replaced while an unedited recall
   * shows (SPEC-CHAT-18), else the input box's.
   */
  draftToAppendTo(): string {
    return this.recalling() ? this.recall.draft : this.draft.peek();
  }

  /** Text the host hands over goes after the draft (`addDraft`, Fix with OpenCode). */
  private appendDraft(text: string): void {
    // An unedited recalled message shows: the text goes after the draft it kept, and the recall
    // ends (SPEC-CHAT-18).
    if (this.recalling()) {
      const kept = this.recall.draft;
      this.recall = NOT_RECALLING;
      this.draft.value = kept === '' ? text : `${kept}\n\n${text}`;
      return;
    }
    this.draft.value = this.draft.value === '' ? text : `${this.draft.value}\n\n${text}`;
  }

  /**
   * Drops the chip at `index` (SPEC-CHAT-09); `focused`: its remove button had the focus, which
   * goes to the next chip's, else the one before, else the text area.
   */
  removeContextAt(index: number, focused: boolean): boolean {
    const items = this.contextItems.peek();
    if (!Number.isSafeInteger(index) || index < 0 || index >= items.length) return false;
    const kept = items.filter((_, at) => at !== index);
    batch(() => {
      this.contextItems.value = kept;
      if (focused) {
        this.chipFocus.value = {
          index: kept.length === 0 ? -1 : Math.min(index, kept.length - 1),
          count: (this.chipFocus.peek()?.count ?? 0) + 1,
        };
      }
    });
    return true;
  }

  /** An unedited recalled message shows in the input box (SPEC-CHAT-18). */
  private recalling(): boolean {
    return this.recall.position >= 0 && this.draft.peek() === this.recall.shown;
  }

  /**
   * What `send` posts, if the draft can be sent now: not empty, not too long, connected and no
   * send on its way. Marks it as on its way. While the session works it goes to the queue (the
   * host sends it with `delivery: "queue"`, SPEC-CHAT-05). While messages are held and `held` is
   * not given, the queue asks first (SPEC-CHAT-07, decision 2.1 of #15) and nothing is posted.
   */
  takeSend(maxLength: number, held?: HeldChoice): SendRequest | undefined {
    const sessionID = this.sessionID.peek();
    const text = this.draft.peek();
    const session = this.session.peek();
    if (
      sessionID === undefined ||
      this.sending.peek() ||
      this.retrying.peek() ||
      this.continuing.peek() ||
      session?.presence !== 'known' ||
      subagentLocked(session) ||
      this.connection.peek()?.state !== 'connected' ||
      text.trim() === '' ||
      text.length > maxLength
    ) {
      return undefined;
    }
    if (held === undefined && session.held === true && session.queue !== undefined) {
      this.heldQuestion.value = true;
      return undefined;
    }
    batch(() => {
      this.sending.value = true;
      this.actionError.value = undefined;
      this.heldQuestion.value = false;
    });
    this.sentText = text;
    // SPEC-CHAT-09: the chips go with it, also to the queue (SPEC-CHAT-05); the host checks each
    // again. They leave the row only once the result says the send (or the queueing) worked.
    const items = [...this.contextItems.peek()];
    this.sentItems = items;
    // SPEC-CHAT-08: OpenCode's command of a clashing name, if that is what the list gave.
    const command = splitSlash(text)?.name;
    return {
      type: 'send',
      sessionID,
      text,
      ...(held === undefined ? {} : { held }),
      ...(items.length > 0 ? { contextItems: items } : {}),
      ...(command !== undefined && command === this.slashPick
        ? { slash: 'opencode' as const }
        : {}),
    };
  }

  /** An Edit or Remove of the queued message `id` is on its way (SPEC-CHAT-05). */
  markQueueBusy(id: string, action: QueueAction): void {
    this.queueAsked.set(id, action);
    this.queueBusy.value = new Map(this.queueBusy.value).set(id, action);
  }

  /**
   * The host's answer to an Edit, a Remove, "Remove all" or "Send queue now": the message it names
   * (else the card's buttons) stops waiting, and a screen reader hears that a removal worked.
   */
  private queueResult(result: { ok: boolean; item?: string; card?: true }): void {
    let said: string | undefined;
    const texts = this.strings.peek()?.queue;
    if (typeof result.item === 'string') {
      const asked = this.queueAsked.get(result.item);
      this.queueAsked.delete(result.item);
      if (this.queueBusy.peek().has(result.item)) {
        const next = new Map(this.queueBusy.peek());
        next.delete(result.item);
        this.queueBusy.value = next;
      }
      if (result.ok && asked === 'remove') said = texts?.removed;
    } else if (result.card === true) {
      // Only the result of the card's own action ends its wait: a result that names no item may be
      // that of an Edit or Remove refused before it knew one, while "Remove all" is still on its way.
      const asked = this.queueCardBusy.peek();
      this.queueCardBusy.value = undefined;
      if (result.ok && asked === 'removeAll') said = texts?.removedAll;
    }
    if (said !== undefined)
      this.inputSaid.value = { text: said, count: this.inputSaid.peek().count + 1 };
  }

  /**
   * The question about held messages closes once none is held, and a message that left the queue
   * (sent, removed, or edited) takes its busy mark with it.
   */
  private pruneQueue(): void {
    const session = this.session.peek();
    if (this.heldQuestion.peek() && session?.held !== true) this.heldQuestion.value = false;
    if (this.queueCardBusy.peek() !== undefined && (session?.queue?.length ?? 0) === 0) {
      this.queueCardBusy.value = undefined;
    }
    const busy = this.queueBusy.peek();
    if (busy.size === 0) return;
    const queued = new Set((session?.queue ?? []).map((item) => item.id));
    if ([...busy.keys()].every((id) => queued.has(id))) return;
    this.queueBusy.value = new Map([...busy].filter(([id]) => queued.has(id)));
  }
}

/** What an Edit or Remove of a queued message is (SPEC-CHAT-05). */
export type QueueAction = 'edit' | 'remove';

/** The `send` message `takeSend` gives (SPEC-CHAT-05). */
export interface SendRequest {
  type: 'send';
  sessionID: string;
  text: string;
  held?: HeldChoice;
  /** The chips of the row (SPEC-CHAT-09); none when the row is empty. */
  contextItems?: ContextItem[];
  /** OpenCode's command of a clashing name, chosen from the list (SPEC-CHAT-08). */
  slash?: 'opencode';
}

/**
 * A message of the host as the page keeps it (SPEC-CHAT-09, issue 195): the chips of a sent message are
 * read like any other input (`viewChipsOf`: the ones that are chips, at most 200, in order), so a
 * list without one is no `context` at all. A message without chips is the same object.
 */
export function readMessage(message: ViewMessage): ViewMessage {
  if (message.context === undefined) return message;
  const { context: raw, ...rest } = message;
  const context = viewChipsOf(raw);
  return context ? { ...rest, context } : rest;
}

/**
 * The slash commands of a host message (SPEC-CHAT-08): the entries that are commands, each name
 * once per source; undefined if it sent no list.
 */
export function slashCommandsOf(value: unknown): ViewSlashCommand[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const commands: ViewSlashCommand[] = [];
  for (const raw of value as unknown[]) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name === '') continue;
    if (raw.source !== 'client' && raw.source !== 'opencode') continue;
    const key = `${raw.source}:${raw.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    commands.push(
      typeof raw.description === 'string'
        ? { name: raw.name, description: raw.description, source: raw.source }
        : { name: raw.name, source: raw.source },
    );
  }
  return commands;
}

/**
 * What `chipText` and `chipSpoken` read of a chip: a `ContextItem` of the input row, or a `ViewChip`
 * of a sent message (no URI, no badges).
 */
export interface ChipFacts {
  kind: ContextItem['kind'];
  label: string;
  start?: number;
  end?: number;
  ignored?: true;
  unsaved?: true;
  sensitive?: true;
}

/**
 * What a chip names, as the chip shows it: the label, a selection's lines after it (`src/a.ts:3-10`,
 * one line `src/a.ts:3`), an agent with `@` (SPEC-CHAT-09).
 */
export function chipText(item: ChipFacts): string {
  if (item.kind === 'agent') return `@${item.label}`;
  if (item.kind !== 'selection' || item.start === undefined || item.end === undefined) {
    return item.label;
  }
  return item.start === item.end
    ? `${item.label}:${String(item.start)}`
    : `${item.label}:${String(item.start)}-${String(item.end)}`;
}

/**
 * What a chip names in words: the accessible name of its remove button ("Remove {0}") and the
 * announcement when it is added. A selection by its lines, an agent as a subagent, then its badges,
 * so a screen reader hears them too: ".env, ignored, sensitive", "a.ts, lines 3 to 10, unsaved".
 */
export function chipSpoken(item: ChipFacts, strings: ContextStrings, language: string): string {
  if (item.kind === 'agent') return format(strings.agent, item.label);
  const number = (value: number) => value.toLocaleString(language);
  const named =
    item.kind !== 'selection' || item.start === undefined || item.end === undefined
      ? item.label
      : item.start === item.end
        ? format(strings.line, item.label, number(item.start))
        : format(strings.lines, item.label, number(item.start), number(item.end));
  const badges = [
    ...(item.ignored === true ? [strings.ignored] : []),
    ...(item.unsaved === true ? [strings.unsaved] : []),
    ...(item.sensitive === true ? [strings.sensitive] : []),
  ];
  return [named, ...badges].join(', ');
}

/**
 * The draft after `sent` went out: empty if it is still that text, the rest if the user typed on
 * after it, unchanged if the user changed what was sent.
 */
export function withoutSent(draft: string, sent: string): string {
  if (draft === sent) return '';
  if (draft.startsWith(sent)) return draft.slice(sent.length).trimStart();
  return draft;
}

/**
 * The agent list of a host message (SPEC-CFG-07, issue 188): the entries that have a name, and `more`
 * only as a whole number from 1; undefined if it sent none. An empty list stays a list (the empty
 * picker).
 */
export function agentListOf(value: unknown): ViewAgentList | undefined {
  if (!isRecord(value) || !Array.isArray(value.list)) return undefined;
  const list: ViewAgentList['list'] = [];
  for (const raw of value.list as unknown[]) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name === '') continue;
    list.push(
      typeof raw.description === 'string'
        ? { name: raw.name, description: raw.description }
        : { name: raw.name },
    );
  }
  const more = value.more;
  return typeof more === 'number' && Number.isInteger(more) && more > 0 ? { list, more } : { list };
}
