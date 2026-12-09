// The session's changes panel (SPEC-CHG-02 per session, FR-CHG-01; issue 254, decision 4 of issue 16): below
// the header, the changed files of the turns of the loaded history, grouped by the user message
// that started each turn, newest first. A group says its message's first line, its time, its files
// and how many of them are reviewed; the first `OPEN_GROUPS` are open, the others closed until
// opened (`opencode.chat.toggleBlock`), and only an open group's rows come from the host. The rows
// are the rows of the answers' lists (changes.tsx): Open diff, Accept, Discard and the diff; each
// group has Open all. A turn of more than 1,000 files shows them in pages of 1,000 ("Show the next
// 1,000", `opencode.review.showChanges` with `<turn>/page/<n>`). "Load earlier messages" at the end
// loads the next older page of the history (`opencode.chat.loadOlder`, SPEC-API-10). Escape closes
// the panel and puts the focus back on the header's "Changes" button.
//
// The webview asks for what the panel shows (`changesQuery`); the host answers with
// `sessionChanges` and again whenever that changes, while the panel is open. It names only turns
// the host listed, and the host builds the panel from its own history.
import { useLayoutEffect, useRef } from 'preact/hooks';
import {
  MAX_VIEW_CHANGES,
  OPEN_GROUPS,
  type ViewChangesGroup,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { domId, panelBlock } from './blocks';
import { ChangeRow, TURN_OF } from './changes';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import * as fmt from './format';
import type { PartsContext } from './parts';
import { type ChatState, changesAllKey, changesGroupKey, format } from './state';

/** The `id` of the panel, for `aria-controls` of the header's button. */
export const CHANGES_PANEL_ID = 'oc-changes-panel';

/** The block key a row of the panel uses: apart from the answer's row of the same file. */
const rowScope = (messageID: string): string => `changes-panel:${messageID}`;

/** "5 files · 2 of 5 reviewed", and "Reverted" or "Running" where it applies. */
function groupCounts(group: ViewChangesGroup, context: PartsContext): string {
  const strings = context.strings.changes?.panel;
  if (!strings) return '';
  const { language } = context;
  const pieces = [
    fmt.counted(strings.files, group.files, language, fmt.exact(group.files, language)),
    format(strings.reviewed, fmt.exact(group.reviewed, language), fmt.exact(group.files, language)),
  ];
  if (group.reverted === true) pieces.push(strings.reverted);
  else if (group.running === true) pieces.push(strings.running);
  return pieces.join(' · ');
}

/** The rows of an open group: its page, the notes of a read on its way or failed, and paging. */
function GroupRows({ group, context }: { group: ViewChangesGroup; context: PartsContext }) {
  const changes = context.strings.changes;
  const strings = changes?.panel;
  if (!changes || !strings) return null;
  const { language } = context;
  // Open, but without rows (review 1): the cache let them go, or too many files are open.
  if (group.unloaded !== undefined) {
    return (
      <p
        {...elementProps(
          'chat.changes-group-note',
          group.unloaded === 'evicted' ? 'evicted' : 'too-many',
        )}
        class="oc-note"
      >
        {group.unloaded === 'evicted' ? strings.evicted : strings.tooMany}
      </p>
    );
  }
  const rows = group.rows?.changes;
  if (!rows || (rows.state === 'loading' && rows.files.length === 0)) {
    return (
      <p {...elementProps('chat.changes-note', 'reading')} class="oc-note" role="status">
        {changes.loading}
      </p>
    );
  }
  if (rows.state === 'snapshotsOff') {
    return (
      <p {...elementProps('chat.changes-note', 'snapshots-off')} class="oc-note">
        {changes.snapshotsOff}
      </p>
    );
  }
  const page = group.rows?.page ?? 0;
  const from = page * MAX_VIEW_CHANGES;
  const more = rows.moreChanges ?? 0;
  const next = Math.min(more, MAX_VIEW_CHANGES);
  // The first `SHOWN_CHANGES` rows until "Show all" (review 1): the rest of the page is `cut`.
  const cut = group.rows?.cut ?? 0;
  // The page holds the rows shown and those cut.
  const total = from + rows.files.length + cut + more;
  const showAll = changesAllKey(group.turn);
  const pageButton = (to: number, text: string, which: 'previous' | 'next') => (
    <button
      {...elementProps('chat.changes-group-page', which)}
      class="oc-link-button"
      type="button"
      onClick={() =>
        context.command(WEBVIEW_ACTIONS.showChanges, { block: panelBlock(group.turn, to) })
      }
    >
      {text}
    </button>
  );
  return (
    <>
      {rows.state === 'failed' && (
        <p {...elementProps('chat.changes-note', 'failed')} class="oc-note oc-failure-text">
          {changes.failed}
        </p>
      )}
      {total > MAX_VIEW_CHANGES && (
        <p {...elementProps('chat.changes-group-range')} class="oc-note">
          {format(
            strings.range,
            fmt.exact(from + 1, language),
            fmt.exact(from + rows.files.length + cut, language),
            fmt.exact(total, language),
          )}
        </p>
      )}
      {page > 0 &&
        pageButton(
          page - 1,
          format(strings.previous, fmt.exact(MAX_VIEW_CHANGES, language)),
          'previous',
        )}
      {rows.files.length > 0 && (
        <ul {...elementProps('chat.changes-list')} class="oc-changes-list">
          {rows.files.map((change) => (
            <ChangeRow
              key={change.path}
              change={change}
              turn={group.turn}
              messageID={rowScope(group.messageID)}
              running={rows.running === true}
              context={context}
            />
          ))}
        </ul>
      )}
      {cut > 0 && (
        <button
          {...elementProps('chat.changes-group-show-all')}
          class="oc-link-button"
          type="button"
          data-block={showAll}
          onClick={() => context.command(WEBVIEW_ACTIONS.showAll, { block: showAll })}
        >
          {format(changes.showAll, fmt.exact(rows.files.length + cut, language))}
        </button>
      )}
      {next > 0 &&
        pageButton(
          page + 1,
          fmt.counted(strings.next, next, language, fmt.exact(next, language)),
          'next',
        )}
    </>
  );
}

function Group({
  group,
  index,
  context,
}: {
  group: ViewChangesGroup;
  index: number;
  context: PartsContext;
}) {
  const changes = context.strings.changes;
  if (!changes?.panel) return null;
  const { language } = context;
  const key = changesGroupKey(group.turn);
  const open = context.expanded.get(key) ?? index < OPEN_GROUPS;
  // A message of attachments only has no text: the group still has a name (review 1).
  const title = group.title === '' ? changes.panel.untitled : group.title;
  return (
    <li
      {...elementProps(
        'chat.changes-group',
        group.reverted === true ? 'reverted' : group.running === true ? 'running' : undefined,
      )}
      class="oc-changes-group"
      ref={(element) => {
        if (element) TURN_OF.set(element, group.turn);
      }}
    >
      <div {...elementProps('chat.changes-group-bar')} class="oc-changes-bar">
        <button
          {...elementProps('chat.changes-group-toggle', open ? 'expanded' : undefined)}
          class="oc-disclosure oc-changes-group-toggle"
          type="button"
          aria-expanded={open ? 'true' : 'false'}
          aria-controls={open ? domId(key) : undefined}
          data-block={key}
          onClick={() => context.command(WEBVIEW_ACTIONS.toggleBlock, { block: key })}
        >
          <Codicon id="chat.disclosure-icon" name={open ? 'chevron-down' : 'chevron-right'} />
          <span {...elementProps('chat.changes-group-shown')} class="oc-changes-group-shown">
            <span
              {...elementProps('chat.changes-group-title')}
              class="oc-changes-group-title"
              title={title}
            >
              {title}
            </span>
            {group.at !== undefined && (
              <time
                {...elementProps('chat.changes-group-time')}
                class="oc-changes-group-meta"
                dateTime={fmt.isoTime(group.at)}
                title={fmt.fullTime(group.at, language)}
              >
                {fmt.clock(group.at, language)}
              </time>
            )}
            <span {...elementProps('chat.changes-group-counts')} class="oc-changes-group-meta">
              {groupCounts(group, context)}
            </span>
          </span>
        </button>
        {group.files > 0 && (
          <button
            {...elementProps('chat.changes-group-open-all')}
            class="oc-icon-button oc-diff-toggle"
            type="button"
            aria-label={format(changes.panel.openAllOf, title)}
            onClick={() => context.command(WEBVIEW_ACTIONS.openAll, { turn: group.turn })}
          >
            <Codicon id="chat.changes-open-all-icon" name="diff-multiple" />
            {changes.openAll}
          </button>
        )}
      </div>
      {open && (
        <div
          {...elementProps('chat.changes-group-rows')}
          id={domId(key)}
          class="oc-changes-group-rows"
        >
          <GroupRows group={group} context={context} />
        </div>
      )}
    </li>
  );
}

/** The panel, while it is open and the host sent its strings. */
export function ChangesPanel({ state, context }: { state: ChatState; context: PartsContext }) {
  const root = useRef<HTMLElement>(null);
  const open = state.changesOpen.value;
  const data = state.sessionChanges.value;
  const target = state.changesTarget.value;
  // The group a link or a page button named: it takes the focus once the answer drew it.
  useLayoutEffect(() => {
    if (target === undefined || !data || !root.current) return;
    const key = changesGroupKey(target);
    const toggle = [...root.current.querySelectorAll<HTMLElement>('button[data-block]')].find(
      (element) => element.dataset.block === key,
    );
    state.changesTarget.value = undefined;
    if (!toggle) return;
    toggle.focus({ preventScroll: true });
    // jsdom has no layout and no `scrollIntoView`.
    if (typeof toggle.scrollIntoView === 'function') toggle.scrollIntoView({ block: 'nearest' });
  }, [target, data, state]);
  const strings = context.strings.changes?.panel;
  if (!open || !strings) return null;
  const heading = `${CHANGES_PANEL_ID}-heading`;
  return (
    <section
      ref={root}
      {...elementProps('chat.changes-panel', data ? undefined : 'reading')}
      id={CHANGES_PANEL_ID}
      class="oc-changes-panel"
      aria-labelledby={heading}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        state.closeChanges();
        state.changesButtonFocus.value++;
      }}
    >
      <h2 {...elementProps('chat.changes-panel-heading')} class="oc-changes-heading" id={heading}>
        {strings.heading}
      </h2>
      {!data && (
        <p {...elementProps('chat.changes-panel-note', 'reading')} class="oc-note" role="status">
          {strings.loading}
        </p>
      )}
      {data?.groups.length === 0 && (
        <p {...elementProps('chat.changes-panel-note', 'no-changes')} class="oc-note">
          {strings.empty}
        </p>
      )}
      {data && data.groups.length > 0 && (
        <ul {...elementProps('chat.changes-groups')} class="oc-changes-groups">
          {data.groups.map((group, index) => (
            <Group key={group.turn} group={group} index={index} context={context} />
          ))}
        </ul>
      )}
      {data?.history.older === true &&
        (data.history.loadingOlder ? (
          <p
            {...elementProps('chat.changes-panel-note', 'loading-earlier')}
            class="oc-note"
            role="status"
          >
            {strings.loadingEarlier}
          </p>
        ) : (
          <button
            {...elementProps('chat.changes-load-earlier')}
            class="oc-link-button"
            type="button"
            onClick={() => context.command(WEBVIEW_ACTIONS.loadOlder)}
          >
            {strings.loadEarlier}
          </button>
        ))}
    </section>
  );
}
