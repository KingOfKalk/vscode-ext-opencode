// The clock times, the status row of an answer and the usage indicator (SPEC-CHAT-14, SPEC-CHAT-15,
// FR-CHAT-23). Each shows only where the host sent its data and its strings (`ChatStrings.metrics`):
// an older host shows none. The numbers are written with `Intl` in the display language
// (format.ts); the words come from the host.
//
// One format for the right end of every row (issue 203): status icon · duration · (ⓘ) · time, the time
// always last, so all times end on one edge. A part of it that is not known is left out.
import { Fragment, type ComponentChildren, toChildArray } from 'preact';
import type { ChatStrings, MetricsStrings, ViewUsage, ViewUsagePart } from '../chat/protocol';
import { totalTokens, type TurnMetrics } from '../chat/metrics';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import * as fmt from './format';
import { format } from './state';

/**
 * The clock time of a step: "09:41", its full date and time with seconds on hover, and read as "at
 * 09:41". A time that is none (not sent, or out of range) shows nothing.
 *
 * The visible time is `aria-hidden`; a visually hidden text says it ("at 09:41", with the date for
 * another day). It is not an `aria-label` of the `time`: browse mode of NVDA and JAWS often skips
 * the label of an element that is not interactive, and the date would be lost. The hidden text has
 * `user-select: none` (metrics.css), so copying the page copies what is visible (issue 203).
 */
export function Stamp({
  at,
  language,
  strings,
  spoken = true,
}: {
  at: number | undefined;
  language: string;
  strings: ChatStrings;
  /** Without the hidden "at 09:41": the name of the button that holds the time says it already. */
  spoken?: boolean;
}) {
  const metrics = strings.metrics;
  if (!metrics || at === undefined) return null;
  const text = fmt.clock(at, language);
  if (text === '') return null;
  // A time that is not today is read with its date, "on Dec 5, 2026 at 09:41"; it shows "09:41".
  const spokenText = [stampDate(at, language, strings), format(metrics.at, text)]
    .filter((piece) => piece !== undefined)
    .join(' ');
  return (
    <time {...elementProps('chat.time')} class="oc-time" dateTime={fmt.isoTime(at)}>
      {/* The hover text is on the text, not on `time`: axe takes a `time` without a name from its title, which is not the visible text of the button that holds it (Label in Name). */}
      <span
        {...elementProps('chat.time-text')}
        aria-hidden="true"
        title={fmt.fullTime(at, language)}
      >
        {text}
      </span>
      {spoken && (
        <span {...elementProps('chat.time-spoken')} class="oc-visually-hidden oc-time-spoken">
          {spokenText}
        </span>
      )}
    </time>
  );
}

/**
 * The clock time as it is written, "09:41 AM", for the name of a button that holds it: the name has
 * to contain the visible text as it is (WCAG 2.5.3 Label in Name), so it has no "at" before it.
 */
export function stampText(
  at: number | undefined,
  language: string,
  strings: ChatStrings,
): string | undefined {
  const metrics = strings.metrics;
  if (!metrics || at === undefined) return undefined;
  const text = fmt.clock(at, language);
  return text === '' ? undefined : text;
}

/**
 * The date a screen reader reads with a time that is not today, "on Dec 5, 2026"; none for a time
 * of today or without a date. The visible text stays the clock time.
 */
export function stampDate(
  at: number | undefined,
  language: string,
  strings: ChatStrings,
): string | undefined {
  const metrics = strings.metrics;
  if (!metrics || at === undefined) return undefined;
  const day = fmt.date(at, language);
  return day === '' || fmt.sameDay(at, Date.now()) ? undefined : format(metrics.on, day);
}

/**
 * The end of a row (issue 203): its pieces, right-aligned, with a "·" between them. `null` and
 * `false` are no piece, so a part that is not known leaves no stray separator; nothing at all
 * renders nothing. The "·" is drawn by the style sheet (metrics.css) with an empty alternative
 * text, not written as text: axe cannot decide the contrast of a one-character text, a screen
 * reader would read it, and copying the row copies the words only.
 */
export function RowMeta({
  children,
  hidden = false,
}: {
  children: ComponentChildren;
  /** Not read by a screen reader: the name of the button beside it says it already (issue 275). */
  hidden?: boolean;
}) {
  const pieces = toChildArray(children);
  if (pieces.length === 0) return null;
  return (
    <span
      {...elementProps('chat.row-meta')}
      class="oc-row-meta"
      aria-hidden={hidden ? 'true' : undefined}
    >
      {pieces.map((piece, index) => (
        <Fragment key={index}>
          {index > 0 && ' '}
          {piece}
        </Fragment>
      ))}
    </span>
  );
}

/**
 * The models of an answer as the details read them: the IDs, comma separated. An ID that two or
 * more of the models share (the same model of two providers, issue 191) reads `id (providerID)`, only
 * those, so the usual answer of one provider reads as the ID alone.
 */
