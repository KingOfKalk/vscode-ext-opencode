// The queue of the pending area (SPEC-CHAT-05, -07): the messages sent while the session works,
// which OpenCode delivers one turn each after the running one, oldest first, and those a Stop left
// held. Each has Edit (its text back to the draft, its files and subagents as chips, issue 194; a
// message with skills or with files from outside the workspace can only be removed) and Remove;
// the queue has "Send queue now" while messages are held and "Remove all" from two. A send while
// messages are held asks here first whether they go first (decision 2.1 of #15). Every button runs
// a command (FR-UI-01): the host does the work and the store's inbox changes the queue.
import { useLayoutEffect, useRef } from 'preact/hooks';
import {
  MAX_CONTEXT_ITEMS,
  MAX_PROMPT_LENGTH,
  type QueueStrings,
  type ViewQueued,
  type ViewSession,
  WEBVIEW_ACTIONS,
  type WebviewAction,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { postCommand } from './commands';
import { elementProps } from './elements';
import { counted } from './format';
import { type ChatState, format, type QueueAction, type WebviewApi } from './state';

interface Props {
  state: ChatState;
  api: WebviewApi;
  session: ViewSession;
  texts: QueueStrings;
  connected: boolean;
  /** The card went with the focus in it: the pending area passes the focus on. */
  focusLost: () => void;
}

/** Which button of an item had the focus: the next item's same button takes it when it goes. */
type ItemButton = QueueAction;

const button = (disabled: boolean, secondary = false) => ({
  class: secondary ? 'oc-button oc-secondary-button' : 'oc-button',
  type: 'button' as const,
  'aria-disabled': disabled ? ('true' as const) : undefined,
});

/** How many messages the queue holds: those listed and those it does not list. */
export function queueCount(session: ViewSession): number {
  return (session.queue?.length ?? 0) + (session.moreQueued ?? 0);
}

/**
 * The queue card; nothing while the queue is empty (the pending area does not mount it then, and
 * `focusLost` passes on the focus it had).
 */
export function QueueCard({ state, api, session, texts, connected, focusLost }: Props) {
  const queue = session.queue ?? [];
  const count = queueCount(session);
  const held = session.held === true;
  const question = state.heldQuestion.value && held;
  const busy = state.queueBusy.value;
  const cardBusy = state.queueCardBusy.value !== undefined;
  const card = useRef<HTMLElement>(null);
  const sendAll = useRef<HTMLButtonElement>(null);
  /** The item and button that last had the focus in the list. */
  const focused = useRef<{ id: string; button: ItemButton } | undefined>(undefined);
  /** The IDs of the rows of the render before: where the item that had the focus was. */
  const rendered = useRef<string[]>([]);
  const wasQuestion = useRef(false);

  // The question opens with the focus on "Send all"; once it closes by a choice or because nothing
  // is held any more, the input box takes it back.
  useLayoutEffect(() => {
    if (question && !wasQuestion.current) sendAll.current?.focus();
    else if (!question && wasQuestion.current && (focusInside(card.current) || nothingFocused())) {
      state.focusRequest.value++;
    }
    wasQuestion.current = question;
  }, [question, state]);

  // A message that had the focus went (sent, removed or edited): the same button of the message
  // after it takes it, else of the one before; with none left, the input box.
  useLayoutEffect(() => {
    const before = rendered.current;
    rendered.current = queue.map((item) => item.id);
    const last = focused.current;
    if (!last || focusInside(card.current) || !nothingFocused()) return;
    focused.current = undefined;
    // Its place is that of the render before: rows above it may have gone since it got the focus.
    const index = Math.max(0, before.indexOf(last.id));
    const next = queue[Math.min(index, queue.length - 1)];
    // Matched by value: inbox IDs never go into a selector (no CSS.escape needed).
    const row =
      next &&
      [...(card.current?.querySelectorAll<HTMLElement>('[data-queue-item]') ?? [])].find(
        (element) => element.dataset.queueItem === next.id,
      );
    const target = row?.querySelector<HTMLElement>(`[data-queue-button="${last.button}"]`);
    if (target) target.focus();
    else state.focusRequest.value++;
  });

  // The card goes with the focus in it: the pending area passes it on (its first card, else the
  // input box). The element is taken now: the ref is gone by the cleanup.
  useLayoutEffect(() => {
    const element = card.current;
    return () => {
      if (focusInside(element)) focusLost();
    };
  }, [focusLost]);

  if (count === 0) return null;
  const titleID = `oc-queue-title-${session.id}`;
  const questionID = `oc-queue-question-${session.id}`;
  const stopping = session.stopping === true;
  const hint = !held
    ? texts.queuedHint
    : (session.subagents ?? 0) > 0
      ? texts.heldBySubagent
      : texts.heldHint;
  const language = state.language.value;
  const title = counted(held ? texts.heldCount : texts.count, count, language);
  /** Edit or Remove of one message; one at a time per message, until the host's result. */
  const runItem = (action: WebviewAction, item: string, kind: QueueAction) => {
    if (!connected || state.queueBusy.peek().has(item)) return;
    state.markQueueBusy(item, kind);
    postCommand(api, session.id, action, { item });
  };
  /** "Send queue now" or "Remove all": one at a time, until the host's result (double click). */
  const runCard = (action: WebviewAction, kind: 'sendNow' | 'removeAll') => {
    if (!connected || state.queueCardBusy.peek() !== undefined) return;
    state.queueCardBusy.value = kind;
    postCommand(api, session.id, action);
  };
  /**
   * Edit of a message: refused here, before anything is removed, when its text and the draft
   * together would be too long to send (the host joins them with a blank line), or when its
   * attachments and the chips row together are more than the row holds (issue 194: they come back as
   * chips, and the row would drop the rest).
   */
  const edit = (item: ViewQueued) => {
    if (!connected || state.queueBusy.peek().has(item.id)) return;
    // The text goes after the draft `addDraft` appends to, which is not the one a recall shows.
    const draft = state.draftToAppendTo();
    const size = item.length ?? item.text.length;
    const total = draft === '' ? size : draft.length + 2 + size;
    if (total > MAX_PROMPT_LENGTH) {
      state.actionError.value = format(texts.editTooLong, String(MAX_PROMPT_LENGTH));
      return;
    }
    if (state.contextItems.peek().length + (item.attachments ?? 0) > MAX_CONTEXT_ITEMS) {
      state.actionError.value = format(
        texts.editTooManyItems,
        MAX_CONTEXT_ITEMS.toLocaleString(state.language.peek()),
      );
      return;
    }
    runItem(WEBVIEW_ACTIONS.editQueued, item.id, 'edit');
  };
  const closeQuestion = () => {
    state.heldQuestion.value = false;
    state.focusRequest.value++;
  };
  const choose = (action: 'sendAll' | 'removeHeldAndSend') => {
    if (!connected || state.sending.peek()) return;
    // The draft goes as from Send, with the choice (app.tsx `run`).
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS[action].command,
      sessionID: session.id,
    });
  };

  return (
    <section
      {...elementProps('chat.queue', held ? 'held' : undefined)}
      ref={card}
      class="oc-card oc-queue"
      role="group"
      aria-labelledby={titleID}
      onFocusIn={(event) => {
        const target = event.target instanceof HTMLElement ? event.target : undefined;
        const item = target?.closest<HTMLElement>('[data-queue-item]');
        const which = target?.dataset.queueButton;
        if (item && (which === 'edit' || which === 'remove')) {
          const id = item.dataset.queueItem ?? '';
          focused.current = { id, button: which };
        } else focused.current = undefined;
      }}
    >
      <p {...elementProps('chat.queue-heading')} class="oc-card-heading oc-queue-heading">
        <Codicon id="chat.queue-icon" name={held ? 'debug-pause' : 'list-ordered'} />
        <span {...elementProps('chat.queue-title')} class="oc-card-action" id={titleID}>
          {title}
        </span>
      </p>
      <p {...elementProps('chat.queue-hint')} class="oc-card-label">
        {hint}
      </p>
      {question ? (
        <div
          {...elementProps('chat.queue-held-step')}
          class="oc-card-step oc-card-step-confirm"
          role="group"
          aria-labelledby={questionID}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            closeQuestion();
          }}
        >
          <p
            {...elementProps('chat.queue-held-heading')}
            class="oc-card-step-heading"
            id={questionID}
          >
            {counted(texts.question, count, language)}
          </p>
          <div {...elementProps('chat.queue-held-actions')} class="oc-card-actions">
            <button
              {...elementProps('chat.queue-send-all')}
              {...button(!connected)}
              ref={sendAll}
              onClick={() => choose('sendAll')}
            >
              {texts.sendAll}
            </button>
            <button
              {...elementProps('chat.queue-remove-held')}
              {...button(!connected, true)}
              onClick={() => choose('removeHeldAndSend')}
            >
              {texts.removeHeldAndSend}
            </button>
            <button
              {...elementProps('chat.queue-held-cancel')}
              class="oc-button oc-secondary-button"
              type="button"
              onClick={closeQuestion}
            >
              {texts.cancel}
            </button>
          </div>
        </div>
      ) : (
        (held || count >= 2) && (
          <div {...elementProps('chat.queue-actions')} class="oc-card-actions">
            {held && (
              <button
                {...elementProps('chat.queue-send-now')}
                {...button(!connected || stopping || cardBusy)}
                onClick={() => {
                  if (!stopping) runCard(WEBVIEW_ACTIONS.sendQueueNow, 'sendNow');
                }}
              >
                {texts.sendNow}
              </button>
            )}
            {count >= 2 && (
              <button
                {...elementProps('chat.queue-remove-all')}
                {...button(!connected || cardBusy, true)}
                onClick={() => runCard(WEBVIEW_ACTIONS.removeAllQueued, 'removeAll')}
              >
                {texts.removeAll}
              </button>
            )}
          </div>
        )
      )}
      <ul {...elementProps('chat.queue-list')} class="oc-queue-list">
        {queue.map((item) => (
          <QueueItem
            key={item.id}
            item={item}
            texts={texts}
            language={language}
            removing={busy.has(item.id)}
            disabled={!connected}
            onEdit={() => edit(item)}
            onRemove={() => runItem(WEBVIEW_ACTIONS.removeQueued, item.id, 'remove')}
          />
        ))}
      </ul>
      {session.moreQueued !== undefined && session.moreQueued > 0 && (
        <p {...elementProps('chat.queue-more')} class="oc-card-label">
          {format(texts.more, String(session.moreQueued))}
        </p>
      )}
    </section>
  );
}

