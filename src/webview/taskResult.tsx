// The task result (SPEC-CHG-10, FR-CHG-10, -11, -16; issue 235): what a whole task changed, under
// its last answer, in place of that answer's own list of changed files. "Task result: N files
// changed, M to review" heads it; Accept all, Discard all and Open all sit in its bar; one row per
// file of the task's combined set (the rows of changes.tsx, keyed by the task: `rangeKey`), each
// with Open diff, Accept and Discard. Files a root turn started by a subagent's result changed and
// no diff lists get a row of their own: Open file and Accept only, Discard disabled with a note
// (Revert does it). A task a staged revert took back is dimmed and offers no review, except on the
// rows its subagents changed (issue 322: the revert does not take those back). A task that
// changed no file says so. A row whose path changed again after the task (issue 286) is marked,
// its Discard says it takes out only the task's changes, and a note counts them. A task whose
// subagents changed files (issue 303) takes their changes in: the heading adds "M by subagents",
// one line per subagent names its files with Open (its chat), and each row names who changed it;
// its actions act on every source's change (the host looks them up).
import {
  type TaskResultStrings,
  rangeKey,
  SHOWN_CHANGES,
  type ViewChangeSource,
  type ViewTaskResult,
  type ViewTaskSubagent,
  type ViewUnlistedChange,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { blockKey, domId } from './blocks';
import { ChangeRow, changedBy, splitPath, TURN_OF } from './changes';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import * as fmt from './format';
import { Visible, visibleText } from './permission';
import type { PartsContext } from './parts';
import { format } from './state';

/**
 * The task of a task result, by its element: what Accept all and Discard all of the Command
 * Palette act on, the task result that has the focus (app.tsx).
 */
export const TASK_OF = new WeakMap<Element, { turn: string; to?: string; reverted?: true }>();

/** The task's command arguments: its first user turn, and its last if it differs. */
const taskArgs = (task: ViewTaskResult): { turn: string; to?: string } =>
  task.to === undefined ? { turn: task.from } : { turn: task.from, to: task.to };

/**
 * The arguments of Accept all and Discard all: the task's, and `reverted` for a result shown
 * reverted (issue 334): the host does nothing once Undo revert brought the task back meanwhile.
 */
const barArgs = (task: ViewTaskResult): { turn: string; to?: string; reverted?: true } =>
  task.reverted === true ? { ...taskArgs(task), reverted: true } : taskArgs(task);

/**
 * Whether a row names a subagent's change apart from the main session's (issue 322): a subagent's
 * own; a deleted one's or "N more" (states under the main session) only where the main session did
 * not change the file too, as they share its state, which the revert took back (review 1, M2). Not
 * a subagent whose change the revert took out of the file (issue 332, `restored`).
 */
const bySubagent = (sources: readonly ViewChangeSource[] | undefined): boolean => {
  if (!sources) return false;
  const main = sources.some((source) => source.child === undefined && source.more === undefined);
  return sources.some(
    (source) =>
      (source.child !== undefined && source.deleted !== true && source.restored !== true) ||
      (!main && (source.deleted === true || source.more !== undefined)),
  );
};

/**
 * Whether a row offers review (issue 322): not in a reverted task, except a row a subagent changed
 * where the host keeps those reviewable (the revert of the root does not take them back).
 */
export const rowReviews = (
  task: ViewTaskResult,
  sources: readonly ViewChangeSource[] | undefined,
): boolean => task.reverted !== true || (task.reviewSubagents === true && bySubagent(sources));

/** A file of the task that no diff lists: its path, its state, Open file and Accept. */
function UnlistedRow({
  row,
  task,
  context,
  strings,
}: {
  row: ViewUnlistedChange;
  task: ViewTaskResult;
  context: PartsContext;
  strings: TaskResultStrings;
}) {
  const changes = context.strings.changes;
  if (!changes) return null;
  const { folder, name } = splitPath(row.path);
  const state = changes.states[row.state];
  const reviews = rowReviews(task, row.sources) && changes.accept !== undefined;
  const accepted = row.state === 'accepted';
  const change =
    row.sources === undefined
      ? { ...taskArgs(task), path: row.path }
      : task.reverted === true
        ? { ...taskArgs(task), path: row.path, task: true as const, reverted: true as const }
        : { ...taskArgs(task), path: row.path, task: true as const };
  const by = changedBy(row.sources, changes, context.language);
  return (
    <li {...elementProps('chat.task-unlisted')} class="oc-change">
      <div {...elementProps('chat.change-line')} class="oc-change-line">
        <div {...elementProps('chat.change-row')} class="oc-change-row oc-change-static">
          <span {...elementProps('chat.change-spoken')} class="oc-visually-hidden">
            {[visibleText(row.path), state, by].filter((piece) => piece !== undefined).join(', ')}
          </span>
          <span {...elementProps('chat.change-shown')} class="oc-change-shown" aria-hidden="true">
            <span
              {...elementProps('chat.change-path')}
              class="oc-change-path"
              dir="ltr"
              title={visibleText(row.path)}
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
            <span {...elementProps('chat.change-meta')} class="oc-change-meta">
              <span {...elementProps('chat.change-state', row.state)} class="oc-change-state">
                {state}
              </span>
              {by !== undefined && (
                <span {...elementProps('chat.change-sources')} class="oc-change-note">
                  {by}
                </span>
              )}
            </span>
          </span>
        </div>
        <button
          {...elementProps('chat.task-open-file')}
          class="oc-icon-button oc-change-open-diff"
          type="button"
          aria-label={strings.openFile}
          title={strings.openFile}
          onClick={() => context.command(WEBVIEW_ACTIONS.openFile, { change })}
        >
          <Codicon id="chat.task-open-file-icon" name="go-to-file" />
        </button>
        {reviews && row.state !== 'discarded' && (
          <button
            {...elementProps('chat.change-accept', accepted ? 'accepted' : undefined)}
            class="oc-icon-button oc-change-action"
            type="button"
            aria-label={changes.accept}
            title={accepted ? changes.states.accepted : changes.accept}
            aria-disabled={accepted ? 'true' : undefined}
            onClick={() => {
              if (!accepted) context.command(WEBVIEW_ACTIONS.accept, { change });
            }}
          >
            <Codicon id="chat.change-accept-icon" name="check" />
          </button>
        )}
        {reviews && changes.discard !== undefined && (
          // Not offered here (decision 10 of #16): the file changed after a subagent's result, no
          // diff holds its content before. Disabled, it keeps the focus and says why.
          <button
            {...elementProps('chat.change-discard', 'use-revert')}
            class="oc-icon-button oc-change-action"
            type="button"
            aria-label={changes.discard}
            title={changes.useRevert ?? changes.discard}
            aria-disabled="true"
          >
            <Codicon id="chat.change-discard-icon" name="discard" />
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * A subagent of the task (issue 303): "explore: 3 files" and Open, its chat editor through the host
 * (`opencode.review.openSubagent`), which checks it is a source of the task. A deleted one has no
 * Open.
 */
function SubagentLine({
  subagent,
  task,
  context,
  strings,
}: {
  subagent: ViewTaskSubagent;
  task: ViewTaskResult;
  context: PartsContext;
  strings: TaskResultStrings;
}) {
  const { language } = context;
  const plain = visibleText(subagent.name ?? strings.subagent ?? '');
  const name =
    subagent.deleted === true && strings.subagentDeleted !== undefined
      ? format(strings.subagentDeleted, plain)
      : plain;
  const files = strings.subagentFiles;
  if (!files) return null;
  return (
    <li
      {...elementProps('chat.task-subagent', subagent.deleted === true ? 'deleted' : undefined)}
      class="oc-task-subagent"
    >
      <span {...elementProps('chat.task-subagent-files')}>
        {fmt.counted(files, subagent.files, language, name, fmt.exact(subagent.files, language))}
      </span>
      {subagent.deleted !== true && strings.openSubagent !== undefined && (
        <button
          {...elementProps('chat.task-subagent-open')}
          class="oc-link-button"
          type="button"
          aria-label={
            strings.openSubagentLabel === undefined
              ? undefined
              : format(strings.openSubagentLabel, name)
          }
          onClick={() =>
            context.command(WEBVIEW_ACTIONS.openTaskSubagent, {
              subagent: { ...taskArgs(task), child: subagent.id },
            })
          }
        >
          {strings.openSubagent}
        </button>
      )}
    </li>
  );
}

/** The task result under the last answer of a task (SPEC-CHG-10). */
export function TaskResultBlock({
  messageID,
  task,
  context,
}: {
  messageID: string;
  task: ViewTaskResult;
  context: PartsContext;
}) {
  const changes = context.strings.changes;
  const strings = changes?.task;
  if (!changes || !strings) return null;
  const { language } = context;
  const unlisted = task.unlisted ?? [];
  // OpenCode keeps no snapshots here (F4): one note in the block's place, as for a turn; files
  // counted past the rows still get the block and Accept all (review 2 of issue 303, M2).
  if (task.state === 'snapshotsOff' && unlisted.length === 0 && (task.moreChanges ?? 0) === 0) {
    return (
      <p {...elementProps('chat.task-note', 'snapshots-off')} class="oc-changes oc-note">
        {changes.snapshotsOff}
      </p>
    );
  }
  const key = rangeKey(task.from, task.to);
  const heading = `oc-task-${domId(messageID)}`;
  const total = task.files.length + unlisted.length + (task.moreChanges ?? 0);
  // Issue 343 (review 2 of PR 350, R2-N5): counts that are a lower bound say so.
  const atLeast = task.atLeast === true;
  const files = fmt.counted(
    (atLeast ? strings.filesAtLeast : undefined) ?? strings.files,
    total,
    language,
    fmt.exact(total, language),
  );
  const block = blockKey(messageID, 'changes', 0);
  const all = context.showAll.has(block);
  const shown = all ? task.files : task.files.slice(0, SHOWN_CHANGES);
  const reverted = task.reverted === true;
  // Issue 322: a reverted task's subagents' changes stay reviewable, in the bar too.
  const reviews =
    (!reverted || task.reviewSubagents === true) && changes.accept !== undefined && total > 0;
  const nothing = task.state !== 'loading' && task.state !== 'failed' && total === 0;
  const busy = context.treeBusy;
  // Issue 303: "(M by subagents)" after the count, one line per subagent below the bar.
  const subagents = task.subagents ?? [];
  const bySubagents =
    task.bySubagents !== undefined && task.bySubagents > 0 && strings.bySubagents !== undefined
      ? fmt.counted(
          strings.bySubagents,
          task.bySubagents,
          language,
          fmt.exact(task.bySubagents, language),
        )
      : undefined;
  return (
    <section
      ref={(element) => {
        if (!element) return;
        TURN_OF.set(element, key);
        TASK_OF.set(element, barArgs(task));
      }}
      {...elementProps(
        'chat.task-result',
        reverted
          ? 'reverted'
          : task.state === 'loading'
            ? 'reading'
            : task.state === 'failed'
              ? 'failed'
              : 'ready',
      )}
      class="oc-changes"
      aria-labelledby={heading}
    >
      <div {...elementProps('chat.task-bar')} class="oc-changes-bar">
        <h3 {...elementProps('chat.task-heading')} class="oc-changes-heading" id={heading}>
          {reverted
            ? format(strings.headingReverted, files)
            : task.state === 'loading' && total === 0
              ? // Nothing read yet: no count to give (review 1).
                strings.title
              : format(strings.heading, files, fmt.exact(task.unresolved, language))}
          {bySubagents !== undefined && ` (${bySubagents})`}
        </h3>
        {reviews && (
          <>
            <button
              {...elementProps('chat.task-accept-all', task.unresolved === 0 ? 'done' : undefined)}
              class="oc-icon-button oc-diff-toggle"
              type="button"
              aria-disabled={task.unresolved === 0 ? 'true' : undefined}
              onClick={() => {
                if (task.unresolved > 0) {
                  context.command(WEBVIEW_ACTIONS.acceptAll, barArgs(task));
                }
              }}
            >
              <Codicon id="chat.task-accept-all-icon" name="check-all" />
              {strings.acceptAll}
            </button>
            {changes.discard !== undefined && (
              <button
                {...elementProps('chat.task-discard-all', busy ? 'busy' : undefined)}
                class="oc-icon-button oc-diff-toggle"
                type="button"
                title={busy ? changes.stopToDiscard : undefined}
                aria-disabled={busy ? 'true' : undefined}
                onClick={() => {
                  if (!busy) context.command(WEBVIEW_ACTIONS.discardAll, barArgs(task));
                }}
              >
                <Codicon id="chat.task-discard-all-icon" name="discard" />
                {strings.discardAll}
              </button>
            )}
          </>
        )}
        {task.files.length > 0 && (
          <button
            {...elementProps('chat.task-open-all')}
            class="oc-icon-button oc-diff-toggle"
            type="button"
            onClick={() =>
              context.command(
                WEBVIEW_ACTIONS.openAll,
                subagents.length > 0 ? { ...taskArgs(task), task: true } : taskArgs(task),
              )
            }
          >
            <Codicon id="chat.task-open-all-icon" name="diff-multiple" />
            {changes.openAll}
          </button>
        )}
      </div>
      {subagents.length > 0 && strings.subagentFiles !== undefined && (
        <ul {...elementProps('chat.task-subagents')} class="oc-task-subagents">
          {subagents.map((subagent) => (
            <SubagentLine
              key={subagent.id}
              subagent={subagent}
              task={task}
              context={context}
              strings={strings}
            />
          ))}
        </ul>
      )}
      {nothing && (
        <p {...elementProps('chat.task-note', 'none')} class="oc-note">
          {strings.none}
        </p>
      )}
      {task.state === 'loading' && task.files.length === 0 && (
        <p {...elementProps('chat.task-note', 'reading')} class="oc-note" role="status">
          {changes.loading}
        </p>
      )}
      {task.state === 'failed' && (
        <p {...elementProps('chat.task-note', 'failed')} class="oc-note oc-failure-text">
          {changes.failed}
        </p>
      )}
      {shown.length > 0 && (
        <ul {...elementProps('chat.task-list')} class="oc-changes-list">
          {shown.map((change) => (
            <ChangeRow
              key={change.path}
              change={change}
              turn={key}
              messageID={messageID}
              running={!rowReviews(task, change.sources)}
              context={context}
              reverted={task.reverted === true}
            />
          ))}
        </ul>
      )}
      {shown.length < task.files.length && (
        // Right below the rows it reveals, before the files no diff lists (review 1).
        <button
          {...elementProps('chat.changes-show-all')}
          class="oc-link-button"
          type="button"
          data-block={block}
          onClick={() => context.command(WEBVIEW_ACTIONS.showAll, { block })}
        >
          {format(changes.showAll, fmt.exact(task.files.length, language))}
        </button>
      )}
      {unlisted.length > 0 && (
        <ul {...elementProps('chat.task-list')} class="oc-changes-list">
          {unlisted.map((row) => (
            <UnlistedRow
              key={`unlisted:${row.path}`}
              row={row}
              task={task}
              context={context}
              strings={strings}
            />
          ))}
        </ul>
      )}
      {unlisted.length > 0 && (
        <p {...elementProps('chat.task-note', 'unlisted')} class="oc-note">
          {strings.unlisted}
        </p>
      )}
      {task.changedAgain !== undefined &&
        task.changedAgain > 0 &&
        strings.changedAgainNote !== undefined &&
        (!reverted || task.reviewSubagents === true) && (
          // Issue 286: files that changed again after the task; Accept asks first, Accept all
          // skips them, Discard takes out only the task's changes.
          <p {...elementProps('chat.task-note', 'again')} class="oc-note">
            {fmt.counted(
              strings.changedAgainNote,
              task.changedAgain,
              language,
              fmt.exact(task.changedAgain, language),
            )}
          </p>
        )}
      {task.moreChanges !== undefined && task.moreChanges > 0 && (
        <p {...elementProps('chat.task-note', 'more')} class="oc-note">
          {fmt.counted(
            (atLeast ? strings.moreAtLeast : undefined) ?? changes.more,
            task.moreChanges,
            language,
            fmt.exact(task.moreChanges, language),
          )}
        </p>
      )}
    </section>
  );
}
