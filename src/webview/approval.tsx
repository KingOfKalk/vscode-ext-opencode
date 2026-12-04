// The approval mode of the session (SPEC-PERM-01, -04): a picker in the toolbar of the input box,
// and the "Unattended" badge in the header while the session runs unattended (SPEC-CHAT-02,
// FR-PERM-07).
//
// The picker is a button that opens a list of the modes above it, as VS Code's drop-downs do: the
// button says what it opens (`aria-haspopup="listbox"`, `aria-expanded`), the list is a `listbox`
// with one `option` per mode, the current one `aria-selected`. The keyboard: Enter, Space, Down or
// Up on the button open the list with the current mode active; in the list Up, Down, Home and End
// move, Enter and Space choose, Escape and Tab close it, and the focus goes back to the button. A
// click outside closes it too. Choosing a mode runs `opencode.session.setApprovalMode` through the
// host (FR-UI-01), which asks first when unattended would approve pending requests; the picker
// shows the mode the host sends, so a mode that was not set never shows as set.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  type ViewApprovalMode,
  type ViewSession,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import { format, type WebviewApi } from './state';

/** The modes in the order the list shows them. */
const MODES: readonly ViewApprovalMode[] = ['asConfigured', 'unattended'];

/** The codicon of each mode: the shield of a permission, the closed eye of nobody watching. */
const ICONS: Record<ViewApprovalMode, string> = {
  asConfigured: 'shield',
  unattended: 'eye-closed',
};

const LIST_ID = 'oc-approval-list';
const optionId = (mode: ViewApprovalMode) => `oc-approval-option-${mode}`;

/** The "Unattended" badge of the header, in the warning colour; nothing in the other mode. */
export function UnattendedBadge({
  session,
  strings,
}: {
  session: ViewSession;
  strings: ChatStrings;
}) {
  if (session.approval !== 'unattended') return null;
  return (
    <span
      {...elementProps('chat.unattended-badge')}
      class="oc-badge oc-mode-badge"
      title={strings.approval.badgeHint}
    >
      <Codicon id="chat.unattended-icon" name={ICONS.unattended} />
      {strings.approval.badge}
    </span>
  );
}

interface PickerProps {
  session: ViewSession;
  strings: ChatStrings;
  api: WebviewApi;
}

/** The approval mode picker of the input toolbar; nothing while the host sends no mode. */
export function ApprovalPicker({ session, strings, api }: PickerProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const mode = session.approval;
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
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [open]);
  if (mode === undefined) return null;
  const show = () => {
    setActive(Math.max(0, MODES.indexOf(mode)));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const choose = (chosen: ViewApprovalMode) => {
    close();
    // Also the mode it shows: the host compares with what the last switch wants (a switch back
    // while unattended is still being written is a switch).
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS.setApprovalMode.command,
      sessionID: session.id,
      mode: chosen,
    });
  };
  const activeMode = MODES[active] ?? mode;
  return (
    <div {...elementProps('chat.approval')} ref={root} class="oc-picker">
      <button
        {...elementProps('chat.approval-picker', open ? 'expanded' : undefined)}
        ref={button}
        class="oc-picker-button"
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? LIST_ID : undefined}
        title={strings.approval.descriptions[mode]}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (open) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
      >
        <Codicon id="chat.approval-icon" name={ICONS[mode]} />
        <span {...elementProps('chat.approval-text')}>
          {format(strings.approval.current, strings.approval.modes[mode])}
        </span>
        <Codicon id="chat.approval-chevron-icon" name="chevron-down" />
      </button>
      {open && (
        <ul
          {...elementProps('chat.approval-list')}
          ref={list}
          id={LIST_ID}
          class="oc-picker-list"
          role="listbox"
          tabIndex={-1}
          aria-label={strings.approval.label}
          aria-activedescendant={optionId(activeMode)}
          onKeyDown={(event) => {
            switch (event.key) {
              case 'ArrowDown':
                setActive((index) => Math.min(MODES.length - 1, index + 1));
                break;
              case 'ArrowUp':
                setActive((index) => Math.max(0, index - 1));
                break;
              case 'Home':
                setActive(0);
                break;
              case 'End':
                setActive(MODES.length - 1);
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
          }}
          onBlur={(event) => {
            // The focus left the picker (another part of the page, or of VS Code): the list closes.
            const next = event.relatedTarget;
            if (next instanceof Node && root.current?.contains(next)) return;
            setOpen(false);
          }}
        >
          {MODES.map((each, index) => (
            <li
              key={each}
              {...elementProps('chat.approval-option', index === active ? 'active' : undefined)}
              id={optionId(each)}
              class="oc-picker-option"
              role="option"
              aria-selected={each === mode ? 'true' : 'false'}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(each)}
            >
              <span {...elementProps('chat.approval-option-mark')} class="oc-picker-check">
                {each === mode && <Codicon id="chat.approval-check-icon" name="check" />}
              </span>
              <span {...elementProps('chat.approval-option-text')} class="oc-picker-option-text">
                <span {...elementProps('chat.approval-option-label')}>
                  {strings.approval.modes[each]}
                </span>
                <span
                  {...elementProps('chat.approval-option-description')}
                  class="oc-picker-description"
                >
                  {strings.approval.descriptions[each]}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
