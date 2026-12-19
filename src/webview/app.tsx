// The chat editor app (SPEC-CHAT-02): header, history and input box, rendered from what the host
// sends. Every text from outside (titles, messages) is a text node: Preact escapes it, nothing is
// set as HTML (SPEC-CHAT-03 AC-3); Markdown is rendered from markdown-it's tokens (markdown.tsx).
// Buttons run contributed commands through the host (FR-UI-01); the commands that act in the
// history come back as `run` and are carried out here. Every element carries its stable ID and
// state (elements.ts, docs/ui-elements.md); classes are for styling only, prefixed `oc-`, and
// never name a state.
import { useSignalEffect } from '@preact/signals';
import { render } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  MAX_PROMPT_LENGTH,
  PROTOCOL,
  rangeKey,
  SHOWN_CHANGES,
  type RunMessage,
  splitRange,
  type ViewMessage,
  type ViewPending,
  type ViewRetry,
  type ViewSubagentBlockStatus,
  type ViewTool,
  type ViewTurnChanges,
  WEBVIEW_ACTIONS,
  type WebviewAction,
} from '../chat/protocol';
import type { DisplayStatus } from '../store/status';
import { UnattendedBadge } from './approval';
import { blockKey, panelTarget } from './blocks';
import { CHANGE_OF, changeRef, discardBlock, openDiffBlock, TURN_OF } from './changes';
import { rowReviews, TASK_OF } from './taskResult';
import { CHANGES_PANEL_ID, ChangesPanel } from './changesPanel';
import { postCommand } from './commands';
import { focusedDiagram, toggleDiagram } from './diagram';
import { elementProps } from './elements';
import { type HistoryControls, History } from './history';
import { CODE_OF, FILE_OF, type MarkdownContext, plainText } from './markdown';
import { Codicon } from './codicon';
import { FormCard, formName } from './form';
import { heldKeys } from './held-keys';
import { keepSessionKeys, trackPageFocus } from './page-keys';
import { HeaderMeta } from './pickers';
import { hostFocus } from './host-focus';
import { InputBox, reportFocus } from './input/inputBox';
import { removeChip } from './input/chips';
import type { CompletionSource } from './input/completion';
import {
  completionSources,
  inputSlots,
  type SlotsFactory,
  type SourcesFactory,
} from './input/slots';
import type { FormDraft } from './formModel';
import type { PartsContext } from './parts';
import {
  answerFocused,
  cardKey,
  cardsIn,
  focusCard,
  focusNextCard,
  GRANT_SETTLE_MS,
  PermissionCard,
  permissionName,
  REQUEST_ATTRIBUTE,
  requestsOf,
  revealFocus,
} from './permission';
import { QueueCard, queueCount } from './queue';
import { ReviewCard, reviewName } from './review';
import { pillShows } from './agents';
import { endedText, hasEnded, ParentLine } from './subagent';
import { TodoLine, todoAnnouncement } from './todo';
import { counted } from './format';
import { ChatState, format, restoredState, type WebviewApi } from './state';

/** SPEC-CHAT-06: the host hears of a changed view state this long after the last change. */
export const SAVE_DELAY_MS = 300;

/** SPEC-CHAT-18: the announcement of a recalled message comes this long after the last arrow key. */
export const RECALL_SAY_DELAY_MS = 150;

interface Props {
  state: ChatState;
  api: WebviewApi;
  /** Called after any change of the view state: the draft or the scroll position. */
  changed: () => void;
  /** What the app can do with the history: jump to the latest, read the scroll anchor. */
  controls: { current: HistoryControls };
  /** The completion sources of the input box (input/slots.tsx). */
  sources: readonly CompletionSource[];
  /** Fills the slots of the input box (input/slots.tsx). */
  slots: SlotsFactory;
  /** What the parts need of the app: the diff boxes of the review cards (issue 358). */
  context?: PartsContext;
}

/**
 * "Changes (n)" of the header (SPEC-CHG-02 per session, issue 254): opens or closes the session's changes
 * panel (`opencode.review.showChanges`); n counts the distinct files of the loaded turns. None at 0.
 * At 480 px and less only its icon shows; its text stays its name.
 */
function ChangesButton({ state, api }: Pick<Props, 'state' | 'api'>) {
  const button = useRef<HTMLButtonElement>(null);
  const focus = state.changesButtonFocus.value;
  useEffect(() => {
    if (focus > 0) button.current?.focus();
  }, [focus]);
  const session = state.session.value;
  const strings = state.strings.value?.changes?.panel;
  const count = session?.changes ?? 0;
  if (!session || !strings || !Number.isSafeInteger(count) || count <= 0) return null;
  const open = state.changesOpen.value;
  const label = format(strings.button, count.toLocaleString(state.language.value));
  return (
    <button
      ref={button}
      {...elementProps('chat.changes-button', open ? 'expanded' : undefined)}
      class="oc-icon-button oc-diff-toggle oc-changes-button"
      type="button"
      aria-label={label}
      title={label}
      aria-expanded={open ? 'true' : 'false'}
      aria-controls={open ? CHANGES_PANEL_ID : undefined}
      onClick={() => postCommand(api, session.id, WEBVIEW_ACTIONS.showChanges)}
    >
      <Codicon id="chat.changes-button-icon" name="diff-multiple" />
      <span {...elementProps('chat.changes-button-text')} class="oc-changes-button-text">
        {label}
      </span>
    </button>
  );
}

/**
 * The warning of saved edit approvals (SPEC-PERM-06, issue 360): while the session is in review mode
 * "per change" and its project has saved approvals that allow edits, OpenCode allows those edits
 * without asking, so they never reach a review card. Show and Remove run the host's commands for
 * the chat's session (Remove asks first, in a modal of the host). A failed read says so instead,
 * without the buttons. The text wraps; the buttons wrap below it in a narrow editor.
 */
function SavedEditWarning({ state, api }: Pick<Props, 'state' | 'api'>) {
  const session = state.session.value;
  const strings = state.strings.value?.savedEdits;
  const saved = session?.savedEdits;
  if (!session || !strings || !saved) return null;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (saved.state === 'found' && (!valid(saved.count) || !valid(saved.first ?? 0))) return null;
  const language = state.language.value;
  const text =
    saved.state === 'failed'
      ? strings.failed
      : saved.first === undefined
        ? format(strings.found, saved.count.toLocaleString(language))
        : format(
            strings.foundFirst,
            saved.count.toLocaleString(language),
            saved.first.toLocaleString(language),
          );
  return (
    <div
      {...elementProps('chat.saved-edit-warning', saved.state)}
      class="oc-saved-edits"
      role="status"
    >
      <span {...elementProps('chat.saved-edit-text')} class="oc-saved-edits-text">
        <Codicon id="chat.saved-edit-icon" name="warning" />
        {text}
      </span>
      {saved.state === 'found' && (
        <button
          {...elementProps('chat.saved-edit-show')}
          class="oc-button oc-secondary-button"
          type="button"
          title={strings.showHint}
          onClick={() => postCommand(api, session.id, WEBVIEW_ACTIONS.showSavedEditApprovals)}
        >
          {strings.show}
        </button>
      )}
      {saved.state === 'found' && saved.count > 0 && (
        <button
          {...elementProps('chat.saved-edit-remove')}
          class="oc-button oc-secondary-button"
          type="button"
          title={strings.removeHint}
          onClick={() => postCommand(api, session.id, WEBVIEW_ACTIONS.removeSavedEditApprovals)}
        >
          {strings.remove}
        </button>
      )}
    </div>
  );
}

