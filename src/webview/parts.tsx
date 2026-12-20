// The messages of the history (SPEC-CHAT-03, SPEC-CHAT-04, SPEC-API-08, SPEC-API-09, SPEC-PLAT-03):
// one `article` per message with its heading; text as Markdown; reasoning in a "Thinking" block,
// collapsed from the start (issue 476), or a plain row when it has no text (a provider that keeps it
// to itself); while it streams both read "Thinking… N s" with a counter, then "Thought"; one collapsed block
// per tool call (icon, name, target, status, duration; expanded: input and output, the output cut
// after 200 lines), a `subagent` call with the status and duration of its child (SPEC-SUB-02);
// a generic block with the JSON of a part of an unknown type. Blocks are disclosure buttons with
// `aria-expanded`; they run `opencode.chat.toggleBlock` through the host (FR-UI-01), and the host
// has the webview carry it out (`run`, app.tsx). The user's choice wins over the default. An answer
// is a timeline: each part, note and error block is a step with a dot for its state (StepDot).
import { Component } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import {
  type ChatStrings,
  type DiffView,
  type HeldFileRef,
  type RevertStrings,
  type ToolDiffCall,
  type ViewMessage,
  type ViewPart,
  type ViewSubagentStatus,
  type ViewQuestion,
  type ViewTool,
  WEBVIEW_ACTIONS,
  type WebviewAction,
} from '../chat/protocol';
import type { TurnMetrics } from '../chat/metrics';
import { blockKey, domId } from './blocks';
import { ChangesBlock } from './changes';
import { TaskResultBlock } from './taskResult';
import { Codicon } from './codicon';
import { type DotState, Disclosure, StepDot } from './steps';
import { SubagentBlock } from './subagent';
import { elementProps } from './elements';
import { FILE_OF, Gap, Markdown, type MarkdownContext } from './markdown';
import { type AnswerStatus, AnswerFooter, RowMeta, Stamp, stampDate, stampText } from './metrics';
import * as fmt from './format';
import { SentChips } from './input/chips';
import { Visible } from './permission';
import { type DiffEntry, format } from './state';
import { lineCounts, ToolDiffs } from './toolDiffs';
import { TodoChanges } from './todo';

/** SPEC-CHAT-04: the output of a tool call is cut after this many lines, with "Show all". */
export const OUTPUT_LINES = 200;

/** What the parts need of the app; a new object when any of it changes. */
export interface PartsContext {
  strings: ChatStrings;
  /** The display language, for numbers. */
  language: string;
  markdown: MarkdownContext;
  /** Blocks the user expanded (true) or collapsed (false); the others have their default. */
  expanded: ReadonlyMap<string, boolean>;
  /** Tool blocks whose whole output is shown. */
  showAll: ReadonlySet<string>;
  /** The session itself works: Retry waits until it is done (SPEC-CHAT-05, SPEC-CHAT-16). */
  busy: boolean;
  /** The session or one of its subagents works: Compact and retry waits for all (SPEC-CHAT-16). */
  treeBusy: boolean;
  /** A Retry or "Compact and retry" is on its way: their buttons wait for its result. */
  retrying: boolean;
  /** Runs the command of a button (FR-UI-01). */
  command: (
    action: WebviewAction,
    args?: {
      block?: string;
      message?: string;
      change?: { turn: string; path: string; to?: string; task?: true };
      turn?: string;
      to?: string;
      task?: true;
      subagent?: { turn: string; to?: string; child: string };
      path?: string;
      call?: { message: string; part: string };
    },
  ) => void;
  /**
   * Asks the host which candidates of a message on screen are files (SPEC-CHAT-12), if it has not
   * asked that already; without it no message asks.
   */
  resolvePaths?: (message: ViewMessage) => void;
  /** Counts the turns that ended: a message on screen asks again after each (SPEC-CHAT-12). */
  turnsEnded?: number;
  /** The diffs asked for and their answers (SPEC-CHG-03, issue 228), by `diffKey`. */
  diffs?: ReadonlyMap<string, DiffEntry>;
  /** The change rows that show the whole file in place of the compact diff (`toggleWhole`). */
  whole?: ReadonlySet<string>;
  /**
   * Asks the host for the diff of a change on screen, if the newest query of it is not for this
   * `print` (its kind and counts) already; without it no row opens a diff.
   */
  askDiff?: (
    turn: string,
    path: string,
    view: DiffView,
    print: string,
    call?: ToolDiffCall,
    held?: HeldFileRef,
  ) => void;
  /** A diff panel shows a diff: it is not evicted while it does (`ChatState.showDiff`, issue 249). */
  showDiff?: (turn: string, path: string, view: DiffView) => void;
  /** A diff left the screen: its patch goes (`ChatState.dropDiff`). */
  dropDiff?: (turn: string, path: string, view: DiffView) => void;
  /**
   * The revert (SPEC-CHG-07): its strings, without which no user message has a revert button; the
   * boundary of a staged revert, from which on the messages are dimmed; whether a revert or its
   * undo is on its way, so the buttons wait for its result; and whether the page is not connected
   * (`offline`), when nothing reverts.
   */
  revert?: {
    strings: RevertStrings;
    boundary?: string | undefined;
    /** A revert, or a message (issue 354), waits for its result: the buttons are inert. */
    reverting: boolean;
    offline?: boolean;
  };
}

