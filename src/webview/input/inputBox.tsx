// The input box of the chat editor (SPEC-CHAT-02, -05, -18): one box with the chips row, the text
// area and the toolbar, and the completion popup above it. The keys follow one order (keys.ts):
// an IME composing, the open popup, the recall of earlier messages (#59), then the plain keys,
// which VS Code's keybindings act on (Enter sends, Escape stops).
//
// The popup opens when typing makes a token at the caret (`/` at the start, `@` after white space;
// completion.ts) for which there is a source that does not decline it, and stays open while that
// token is typed on. It closes when the token ends, the caret leaves it, the focus leaves the text
// area, an entry is accepted, or on Escape. While it is open the text area is an ARIA 1.2 combobox
// of its list: role `combobox`, `aria-expanded`, `aria-controls` and `aria-activedescendant`
// naming the active entry; the focus never leaves the text area. Outside of it the text area is a
// plain text box. What the popup shows ("12 suggestions", "No matches", "Loading
// suggestions...") is said through the polite announcer, as the recall's position is.
import { computed } from '@preact/signals';
import { Fragment } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useSignalEffect } from '@preact/signals';
import { type ToolbarStrings, WEBVIEW_ACTIONS } from '../../chat/protocol';
import { Codicon } from '../codicon';
import { postCommand, stopButton } from '../commands';
import { elementProps } from '../elements';
import { type ChatState, format, type WebviewApi } from '../state';
import {
  type CompletionSource,
  findToken,
  insertedRange,
  sameToken,
  shownEntries,
  type Token,
} from './completion';
import { replaceRange } from './field';
import { inputKey, moved } from './keys';
import { COMPLETION_LIST_ID, CompletionPopup, completionOptionId } from './popup';
import { recallFromKey } from './recallField';
import { type InputHandle, type SlotsFactory, TOOLBAR_SLOTS } from './slots';

/** Tells the host whether the input box has the focus: the context key of Enter and Escape. */
export function reportFocus(api: WebviewApi, state: ChatState, focused: boolean): void {
  if (state.inputFocused === focused) return;
  state.inputFocused = focused;
  api.postMessage({ type: 'inputFocus', focused });
}

/** The `id` of the key hint, which describes the input box. */
const KEY_HINT = 'oc-key-hint';

interface InputBoxProps {
  state: ChatState;
  api: WebviewApi;
  /** Called after any change of the view state: the draft. */
  changed: () => void;
  sources: readonly CompletionSource[];
  slots: SlotsFactory;
}

