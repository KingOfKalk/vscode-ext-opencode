// A permission card in the pending area (SPEC-PERM-02, -08, SPEC-SUB-03): the tool and what it
// asks for, the subagent that asks, and the answers, the main one first (issue 135). "Allow once", the
// only primary button, replies `once`; "Allow for this session" (#86) replies `once` and grants the
// exact patterns the card lists to the session that asks, with a warning that names a pattern that
// covers every request of the tool (`*`); "Save for this project" replies `always` and shows the
// exact patterns OpenCode saves (offered by the host only where it may be, never for edits or
// `*`). "Deny...", the last button, opens a step of its own in the card in place of the buttons
// (issue 135): what the card asks for stays, greyed, and the feedback field takes the focus; the step's
// button replies `reject`, "Deny and stop" without feedback (the turn ends) and "Deny" with it (the
// agent goes on, decision 18). One `reject` denies every pending request of the step: where the
// step has requests on other cards too, the deny step names them per tool, so there is one place
// to deny. Cancel or Escape closes a step, the focus back on the button that opened it; Escape
// elsewhere in the card never denies. The feedback stays until the card goes, also while the chat
// editor is hidden (the draft, `onDraft`).
// A card of several requests (one session, step and tool, #98) lists all their targets and offers
// "Allow all (n)" instead of Allow once; on a shell card that lists fewer commands than it allows
// (more than 200 requests) it asks in the card first, "N commands are not shown. Allow all
// anyway?" (issue 135), and the host refuses it without that confirmation. A list that scrolls is one
// tab stop (axe `scrollable-region-focusable`), not one per item; a long one ends in "and 4800
// more". A deny of a step of more than `MAX_STEP` requests cannot go at once: the card says so.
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
import { postCommand } from './commands';
import { type ElementId, elementProps } from './elements';
import { heldKeys } from './held-keys';
import { counted } from './format';
import { format, type WebviewApi } from './state';

/** The answers a card's buttons carry, for the commands run without a request (`run`). */
export type CardAnswer =
  | 'allowOnce'
  | 'allowForSession'
  | 'allowAndSave'
  | 'deny'
  | 'submitForm'
  | 'dismissForm'
  | 'acceptChange'
  | 'rejectChange';

/** The attribute of a review card (issue 358): only Accept and Reject answer it. */
export const REVIEW_ATTRIBUTE = 'data-review';

/**
 * The attribute that names a card's request, and the one that names what a button answers: the
 * commands of the Command Palette find the focused card and click its button (`answerFocused`).
 */
export const REQUEST_ATTRIBUTE = 'data-request';
const REQUEST = REQUEST_ATTRIBUTE;
const ANSWER = 'data-answer';
/** The attribute of a step open in a card (issue 135): a command the step does not offer waits for it. */
export const STEP_ATTRIBUTE = 'data-step';
const STEP = STEP_ATTRIBUTE;
/**
 * The attribute of a row button that opens a step instead of answering (issue 135): a held
 * keybinding may open the step, but it never answers.
 */
export const OPENS_STEP_ATTRIBUTE = 'data-opens-step';
const OPENS_STEP = OPENS_STEP_ATTRIBUTE;

/** A step of a permission card: the deny step, or the confirmation of "Allow all" (issue 135). */
type CardStep = 'deny' | 'allow' | 'save';

/**
 * What a confirmation of "Allow all" or Save shows and answers (issue 135): the card's requests,
 * how many of them the card does not show, and how many of its patterns.
 */
interface Confirmed {
  requests: string[];
  /** On a card of several the requests it does not show, on a card of one its targets. */
  unlisted: number;
  patterns: number;
}

/** A confirmation changed when this did: it shows it first, and its button waits again. */
const confirmKey = (confirmed: Confirmed) =>
  `${confirmed.requests.join(' ')}\n${String(confirmed.unlisted)}\n${String(confirmed.patterns)}`;

/** The key of a card: it stays while the requests of a card of several come and go (#98). */
export const cardKey = (item: ViewPending): string => item.key ?? item.id;

