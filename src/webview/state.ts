// The state of the webview app: what the host sent (`init`, then `patch`), as signals, plus the
// view state the webview keeps itself (draft, scroll anchor; SPEC-CHAT-06) and the blocks the
// user expanded or collapsed (SPEC-CHAT-04).
import { batch, signal } from '@preact/signals';
import {
  type ChatStrings,
  type ContextItem,
  type HeldChoice,
  type HostMessage,
  MAX_FEEDBACK_LENGTH,
  PROTOCOL,
  type ResolvePathsMessage,
  type SavedState,
  type ScrollAnchor,
  type ThemeKind,
  type ViewConnection,
  type ViewHistory,
  type ViewMessage,
  type ViewSession,
} from '../chat/protocol';
import { type FormDraft, restoredDraft } from './formModel';
import { contextItemsOf } from '../chat/contextItems';
import { NOT_RECALLING, type Recall } from './input/recall';
import { fingerprint, messageCandidates } from './paths';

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

/** `{0}` and on in a text of `ChatStrings`. */
export function format(template: string, ...args: string[]): string {
  return template.replace(/\{(\d+)\}/g, (match, index: string) => args[Number(index)] ?? match);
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
  /** Where to scroll to once the history has rendered; taken by the history. */
  readonly scrollAnchor = signal<ScrollAnchor | undefined>(undefined);
  /** The host asked for focus in the input box (`focusInput`), maybe before it exists. */
  readonly focusRequest = signal(0);
  /** The last focus request the input box carried out: each one focuses once, not on a remount. */
  focusHandled = 0;
  /**
   * The header's agent or the Command Palette (`run` `selectAgent`) asks for the agent picker's list
   * (SPEC-CFG-07); the picker opens it on every increase.
   */
  readonly agentPickerRequest = signal(0);
  /**
   * The input box or the activity row's Stop had the focus when it went: what replaces it takes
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
  /** Why the last send, stop or retry failed, until the next one works. */
  readonly actionError = signal<string | undefined>(undefined);
  /** OpenCode's refusal of the answer to a form field (SPEC-PERM-05): its card shows it there. */
  readonly formError = signal<FormError | undefined>(undefined);
  /** A Retry or "Compact and retry" is on its way; its `result` ends it. Its buttons wait. */
  readonly retrying = signal(false);
  /** A Continue of an interrupted session is on its way (SPEC-INST-07); its `result` ends it. */
  readonly continuing = signal(false);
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

  constructor(saved: Partial<KeptState> = {}) {
    this.draft.value = saved.draft ?? '';
    this.contextItems.value = saved.contextItems ?? [];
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
    this.expanded.value = new Map(this.expanded.value).set(block, open);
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
            this.recall = NOT_RECALLING;
            this.scrollAnchor.value = undefined;
            this.expanded.value = new Map();
            this.showAll.value = new Set();
            this.formDrafts.value = new Map();
            this.feedbackDrafts.value = new Map();
            this.fileLinks.value = new Map();
            this.askedPaths.clear();
            this.queueBusy.value = new Map();
            this.queueCardBusy.value = undefined;
            this.queueAsked.clear();
          }
          this.sessionID.value = typed.sessionID;
          this.language.value = typed.language;
          this.strings.value = typed.strings;
          this.theme.value = typed.theme;
          this.session.value = typed.session;
          this.connection.value = typed.connection;
          this.history.value = typed.history ?? { older: false, loadingOlder: false };
          this.messages.value = typed.messages;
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
          if (typed.messages || typed.order) {
            const byId = new Map(this.messages.value.map((item) => [item.id, item]));
            // Without an order the host added nothing; a new message goes last all the same.
            const order = typed.order ?? [
              ...byId.keys(),
              ...(typed.messages ?? []).map((item) => item.id).filter((id) => !byId.has(id)),
            ];
            for (const item of typed.messages ?? []) byId.set(item.id, item);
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
        // An unedited recalled message shows: the text goes after the draft it kept, and the
        // recall ends (SPEC-CHAT-18).
        if (this.recalling()) {
          const kept = this.recall.draft;
          this.recall = NOT_RECALLING;
          this.draft.value = kept === '' ? typed.text : `${kept}\n\n${typed.text}`;
          return true;
        }
        this.draft.value =
          this.draft.value === '' ? typed.text : `${this.draft.value}\n\n${typed.text}`;
        return true;
      case 'result':
        batch(() => {
          if (typed.action === 'send') {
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
    return held === undefined
      ? { type: 'send', sessionID, text }
      : { type: 'send', sessionID, text, held };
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
