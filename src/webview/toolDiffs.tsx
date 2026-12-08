// The diffs in the rows of `edit` and `patch` calls (SPEC-CHAT-04, decision 8 of issue 16, probe
// P11; issue 234): an expanded row lists the files the call changed, one row each like the changed
// files under an answer (the path with its folder cut first, what happened, `+a −r`), and a
// file's row opens into the same diff box (diff.tsx, `DiffPanel`) with the patch the host reads
// from the call's result (`diffQuery` with a `call`). A call with one file shows its diff open; with
// more, its rows are closed until opened. 50 rows first, then "Show all N files"
// (`opencode.chat.showAll`). The paths and patches are the file's content: untrusted text, shown
// with their hidden characters as escapes, never as markup.
import {
  type ChangesStrings,
  SHOWN_CHANGES,
  type ViewTool,
  type ViewToolFile,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { blockKey, domId } from './blocks';
import { splitPath } from './changes';
import { Codicon } from './codicon';
import { DiffPanel } from './diff';
import { elementProps } from './elements';
import * as fmt from './format';
import type { PartsContext } from './parts';
import { Visible, visibleText } from './permission';
import { format } from './state';

/** The counts of a call's lines, as the row shows them ("+3 −1") and a screen reader hears them. */
export function lineCounts(
  added: number,
  removed: number,
  strings: ChangesStrings,
  language: string,
): { shown: string[]; spoken: string } {
  return {
    shown: [
      format(strings.added, fmt.exact(added, language)),
      format(strings.removed, fmt.exact(removed, language)),
    ],
    spoken: fmt.counted(
      strings.lines,
      added,
      language,
      fmt.exact(added, language),
      fmt.exact(removed, language),
    ),
  };
}

function ToolFileRow({
  file,
  index,
  part,
  messageID,
  open,
  context,
}: {
  file: ViewToolFile;
  index: number;
  part: ViewTool;
  messageID: string;
  open: boolean;
  context: PartsContext;
}) {
  const strings = context.strings.changes;
  if (!strings) return null;
  const { language } = context;
  const block = blockKey(messageID, 'toolfile', `${part.id}/${String(index)}`);
  const { folder, name } = splitPath(file.path);
  const counts = lineCounts(file.added, file.removed, strings, language);
  const label = [visibleText(file.path), strings.kinds[file.kind], counts.spoken].join(', ');
  return (
    <li {...elementProps('chat.tool-diff-file', file.kind)} class="oc-change" data-block={block}>
      <button
        {...elementProps('chat.tool-diff-toggle', open ? 'expanded' : undefined)}
        class="oc-disclosure oc-change-row"
        type="button"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? domId(block) : undefined}
        data-block={block}
        onClick={() => context.command(WEBVIEW_ACTIONS.toggleBlock, { block })}
      >
        <Codicon id="chat.disclosure-icon" name={open ? 'chevron-down' : 'chevron-right'} />
        <span {...elementProps('chat.tool-diff-spoken')} class="oc-visually-hidden">
          {label}
        </span>
        <span
          {...elementProps('chat.tool-diff-path')}
          class="oc-change-path"
          dir="ltr"
          title={visibleText(file.path)}
          aria-hidden="true"
        >
          {folder !== '' && (
            <span {...elementProps('chat.tool-diff-folder')} class="oc-change-folder">
              <Visible text={folder} />
            </span>
          )}
          <span {...elementProps('chat.tool-diff-name')} class="oc-change-name">
            <Visible text={name} />
          </span>
        </span>
        <span {...elementProps('chat.tool-diff-counts')} class="oc-change-meta" aria-hidden="true">
          <span {...elementProps('chat.tool-diff-kind', file.kind)} class="oc-change-kind">
            {strings.kinds[file.kind]}
          </span>
          <span {...elementProps('chat.tool-diff-lines')} class="oc-change-lines">
            <span {...elementProps('chat.tool-added')}>{counts.shown[0]}</span>{' '}
            <span {...elementProps('chat.tool-removed')}>{counts.shown[1]}</span>
          </span>
        </span>
      </button>
      {open && (
        <DiffPanel
          turn={messageID}
          path={`${part.id}/${String(index)}`}
          print={`${file.kind}:${String(file.added)}:${String(file.removed)}`}
          block={block}
          context={context}
          call={{ messageID, callID: part.id, index }}
          shown={file.path}
        />
      )}
    </li>
  );
}

/** The files of an `edit` or `patch` call, in its expanded row. */
export function ToolDiffs({
  part,
  messageID,
  context,
}: {
  part: ViewTool;
  messageID: string;
  context: PartsContext;
}) {
  const strings = context.strings.changes;
  const { files } = part;
  if (!strings || files === undefined || files.length === 0 || context.askDiff === undefined) {
    return null;
  }
  const { language } = context;
  const list = blockKey(messageID, 'toolfiles', part.id);
  const shown = context.showAll.has(list) ? files : files.slice(0, SHOWN_CHANGES);
  const moreFiles = part.moreFiles ?? 0;
  return (
    <div {...elementProps('chat.tool-diffs')} class="oc-tool-diffs">
      <ul {...elementProps('chat.tool-diffs-list')} class="oc-changes-list">
        {shown.map((file, index) => (
          <ToolFileRow
            key={index}
            file={file}
            index={index}
            part={part}
            messageID={messageID}
            // One file: its diff is open at first; more: the rows are closed. The user's choice wins.
            open={
              context.expanded.get(
                blockKey(messageID, 'toolfile', `${part.id}/${String(index)}`),
              ) ?? files.length === 1
            }
            context={context}
          />
        ))}
      </ul>
      {shown.length < files.length && (
        <button
          {...elementProps('chat.tool-diffs-show-all')}
          class="oc-link-button"
          type="button"
          data-block={list}
          onClick={() => context.command(WEBVIEW_ACTIONS.showAll, { block: list })}
        >
          {format(strings.showAll, fmt.exact(files.length, language))}
        </button>
      )}
      {moreFiles > 0 && (
        <p {...elementProps('chat.tool-diffs-note')} class="oc-note">
          {fmt.counted(strings.more, moreFiles, language, fmt.exact(moreFiles, language))}
        </p>
      )}
    </div>
  );
}