function Header({ state, api }: Props) {
  const session = state.session.value;
  const connection = state.connection.value;
  const strings = state.strings.value;
  if (!session || !strings) return null;
  return (
    <header {...elementProps('chat.header')} class="oc-header">
      <div {...elementProps('chat.header-line')} class="oc-header-line">
        <h1 {...elementProps('chat.title')} class="oc-title">
          {session.title}
        </h1>
        <span {...elementProps('chat.status', session.status)} class="oc-status">
          <Codicon id="chat.status-icon" name={session.icon} />
          <span {...elementProps('chat.status-text')}>{session.statusText}</span>
        </span>
        {/* SPEC-PERM-04, FR-PERM-07: the session runs unattended, in the warning colour. */}
        <UnattendedBadge session={session} strings={strings} />
        {/* SPEC-CHAT-02, SPEC-CFG-07: "model · agent", buttons that open the pickers. */}
        <HeaderMeta state={state} session={session} strings={strings} api={api} />
        <ChangesButton state={state} api={api} />
        {/* SPEC-SES-02, decision 7.1: Rename, Compact, Saved approvals and Delete; the host shows the menu. */}
        {session.presence === 'known' && strings.sessionActions !== undefined && (
          <button
            {...elementProps('chat.session-actions')}
            class="oc-icon-button oc-session-actions"
            type="button"
            aria-label={strings.sessionActions}
            title={strings.sessionActions}
            onClick={() => postCommand(api, session.id, WEBVIEW_ACTIONS.sessionActions)}
          >
            <Codicon id="chat.session-actions-icon" name="ellipsis" />
          </button>
        )}
      </div>
      {/* SPEC-SUB-06: "Subagent <agent> of <parent>" in the chat editor of a subagent. */}
      <ParentLine session={session} strings={strings} api={api} />
      {session.folder !== undefined && (
        <div {...elementProps('chat.folder')} class="oc-folder">
          {format(strings.folder, session.folder)}
        </div>
      )}
      {/* SPEC-PERM-06 (issue 360): saved approvals that let edits past the review cards. */}
      <SavedEditWarning state={state} api={api} />
      {connection && connection.state !== 'connected' && (
        <div
          {...elementProps('chat.connection', connection.state)}
          class="oc-connection"
          role="status"
        >
          <span {...elementProps('chat.connection-text')}>{connection.text}</span>
          {connection.retry && (
            <button
              {...elementProps('chat.retry')}
              class="oc-button"
              type="button"
              onClick={() =>
                api.postMessage({
                  type: 'command',
                  command: WEBVIEW_ACTIONS.retry.command,
                  sessionID: session.id,
                })
              }
            >
              {strings.retry}
            </button>
          )}
        </div>
      )}
      {/* SPEC-CHAT-13 (issue 392): the agent's todo list, a line under the header that opens. */}
      {session.presence === 'known' && <TodoLine state={state} api={api} session={session} />}
    </header>
  );
}

/** The buttons that send a failed message again (SPEC-CHAT-16). */
const RETRY_ACTIONS: ReadonlySet<WebviewAction> = new Set([
  WEBVIEW_ACTIONS.retryMessage,
  WEBVIEW_ACTIONS.compactAndRetry,
]);

/** The buttons of the revert (SPEC-CHG-07): one at a time, until the host's `revert` result. */
const REVERT_ACTIONS: ReadonlySet<WebviewAction> = new Set([
  WEBVIEW_ACTIONS.revert,
  WEBVIEW_ACTIONS.undoRevert,
]);

/**
 * A message, a Retry or a Continue waits for its result (SPEC-CHG-07, issue 354): the revert
 * buttons are inert meanwhile, as the host refuses a revert until OpenCode has answered the
 * message. `now` reads the signals without subscribing (in a click).
 */
function messageOnItsWay(state: ChatState, now = false): boolean {
  const read = (one: { value: boolean; peek(): boolean }) => (now ? one.peek() : one.value);
  return read(state.sending) || read(state.retrying) || read(state.continuing);
}

/** Statuses during which an answer is under way (SPEC-API-06). */
const ANSWERING: readonly DisplayStatus[] = [
  'working',
  'waiting-permission',
  'waiting-answer',
  'waiting-review',
];

/** The assistant messages of the last turn: those after the last user message. */
function lastTurn(messages: readonly ViewMessage[]): ViewMessage[] {
  const start = messages.findLastIndex((message) => message.role === 'user');
  return messages.slice(start + 1).filter((message) => message.role === 'assistant');
}

/** "Answer finished", with the number of files the turn changed. */
function finished(strings: ChatStrings, turn: readonly ViewMessage[], language: string): string {
  const files = new Set(turn.flatMap((message) => message.files ?? []));
  if (files.size === 0) return strings.answerFinished;
  return counted(strings.answerFinishedFiles, files.size, language);
}

/**
 * The polite live region of SPEC-PLAT-03: "OpenCode is answering" when an answer starts, a short
 * summary when it ends, and errors; never the streaming text. With a screen reader
 * (`vscode-using-screen-reader` on the body), the finished answer is read once.
 */
