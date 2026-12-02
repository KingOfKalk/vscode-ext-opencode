// The chat editor app (SPEC-CHAT-02): header, history and input box, rendered from what the host
// sends. Every text from outside (titles, messages) is a text node: Preact escapes it, nothing is
// set as HTML (SPEC-CHAT-03 AC-3). Buttons run contributed commands through the host (FR-UI-01).
// Every element carries its stable ID and state (elements.ts, docs/ui-elements.md); classes are
// for styling only, prefixed `oc-`, and never name a state.
import { useSignalEffect } from '@preact/signals';
import { render } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import {
  type ChatStrings,
  type ScrollAnchor,
  type ViewMessage,
  type ViewPart,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { type ElementId, elementProps } from './elements';
import { ChatState, format, restoredState, type WebviewApi } from './state';

/** SPEC-CHAT-06: the host hears of a changed view state this long after the last change. */
export const SAVE_DELAY_MS = 300;
/** FR-CHAT-22: within this distance of the bottom, new content keeps the history at the bottom. */
const FOLLOW_PX = 40;
/** The messages of the history, for the scroll anchor. */
const MESSAGES = '[data-message-id]';

interface Props {
  state: ChatState;
  api: WebviewApi;
  /** Called after any change of the view state: the draft or the scroll position. */
  changed: () => void;
  /** The scroll anchor of the history, for the saved state. */
  anchor: { current: () => ScrollAnchor | undefined };
}

/** A codicon (the icon font's own `codicon codicon-*` classes); `~spin` spins it. */
function Codicon({ id, name }: { id: ElementId; name: string }) {
  const [icon, modifier] = name.split('~');
  const classes = ['codicon', `codicon-${icon ?? ''}`];
  if (modifier) classes.push(`codicon-modifier-${modifier}`);
  return <span {...elementProps(id)} class={classes.join(' ')} aria-hidden="true" />;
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
      </div>
      {session.folder !== undefined && (
        <div {...elementProps('chat.folder')} class="oc-folder">
          {format(strings.folder, session.folder)}
        </div>
      )}
      {connection && connection.state !== 'connected' && (
        <div
          {...elementProps('chat.connection', connection.state)}
          class="oc-connection"
          role="status"
        >
          <span {...elementProps('chat.connection-text')}>{connection.text}</span>
          {connection.retry && (
            <button
              {...elementProps(WEBVIEW_ACTIONS.retry.element)}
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
    </header>
  );
}

function PartView({ part, strings }: { part: ViewPart; strings: ChatStrings }) {
  switch (part.kind) {
    case 'text':
      return (
        <p {...elementProps('chat.text-part', part.state)} class="oc-text">
          {part.text}
        </p>
      );
    case 'reasoning':
      return (
        <div {...elementProps('chat.reasoning-part', part.state)} class="oc-reasoning">
          <h3 {...elementProps('chat.reasoning-label')} class="oc-part-label">
            {strings.thinking}
          </h3>
          <p {...elementProps('chat.reasoning-text')} class="oc-text">
            {part.text}
          </p>
        </div>
      );
    case 'tool':
      return (
        <p {...elementProps('chat.tool-part', part.status)} class="oc-tool">
          <Codicon id="chat.tool-icon" name="tools" />
          <span {...elementProps('chat.tool-name')}>{format(strings.tool, part.name)}</span>
        </p>
      );
    case 'unknown':
      return (
        <p {...elementProps('chat.unknown-part')} class="oc-unknown">
          {format(strings.unknownPart, part.type)}
        </p>
      );
  }
}

function MessageView({ message, strings }: { message: ViewMessage; strings: ChatStrings }) {
  const heading = `oc-heading-${message.id}`;
  const props =
    message.role === 'user'
      ? elementProps('chat.user-message')
      : elementProps(
          'chat.assistant-message',
          message.incomplete ? 'incomplete' : message.streaming ? 'streaming' : 'complete',
        );
  return (
    <article
      {...props}
      class={`oc-message oc-message-${message.role}`}
      data-message-id={message.id}
      aria-labelledby={heading}
      aria-busy={message.streaming ? 'true' : undefined}
    >
      <h2 {...elementProps('chat.message-heading')} class="oc-role" id={heading}>
        {message.role === 'user' ? strings.you : strings.assistant}
      </h2>
      {message.role === 'user' ? (
        <p {...elementProps('chat.user-text')} class="oc-text">
          {message.text ?? ''}
        </p>
      ) : (
        (message.parts ?? []).map((part, index) => (
          <PartView key={index} part={part} strings={strings} />
        ))
      )}
    </article>
  );
}

function History({ state, changed, anchor }: Props) {
  const ref = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const messages = state.messages.value;
  const strings = state.strings.value;

  anchor.current = () => {
    const history = ref.current;
    if (!history) return undefined;
    for (const article of history.querySelectorAll<HTMLElement>(MESSAGES)) {
      if (article.offsetTop + article.offsetHeight > history.scrollTop) {
        return {
          messageID: article.dataset.messageId ?? '',
          offset: history.scrollTop - article.offsetTop,
        };
      }
    }
    return undefined;
  };

  // After a render: back to the saved position once, else stay at the bottom while following.
  useLayoutEffect(() => {
    const history = ref.current;
    if (!history) return;
    const saved = state.scrollAnchor.peek();
    if (saved) {
      const target = [...history.querySelectorAll<HTMLElement>(MESSAGES)].find(
        (article) => article.dataset.messageId === saved.messageID,
      );
      if (target) {
        state.scrollAnchor.value = undefined;
        history.scrollTop = target.offsetTop + saved.offset;
        follow.current = false;
        return;
      }
      if (messages.length === 0) return;
      state.scrollAnchor.value = undefined;
    }
    if (follow.current) history.scrollTop = history.scrollHeight;
  }, [messages, state]);

  if (!strings) return null;
  return (
    <section
      {...elementProps('chat.history')}
      ref={ref}
      class="oc-history"
      role="log"
      aria-label={strings.history}
      // Streaming text is not read out token by token (SPEC-PLAT-03); a later sub-issue adds
      // the live regions that announce the start and end of an answer.
      aria-live="off"
      // Focusable, so the keyboard can scroll it (SPEC-PLAT-02).
      tabIndex={0}
      onScroll={() => {
        const history = ref.current;
        if (!history) return;
        follow.current =
          history.scrollHeight - history.scrollTop - history.clientHeight <= FOLLOW_PX;
        changed();
      }}
    >
      {messages.length === 0 ? (
        <p {...elementProps('chat.history-empty')} class="oc-empty">
          {strings.empty}
        </p>
      ) : (
        messages.map((message) => (
          <MessageView key={message.id} message={message} strings={strings} />
        ))
      )}
    </section>
  );
}

function Input({ state, changed }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const strings = state.strings.value;
  useSignalEffect(() => {
    const request = state.focusRequest.value;
    if (request <= state.focusHandled || !ref.current) return;
    state.focusHandled = request;
    ref.current.focus();
  });
  // Removed while focused (the session was deleted): the deleted notice takes the focus.
  useLayoutEffect(() => {
    const input = ref.current;
    return () => {
      if (input !== null && document.activeElement === input) state.focusLost = true;
    };
  }, [state]);
  if (!strings) return null;
  return (
    <footer {...elementProps('chat.input-area')} class="oc-input-area">
      <textarea
        {...elementProps('chat.input')}
        ref={ref}
        class="oc-input"
        rows={3}
        aria-label={strings.input}
        placeholder={strings.placeholder}
        value={state.draft.value}
        onInput={(event) => {
          state.draft.value = event.currentTarget.value;
          changed();
        }}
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
    <div {...elementProps('chat.deleted-notice')} class="oc-deleted" role="alert">
      <p {...elementProps('chat.deleted-text')}>{strings.deleted}</p>
      <button
        {...elementProps(WEBVIEW_ACTIONS.close.element)}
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
  const { state } = props;
  const session = state.session.value;
  const strings = state.strings.value;
  // The language and the theme kind (for the diagrams of a later sub-issue) go on the page.
  useSignalEffect(() => {
    document.documentElement.lang = state.language.value;
    if (state.theme.value) document.body.dataset.theme = state.theme.value;
  });
  if (!session || !strings) return null;
  return (
    <div {...elementProps('chat.app')} class="oc-chat">
      <Header {...props} />
      {session.presence === 'deleted' ? (
        <Deleted {...props} />
      ) : session.presence === 'loading' && state.messages.value.length === 0 ? (
        <>
          <p {...elementProps('chat.loading')} class="oc-loading" role="status">
            {strings.loading}
          </p>
          <Input {...props} />
        </>
      ) : (
        <>
          <History {...props} />
          <Input {...props} />
        </>
      )}
    </div>
  );
}

/** Clicks on links never navigate the webview: http(s) goes to the host, the rest stays inert. */
function interceptLinks(target: Document, api: WebviewApi): () => void {
  const onClick = (event: MouseEvent) => {
    const element = event.target instanceof Element ? event.target : null;
    const link = element?.closest('a[href]');
    if (!link) return;
    event.preventDefault();
    if (event.type === 'click' || event.button === 1) {
      api.postMessage({ type: 'openLink', url: link.getAttribute('href') ?? '' });
    }
  };
  target.addEventListener('click', onClick, true);
  target.addEventListener('auxclick', onClick, true);
  return () => {
    target.removeEventListener('click', onClick, true);
    target.removeEventListener('auxclick', onClick, true);
  };
}

/**
 * Starts the app in `root`: restores the view state VS Code kept, listens to the host, and tells
 * it that it is ready. Returns a function that stops it (for the tests).
 */
export function start(api: WebviewApi, root: HTMLElement): () => void {
  const state = new ChatState(restoredState(api.getState()));
  const anchor: Props['anchor'] = { current: () => undefined };
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** `setState` at once: a reload right after a keystroke still finds the draft (SPEC-CHAT-06). */
  const keep = () => {
    const saved = state.saved(anchor.current() ?? state.scrollAnchor.peek());
    if (saved) api.setState(saved);
    return saved;
  };
  /** Tells the host, which needs it less urgently: 300 ms after the last change. */
  const report = () => {
    clearTimeout(timer);
    timer = undefined;
    const saved = state.saved(anchor.current() ?? state.scrollAnchor.peek());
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
  const onMessage = (event: MessageEvent) => {
    const known = state.apply(event.data);
    const type = (event.data as { type?: unknown }).type;
    // The serializer restores a chat editor by the session ID in the saved state, and a draft
    // handed over from another chat editor must survive a reload: keep both at once.
    if (known && (type === 'init' || type === 'addDraft')) save();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') save();
  };
  window.addEventListener('message', onMessage);
  document.addEventListener('visibilitychange', onVisibility);
  const stopLinks = interceptLinks(document, api);
  render(<App state={state} api={api} changed={changed} anchor={anchor} />, root);
  api.postMessage({ type: 'ready' });
  return () => {
    clearTimeout(timer);
    window.removeEventListener('message', onMessage);
    document.removeEventListener('visibilitychange', onVisibility);
    stopLinks();
    render(null, root);
  };
}