/**
 * A staged revert dims this message and every later one (SPEC-CHG-07): OpenCode's IDs ascend, so
 * the order of the IDs is the order of the messages, also of those on an older page.
 */
export const isReverted = (messageID: string, boundary: string | undefined): boolean =>
  boundary !== undefined && !(messageID < boundary);

const TEXT_DOTS: Record<'streaming' | 'done' | 'incomplete', DotState> = {
  streaming: 'running',
  done: undefined,
  incomplete: 'interrupted',
};

const REASONING_DOTS: Record<'streaming' | 'done' | 'incomplete', DotState> = {
  streaming: 'thinking',
  done: 'thinking',
  incomplete: 'interrupted',
};

const TOOL_DOTS: Record<ViewTool['status'], DotState> = {
  streaming: 'running',
  running: 'running',
  waiting: 'running',
  completed: 'done',
  error: 'error',
  interrupted: 'interrupted',
};

export { blockKey };

/** SPEC-CHAT-04 (issue 476): how often the counter of a streaming Thinking part ticks. */
export const THINKING_TICK_MS = 1000;

/**
 * The whole seconds, as milliseconds, since a Thinking part started; never negative (a clock a
 * little behind the host's is 0, not less).
 */
export const thinkingElapsed = (since: number, now: number): number =>
  Math.max(0, Math.floor((now - since) / 1000)) * 1000;

/**
 * "Thinking… 12 s" (SPEC-CHAT-04, issue 476): the label of a Thinking part while it streams, counting
 * the seconds since the part started (`since`; the time this row first showed when the host did not
 * say). It ticks once a second, only while it is mounted (a part that ended has none, so a history
 * of 200 finished Thinking parts runs no timer), and stops while the view is hidden. It is hidden from
 * screen readers: a name that changed every second would be read again and again, so the toggle has
 * a stable `aria-label` and the plain row a stable hidden text (`chat.reasoning-name`) instead.
 */
