// The changed files under an answer (SPEC-CHG-02 per message, FR-CHG-01, -18; issue 228): "Changed
// files (n)" by the answer's footer, one row per file: its path (the folder cut in the middle, the
// name whole), what happened to it, the lines added and removed, and its review state. A text
// change opens into its diff (diff.tsx) like a tool call opens (`opencode.chat.toggleBlock`); a
// binary file, or one past `opencode.diff.maxTextSizeKB`, shows its kind and size and opens no
// diff. 50 rows first, then "Show all N" (`opencode.chat.showAll`); a turn with more files than a
// message holds points to the session's changes. Where OpenCode keeps no snapshots, one note
// stands in the block's place. Paths are untrusted text: shown with their hidden characters as
// escapes, never as markup. While a staged revert took the turn back (SPEC-CHG-07), the block is
// dimmed like its message ("reverted") and its heading says so.
import {
  type ChangesStrings,
  SHOWN_CHANGES,
  type ViewChange,
  type ViewTurnChanges,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { blockKey, domId } from './blocks';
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
    state: strings.states[change.state],
  };
}

function ChangeRow({
  change,
  turn,
  messageID,
  context,
}: {
  change: ViewChange;
  turn: string;
  messageID: string;
  context: PartsContext;
}) {
  const strings = context.strings.changes;
  if (!strings) return null;
  const { language } = context;
  const block = blockKey(messageID, 'change', change.path);
  const opens = hasDiff(change) && context.askDiff !== undefined;
  const open = opens && (context.expanded.get(block) ?? false);
  const { folder, name } = splitPath(change.path);
  const pieces = rowPieces(change, strings, language);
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
    pieces.state,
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
        <span {...elementProps('chat.change-state', change.state)} class="oc-change-state">
          {pieces.state}
        </span>
      </span>
    </>
  );
  return (
    <li {...elementProps('chat.change', change.kind)} class="oc-change" data-block={block}>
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
          {content}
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
      {open && (
        <DiffPanel
          turn={turn}
          path={change.path}
          print={`${change.kind}:${String(change.added)}:${String(change.removed)}`}
          block={block}
          context={context}
        />
      )}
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
      <h3 {...elementProps('chat.changes-heading')} class="oc-changes-heading" id={heading}>
        {format(
          changes.reverted === true ? strings.headingReverted : strings.heading,
          fmt.exact(total, language),
        )}
      </h3>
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
        </p>
      )}
    </section>
  );
}
