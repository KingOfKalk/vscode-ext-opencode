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
import { Fragment, type Ref } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useSignalEffect } from '@preact/signals';
import {
  type ChatStrings,
  type ToolbarStrings,
  type ViewSession,
  WEBVIEW_ACTIONS,
} from '../../chat/protocol';
import { Codicon } from '../codicon';
import { postCommand } from '../commands';
import { elementProps } from '../elements';
import { counted } from '../format';
import { type ChatState, subagentLocked, type WebviewApi } from '../state';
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
  /** Send or Queue: the button left of Stop, one element in every state (issue 219). */
  const primary = useRef<HTMLButtonElement>(null);
  /** Whether Stop was shown in the last render: a Stop under way keeps it, but never starts it. */
  const stopShown = useRef(false);
  /** Stop went while it had the focus (nothing works any more): Send takes it (issue 219). */
  const stopLost = useRef(false);
  useLayoutEffect(() => {
    if (!stopLost.current) return;
    stopLost.current = false;
    state.focusLost = false;
    primary.current?.focus();
  });
  // Removed while focused (the session was deleted): the deleted notice takes the focus.
  useLayoutEffect(() => {
    const input = ref.current;
    return () => {
      const focused = document.activeElement;
      // Send or Queue goes with the input box: the deleted notice takes the focus (its own refs
      // are still set while its parent's cleanup runs).
      if (primary.current !== null && focused === primary.current) state.focusLost = true;
      if (input !== null && focused === input) {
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
  // A subagent that starts to work locks the text box (SPEC-SUB-06): no popup stays open on it.
  const lockedNow = subagentLocked(session);
  useEffect(() => {
    if (lockedNow) open(undefined);
  }, [lockedNow]);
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
          : strings &&
            counted(
              strings.completion.count,
              count,
              state.language.value,
              count.toLocaleString(state.language.value),
            );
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
  // SPEC-SUB-06: a subagent's chat editor has hints of its own. While it works the text box is
  // read-only and says so (its name too); while it is idle it says where a message goes, unless
  // messages are held.
  const locked = subagentLocked(session);
  const child = session?.parent !== undefined ? strings.subagent : undefined;
  const hint = locked
    ? (child?.working ?? toolbar?.hintWorking)
    : session?.held === true
      ? toolbar?.hintHeld
      : session?.busy
        ? toolbar?.hintWorking
        : child?.idle;
  // The name of the text box is the hint only where it says what Enter does (queueing) or why
  // typing is impossible; the idle subagent's hint is a placeholder only.
  const named = locked || session?.held === true || session?.busy === true ? hint : undefined;
  const busy = session?.busy === true;
  /** Queue stands in place of Send while the session itself works. */
  const queueing = busy && toolbar !== undefined;
  /**
   * Stop shows while the session or any of its subagents works. A Stop under way (SPEC-CHAT-07,
   * "Stopping...") keeps it in the moment nothing works, so it does not jump away; it never
   * starts it (nothing was working before: no Stop to keep).
   */
  const working =
    busy || (session?.subagents ?? 0) > 0 || (session?.stopping === true && stopShown.current);
  stopShown.current = working;
  const send = () => {
    if (locked) return;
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
        readOnly={locked}
        aria-readonly={locked ? 'true' : undefined}
        aria-label={named ?? strings.input}
        aria-describedby={KEY_HINT}
        placeholder={hint ?? strings.placeholder}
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
          {queueing ? toolbar.keyHintQueue : strings.keyHint}
        </span>
        <div {...elementProps('chat.input-status')} class="oc-input-slot oc-input-status">
          {slots.status}
        </div>
        {/* Stop is always the last button, at the right end (issue 219), while the session or a
            subagent works. Left of it stands Queue while the session itself works (issue 193; two
            plain buttons), else Send (idle, or only subagents work). Send and Queue are one
            `button` element, always there, so the focus stays when the one turns into the other;
            Stop hands the focus to it when it goes. */}
        <ToolbarPrimary
          queueing={queueing}
          inert={locked}
          strings={strings}
          toolbar={toolbar}
          connected={connected}
          onSend={send}
          buttonRef={primary}
        />
        {working && session && (
          <ToolbarStop
            session={session}
            strings={strings}
            connected={connected}
            api={api}
            focusLost={() => {
              // If the input box goes too (a deleted session), the deleted notice takes it.
              state.focusLost = true;
              stopLost.current = true;
            }}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Send, or Queue while the session itself works (issue 193, issue 219), left of Stop: one `button`
 * element in both states, so the focus stays when the one turns into the other. Queue runs Send,
 * which queues (SPEC-CHAT-05); without a connection it is `aria-disabled` and does nothing, as Stop
 * is. The text is the accessible name: the narrow toolbar shows the icon only (issue 216,
 * tokens.css).
 */
function ToolbarPrimary({
  queueing,
  inert,
  strings,
  toolbar,
  connected,
  onSend,
  buttonRef,
}: {
  queueing: boolean;
  /** A subagent that works takes no message (SPEC-SUB-06): the button does nothing. */
  inert: boolean;
  strings: ChatStrings;
  toolbar: ToolbarStrings | undefined;
  connected: boolean;
  onSend: () => void;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  const text = queueing ? (toolbar?.queue ?? strings.send) : strings.send;
  return (
    <button
      {...elementProps(queueing ? 'chat.queue-button' : 'chat.send')}
      ref={buttonRef}
      class={
        queueing ? 'oc-button oc-toolbar-button oc-queue-button' : 'oc-button oc-toolbar-button'
      }
      type="button"
      aria-label={text}
      title={queueing ? toolbar?.queueTitle : toolbar?.sendTitle}
      aria-disabled={inert || (queueing && !connected) ? 'true' : undefined}
      onClick={() => {
        if (!inert && (!queueing || connected)) onSend();
      }}
    >
      <Codicon
        id={queueing ? 'chat.queue-button-icon' : 'chat.send-icon'}
        name={queueing ? 'list-ordered' : 'send'}
      />
      <span
        {...elementProps(queueing ? 'chat.queue-button-text' : 'chat.send-text')}
        class="oc-toolbar-label"
      >
        {text}
      </span>
    </button>
  );
}

/**
 * Stop at the right end of the toolbar, its only place (issue 219, SPEC-CHAT-07): runs
 * `opencode.chat.cancel`, which stops the session and its subagents (SPEC-SUB-05). While a Stop is
 * under way it says "Stopping..." and does nothing, and so it does while not connected;
 * `aria-disabled` keeps it focusable, so the focus stays on it. Its text is its accessible name and
 * tooltip too: the narrow toolbar shows the icon only (issue 216, tokens.css). When it goes while
 * it has the focus (nothing works any more), it says so: `focusLost`, and Send takes the focus.
 */
function ToolbarStop({
  session,
  strings,
  connected,
  api,
  focusLost,
}: {
  session: ViewSession;
  strings: ChatStrings;
  connected: boolean;
  api: WebviewApi;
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
  const stopping = session.stopping === true;
  const disabled = stopping || !connected;
  const text = stopping ? strings.stopping : strings.stop;
  return (
    <button
      {...elementProps('chat.stop', stopping ? 'stopping' : undefined)}
      ref={ref}
      class="oc-button oc-stop-button"
      type="button"
      aria-label={text}
      title={text}
      aria-disabled={disabled ? 'true' : undefined}
      onClick={() => {
        if (!disabled) postCommand(api, session.id, WEBVIEW_ACTIONS.cancel);
      }}
    >
      <Codicon id="chat.stop-icon" name="debug-stop" />
      <span {...elementProps('chat.stop-text')} class="oc-toolbar-label">
        {text}
      </span>
    </button>
  );
}