function Announcer({ state }: { state: ChatState }) {
  const [said, setSaid] = useState({ text: '', count: 0 });
  // What the effects below say in one patch is one announcement, in the order they said it: the later
  // writer appends, it never replaces what the screen reader has not read yet.
  // The effects of one patch run one after the other, before any microtask: a flag that a microtask
  // clears says that a writer already said something in this patch.
  const patch = useRef(false);
  const say = (texts: string[]) => {
    if (texts.length === 0) return;
    const text = texts.join(' ');
    const appended = patch.current;
    if (!appended) {
      patch.current = true;
      queueMicrotask(() => {
        patch.current = false;
      });
    }
    setSaid((previous) => ({
      text: appended && previous.text !== '' ? `${previous.text} ${text}` : text,
      count: previous.count + 1,
    }));
  };
  const last = useRef<DisplayStatus | undefined>(undefined);
  const stopping = useRef(false);
  const compacting = useRef<boolean | undefined>(undefined);
  /** The todo call last seen; null: none; undefined: no session state yet. */
  const todoSeen = useRef<{ message: string; call: string } | null | undefined>(undefined);
  useSignalEffect(() => {
    const session = state.session.value;
    const strings = state.strings.value;
    if (!session || !strings) return;
    // SPEC-SES-02: a compaction says so when it starts and when it ends, whoever started it (the
    // `...` menu, the TUI, OpenCode itself). Nothing on the first state of a restored editor.
    const compactingBefore = compacting.current;
    const compactingNow = session.compacting === true;
    compacting.current = compactingNow;
    const compactionTexts: string[] = [];
    if (compactingBefore !== undefined) {
      if (compactingNow && !compactingBefore && strings.compacting !== undefined) {
        compactionTexts.push(strings.compacting);
      }
      const ended = session.compaction === 'ended' ? strings.compacted : strings.notCompacted;
      if (!compactingNow && compactingBefore && ended !== undefined) compactionTexts.push(ended);
    }
    // SPEC-CHAT-13 (issue 392): "Todo list updated: 3 of 7 done" once per new `todowrite` call that
    // ended while the editor is open (`live`); not for an older call that a revert brought back
    // (message IDs ascend), nor on the first state of a restored editor.
    const todoNow = session.todo;
    const todoBefore = todoSeen.current;
    todoSeen.current = todoNow ? { message: todoNow.message, call: todoNow.call } : null;
    const todoTexts: string[] = [];
    if (
      todoBefore !== undefined &&
      todoNow !== undefined &&
      todoNow.live === true &&
      strings.todo !== undefined &&
      (todoBefore === null ||
        (todoNow.call !== todoBefore.call && todoNow.message >= todoBefore.message))
    ) {
      todoTexts.push(todoAnnouncement(todoNow, strings.todo, state.language.peek()));
    }
    const before = last.current;
    last.current = session.status;
    const stoppedBefore = stopping.current;
    stopping.current = session.stopping === true;
    // Nothing on the first status (a restored or reopened editor).
    if (before === undefined) return;
    const texts: string[] = [];
    const was = ANSWERING.includes(before);
    const is = ANSWERING.includes(session.status);
    // SPEC-CHAT-07: once per Stop, whichever button or key started it. A change of the status in
    // the same patch is said too, after it ("Stopping... The answer was stopped").
    if (session.stopping && !stoppedBefore) texts.push(strings.stopping);
    if (before !== session.status && is && !was) {
      texts.push(strings.answering);
    } else if (before !== session.status && was && !is) {
      const turn = lastTurn(state.messages.peek());
      let text: string;
      if (session.status === 'error') text = strings.answerFailed;
      else if (session.status === 'cancelled' || session.status === 'interrupted')
        text = strings.answerStopped;
      else {
        text = finished(strings, turn, state.language.peek());
        if (document.body.classList.contains('vscode-using-screen-reader')) {
          const answer = turn
            .flatMap((message) => message.parts ?? [])
            .map((part) => (part.kind === 'text' ? plainText(part.text) : ''))
            .filter((part) => part !== '')
            .join('\n');
          if (answer !== '') text = `${text}. ${answer}`;
        }
      }
      texts.push(text);
    }
    texts.push(...compactionTexts, ...todoTexts);
    say([texts.join(' ')].filter((text) => text !== ''));
  });
  // SPEC-CHAT-18: the input box says which message the arrow keys recalled ("Message 2 of 5"),
  // and SPEC-CHAT-02 what its popup shows ("12 suggestions"), once the keys rest: a key held down
  // or a word typed fast says only where it stopped. It is a paragraph of its own
  // next to the answer's, so that it never replaces an announcement that is not read yet.
  const [recalled, setRecalled] = useState({ text: '', count: 0 });
  useSignalEffect(() => {
    const said = state.inputSaid.value;
    if (said.count === 0) return;
    const timer = setTimeout(
      () => setRecalled((previous) => ({ text: said.text, count: previous.count + 1 })),
      RECALL_SAY_DELAY_MS,
    );
    return () => clearTimeout(timer);
  });
  // SPEC-PERM-08, SPEC-SUB-03: a request that went without an answer from here leaves a note on
  // its tool call (or its subagent's row): said once, as its card went silently. SPEC-SUB-02 (issue 300):
  // the block of a subagent that ends says so once, "Subagent explore: Done"; only the block that
  // owns the child's newest run (`current`), so a resumed child is not said once per call; not for a
  // block that was already over when the editor opened. One effect, so that two things that
  // happen in one patch are said together and the later does not replace the earlier.
  const notes = useRef<Set<string> | undefined>(undefined);
  const blocks = useRef<Map<string, ViewSubagentBlockStatus> | undefined>(undefined);
  useSignalEffect(() => {
    const messages = state.messages.value;
    const strings = state.strings.value;
    if (!strings) return;
    const before = notes.current;
    const now = new Set<string>();
    const blocksBefore = blocks.current;
    const blocksNow = new Map<string, ViewSubagentBlockStatus>();
    const fresh: string[] = [];
    for (const message of messages) {
      for (const part of message.parts ?? []) {
        if (part.kind === 'tool' && part.subagentBlock?.current === true && strings.subagentBlock) {
          const block = part.subagentBlock;
          const key = `${message.id}/${part.id}`;
          blocksNow.set(key, block.status);
          const was = blocksBefore?.get(key);
          if (was !== undefined && !hasEnded(was) && hasEnded(block.status)) {
            fresh.push(endedText(block, strings, strings.subagentBlock));
          }
        }
        // An automatic approval (unattended, or a session grant, #86) is no news: the user chose
        // it, and a burst would flood the region.
        if (part.kind !== 'tool' || part.permissionNote === undefined) continue;
        // The notes of a review card (issue 358) follow the user's own Accept or Reject, or a card that
        // said itself: no news either.
        if (
          part.permissionNote === 'unattended' ||
          part.permissionNote === 'session-grant' ||
          part.permissionNote === 'review-waiting' ||
          part.permissionNote === 'accepted' ||
          part.permissionNote === 'rejected'
        ) {
          continue;
        }
        const key = `${message.id}/${part.id}/${part.permissionNote}`;
        now.add(key);
        if (before === undefined || before.has(key)) continue;
        const note = strings.permissionNotes[part.permissionNote];
        // SPEC-PERM-05: the questions of the `question` tool, answered or withdrawn elsewhere.
        if (part.questions !== undefined) {
          fresh.push(format(strings.form.noteAnnouncement, note));
          continue;
        }
        const call = part.target === undefined ? part.name : `${part.name} ${part.target}`;
        fresh.push(format(strings.permission.noteAnnouncement, note, call));
      }
    }
    // What the history had when the editor opened is not new.
    notes.current = before === undefined && messages.length === 0 ? undefined : now;
    blocks.current = blocksBefore === undefined && messages.length === 0 ? undefined : blocksNow;
    say(fresh.length === 0 ? [] : [fresh.join('. ')]);
  });
  return (
    <div
      {...elementProps('chat.announcer')}
      class="oc-visually-hidden"
      aria-live="polite"
      aria-atomic="false"
      aria-relevant="additions"
    >
      {said.text !== '' && (
        // A new element per announcement, so that the same text is read again.
        <p key={said.count} {...elementProps('chat.announcement')}>
          {said.text}
        </p>
      )}
      {recalled.text !== '' && (
        <p key={`recall-${String(recalled.count)}`} {...elementProps('chat.announcement')}>
          {recalled.text}
        </p>
      )}
    </div>
  );
}

/**
 * Seconds until a retry starts, counted down once a second (SPEC-CHAT-16) from the time left the
 * host sent: only the time since then is measured here.
 */