interface CardProps {
  item: ViewPending;
  strings: ChatStrings;
  /** The display language, for the plural forms of the texts. */
  language: string;
  sessionID: string;
  connected: boolean;
  api: WebviewApi;
  /** The feedback the user typed on this card before the chat editor was hidden, if any. */
  draft?: string;
  /** Called with the feedback, by the card's key (`cardKey`), after each change. */
  onDraft?: (key: string, feedback: string) => void;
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

/**
 * Whether `on` turned on or `key` changed less than `GRANT_SETTLE_MS` ago (or the card just
 * appeared). Known in the render that shows the change, not only after an effect: a click or a
 * command that lands between the two does not answer what the user had no time to see (issue 135).
 */
export function useSettling(on: boolean, key: string): boolean {
  const last = useRef({ key: '', generation: 0 });
  const now = `${String(on)}\n${key}`;
  if (last.current.key !== now) {
    last.current = { key: now, generation: last.current.generation + 1 };
  }
  const { generation } = last.current;
  const [settled, setSettled] = useState(0);
  useEffect(() => {
    if (!on) return;
    const timer = setTimeout(() => setSettled(generation), GRANT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [on, generation]);
  return on && settled !== generation;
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

/** The names of `under` joined as the header's chain is: "explore › … › plan", "…" for the ones left out. */
function underText(names: readonly string[], more: boolean): string {
  const shown = [...names];
  if (more) shown.splice(1, 0, '…');
  return shown.join(' › ');
}

/**
 * "from subagent general", and for a subagent of a subagent "from subagent general (under explore)"
 * (SPEC-SUB-03, issue 304): the name of the card's subagent and where it sits. A host that sends no
 * string for the chain, or a card without one, gets the plain label.
 */
export function requesterText(item: ViewPending, texts: PermissionStrings): string {
  const name = item.subagent ?? '';
  const under = item.under ?? [];
  return texts.fromSubagentUnder === undefined || under.length === 0
    ? format(texts.fromSubagent, name)
    : format(texts.fromSubagentUnder, name, underText(under, item.underMore === true));
}

/**
 * The label "from subagent <name>" of a card (SPEC-SUB-03, FR-SUB-04, issue 304): a link that opens the
 * subagent's chat editor where the host sends its tooltip, else plain text. The message names the
 * card, never a session: the host takes the subagent from its own pending request.
 */
export function Requester({
  id,
  item,
  strings,
  sessionID,
  api,
}: {
  id: ElementId;
  item: ViewPending;
  strings: ChatStrings;
  sessionID: string;
  api: WebviewApi;
}) {
  const texts = strings.permission;
  const label = <Visible text={requesterText(item, texts)} />;
  if (texts.openSubagent === undefined) return label;
  return (
    <button
      {...elementProps(id)}
      class="oc-link-button oc-card-requester"
      type="button"
      title={format(texts.openSubagent, item.subagent ?? '')}
      onClick={() => postCommand(api, sessionID, WEBVIEW_ACTIONS.openRequester, { card: item.id })}
    >
      {label}
    </button>
  );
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
function CommandItem({
  command,
  texts,
  language,
}: {
  command: ViewCommand;
  texts: PermissionStrings;
  language: string;
}) {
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
          {counted(texts.commandCut, command.more, language)}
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
  language,
  labelledBy,
  more,
}: {
  commands: readonly ViewCommand[];
  texts: PermissionStrings;
  language: string;
  labelledBy: string;
  more?: string;
}) {
  return (
    <ScrollList id="chat.permission-commands" labelledBy={labelledBy} more={more}>
      {commands.map((command, index) => (
        <li key={index} {...elementProps('chat.permission-command')} class="oc-card-command-item">
          <CommandItem command={command} texts={texts} language={language} />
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

/**
 * The save hint of a card that offers Save for this project, and of its Save confirmation
 * (SPEC-PERM-09, decision 9.3 of #15): saved approvals apply to every session of the project, and
 * a link-style button opens their list (a tooltip cannot hold a link). Nothing where the host sends
 * no link text (an older host has no such command).
 */
function SaveHint({
  id,
  linkId,
  texts,
  disabled,
  onManage,
}: {
  id: ElementId;
  linkId: ElementId;
  texts: PermissionStrings;
  /** While the card waits or is not connected, as its buttons: the link keeps the focus. */
  disabled: boolean;
  onManage: () => void;
}) {
  if (texts.manageSaved === undefined) return null;
  return (
    <p {...elementProps(id)} class="oc-note">
      {texts.saveHint !== undefined && `${texts.saveHint} `}
      <button
        {...elementProps(linkId)}
        class="oc-link-button"
        type="button"
        aria-disabled={disabled ? 'true' : undefined}
        onClick={() => {
          if (!disabled) onManage();
        }}
      >
        {texts.manageSaved}
      </button>
    </p>
  );
}

export function PermissionCard({
  item,
  strings,
  language,
  sessionID,
  connected,
  api,
  draft,
  onDraft,
  focusLost,
  showError,
}: CardProps) {
  const texts = strings.permission;
  const [feedback, setFeedback] = useState(() => draft ?? '');
  /** The step open in place of the buttons: the deny step, the confirmation of "Allow all" or Save. */
  const [step, setStep] = useState<CardStep | undefined>(undefined);
  const card = useRef<HTMLElement>(null);
  const stepRef = useRef<HTMLDivElement>(null);
  const feedbackField = useRef<HTMLTextAreaElement>(null);
  /** Cancel of a confirmation: it takes the focus (Enter there answers nothing). */
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const denyOpener = useRef<HTMLButtonElement>(null);
  const allowOpener = useRef<HTMLButtonElement>(null);
  const saveOpener = useRef<HTMLButtonElement>(null);
  /**
   * The step that closed with the focus in it: its button in the row takes the focus back; `card`:
   * it closed by itself, the card takes it.
   */
  const closed = useRef<CardStep | 'card' | undefined>(undefined);
  const sending = item.sending === true;
  // Inert while a reply is on its way or not connected; `aria-disabled` keeps the focus on it.
  const inert = sending || !connected;
  const requests = requestsOf(item);
  const several = requests.length > 1;
  /** The other pending requests of the step, not on this card: a deny rejects them too. */
  const outside = item.step ?? [];
  const count = requests.length + outside.length;
  const withFeedback = feedback.trim() !== '';
  /**
   * The requests the card does not show (issue 135): "Allow all" and Save ask first. The user never
   * allows or saves what the card did not show.
   */
  const unlisted = item.unlisted ?? 0;
  /** The patterns of Save the card does not show ("and N more"): Save asks first too. */
  const unlistedPatterns = item.canSave ? (item.morePatterns ?? 0) : 0;
  /** Whether a confirmation is still needed: what it would answer is not all shown. */
  const needs = (which: CardStep | undefined) =>
    which === 'allow'
      ? unlisted > 0
      : which === 'save' && item.canSave === true && unlisted + unlistedPatterns > 0;
  // The request IDs are OpenCode's (letters, digits, `_`): safe in an `id`.
  const hintID = `oc-deny-hint-${item.id}`;
  const headingID = `oc-deny-heading-${item.id}`;
  const feedbackID = `oc-feedback-${item.id}`;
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
  /** The requests a deny from the step rejects: the card's and the others of its step. */
  const stepIDs = [...requests, ...outside.map((other) => other.id)];
  /**
   * What a confirmation shows and answers: the card's requests and what it did not show when it
   * opened, or when they last changed (issue 135). Requests that come later are not answered by
   * it: the confirmation shows them first, and its button waits again.
   */
  const [confirm, setConfirm] = useState<Confirmed | undefined>();
  const shown: Confirmed = {
    requests,
    // A card of one request does not show some of its targets: it says how many (issue 135).
    unlisted: several || unlisted === 0 ? unlisted : (item.moreTargets ?? unlisted),
    patterns: unlistedPatterns,
  };
  // The step's button waits a moment after the step opened or what it answers changed: a double
  // click, a held key or keybinding does not answer at once, nor what the user had no time to see.
  const denySettling = useSettling(step === 'deny', stepIDs.join(' '));
  const confirmSettling = useSettling(
    step === 'allow' || step === 'save',
    `${step ?? ''}\n${confirm === undefined ? '' : confirmKey(confirm)}`,
  );
  /** Enter went down in the feedback field: its release denies (a held Enter from elsewhere does not). */
  const enterDown = useRef(false);

  // A step takes the focus: the deny step in its feedback field, a confirmation on Cancel (Enter
  // there answers nothing). When it closes with the focus in it (Cancel, Escape), the button that
  // opened it gets the focus back; when it closes by itself (the card shows all again), the card
  // takes it, never a button that answers.
  useEffect(() => {
    if (step === 'deny') feedbackField.current?.focus();
    else if (step === 'allow' || step === 'save') confirmCancel.current?.focus();
    else if (closed.current === 'deny') denyOpener.current?.focus();
    else if (closed.current === 'allow') allowOpener.current?.focus();
    else if (closed.current === 'save') saveOpener.current?.focus();
    else if (closed.current === 'card' && card.current) focusCard(card.current);
    closed.current = undefined;
  }, [step]);
  const closeStep = (by: 'user' | 'itself' = 'user') => {
    if (stepRef.current?.contains(document.activeElement)) {
      closed.current = by === 'itself' ? 'card' : step;
    }
    setStep(undefined);
  };
  useEffect(() => {
    if (step !== 'allow' && step !== 'save') return;
    // A card that shows all again (its requests settled) needs no confirmation.
    if (!needs(step)) closeStep('itself');
    // Requests came or went: the confirmation shows them, and its button waits again.
    else if (confirm === undefined || confirmKey(confirm) !== confirmKey(shown)) {
      setConfirm(shown);
    }
  }, [confirmKey(shown), item.canSave, step]);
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
  /** "Manage saved approvals" (SPEC-PERM-09): no answer; inert as the card's buttons are. */
  const manage = () =>
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS.manageApprovals.command,
      sessionID,
    });
  /** Allow once or Save: the request, or all the requests of a card of several (#98). */
  const allow = (action: WebviewAction, extra: Record<string, unknown> = {}) =>
    post(action, several ? { requests, ...extra } : { request: item.id });
  /** "Allow all" or Save of the row: on a card that does not show all, its confirmation first. */
  const answerOrConfirm = (which: 'allow' | 'save') => {
    if (inert) return;
    if (needs(which)) {
      heldKeys.arm();
      setConfirm(shown);
      setStep(which);
    } else allow(which === 'allow' ? WEBVIEW_ACTIONS.allowOnce : WEBVIEW_ACTIONS.allowAndSave);
  };
  /** The confirmed answer: only the requests the confirmation shows, once it has settled. */
  const confirmed = () => {
    if (inert || confirmSettling || confirm === undefined) return;
    if (step !== 'allow' && step !== 'save') return;
    const action = step === 'allow' ? WEBVIEW_ACTIONS.allowOnce : WEBVIEW_ACTIONS.allowAndSave;
    post(action, { requests: confirm.requests, unlisted: true });
  };
  /** "3 commands are not shown.", "3 requests are not shown.", of one request "3 targets …". */
  const unlistedText = (count: number) =>
    counted(
      !several
        ? texts.unlistedTargets
        : item.commands === undefined
          ? texts.unlistedRequests
          : texts.unlistedCommands,
      count,
      language,
    );
  const confirmation = confirm ?? shown;
  const confirmText = [
    step === 'save' && confirmation.patterns > 0
      ? counted(texts.unlistedPatterns, confirmation.patterns, language)
      : '',
    confirmation.unlisted > 0 ? unlistedText(confirmation.unlisted) : '',
    step === 'save' ? texts.saveAnyway : several ? texts.allowAnyway : texts.allowOneAnyway,
  ]
    .filter((sentence) => sentence !== '')
    .join(' ');
  const confirmCount = String(confirmation.requests.length);
  const confirmLabel =
    step === 'save'
      ? several
        ? format(texts.saveAllConfirmed, confirmCount)
        : texts.allowAndSave
      : several
        ? format(texts.allowAllConfirmed, confirmCount)
        : texts.allowOnce;
  const openDeny = () => {
    if (inert) return;
    // The host takes at most `MAX_STEP` confirmed requests (checks.ts): say why nothing happens.
    if (count > MAX_STEP) {
      showError(texts.stepTooLarge);
      return;
    }
    heldKeys.arm();
    setStep('deny');
  };
  const denyNow = () => {
    if (inert || step !== 'deny' || denySettling) return;
    if (count > MAX_STEP) {
      showError(texts.stepTooLarge);
      return;
    }
    post(WEBVIEW_ACTIONS.deny, {
      request: item.id,
      ...(withFeedback ? { feedback } : {}),
      // The requests the user saw in the step: the host denies only if they are the step.
      ...(count > 1 ? { step: stepIDs } : {}),
    });
  };
  const name = permissionName(item, strings);
  const moreText = (more: number | undefined) =>
    more === undefined || more <= 0 ? undefined : format(texts.more, String(more));
  const button = (disabled: boolean) => ({
    class: 'oc-button',
    type: 'button' as const,
    'aria-disabled': disabled ? ('true' as const) : undefined,
  });
  const subagent = item.subagent !== undefined;
  const hint = withFeedback
    ? subagent
      ? texts.denyHintGoOnSubagent
      : texts.denyHintGoOn
    : subagent
      ? texts.denyHintStopSubagent
      : texts.denyHintStop;
  const heading =
    outside.length > 0
      ? format(texts.denyHeadingStep, String(count))
      : several
        ? format(texts.denyHeadingCard, String(requests.length))
        : texts.denyHeading;
  /** Escape anywhere in the card closes an open step; it never denies or allows. */
  const escape = (event: KeyboardEvent) => {
    if (step === undefined || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeStep();
  };

  return (
    <section
      {...elementProps(
        'chat.permission-card',
        sending
          ? 'sending'
          : step === 'deny'
            ? 'denying'
            : step === 'allow' || step === 'save'
              ? 'confirming'
              : undefined,
      )}
      ref={card}
      class="oc-card"
      role="group"
      tabIndex={-1}
      aria-label={name}
      aria-busy={sending ? 'true' : undefined}
      {...{ [REQUEST]: item.id }}
      onKeyDown={escape}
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
            <Requester
              id="chat.permission-subagent-link"
              item={item}
              strings={strings}
              sessionID={sessionID}
              api={api}
            />
          </span>
        )}
      </p>
      {/*
        In a step what the card asks for stays, greyed (issue 135): a state for the eye only. It
        holds no control but its lists, which still scroll and are read; `inert` would hide it
        from screen readers, and `aria-disabled` is no state of a generic element.
      */}
      <div
        {...elementProps('chat.permission-content', step !== undefined ? 'greyed' : undefined)}
        class="oc-card-content"
      >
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
              language={language}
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
      </div>
      {step === 'deny' ? (
        <div
          {...elementProps('chat.permission-deny-step')}
          ref={stepRef}
          class="oc-card-step oc-card-step-deny"
          role="group"
          aria-labelledby={headingID}
          {...{ [STEP]: 'deny' }}
        >
          <p
            {...elementProps('chat.permission-deny-heading')}
            class="oc-card-step-heading"
            id={headingID}
          >
            {heading}
          </p>
          {outside.length > 0 && (
            // One `reject` denies the other pending requests of the step too (SPEC-PERM-08).
            <CardList
              id="chat.permission-step"
              itemId="chat.permission-step-item"
              items={[
                several
                  ? format(texts.group, String(requests.length), item.action ?? '')
                  : item.text,
                ...stepLines(outside, texts.group),
              ]}
              labelledBy={headingID}
            />
          )}
          <label
            {...elementProps('chat.permission-feedback-label')}
            class="oc-form-label"
            for={feedbackID}
          >
            {texts.feedback}
          </label>
          <textarea
            {...elementProps('chat.permission-feedback')}
            ref={feedbackField}
            class="oc-form-input oc-form-textarea"
            id={feedbackID}
            rows={2}
            aria-describedby={hintID}
            maxLength={MAX_FEEDBACK_LENGTH}
            value={feedback}
            readOnly={sending}
            onInput={(event) => {
              const text = event.currentTarget.value;
              setFeedback(text);
              onDraft?.(cardKey(item), text);
            }}
            // Enter denies with the feedback; Shift+Enter is a new line. Only an Enter pressed in
            // the field, on its release: not one held down from the button that opened the step or
            // from a command, not its repeats.
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
              event.preventDefault();
              if (!event.repeat) enterDown.current = true;
            }}
            onKeyUp={(event) => {
              if (event.key !== 'Enter') return;
              const pressed = enterDown.current;
              enterDown.current = false;
              if (pressed && !event.shiftKey && withFeedback) denyNow();
            }}
            onBlur={() => {
              enterDown.current = false;
            }}
          />
          <p {...elementProps('chat.permission-deny-hint')} class="oc-note" id={hintID}>
            {hint}
          </p>
          <div {...elementProps('chat.permission-deny-actions')} class="oc-card-actions">
            <button
              {...elementProps('chat.permission-deny-send', denySettling ? 'settling' : undefined)}
              {...button(inert || denySettling)}
              aria-describedby={hintID}
              {...{ [ANSWER]: 'deny' }}
              onClick={denyNow}
            >
              {withFeedback ? texts.denySend : texts.denyAndStop}
            </button>
            <button
              {...elementProps('chat.permission-deny-cancel')}
              class="oc-button oc-secondary-button"
              type="button"
              onClick={() => closeStep()}
            >
              {texts.cancel}
            </button>
          </div>
        </div>
      ) : step === 'allow' || step === 'save' ? (
        // The confirmation of "Allow all" or Save (issue 135): one look, its own element IDs.
        <div
          {...elementProps(
            step === 'allow' ? 'chat.permission-allow-confirm' : 'chat.permission-save-confirm',
          )}
          ref={stepRef}
          class="oc-card-step oc-card-step-confirm"
          role="group"
          aria-labelledby={confirmID}
          {...{ [STEP]: step }}
        >
          <p
            {...elementProps(
              step === 'allow'
                ? 'chat.permission-allow-confirm-text'
                : 'chat.permission-save-confirm-text',
            )}
            class="oc-card-step-heading"
            id={confirmID}
          >
            {confirmText}
          </p>
          <div
            {...elementProps(
              step === 'allow'
                ? 'chat.permission-allow-confirm-actions'
                : 'chat.permission-save-confirm-actions',
            )}
            class="oc-card-actions"
          >
            <button
              {...elementProps(
                step === 'allow'
                  ? 'chat.permission-allow-confirmed'
                  : 'chat.permission-save-confirmed',
                confirmSettling ? 'settling' : undefined,
              )}
              {...button(inert || confirmSettling)}
              {...{ [ANSWER]: step === 'allow' ? 'allowOnce' : 'allowAndSave' }}
              onClick={confirmed}
            >
              {confirmLabel}
            </button>
            <button
              {...elementProps(
                step === 'allow' ? 'chat.permission-allow-cancel' : 'chat.permission-save-cancel',
              )}
              ref={confirmCancel}
              class="oc-button oc-secondary-button"
              type="button"
              onClick={() => closeStep()}
            >
              {texts.cancel}
            </button>
          </div>
          {step === 'save' && (
            <SaveHint
              id="chat.permission-save-confirm-hint"
              linkId="chat.permission-save-confirm-manage"
              texts={texts}
              disabled={inert}
              onManage={manage}
            />
          )}
        </div>
      ) : (
        <div {...elementProps('chat.permission-actions')} class="oc-card-actions">
          <button
            {...elementProps(several ? 'chat.permission-allow-all' : 'chat.permission-allow-once')}
            {...button(inert)}
            ref={allowOpener}
            {...{ [ANSWER]: 'allowOnce', [OPENS_STEP]: needs('allow') ? '' : undefined }}
            onClick={() => answerOrConfirm('allow')}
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
              ref={saveOpener}
              {...{ [ANSWER]: 'allowAndSave', [OPENS_STEP]: needs('save') ? '' : undefined }}
              onClick={() => answerOrConfirm('save')}
            >
              {texts.allowAndSave}
            </button>
          )}
          <button
            {...elementProps('chat.permission-deny')}
            {...button(inert)}
            class="oc-button oc-secondary-button oc-card-last"
            ref={denyOpener}
            {...{ [ANSWER]: 'deny', [OPENS_STEP]: '' }}
            onClick={openDeny}
          >
            {texts.deny}
          </button>
          {item.canGrant && (
            <p {...elementProps('chat.permission-session-hint')} class="oc-note" id={sessionHintID}>
              {/* A subagent's card names the subagent whose session the grant is of (issue 145). */}
              <Visible
                text={[
                  item.subagent === undefined
                    ? texts.sessionHint
                    : format(texts.sessionHintSubagent, item.subagent),
                  ...(anyArguments ? [texts.sessionArguments] : []),
                ].join(' ')}
              />
            </p>
          )}
          {item.canSave && (
            <SaveHint
              id="chat.permission-save-hint"
              linkId="chat.permission-manage-saved"
              texts={texts}
              disabled={inert}
              onManage={manage}
            />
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
    item.subagent === undefined ? '' : requesterText(item, texts),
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
 * card of several requests Allow once is its "Allow all" (#98). So a command never skips what the
 * button shows first (issue 135): Deny and Dismiss open the card's step (a second run, in the step, sends
 * as its "Deny and stop" or "Dismiss" button does), and "Allow all" of a card that lists fewer
 * commands than it allows opens its confirmation (a second run allows). Without a focused card
 * nothing is answered: the first card gets the focus, so the user sees which request a second run
 * answers. `not-offered`: the focused card has no such button (Allow for this session, Save for
 * this project); `in-step`: a step is open in the card that does not offer the answer (Allow in the
 * deny step, Submit in the dismiss step); `other-card`: the command answers the other kind of card
 * (a permission answer on a form card, Submit on a permission card); `repeated`: see `repeated`.
 */
export function answerFocused(
  root: ParentNode,
  answer: CardAnswer,
  repeated = false,
): 'answered' | 'focused' | 'not-offered' | 'in-step' | 'other-card' | 'repeated' | 'none' {
  const card = focusedCard();
  if (!card) {
    const first = cards(root)[0];
    if (first) focusCard(first);
    return first ? 'focused' : 'none';
  }
  const button = card.querySelector<HTMLButtonElement>(`[${ANSWER}="${answer}"]`);
  if (button) {
    // `repeated`: a held keybinding (its key not released since the last run or the step opened,
    // or the run right after the last): it may open a step, but it never answers, from the row of
    // a card or from its step (issue 135). Else it would answer card after card as the focus moves.
    if (repeated && (button.closest(`[${STEP}]`) !== null || !button.hasAttribute(OPENS_STEP))) {
      return 'repeated';
    }
    button.click();
    return 'answered';
  }
  // A review card (issue 358) answers Accept and Reject only, and they answer nothing else.
  const reviewCard = card.hasAttribute(REVIEW_ATTRIBUTE);
  if (reviewCard !== (answer === 'acceptChange' || answer === 'rejectChange')) return 'other-card';
  // A card of the other kind (SPEC-PERM-05): a form card always has Dismiss (in its row or step).
  const formCard = card.querySelector(`[${ANSWER}="dismissForm"]`) !== null;
  const formAnswer = answer === 'submitForm' || answer === 'dismissForm';
  if (formCard !== formAnswer) return 'other-card';
  // A step of the card is open (issue 135), or a permission card without Save for this project or
  // Allow for this session (#86).
  return card.querySelector(`[${STEP}]`) !== null ? 'in-step' : 'not-offered';
}
