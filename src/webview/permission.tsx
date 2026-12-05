// A permission card in the pending area (SPEC-PERM-02, -08, SPEC-SUB-03): the tool and what it
// asks for, the subagent that asks, and the answers. "Allow once" replies `once`; "Allow for this
// session" (#86) replies `once` and grants the exact patterns the card lists to the session that
// asks, with a warning that names a pattern that covers every request of the tool (`*`); "Save for
// this project" replies `always` and shows the exact patterns OpenCode saves (offered by the host
// only where it may be, never for edits or `*`); Deny replies `reject`, "Deny and stop" without
// feedback (the turn ends) and "Deny with feedback" with it (the agent goes on, decision 18). A
// deny of a step with other pending requests asks in place first, as OpenCode denies them all.
// A card of several requests (one session, step and tool, #98) lists all their targets and offers
// "Allow all (n)" instead of Allow once; a deny of it needs no confirmation unless the step has
// requests of another tool too, and names them per tool. A list that scrolls is one tab stop (axe
// `scrollable-region-focusable`), not one per item; a long one ends in "and 4800 more". A deny of
// a step of more than `MAX_STEP` requests cannot go at once: the card says so.
// The buttons run the `opencode.pending.*` commands through the host (FR-UI-01), which checks
// every answer (chat/checks.ts, permissions/broker.ts).
import { Fragment, type RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  MAX_FEEDBACK_LENGTH,
  MAX_STEP,
  type ViewPending,
  type ViewStepRequest,
  WEBVIEW_ACTIONS,
  type WebviewAction,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { type ElementId, elementProps } from './elements';
import { format, type WebviewApi } from './state';

/** The answers a card's buttons carry, for the commands run without a request (`run`). */
export type CardAnswer =
  'allowOnce' | 'allowForSession' | 'allowAndSave' | 'deny' | 'submitForm' | 'dismissForm';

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
  /** Shows why an answer cannot go, where the host's errors show (`actionError`). */
  showError: (text: string) => void;
}

/**
 * How long "Allow for this session" stays inert after its card appeared or its requests or
 * patterns changed (#86): a click meant for what was there before does not grant what came.
 */
export const GRANT_SETTLE_MS = 750;

