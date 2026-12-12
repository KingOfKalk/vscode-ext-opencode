// The diff of one changed file under an answer (SPEC-CHG-03, FR-CHG-08, -09; issue 228): the git patch
// the host sent (`diff`, cut at 5,000 lines or 1 MiB), as lines with the numbers of both sides, a
// +/− glyph and the change's colours of VS Code's diff editor. A screen reader hears "added line
// 12" and the text. The bar above it holds a toolbar button, an icon and its text, that switches
// between the compact diff and the whole file (`opencode.review.toggleWhole`, FR-UI-01; issue 264),
// and Open diff (issue 232), the change in VS Code's diff editor. A diff in the row of an `edit` or
// `patch` call (issue 234) is the same box without the bar: it has no whole-file view, and it is no
// change of the review list that Open diff could open. The patch is the file's content: untrusted
// text, its hidden characters shown as escapes (issue 138), never markup.
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import {
  type ChangesStrings,
  type DiffView,
  type HeldFileRef,
  type ToolDiffCall,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { domId } from './blocks';
import { Codicon } from './codicon';
import { type ElementState, elementProps } from './elements';
import * as fmt from './format';
import { Visible, visibleText } from './permission';
import type { PartsContext } from './parts';
import { type DiffAnswer, diffKey, format } from './state';

/** A line of a patch as the diff shows it. */
export interface DiffLine {
  kind: 'added' | 'removed' | 'context' | 'hunk' | 'noNewline';
  text: string;
  /** Its number in the file before the change (removed and context lines). */
  old?: number;
  /** Its number in the file after the change (added and context lines). */
  new?: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * The lines of a unified diff, leniently: the file headers before the first hunk are left out; a
 * hunk's lines are counted by its header, so a removed line that reads `--- x` stays a line. A
 * patch cut by the host ends in the middle of a hunk: what is there is shown.
 */
export function diffLines(patch: string): DiffLine[] {
  const lines: DiffLine[] = [];
  const raw = patch.split('\n');
  // A patch ends with a line break: it starts no line.
  if (raw.at(-1) === '') raw.pop();
  let old = 0;
  let next = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of raw) {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    const hunk = HUNK.exec(text);
    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[3]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      lines.push({ kind: 'hunk', text });
      continue;
    }
    // `\ No newline at end of file` follows the line it is about, inside or right after a hunk.
    if (text.startsWith('\\')) {
      if (lines.length > 0) lines.push({ kind: 'noNewline', text });
      continue;
    }
    if (oldLeft <= 0 && newLeft <= 0) continue;
    const sign = text.charAt(0);
    if (sign === '+' && newLeft > 0) {
      lines.push({ kind: 'added', text: text.slice(1), new: next++ });
      newLeft--;
    } else if (sign === '-' && oldLeft > 0) {
      lines.push({ kind: 'removed', text: text.slice(1), old: old++ });
      oldLeft--;
    } else {
      // A context line; an empty one may have lost its space.
      lines.push({
        kind: 'context',
        text: text.slice(sign === ' ' ? 1 : 0),
        old: old++,
        new: next++,
      });
      oldLeft--;
      newLeft--;
    }
  }
  return lines;
}

/** The whole file shows this many lines above its first change (issue 270). */
const CONTEXT_ABOVE = 3;

const GLYPHS: Record<'added' | 'removed' | 'context', string> = {
  added: '+',
  removed: '−',
  context: '',
};

/** What a screen reader hears before a line's text: "added line 12", "removed line 9", "line 4". */
function spoken(line: DiffLine, strings: ChangesStrings): string {
  switch (line.kind) {
    case 'added':
      return format(strings.addedLine, String(line.new ?? ''));
    case 'removed':
      return format(strings.removedLine, String(line.old ?? ''));
    default:
      return format(strings.contextLine, String(line.new ?? line.old ?? ''));
  }
}

function LineView({ line, strings }: { line: DiffLine; strings: ChangesStrings }) {
  if (line.kind === 'hunk') {
    return (
      <div {...elementProps('chat.diff-line', 'hunk')} class="oc-diff-line oc-diff-marker">
        <span {...elementProps('chat.diff-hunk-text')} class="oc-diff-marker-text" dir="ltr">
          <Visible text={line.text} />
        </span>
      </div>
    );
  }
  if (line.kind === 'noNewline') {
    return (
      <div {...elementProps('chat.diff-line', 'no-newline')} class="oc-diff-line oc-diff-marker">
        <span {...elementProps('chat.diff-hunk-text')} class="oc-diff-marker-text">
          {strings.noNewline}
        </span>
      </div>
    );
  }
  // A `span`, not `ins`/`del`: a screen reader would say "insertion" before "added line 12" (issue 249).
  return (
    <div {...elementProps('chat.diff-line', line.kind)} class="oc-diff-line">
      <span {...elementProps('chat.diff-number')} class="oc-diff-number" aria-hidden="true">
        {line.old ?? ''}
      </span>
      <span {...elementProps('chat.diff-number')} class="oc-diff-number" aria-hidden="true">
        {line.new ?? ''}
      </span>
      <span {...elementProps('chat.diff-glyph')} class="oc-diff-glyph" aria-hidden="true">
        {GLYPHS[line.kind]}
      </span>
      <span {...elementProps('chat.diff-text')} class="oc-diff-text" dir="ltr">
        <span {...elementProps('chat.diff-spoken')} class="oc-visually-hidden">
          {`${spoken(line, strings)}: `}
        </span>
        <Visible text={line.text} />
      </span>
    </div>
  );
}

