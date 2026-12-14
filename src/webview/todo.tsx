// The agent's todo list (SPEC-CHAT-13, FR-CHAT-16.1, decision 3a of #19, issue 392): a line under the
// header, "Todo 3/7 · Writing the tests" with a chevron at the right, visible without scrolling. A
// click or Enter opens the whole list below it (an icon and the text per item, its status in words
// for screen readers), at most 40 % of the window high, then it scrolls; the history moves down.
// The button runs `opencode.chat.toggleTodo` through the host (FR-UI-01), which has the page carry
// it out (`run`). Escape closes the list and puts the focus back on the button. The line stays
// while the list has items, also when all are done; a list the agent emptied shows no line.
// Every text is a text node; the host cut the items and showed their bidi controls as escapes.
import { useEffect, useRef } from 'preact/hooks';
import {
  type TodoStrings,
  type ViewSession,
  type ViewTodo,
  type ViewTodoChanges,
  type ViewTodoStatus,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { postCommand } from './commands';
import { type ElementState, elementProps } from './elements';
import { counted, exact } from './format';
import { type ChatState, format, type WebviewApi } from './state';

/** The `id` of the list, for `aria-controls` of the line's button. */
export const TODO_LIST_ID = 'oc-todo-list';

/** The icon of each status: open circle, filled circle, check, crossed out. */
export const TODO_ICONS: Readonly<Record<ViewTodoStatus, string>> = {
  pending: 'circle-large-outline',
  in_progress: 'circle-large-filled',
  completed: 'pass',
  cancelled: 'circle-slash',
};

const STATUSES: ReadonlySet<string> = new Set(Object.keys(TODO_ICONS));

/** The state of an item per status: `pending` is `planned` (`oc-pending` is a class). */
const TODO_STATES: Readonly<Record<ViewTodoStatus, ElementState<'chat.todo-item'>>> = {
  pending: 'planned',
  in_progress: 'in-progress',
  completed: 'completed',
  cancelled: 'cancelled',
};

/** A status the page knows; any other shows as pending (over-mark: never as done). */
export const todoStatus = (status: unknown): ViewTodoStatus =>
  typeof status === 'string' && STATUSES.has(status) ? (status as ViewTodoStatus) : 'pending';

/** A count the host sent; anything else is 0. */
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/** The line's figures: the completed items and all items, from what the host sent. */
export function todoFigures(todo: ViewTodo): { done: number; total: number } {
  const total = count(todo.total);
  return { done: Math.min(count(todo.counts.completed), total), total };
}

/** "Todo list updated: 3 of 7 done", or "Todo list cleared" for an emptied list. */
export function todoAnnouncement(todo: ViewTodo, strings: TodoStrings, language: string): string {
  const { done, total } = todoFigures(todo);
  return total === 0
    ? strings.cleared
    : format(strings.updated, exact(done, language), exact(total, language));
}

/** The list of the line, while it is open: each item, and how many more there are. */
function TodoList({
  todo,
  strings,
  language,
}: {
  todo: ViewTodo;
  strings: TodoStrings;
  language: string;
}) {
  const more = count(todo.more);
  return (
    <ul
      {...elementProps('chat.todo-list')}
      class="oc-todo-list"
      id={TODO_LIST_ID}
      aria-label={strings.list}
      // It scrolls past 40 % of the window: the keyboard reaches it to scroll it.
      tabIndex={0}
    >
      {todo.items.map((item, index) => {
        const status = todoStatus(item.status);
        return (
          <li
            key={index}
            {...elementProps('chat.todo-item', TODO_STATES[status])}
            class="oc-todo-item"
          >
            <Codicon id="chat.todo-item-icon" name={TODO_ICONS[status]} />
            <span {...elementProps('chat.todo-item-status')} class="oc-visually-hidden">
              {`${strings.statuses[status]}: `}
            </span>
            {item.content}
          </li>
        );
      })}
      {more > 0 && (
        <li {...elementProps('chat.todo-more')} class="oc-todo-item oc-note">
          {counted(strings.more, more, language, exact(more, language))}
        </li>
      )}
    </ul>
  );
}

/**
 * The todo line under the header (decision 3a of #19): only for a session with a list that has
 * items, and with the host's strings.
 */
export function TodoLine({
  state,
  api,
  session,
}: {
  state: ChatState;
  api: WebviewApi;
  session: ViewSession;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const focus = state.todoButtonFocus.value;
  useEffect(() => {
    if (focus > 0) button.current?.focus();
  }, [focus]);
  const strings = state.strings.value?.todo;
  const todo = session.todo;
  if (!strings || !todo || !Array.isArray(todo.items)) return null;
  const { done, total } = todoFigures(todo);
  if (total === 0) return null;
  const language = state.language.value;
  const open = state.todoOpen.value;
  const current =
    typeof todo.current === 'string' && todo.current !== '' ? todo.current : undefined;
  return (
    <div
      {...elementProps('chat.todo')}
      class="oc-todo"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || !state.todoOpen.peek()) return;
        event.preventDefault();
        event.stopPropagation();
        state.todoOpen.value = false;
        state.todoButtonFocus.value++;
      }}
    >
      <button
        ref={button}
        {...elementProps('chat.todo-button', open ? 'expanded' : undefined)}
        class="oc-disclosure"
        type="button"
        title={open ? strings.hide : strings.show}
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? TODO_LIST_ID : undefined}
        onClick={() => postCommand(api, session.id, WEBVIEW_ACTIONS.toggleTodo)}
      >
        <Codicon id="chat.todo-icon" name="checklist" />
        <span {...elementProps('chat.todo-summary')} class="oc-todo-summary">
          {format(strings.summary, exact(done, language), exact(total, language))}
        </span>
        {/* The name is what the line shows (WCAG 2.5.3): "Todo 3/7 Writing the tests". A space
            between the two; a flex item of only white space takes no room. */}
        {current !== undefined && ' '}
        {current !== undefined && (
          <span {...elementProps('chat.todo-current')} class="oc-todo-current">
            {current}
          </span>
        )}
        <Codicon
          id="chat.todo-chevron"
          name={open ? 'chevron-up' : 'chevron-down'}
          extra="oc-todo-chevron"
        />
      </button>
      {open && <TodoList todo={todo} strings={strings} language={language} />}
    </div>
  );
}

