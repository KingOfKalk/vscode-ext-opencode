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
// shows the mode the host sends, so a mode that was not set never shows as set. The list is the
// shared listbox of the input box (listbox.tsx).
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  type ViewApprovalMode,
  type ViewSession,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import { type ListMove, moved } from './input/keys';
import { Listbox } from './listbox';
import { format, type WebviewApi } from './state';

/** The modes in the order the list shows them. */
const MODES: readonly ViewApprovalMode[] = ['asConfigured', 'unattended'];

/** The codicon of each mode: the shield of a permission, the closed eye of nobody watching. */
const ICONS: Record<ViewApprovalMode, string> = {
  asConfigured: 'shield',
  unattended: 'eye-closed',
};

const LIST_ID = 'oc-approval-list';

/** The keys that move in the list (the shared key table of the input box, without the pages). */
const LIST_MOVES: Record<string, ListMove> = {
  ArrowDown: 'next',
  ArrowUp: 'previous',
  Home: 'first',
  End: 'last',
};
const optionId = (mode: ViewApprovalMode) => `oc-approval-option-${mode}`;

/**
 * The "Unattended" badge of the header, in the warning colour; nothing in the other mode. In review
 * mode "per change" its tooltip says that edits still wait for review (SPEC-PERM-04 AC-3, issue 360).
 */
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
      title={
        session.review === 'perChange'
          ? (strings.approval.badgeHintPerChange ?? strings.approval.badgeHint)
          : strings.approval.badgeHint
      }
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
    // Preact runs the cleanup after the next frame: keep the document of the effect.
    const doc = document;
    doc.addEventListener('mousedown', onDown, true);
    return () => doc.removeEventListener('mousedown', onDown, true);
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
  // The button shows the mode only (issue 202); "Approval: As configured" is its name and tooltip.
  const full = format(strings.approval.current, strings.approval.modes[mode]);
  // SPEC-SUB-06: in a subagent's chat the mode is the main session's; a change goes to the subagent and its subagents.
  const inherited =
    session.parent !== undefined && strings.subagent ? `\n${strings.subagent.modes}` : '';
  return (
    <div {...elementProps('chat.approval')} ref={root} class="oc-picker oc-picker-fixed">
      <button
        {...elementProps('chat.approval-picker', open ? 'expanded' : undefined)}
        ref={button}
        class="oc-picker-button"
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? LIST_ID : undefined}
        aria-label={full}
        title={`${full}\n${strings.approval.descriptions[mode]}${inherited}`}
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
        <span {...elementProps('chat.approval-text')} class="oc-picker-text">
          {strings.approval.modes[mode]}
        </span>
        <Codicon id="chat.approval-chevron-icon" name="chevron-down" extra="oc-picker-chevron" />
      </button>
      {open && (
        <Listbox
          ids={{ list: 'chat.approval-list', option: 'chat.approval-option' }}
          id={LIST_ID}
          label={strings.approval.label}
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
              <span {...elementProps('chat.approval-option-mark')} class="oc-listbox-mark">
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
            </>
          )}
        />
      )}
    </div>
  );
}