function QueueItem({
  item,
  texts,
  language,
  removing,
  disabled,
  onEdit,
  onRemove,
}: {
  item: ViewQueued;
  texts: QueueStrings;
  language: string;
  removing: boolean;
  disabled: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const textID = `oc-queue-text-${item.id}`;
  const attachments = item.attachments ?? 0;
  const inert = disabled || removing;
  // A message of files, subagents or skills only has no text: say so, so the buttons have a description.
  const text = item.text.trim() === '' ? texts.noText : item.text;
  return (
    <li
      {...elementProps('chat.queue-item', removing ? 'removing' : undefined)}
      class="oc-queue-item"
      data-queue-item={item.id}
      aria-busy={removing ? 'true' : undefined}
    >
      <span {...elementProps('chat.queue-text')} class="oc-queue-text" id={textID} title={text}>
        {text}
      </span>
      {attachments > 0 && (
        <span {...elementProps('chat.queue-attachments')} class="oc-card-meta oc-queue-meta">
          {counted(texts.attachments, attachments, language)}
        </span>
      )}
      <button
        {...elementProps('chat.queue-edit')}
        class="oc-icon-button"
        type="button"
        aria-label={texts.edit}
        aria-describedby={textID}
        aria-disabled={inert ? 'true' : undefined}
        title={texts.edit}
        data-queue-button="edit"
        onClick={onEdit}
      >
        <Codicon id="chat.queue-edit-icon" name="edit" />
      </button>
      <button
        {...elementProps('chat.queue-remove')}
        class="oc-icon-button"
        type="button"
        aria-label={texts.remove}
        aria-describedby={textID}
        aria-disabled={inert ? 'true' : undefined}
        title={texts.remove}
        data-queue-button="remove"
        onClick={onRemove}
      >
        <Codicon id="chat.queue-remove-icon" name="close" />
      </button>
    </li>
  );
}

/** The focus is in `element`. */
function focusInside(element: Element | null): boolean {
  const active = document.activeElement;
  return element !== null && active !== null && element.contains(active);
}

/** Nothing has the focus: what had it went from the page. */
function nothingFocused(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body;
}
