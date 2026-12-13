// The review mode of the session (SPEC-CHG-11, FR-CHG-12): a picker in the toolbar of the input box,
// beside the approval mode picker (approval.tsx), which it follows in look and keys.
//
// The picker is a button that opens a list of the modes above it: the button says what it opens
// (`aria-haspopup="listbox"`, `aria-expanded`), the list is a `listbox` with one `option` per mode,
// the current one `aria-selected`. The keyboard: Enter, Space, Down or Up on the button open the
// list with the current mode active; in the list Up, Down, Home and End move, Enter and Space
// choose, Escape and Tab close it, and the focus goes back to the button. A click outside closes it
// too. Choosing a mode runs `opencode.session.setReviewMode` through the host (FR-UI-01); the
// picker shows the mode the host sends, so a mode that was not saved never shows as set. The
// narrow layout (tokens.css) shows the icon only, as for the other pickers: the whole text
// stays its accessible name and tooltip. The list is the shared listbox of the input box.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  type ViewReviewMode,
  type ViewSession,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import { type ListMove, moved } from './input/keys';
import { Listbox } from './listbox';
import { format, type WebviewApi } from './state';

/** The modes in the order the list shows them: the strictest first ("Per change" since v0.7.0). */
const MODES: readonly ViewReviewMode[] = ['perChange', 'perTask', 'none'];

/**
 * The codicon of each mode: an open eye on every change (the closed eye is the unattended badge's),
 * the diff of what is to review after a task, a circle with a slash for none.
 */
const ICONS: Record<ViewReviewMode, string> = {
  perChange: 'eye',
  perTask: 'diff',
  none: 'circle-slash',
};

const LIST_ID = 'oc-review-list';

/** The keys that move in the list (the shared key table of the input box, without the pages). */
const LIST_MOVES: Record<string, ListMove> = {
  ArrowDown: 'next',
  ArrowUp: 'previous',
  Home: 'first',
  End: 'last',
};
const optionId = (mode: ViewReviewMode) => `oc-review-option-${mode}`;

interface PickerProps {
  session: ViewSession;
  strings: ChatStrings;
  api: WebviewApi;
}

/**
 * The review mode picker of the input toolbar; nothing while the host sends no mode or no
 * strings (an older host).
 */
export function ReviewPicker({ session, strings, api }: PickerProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const mode = session.review;
  const texts = strings.review;
  // The list takes the focus when it opens.
  useLayoutEffect(() => {
    if (open) list.current?.focus();
  }, [open]);
  // A click outside the picker closes the list.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      setOpen(false);
    };
    // Preact runs the cleanup after the next frame: keep the document of the effect.
    const doc = document;
    doc.addEventListener('mousedown', onDown, true);
    return () => doc.removeEventListener('mousedown', onDown, true);
  }, [open]);
  if (mode === undefined || texts === undefined || !MODES.includes(mode)) return null;
  const show = () => {
    setActive(Math.max(0, MODES.indexOf(mode)));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const choose = (chosen: ViewReviewMode) => {
    close();
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS.setReviewMode.command,
      sessionID: session.id,
      reviewMode: chosen,
    });
  };
  const activeMode = MODES[active] ?? mode;
  // The button shows the mode only, as the approval picker does; "Review: Per task" is its name
  // and tooltip.
  const full = format(texts.current, texts.modes[mode]);
  // SPEC-SUB-06: in a subagent's chat the mode is the main session's; a change goes to the subagent and its subagents.
  const inherited =
    session.parent !== undefined && strings.subagent ? `\n${strings.subagent.modes}` : '';
  return (
    <div {...elementProps('chat.review')} ref={root} class="oc-picker oc-picker-fixed">
      <button
        {...elementProps('chat.review-picker', open ? 'expanded' : undefined)}
        ref={button}
        class="oc-picker-button"
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? LIST_ID : undefined}
        aria-label={full}
        title={`${full}\n${texts.descriptions[mode]}${inherited}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (open) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
      >
        <Codicon id="chat.review-icon" name={ICONS[mode]} />
        <span {...elementProps('chat.review-text')} class="oc-picker-text">
          {texts.modes[mode]}
        </span>
        <Codicon id="chat.review-chevron-icon" name="chevron-down" extra="oc-picker-chevron" />
      </button>
      {open && (
        <Listbox
          ids={{ list: 'chat.review-list', option: 'chat.review-option' }}
          id={LIST_ID}
          label={texts.label}
          listClass="oc-dropdown oc-listbox oc-picker-list"
          optionClass="oc-listbox-option oc-picker-option"
          groups={[{ key: 'modes', options: MODES }]}
          active={active}
          optionId={optionId}
          keyOf={(each) => each}
          selected={(each) => each === mode}
          onHover={setActive}
          onChoose={(index) => choose(MODES[index] ?? mode)}
          focus={{
            ref: list,
            onKeyDown: (event) => {
              switch (event.key) {
                case 'ArrowDown':
                case 'ArrowUp':
                case 'Home':
                case 'End':
                  setActive((index) => moved(LIST_MOVES[event.key] ?? 'next', index, MODES.length));
                  break;
                case 'Enter':
                case ' ':
                  choose(activeMode);
                  break;
                case 'Escape':
                  close();
                  break;
                case 'Tab':
                  // Shift+Tab goes back to the button; Tab moves on as from any control, and the
                  // list closes as the focus leaves it (onBlur), without choosing (select-only
                  // combobox; no focus trap).
                  if (event.shiftKey) {
                    close();
                    break;
                  }
                  return;
                default:
                  return;
              }
              event.preventDefault();
              event.stopPropagation();
            },
            onBlur: (event) => {
              // The focus left the picker (another part of the page, or of VS Code): the list
              // closes.
              const next = event.relatedTarget;
              if (next instanceof Node && root.current?.contains(next)) return;
              setOpen(false);
            },
          }}
          render={(each) => (
            <>
              <span {...elementProps('chat.review-option-mark')} class="oc-listbox-mark">
                {each === mode && <Codicon id="chat.review-check-icon" name="check" />}
              </span>
              <span {...elementProps('chat.review-option-text')} class="oc-picker-option-text">
                <span {...elementProps('chat.review-option-label')}>{texts.modes[each]}</span>
                <span
                  {...elementProps('chat.review-option-description')}
                  class="oc-picker-description"
                >
                  {texts.descriptions[each]}
                </span>
              </span>
            </>
          )}
        />
      )}
    </div>
  );
}
