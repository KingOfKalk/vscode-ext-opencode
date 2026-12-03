// A permission card in the pending area (SPEC-PERM-02, -08, SPEC-SUB-03): the tool and what it
// asks for, the subagent that asks, and the answers. "Allow once" replies `once`; "Save for this
// project" replies `always` and shows the exact patterns OpenCode saves (offered by the host only
// where it may be, never for edits or `*`); Deny replies `reject`, "Deny and stop" without
// feedback (the turn ends) and "Deny with feedback" with it (the agent goes on, decision 18). A
// deny of a step with other pending requests asks in place first, as OpenCode denies them all.
// The buttons run the `opencode.pending.*` commands through the host (FR-UI-01), which checks
// every answer (chat/checks.ts, permissions/broker.ts).
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  MAX_FEEDBACK_LENGTH,
  type ViewPending,
  WEBVIEW_ACTIONS,
  type WebviewAction,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import { format, type WebviewApi } from './state';

/** The answers a card's buttons carry, for the commands run without a request (`run`). */
export type CardAnswer = 'allowOnce' | 'allowAndSave' | 'deny';

/**
 * The attribute that names a card's request, and the one that names what a button answers: the
 * commands of the Command Palette find the focused card and click its button (`answerFocused`).
 */
export const REQUEST_ATTRIBUTE = 'data-request';
const REQUEST = REQUEST_ATTRIBUTE;
const ANSWER = 'data-answer';

interface CardProps {
  item: ViewPending;
  strings: ChatStrings;
  sessionID: string;
  connected: boolean;
  api: WebviewApi;
  /** The focus was in this card when it went: what comes next takes it. */
  focusLost: (requestID: string) => void;
}

export function PermissionCard({ item, strings, sessionID, connected, api, focusLost }: CardProps) {
  const texts = strings.permission;
  const [feedback, setFeedback] = useState('');
  const [confirming, setConfirming] = useState(false);
  const card = useRef<HTMLElement>(null);
  const confirm = useRef<HTMLDivElement>(null);
  const denyAll = useRef<HTMLButtonElement>(null);
  const deny = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const sending = item.sending === true;
  // Inert while a reply is on its way or not connected; `aria-disabled` keeps the focus on it.
  const inert = sending || !connected;
  const count = (item.step?.length ?? 0) + 1;
  const withFeedback = feedback.trim() !== '';
  const hintID = `oc-deny-hint-${item.id}`;
  const confirmID = `oc-confirm-${item.id}`;

  // The confirmation takes the focus; when it closes with the focus in it (Cancel, Escape, Deny
  // all, or the step shrank to this request), Deny gets it back.
  useEffect(() => {
    if (confirming) denyAll.current?.focus();
    else if (returnFocus.current) deny.current?.focus();
    returnFocus.current = false;
  }, [confirming]);
  const closeConfirmation = () => {
    if (confirm.current?.contains(document.activeElement)) returnFocus.current = true;
    setConfirming(false);
  };
  // A step that has no other pending request any more needs no confirmation.
  useEffect(() => {
    if (count === 1 && confirming) closeConfirmation();
  }, [count, confirming]);
  const { id } = item;
  useLayoutEffect(() => {
    const element = card.current;
    return () => {
      if (element !== null && element.contains(document.activeElement)) focusLost(id);
    };
  }, [focusLost, id]);

  const answer = (action: WebviewAction, args: Record<string, unknown> = {}) => {
    if (inert) return;
    api.postMessage({
      type: 'command',
      command: action.command,
      sessionID,
      request: item.id,
      ...args,
    });
  };
  const denyNow = (confirmed: boolean) => {
    if (inert) return;
    if (count > 1 && !confirmed) {
      setConfirming(true);
      return;
    }
    answer(WEBVIEW_ACTIONS.deny, {
      ...(withFeedback ? { feedback } : {}),
      // The requests the user saw and confirmed: the host denies only if they are the step.
      ...(count > 1 ? { step: [item.id, ...(item.step ?? []).map((other) => other.id)] } : {}),
    });
    closeConfirmation();
  };
  const name = permissionName(item, strings);
  const button = (disabled: boolean) => ({
    class: 'oc-button',
    type: 'button' as const,
    'aria-disabled': disabled ? ('true' as const) : undefined,
  });

  return (
    <section
      {...elementProps(
        'chat.permission-card',
        sending ? 'sending' : confirming ? 'confirming' : undefined,
      )}
      ref={card}
      class="oc-card"
      role="group"
      tabIndex={-1}
      aria-label={name}
      aria-busy={sending ? 'true' : undefined}
      {...{ [REQUEST]: item.id }}
    >
      <p {...elementProps('chat.permission-heading')} class="oc-card-heading">
        <Codicon id="chat.permission-icon" name="shield" />
        <span {...elementProps('chat.permission-action')} class="oc-card-action">
          {item.action}
        </span>
        {item.subagent !== undefined && (
          <span {...elementProps('chat.permission-subagent')} class="oc-card-meta">
            {format(texts.fromSubagent, item.subagent)}
          </span>
        )}
      </p>
      {(item.targets?.length ?? 0) > 0 && (
        <>
          <p {...elementProps('chat.permission-targets-label')} class="oc-card-label">
            {texts.targets}
          </p>
          <ul {...elementProps('chat.permission-targets')} class="oc-card-list">
            {item.targets?.map((target, index) => (
              <li key={index} {...elementProps('chat.permission-target')} class="oc-card-code">
                {target}
              </li>
            ))}
          </ul>
        </>
      )}
      {item.canSave && (item.patterns?.length ?? 0) > 0 && (
        <>
          <p {...elementProps('chat.permission-patterns-label')} class="oc-card-label">
            {texts.patterns}
          </p>
          <ul {...elementProps('chat.permission-patterns')} class="oc-card-list">
            {item.patterns?.map((pattern, index) => (
              <li key={index} {...elementProps('chat.permission-pattern')} class="oc-card-code">
                {pattern}
              </li>
            ))}
          </ul>
        </>
      )}
      {confirming ? (
        <div
          {...elementProps('chat.permission-confirm')}
          ref={confirm}
          class="oc-card-confirm"
          role="group"
          aria-labelledby={confirmID}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            closeConfirmation();
          }}
        >
          <p {...elementProps('chat.permission-confirm-text')} id={confirmID}>
            {format(texts.confirmDeny, String(count))}
          </p>
          <ul {...elementProps('chat.permission-step')} class="oc-card-list">
            {[item.text, ...(item.step ?? []).map((other) => other.text)].map((text, index) => (
              <li key={index} {...elementProps('chat.permission-step-item')} class="oc-card-code">
                {text}
              </li>
            ))}
          </ul>
          <div {...elementProps('chat.permission-confirm-actions')} class="oc-card-actions">
            <button
              {...elementProps('chat.permission-deny-all')}
              {...button(inert)}
              ref={denyAll}
              {...{ [ANSWER]: 'deny' }}
              onClick={() => denyNow(true)}
            >
              {format(texts.denyAll, String(count))}
            </button>
            <button
              {...elementProps('chat.permission-confirm-cancel')}
              class="oc-button oc-secondary-button"
              type="button"
              onClick={closeConfirmation}
            >
              {texts.cancel}
            </button>
          </div>
        </div>
      ) : (
        <div {...elementProps('chat.permission-actions')} class="oc-card-actions">
          <button
            {...elementProps('chat.permission-allow-once')}
            {...button(inert)}
            {...{ [ANSWER]: 'allowOnce' }}
            onClick={() => answer(WEBVIEW_ACTIONS.allowOnce)}
          >
            {texts.allowOnce}
          </button>
          {item.canSave && (
            <button
              {...elementProps('chat.permission-save')}
              {...button(inert)}
              class="oc-button oc-secondary-button"
              title={texts.saveTooltip}
              {...{ [ANSWER]: 'allowAndSave' }}
              onClick={() => answer(WEBVIEW_ACTIONS.allowAndSave)}
            >
              {texts.allowAndSave}
            </button>
          )}
          <textarea
            {...elementProps('chat.permission-feedback')}
            class="oc-card-feedback"
            rows={1}
            aria-label={texts.feedback}
            placeholder={texts.feedback}
            maxLength={MAX_FEEDBACK_LENGTH}
            value={feedback}
            onInput={(event) => setFeedback(event.currentTarget.value)}
            onKeyDown={(event) => {
              // Enter denies with the feedback; Shift+Enter is a new line.
              if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
              event.preventDefault();
              if (withFeedback) denyNow(false);
            }}
          />
          <button
            {...elementProps('chat.permission-deny')}
            {...button(inert)}
            class="oc-button oc-secondary-button"
            ref={deny}
            aria-describedby={hintID}
            {...{ [ANSWER]: 'deny' }}
            onClick={() => denyNow(false)}
          >
            {withFeedback ? texts.denyWithFeedback : texts.denyAndStop}
          </button>
          <p {...elementProps('chat.permission-deny-hint')} class="oc-note" id={hintID}>
            {item.subagent === undefined ? texts.denyHint : texts.denyHintSubagent}
          </p>
        </div>
      )}
      {/* No live region: `aria-busy` says it, and the polite announcer says how it ended. */}
      {sending && (
        <p {...elementProps('chat.permission-sending')} class="oc-note">
          {texts.sending}
        </p>
      )}
    </section>
  );
}