function RetryCountdown({ retry, strings }: { retry: ViewRetry; strings: ChatStrings }) {
  const deadline = useMemo(() => Date.now() + retry.remainingMs, [retry]);
  const left = () => Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  const [seconds, setSeconds] = useState(left);
  useEffect(() => {
    setSeconds(left());
    const timer = setInterval(() => setSeconds(left()), 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  return (
    <p {...elementProps('chat.retrying')} class="oc-pending-line">
      {format(strings.retrying, String(seconds), String(retry.attempt))}
    </p>
  );
}

/** More pending requests than this, and the pending area says how many (SPEC-PERM-08). */
const COUNT_FROM = 4;

/** How many requests the pending area shows: a card of several counts each (#98). */
function requestCount(pending: readonly ViewPending[]): number {
  return pending.reduce(
    (sum, item) => sum + (item.kind === 'permission' ? requestsOf(item).length : 1),
    0,
  );
}

/**
 * The pending area above the input box: OpenCode retrying by itself (SPEC-CHAT-16), a card per
 * permission request of the session or a subagent (SPEC-PERM-02, SPEC-SUB-03) in arrival order,
 * the requests of one step and tool on one card (#98), and a card per form or set of questions
 * (SPEC-PERM-05). With more than three requests it says how many. The cards scroll below the count
 * in an area of at most a few lines, which also gives way to the input box in a short window, so
 * no card or button is ever under the input box; a card that gets the focus is scrolled into view
 * (SPEC-PERM-08, #98).
 */
function PendingArea({ state, api, changed, context }: Props) {
  const session = state.session.value;
  const strings = state.strings.value;
  // A card that had the focus went (answered here or elsewhere): the card after it takes it, the
  // first when it was the last, or the input box when none is left.
  const lost = useRef<number | undefined>(undefined);
  const area = useRef<HTMLDivElement>(null);
  /** The cards of the last render, in order: where the card that went was. */
  const order = useRef<string[]>([]);
  const focusLost = useCallback((requestID: string) => {
    lost.current = Math.max(0, order.current.indexOf(requestID));
  }, []);
  /** The queue went with the focus in it (SPEC-CHAT-05): the first card, else the input box. */
  const queueFocusLost = useCallback(() => {
    lost.current = 0;
  }, []);
  /** What the user did on a card: kept with the draft, so a hidden tab keeps it. */
  const onDraft = useCallback(
    (id: string, draft: FormDraft) => {
      state.setFormDraft(id, draft);
      changed();
    },
    [state, changed],
  );
  /** The feedback typed on a permission card: kept with the draft too (issue 135). */
  const onFeedback = useCallback(
    (key: string, feedback: string) => {
      state.setFeedbackDraft(key, feedback);
      changed();
    },
    [state, changed],
  );
  const showError = useCallback((text: string) => {
    state.actionError.value = text;
  }, []);
  useLayoutEffect(() => {
    const all = area.current ? cardsIn(area.current) : [];
    order.current = all.map((card) => card.getAttribute(REQUEST_ATTRIBUTE) ?? '');
    const index = lost.current;
    if (index === undefined) return;
    lost.current = undefined;
    const next = all[index] ?? all[0];
    if (next) focusCard(next);
    else state.focusRequest.value++;
  });
  // SPEC-CHAT-05, -07: the queue, after the cards; an older host sends no queue strings.
  const queued = session && strings?.queue && queueCount(session) > 0 ? strings.queue : undefined;
  if (!session || !strings || (!session.retry && !session.pending && !queued)) return null;
  const pending = session.pending ?? [];
  const count = requestCount(pending);
  const connected = state.connection.value?.state === 'connected';
  const refusal = state.formError.value;
  return (
    <div {...elementProps('chat.pending-area')} ref={area} class="oc-pending">
      {session.retry && <RetryCountdown retry={session.retry} strings={strings} />}
      {count >= COUNT_FROM && (
        <p {...elementProps('chat.pending-count')} class="oc-pending-line oc-card-label">
          {format(strings.pendingCount, String(count))}
        </p>
      )}
      {(pending.length > 0 || queued) && (
        <div
          {...elementProps('chat.pending-cards')}
          class="oc-pending-cards"
          onFocusIn={revealFocus}
        >
          {pending.map((item) =>
            item.kind === 'review' ? (
              strings.reviewCard && (
                <ReviewCard
                  key={item.id}
                  item={item}
                  strings={strings}
                  texts={strings.reviewCard}
                  language={state.language.value}
                  sessionID={session.id}
                  connected={connected}
                  api={api}
                  context={context}
                  draft={state.feedbackDrafts.peek().get(cardKey(item))}
                  onDraft={onFeedback}
                  focusLost={focusLost}
                  showError={showError}
                />
              )
            ) : item.kind === 'permission' ? (
              <PermissionCard
                key={item.key ?? item.id}
                item={item}
                strings={strings}
                language={state.language.value}
                sessionID={session.id}
                connected={connected}
                api={api}
                draft={state.feedbackDrafts.peek().get(cardKey(item))}
                onDraft={onFeedback}
                focusLost={focusLost}
                showError={showError}
              />
            ) : (
              <FormCard
                key={item.id}
                item={item}
                strings={strings}
                sessionID={session.id}
                connected={connected}
                api={api}
                language={state.language.value}
                refusal={refusal?.form === item.id ? refusal : undefined}
                draft={state.formDrafts.peek().get(item.id)}
                onDraft={onDraft}
                focusLost={focusLost}
                showError={showError}
              />
            ),
          )}
          {queued && (
            <QueueCard
              state={state}
              api={api}
              session={session}
              texts={queued}
              connected={connected}
              focusLost={queueFocusLost}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** More new cards at once than this, and the announcer says how many requests wait instead. */
const ANNOUNCE_CARDS = 3;
/** A card that grows is said again once no request has joined it for this long (#98). */
export const ANNOUNCE_GROWN_MS = 1000;

/** The key of a card or question: it stays while the requests of a card come and go. */
const keyOf = (item: ViewPending) => item.key ?? item.id;

/**
 * The assertive live region (SPEC-PLAT-03): a new permission request or question interrupts, as
 * the session cannot go on without the user. A new card is said at once; a card that grows is said
 * again with its count once it has stopped growing for a second ("Permission needed: 30 requests:
 * read", #98), not on every request that joins it. More than three cards at once are said as the
 * number of requests that wait.
 */
function PendingAnnouncer({ state }: { state: ChatState }) {
  const [said, setSaid] = useState({ text: '', count: 0 });
  const known = useRef<{ cards: Set<string>; requests: Set<string> } | undefined>(undefined);
  /** The cards that grew since they were last said. */
  const grown = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useSignalEffect(() => {
    const session = state.session.value;
    const strings = state.strings.value;
    if (!session || !strings) return;
    const pending = session.pending ?? [];
    const before = known.current;
    const ids = (item: ViewPending) => (item.kind === 'permission' ? requestsOf(item) : [item.id]);
    known.current = {
      cards: new Set(pending.map(keyOf)),
      requests: new Set(pending.flatMap(ids)),
    };
    // What was pending when the editor opened is not new.
    if (before === undefined) return;
    const say = (items: ViewPending[], all: ViewPending[]) => {
      if (items.length === 0) return;
      const text =
        items.length > ANNOUNCE_CARDS
          ? format(strings.pendingCount, String(requestCount(all)))
          : items
              .map((item) =>
                item.kind === 'review'
                  ? reviewName(item, strings)
                  : item.kind === 'permission'
                    ? permissionName(item, strings)
                    : formName(item, strings),
              )
              .join('. ');
      setSaid((previous) => ({ text, count: previous.count + 1 }));
    };
    const fresh = pending.filter((item) => !before.cards.has(keyOf(item)));
    const growing = pending.filter(
      (item) => before.cards.has(keyOf(item)) && ids(item).some((id) => !before.requests.has(id)),
    );
    say(fresh, pending);
    if (growing.length === 0) return;
    for (const item of growing) grown.current.add(keyOf(item));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const now = state.session.peek()?.pending ?? [];
      const keys = grown.current;
      grown.current = new Set();
      say(
        now.filter((item) => keys.has(keyOf(item))),
        now,
      );
    }, ANNOUNCE_GROWN_MS);
  });
  return (
    <div
      {...elementProps('chat.pending-announcer')}
      class="oc-visually-hidden"
      aria-live="assertive"
      aria-atomic="true"
    >
      {said.text !== '' && (
        <p key={said.count} {...elementProps('chat.pending-announcement')}>
          {said.text}
        </p>
      )}
    </div>
  );
}

/** The hint of SPEC-CFG-09 above the input box; it never blocks Send. */
function ProviderHint({ state, api }: Props) {
  const strings = state.strings.value;
  const sessionID = state.sessionID.value;
  if (!strings || sessionID === undefined || !state.connection.value?.noProvider) return null;
  return (
    <div {...elementProps('chat.provider-hint')} class="oc-hint" role="note">
      <span {...elementProps('chat.provider-hint-text')}>{strings.noProvider}</span>
      <button
        {...elementProps('chat.provider-guide')}
        class="oc-button"
        type="button"
        onClick={() => postCommand(api, sessionID, WEBVIEW_ACTIONS.providerGuide)}
      >
        {strings.providerGuide}
      </button>
      <button
        {...elementProps('chat.provider-login')}
        class="oc-button"
        type="button"
        onClick={() => postCommand(api, sessionID, WEBVIEW_ACTIONS.providerLogin)}
      >
        {strings.providerLogin}
      </button>
    </div>
  );
}

/**
 * SPEC-INST-07: the session was working when OpenCode ended. "Continue" sends "Continue where you
 * left off." (the host); any new message clears the status. Inert while not connected and while a
 * Continue or Retry is on its way.
 */
function Interrupted({ state, api }: Props) {
  const strings = state.strings.value;
  const session = state.session.value;
  if (!strings || session?.presence !== 'known' || session.status !== 'interrupted') return null;
  // One message at a time: a Continue, a Retry or a send on its way makes it wait.
  const inert =
    state.connection.value?.state !== 'connected' ||
    state.continuing.value ||
    state.retrying.value ||
    state.sending.value;
  return (
    <div {...elementProps('chat.interrupted-notice')} class="oc-hint" role="note">
      <span {...elementProps('chat.interrupted-text')}>{strings.interrupted}</span>
      {session.continuable && (
        <button
          {...elementProps('chat.continue')}
          class="oc-button"
          type="button"
          aria-disabled={inert ? 'true' : undefined}
          onClick={() => {
            if (inert) return;
            state.continuing.value = true;
            postCommand(api, session.id, WEBVIEW_ACTIONS.continueInterrupted);
          }}
        >
          {strings.continueInterrupted}
        </button>
      )}
    </div>
  );
}

/**
 * SPEC-CHG-07: the banner of a staged revert, above the input box: what happened, that the next
 * message makes it final (decision 12 of #16: held messages too, which the host commits it for),
 * and "Undo revert" (FR-CHG-05). From the session's revert, so also after a reload and for a revert
 * another client made. "Undo revert" is inert while the session or a subagent works (FR-CHG-20),
 * while not connected and while a revert is on its way.
 */
function RevertNotice({ state, api }: Props) {
  const revert = state.strings.value?.revert;
  const session = state.session.value;
  if (!revert || session?.presence !== 'known' || !session.revert) return null;
  const busy = session.busy === true || (session.subagents ?? 0) > 0;
  const stuck = busy || state.connection.value?.state !== 'connected';
  const inert = stuck || state.reverting.value || messageOnItsWay(state);
  const held = session.held === true && (session.queue?.length ?? 0) > 0;
  return (
    <div {...elementProps('chat.revert-notice')} class="oc-hint" role="status">
      <span {...elementProps('chat.revert-text')}>
        {`${revert.banner} ${held ? revert.heldFinal : revert.final}`}
      </span>
      <button
        {...elementProps('chat.undo-revert')}
        class="oc-button"
        type="button"
        title={busy ? revert.busy : undefined}
        aria-disabled={inert ? 'true' : undefined}
        onClick={() => {
          // The current wait, not the one of the last render: its result may have come since.
          if (stuck || state.reverting.peek() || messageOnItsWay(state, true)) return;
          state.reverting.value = true;
          postCommand(api, session.id, WEBVIEW_ACTIONS.undoRevert);
        }}
      >
        {revert.undo}
      </button>
    </div>
  );
}

/** The tool call of the last turn that runs now, if any: what the activity row names. */
function runningTool(messages: readonly ViewMessage[]): ViewTool | undefined {
  for (const message of lastTurn(messages).reverse()) {
    const tool = (message.parts ?? []).findLast(
      (part): part is ViewTool =>
        part.kind === 'tool' && (part.status === 'running' || part.status === 'streaming'),
    );
    if (tool) return tool;
  }
  return undefined;
}

/**
 * The activity row above the input box while the session or a subagent works: the running dot and
 * what happens, "Working: read src/a.ts", or "2 subagents are working" while only they work and the
 * host sends no texts for the pill (otherwise the "N agents" pill of the input bar says it, issue 301;
 * Stop is in the input toolbar, issue 219). No live region: the announcer says when an answer starts
 * and ends (SPEC-PLAT-03), the pending area what the session waits for.
 */
function Activity({ state }: { state: ChatState }) {
  const session = state.session.value;
  const strings = state.strings.value;
  const messages = state.messages.value;
  const subagents = session?.subagents ?? 0;
  if (!session || !strings || (!session.busy && subagents === 0)) return null;
  let text = strings.answering;
  if (session.compacting && strings.compacting !== undefined) {
    text = strings.compacting;
  } else if (!session.busy) {
    // The pill of the input bar says it (issue 301); a host without its texts keeps this line.
    if (pillShows(session, strings)) return null;
    text = counted(strings.subagentsWorking, subagents, state.language.value);
  } else if (session.status === 'working') {
    const tool = runningTool(messages);
    if (tool) {
      text = format(
        strings.workingOn,
        tool.target === undefined ? tool.name : `${tool.name} ${tool.target}`,
      );
    }
  } else if (session.status.startsWith('waiting-')) {
    text = session.statusText;
  }
  return (
    <p {...elementProps('chat.activity')} class="oc-activity">
      <span
        {...elementProps('chat.activity-dot')}
        class="oc-dot oc-activity-dot"
        aria-hidden="true"
      />
      <span {...elementProps('chat.activity-text')} class="oc-activity-text">
        {text}
      </span>
    </p>
  );
}

/**
 * The input area (SPEC-CHAT-02): the activity row, the pending area, the hints, and the input box
 * (input/inputBox.tsx).
 */
function InputArea(props: Props) {
  const { state, changed, api } = props;
  const strings = state.strings.value;
  if (!strings) return null;
  const connected = state.connection.value?.state === 'connected';
  const tooLong = state.draft.value.length > MAX_PROMPT_LENGTH;
  const error = state.actionError.value;
  return (
    <footer {...elementProps('chat.input-area')} class="oc-input-area">
      <Activity state={state} />
      <PendingArea {...props} />
      <Interrupted {...props} />
      <RevertNotice {...props} />
      <ProviderHint {...props} />
      {!connected && (
        <p {...elementProps('chat.send-blocked')} class="oc-hint" role="status">
          {strings.sendBlocked}
        </p>
      )}
      {tooLong && (
        <p {...elementProps('chat.too-long')} class="oc-hint oc-failure-text" role="status">
          {format(strings.tooLong, MAX_PROMPT_LENGTH.toLocaleString(state.language.value))}
        </p>
      )}
      {error !== undefined && (
        <p {...elementProps('chat.action-error')} class="oc-hint oc-failure-text" role="alert">
          {error}
        </p>
      )}
      <InputBox
        state={state}
        api={api}
        changed={changed}
        sources={props.sources}
        slots={props.slots}
      />
    </footer>
  );
}

function Deleted({ state, api }: Props) {
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!state.focusLost) return;
    state.focusLost = false;
    close.current?.focus();
  }, [state]);
  const strings = state.strings.value;
  const session = state.session.value;
  if (!strings || !session) return null;
  return (
    <div {...elementProps('chat.deleted-notice')} class="oc-session-notice" role="alert">
      <p {...elementProps('chat.deleted-text')}>{strings.deleted}</p>
      <button
        {...elementProps('chat.close')}
        ref={close}
        class="oc-button"
        type="button"
        onClick={() =>
          api.postMessage({
            type: 'command',
            command: WEBVIEW_ACTIONS.close.command,
            sessionID: session.id,
          })
        }
      >
        {strings.close}
      </button>
    </div>
  );
}

export function App(props: Props) {
  const { state, api } = props;
  const session = state.session.value;
  const strings = state.strings.value;
  const language = state.language.value;
  const expanded = state.expanded.value;
  const showAll = state.showAll.value;
  const sessionID = state.sessionID.value;
  const busy = session?.busy === true;
  const treeBusy = busy || (session?.subagents ?? 0) > 0;
  const retrying = state.retrying.value;
  const turnsEnded = state.turnsEnded.value;
  // SPEC-CHG-07: the revert buttons, and the boundary from which on the messages are dimmed.
  const revertStrings = strings?.revert;
  const boundary = session?.revert?.messageID;
  // Inert while a revert, or a message, waits for its result (issue 354).
  const reverting = state.reverting.value || messageOnItsWay(state);
  // Not connected: nothing reverts, the buttons are inert as while the agent works.
  const offline = state.connection.value?.state !== 'connected';
  const diffs = state.diffs.value;
  const whole = state.whole.value;
  // One object while nothing in it changes: the messages render again only when it does.
  const markdown = useMemo<MarkdownContext | undefined>(
    () =>
      strings && sessionID !== undefined
        ? {
            task: strings.task,
            plainText: strings.plainText,
            copy: strings.copy,
            copied: strings.copied,
            copyCode: (text) => postCommand(api, sessionID, WEBVIEW_ACTIONS.copyCode, { text }),
            // SPEC-CHAT-10: the diagrams, if the host sent their texts.
            diagram: strings.diagram && {
              strings: strings.diagram,
              copied: strings.copied,
              copy: (text) => postCommand(api, sessionID, WEBVIEW_ACTIONS.copyCode, { text }),
              toggle: (block) =>
                postCommand(api, sessionID, WEBVIEW_ACTIONS.toggleDiagramSource, { block }),
            },
          }
        : undefined,
    [strings, sessionID, api],
  );
  const context = useMemo<PartsContext | undefined>(
    () =>
      strings && markdown && sessionID !== undefined
        ? {
            strings,
            language,
            markdown,
            expanded,
            showAll,
            busy,
            treeBusy,
            retrying,
            command: (action, args) => {
              // One Retry at a time: the buttons wait for the result (SPEC-CHAT-16).
              if (RETRY_ACTIONS.has(action)) {
                if (state.retrying.peek()) return;
                state.retrying.value = true;
              }
              // One revert at a time: the buttons wait for the result (SPEC-CHG-07).
              if (REVERT_ACTIONS.has(action)) {
                if (state.reverting.peek() || messageOnItsWay(state, true)) return;
                state.reverting.value = true;
              }
              postCommand(api, sessionID, action, args);
            },
            // SPEC-CHAT-12: which candidates of a message on screen are files.
            resolvePaths: (message) => {
              const request = state.pathsRequest(message);
              if (request) api.postMessage(request);
            },
            turnsEnded,
            // SPEC-CHG-03 (issue 228): the diffs of the change rows that are open.
            diffs,
            whole,
            askDiff: (turn, path, view, print, call, held) => {
              const query = state.diffQuery(turn, path, view, print, call, held);
              if (query) api.postMessage(query);
            },
            showDiff: (turn, path, view) => state.showDiff(turn, path, view),
            dropDiff: (turn, path, view) => state.dropDiff(turn, path, view),
            ...(revertStrings
              ? { revert: { strings: revertStrings, boundary, reverting, offline } }
              : {}),
          }
        : undefined,
    [
      diffs,
      whole,
      strings,
      language,
      markdown,
      expanded,
      showAll,
      busy,
      treeBusy,
      retrying,
      turnsEnded,
      revertStrings,
      boundary,
      reverting,
      offline,
      sessionID,
      api,
      state,
    ],
  );
  // The language and the theme kind (the diagrams watch it, SPEC-CHAT-10) go on the page.
  useSignalEffect(() => {
    document.documentElement.lang = state.language.value;
    if (state.theme.value) document.body.dataset.theme = state.theme.value;
  });
  // SPEC-CHG-02 per session (issue 254): the panel asks the host for what it shows, and says when it closed.
  useSignalEffect(() => {
    const query = state.changesQuery();
    if (query) api.postMessage(query);
  });
  if (!session || !strings || !context) return null;
  return (
    <div {...elementProps('chat.app')} class="oc-chat">
      <Header {...props} />
      {session.presence === 'known' && <ChangesPanel state={state} context={context} />}
      {session.presence === 'deleted' ? (
        <Deleted {...props} />
      ) : session.presence === 'loading' && state.messages.value.length === 0 ? (
        <>
          <p {...elementProps('chat.loading')} class="oc-loading" role="status">
            {strings.loading}
          </p>
          <InputArea {...props} context={context} />
        </>
      ) : (
        <>
          <History
            state={state}
            api={api}
            changed={props.changed}
            controls={props.controls}
            context={context}
          />
          <InputArea {...props} context={context} />
        </>
      )}
      <Announcer state={state} />
      <PendingAnnouncer state={state} />
    </div>
  );
}

/**
 * Clicks on links never navigate the webview: http(s) goes to the host, the rest stays inert. A
 * file link runs `opencode.chat.openFile` with its path; the host checks it again (SPEC-CHAT-12).
 */
function interceptLinks(target: Document, api: WebviewApi, state: ChatState): () => void {
  const onClick = (event: MouseEvent) => {
    const element = event.target instanceof Element ? event.target : null;
    const link = element?.closest('a[href]');
    if (!link) return;
    event.preventDefault();
    if (event.type === 'click' || event.button === 1) {
      const path = FILE_OF.get(link);
      const sessionID = state.sessionID.peek();
      if (path === undefined) {
        api.postMessage({ type: 'openLink', url: link.getAttribute('href') ?? '' });
      } else if (sessionID !== undefined) {
        postCommand(api, sessionID, WEBVIEW_ACTIONS.openFile, { path });
      }
    }
  };
  target.addEventListener('click', onClick, true);
  target.addEventListener('auxclick', onClick, true);
  return () => {
    target.removeEventListener('click', onClick, true);
    target.removeEventListener('auxclick', onClick, true);
  };
}

/** The most frames "Show in changed files" scrolls while the row it looks for is not rendered. */
const REVEAL_FRAMES = 200;

/**
 * Shows a changed file's row in the answer's list (SPEC-CHAT-04, decision 8 of issue 16, issue
 * 234): the row opens, the list shows all its rows if the file is past the first `SHOWN_CHANGES`,
 * and the row's button gets the focus and comes into view. The history renders only the messages
 * near the viewport, so while the row is not there the history scrolls down toward it (the list
 * is under the last message of the answer, after the call).
 */
function revealChange(block: string, state: ChatState, root: HTMLElement): void {
  const at = block.indexOf('/change/');
  const message = state.messages.peek().find((one) => block.startsWith(`${one.id}/change/`));
  if (at < 0 || !message) return;
  const index = (message.changes ?? message.taskResult)?.files.findIndex(
    (change) => block === blockKey(message.id, 'change', change.path),
  );
  if (index !== undefined && index >= SHOWN_CHANGES) {
    state.showAllOf(blockKey(message.id, 'changes', 0));
  }
  state.setExpanded(block, true);
  let frames = 0;
  const look = () => {
    const row = [...root.querySelectorAll<HTMLElement>('[data-block]')].find(
      (element) => element.dataset.block === block && element.tagName === 'BUTTON',
    );
    if (row) {
      row.focus({ preventScroll: true });
      // jsdom has no layout and no `scrollIntoView`.
      if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
      return;
    }
    // A row without a diff (binary, too large) has no button: its list item is the target.
    const item = [...root.querySelectorAll<HTMLElement>('li[data-block]')].find(
      (element) => element.dataset.block === block,
    );
    if (item) {
      if (typeof item.scrollIntoView === 'function') item.scrollIntoView({ block: 'nearest' });
      return;
    }
    const history = root.querySelector<HTMLElement>('[role="log"]');
    if (!history || frames++ >= REVEAL_FRAMES) return;
    history.scrollTop += Math.max(1, history.clientHeight);
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

/**
 * The nearest value of `map` from the element that has the focus up: the change row or the block
 * of changed files that Open diff or Open all of the Command Palette acts on (issue 232).
 */
function focusedOf<T>(map: WeakMap<Element, T>): T | undefined {
  for (let at: Element | null = document.activeElement; at; at = at.parentElement) {
    const found = map.get(at);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * A change as the page shows it: in the list of an answer, else in a group of the changes panel
 * (issue 254), whose page may hold a file past the answer's first 1,000; or in a task result
 * (issue 235), whose rows' turn is the task's key (`rangeKey`). `running`: its turn still runs.
 */
function shownChange(
  state: ChatState,
  change: { turn: string; path: string },
): { running: boolean; file: ViewTurnChanges['files'][number] } | undefined {
  const turns = [
    ...state.messages.peek().map((message) => message.changes),
    ...(state.sessionChanges.peek()?.groups ?? []).map((group) => group.rows?.changes),
  ];
  for (const turn of turns) {
    if (turn?.turn !== change.turn) continue;
    const file = turn.files.find((one) => one.path === change.path);
    if (file) return { running: turn.running === true, file };
  }
  for (const message of state.messages.peek()) {
    const task = message.taskResult;
    if (!task || rangeKey(task.from, task.to) !== change.turn) continue;
    const file = task.files.find((one) => one.path === change.path);
    // A task a staged revert took back offers no review: as a running turn; but the rows its
    // subagents changed do (issue 322).
    if (file) return { running: !rowReviews(task, file.sources), file };
  }
  return undefined;
}

/** The block a command without one acts on: the one that has the focus. */
function focusedBlock(): string | undefined {
  const active = document.activeElement;
  const block = active instanceof Element ? active.closest<HTMLElement>('[data-block]') : null;
  return block?.dataset.block;
}

/**
 * Carries out a command that acts in the history (FR-UI-01): from a button, the block it names;
 * from the Command Palette or a keybinding, the block or code block that has the focus.
 */
function run(
  message: RunMessage,
  state: ChatState,
  api: WebviewApi,
  root: HTMLElement,
  controls: HistoryControls,
): void {
  const block = typeof message.block === 'string' ? message.block : focusedBlock();
  switch (message.action) {
    // SPEC-CHG-02 per session (issue 254): the panel opens or closes; with a block (never the focused
    // one) it opens at that turn's group and page.
    case 'showChanges': {
      const target = panelTarget(message.block);
      if (target) state.showChangesAt(target.turn, target.page);
      else if (state.changesOpen.peek()) state.closeChanges();
      else state.changesOpen.value = true;
      return;
    }
    case 'toggleBlock': {
      if (block === undefined) return;
      const toggle = [
        ...root.querySelectorAll<HTMLElement>('button[aria-expanded][data-block]'),
      ].find((button) => button.dataset.block === block);
      if (toggle) state.setExpanded(block, toggle.getAttribute('aria-expanded') !== 'true');
      return;
    }
    case 'showAll':
      if (block !== undefined) state.showAllOf(block);
      return;
    // SPEC-CHG-03 (issue 228): the diff of the change row named or focused.
    // Issue 270: its button stays where it is on the screen while the box changes size.
    case 'toggleWhole':
      if (block?.includes('/change/') === true) {
        controls.hold(block);
        state.toggleWhole(block);
      }
      return;
    // SPEC-CHAT-04, decision 8 of issue 16 (issue 234): a tool call's file in the answer's list. The
    // button and the Command Palette name the call's block: the host maps its path and sends the
    // key of the change's row, which opens and takes the focus.
    case 'revealChange':
      if (block === undefined) return;
      if (block.includes('/change/')) revealChange(block, state, root);
      else {
        const sessionID = state.sessionID.peek();
        if (sessionID !== undefined) {
          postCommand(api, sessionID, WEBVIEW_ACTIONS.revealChange, { block });
        }
      }
      return;
    case 'jumpToLatest':
      controls.jump();
      return;
    // SPEC-CHAT-13 (issue 392): the todo line opens or closes its list.
    case 'toggleTodo':
      state.todoOpen.value = !state.todoOpen.peek();
      return;
    // SPEC-CHAT-08: the `/` button or the Command Palette opens the slash command list.
    case 'slashCommands':
      state.slashRequest.value++;
      return;
    // SPEC-CFG-07 (issue 204): /agents and /models typed in the chat open the lists of the toolbar.
    case 'agentList':
      state.agentPickerRequest.value++;
      return;
    case 'modelList':
      state.modelPickerRequest.value++;
      return;
    // SPEC-PLAT-02, SPEC-PERM-02: the pending cards.
    case 'focusNext':
      if (message.first === true) {
        const first = cardsIn(root)[0];
        if (first) focusCard(first);
        else state.focusRequest.value++;
      } else focusNextCard(root);
      return;
    // SPEC-PERM-02, -05: an answer of the focused card, as if its button was clicked. Accept and
    // Reject of a review card too (SPEC-CHG-09, issue 358).
    case 'allowOnce':
    case 'allowForSession':
    case 'allowAndSave':
    case 'deny':
    case 'submitForm':
    case 'dismissForm':
    case 'acceptChange':
    case 'rejectChange': {
      // A held keybinding (its key not released since the last run or a step opened, or a run
      // soon after the last) may open a step, but never answers (issue 135). Without the focus in
      // the webview (the Command Palette) no key events come: the time window applies alone.
      const now = Date.now();
      const repeated = now - state.lastAnswerRun < GRANT_SETTLE_MS || heldKeys.held;
      state.lastAnswerRun = now;
      heldKeys.arm();
      const done = answerFocused(root, message.action, repeated);
      const strings = state.strings.peek();
      if (done === 'not-offered' && strings) {
        state.actionError.value =
          message.action === 'allowForSession'
            ? strings.permission.sessionNotOffered
            : strings.permission.saveNotOffered;
      } else if (done === 'in-step' && strings) {
        state.actionError.value = strings.permission.stepOpen;
      } else if (done === 'other-card' && strings) {
        state.actionError.value = strings.form.notOffered;
      }
      return;
    }
    // SPEC-CHAT-09: a chip goes from the chips row.
    case 'removeContext':
      removeChip(state, root, typeof message.block === 'string' ? message.block : undefined);
      return;
    case 'send': {
      // SPEC-CHAT-05: nothing is posted while it cannot be sent; the hints say why.
      const send = state.takeSend(MAX_PROMPT_LENGTH);
      if (send) api.postMessage(send);
      return;
    }
    // SPEC-CHG-04 (issue 232): from the Command Palette, the change row or the block of changed files
    // that has the focus posts its command, as its button would; a disabled Open diff posts nothing.
    // A task result's row (issue 235) names its task (`changeRef`).
    case 'openDiff': {
      const change = focusedOf(CHANGE_OF);
      const sessionID = state.sessionID.peek();
      if (change === undefined || sessionID === undefined) return;
      const shown = shownChange(state, change)?.file;
      if (shown !== undefined && openDiffBlock(shown) !== undefined) return;
      postCommand(api, sessionID, WEBVIEW_ACTIONS.openDiff, {
        change: changeRef(change.turn, change.path, change.task, change.reverted),
      });
      return;
    }
    // SPEC-CHG-05 (issue 233): from the Command Palette, the change row that has the focus posts
    // Accept or Discard, as its button would; a disabled one (or none: a running turn) posts
    // nothing. The host checks again, also whether the session works.
    case 'accept':
    case 'discard': {
      const change = focusedOf(CHANGE_OF);
      const sessionID = state.sessionID.peek();
      if (change === undefined || sessionID === undefined) return;
      const { running, file: shown } = shownChange(state, change) ?? {};
      if (!shown || running === true) return;
      const blocked =
        message.action === 'accept'
          ? shown.state !== 'unreviewed'
          : discardBlock(shown, false) !== undefined;
      if (blocked) return;
      postCommand(api, sessionID, WEBVIEW_ACTIONS[message.action], {
        change: changeRef(change.turn, change.path, change.task, change.reverted),
      });
      return;
    }
    case 'openAll': {
      const turn = focusedOf(TURN_OF);
      const sessionID = state.sessionID.peek();
      if (turn !== undefined && sessionID !== undefined) {
        // A task result (issue 303): its subagents' sets too.
        const task = focusedOf(TASK_OF) !== undefined;
        postCommand(api, sessionID, WEBVIEW_ACTIONS.openAll, {
          ...splitRange(turn),
          ...(task ? { task: true as const } : {}),
        });
      }
      return;
    }
    // SPEC-CHG-10 (issue 235): from the Command Palette, the task result that has the focus posts
    // Accept all or Discard all, as its button would; the host checks again (the task, whether
    // the session works) and Discard all asks first.
    case 'acceptAll':
    case 'discardAll': {
      const task = focusedOf(TASK_OF);
      const sessionID = state.sessionID.peek();
      if (task !== undefined && sessionID !== undefined) {
        postCommand(api, sessionID, WEBVIEW_ACTIONS[message.action], task);
      }
      return;
    }
    case 'openFile': {
      // SPEC-CHAT-12: from the Command Palette or a keybinding, the file link that has the focus.
      const active = document.activeElement;
      const path = active ? FILE_OF.get(active) : undefined;
      const sessionID = state.sessionID.peek();
      if (path !== undefined && sessionID !== undefined) {
        postCommand(api, sessionID, WEBVIEW_ACTIONS.openFile, { path });
      }
      return;
    }
    // SPEC-CHAT-07, decision 2.1 of #15: the draft with a choice about the held messages.
    case 'sendAll':
    case 'removeHeldAndSend': {
      // Nothing to send: say so, as the question stays open and a click would look dead.
      const empty = state.draft.peek().trim() === '';
      const said = state.strings.peek()?.queue?.emptyDraft;
      if (empty && said !== undefined) {
        state.actionError.value = said;
        return;
      }
      const send = state.takeSend(
        MAX_PROMPT_LENGTH,
        message.action === 'sendAll' ? 'send' : 'remove',
      );
      if (send) api.postMessage(send);
      return;
    }
    case 'copyCode': {
      const active = document.activeElement;
      const focused = active instanceof Element ? active.closest('[data-code-block]') : null;
      const target = focused ?? [...root.querySelectorAll('[data-code-block]')].at(-1);
      const code = target ? CODE_OF.get(target) : undefined;
      const sessionID = state.sessionID.peek();
      if (code !== undefined && sessionID !== undefined) {
        postCommand(api, sessionID, WEBVIEW_ACTIONS.copyCode, { text: code });
      }
      return;
    }
    // SPEC-CHAT-10: the diagram the button named, else the focused one; none focused, nothing.
    case 'toggleDiagramSource':
      toggleDiagram(typeof message.block === 'string' ? message.block : focusedDiagram());
      return;
  }
}

const isRun = (value: unknown): value is RunMessage =>
  typeof value === 'object' &&
  value !== null &&
  (value as { type?: unknown }).type === 'run' &&
  (value as { protocol?: unknown }).protocol === PROTOCOL;

/** A message of the host that moves the focus into the page: `focusInput`, `run` `focusNext`. */
const asksFocus = (value: unknown): boolean =>
  isRun(value)
    ? value.action === 'focusNext'
    : typeof value === 'object' &&
      value !== null &&
      (value as { type?: unknown }).type === 'focusInput' &&
      (value as { protocol?: unknown }).protocol === PROTOCOL;

/**
 * Starts the app in `root`: restores the view state VS Code kept, listens to the host, and tells
 * it that it is ready. Returns a function that stops it (for the tests). `options.sources` makes
 * the completion sources of the input box, `options.slots` fills its slots; the tests give fake
 * ones (input/slots.tsx).
 */
export function start(
  api: WebviewApi,
  root: HTMLElement,
  options: { sources?: SourcesFactory; slots?: SlotsFactory } = {},
): () => void {
  const state = new ChatState(restoredState(api.getState()));
  const sources = (options.sources ?? completionSources)(state, api);
  const controls: Props['controls'] = {
    current: { jump: () => undefined, anchor: () => undefined, hold: () => undefined },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** `setState` at once: a reload right after a keystroke still finds the draft (SPEC-CHAT-06). */
  const keep = () => {
    const saved = state.saved(controls.current.anchor() ?? state.scrollAnchor.peek(), true);
    if (saved) api.setState(saved);
    return saved;
  };
  /** Tells the host, which needs it less urgently: 300 ms after the last change. */
  const report = () => {
    clearTimeout(timer);
    timer = undefined;
    const saved = state.saved(controls.current.anchor() ?? state.scrollAnchor.peek());
    if (saved) api.postMessage({ type: 'stateSaved', state: saved });
  };
  /** Both at once: on init, a handed-over draft and when the webview is hidden. */
  const save = () => {
    if (keep()) report();
  };
  const changed = () => {
    keep();
    clearTimeout(timer);
    timer = setTimeout(report, SAVE_DELAY_MS);
  };
  const dispatch = (event: MessageEvent) => {
    if (isRun(event.data)) {
      const items = state.contextItems.peek();
      run(event.data, state, api, root, controls.current);
      // A removed chip leaves the kept state at once, as a changed draft does (SPEC-CHAT-09).
      if (state.contextItems.peek() !== items) changed();
      return;
    }
    const drafts = state.formDrafts.peek();
    const feedback = state.feedbackDrafts.peek();
    const known = state.apply(event.data);
    // A card went: its draft goes from the kept state at once.
    if (known && (state.formDrafts.peek() !== drafts || state.feedbackDrafts.peek() !== feedback)) {
      keep();
    }
    const type = (event.data as { type?: unknown }).type;
    // The serializer restores a chat editor by the session ID in the saved state, and a draft
    // handed over from another chat editor must survive a reload: keep both at once.
    if (known && (type === 'init' || type === 'addDraft' || type === 'addContext')) save();
    // After a send the history follows the answer, and the cleared draft is kept at once.
    if (known && type === 'result') {
      const result = event.data as { action?: unknown; ok?: unknown };
      if (result.action === 'send' && result.ok === true) {
        controls.current.jump();
        save();
      }
    }
  };
  // Issue 457: the host's focus requests apply only while the page has the focus (host-focus.ts).
  const focus = hostFocus(window);
  const onMessage = (event: MessageEvent) => {
    if (asksFocus(event.data)) focus.request(() => dispatch(event));
    else dispatch(event);
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') save();
  };
  // Focus that leaves the webview (another part of VS Code) leaves the input box too: Enter and
  // Escape must not send or stop from the terminal.
  const onWindowBlur = () => reportFocus(api, state, false);
  const onWindowFocus = () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.dataset.ocId === 'chat.input') {
      reportFocus(api, state, true);
    }
  };
  window.addEventListener('message', onMessage);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('visibilitychange', onVisibility);
  const stopLinks = interceptLinks(document, api, state);
  const stopKeys = heldKeys.listen(window);
  // Delete, Backspace and F2 in a field or a list stay in the page; outside of them they are the
  // keybindings of the session (issue 202, SPEC-SES-02).
  const stopSessionKeys = keepSessionKeys(document);
  render(
    <App
      state={state}
      api={api}
      changed={changed}
      controls={controls}
      sources={sources}
      slots={options.slots ?? inputSlots}
    />,
    root,
  );
  api.postMessage({ type: 'ready' });
  // After `ready`, which resets the host's context keys.
  const stopPageFocus = trackPageFocus(window, (focused) =>
    api.postMessage({ type: 'pageFocus', focused }),
  );
  return () => {
    clearTimeout(timer);
    stopPageFocus();
    stopSessionKeys();
    window.removeEventListener('message', onMessage);
    focus.dispose();
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('visibilitychange', onVisibility);
    stopLinks();
    stopKeys();
    render(null, root);
  };
}