function modelNames(models: TurnMetrics['models']): string {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return models
    .map((model) =>
      (counts.get(model.id) ?? 0) > 1 && model.provider
        ? `${model.id} (${model.provider})`
        : model.id,
    )
    .join(', ');
}

/** The text of the details' labels and values, from the same figures. */
function detailRows(
  metrics: TurnMetrics,
  text: MetricsStrings,
  seconds: string,
  language: string,
): { id: 'models' | 'tokens' | 'cost' | 'time'; label: string; value: string }[] {
  const duration = (ms: number) => fmt.duration(ms, seconds, text, language);
  const rows: { id: 'models' | 'tokens' | 'cost' | 'time'; label: string; value: string }[] = [];
  if (metrics.models.length > 0) {
    rows.push({
      id: 'models',
      label: metrics.models.length === 1 ? text.model : text.models,
      value: modelNames(metrics.models),
    });
  }
  if (metrics.tokens) {
    const tokens = metrics.tokens;
    const count = (value: number) => fmt.exact(value, language);
    rows.push(
      { id: 'tokens', label: text.input, value: count(tokens.input) },
      { id: 'tokens', label: text.output, value: count(tokens.output) },
      { id: 'tokens', label: text.reasoning, value: count(tokens.reasoning) },
      { id: 'tokens', label: text.cacheRead, value: count(tokens.cacheRead) },
      { id: 'tokens', label: text.cacheWrite, value: count(tokens.cacheWrite) },
    );
  }
  // The cost only when above 0 (`turnMetrics` leaves it out otherwise).
  if (metrics.cost !== undefined) {
    rows.push({ id: 'cost', label: text.cost, value: fmt.cost(metrics.cost, language) });
  }
  if (metrics.firstOutput !== undefined) {
    rows.push({ id: 'time', label: text.firstOutput, value: duration(metrics.firstOutput) });
  }
  if (metrics.total !== undefined) {
    rows.push({ id: 'time', label: text.totalTime, value: duration(metrics.total) });
  }
  return rows;
}

/** How an answer ended, for its status row: the icon and the word, as a tool row says it. */
export interface AnswerStatus {
  icon: string;
  text: string;
  state: 'done' | 'failed' | 'cancelled' | 'interrupted';
}

/**
 * The status row at the end of an answer (SPEC-CHAT-15, issue 203): "✓ Done · 1 min 7 s · ⓘ · 05:58 PM",
 * right-aligned, the time last. ⓘ is a button that opens the metrics (the models, the tokens by
 * kind, the cost when above 0, the two times, the steps) as a panel under the row; opening is a
 * command of its own (`toggleBlock`, FR-UI-01), as for every block. It shows only for an answer
 * that is done: none while the answer is written, so there is no ⓘ either.
 */
export function AnswerFooter({
  metrics,
  status,
  strings,
  language,
  open,
  block,
  detailsID,
  toggle,
}: {
  metrics: TurnMetrics;
  status: AnswerStatus;
  strings: ChatStrings;
  language: string;
  open: boolean;
  block: string;
  detailsID: string;
  toggle: () => void;
}) {
  const text = strings.metrics;
  if (!text) return null;
  const rows = detailRows(metrics, text, strings.seconds, language);
  const steps = fmt.counted(
    text.steps,
    metrics.steps,
    language,
    fmt.exact(metrics.steps, language),
  );
  const stamp = stampText(metrics.endedAt, language, strings) !== undefined;
  return (
    <div {...elementProps('chat.metrics')} class="oc-metrics">
      <div {...elementProps('chat.answer-status', status.state)} class="oc-answer-status">
        <RowMeta>
          <span {...elementProps('chat.answer-status-text')} class="oc-answer-status-text">
            <Codicon id="chat.answer-status-icon" name={status.icon} /> {status.text}
          </span>
          {metrics.total !== undefined && (
            <span {...elementProps('chat.step-duration')} class="oc-duration">
              {fmt.duration(metrics.total, strings.seconds, text, language)}
            </span>
          )}
          <button
            {...elementProps('chat.metrics-toggle', open ? 'expanded' : undefined)}
            class="oc-icon-button oc-metrics-toggle"
            type="button"
            aria-label={text.footer}
            aria-expanded={open ? 'true' : 'false'}
            aria-controls={open ? detailsID : undefined}
            data-block={block}
            onClick={toggle}
          >
            <Codicon id="chat.metrics-icon" name="info" />
          </button>
          {stamp && <Stamp at={metrics.endedAt} language={language} strings={strings} />}
        </RowMeta>
      </div>
      {open && (
        <div {...elementProps('chat.metrics-details')} class="oc-metrics-details" id={detailsID}>
          <dl {...elementProps('chat.metrics-list')} class="oc-metrics-list">
            {rows.map((row) => (
              <div
                {...elementProps('chat.metrics-row')}
                class="oc-metrics-row"
                key={`${row.id}-${row.label}`}
              >
                <dt {...elementProps('chat.metrics-label')}>{row.label}</dt>
                <dd {...elementProps('chat.metrics-value')}>{row.value}</dd>
              </div>
            ))}
          </dl>
          <p {...elementProps('chat.metrics-steps')} class="oc-metrics-steps">
            {steps}
          </p>
        </div>
      )}
    </div>
  );
}