/** Keeps a key from the text area's default and from VS Code's keybindings (keys.ts). */
function keep(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

export function InputBox({ state, api, changed, sources, slots: fill }: InputBoxProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  /** The token the popup is open for; undefined while it is closed. */
  const [token, setToken] = useState<Token | undefined>(undefined);
  const [active, setActive] = useState(0);
  const strings = state.strings.value;
  const session = state.session.value;
  const draft = state.draft.value;
  useSignalEffect(() => {
    const request = state.focusRequest.value;
    if (request <= state.focusHandled || !ref.current) return;
    state.focusHandled = request;
    state.focusLost = false;
    ref.current.focus();
  });
  /** Send or Stop: the last button of the toolbar, one element in every state. */
  const last = useRef<HTMLButtonElement>(null);
  /** Queue went while it had the focus (the session is done): Send takes it (issue 193). */
  const queueLost = useRef(false);
  useLayoutEffect(() => {
    if (!queueLost.current) return;
    queueLost.current = false;
    state.focusLost = false;
    last.current?.focus();
  });
  // Removed while focused (the session was deleted): the deleted notice takes the focus.
  useLayoutEffect(() => {
    const input = ref.current;
    return () => {
      if (input !== null && document.activeElement === input) {
        state.focusLost = true;
        reportFocus(api, state, false);
      }
    };
  }, [state, api]);

  /** The token the popup is open for, for the handlers between two renders. */
  const opened = useRef<Token | undefined>(undefined);
  const open = (next: Token | undefined) => {
    const before = opened.current;
    opened.current = next;
    if (next && (!sameToken(next, before) || before?.query !== next.query)) setActive(0);
    setToken(next);
  };
  /**
   * Follows the token at the caret: `opening` (the user typed) may open the popup for a new
   * token; otherwise (the caret moved) it only follows or closes the open one.
   */
  const follow = (field: HTMLTextAreaElement, opening: boolean) => {
    const found = findToken(field.value, field.selectionStart, field.selectionEnd);
    open(!found || (!opening && !sameToken(found, opened.current)) ? undefined : found);
  };
  const handle: InputHandle = {
    focus: () => ref.current?.focus(),
    replace: (start, end, text) => {
      const field = ref.current;
      if (!field) return;
      // Undo keeps a change only of a focused field, and the popup it may open is the field's.
      field.focus();
      replaceRange(field, start, end, text);
      state.draft.value = field.value;
      changed();
      follow(field, true);
    },
  };

  // The open token still stands in the text (a send or the host may have changed it).
  const found = token ? findToken(draft, token.caret) : undefined;
  const live = sameToken(found, token) ? found : undefined;
  const source = live && sources.find((each) => each.trigger === live.trigger);
  const query = live && source ? live.query : undefined;
  // The source is asked once per query, in a computed signal: again only when a signal it read
  // changes (its results from the host), not on every render.
  const asked = useMemo(
    () => (source && query !== undefined ? computed(() => source.results(query)) : undefined),
    [source, query],
  );
  const answer = asked?.value;
  // A source that declines the query (`none`) opens no popup.
  const results = answer && answer.status !== 'none' ? answer : undefined;
  const shown = useMemo(
    () => (results?.status === 'ready' ? shownEntries(results.groups) : undefined),
    [results],
  );
  const count = shown?.flat.length ?? 0;
  const activeIndex = Math.min(active, Math.max(0, count - 1));
  const popup = !results ? 'closed' : count > 0 ? 'active' : 'open';
  /** The source whose popup is open: it hears when it closes. */
  const shownSource = results ? source : undefined;
  useEffect(() => {
    if (!shownSource) return;
    return () => shownSource.closed?.();
  }, [shownSource]);
  // A token that no longer stands in the text closes the popup for good: no old token comes back.
  const stale = token !== undefined && live === undefined;
  useEffect(() => {
    if (stale) open(undefined);
  }, [stale]);
  // The recall stands back while the popup takes the arrow keys (SPEC-CHAT-18).
  useLayoutEffect(() => {
    state.listOpen = popup !== 'closed';
    return () => {
      state.listOpen = false;
    };
  }, [state, popup]);
  // What the popup shows, said through the polite announcer (its debounce: app.tsx), once per
  // change: a list cut to 100 entries says "100 suggestions" once, not on every keystroke.
  const said = !results
    ? undefined
    : results.status === 'loading'
      ? strings?.completion.loading
      : results.pending === true
        ? undefined
        : count === 0
          ? strings?.completion.empty
          : count === 1
            ? strings?.completion.one
            : strings &&
              format(strings.completion.count, count.toLocaleString(state.language.value));
  const lastSaid = useRef<string | undefined>(undefined);
  const closed = results === undefined;
  useEffect(() => {
    if (closed) lastSaid.current = undefined;
    if (said === undefined || said === lastSaid.current) return;
    lastSaid.current = said;
    state.inputSaid.value = { text: said, count: state.inputSaid.peek().count + 1 };
  }, [state, said, closed]);

  if (!strings) return null;
  const connected = state.connection.value?.state === 'connected';
  const slots = fill({ state, api, session, strings, connected, input: handle });
  // issue 202: the hint of the text box follows the state: idle, the session works, messages are held.
  // It is the placeholder, and in the two queueing states the accessible name too.
  const toolbar = strings.toolbar;
  const queueing =
    session?.held === true ? toolbar?.hintHeld : session?.busy ? toolbar?.hintWorking : undefined;
  const send = () => {
    const sessionID = state.sessionID.peek();
    if (sessionID !== undefined) postCommand(api, sessionID, WEBVIEW_ACTIONS.send);
  };

  /** Puts the entry at `index` in place of the token. */
  const acceptAt = (index: number) => {
    const field = ref.current;
    const entry = shown?.flat[index];
    if (!field || !entry || !live || !source) return;
    const before = field.value;
    const inserted = insertedRange(live, entry);
    replaceRange(field, live.start, live.end, entry.insert);
    field.setSelectionRange(inserted.end, inserted.end);
    state.draft.value = field.value;
    changed();
    open(undefined);
    // An entry that leaves a token (a folder, `@src/`) opens the popup for it again; one that
    // changed nothing (the source offers what is typed) does not, so the next Tab moves on.
    if (field.value !== before) follow(field, true);
    source.accepted?.(entry, live, inserted);
  };

  /** The popup is open with entries: the text area controls its list. */
  const expanded = popup === 'active';
  const activeEntry = expanded ? shown?.flat[activeIndex] : undefined;

  return (
    <div {...elementProps('chat.input-row')} class="oc-input-box">
      {results && source && (
        <CompletionPopup
          label={source.label}
          results={results}
          shown={shown}
          active={activeIndex}
          strings={strings.completion}
          language={state.language.value}
          onHover={setActive}
          onChoose={acceptAt}
        />
      )}
      {slots.chips}
      <textarea
        {...elementProps('chat.input')}
        // A text area is a combobox only while its popup is open (as GitHub's comment boxes do):
        // ARIA in HTML allows it no role, which the element's type says; the cast is deliberate.
        role={popup === 'closed' ? undefined : ('combobox' as 'textbox')}
        aria-autocomplete={popup === 'closed' ? undefined : 'list'}
        aria-expanded={popup === 'closed' ? undefined : expanded ? 'true' : 'false'}
        aria-controls={expanded ? COMPLETION_LIST_ID : undefined}
        aria-activedescendant={activeEntry ? completionOptionId(activeEntry) : undefined}
        ref={ref}
        class="oc-input"
        // One line; the style sheet grows it with its content up to ten lines, at most 30% of the window (field-sizing).
        rows={1}
        aria-label={queueing ?? strings.input}
        aria-describedby={KEY_HINT}
        placeholder={queueing ?? strings.placeholder}
        value={draft}
        onInput={(event) => {
          const field = event.currentTarget;
          state.draft.value = field.value;
          changed();
          // An IME composes: the popup waits for the composed text (compositionend).
          if (!(event as InputEvent).isComposing) follow(field, true);
        }}
        onCompositionEnd={(event) => follow(event.currentTarget, true)}
        onKeyUp={(event) => {
          if (opened.current) follow(event.currentTarget, false);
        }}
        onClick={(event) => {
          if (opened.current) follow(event.currentTarget, false);
        }}
        onFocus={() => reportFocus(api, state, true)}
        onBlur={() => {
          reportFocus(api, state, false);
          open(undefined);
        }}
        onKeyDown={(event) => {
          const decision = inputKey({
            key: event.key,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            composing: event.isComposing || event.keyCode === 229,
            popup,
            loading:
              results !== undefined && (results.status === 'loading' || results.pending === true),
          });
          switch (decision.kind) {
            // An IME composes: its keys (Enter picks a candidate, Escape drops the composition)
            // belong to it; none sends, stops or reaches VS Code.
            case 'ime':
              event.stopPropagation();
              return;
            // The popup's keys: neither the text area nor VS Code sees them (no newline, no send,
            // no Stop).
            case 'move':
              keep(event);
              setActive(moved(decision.move, activeIndex, count));
              return;
            case 'accept':
              keep(event);
              acceptAt(activeIndex);
              return;
            case 'close':
              keep(event);
              open(undefined);
              return;
            // Enter while the entries load: nothing (issue 169), not even VS Code's Send.
            case 'wait':
              keep(event);
              return;
            // ArrowUp and ArrowDown recall earlier messages (SPEC-CHAT-18), else move the caret.
            case 'recall':
              if (recallFromKey(event, state, changed)) open(undefined);
              return;
            // Plain Enter inserts no newline: VS Code's keybinding of `opencode.chat.send` sends
            // (SPEC-CHAT-05, SPEC-SES-06). Shift+Enter (and the other modifiers) insert one.
            case 'send':
              event.preventDefault();
              return;
            default:
              return;
          }
        }}
      />
      <div {...elementProps('chat.input-toolbar')} class="oc-input-toolbar">
        {/* The controls on the left, `[+] [/] Agent Model Approval` (slots.tsx), icon and value only; an
            empty slot renders nothing. */}
        <div {...elementProps('chat.input-controls')} class="oc-input-slot oc-input-controls">
          {TOOLBAR_SLOTS.map((name) => (
            <Fragment key={name}>{slots.toolbar[name]}</Fragment>
          ))}
        </div>
        <span {...elementProps('chat.key-hint')} class="oc-visually-hidden" id={KEY_HINT}>
          {/* Enter queues while the session works (Queue stands there), else it sends. */}
          {session?.busy === true && toolbar !== undefined ? toolbar.keyHintQueue : strings.keyHint}
        </span>
        <div {...elementProps('chat.input-status')} class="oc-input-slot oc-input-status">
          {slots.status}
        </div>
        {/* Queue and Stop while the session itself works (issue 193; two plain buttons); its subagents
            alone leave Send here. The last child is one `button` element in all states, so the focus
            stays when Send turns into Stop; Queue hands it to Send when it goes. */}
        {session?.busy === true && toolbar !== undefined && (
          <QueueButton
            strings={toolbar}
            connected={connected}
            onQueue={send}
            focusLost={() => {
              // If the input box goes too (a deleted session), the deleted notice takes it.
              state.focusLost = true;
              queueLost.current = true;
            }}
          />
        )}
        {session?.busy ? (
          stopButton('chat.stop', session, strings, connected, api, last)
        ) : (
          <button
            {...elementProps('chat.send')}
            ref={last}
            class="oc-button"
            type="button"
            title={toolbar?.sendTitle}
            onClick={send}
          >
            {strings.send}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Queue beside Stop while the session itself works (issue 193): it runs Send, which queues
 * (SPEC-CHAT-05). Without a connection it is `aria-disabled` and does nothing, as Stop is. When it
 * goes while it has the focus (the session is done), it says so: `focusLost`.
 */
function QueueButton({
  strings,
  connected,
  onQueue,
  focusLost,
}: {
  strings: ToolbarStrings;
  connected: boolean;
  onQueue: () => void;
  focusLost: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  /** The latest `focusLost`: the cleanup below runs once, when the button goes. */
  const lost = useRef(focusLost);
  lost.current = focusLost;
  useLayoutEffect(() => {
    const button = ref.current;
    return () => {
      if (button !== null && document.activeElement === button) lost.current();
    };
  }, []);
  return (
    <button
      {...elementProps('chat.queue-button')}
      ref={ref}
      class="oc-button oc-queue-button"
      type="button"
      // Its text is its name: the narrow toolbar shows the icon only (issue 216, tokens.css).
      aria-label={strings.queue}
      title={strings.queueTitle}
      aria-disabled={connected ? undefined : 'true'}
      onClick={() => {
        if (connected) onQueue();
      }}
    >
      <Codicon id="chat.queue-button-icon" name="list-ordered" />
      <span {...elementProps('chat.queue-button-text')} class="oc-toolbar-label">
        {strings.queue}
      </span>
    </button>
  );
}