/**
 * "Permission needed: npm test, from subagent explore": the name of a card and its announcement
 * (SPEC-PLAT-03, SPEC-SUB-03).
 */
export function permissionName(item: ViewPending, strings: ChatStrings): string {
  const name = format(strings.pendingPermission, item.text);
  return item.subagent === undefined
    ? name
    : `${name}, ${format(strings.permission.fromSubagent, item.subagent)}`;
}

/** The cards of the pending area, in order. */
export function cardsIn(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(`[${REQUEST}]`)];
}
const cards = cardsIn;

/** The card that has the focus, if one has. */
function focusedCard(): HTMLElement | undefined {
  const active = document.activeElement;
  return active instanceof Element
    ? (active.closest<HTMLElement>(`[${REQUEST}]`) ?? undefined)
    : undefined;
}

/**
 * `opencode.pending.focusNext` (SPEC-PLAT-02): the focus goes to the card after the focused one,
 * or to the first; after the last, the first again.
 */
export function focusNextCard(root: ParentNode): void {
  const all = cards(root);
  const current = focusedCard();
  const index = current === undefined ? -1 : all.indexOf(current);
  all[(index + 1) % Math.max(all.length, 1)]?.focus();
}

/**
 * Allow once, Save for this project or Deny of the Command Palette (or a keybinding): the card
 * that has the focus answers as if its button was clicked. Without a focused card nothing is
 * answered: the first card gets the focus, so the user sees which request a second run answers.
 * `not-offered`: the focused card has no such button (Save for this project).
 */
export function answerFocused(
  root: ParentNode,
  answer: CardAnswer,
): 'answered' | 'focused' | 'not-offered' | 'none' {
  const card = focusedCard();
  if (!card) {
    const first = cards(root)[0];
    first?.focus();
    return first ? 'focused' : 'none';
  }
  const button = card.querySelector<HTMLButtonElement>(`[${ANSWER}="${answer}"]`);
  if (!button) return 'not-offered';
  button.click();
  return 'answered';
}