/**
 * The diff of an open change row: asked for when it shows and when the change changed (`print`),
 * dropped when it goes. The answer of the query before stays until the new one comes.
 */
export function DiffPanel({
  turn,
  path,
  print,
  block,
  context,
  call,
  held,
  shown,
  actions,
}: {
  turn: string;
  path: string;
  /** The change as the row shows it (kind and counts): another asks again. */
  print: string;
  /** The row's key: `toggleWhole` names it. */
  block: string;
  context: PartsContext;
  /**
   * The diff is of a file of an `edit` or `patch` call (issue 234), asked for by `call`; `turn` and
   * `path` only key the answer. It has no whole-file view, so no toggle.
   */
  call?: ToolDiffCall;
  /** The diff is of file `index` of a held edit (issue 358), asked for by its request; no toggle. */
  held?: HeldFileRef;
  /** The path as the box names it for a screen reader, if it is not `path`. */
  shown?: string;
  /** More buttons of the bar after Whole file: Open diff (issue 232). */
  actions?: ComponentChildren;
}) {
  const strings = context.strings.changes;
  const whole = call === undefined && held === undefined && context.whole?.has(block) === true;
  const view: DiffView = whole ? 'whole' : 'compact';
  const { askDiff, showDiff, dropDiff } = context;
  // Shown while the panel shows this view: its entry is not evicted meanwhile (issue 249).
  useEffect(() => {
    showDiff?.(turn, path, view);
    return () => dropDiff?.(turn, path, view);
  }, [turn, path, view]);
  // Asked once per change and view; not again when only the context changed (that would loop).
  useEffect(() => askDiff?.(turn, path, view, print, call, held), [turn, path, view, print]);
  const fresh = context.diffs?.get(diffKey(turn, path, view))?.answer;
  // The lines of the other view stay until this view's answer comes (issue 270): no "Loading" step
  // in between, so the box does not collapse and grow again under the button just pressed.
  const kept = useRef<DiffAnswer | undefined>(undefined);
  if (fresh !== undefined) kept.current = fresh;
  const answer = fresh ?? kept.current;
  const lines = useMemo(
    () => (answer?.patch === undefined ? [] : diffLines(answer.patch)),
    [answer?.patch],
  );
  const box = useRef<HTMLDivElement>(null);
  // The whole file comes with its first change in view (issue 270), else the box starts at its top.
  // Only the box scrolls (`scrollTop`, never `scrollIntoView`, which moves the history as well).
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const first =
      answer?.view === 'whole'
        ? lines.findIndex((line) => line.kind === 'added' || line.kind === 'removed')
        : -1;
    // Three lines above the first change; a change in the first lines leaves the box at its top.
    const above = element.children[first - CONTEXT_ABOVE];
    element.scrollTop =
      first - CONTEXT_ABOVE > 0 && above instanceof HTMLElement
        ? above.offsetTop - parseFloat(getComputedStyle(element).paddingTop)
        : 0;
  }, [lines, answer?.view]);
  if (!strings) return null;
  const state: ElementState<'chat.diff'> =
    fresh === undefined
      ? 'reading'
      : fresh.reason === 'tooLarge'
        ? 'too-large'
        : (fresh.reason ?? fresh.view);
  const name = format(strings.diff, visibleText(shown ?? path));
  return (
    <div {...elementProps('chat.diff', state)} class="oc-diff" id={domId(block)}>
      {call === undefined && held === undefined && (
        <div {...elementProps('chat.diff-bar')} class="oc-diff-bar">
          <button
            {...elementProps('chat.diff-whole-toggle')}
            class="oc-icon-button oc-diff-toggle"
            type="button"
            data-block={block}
            onClick={() => context.command(WEBVIEW_ACTIONS.toggleWhole, { block })}
          >
            <Codicon id="chat.diff-toggle-icon" name={whole ? 'fold' : 'unfold'} />
            {whole ? strings.compact : strings.wholeFile}
          </button>
          {actions}
        </div>
      )}
      {answer === undefined ? (
        <p {...elementProps('chat.diff-note')} class="oc-diff-note" role="status">
          {strings.diffLoading}
        </p>
      ) : (
        <>
          {answer.reason !== undefined && (
            <p {...elementProps('chat.diff-note')} class="oc-diff-note">
              {strings.reasons[answer.reason]}
            </p>
          )}
          {lines.length > 0 && (
            // Scrolls on its own, so it takes the focus for the arrow keys (axe: scrollable region).
            <div
              {...elementProps('chat.diff-lines')}
              ref={box}
              class="oc-diff-lines"
              tabIndex={0}
              role="group"
              aria-label={name}
            >
              {lines.map((line, index) => (
                <LineView key={index} line={line} strings={strings} />
              ))}
            </div>
          )}
          {answer.moreLines !== undefined && (
            <p {...elementProps('chat.diff-note')} class="oc-diff-note">
              {fmt.counted(
                strings.moreLines,
                answer.moreLines,
                context.language,
                fmt.exact(answer.moreLines, context.language),
              )}
            </p>
          )}
          {answer.cutLine === true && (
            <p {...elementProps('chat.diff-note')} class="oc-diff-note">
              {strings.cutLine}
            </p>
          )}
        </>
      )}
    </div>
  );
}
