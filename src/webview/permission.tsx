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
// A shell card shows the whole command of each request (issue 138) in place of the targets: OpenCode
// asks only about parts of it (not a `cd`, not `export X=1;`), so the card underlines those and
// names what runs besides ("Also runs: …"), or says that the command is not available. Every text
// of a card is untrusted: control and format characters show as escapes (`\n`, `\u{202E}`).
// The buttons run the `opencode.pending.*` commands through the host (FR-UI-01), which checks
// every answer (chat/checks.ts, permissions/broker.ts).
import { type ComponentChildren, Fragment, type RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  MAX_FEEDBACK_LENGTH,
  MAX_STEP,
  type PermissionStrings,
  type ViewCommand,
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

/** Where the `index`th list goes in a text made by `format`: no text of the bundles has it. */
const placeholder = (index: number) => String.fromCharCode(index);
const PLACEHOLDER = placeholder(0);

/**
 * Control (C0, DEL, C1), format (bidi, zero-width, BOM), lone surrogates, line and paragraph
 * separators, and the other default-ignorable characters (variation selectors, Hangul fillers):
 * the characters `hasUnsafeCharacter` of permissions/wildcard.ts finds, in runs.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]+/gu;

const ESCAPES: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** How a hidden character shows: `\n`, `\r`, `\t`, else `\u{202E}`. */
export function escapeOf(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  return ESCAPES[char] ?? `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`;
}

/**
 * Untrusted text as one string with its hidden characters as escapes (`escapeOf`), as `Visible`
 * shows them: for an accessible name or an announcement, which has no frame.
 */
export function visibleText(text: string): string {
  return text.replace(HIDDEN, (run) => [...run].map(escapeOf).join(''));
}

/**
 * Untrusted text as text nodes, with its control and format characters shown as escapes in a
 * frame (issue 138): a bidi control cannot reorder what the card shows, a zero-width character or a
 * carriage return cannot hide a part of a command. A line break shows as `\n` and still breaks
 * the line.
 */
export function Visible({ text }: { text: string }) {
  const children: ComponentChildren[] = [];
  let at = 0;
  for (const match of text.matchAll(HIDDEN)) {
    const run = match[0];
    if (match.index > at) children.push(text.slice(at, match.index));
    children.push(
      <span key={match.index} {...elementProps('chat.permission-escape')} class="oc-card-escape">
        {[...run].map(escapeOf).join('')}
      </span>,
    );
    // The line breaks of the run, so a script of several lines keeps them.
    const breaks = [...run].filter((char) => char === '\n').length;
    if (breaks > 0) children.push('\n'.repeat(breaks));
    at = match.index + run.length;
  }
  if (at === 0) return <>{text}</>;
  if (at < text.length) children.push(text.slice(at));
  return <>{children}</>;
}

/** A list of a text (`WithCodes`): its items as inline code, then "and 3 more" if it was cut. */
interface Codes {
  codes: readonly string[];
  id: ElementId;
  more?: string | undefined;
}

/**
 * The text with each list as inline code where its placeholder is (`placeholder(0)` the first),
 * separated by commas, in the order the placeholders stand in the text.
 */
function WithCodes({ text, lists }: { text: string; lists: readonly Codes[] }) {
  const children: ComponentChildren[] = [];
  let rest = text;
  for (;;) {
    let next = -1;
    let at = rest.length;
    lists.forEach((_, index) => {
      const found = rest.indexOf(placeholder(index));
      if (found >= 0 && found < at) {
        at = found;
        next = index;
      }
    });
    const list = lists[next];
    if (list === undefined) break;
    children.push(
      <Visible key={`text-${String(next)}`} text={rest.slice(0, at)} />,
      <Fragment key={next}>
        {list.codes.map((code, index) => (
          <Fragment key={index}>
            {index > 0 && ', '}
            <code {...elementProps(list.id)} class="oc-card-inline-code">
              <Visible text={code} />
            </code>
          </Fragment>
        ))}
        {list.more !== undefined && ` ${list.more}`}
      </Fragment>,
    );
    rest = rest.slice(at + 1);
  }
  children.push(<Visible key="text" text={rest} />);
  return <>{children}</>;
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

interface ScrollListProps {
  id: ElementId;
  /** The `id` of the element that names the list. */
  labelledBy: string;
  /** "and 4800 more", after the items, when the host cut the list (#98). */
  more?: string;
  children: ComponentChildren;
}

/** A list of a card: it scrolls after a few lines, one tab stop if it does. */
function ScrollList({ id, labelledBy, more, children }: ScrollListProps) {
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
      {children}
      {more !== undefined && (
        <li {...elementProps('chat.permission-more')} class="oc-card-label">
          {more}
        </li>
      )}
    </ul>
  );
}

interface ListProps extends Omit<ScrollListProps, 'children'> {
  itemId: ElementId;
  items: readonly string[];
}

/** A list of targets, patterns or requests, each as code. */
function CardList({ itemId, items, ...props }: ListProps) {
  return (
    <ScrollList {...props}>
      {items.map((text, index) => (
        <li key={index} {...elementProps(itemId)} class="oc-card-code">
          <Visible text={text} />
        </li>
      ))}
    </ScrollList>
  );
}

/** A warning line of a shell card: the sign, and the text in the foreground colour (issue 138). */
function CommandWarning({ id, children }: { id: ElementId; children: ComponentChildren }) {
  return (
    <p {...elementProps(id)} class="oc-card-warning">
      <Codicon id="chat.permission-command-icon" name="warning" />
      <span {...elementProps('chat.permission-command-warning-text')} class="oc-card-warning-text">
        {children}
      </span>
    </p>
  );
}

/**
 * One request of a shell card (issue 138): the folder it runs in, what runs besides what OpenCode
 * asks about, the input keys the shell tool does not have, how much of the command is cut off,
 * then the whole command with the parts OpenCode asks about underlined (only where more runs).
 * The warnings name the host's lists of the whole command, so a part cut off is named too. When
 * the command is not available: that it is not, and what OpenCode asks about.
 */
function CommandItem({ command, texts }: { command: ViewCommand; texts: PermissionStrings }) {
  const { parts } = command;
  const more = (count: number | undefined) =>
    count === undefined ? undefined : format(texts.more, String(count));
  if (parts === undefined) {
    return (
      <CommandWarning id="chat.permission-command-missing">
        <WithCodes
          text={format(texts.commandMissing, PLACEHOLDER)}
          lists={[
            {
              codes: command.resources ?? [],
              id: 'chat.permission-command-resource',
              more: more(command.moreResources),
            },
          ]}
        />
      </CommandWarning>
    );
  }
  const also = command.also ?? [];
  const asked = command.asked ?? [];
  const other = command.other ?? [];
  return (
    <>
      {command.workdir !== undefined && (
        <p {...elementProps('chat.permission-command-workdir')} class="oc-card-label">
          <WithCodes
            text={format(texts.workdir, PLACEHOLDER)}
            lists={[{ codes: [command.workdir], id: 'chat.permission-command-workdir-path' }]}
          />
        </p>
      )}
      {also.length > 0 && (
        <CommandWarning id="chat.permission-command-also">
          <WithCodes
            text={
              asked.length > 0
                ? format(texts.alsoRuns, placeholder(0), placeholder(1))
                : format(texts.alsoRunsOnly, placeholder(1))
            }
            lists={[
              {
                codes: asked,
                id: 'chat.permission-command-asked-part',
                more: more(command.moreAsked),
              },
              {
                codes: also,
                id: 'chat.permission-command-also-part',
                more: more(command.moreAlso),
              },
            ]}
          />
        </CommandWarning>
      )}
      {other.length > 0 && (
        <CommandWarning id="chat.permission-command-other">
          <WithCodes
            text={format(texts.otherInput, PLACEHOLDER)}
            lists={[
              {
                codes: other,
                id: 'chat.permission-command-other-part',
                more: more(command.moreOther),
              },
            ]}
          />
        </CommandWarning>
      )}
      {command.more !== undefined && (
        <p {...elementProps('chat.permission-command-cut')} class="oc-card-label">
          {format(texts.commandCut, String(command.more))}
        </p>
      )}
      <code {...elementProps('chat.permission-command-text')} class="oc-card-code oc-card-command">
        {parts.map((part, index) =>
          part.kind === 'asked' && also.length > 0 ? (
            <mark
              key={index}
              {...elementProps('chat.permission-command-asked')}
              class="oc-card-asked"
            >
              <Visible text={part.text} />
            </mark>
          ) : (
            <Visible key={index} text={part.text} />
          ),
        )}
      </code>
    </>
  );
}

/** The whole commands of a shell card, one per request (issue 138); scrolls as the targets do. */
function CommandList({
  commands,
  texts,
  labelledBy,
  more,
}: {
  commands: readonly ViewCommand[];
  texts: PermissionStrings;
  labelledBy: string;
  more?: string;
}) {
  return (
    <ScrollList id="chat.permission-commands" labelledBy={labelledBy} more={more}>
      {commands.map((command, index) => (
        <li key={index} {...elementProps('chat.permission-command')} class="oc-card-command-item">
          <CommandItem command={command} texts={texts} />
        </li>
      ))}
    </ScrollList>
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
  const commandsID = `oc-commands-${item.id}`;
  /** A shell card's whole commands (issue 138), in place of its targets. */
  const commands = item.commands ?? [];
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
          <Visible text={item.action ?? ''} />
        </span>
        {several && (
          <span {...elementProps('chat.permission-count')} class="oc-card-meta">
            {format(texts.requestCount, String(requests.length))}
          </span>
        )}
        {item.subagent !== undefined && (
          <span {...elementProps('chat.permission-subagent')} class="oc-card-meta">
            <Visible text={format(texts.fromSubagent, item.subagent)} />
          </span>
        )}
      </p>
      {commands.length > 0 && (
        <>
          <p
            {...elementProps('chat.permission-commands-label')}
            class="oc-card-label"
            id={commandsID}
          >
            {texts.commands}
          </p>
          <CommandList
            commands={commands}
            texts={texts}
            labelledBy={commandsID}
            more={moreText(item.moreCommands)}
          />
          {several && (item.commandsAlso !== undefined || item.commandsMissing !== undefined) && (
            // The commands of a card of several requests scroll: the card says what is in them.
            <CommandWarning id="chat.permission-commands-summary">
              {[
                item.commandsAlso === undefined
                  ? ''
                  : format(texts.commandsAlso, String(item.commandsAlso)),
                item.commandsMissing === undefined
                  ? ''
                  : format(texts.commandsMissing, String(item.commandsMissing)),
              ]
                .filter((line) => line !== '')
                .join(' ')}
            </CommandWarning>
          )}
        </>
      )}
      {commands.length === 0 && (item.targets?.length ?? 0) > 0 && (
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
            <WithCodes
              text={format(
                broad.length > 1 ? texts.broadSeveral : texts.broad,
                PLACEHOLDER,
                // Escaped first: a control character of it is no placeholder.
                visibleText(item.action ?? ''),
              )}
              lists={[{ codes: broad, id: 'chat.permission-broad-pattern' }]}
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
 * SPEC-SUB-03, #98). A shell card whose command runs more than OpenCode asks about, or is not
 * available, says so (issue 138). Hidden characters are escapes (`visibleText`), as on the card.
 */
export function permissionName(item: ViewPending, strings: ChatStrings): string {
  const texts = strings.permission;
  const count = requestsOf(item).length;
  const what = count > 1 ? format(texts.group, String(count), item.action ?? '') : item.text;
  const notes = [
    format(strings.pendingPermission, what),
    item.commandsAlso === undefined ? '' : texts.nameAlso,
    item.commandsMissing === undefined ? '' : texts.nameMissing,
    item.subagent === undefined ? '' : format(texts.fromSubagent, item.subagent),
  ];
  return visibleText(notes.filter((note) => note !== '').join(', '));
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
