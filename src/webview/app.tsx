// The chat editor app (SPEC-CHAT-02): header, history and input box, rendered from what the host
// sends. Every text from outside (titles, messages) is a text node: Preact escapes it, nothing is
// set as HTML (SPEC-CHAT-03 AC-3). Buttons run contributed commands through the host (FR-UI-01).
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
import { ChatState, format, restoredState, type WebviewApi } from './state';

/** SPEC-CHAT-06: the view state is saved this long after the last change. */
export const SAVE_DELAY_MS = 300;
/** FR-CHAT-22: within this distance of the bottom, new content keeps the history at the bottom. */
const FOLLOW_PX = 40;

interface Props {
  state: ChatState;
  api: WebviewApi;
  /** Called after any change of the view state: the draft or the scroll position. */
  changed: () => void;
  /** The scroll anchor of the history, for the saved state. */
  anchor: { current: () => ScrollAnchor | undefined };
}

function Codicon({ name }: { name: string }) {
  const [icon, modifier] = name.split('~');
  const classes = ['codicon', `codicon-${icon ?? ''}`];
  if (modifier) classes.push(`codicon-modifier-${modifier}`);
  return <span class={classes.join(' ')} aria-hidden="true" />;
}

function Header({ state, api }: Props) {
  const session = state.session.value;
  const connection = state.connection.value;
  const strings = state.strings.value;
  if (!session || !strings) return null;
  return (
    <header class="header">
      <div class="header-line">
        <h1 class="title">{session.title}</h1>
        <span class="status">
          <Codicon name={session.icon} />
          <span>{session.statusText}</span>
        </span>
      </div>
      {session.folder !== undefined && (
        <div class="folder">{format(strings.folder, session.folder)}</div>
      )}
      {connection && connection.state !== 'connected' && (
        <div class="connection" role="status">
          <span>{connection.text}</span>
          {connection.retry && (
            <button
              type="button"
              data-command={WEBVIEW_ACTIONS.retry}
              onClick={() =>
                api.postMessage({
                  type: 'command',
                  command: WEBVIEW_ACTIONS.retry,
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
      return <p class="text">{part.text}</p>;
    case 'reasoning':
      return (
        <div class="reasoning">
          <h3 class="part-label">{strings.thinking}</h3>
          <p class="text">{part.text}</p>
        </div>
      );
    case 'tool':
      return (
        <p class="tool">
          <Codicon name="tools" />
          <span>{format(strings.tool, part.name)}</span>
        </p>
      );
    case 'unknown':
      return <p class="unknown">{format(strings.unknownPart, part.type)}</p>;
  }
}

function MessageView({ message, strings }: { message: ViewMessage; strings: ChatStrings }) {
  const heading = `heading-${message.id}`;
  return (
    <article
      class={`message ${message.role}`}
      data-id={message.id}
      aria-labelledby={heading}
      aria-busy={message.streaming ? 'true' : undefined}
    >
      <h2 class="role" id={heading}>
        {message.role === 'user' ? strings.you : strings.assistant}
      </h2>
      {message.role === 'user' ? (
        <p class="text">{message.text ?? ''}</p>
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
    for (const article of history.querySelectorAll<HTMLElement>('article[data-id]')) {
      if (article.offsetTop + article.offsetHeight > history.scrollTop) {
        return {
          messageID: article.dataset.id ?? '',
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
      const target = [...history.querySelectorAll<HTMLElement>('article[data-id]')].find(
        (article) => article.dataset.id === saved.messageID,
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
      ref={ref}
      class="history"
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
        <p class="empty">{strings.empty}</p>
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
    if (state.focusRequest.value > 0) ref.current?.focus();
  });
  if (!strings) return null;
  return (
    <footer class="input">
      <textarea
        ref={ref}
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
  const strings = state.strings.value;
  const session = state.session.value;
  if (!strings || !session) return null;
  return (
    <div class="deleted" role="alert">
      <p>{strings.deleted}</p>
      <button
        type="button"
        data-command={WEBVIEW_ACTIONS.close}
        onClick={() =>
          api.postMessage({
            type: 'command',
            command: WEBVIEW_ACTIONS.close,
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
    <div class="chat">
      <Header {...props} />
      {session.presence === 'deleted' ? (
        <Deleted {...props} />
      ) : session.presence === 'loading' && state.messages.value.length === 0 ? (
        <>
          <p class="loading" role="status">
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
  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    const saved = state.saved(anchor.current() ?? state.scrollAnchor.peek());
    if (!saved) return;
    api.setState(saved);
    api.postMessage({ type: 'stateSaved', state: saved });
  };
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_DELAY_MS);
  };
  const onMessage = (event: MessageEvent) => {
    const known = state.apply(event.data);
    // The serializer restores a chat editor by the session ID in the saved state: keep it at once.
    if (known && (event.data as { type?: unknown }).type === 'init') save();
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
