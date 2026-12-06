// The input box of the chat editor (SPEC-CHAT-02, -05, -18): one box with the chips row, the text
// area and the toolbar, and the completion popup above it. The keys follow one order (keys.ts):
// an IME composing, the open popup, the recall of earlier messages (#59), then the plain keys,
// which VS Code's keybindings act on (Enter sends, Escape stops).
//
// The popup opens when typing makes a token at the caret (`/` at the start, `@` after white space;
// completion.ts) for which there is a source, and stays open while that token is typed on. It
// closes when the token ends, the caret leaves it, the focus leaves the text area, an entry is
// accepted, or on Escape. While it is open the text area is an ARIA 1.2 combobox of its list: role
// `combobox`, `aria-expanded`, `aria-controls` and `aria-activedescendant` naming the active entry;
// the focus never leaves the text area. Outside of it the text area is a plain text box.
import { Fragment } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useSignalEffect } from '@preact/signals';
import { WEBVIEW_ACTIONS } from '../../chat/protocol';
import { postCommand, stopButton } from '../commands';
import { elementProps } from '../elements';
import type { ChatState, WebviewApi } from '../state';
import {
  accept,
  type CompletionSource,
  findToken,
  sameToken,
  shownEntries,
  type Token,
} from './completion';
import { replaceRange } from './field';
import { inputKey, moved } from './keys';
import { COMPLETION_LIST_ID, CompletionPopup, completionOptionId } from './popup';
import { recallFromKey } from './recallField';
import { type InputHandle, inputSlots, TOOLBAR_SLOTS } from './slots';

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
}

/** Keeps a key from the text area's default and from VS Code's keybindings (keys.ts). */
function keep(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

export function InputBox({ state, api, changed, sources }: InputBoxProps) {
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
  const results = live && source ? source.results(live.query) : undefined;
  const shown = results?.status === 'ready' ? shownEntries(results.groups) : undefined;
  const count = shown?.flat.length ?? 0;
  const activeIndex = Math.min(active, Math.max(0, count - 1));
  const popup = !results ? 'closed' : count > 0 ? 'active' : 'open';
  // The recall stands back while the popup takes the arrow keys (SPEC-CHAT-18).
  useLayoutEffect(() => {
    state.listOpen = popup !== 'closed';
    return () => {
      state.listOpen = false;
    };
  }, [state, popup]);

  if (!strings) return null;
  const connected = state.connection.value?.state === 'connected';
  const slots = inputSlots({ state, api, session, strings, connected, input: handle });

  /** Puts the entry at `index` in place of the token. */
  const acceptAt = (index: number) => {
    const field = ref.current;
    const entry = shown?.flat[index];
    if (!field || !entry || !live || !source) return;
    const done = accept(field.value, live, entry);
    replaceRange(field, live.start, live.end, entry.insert);
    field.setSelectionRange(done.caret, done.caret);
    state.draft.value = field.value;
    changed();
    open(undefined);
    // An entry that leaves a token (a folder, `@src/`) opens the popup for it again.
    follow(field, true);
    source.accepted?.(entry, live);
  };

  /** The popup is open with entries: the text area controls its list. */
  const expanded = popup === 'active';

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
        aria-activedescendant={expanded ? completionOptionId(activeIndex) : undefined}
        ref={ref}
        class="oc-input"
        // One line; the style sheet grows it with its content up to ten lines, at most 30% of the window (field-sizing).
        rows={1}
        aria-label={strings.input}
        aria-describedby={KEY_HINT}
        placeholder={strings.placeholder}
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
        {/* The controls on the left, `[+] [/] Agent Model Approval` (slots.tsx); an empty slot
            renders nothing. */}
        <div {...elementProps('chat.input-controls')} class="oc-input-slot">
          {TOOLBAR_SLOTS.map((name) => (
            <Fragment key={name}>{slots.toolbar[name]}</Fragment>
          ))}
        </div>
        <span {...elementProps('chat.key-hint')} class="oc-key-hint" id={KEY_HINT}>
          {strings.keyHint}
        </span>
        <div {...elementProps('chat.input-status')} class="oc-input-slot">
          {slots.status}
        </div>
        {/* Stop while the session itself works; its subagents alone leave Send here. */}
        {session?.busy ? (
          stopButton('chat.stop', session, strings, connected, api)
        ) : (
          <button
            {...elementProps('chat.send')}
            class="oc-button"
            type="button"
            onClick={() => {
              const sessionID = state.sessionID.peek();
              if (sessionID !== undefined) postCommand(api, sessionID, WEBVIEW_ACTIONS.send);
            }}
          >
            {strings.send}
          </button>
        )}
      </div>
    </div>
  );
}
