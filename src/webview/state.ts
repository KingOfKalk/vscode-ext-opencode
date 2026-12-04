// The state of the webview app: what the host sent (`init`, then `patch`), as signals, plus the
// view state the webview keeps itself (draft, scroll anchor; SPEC-CHAT-06) and the blocks the
// user expanded or collapsed (SPEC-CHAT-04).
import { batch, signal } from '@preact/signals';
import {
  type ChatStrings,
  type HostMessage,
  PROTOCOL,
  type SavedState,
  type ScrollAnchor,
  type ThemeKind,
  type ViewConnection,
  type ViewHistory,
  type ViewMessage,
  type ViewSession,
} from '../chat/protocol';
import { type FormDraft, restoredDraft } from './formModel';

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
  if (Array.isArray(value.contextItems)) restored.contextItems = value.contextItems as unknown[];
  if (isRecord(value.forms)) {
    const forms: Record<string, FormDraft> = {};
    for (const [id, raw] of Object.entries(value.forms)) {
      const draft = restoredDraft(raw);
      // The IDs are OpenCode's: letters, digits, `_` and `-`; nothing else is a form of it.
      if (draft && /^[\w-]{1,256}$/.test(id)) forms[id] = draft;
    }
    restored.forms = forms;
  }
  return restored;
}

/**
 * What `setState` keeps: the state the host hears of (`stateSaved`), and what the user did on the
 * form cards that wait, by form ID. The forms stay in the webview: answers never go to the host
 * before Submit, nor into its log (SPEC-PLAT-04).
 */
export type KeptState = SavedState & { forms?: Record<string, FormDraft> };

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
  readonly contextItems = signal<unknown[]>([]);
  /** Where to scroll to once the history has rendered; taken by the history. */
  readonly scrollAnchor = signal<ScrollAnchor | undefined>(undefined);
  /** The host asked for focus in the input box (`focusInput`), maybe before it exists. */
  readonly focusRequest = signal(0);
  /** The last focus request the input box carried out: each one focuses once, not on a remount. */
  focusHandled = 0;
  /**
   * The input box or the activity row's Stop had the focus when it went: what replaces it takes
   * the focus.
   */
  focusLost = false;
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
  /** The display language, for `lang`. */
  readonly language = signal('en');

  /**
   * What the user did on the form cards that wait, by form ID (SPEC-PERM-05): kept by `setState`,
   * so a hidden chat editor shows it again; a form that went takes its draft with it.
   */
  readonly formDrafts = signal<ReadonlyMap<string, FormDraft>>(new Map());

  constructor(saved: Partial<KeptState> = {}) {
    this.draft.value = saved.draft ?? '';
    this.contextItems.value = saved.contextItems ?? [];
    this.scrollAnchor.value = saved.scrollAnchor;
    this.formDrafts.value = new Map(Object.entries(saved.forms ?? {}));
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
      contextItems: this.contextItems.value,
    };
    if (anchor) state.scrollAnchor = anchor;
    if (forms && this.formDrafts.value.size > 0) {
      state.forms = Object.fromEntries(this.formDrafts.value);
    }
    return state;
  }

  /** Keeps what the user did on the card of form `id`. */
  setFormDraft(id: string, draft: FormDraft): void {
    this.formDrafts.value = new Map(this.formDrafts.value).set(id, draft);
  }

  /** Drops the drafts of forms that no longer wait (answered, dismissed or gone), once connected. */
  private pruneFormDrafts(): void {
    const drafts = this.formDrafts.peek();
    // While not connected the list of what waits may be stale: nothing is dropped.
    if (drafts.size === 0 || this.connection.peek()?.state !== 'connected') return;
    const waiting = new Set(
      (this.session.peek()?.pending ?? [])
        .filter((item) => item.kind === 'question')
        .map((item) => item.id),
    );
    if ([...drafts.keys()].every((id) => waiting.has(id))) return;
    this.formDrafts.value = new Map([...drafts].filter(([id]) => waiting.has(id)));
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
            this.scrollAnchor.value = undefined;
            this.expanded.value = new Map();
            this.showAll.value = new Set();
            this.formDrafts.value = new Map();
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
        });
        return true;
      case 'patch':
        batch(() => {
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
        this.draft.value =
          this.draft.value === '' ? typed.text : `${this.draft.value}\n\n${typed.text}`;
        return true;
      case 'result':
        batch(() => {
          if (typed.action === 'send') {
            // SPEC-CHAT-06: the draft loses the text sent, only after a send that worked.
            const sent = typeof typed.text === 'string' ? typed.text : this.sentText;
            if (typed.ok && sent !== undefined)
              this.draft.value = withoutSent(this.draft.value, sent);
            this.sending.value = false;
            this.sentText = undefined;
          }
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
      default:
        return false;
    }
  }

  /**
   * What `send` posts, if the draft can be sent now: not empty, not too long, connected, the
   * session idle and no send on its way. Marks it as on its way.
   */
  takeSend(maxLength: number): { type: 'send'; sessionID: string; text: string } | undefined {
    const sessionID = this.sessionID.peek();
    const text = this.draft.peek();
    if (
      sessionID === undefined ||
      this.sending.peek() ||
      this.retrying.peek() ||
      this.continuing.peek() ||
      this.session.peek()?.presence !== 'known' ||
      this.session.peek()?.busy === true ||
      this.connection.peek()?.state !== 'connected' ||
      text.trim() === '' ||
      text.length > maxLength
    ) {
      return undefined;
    }
    batch(() => {
      this.sending.value = true;
      this.actionError.value = undefined;
    });
    this.sentText = text;
    return { type: 'send', sessionID, text };
  }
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
