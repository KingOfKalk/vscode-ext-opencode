// The chat editor app (SPEC-CHAT-02): header, history and input box, rendered from what the host
// sends. Every text from outside (titles, messages) is a text node: Preact escapes it, nothing is
// set as HTML (SPEC-CHAT-03 AC-3); Markdown is rendered from markdown-it's tokens (markdown.tsx).
// Buttons run contributed commands through the host (FR-UI-01); the commands that act in the
// history come back as `run` and are carried out here. Every element carries its stable ID and
// state (elements.ts, docs/ui-elements.md); classes are for styling only, prefixed `oc-`, and
// never name a state.
import { useSignalEffect } from '@preact/signals';
import { render } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  PROTOCOL,
  type RunMessage,
  type ViewMessage,
  WEBVIEW_ACTIONS,
  type WebviewAction,
} from '../chat/protocol';
import type { DisplayStatus } from '../store/status';
import { elementProps } from './elements';
import { type HistoryControls, History } from './history';
import { CODE_OF, type MarkdownContext, plainText } from './markdown';
import { Codicon, type PartsContext } from './parts';
import { ChatState, format, restoredState, type WebviewApi } from './state';

/** SPEC-CHAT-06: the host hears of a changed view state this long after the last change. */
export const SAVE_DELAY_MS = 300;

interface Props {
  state: ChatState;
  api: WebviewApi;
  /** Called after any change of the view state: the draft or the scroll position. */
  changed: () => void;
  /** What the app can do with the history: jump to the latest, read the scroll anchor. */
  controls: { current: HistoryControls };
}

/** Posts the command message of a button (FR-UI-01), with the argument of its action. */
function postCommand(
  api: WebviewApi,
  sessionID: string,
  action: WebviewAction,
  args: { text?: string; block?: string } = {},
): void {
  api.postMessage({ type: 'command', command: action.command, sessionID, ...args });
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
    </header>
  );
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
function finished(strings: ChatStrings, turn: readonly ViewMessage[]): string {
  const files = new Set(turn.flatMap((message) => message.files ?? []));
  if (files.size === 0) return strings.answerFinished;
  return files.size === 1
    ? strings.answerFinishedFile
    : format(strings.answerFinishedFiles, String(files.size));
}

/**
 * The polite live region of SPEC-PLAT-03: "OpenCode is answering" when an answer starts, a short
 * summary when it ends, and errors; never the streaming text. With a screen reader
 * (`vscode-using-screen-reader` on the body), the finished answer is read once.
 */
function Announcer({ state }: { state: ChatState }) {
  const [said, setSaid] = useState({ text: '', count: 0 });
  const last = useRef<DisplayStatus | undefined>(undefined);
  useSignalEffect(() => {
    const session = state.session.value;
    const strings = state.strings.value;
    if (!session || !strings) return;
    const before = last.current;
    last.current = session.status;
    // Nothing on the first status (a restored or reopened editor) and nothing without a change.
    if (before === undefined || before === session.status) return;
    const was = ANSWERING.includes(before);
    const is = ANSWERING.includes(session.status);
    let text: string | undefined;
    if (is && !was) {
      text = strings.answering;
    } else if (was && !is) {
      const turn = lastTurn(state.messages.peek());
      if (session.status === 'error') text = strings.answerFailed;
      else if (session.status === 'cancelled' || session.status === 'interrupted')
        text = strings.answerStopped;
      else {
        text = finished(strings, turn);
        if (document.body.classList.contains('vscode-using-screen-reader')) {
          const answer = turn
            .flatMap((message) => message.parts ?? [])
            .map((part) => (part.kind === 'text' ? plainText(part.text) : ''))
            .filter((part) => part !== '')
            .join('\n');
          if (answer !== '') text = `${text}. ${answer}`;
        }
      }
    }
    if (text !== undefined) {
      const announced = text;
      setSaid((previous) => ({ text: announced, count: previous.count + 1 }));
    }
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
    </div>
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
  // One object while nothing in it changes: the messages render again only when it does.
  const markdown = useMemo<MarkdownContext | undefined>(
    () =>
      strings && sessionID !== undefined
        ? {
            task: strings.task,
            plainText: strings.plainText,
            copy: strings.copy,
            copyCode: (text) => postCommand(api, sessionID, WEBVIEW_ACTIONS.copyCode, { text }),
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
            command: (action, args) => postCommand(api, sessionID, action, args),
          }
        : undefined,
    [strings, language, markdown, expanded, showAll, sessionID, api],
  );
  // The language and the theme kind (for the diagrams of a later sub-issue) go on the page.
  useSignalEffect(() => {
    document.documentElement.lang = state.language.value;
    if (state.theme.value) document.body.dataset.theme = state.theme.value;
  });
  if (!session || !strings || !context) return null;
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
          <History
            state={state}
            api={api}
            changed={props.changed}
            controls={props.controls}
            context={context}
          />
          <Input {...props} />
        </>
      )}
      <Announcer state={state} />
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
    case 'jumpToLatest':
      controls.jump();
      return;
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
  }
}

const isRun = (value: unknown): value is RunMessage =>
  typeof value === 'object' &&
  value !== null &&
  (value as { type?: unknown }).type === 'run' &&
  (value as { protocol?: unknown }).protocol === PROTOCOL;

/**
 * Starts the app in `root`: restores the view state VS Code kept, listens to the host, and tells
 * it that it is ready. Returns a function that stops it (for the tests).
 */
export function start(api: WebviewApi, root: HTMLElement): () => void {
  const state = new ChatState(restoredState(api.getState()));
  const controls: Props['controls'] = {
    current: { jump: () => undefined, anchor: () => undefined },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** `setState` at once: a reload right after a keystroke still finds the draft (SPEC-CHAT-06). */
  const keep = () => {
    const saved = state.saved(controls.current.anchor() ?? state.scrollAnchor.peek());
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
  const onMessage = (event: MessageEvent) => {
    if (isRun(event.data)) {
      run(event.data, state, api, root, controls.current);
      return;
    }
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
  render(<App state={state} api={api} changed={changed} controls={controls} />, root);
  api.postMessage({ type: 'ready' });
  return () => {
    clearTimeout(timer);
    window.removeEventListener('message', onMessage);
    document.removeEventListener('visibilitychange', onVisibility);
    stopLinks();
    render(null, root);
  };
}