function ThinkingClock({
  since,
  context,
}: {
  since: number | undefined;
  context: Pick<PartsContext, 'strings' | 'language'>;
}) {
  // The fallback is for a part without `at`; the store sets `created` on `.started`, so it is rare.
  const [start] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    // Visible: show the time at once and tick; hidden: nothing runs until it is visible again.
    const sync = () => {
      stop();
      if (document.visibilityState === 'hidden') return;
      setNow(Date.now());
      timer = setInterval(() => setNow(Date.now()), THINKING_TICK_MS);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return (
    // No text node: the style sheet draws `data-text` (message.css). The button's name is its
    // `aria-label`, which cannot hold a counter, and a visible text that is no part of it is
    // what the name of a button must not leave out (WCAG 2.5.3, axe `label-content-name-mismatch`).
    <span
      {...elementProps('chat.reasoning-clock')}
      class="oc-reasoning-clock"
      aria-hidden="true"
      data-text={format(
        context.strings.thinkingFor,
        seconds(thinkingElapsed(since ?? start, now), context),
      )}
    />
  );
}

const STATUS_ICONS: Record<ViewTool['status'], string> = {
  streaming: 'loading~spin',
  running: 'loading~spin',
  waiting: 'bell',
  completed: 'check',
  error: 'error',
  interrupted: 'circle-slash',
};

/** A `subagent` row with its child's status (SPEC-SUB-02): the dot and the status icon. */
const SUBAGENT_DOTS: Record<ViewSubagentStatus, DotState> = {
  working: 'running',
  waiting: 'running',
  done: 'done',
  failed: 'error',
  cancelled: 'interrupted',
  interrupted: 'interrupted',
};

const SUBAGENT_ICONS: Record<ViewSubagentStatus, string> = {
  working: 'loading~spin',
  waiting: 'bell',
  done: 'check',
  failed: 'error',
  cancelled: 'circle-slash',
  interrupted: 'circle-slash',
};

/**
 * A duration in the one format of the chat editor (issue 203): "0.32 s" up to a minute, "1 min 7 s" up to
 * an hour, "1 h 3 min" beyond. An older host without the metrics strings has "0.32 s" only.
 */
export function seconds(ms: number, context: Pick<PartsContext, 'strings' | 'language'>): string {
  const metrics = context.strings.metrics;
  if (metrics) return fmt.duration(ms, context.strings.seconds, metrics, context.language);
  let number: string;
  try {
    number = new Intl.NumberFormat(context.language, { maximumSignificantDigits: 2 }).format(
      ms / 1000,
    );
  } catch {
    number = String(Math.round(ms / 100) / 10);
  }
  return format(context.strings.seconds, number);
}

/**
 * The questions of a `question` call at their place in the history (SPEC-PERM-05): each question,
 * and once the call completed the answer given, or "Unanswered". Read-only: the card in the
 * pending area answers them.
 */
function QuestionList({
  questions,
  more,
  strings,
}: {
  questions: readonly ViewQuestion[];
  more: number | undefined;
  strings: ChatStrings;
}) {
  return (
    <ul {...elementProps('chat.question-list')} class="oc-question-list">
      {questions.map((question, index) => (
        <li key={index} {...elementProps('chat.question')} class="oc-question">
          {question.title !== undefined && (
            <p {...elementProps('chat.question-title')} class="oc-question-title">
              {question.title}
            </p>
          )}
          <p {...elementProps('chat.question-text')}>{question.text}</p>
          {question.answers !== undefined && (
            <p {...elementProps('chat.question-answer')} class="oc-question-answer">
              <span {...elementProps('chat.question-answer-label')} class="oc-detail-label">
                {`${strings.form.answer}: `}
              </span>
              <span {...elementProps('chat.question-answer-text')}>
                {question.answers.length > 0
                  ? question.answers.join(', ')
                  : strings.form.unanswered}
              </span>
            </p>
          )}
        </li>
      ))}
      {more !== undefined && more > 0 && (
        <li {...elementProps('chat.question-more')} class="oc-card-label">
          {format(strings.permission.more, String(more))}
        </li>
      )}
    </ul>
  );
}

function ToolBlock({
  part,
  messageID,
  context,
  links,
}: {
  part: ViewTool;
  messageID: string;
  context: PartsContext;
  links: ReadonlySet<string> | undefined;
}) {
  const { strings } = context;
  const block = blockKey(messageID, 'tool', part.id);
  const open = context.expanded.get(block) ?? false;
  // A trailing line break ends the last line; it starts none.
  const lines = part.output?.replace(/\n$/, '').split('\n') ?? [];
  const cut = lines.length > OUTPUT_LINES && !context.showAll.has(block);
  const duration = part.duration === undefined ? undefined : seconds(part.duration, context);
  // A `subagent` row says how its child is doing, not its call, which ends at once (SPEC-SUB-02).
  const { subagent } = part;
  const status =
    subagent === undefined ? strings.toolStatus[part.status] : strings.subagentStatus[subagent];
  const stamp = stampText(part.at, context.language, strings);
  // SPEC-CHAT-04, decision 8 of issue 16 (issue 234): the lines an `edit` or `patch` call changed ("+3 -1"),
  // and the link of a call without a diff of its own to the answer's list of changed files.
  const changes = context.strings.changes;
  const counts =
    part.changed !== undefined && changes !== undefined
      ? lineCounts(part.changed.added, part.changed.removed, changes, context.language)
      : undefined;
  const reveal = part.reveal === true && changes !== undefined;
  // "read src/a.ts, Done, 0.1 s, 09:41 AM": what the block shows, as one name (SPEC-PLAT-03); the
  // date of a time that is not today follows it.
  const label = [
    part.target === undefined ? part.name : `${part.name} ${part.target}`,
    counts?.shown.join(' '),
    status,
    duration,
    stamp,
    stampDate(part.at, context.language, strings),
  ]
    .filter((piece) => piece !== undefined)
    .join(', ');
  // SPEC-CHAT-12: a file the host said is in a workspace folder gets a link beside the row's button
  // (a link cannot be inside it), before the end of the row (issue 275).
  const file = part.file !== undefined && links?.has(part.file) === true ? part.file : undefined;
  const toggle = (
    <Disclosure id="chat.tool-toggle" open={open} block={block} context={context} label={label}>
      <Codicon id="chat.tool-icon" name={part.icon} />
      <span {...elementProps('chat.tool-name')} class="oc-tool-name">
        {part.name}
      </span>
      {part.target !== undefined && (
        <span {...elementProps('chat.tool-target')} class="oc-tool-target">
          {' '}
          {part.target}
        </span>
      )}
    </Disclosure>
  );
  // One format at the right end (issue 203): status · duration · time, the time last. Outside the
  // button, so that it ends on the right text column also when a link sits before it (issue 275);
  // its words are in the button's name already, so a screen reader does not read them twice.
  const meta = (
    <RowMeta hidden>
      {counts !== undefined && (
        <span {...elementProps('chat.tool-lines')} class="oc-tool-lines" aria-hidden="true">
          <span {...elementProps('chat.tool-added')}>{counts.shown[0]}</span>{' '}
          <span {...elementProps('chat.tool-removed')}>{counts.shown[1]}</span>
        </span>
      )}
      <span
        {...elementProps(
          'chat.tool-status',
          subagent ?? (part.status === 'waiting' ? 'waiting' : undefined),
        )}
        class="oc-tool-status"
      >
        <Codicon
          id="chat.tool-status-icon"
          name={subagent === undefined ? STATUS_ICONS[part.status] : SUBAGENT_ICONS[subagent]}
        />{' '}
        {status}
      </span>
      {duration !== undefined && (
        <span {...elementProps('chat.tool-duration')} class="oc-tool-duration">
          {duration}
        </span>
      )}
      {stamp !== undefined && (
        <Stamp at={part.at} language={context.language} strings={strings} spoken={false} />
      )}
    </RowMeta>
  );
  return (
    <div
      {...elementProps('chat.tool-part', part.status)}
      class="oc-step oc-tool"
      data-block={block}
    >
      <StepDot state={subagent === undefined ? TOOL_DOTS[part.status] : SUBAGENT_DOTS[subagent]} />
      {/* Issue 275: the button with the title, the icon of the call (its file, or "Show in changed files") if it has one, then the end of the row. */}
      <div {...elementProps('chat.tool-row')} class="oc-tool-row">
        {toggle}
        {reveal && changes !== undefined && (
          <button
            {...elementProps('chat.tool-reveal')}
            class="oc-icon-button oc-tool-file-link"
            type="button"
            aria-label={changes.showInChanges}
            title={changes.showInChanges}
            data-block={block}
            onClick={() => context.command(WEBVIEW_ACTIONS.revealChange, { block })}
          >
            <Codicon id="chat.tool-reveal-icon" name="list-flat" />
          </button>
        )}
        {file !== undefined && (
          <a
            {...elementProps('chat.tool-file-link')}
            class="oc-icon-button oc-tool-file-link"
            href="#"
            aria-label={format(strings.openFile, file)}
            title={format(strings.openFile, file)}
            ref={(element) => {
              if (element) FILE_OF.set(element, file);
            }}
          >
            <Codicon id="chat.tool-file-icon" name="go-to-file" />
          </a>
        )}
        {meta}
      </div>
      {part.permissionNote !== undefined && (
        // SPEC-PERM-08: the request went without an answer from here; the note stays.
        <p
          {...elementProps('chat.permission-note', part.permissionNote)}
          class="oc-note oc-tool-note"
        >
          {
            // A session grant (#86): "Allowed for this session: <target>", on the call itself.
            part.permissionNote === 'session-grant' &&
            subagent === undefined &&
            part.target !== undefined
              ? format(strings.permission.allowedForSession, part.target)
              : strings.permissionNotes[part.permissionNote]
          }
        </p>
      )}
      {part.permissionNote === 'rejected' &&
        part.permissionFeedback !== undefined &&
        strings.reviewCard !== undefined && (
          // SPEC-CHG-09 (issue 358): the feedback the user sent with Reject, under its note.
          <p {...elementProps('chat.permission-feedback-note')} class="oc-note oc-tool-note">
            <Visible text={format(strings.reviewCard.feedbackNote, part.permissionFeedback)} />
          </p>
        )}
      {part.questions !== undefined && (
        <QuestionList questions={part.questions} more={part.moreQuestions} strings={strings} />
      )}
      {/* SPEC-CHAT-13 (issue 392): the items a `todowrite` call changed, below its row. */}
      {part.todoChanges !== undefined && strings.todo !== undefined && (
        <TodoChanges
          changes={part.todoChanges}
          strings={strings.todo}
          language={context.language}
        />
      )}
      {open && <ToolDiffs part={part} messageID={messageID} context={context} />}
      {open && (
        <div {...elementProps('chat.tool-details')} class="oc-tool-details" id={domId(block)}>
          <p {...elementProps('chat.tool-input-label')} class="oc-detail-label">
            {`${strings.toolInput}:`}
          </p>
          <pre {...elementProps('chat.tool-input')} class="oc-code">
            {part.gap && <Gap label={strings.gap} />}
            {part.input}
          </pre>
          {part.output !== undefined && (
            <>
              <p {...elementProps('chat.tool-output-label')} class="oc-detail-label">
                {`${strings.toolOutput}:`}
              </p>
              <pre {...elementProps('chat.tool-output')} class="oc-code">
                {cut ? lines.slice(0, OUTPUT_LINES).join('\n') : part.output}
              </pre>
              {cut && (
                <button
                  {...elementProps('chat.tool-show-all')}
                  class="oc-link-button"
                  type="button"
                  data-block={block}
                  onClick={() => context.command(WEBVIEW_ACTIONS.showAll, { block })}
                >
                  {format(strings.showAll, String(lines.length))}
                </button>
              )}
            </>
          )}
          {part.error !== undefined && (
            <>
              <p {...elementProps('chat.tool-error-label')} class="oc-detail-label">
                {`${strings.toolError}:`}
              </p>
              <pre {...elementProps('chat.tool-error')} class="oc-code oc-failure-text">
                {part.error}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PartView({
  part,
  index,
  message,
  context,
  links,
}: {
  part: ViewPart;
  index: number;
  message: ViewMessage;
  context: PartsContext;
  /** The file links of the message (SPEC-CHAT-12). */
  links: ReadonlySet<string> | undefined;
}) {
  const { strings } = context;
  switch (part.kind) {
    case 'text':
      return (
        <div
          {...elementProps('chat.text-part', part.state)}
          class="oc-step oc-markdown"
          // A text with nothing to show yet (empty, or white space only) is no step: no stray dot.
          hidden={part.text.trim() === '' && !part.gap}
        >
          <StepDot
            state={TEXT_DOTS[part.state]}
            label={part.state === 'streaming' ? strings.writing : undefined}
          />
          <Markdown
            source={part.text}
            context={context.markdown}
            streaming={part.state === 'streaming'}
            gap={part.gap ? strings.gap : undefined}
            links={links}
          />
        </div>
      );
    case 'reasoning': {
      // "Thought" on the left, "0.8 s · 09:41 AM" on the right (issue 203, SPEC-CHAT-04): the duration
      // once it ended, the time as it is written (the plain row below reads "at 09:41" too).
      const ended = strings.thought;
      const date = stampDate(part.at, context.language, strings);
      const stamp = stampText(part.at, context.language, strings);
      const took =
        part.state === 'streaming' || part.duration === undefined
          ? undefined
          : seconds(part.duration, context);
      const hasMeta = took !== undefined || stamp !== undefined;
      const meta = (spoken: boolean) => (
        <RowMeta>
          {took !== undefined && (
            <span {...elementProps('chat.step-duration')} class="oc-duration">
              {took}
            </span>
          )}
          {stamp !== undefined && (
            <Stamp at={part.at} language={context.language} strings={strings} spoken={spoken} />
          )}
        </RowMeta>
      );
      // While it streams the label is the counter (issue 476); the part's start is the host's `at`.
      // Its stable name for a screen reader: "Thinking…" (the text of `thinkingFor` without its time).
      const streaming = part.state === 'streaming';
      const thinkingName = format(strings.thinkingFor, '').trim();
      const head = streaming ? <ThinkingClock since={part.at} context={context} /> : ended;
      // Whatever can be opened has content: without text (a provider that keeps its reasoning to
      // itself), a plain row with no toggle, no disclosure and no body.
      if (!/\S/.test(part.text)) {
        return (
          <div {...elementProps('chat.reasoning-part', part.state)} class="oc-step oc-reasoning">
            <StepDot state={REASONING_DOTS[part.state]} />
            <p {...elementProps('chat.reasoning-row')} class="oc-part-label oc-reasoning-row">
              {streaming && (
                <span
                  {...elementProps('chat.reasoning-name')}
                  class="oc-visually-hidden oc-reasoning-name"
                >
                  {thinkingName}
                </span>
              )}
              {head}
              {hasMeta && ' '}
              {meta(true)}
            </p>
          </div>
        );
      }
      const block = blockKey(message.id, 'reasoning', index);
      // SPEC-CHAT-04 AC-2 (issue 476): collapsed from the start, while it streams and after it; the
      // user's own choice wins for this block.
      const open = context.expanded.get(block) ?? false;
      return (
        <div
          {...elementProps('chat.reasoning-part', part.state)}
          class="oc-step oc-reasoning"
          data-block={block}
        >
          <StepDot state={REASONING_DOTS[part.state]} />
          <h3 {...elementProps('chat.reasoning-label')} class="oc-part-label">
            <Disclosure
              id="chat.reasoning-toggle"
              open={open}
              block={block}
              context={context}
              label={
                // While it streams the name is stable, "Thinking…, 09:41 AM": it starts with the
                // visible text and leaves the ticking counter out (Label in Name).
                streaming
                  ? [thinkingName, stamp, date].filter((piece) => piece !== undefined).join(', ')
                  : took === undefined && stamp === undefined
                    ? undefined
                    : [ended, took, stamp, date].filter((piece) => piece !== undefined).join(', ')
              }
            >
              {head}
              {hasMeta && ' '}
              {/* No "at 09:41 AM" for a screen reader in the button: its name is the visible text as it is (Label in Name). */}
              {meta(false)}
            </Disclosure>
          </h3>
          {open && (
            <div
              {...elementProps('chat.reasoning-text')}
              class="oc-markdown oc-reasoning-text"
              id={domId(block)}
            >
              <Markdown
                source={part.text}
                context={context.markdown}
                streaming={part.state === 'streaming'}
                gap={part.gap ? strings.gap : undefined}
                links={links}
              />
            </div>
          )}
        </div>
      );
    }
    case 'tool':
      return part.subagentBlock !== undefined && strings.subagentBlock !== undefined ? (
        <SubagentBlock
          part={part}
          block={part.subagentBlock}
          messageID={message.id}
          context={context}
          seconds={(ms) => seconds(ms, context)}
        />
      ) : (
        <ToolBlock part={part} messageID={message.id} context={context} links={links} />
      );
    case 'unknown': {
      const block = blockKey(message.id, 'unknown', index);
      const open = context.expanded.get(block) ?? false;
      return (
        <div {...elementProps('chat.unknown-part')} class="oc-step oc-unknown" data-block={block}>
          <StepDot state={undefined} />
          <Disclosure id="chat.unknown-toggle" open={open} block={block} context={context}>
            {format(strings.unknownPart, part.type)}
          </Disclosure>
          {open && (
            <pre {...elementProps('chat.unknown-json')} class="oc-code" id={domId(block)}>
              {part.json}
            </pre>
          )}
        </div>
      );
    }
  }
}

interface MessageProps {
  message: ViewMessage;
  context: PartsContext;
}

interface MessageViewProps extends MessageProps {
  /** The message after this one in the history, rendered or not; none for the last. */
  next?: ViewMessage | undefined;
  /** Its candidates the host said are files: its file links (SPEC-CHAT-12). */
  links?: ReadonlySet<string> | undefined;
  /**
   * The footer of the answer this message ends (SPEC-CHAT-15), computed by the history from all
   * its steps; its object stays the same while its figures do (`FooterMemo`), so a message
   * renders again only when its own footer changed.
   */
  footer?: TurnMetrics | undefined;
}

/**
 * How an answer goes on into the next message of the history (issue 109): another answer of the
 * turn starts with a tool call (`tool`) or another step (`step`); anything else ends the turn.
 */
const continuedBy = (next: ViewMessage | undefined): 'step' | 'tool' | undefined =>
  next?.role !== 'assistant' ? undefined : next.parts?.[0]?.kind === 'tool' ? 'tool' : 'step';

/** How an answer ended, for its status row: as a tool row says it (issue 203). */
function answerStatus(message: ViewMessage, strings: ChatStrings): AnswerStatus {
  if (message.error) {
    return { icon: STATUS_ICONS.error, text: strings.toolStatus.error, state: 'failed' };
  }
  // Cancelled: the user stopped it. Interrupted: the server ended it (as a subagent row says it).
  if (message.cancelled) {
    return {
      icon: SUBAGENT_ICONS.cancelled,
      text: strings.subagentStatus.cancelled,
      state: 'cancelled',
    };
  }
  if (message.incomplete) {
    return {
      icon: STATUS_ICONS.interrupted,
      text: strings.toolStatus.interrupted,
      state: 'interrupted',
    };
  }
  return { icon: STATUS_ICONS.completed, text: strings.toolStatus.completed, state: 'done' };
}

/**
 * One message (SPEC-PLAT-03): an `article` with its heading. Rendered again only when the message
 * or the context changed, or how the next message goes on from it: a patch replaces only the
 * messages that changed (state.ts), so a delta renders only the streaming message.
 *
 * The space to the next answer of the turn comes from `next`, not from the element after this
 * article (issue 115): the virtualizer renders a spacer there for a message out of view, and a
 * height that changed with what was rendered next to it made the history render without end.
 */
export class MessageView extends Component<MessageViewProps> {
  override shouldComponentUpdate(next: MessageViewProps): boolean {
    return (
      next.message !== this.props.message ||
      next.context !== this.props.context ||
      next.links !== this.props.links ||
      continuedBy(next.next) !== continuedBy(this.props.next) ||
      next.footer !== this.props.footer
    );
  }

  /**
   * SPEC-CHAT-12: a message on screen asks which of its candidates are files, once it has ended,
   * and again after a turn ended (`pathsRequest` in state.ts keeps it to once per change).
   */
  override componentDidMount(): void {
    this.props.context.resolvePaths?.(this.props.message);
  }

  override componentDidUpdate(previous: MessageViewProps): void {
    if (
      previous.message !== this.props.message ||
      previous.context.turnsEnded !== this.props.context.turnsEnded
    ) {
      this.props.context.resolvePaths?.(this.props.message);
    }
  }

  override render() {
    const { message, context } = this.props;
    if (message.role === 'notice') return <NoticeLine message={message} context={context} />;
    const continued = message.role === 'assistant' ? continuedBy(this.props.next) : undefined;
    const { strings } = context;
    const heading = `oc-heading-${message.id}`;
    // SPEC-CHG-07: dimmed from the boundary of a staged revert on; its heading says so.
    const reverted =
      context.revert !== undefined && isReverted(message.id, context.revert.boundary);
    const props =
      message.role === 'user'
        ? elementProps('chat.user-message', reverted ? 'reverted' : undefined)
        : elementProps(
            'chat.assistant-message',
            reverted
              ? 'reverted'
              : message.incomplete
                ? 'incomplete'
                : message.streaming
                  ? 'streaming'
                  : 'complete',
          );
    const who = message.role === 'user' ? strings.you : strings.assistant;
    return (
      <article
        {...props}
        class={`oc-message oc-message-${message.role}${continued ? ` oc-continued-by-${continued}` : ''}`}
        data-message-id={message.id}
        aria-labelledby={heading}
        aria-busy={message.streaming && !message.incomplete ? 'true' : undefined}
      >
        <h2
          {...elementProps('chat.message-heading')}
          class="oc-visually-hidden oc-message-heading"
          id={heading}
        >
          {reverted && context.revert ? format(context.revert.strings.reverted, who) : who}
        </h2>
        {message.role === 'user' ? (
          <>
            <p {...elementProps('chat.user-text')} class="oc-text">
              {message.text ?? ''}
            </p>
            {/* FR-CTX-05: what the message went with, read-only, in the box below its text. */}
            {message.context !== undefined && strings.context !== undefined && (
              <SentChips
                chips={message.context}
                strings={strings.context}
                language={context.language}
              />
            )}
          </>
        ) : (
          (message.parts ?? []).map((part, index) => (
            <PartView
              key={part.kind === 'tool' ? part.id : index}
              part={part}
              index={index}
              message={message}
              context={context}
              links={this.props.links}
            />
          ))
        )}
        {/* Left of the time on its line: first in the order of the eye and of Tab. */}
        {message.role === 'user' && <RevertButton message={message} context={context} />}
        {message.role === 'user' && (
          <Stamp at={message.at} language={context.language} strings={strings} />
        )}
        {message.incomplete && (
          <p {...elementProps('chat.incomplete-note')} class="oc-step oc-note">
            <StepDot state="interrupted" />
            {strings.incomplete}
          </p>
        )}
        {message.cancelled && (
          <p {...elementProps('chat.cancelled-note')} class="oc-step oc-note">
            <StepDot state="interrupted" />
            {strings.cancelled}
          </p>
        )}
        {message.error && <ErrorBlock message={message} context={context} />}
        {this.props.footer && (
          <AnswerFooter
            metrics={this.props.footer}
            status={answerStatus(message, strings)}
            strings={strings}
            language={context.language}
            open={context.expanded.get(blockKey(message.id, 'metrics', 0)) ?? false}
            block={blockKey(message.id, 'metrics', 0)}
            detailsID={domId(blockKey(message.id, 'metrics', 0))}
            toggle={() =>
              context.command(WEBVIEW_ACTIONS.toggleBlock, {
                block: blockKey(message.id, 'metrics', 0),
              })
            }
          />
        )}
        {/* SPEC-CHG-02 (issue 228): the files the turn changed, by the footer of its answer. */}
        {message.changes && (
          <ChangesBlock messageID={message.id} changes={message.changes} context={context} />
        )}
        {/* SPEC-CHG-10 (issue 235): what the whole task changed, under its last answer. */}
        {message.taskResult && (
          <TaskResultBlock messageID={message.id} task={message.taskResult} context={context} />
        )}
      </article>
    );
  }
}

/**
 * A notice between the messages (issue 391): "The agent got updated instructions" (SPEC-CFG-04,
 * F3 of #19), one quiet line, never the text the agent got. An article of the history, so the
 * virtualizer measures it like a message; its line is its name. A host without the string, or a
 * notice of a kind this page does not know, draws nothing.
 */
function NoticeLine({ message, context }: MessageProps) {
  const text = message.notice === 'instructions' ? context.strings.instructionsUpdated : undefined;
  if (text === undefined) return null;
  // One element: the line is its text, which also names it (no label, read once).
  return (
    <article
      {...elementProps('chat.instructions-notice')}
      class="oc-message oc-message-notice oc-text"
      data-message-id={message.id}
    >
      {text}
    </article>
  );
}

/**
 * "Revert to before this message" (SPEC-CHG-07, FR-CHG-04): an icon button in the first line below
 * the message's box, at its left, shown while the pointer is over the message or the focus is in
 * it, as Copy of a code block. Inert (`aria-disabled`, so it keeps the focus) while the session or a
 * subagent works, with the tooltip "Stop the agent first to revert." (FR-CHG-20), while not
 * connected, and while a revert or a message (issue 354) is on its way. The host reverts only to a
 * user message the store lists.
 */
function RevertButton({ message, context }: MessageProps) {
  const revert = context.revert;
  if (!revert) return null;
  const stuck = context.treeBusy || revert.offline === true;
  const inert = stuck || revert.reverting;
  return (
    <button
      {...elementProps('chat.revert')}
      class="oc-icon-button oc-revert"
      type="button"
      aria-label={revert.strings.button}
      title={context.treeBusy ? revert.strings.busy : revert.strings.button}
      aria-disabled={inert ? 'true' : undefined}
      onClick={() => {
        // While a revert is on its way, `command` sends nothing (it reads the current wait).
        if (stuck) return;
        context.command(WEBVIEW_ACTIONS.revert, { message: message.id });
      }}
    >
      <Codicon id="chat.revert-icon" name="discard" />
    </button>
  );
}

/**
 * Why the step failed (SPEC-CHAT-16): the cause in words, OpenCode's message with a lead-in, and
 * Retry; a context overflow also offers "Compact and retry". While the session works the buttons
 * wait: it takes no new message then. On a reverted message they are inert.
 */
function ErrorBlock({ message, context }: MessageProps) {
  const { error } = message;
  const { strings } = context;
  if (!error) return null;
  const cause = `oc-cause-${message.id}`;
  // SPEC-CHG-07, SPEC-CHAT-16: a reverted message is not sent again (the host refuses it too), so
  // both buttons are inert on a dimmed message.
  const reverted = context.revert !== undefined && isReverted(message.id, context.revert.boundary);
  const inert = context.retrying || reverted;
  return (
    <div
      {...elementProps('chat.error-block')}
      class="oc-step oc-failure"
      role="group"
      aria-labelledby={cause}
    >
      <StepDot state="error" />
      <p {...elementProps('chat.error-cause')} class="oc-failure-text oc-failure-cause" id={cause}>
        <Codicon id="chat.error-icon" name="error" />
        {error.cause}
      </p>
      {error.message !== '' && (
        <p {...elementProps('chat.error-message')} class="oc-text">
          {format(strings.errorDetails, error.message)}
        </p>
      )}
      {error.incomplete && (
        <p {...elementProps('chat.error-incomplete')} class="oc-text">
          {strings.answerIncomplete}
        </p>
      )}
      {!context.busy && (
        <div {...elementProps('chat.error-actions')} class="oc-actions">
          <button
            {...elementProps('chat.retry-message')}
            class="oc-button"
            type="button"
            disabled={inert}
            onClick={() => {
              if (!reverted) context.command(WEBVIEW_ACTIONS.retryMessage, { message: message.id });
            }}
          >
            {strings.retry}
          </button>
          {error.overflow && !context.treeBusy && (
            <button
              {...elementProps('chat.compact-and-retry')}
              disabled={inert}
              class="oc-button"
              type="button"
              onClick={() => {
                if (!reverted) {
                  context.command(WEBVIEW_ACTIONS.compactAndRetry, { message: message.id });
                }
              }}
            >
              {strings.compactAndRetry}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