/**
 * The items a `todowrite` call changed, below its row in the history (SPEC-CHAT-13): each with the
 * icon of its status and what happened to it ("Added", "Removed", "Done (was In progress)"), at
 * most `MAX_TODO_CHANGES`, then "and N more". A call that wrote the same list says so.
 */
export function TodoChanges({
  changes,
  strings,
  language,
}: {
  changes: ViewTodoChanges;
  strings: TodoStrings;
  language: string;
}) {
  if (!Array.isArray(changes.items)) return null;
  const more = count(changes.more);
  if (changes.items.length === 0 && more === 0) {
    return (
      <p {...elementProps('chat.tool-todo-changes')} class="oc-todo-changes oc-note">
        {strings.unchanged}
      </p>
    );
  }
  return (
    <ul {...elementProps('chat.tool-todo-changes')} class="oc-todo-changes">
      {changes.items.map((item, index) => {
        const status = todoStatus(item.status);
        const change =
          item.change === 'added' || item.change === 'removed' ? item.change : 'changed';
        const note =
          change === 'added'
            ? strings.added
            : change === 'removed'
              ? strings.removed
              : format(
                  strings.changed,
                  strings.statuses[status],
                  strings.statuses[todoStatus(item.before)],
                );
        return (
          <li key={index} {...elementProps('chat.tool-todo-change', change)} class="oc-todo-item">
            <Codicon id="chat.todo-item-icon" name={TODO_ICONS[status]} />
            {item.content}
            <span {...elementProps('chat.tool-todo-change-note')} class="oc-todo-change-note">
              {note}
            </span>
          </li>
        );
      })}
      {more > 0 && (
        <li {...elementProps('chat.tool-todo-more')} class="oc-todo-item oc-note">
          {format(strings.moreChanges, exact(more, language))}
        </li>
      )}
    </ul>
  );
}
