// The changed files under an answer (SPEC-CHG-02 per message, FR-CHG-01, -18; issue 228): "Changed
// files (n)" by the answer's footer, one row per file: its path (the folder cut in the middle, the
// name whole), what happened to it, the lines added and removed, and its review state. A text
// change opens into its diff (diff.tsx) like a tool call opens (`opencode.chat.toggleBlock`); a
// binary file, or one past `opencode.diff.maxTextSizeKB`, shows its kind and size and opens no
// diff. 50 rows first, then "Show all N" (`opencode.chat.showAll`); a turn with more files than a
// message holds points to the session's changes. Where OpenCode keeps no snapshots, one note
// stands in the block's place. Paths are untrusted text: shown with their hidden characters as
// escapes, never as markup. While a staged revert took the turn back (SPEC-CHG-07), the block is
// dimmed like its message ("reverted") and its heading says so. Each row has "Open diff" beside it
// (not in it: no button inside a button), the block's heading "Open all" (SPEC-CHG-04, issue 232):
// VS Code's diff editor and its multi-file diff editor, through the host
// (`opencode.review.openDiff`, `opencode.review.openAll`). Open diff is disabled (`aria-disabled`,
// with a tooltip that says why) for a binary change and one whose content before the change the
// host cannot rebuild (`noBefore`). Accept and Discard follow it once the turn has ended (SPEC-CHG-05,
// issue 233), through the host (`opencode.review.accept`, `opencode.review.discard`): Discard is
// disabled for a discarded change, one Revert must restore (binary, `noBefore`) and while the session
// or a subagent works.
import {
  type ChangesStrings,
  SHOWN_CHANGES,
  sourceKey,
  splitRange,
  type ViewChange,
  type ViewChangeSource,
  type ViewTurnChanges,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { blockKey, domId, panelBlock } from './blocks';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import * as fmt from './format';
import { DiffPanel } from './diff';
import { Visible, visibleText } from './permission';
import type { PartsContext } from './parts';
import { format } from './state';

/** The block shows this many rows until "Show all" (the host reads sizes for these only, issue 249). */
export { SHOWN_CHANGES };

/**
 * The change of a row and the turn of a block, by their element: what Open diff and Open all of
 * the Command Palette act on, the row or block that has the focus (app.tsx, issue 232).
 */
export const CHANGE_OF = new WeakMap<
  Element,
  { turn: string; path: string; task?: true; reverted?: true }
>();
export const TURN_OF = new WeakMap<Element, string>();

/**
 * The change a command names: `{turn, path}`, and for a task result's row (issue 235), whose turn
 * is the task's key (`rangeKey`), the task's last user turn as `to`; a task row with subagents
 * (issue 303, `task`) asks the host to act on every source of the task that changed the file. A
 * task row of a result shown reverted (issue 334, `reverted`): the host does nothing once Undo
 * revert brought the task back meanwhile.
 */
export function changeRef(
  turn: string,
  path: string,
  task?: boolean,
  reverted?: boolean,
): { turn: string; path: string; to?: string; task?: true; reverted?: true } {
  if (task !== true) return { ...splitRange(turn), path };
  return reverted === true
    ? { ...splitRange(turn), path, task: true, reverted: true }
    : { ...splitRange(turn), path, task: true };
}

/** Why Open diff of a change is disabled, if it is: a binary file, or no content before it. */
export function openDiffBlock(change: ViewChange): 'binary' | 'no-before' | undefined {
  if (change.binary === true) return 'binary';
  if (change.noBefore === true) return 'no-before';
  return undefined;
}

/**
 * Open diff (SPEC-CHG-04, FR-CHG-02): an icon button beside a change row, or a toolbar button with
 * its text in an open diff's bar (`bar`). Disabled, it keeps the focus and says why in its tooltip.
 */
export function OpenDiffButton({
  change,
  turn,
  context,
  bar = false,
}: {
  change: ViewChange;
  turn: string;
  context: PartsContext;
  bar?: boolean;
}) {
  const strings = context.strings.changes;
  if (!strings) return null;
  const blocked = openDiffBlock(change);
  const tip =
    blocked === 'binary'
      ? strings.binaryNoDiff
      : blocked === 'no-before'
        ? strings.noBefore
        : strings.openDiff;
  const run = () => {
    if (blocked !== undefined) return;
    context.command(WEBVIEW_ACTIONS.openDiff, {
      change: changeRef(turn, change.path, change.sources !== undefined),
    });
  };
  return bar ? (
    <button
      {...elementProps('chat.diff-open-diff', blocked === 'no-before' ? blocked : undefined)}
      class="oc-icon-button oc-diff-toggle"
      type="button"
      title={blocked === undefined ? undefined : tip}
      aria-disabled={blocked === undefined ? undefined : 'true'}
      onClick={run}
    >
      <Codicon id="chat.diff-open-diff-icon" name="diff-single" />
      {strings.openDiff}
    </button>
  ) : (
    <button
      {...elementProps('chat.change-open-diff', blocked)}
      class="oc-icon-button oc-change-open-diff"
      type="button"
      aria-label={strings.openDiff}
      title={tip}
      aria-disabled={blocked === undefined ? undefined : 'true'}
      onClick={run}
    >
      <Codicon id="chat.change-open-diff-icon" name="diff-single" />
    </button>
  );
}

/**
 * Why Discard of a change is disabled, if it is (SPEC-CHG-05): it is discarded; a binary change or
 * one without its content before the change (decision 10 of #16: Revert does it); the session or a
 * subagent works.
 */
export function discardBlock(
  change: ViewChange,
  busy: boolean,
): 'discarded' | 'use-revert' | 'busy' | undefined {
  if (change.state === 'discarded') return 'discarded';
  if (change.binary === true || change.noBefore === true) return 'use-revert';
  if (busy) return 'busy';
  return undefined;
}

/**
 * Accept and Discard of a change row (SPEC-CHG-05, FR-CHG-03, issue 233): icon buttons beside the
 * row, after Open diff, once the turn has ended and only where the host sent their texts. Accept is
 * disabled once accepted and gone once discarded; Discard disabled, with a tooltip that says why
 * (`discardBlock`). Disabled, they keep the focus.
 */
export function ReviewButtons({
  change,
  turn,
  running,
  context,
  reverted = false,
}: {
  change: ViewChange;
  turn: string;
  running: boolean;
  context: PartsContext;
  /** A row of a task result shown reverted (issue 334). */
  reverted?: boolean;
}) {
  const strings = context.strings.changes;
  if (!strings?.accept || !strings.discard || running) return null;
  const accepted = change.state === 'accepted';
  const blocked = discardBlock(change, context.treeBusy);
  const discardTip =
    blocked === 'discarded'
      ? strings.states.discarded
      : blocked === 'use-revert'
        ? (strings.useRevert ?? strings.discard)
        : blocked === 'busy'
          ? (strings.stopToDiscard ?? strings.discard)
          : strings.discard;
  // A task's row that changed again after the task (issue 286): Discard takes out only the task's
  // changes, and asks first where they no longer apply (review 1, M4); its tooltip says so.
  const taskOnly =
    blocked === undefined && change.changedAgain === true
      ? strings.task?.discardTaskOnly
      : undefined;
  const ref = changeRef(turn, change.path, change.sources !== undefined, reverted);
  return (
    <>
      {change.state !== 'discarded' && (
        <button
          {...elementProps('chat.change-accept', accepted ? 'accepted' : undefined)}
          class="oc-icon-button oc-change-action"
          type="button"
          aria-label={strings.accept}
          title={accepted ? strings.states.accepted : strings.accept}
          aria-disabled={accepted ? 'true' : undefined}
          onClick={() => {
            if (!accepted) context.command(WEBVIEW_ACTIONS.accept, { change: ref });
          }}
        >
          <Codicon id="chat.change-accept-icon" name="check" />
        </button>
      )}
      <button
        {...elementProps(
          'chat.change-discard',
          blocked ?? (taskOnly !== undefined ? 'task-only' : undefined),
        )}
        class="oc-icon-button oc-change-action"
        type="button"
        aria-label={strings.discard}
        title={taskOnly ?? discardTip}
        aria-disabled={blocked === undefined ? undefined : 'true'}
        onClick={() => {
          if (blocked === undefined) context.command(WEBVIEW_ACTIONS.discard, { change: ref });
        }}
      >
        <Codicon id="chat.change-discard-icon" name="discard" />
      </button>
    </>
  );
}

/**
 * A row opens into a diff: a text change. Not a binary file, one past the size limit or a deleted
 * one (FR-CHG-18): those show their kind and size instead.
 */
const hasDiff = (change: ViewChange): boolean =>
  change.binary !== true && change.tooLarge !== true && change.kind !== 'deleted';

/** The folder of a path with its last slash, and the file's name. */
export function splitPath(path: string): { folder: string; name: string } {
  const at = path.lastIndexOf('/');
  return at < 0
    ? { folder: '', name: path }
    : { folder: path.slice(0, at + 1), name: path.slice(at + 1) };
}

/** The pieces of a row after its path: kind, binary or too large, size, line counts, state. */
function rowPieces(change: ViewChange, strings: ChangesStrings, language: string) {
  const size =
    change.size !== undefined && !hasDiff(change)
      ? fmt.fileSize(change.size, strings, language)
      : undefined;
  const counts =
    change.binary === true ? undefined : { added: change.added, removed: change.removed };
  return {
    kind: strings.kinds[change.kind],
    note:
      change.binary === true
        ? strings.binary
        : change.tooLarge === true
          ? strings.tooLarge
          : undefined,
    size,
    counts,
    // A task's row whose path changed again after the task (issue 286), while it is open: Accept
    // anyway or Discard resolves it (review 1, M2; Discard's tooltip still says what it takes out).
    again:
      change.changedAgain === true && change.state === 'unreviewed'
        ? strings.task?.changedAgain
        : undefined,
    // Why a change of review mode "per change" waits (issue 359), while it is open.
    marks:
      change.state === 'unreviewed'
        ? (change.marks ?? []).map((mark) => ({ mark, text: strings.marks[mark] }))
        : [],
    state: strings.states[change.state],
  };
}

/** A row names at most this many sources, the rest counted (issue 303). */
export const SHOWN_SOURCES = 5;

/** A row opens at most this many sources' diffs; Open diff and the subagent's chat show the rest. */
export const SHOWN_SOURCE_DIFFS = 5;

/**
 * The name of a source of a task row (issue 303): "main session", the agent, "explore (deleted)",
 * "2 more subagents" (descendants that are no source of the task).
 */
export function sourceName(
  source: ViewChangeSource,
  strings: ChangesStrings,
  language: string,
): string {
  const task = strings.task;
  if (source.more !== undefined) {
    const count = fmt.exact(source.more, language);
    return task?.moreSubagents === undefined
      ? count
      : fmt.counted(task.moreSubagents, source.more, language, count);
  }
  if (source.child === undefined) return task?.mainSession ?? '';
  const name = visibleText(source.name ?? task?.subagent ?? source.child);
  return source.deleted === true && task?.subagentDeleted !== undefined
    ? format(task.subagentDeleted, name)
    : name;
}

/** "Changed by main session, explore" (issue 303): up to `SHOWN_SOURCES` names, then "+N". */
export function changedBy(
  sources: readonly ViewChangeSource[] | undefined,
  strings: ChangesStrings,
  language: string,
): string | undefined {
  const text = strings.task?.changedBy;
  if (sources === undefined || sources.length === 0 || text === undefined) return undefined;
  const names = sources
    .slice(0, SHOWN_SOURCES)
    .map((source) => sourceName(source, strings, language));
  const more = sources.length - SHOWN_SOURCES;
  return format(
    text,
    more > 0 ? `${names.join(', ')} +${fmt.exact(more, language)}` : names.join(', '),
  );
}

/** One changed file: the row of an answer's list and of the session's changes panel (issue 254). */
export function ChangeRow({
  change,
  turn,
  messageID,
  running,
  context,
  reverted = false,
}: {
  change: ViewChange;
  turn: string;
  messageID: string;
  running: boolean;
  context: PartsContext;
  /** A row of a task result shown reverted (issue 334): its actions say so. */
  reverted?: boolean;
}) {
  const strings = context.strings.changes;
  if (!strings) return null;
  const { language } = context;
  const block = blockKey(messageID, 'change', change.path);
  const opens = hasDiff(change) && context.askDiff !== undefined;
  const open = opens && (context.expanded.get(block) ?? false);
  const { folder, name } = splitPath(change.path);
  const pieces = rowPieces(change, strings, language);
  // A task row with subagents (issue 303): who changed the file, each with its own diff.
  const by = changedBy(change.sources, strings, language);
  const task = change.sources !== undefined;
  const print = `${change.kind}:${String(change.added)}:${String(change.removed)}`;
  const counts =
    pieces.counts === undefined
      ? undefined
      : fmt.counted(
          strings.lines,
          pieces.counts.added,
          language,
          fmt.exact(pieces.counts.added, language),
          fmt.exact(pieces.counts.removed, language),
        );
  // "src/a.ts, modified, 3 lines added, 1 removed, Not reviewed": the row as one name, in a visually
  // hidden text; what the row shows ("+3 −1") is hidden from screen readers. Not an `aria-label`: a
  // name that does not contain the visible text fails voice control (WCAG 2.5.3).
  const label = [
    visibleText(change.path),
    pieces.kind,
    pieces.note,
    pieces.size,
    counts,
    pieces.again,
    ...pieces.marks.map((one) => one.text),
    pieces.state,
    by,
  ]
    .filter((piece) => piece !== undefined)
    .join(', ');
  const spoken = (
    <span {...elementProps('chat.change-spoken')} class="oc-visually-hidden">
      {label}
    </span>
  );
  const content = (
    <>
      <span
        {...elementProps('chat.change-path')}
        class="oc-change-path"
        dir="ltr"
        title={visibleText(change.path)}
        aria-hidden="true"
      >
        {folder !== '' && (
          <span {...elementProps('chat.change-folder')} class="oc-change-folder">
            <Visible text={folder} />
          </span>
        )}
        <span {...elementProps('chat.change-name')} class="oc-change-name">
          <Visible text={name} />
        </span>
      </span>
      <span {...elementProps('chat.change-meta')} class="oc-change-meta" aria-hidden="true">
        <span {...elementProps('chat.change-kind', change.kind)} class="oc-change-kind">
          {pieces.kind}
        </span>
        {pieces.note !== undefined && (
          <span {...elementProps('chat.change-note')} class="oc-change-note">
            {pieces.note}
          </span>
        )}
        {pieces.size !== undefined && (
          <span {...elementProps('chat.change-size')} class="oc-change-size">
            {pieces.size}
          </span>
        )}
        {pieces.counts !== undefined && (
          <span {...elementProps('chat.change-lines')} class="oc-change-lines">
            <span {...elementProps('chat.change-added')}>
              {format(strings.added, fmt.exact(pieces.counts.added, language))}
            </span>{' '}
            <span {...elementProps('chat.change-removed')}>
              {format(strings.removed, fmt.exact(pieces.counts.removed, language))}
            </span>
          </span>
        )}
        {pieces.again !== undefined && (
          <span {...elementProps('chat.change-again')} class="oc-change-note">
            {pieces.again}
          </span>
        )}
        {pieces.marks.map((one) => (
          <span
            key={one.mark}
            {...elementProps('chat.change-mark', one.mark)}
            class="oc-change-note"
          >
            {one.text}
          </span>
        ))}
        <span {...elementProps('chat.change-state', change.state)} class="oc-change-state">
          {pieces.state}
        </span>
        {by !== undefined && (
          <span {...elementProps('chat.change-sources')} class="oc-change-note">
            {by}
          </span>
        )}
      </span>
    </>
  );
  const diffs = (change.sources ?? [])
    // Only sources with a diff of the file: not deleted, not "N more subagents", not one no diff of
    // which lists the file (review 1 of issue 303, N3).
    .filter(
      (source) => source.deleted !== true && source.more === undefined && source.noDiff !== true,
    )
    .slice(0, SHOWN_SOURCE_DIFFS);
  return (
    <li
      {...elementProps('chat.change', change.kind)}
      class="oc-change"
      data-block={block}
      ref={(element) => {
        if (element) {
          CHANGE_OF.set(
            element,
            !task
              ? { turn, path: change.path }
              : reverted
                ? { turn, path: change.path, task: true, reverted: true }
                : { turn, path: change.path, task: true },
          );
        }
      }}
    >
      <div {...elementProps('chat.change-line')} class="oc-change-line">
        {opens ? (
          <button
            {...elementProps('chat.change-toggle', open ? 'expanded' : undefined)}
            class="oc-disclosure oc-change-row"
            type="button"
            aria-expanded={open ? 'true' : 'false'}
            aria-controls={open ? domId(block) : undefined}
            data-block={block}
            onClick={() => context.command(WEBVIEW_ACTIONS.toggleBlock, { block })}
          >
            <Codicon id="chat.disclosure-icon" name={open ? 'chevron-down' : 'chevron-right'} />
            {spoken}
            <span {...elementProps('chat.change-shown')} class="oc-change-shown">
              {content}
            </span>
          </button>
        ) : (
          // No diff to open: the same row, read as its text, with room where the chevron would be.
          <div {...elementProps('chat.change-row')} class="oc-change-row oc-change-static">
            {spoken}
            <span {...elementProps('chat.change-shown')} class="oc-change-shown" aria-hidden="true">
              {content}
            </span>
          </div>
        )}
        <OpenDiffButton change={change} turn={turn} context={context} />
        <ReviewButtons
          change={change}
          turn={turn}
          running={running}
          context={context}
          reverted={reverted}
        />
      </div>
      {open && !task && (
        <DiffPanel
          turn={turn}
          path={change.path}
          print={print}
          block={block}
          context={context}
          actions={<OpenDiffButton change={change} turn={turn} context={context} bar />}
        />
      )}
      {open &&
        task &&
        // Each source's own diff (issue 303), the main session's first; Open diff in the first bar.
        diffs.map((source, index) => (
          <div
            key={source.child ?? ''}
            {...elementProps('chat.change-source', source.child === undefined ? 'main' : 'child')}
            class="oc-change-source"
          >
            <p {...elementProps('chat.change-source-name')} class="oc-note">
              {sourceName(source, strings, language)}
            </p>
            <DiffPanel
              turn={sourceKey(turn, source.child)}
              path={change.path}
              print={print}
              block={
                source.child === undefined
                  ? block
                  : blockKey(messageID, 'change-source', `${source.child}/${change.path}`)
              }
              context={context}
              actions={
                index === 0 ? (
                  <OpenDiffButton change={change} turn={turn} context={context} bar />
                ) : undefined
              }
            />
          </div>
        ))}
    </li>
  );
}

/** The block of a turn's changed files, under the last message of its answer. */
export function ChangesBlock({
  messageID,
  changes,
  context,
}: {
  messageID: string;
  changes: ViewTurnChanges;
  context: PartsContext;
}) {
  const strings = context.strings.changes;
  if (!strings) return null;
  const { language } = context;
  // A turn no diff names (a subagent's result, a reverted turn): no block (the host sends none).
  if (changes.state === 'unavailable') return null;
  // OpenCode keeps no snapshots here (F4): one note in the block's place.
  if (changes.state === 'snapshotsOff') {
    return (
      <p {...elementProps('chat.changes-note', 'snapshots-off')} class="oc-changes oc-note">
        {strings.snapshotsOff}
      </p>
    );
  }
  const heading = `oc-changes-${domId(messageID)}`;
  const total = changes.files.length + (changes.moreChanges ?? 0);
  const block = blockKey(messageID, 'changes', 0);
  const all = context.showAll.has(block);
  const shown = all ? changes.files : changes.files.slice(0, SHOWN_CHANGES);
  return (
    <section
      ref={(element) => {
        if (element) TURN_OF.set(element, changes.turn);
      }}
      {...elementProps(
        'chat.changes',
        changes.reverted === true
          ? 'reverted'
          : changes.state === 'loading'
            ? 'reading'
            : changes.state,
      )}
      class="oc-changes"
      aria-labelledby={heading}
    >
      <div {...elementProps('chat.changes-bar')} class="oc-changes-bar">
        <h3 {...elementProps('chat.changes-heading')} class="oc-changes-heading" id={heading}>
          {format(
            changes.reverted === true ? strings.headingReverted : strings.heading,
            fmt.exact(total, language),
          )}
        </h3>
        {changes.files.length > 0 && (
          // SPEC-CHG-04 (issue 232): the turn's files in VS Code's multi-file diff editor; no button
          // for a turn without a listed file.
          <button
            {...elementProps('chat.changes-open-all')}
            class="oc-icon-button oc-diff-toggle"
            type="button"
            onClick={() => context.command(WEBVIEW_ACTIONS.openAll, { turn: changes.turn })}
          >
            <Codicon id="chat.changes-open-all-icon" name="diff-multiple" />
            {strings.openAll}
          </button>
        )}
      </div>
      {changes.state === 'loading' && changes.files.length === 0 && (
        <p {...elementProps('chat.changes-note', 'reading')} class="oc-note" role="status">
          {strings.loading}
        </p>
      )}
      {changes.state === 'failed' && (
        <p {...elementProps('chat.changes-note', 'failed')} class="oc-note oc-failure-text">
          {strings.failed}
        </p>
      )}
      {shown.length > 0 && (
        <ul {...elementProps('chat.changes-list')} class="oc-changes-list">
          {shown.map((change) => (
            <ChangeRow
              key={change.path}
              change={change}
              turn={changes.turn}
              messageID={messageID}
              running={changes.running === true}
              context={context}
            />
          ))}
        </ul>
      )}
      {shown.length < changes.files.length && (
        <button
          {...elementProps('chat.changes-show-all')}
          class="oc-link-button"
          type="button"
          data-block={block}
          onClick={() => context.command(WEBVIEW_ACTIONS.showAll, { block })}
        >
          {format(strings.showAll, fmt.exact(changes.files.length, language))}
        </button>
      )}
      {changes.moreChanges !== undefined && changes.moreChanges > 0 && (
        <p {...elementProps('chat.changes-note', 'more')} class="oc-note">
          {fmt.counted(
            strings.more,
            changes.moreChanges,
            language,
            fmt.exact(changes.moreChanges, language),
          )}
          {strings.panel !== undefined && (
            // issue 254: the files past the first 1,000 are on the next page of the turn's group.
            <>
              {' '}
              <button
                {...elementProps('chat.changes-panel-link')}
                class="oc-link-button"
                type="button"
                onClick={() =>
                  context.command(WEBVIEW_ACTIONS.showChanges, {
                    block: panelBlock(changes.turn, 1),
                  })
                }
              >
                {strings.panel.showInPanel}
              </button>
            </>
          )}
        </p>
      )}
    </section>
  );
}