/** `{0}` of a template cut into what comes before and after it; none if it has no `{0}`. */
const around = (template: string): [string, string] | undefined => {
  const at = template.indexOf('{0}');
  return at < 0 ? undefined : [template.slice(0, at), template.slice(at + 3)];
};

/**
 * What the session used (SPEC-CHAT-14), in the input toolbar before Send: "12.6k tokens · $0.0116 ·
 * context 34 %". The tokens and the cost are the total of the session and its subagents (issue 302);
 * the context fill is the session's own (decision 6 of v0.6.0). A narrow toolbar keeps the context
 * fill only, "34 %", or the tokens while the limit of the model is unknown (`oc-usage-extra`). The hover and a visually hidden text give every token kind and the figures in
 * full; the group has no `aria-describedby` for it, so a screen reader reads them once.
 */
export function UsageIndicator({
  usage,
  strings,
  language,
}: {
  usage: ViewUsage;
  strings: ChatStrings;
  language: string;
}) {
  const text = strings.metrics;
  if (!text) return null;
  const total = totalTokens(usage.tokens);
  const limit = usage.context?.limit;
  const fill =
    usage.context && limit !== undefined
      ? fmt.percent(usage.context.used, limit, text, language)
      : undefined;
  const extra = 'oc-usage-extra';
  const tokensText = fmt.counted(text.tokens, total, language, fmt.tokens(total, language));
  const costText = fmt.cost(usage.cost, language);
  // The words of "context {0}" go with the narrow layout; the figure stays.
  const frame = around(text.context);
  // With subagents the figures above are the tree total, split below into the session's own part
  // and the subagents' (issue 302); without them (or from a host that sends no split) it is the
  // session's, under its heading.
  const split = text.subagents === undefined ? undefined : usage.split;
  const detail = [
    ...(split ? [] : [text.thisSession]),
    `${text.input}: ${fmt.exact(usage.tokens.input, language)}`,
    `${text.output}: ${fmt.exact(usage.tokens.output, language)}`,
    `${text.reasoning}: ${fmt.exact(usage.tokens.reasoning, language)}`,
    `${text.cacheRead}: ${fmt.exact(usage.tokens.cacheRead, language)}`,
    `${text.cacheWrite}: ${fmt.exact(usage.tokens.cacheWrite, language)}`,
    `${text.cost}: ${costText}`,
  ];
  if (split && text.subagents !== undefined) {
    const part = (part: ViewUsagePart) => {
      const sum = totalTokens(part.tokens);
      return `${fmt.counted(text.tokens, sum, language, fmt.exact(sum, language))} · ${fmt.cost(part.cost, language)}`;
    };
    detail.push(
      `${text.thisSession}: ${part(split.own)}`,
      `${format(text.subagents, fmt.exact(split.subagents.count, language))}: ${part(split.subagents)}`,
    );
  }
  if (usage.context) {
    const used = fmt.exact(usage.context.used, language);
    detail.push(
      limit === undefined
        ? `${text.contextUnknown} (${fmt.counted(text.tokens, usage.context.used, language, used)})`
        : format(text.context, format(text.contextOf, used, fmt.exact(limit, language))),
    );
  }
  return (
    <span
      {...elementProps('chat.usage')}
      class="oc-usage"
      role="group"
      aria-label={text.usage}
      title={detail.join('\n')}
    >
      <span {...elementProps('chat.usage-tokens')} class={fill === undefined ? undefined : extra}>
        {tokensText}
      </span>
      {/* The cost only above 0 (issue 202); the tooltip and the hidden detail keep "Cost: $0.00". */}
      {usage.cost > 0 && (
        <>
          <span {...elementProps('chat.usage-separator')} class={extra} aria-hidden="true">
            {' · '}
          </span>
          <span {...elementProps('chat.usage-cost')} class={extra}>
            {costText}
          </span>
        </>
      )}
      {usage.context && (
        <>
          <span {...elementProps('chat.usage-separator')} class={extra} aria-hidden="true">
            {' · '}
          </span>
          {fill === undefined ? (
            <span {...elementProps('chat.usage-context')} class={extra}>
              {text.contextUnknown}
            </span>
          ) : (
            <span {...elementProps('chat.usage-context')}>
              {frame ? (
                <>
                  <span {...elementProps('chat.usage-context-label')} class={extra}>
                    {frame[0]}
                  </span>
                  <span {...elementProps('chat.usage-context-value')}>{fill}</span>
                  <span {...elementProps('chat.usage-context-label')} class={extra}>
                    {frame[1]}
                  </span>
                </>
              ) : (
                format(text.context, fill)
              )}
            </span>
          )}
        </>
      )}
      <span {...elementProps('chat.usage-detail')} class="oc-visually-hidden">
        {detail.join(', ')}
      </span>
    </span>
  );
}