/** Whether `key` changed less than `GRANT_SETTLE_MS` ago (or the card just appeared). */
function useSettling(on: boolean, key: string): boolean {
  const [settling, setSettling] = useState(on);
  useEffect(() => {
    if (!on) return;
    setSettling(true);
    const timer = setTimeout(() => setSettling(false), GRANT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [on, key]);
  return settling;
}

/** Where the patterns go in a text made by `format`: no text of the bundles has it. */
const PLACEHOLDER = '\u0000';

/** The text with the patterns as code where `PLACEHOLDER` is, separated by commas. */
function WithPatterns({ text, patterns }: { text: string; patterns: readonly string[] }) {
  const [before = '', after = ''] = text.split(PLACEHOLDER);
  return (
    <>
      {before}
      {patterns.map((pattern, index) => (
        <Fragment key={index}>
          {index > 0 && ', '}
          <code {...elementProps('chat.permission-broad-pattern')} class="oc-card-inline-code">
            {pattern}
          </code>
        </Fragment>
      ))}
      {after}
    </>
  );
}

/** The IDs of the requests of a card, the first one first (#98). */
export function requestsOf(item: ViewPending): string[] {
  return [item.id, ...(item.group ?? [])];
}

/**
 * Whether the element's content is taller than the element: it scrolls, so it takes a tab stop of
 * its own, which lets the keyboard scroll it. Measured after every render and on a resize.
 */
function useScrolls(ref: RefObject<HTMLElement | null>): boolean {
  const [scrolls, setScrolls] = useState(false);
  const measure = () => {
    const element = ref.current;
    if (element) setScrolls(element.scrollHeight > element.clientHeight);
  };
  useLayoutEffect(measure);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return scrolls;
}

interface ListProps {
  id: ElementId;
  itemId: ElementId;
  items: readonly string[];
  /** The `id` of the element that names the list. */
  labelledBy: string;
  /** "and 4800 more", after the items, when the host cut the list (#98). */
  more?: string;
}

/** A list of targets, patterns or requests: it scrolls after a few lines, one tab stop if it does. */
function CardList({ id, itemId, items, labelledBy, more }: ListProps) {
  const ref = useRef<HTMLUListElement>(null);
  const scrolls = useScrolls(ref);
  return (
    <ul
      {...elementProps(id)}
      ref={ref}
      class="oc-card-list"
      aria-labelledby={labelledBy}
      tabIndex={scrolls ? 0 : undefined}
    >
      {items.map((text, index) => (
        <li key={index} {...elementProps(itemId)} class="oc-card-code">
          {text}
        </li>
      ))}
      {more !== undefined && (
        <li {...elementProps('chat.permission-more')} class="oc-card-label">
          {more}
        </li>
      )}
    </ul>
  );
}

/**
 * The other requests of a step in the deny confirmation, per tool in the order of their first (#98):
 * "30 requests: read", or the request's own text when it is the only one of its tool.
 */
function stepLines(others: readonly ViewStepRequest[], group: string): string[] {
  const byAction = new Map<string, ViewStepRequest[]>();
  for (const other of others) {
    const same = byAction.get(other.action);
    if (same) same.push(other);
    else byAction.set(other.action, [other]);
  }
  return [...byAction].map(([action, same]) =>
    same.length === 1 && same[0] ? same[0].text : format(group, String(same.length), action),
  );
}

export function PermissionCard({
  item,
  strings,
  sessionID,
  connected,
  api,
  focusLost,
  showError,
}: CardProps) {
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
  const requests = requestsOf(item);
  const several = requests.length > 1;
  /** The other pending requests of the step, not on this card: a deny rejects them too. */
  const outside = item.step ?? [];
  const count = requests.length + outside.length;
  const withFeedback = feedback.trim() !== '';
  // The request IDs are OpenCode's (letters, digits, `_`): safe in an `id`.
  const hintID = `oc-deny-hint-${item.id}`;
  const confirmID = `oc-confirm-${item.id}`;
  const targetsID = `oc-targets-${item.id}`;
  const patternsID = `oc-patterns-${item.id}`;
  const broadID = `oc-broad-${item.id}`;
  const sessionHintID = `oc-session-hint-${item.id}`;
  /** The patterns of "Allow for this session" that cover every request of the tool, for the warning. */
  const broad = item.canGrant ? (item.broad ?? []) : [];
  const grantPatterns = item.canGrant ? (item.patterns ?? []) : [];
  /** A shell pattern that ends in ` *`: the hint says it allows any arguments. */
  const anyArguments =
    item.action === 'shell' && grantPatterns.some((pattern) => pattern.endsWith(' *'));
  const settling = useSettling(
    item.canGrant === true,
    `${requests.join(' ')}\n${grantPatterns.join('\n')}`,
  );

  // The confirmation takes the focus; when it closes with the focus in it (Cancel, Escape, Deny
  // all, or the step shrank to this card), Deny gets it back.
  useEffect(() => {
    if (confirming) denyAll.current?.focus();
    else if (returnFocus.current) deny.current?.focus();
    returnFocus.current = false;
  }, [confirming]);
  const closeConfirmation = () => {
    if (confirm.current?.contains(document.activeElement)) returnFocus.current = true;
    setConfirming(false);
  };
  // A step that has no other pending request outside the card any more needs no confirmation.
  useEffect(() => {
    if (outside.length === 0 && confirming) closeConfirmation();
  }, [outside.length, confirming]);
  // The first request of a card of several changes as its requests settle; the card stays (its key
  // is the card's, `ViewPending.key`). Only when the card goes does the focus move on.
  const firstID = useRef(item.id);
  firstID.current = item.id;
  useLayoutEffect(() => {
    const element = card.current;
    return () => {
      if (element !== null && element.contains(document.activeElement)) {
        focusLost(firstID.current);
      }
    };
  }, [focusLost]);

  const post = (action: WebviewAction, args: Record<string, unknown>) => {
    if (inert) return;
    api.postMessage({ type: 'command', command: action.command, sessionID, ...args });
  };
  /** Allow once or Save: the request, or all the requests of a card of several (#98). */
  const allow = (action: WebviewAction) =>
    post(action, several ? { requests } : { request: item.id });
  const denyNow = (confirmed: boolean) => {
    if (inert) return;
    // The host takes at most `MAX_STEP` confirmed requests (checks.ts): say why nothing happens.
    if (count > MAX_STEP) {
      showError(texts.stepTooLarge);
      return;
    }
    if (outside.length > 0 && !confirmed) {
      setConfirming(true);
      return;
    }
    post(WEBVIEW_ACTIONS.deny, {
      request: item.id,
      ...(withFeedback ? { feedback } : {}),
      // The requests the user saw and confirmed: the host denies only if they are the step.
      ...(count > 1 ? { step: [...requests, ...outside.map((other) => other.id)] } : {}),
    });
    closeConfirmation();
  };
  const name = permissionName(item, strings);
  const moreText = (more: number | undefined) =>
    more === undefined || more <= 0 ? undefined : format(texts.more, String(more));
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
        {several && (
          <span {...elementProps('chat.permission-count')} class="oc-card-meta">
            {format(texts.requestCount, String(requests.length))}
          </span>
        )}
        {item.subagent !== undefined && (
          <span {...elementProps('chat.permission-subagent')} class="oc-card-meta">
            {format(texts.fromSubagent, item.subagent)}
          </span>
        )}
      </p>
      {(item.targets?.length ?? 0) > 0 && (
        <>
          <p
            {...elementProps('chat.permission-targets-label')}
            class="oc-card-label"
            id={targetsID}
          >
            {texts.targets}
          </p>
          <CardList
            id="chat.permission-targets"
            itemId="chat.permission-target"
            items={item.targets ?? []}
            labelledBy={targetsID}
            more={moreText(item.moreTargets)}
          />
        </>
      )}
      {(item.canSave || item.canGrant) && (item.patterns?.length ?? 0) > 0 && (
        <>
          <p
            {...elementProps('chat.permission-patterns-label')}
            class="oc-card-label"
            id={patternsID}
          >
            {item.canGrant
              ? item.canSave
                ? texts.bothPatterns
                : texts.sessionPatterns
              : texts.patterns}
          </p>
          <CardList
            id="chat.permission-patterns"
            itemId="chat.permission-pattern"
            items={item.patterns ?? []}
            labelledBy={patternsID}
            more={moreText(item.morePatterns)}
          />
        </>
      )}
      {broad.length > 0 && (
        // Owner decision 5 of #14: a pattern that covers every request of the tool is offered with
        // a warning that names it. It describes "Allow for this session".
        <p {...elementProps('chat.permission-broad')} class="oc-card-warning" id={broadID}>
          <Codicon id="chat.permission-broad-icon" name="warning" />
          <span {...elementProps('chat.permission-broad-text')} class="oc-card-warning-text">
            <WithPatterns
              text={format(
                broad.length > 1 ? texts.broadSeveral : texts.broad,
                PLACEHOLDER,
                item.action ?? '',
              )}
              patterns={broad}
            />
          </span>
        </p>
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
          <CardList
            id="chat.permission-step"
            itemId="chat.permission-step-item"
            items={[
              several ? format(texts.group, String(requests.length), item.action ?? '') : item.text,
              ...stepLines(outside, texts.group),
            ]}
            labelledBy={confirmID}
          />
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
            {...elementProps(several ? 'chat.permission-allow-all' : 'chat.permission-allow-once')}
            {...button(inert)}
            {...{ [ANSWER]: 'allowOnce' }}
            onClick={() => allow(WEBVIEW_ACTIONS.allowOnce)}
          >
            {several ? format(texts.allowAll, String(requests.length)) : texts.allowOnce}
          </button>
          {item.canGrant && (
            <button
              {...elementProps('chat.permission-allow-session', settling ? 'settling' : undefined)}
              {...button(inert || settling)}
              class="oc-button oc-secondary-button"
              title={texts.sessionTooltip}
              aria-describedby={broad.length > 0 ? `${sessionHintID} ${broadID}` : sessionHintID}
              {...{ [ANSWER]: 'allowForSession' }}
              onClick={() => {
                // A click right after the card's requests or patterns changed is not taken.
                if (!settling) allow(WEBVIEW_ACTIONS.allowForSession);
              }}
            >
              {grantPatterns.length > 1
                ? format(texts.allowForSessionCount, String(grantPatterns.length))
                : texts.allowForSession}
            </button>
          )}
          {item.canSave && (
            <button
              {...elementProps('chat.permission-save')}
              {...button(inert)}
              class="oc-button oc-secondary-button"
              title={texts.saveTooltip}
              {...{ [ANSWER]: 'allowAndSave' }}
              onClick={() => allow(WEBVIEW_ACTIONS.allowAndSave)}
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
          {item.canGrant && (
            <p {...elementProps('chat.permission-session-hint')} class="oc-note" id={sessionHintID}>
              {anyArguments ? `${texts.sessionHint} ${texts.sessionArguments}` : texts.sessionHint}
            </p>
          )}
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
 * "Permission needed: npm test, from subagent explore", or for a card of several requests
 * "Permission needed: 30 requests: read": the name of a card and its announcement (SPEC-PLAT-03,
 * SPEC-SUB-03, #98).
 */
export function permissionName(item: ViewPending, strings: ChatStrings): string {
  const count = requestsOf(item).length;
  const what =
    count > 1 ? format(strings.permission.group, String(count), item.action ?? '') : item.text;
  const name = format(strings.pendingPermission, what);
  return item.subagent === undefined
    ? name
    : `${name}, ${format(strings.permission.fromSubagent, item.subagent)}`;
}

/** The cards of the pending area, in order. */
export function cardsIn(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(`[${REQUEST}]`)];
}
const cards = cardsIn;

/**
 * Puts the focus on a card and scrolls the pending area so that as much of it shows as fits, its
 * top first: a card is never left under the input box (#98).
 */
export function focusCard(card: HTMLElement): void {
  card.focus({ preventScroll: true });
  // jsdom has no layout and no `scrollIntoView`.
  if (typeof card.scrollIntoView !== 'function') return;
  const area = card.parentElement?.clientHeight ?? 0;
  card.scrollIntoView({ block: area > 0 && card.offsetHeight > area ? 'start' : 'nearest' });
}

/**
 * What gets the focus in the list of cards scrolls into view whole, with the room the list keeps for
 * focus rings (`scroll-padding`, issue 117). Chromium scrolls a text field only as far as its text line,
 * and leaves a control or list that is taller than the list and partly in view where it is, so a
 * ring on its edge could stay outside the list. A control taller than the list shows its start. The
 * cards are brought into view by `focusCard`.
 */
export function revealFocus(event: FocusEvent): void {
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.hasAttribute(REQUEST)) return;
  // jsdom has no layout and no `scrollIntoView`.
  if (typeof target.scrollIntoView !== 'function') return;
  const list = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
  const tall = list !== undefined && target.offsetHeight > list.clientHeight;
  target.scrollIntoView({ block: tall ? 'start' : 'nearest', inline: 'nearest' });
}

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
  const next = all[(index + 1) % Math.max(all.length, 1)];
  if (next) focusCard(next);
}

/**
 * Allow once, Allow for this session, Save for this project, Deny, Submit or Dismiss of the Command
 * Palette (or a keybinding): the card that has the focus answers as if its button was clicked; on a
 * card of several requests Allow once is its "Allow all" (#98). Without a focused card nothing is
 * answered: the first card gets the focus, so the user sees which request a second run answers.
 * `not-offered`: the focused card has no such button (Allow for this session, Save for this
 * project); `other-card`: the
 * command answers the other kind of card (a permission answer on a form card, Submit on a
 * permission card).
 */
export function answerFocused(
  root: ParentNode,
  answer: CardAnswer,
): 'answered' | 'focused' | 'not-offered' | 'other-card' | 'none' {
  const card = focusedCard();
  if (!card) {
    const first = cards(root)[0];
    if (first) focusCard(first);
    return first ? 'focused' : 'none';
  }
  const button = card.querySelector<HTMLButtonElement>(`[${ANSWER}="${answer}"]`);
  if (button) {
    button.click();
    return 'answered';
  }
  // A permission card without Save for this project or Allow for this session (#86), or a card of
  // the other kind (SPEC-PERM-05).
  return (answer === 'allowAndSave' || answer === 'allowForSession') &&
    card.querySelector(`[${ANSWER}="deny"]`) !== null
    ? 'not-offered'
    : 'other-card';
}
