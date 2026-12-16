// The subagent's own parts of the chat editor.
//
// The header line of a subagent's chat editor (SPEC-SUB-06, FR-SUB-03, issue 299): "Subagent <agent> of
// <parent>", the parent a link that opens its chat editor (`opencode.session.openParent`; the host
// reads the parent from the store, so no ID goes along). A subagent of a subagent shows the chain
// "<main> › … › <parent>": the host sends at most three names and says whether some were left out.
// A parent that is gone is plain text, "(deleted)". Nothing for a main session, and nothing while the
// host sends no strings.
//
// The block of a `subagent` call in its parent's stream (SPEC-SUB-02, FR-SUB-01, FR-SUB-02, issue 300):
// agent, task, status, run time and usage in a row, the prompt behind "Show prompt", and the results
// of its child below. A result is outside text: it is drawn only through the Markdown renderer
// (markdown.tsx: no HTML, http(s) links only), collapsed after ten lines; the older results of a
// child that ran again sit under "Earlier results". Open names the call (its message and part ID),
// never the child: the host reads the child from the stored tool part.
import { useEffect, useState } from 'preact/hooks';
import {
  type ChatStrings,
  SUBAGENT_PREVIEW_LENGTH,
  SUBAGENT_PREVIEW_LINES,
  type SubagentBlockStrings,
  type ViewSession,
  type ViewSubagentBlock,
  type ViewSubagentBlockStatus,
  type ViewSubagentResult,
  type ViewTool,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { blockKey, domId } from './blocks';
import { Codicon } from './codicon';
import { postCommand } from './commands';
import { elementProps } from './elements';
import * as fmt from './format';
import { Markdown } from './markdown';
import { RowMeta, Stamp, stampText } from './metrics';
import type { PartsContext } from './parts';
import { format, type WebviewApi } from './state';
import { type DotState, Disclosure, StepDot } from './steps';

/** The separator of the chain, and the mark of the names left out. */
const SEPARATOR = ' › ';
const LEFT_OUT = '…';

/** The names before the parent: "<main> › … › <grandparent> › ", empty when the parent is the main session. */
export function ancestorsText(chain: readonly string[], more: boolean): string {
  const names = chain.slice(0, -1);
  if (more) names.splice(1, 0, LEFT_OUT);
  return names.length === 0 ? '' : `${names.join(SEPARATOR)}${SEPARATOR}`;
}

export function ParentLine({
  session,
  strings,
  api,
}: {
  session: ViewSession;
  strings: ChatStrings;
  api: WebviewApi;
}) {
  const parent = session.parent;
  const texts = strings.subagent;
  if (!parent || !texts || session.presence !== 'known') return null;
  const name = parent.chain.at(-1) ?? '';
  const ancestors = ancestorsText(parent.chain, parent.more === true);
  return (
    <div {...elementProps('chat.parent')} class="oc-parent">
      <span {...elementProps('chat.parent-prefix')}>{`${format(texts.of, parent.agent)} `}</span>
      {ancestors !== '' && <span {...elementProps('chat.parent-ancestors')}>{ancestors}</span>}
      {parent.deleted === true || name === '' ? (
        <span {...elementProps('chat.parent-deleted')}>{texts.deleted}</span>
      ) : (
        <button
          {...elementProps('chat.parent-link')}
          class="oc-link-button oc-parent-link"
          type="button"
          title={format(texts.openParent, name)}
          onClick={() => postCommand(api, session.id, WEBVIEW_ACTIONS.openParent)}
        >
          {name}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// The subagent block (SPEC-SUB-02, issue 300)
// ---------------------------------------------------------------------------------------------

const DOTS: Record<ViewSubagentBlockStatus, DotState> = {
  starting: 'running',
  working: 'running',
  waiting: 'running',
  done: 'done',
  failed: 'error',
  cancelled: 'interrupted',
  interrupted: 'interrupted',
};

const ICONS: Record<ViewSubagentBlockStatus, string> = {
  starting: 'loading~spin',
  working: 'loading~spin',
  waiting: 'bell',
  done: 'check',
  failed: 'error',
  cancelled: 'circle-slash',
  interrupted: 'circle-slash',
};

/** The status of a result: how its child ended. */
const RESULT_STATUS = { completed: 'done', error: 'failed', cancelled: 'cancelled' } as const;

/** The words of a status: "Starting..." before there is a child, else the status of the call's row. */
export function blockStatusText(
  status: ViewSubagentBlockStatus,
  strings: ChatStrings,
  texts: SubagentBlockStrings,
): string {
  return status === 'starting' ? texts.starting : strings.subagentStatus[status];
}

/** The text the polite announcer says when a block ended: "Subagent explore: Done". */
export function endedText(
  block: ViewSubagentBlock,
  strings: ChatStrings,
  texts: SubagentBlockStrings,
): string {
  const status = blockStatusText(block.status, strings, texts);
  return block.agent === undefined
    ? format(texts.endedUnnamed, status)
    : format(texts.ended, block.agent, status);
}

/** Whether a status is an end: the child works no more. */
export const hasEnded = (status: ViewSubagentBlockStatus): boolean =>
  status !== 'starting' && status !== 'working' && status !== 'waiting';

/** A non-blank character, searched from `lastIndex` on. */
const NOT_BLANK = /\S/g;

/**
 * The text of a result as far as it is shown collapsed: its first `SUBAGENT_PREVIEW_LINES` lines,
 * and at most `SUBAGENT_PREVIEW_LENGTH` characters; `cut` says whether there is more.
 */
export function preview(text: string): { text: string; cut: boolean } {
  let end = text.length;
  let position = 0;
  for (let line = 0; line < SUBAGENT_PREVIEW_LINES; line++) {
    const next = text.indexOf('\n', position);
    if (next === -1) break;
    if (line === SUBAGENT_PREVIEW_LINES - 1) end = next;
    position = next + 1;
  }
  // Whether anything but white space follows, found without a copy of the rest.
  NOT_BLANK.lastIndex = end;
  let cut = end < text.length && NOT_BLANK.test(text);
  if (end > SUBAGENT_PREVIEW_LENGTH) {
    end = SUBAGENT_PREVIEW_LENGTH;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    cut = true;
  }
  return { text: text.slice(0, end), cut };
}

/**
 * The time a run has lasted, counted up from when it began until the block says it ended: the one
 * second beat of the page, only while a run goes on.
 */
function Elapsed({ since, seconds }: { since: number; seconds: (ms: number) => string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{seconds(Math.max(0, now - since))}</>;
}

/** One result: its words as Markdown, collapsed after ten lines, or "No result text". */
function Result({
  result,
  keyOf,
  context,
  texts,
}: {
  result: ViewSubagentResult;
  keyOf: string;
  context: PartsContext;
  texts: SubagentBlockStrings;
}) {
  const { strings } = context;
  const open = context.expanded.get(keyOf) ?? false;
  const shown = preview(result.text);
  // A result the block cut to fit has no more to show here: a note says where the rest is.
  const trimmed = result.trimmed === true && result.empty !== true;
  const collapsible =
    result.empty !== true && (shown.cut || (!trimmed && result.more !== undefined));
  const label = `${texts.result}: ${strings.subagentStatus[RESULT_STATUS[result.state]]}`;
  return (
    <div
      {...elementProps('chat.subagent-result', result.state)}
      class="oc-subagent-result"
      data-block={keyOf}
    >
      <p {...elementProps('chat.subagent-result-label')} class="oc-detail-label">
        {label}
      </p>
      {result.empty === true ? (
        <p {...elementProps('chat.subagent-result-empty')} class="oc-note">
          {texts.noResult}
        </p>
      ) : (
        <div
          {...elementProps('chat.subagent-result-text')}
          class="oc-markdown oc-subagent-markdown"
          id={domId(keyOf)}
        >
          <Markdown
            source={open ? result.text : shown.text}
            context={context.markdown}
            links={undefined}
          />
        </div>
      )}
      {open && result.more !== undefined && result.more > 0 && (
        <p {...elementProps('chat.subagent-result-more')} class="oc-note">
          {fmt.counted(texts.moreLines, result.more, context.language)}
        </p>
      )}
      {trimmed && (
        <p {...elementProps('chat.subagent-result-trimmed')} class="oc-note">
          {texts.trimmed}
        </p>
      )}
      {collapsible && (
        <button
          {...elementProps('chat.subagent-result-toggle', open ? 'expanded' : undefined)}
          class="oc-link-button oc-subagent-toggle"
          type="button"
          aria-expanded={open ? 'true' : 'false'}
          aria-controls={open ? domId(keyOf) : undefined}
          data-block={keyOf}
          onClick={() => context.command(WEBVIEW_ACTIONS.toggleBlock, { block: keyOf })}
        >
          {open ? texts.hideResult : texts.showResult}
        </button>
      )}
    </div>
  );
}

/**
 * The block of a `subagent` call: its row (agent, task, status, run time, usage, Open), the prompt
 * on demand, its results. The call itself has no block of its own: this takes the place of the
 * generic tool row (parts.tsx).
 */
export function SubagentBlock({
  part,
  block,
  messageID,
  context,
  seconds,
}: {
  part: ViewTool;
  block: ViewSubagentBlock;
  messageID: string;
  context: PartsContext;
  /** The duration in the one format of the page (parts.tsx). */
  seconds: (ms: number) => string;
}) {
  const { strings, language } = context;
  const texts = strings.subagentBlock;
  if (!texts) return null;
  const key = blockKey(messageID, 'subagent', part.id);
  const promptKey = blockKey(messageID, 'prompt', part.id);
  const earlierKey = blockKey(messageID, 'earlier', part.id);
  const promptOpen = context.expanded.get(promptKey) ?? false;
  const earlierOpen = context.expanded.get(earlierKey) ?? false;
  const { status, agent, task } = block;
  const statusText = blockStatusText(status, strings, texts);
  const running = block.since !== undefined && (status === 'working' || status === 'waiting');
  // The finished run's duration: only a child that ran has one (the call's own is a few ms).
  const duration =
    part.subagent !== undefined && part.duration !== undefined ? seconds(part.duration) : undefined;
  const stamp = stampText(part.at, language, strings);
  const openTitle = agent === undefined ? texts.open : format(texts.openTitle, agent);
  const open = () =>
    context.command(WEBVIEW_ACTIONS.openSubagentCall, {
      call: { message: messageID, part: part.id },
    });
  const total =
    block.usage === undefined
      ? 0
      : block.usage.tokens.input +
        block.usage.tokens.output +
        block.usage.tokens.reasoning +
        block.usage.tokens.cacheRead +
        block.usage.tokens.cacheWrite;
  const metrics = strings.metrics;
  const usage =
    block.usage === undefined || metrics === undefined
      ? undefined
      : `${fmt.counted(metrics.tokens, total, language, fmt.tokens(total, language))}${
          block.usage.cost > 0 ? ` · ${fmt.cost(block.usage.cost, language)}` : ''
        }`;
  const results = block.results ?? [];
  const latest = results.at(-1);
  const earlier = results.slice(0, -1);
  const note = block.deleted === true ? texts.deleted : block.error;
  return (
    <div
      {...elementProps('chat.subagent', status)}
      class="oc-step oc-tool oc-subagent"
      data-block={key}
    >
      <StepDot state={DOTS[status]} />
      <div {...elementProps('chat.subagent-row')} class="oc-tool-row oc-subagent-row">
        <Codicon id="chat.subagent-icon" name="organization" />
        {agent !== undefined &&
          (block.open === true ? (
            <button
              {...elementProps('chat.subagent-agent')}
              class="oc-link-button oc-subagent-name"
              type="button"
              title={openTitle}
              onClick={open}
            >
              {agent}
            </button>
          ) : (
            <span {...elementProps('chat.subagent-name')} class="oc-subagent-name">
              {agent}
            </span>
          ))}
        {task !== undefined && (
          <span {...elementProps('chat.subagent-task')} class="oc-tool-target">
            {task}
          </span>
        )}
        <button
          {...elementProps('chat.subagent-open')}
          class="oc-link-button oc-subagent-open"
          type="button"
          title={
            block.deleted === true ? texts.deleted : block.open === true ? openTitle : undefined
          }
          aria-label={agent === undefined ? texts.open : `${texts.open}: ${agent}`}
          aria-disabled={block.open === true ? undefined : 'true'}
          onClick={block.open === true ? open : undefined}
        >
          {texts.open}
        </button>
        <RowMeta>
          <span {...elementProps('chat.subagent-status', status)} class="oc-tool-status">
            <Codicon id="chat.subagent-status-icon" name={ICONS[status]} /> {statusText}
          </span>
          {(running || duration !== undefined) && (
            <span {...elementProps('chat.subagent-duration')} class="oc-tool-duration">
              {running && block.since !== undefined ? (
                <Elapsed since={block.since} seconds={seconds} />
              ) : (
                duration
              )}
            </span>
          )}
          {usage !== undefined && (
            <span
              {...elementProps('chat.subagent-usage')}
              class="oc-tool-duration"
              title={texts.usage}
            >
              {usage}
            </span>
          )}
          {stamp !== undefined && (
            <Stamp at={part.at} language={language} strings={strings} spoken={false} />
          )}
        </RowMeta>
      </div>
      {note !== undefined && (
        <p
          {...elementProps('chat.subagent-note', block.deleted === true ? 'deleted' : 'error')}
          class={
            block.deleted === true ? 'oc-note oc-tool-note' : 'oc-note oc-tool-note oc-failure-text'
          }
        >
          {note}
        </p>
      )}
      {part.permissionNote !== undefined && (
        <p
          {...elementProps('chat.permission-note', part.permissionNote)}
          class="oc-note oc-tool-note"
        >
          {strings.permissionNotes[part.permissionNote]}
        </p>
      )}
      {block.prompt !== undefined && (
        <>
          <Disclosure
            id="chat.subagent-prompt-toggle"
            open={promptOpen}
            block={promptKey}
            context={context}
          >
            {promptOpen ? texts.hidePrompt : texts.showPrompt}
          </Disclosure>
          {promptOpen && (
            <div
              {...elementProps('chat.subagent-details')}
              class="oc-tool-details"
              id={domId(promptKey)}
            >
              <p {...elementProps('chat.subagent-prompt-label')} class="oc-detail-label">
                {`${texts.prompt}:`}
              </p>
              {block.prompt === '' ? (
                <p {...elementProps('chat.subagent-prompt-empty')} class="oc-note oc-subagent-cut">
                  {texts.noPrompt}
                </p>
              ) : (
                <pre {...elementProps('chat.subagent-prompt')} class="oc-code">
                  {block.prompt}
                </pre>
              )}
              {block.promptMore !== undefined && block.promptMore > 0 && (
                <p {...elementProps('chat.subagent-prompt-more')} class="oc-note oc-subagent-cut">
                  {fmt.counted(texts.moreLines, block.promptMore, language)}
                </p>
              )}
            </div>
          )}
        </>
      )}
      {latest !== undefined && (
        <Result
          result={latest}
          keyOf={blockKey(messageID, 'result', `${part.id}/${latest.id}`)}
          context={context}
          texts={texts}
        />
      )}
      {earlier.length > 0 && (
        <>
          <Disclosure
            id="chat.subagent-earlier"
            open={earlierOpen}
            block={earlierKey}
            context={context}
          >
            {format(texts.earlier, String(earlier.length + (block.omitted ?? 0)))}
          </Disclosure>
          {earlierOpen && (
            <div
              {...elementProps('chat.subagent-earlier-list')}
              class="oc-subagent-earlier"
              id={domId(earlierKey)}
            >
              {block.omitted !== undefined && block.omitted > 0 && (
                <p {...elementProps('chat.subagent-omitted')} class="oc-note">
                  {fmt.counted(texts.omitted, block.omitted, language)}
                </p>
              )}
              {earlier.map((result) => (
                <Result
                  key={result.id}
                  result={result}
                  keyOf={blockKey(messageID, 'result', `${part.id}/${result.id}`)}
                  context={context}
                  texts={texts}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
