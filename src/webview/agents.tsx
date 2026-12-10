// The "N agents" pill of the input bar and the list of the running subagents (SPEC-SUB-04, FR-SUB-01,
// FR-SUB-02, FR-UI-01; issue 301, the #38 slot of the input bar). The pill replaces the activity row's
// "N subagents are working" line: Stop stays in the toolbar (owner decision 4 of #17).
//
// - The pill stands in `chat.input-status`, before the usage: the `organization` icon (as in the
//   Status Bar) and "1 agent" or "N agents" ("999+" over 999); a bell and "N are waiting for you" in its
//   name while one waits for the user. No pill at 0. In a narrow input box it shows the icon and the
//   number only (the whole text stays its accessible name and tooltip); the one exception is the case
//   with the session grants below 74em, where the pill is its icon only (agents.css). The count is
//   `ViewSession.subagents`, the rows `ViewSession.runningAgents`: the host's, so they are always those the
//   Status Bar counts.
// - A click, Enter or Space opens a list above the toolbar, as the model list does (issue 204): a button
//   with `aria-haspopup="listbox"` and `aria-expanded`, a `listbox` that takes the focus, one `option`
//   per running subagent in tree order: its agent, its task (the call's description where the host
//   has it, else the session's title), its status, how long it has run (counted up every second
//   while the list is open), indented by its depth below this chat (three levels at most). Up, Down,
//   Home and End move, Enter and Space open the subagent's chat, Escape and Shift+Tab close the list
//   and the focus goes back to the pill, Tab moves on and the list closes as the focus leaves it, a
//   click outside closes it. A row only opens the subagent's chat: no Stop per row (decision 5).
// - It updates live: a subagent that ends leaves the list, one that starts joins it, and the active
//   row stays where it is while it runs (else the place it had). When none are left the list stays
//   open and says "No subagents are working", until it is closed; the pill goes then.
// - The host sends at most `MAX_AGENT_ROWS` rows; the last entry says "and N more" and opens the
//   Status Bar's Quick Pick of the sessions.
// - A row's Open posts the child's session ID, nothing else; the host checks that it is a descendant
//   of this chat's session in its own store before it opens anything. The agent and the task are
//   outside text: the host cuts them and shows their bidi controls as escapes, and they are drawn as
//   text nodes here.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type AgentsStrings,
  type ChatStrings,
  type ViewRunningAgent,
  type ViewSession,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import { counted, exact } from './format';
import { type ListMove, moved } from './input/keys';
import type { InputHandle } from './input/slots';
import { Listbox } from './listbox';
import { seconds } from './parts';
import { type ChatState, format, type WebviewApi } from './state';

const LIST_ID = 'oc-agents-list';

/** Over this many the pill says "999+": it stays short, as the grants button does. */
export const MAX_AGENTS_SHOWN = 999;

/** The keys that move in the list. */
const LIST_MOVES: Record<string, ListMove> = {
  ArrowDown: 'next',
  ArrowUp: 'previous',
  Home: 'first',
  End: 'last',
};

/** What the list holds: a running subagent, the note that none are left, or "and N more". */
type Entry =
  { kind: 'agent'; row: ViewRunningAgent } | { kind: 'none' } | { kind: 'more'; more: number };

const keyOf = (entry: Entry): string => (entry.kind === 'agent' ? `a:${entry.row.id}` : entry.kind);

/** The DOM `id` of an entry (a session ID is no safe `id`: the place stands for it). */
const optionId = (places: ReadonlyMap<Entry, number>, entry: Entry): string =>
  `oc-agents-option-${String(places.get(entry) ?? 0)}`;

/** The pill's number: "7", or "999+" over 999. */
export const shortCount = (count: number): string =>
  count > MAX_AGENTS_SHOWN ? `${String(MAX_AGENTS_SHOWN)}+` : String(count);

/** The pill's text: "1 agent", "7 agents", "999+ agents"; the number as it is shown. */
export function agentsText(count: number, texts: AgentsStrings, language: string): string {
  return counted(texts.count, count, language, shortCount(count));
}

/** How many subagents work: a whole number over 0 from the host, else none. */
export function agentCount(session: ViewSession | undefined): number {
  const count = session?.subagents;
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0;
}

/** Whether the pill shows: the host sent its texts, a known session, and subagents work (or the list is open). */
export function pillShows(session: ViewSession | undefined, strings: ChatStrings): boolean {
  return strings.agents !== undefined && session?.presence === 'known' && agentCount(session) > 0;
}

interface Props {
  state: ChatState;
  api: WebviewApi;
  session: ViewSession | undefined;
  strings: ChatStrings;
  input: InputHandle;
}

/** The pill and its list; nothing while no subagent works and the list is closed. */
export function AgentsPill({ state, api, session, strings, input }: Props) {
  const texts = strings.agents;
  const language = state.language.value;
  const [open, setOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<string | undefined>(undefined);
  const [now, setNow] = useState(() => Date.now());
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const root = useRef<HTMLDivElement>(null);
  /** The place of the active entry in the last render: where it goes when its subagent ends. */
  const lastAt = useRef(0);
  const count = agentCount(session);
  const known = session?.presence === 'known';
  const agents = session?.runningAgents;
  const rows = agents?.rows ?? [];
  const more = agents?.more ?? 0;
  const entries: Entry[] =
    rows.length === 0 && more === 0
      ? [{ kind: 'none' }]
      : [
          ...rows.map((row): Entry => ({ kind: 'agent', row })),
          ...(more > 0 ? [{ kind: 'more', more } as const] : []),
        ];
  // The active entry stays on its subagent; when that ends, the place it had (the next one moves up).
  const found = activeKey === undefined ? -1 : entries.findIndex((e) => keyOf(e) === activeKey);
  const at = found >= 0 ? found : Math.min(lastAt.current, entries.length - 1);
  lastAt.current = at;
  /** Where each entry stands, for the option IDs: one pass instead of a search per option. */
  const places = new Map(entries.map((entry, index) => [entry, index]));
  const ticking = open && rows.some((row) => row.since !== undefined);
  // The list takes the focus when it opens.
  useLayoutEffect(() => {
    if (open) list.current?.focus();
  }, [open]);
  // A click outside the pill closes the list.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      setOpen(false);
    };
    // Preact runs the cleanup after the next frame: keep the document of the effect.
    const doc = document;
    doc.addEventListener('mousedown', onDown, true);
    return () => doc.removeEventListener('mousedown', onDown, true);
  }, [open]);
  // The running times count up every second, only while the list is open.
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  // The session went (deleted) or the host took its texts away while the list was open: closed.
  useEffect(() => {
    if (open && (!known || texts === undefined)) setOpen(false);
  }, [open, known, texts]);
  const shown = texts !== undefined && known && (count > 0 || open);
  // The pill goes while the focus is on it (the last subagent ended): the focus moves to the input
  // box, else it falls to the page, where F2 and Delete would act on the session. Read before the
  // commit removes the button; the effect runs after it, also when this renders nothing.
  const lostFocus = !shown && button.current !== null && document.activeElement === button.current;
  useEffect(() => {
    if (lostFocus) input.focus();
  }, [lostFocus, input]);
  if (!shown) return null;

  const show = () => {
    setActiveKey(undefined);
    lastAt.current = 0;
    setNow(Date.now());
    setOpen(true);
  };
  /** Closes the list; the focus goes back to the pill, or to the input box where the pill goes. */
  const close = () => {
    setOpen(false);
    if (count > 0) button.current?.focus();
    else input.focus();
  };
  const choose = (entry: Entry | undefined) => {
    if (entry === undefined || entry.kind === 'none') return;
    close();
    if (entry.kind === 'more') {
      api.postMessage({
        type: 'command',
        command: WEBVIEW_ACTIONS.showSessions.command,
        sessionID: session?.id ?? '',
      });
      return;
    }
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS.openAgent.command,
      sessionID: session?.id ?? '',
      child: entry.row.id,
    });
  };
  const waiting = agents?.waiting ?? 0;
  const text = agentsText(count, texts, language);
  const waitingText = counted(texts.waiting, waiting, language, shortCount(waiting));
  const name = waiting > 0 ? `${text}, ${waitingText}` : text;
  /** The active row of the list; the note that none are left has none. */
  const activeAt = entries[at]?.kind === 'none' ? -1 : at;
  const spoken = (status: ViewRunningAgent['status']) =>
    status === 'waiting' ? texts.waitingStatus : texts.working;
  return (
    <div {...elementProps('chat.agents')} ref={root} class="oc-picker oc-agents-pill">
      <button
        {...elementProps('chat.agents-button', open ? 'expanded' : undefined)}
        ref={button}
        class="oc-picker-button oc-agents-button"
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? LIST_ID : undefined}
        // The text is the name (with who waits), and the first line of the tooltip.
        aria-label={name}
        title={`${name}\n${texts.hint}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (open) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
      >
        <Codicon id="chat.agents-icon" name="organization" extra="oc-agents-icon" />
        <span {...elementProps('chat.agents-text')} class="oc-picker-text oc-agents-words">
          {text}
        </span>
        <span {...elementProps('chat.agents-count')} class="oc-agents-short">
          {shortCount(count)}
        </span>
        {waiting > 0 && <Codicon id="chat.agents-bell-icon" name="bell" extra="oc-agents-bell" />}
      </button>
      {open && (
        <Listbox<Entry>
          ids={{ list: 'chat.agents-list', option: 'chat.agents-option' }}
          id={LIST_ID}
          label={waiting > 0 ? `${texts.list}, ${waitingText}` : texts.list}
          listClass="oc-dropdown oc-listbox oc-picker-list oc-agents-list"
          optionClass="oc-listbox-option oc-agents-option"
          groups={[{ key: 'agents', options: entries }]}
          active={activeAt}
          optionId={(entry) => optionId(places, entry)}
          keyOf={keyOf}
          optionElement={(entry) =>
            entry.kind === 'none'
              ? 'chat.agents-empty'
              : entry.kind === 'more'
                ? 'chat.agents-more'
                : 'chat.agents-option'
          }
          optionDisabled={(entry) => entry.kind === 'none'}
          selected={(_, index) => index === activeAt}
          onHover={(index) => {
            const entry = entries[index];
            if (entry) setActiveKey(keyOf(entry));
          }}
          onChoose={(index) => choose(entries[index])}
          focus={{
            ref: list,
            onKeyDown: (event) => {
              switch (event.key) {
                case 'ArrowDown':
                case 'ArrowUp':
                case 'Home':
                case 'End': {
                  const next = entries[moved(LIST_MOVES[event.key] ?? 'next', at, entries.length)];
                  if (next) setActiveKey(keyOf(next));
                  break;
                }
                case 'Enter':
                case ' ':
                  choose(entries[at]);
                  break;
                case 'Escape':
                  close();
                  break;
                case 'Tab':
                  // As the pickers: Shift+Tab goes back to the pill, Tab moves on and the list
                  // closes as the focus leaves it (onBlur), without choosing.
                  if (event.shiftKey) {
                    close();
                    break;
                  }
                  return;
                default:
                  return;
              }
              event.preventDefault();
              event.stopPropagation();
            },
            onBlur: (event) => {
              const next = event.relatedTarget;
              if (next instanceof Node && root.current?.contains(next)) return;
              setOpen(false);
            },
          }}
          render={(entry) => {
            if (entry.kind === 'none') {
              return (
                <span {...elementProps('chat.agents-option-text')} class="oc-picker-option-text">
                  {texts.none}
                </span>
              );
            }
            if (entry.kind === 'more') {
              return (
                <span {...elementProps('chat.agents-option-text')} class="oc-picker-option-text">
                  {format(texts.more, exact(entry.more, language))}
                </span>
              );
            }
            const { row } = entry;
            const agent = row.agent ?? texts.unnamed;
            return (
              <span
                {...elementProps('chat.agents-option-row')}
                class={`oc-agents-row oc-agents-level-${String(row.level)}`}
              >
                <Codicon
                  id="chat.agents-option-icon"
                  name={row.status === 'waiting' ? 'bell' : 'loading~spin'}
                />
                <span {...elementProps('chat.agents-option-text')} class="oc-picker-option-text">
                  <span
                    {...elementProps('chat.agents-option-agent')}
                    class="oc-agents-name"
                    title={format(texts.open, agent)}
                  >
                    {agent}
                  </span>
                  {row.level > 1 && (
                    <span {...elementProps('chat.agents-option-level')} class="oc-visually-hidden">
                      {format(texts.level, String(row.level))}
                    </span>
                  )}
                  {row.task !== undefined && (
                    <span
                      {...elementProps('chat.agents-option-task')}
                      class="oc-picker-description oc-agents-task"
                    >
                      {row.task}
                    </span>
                  )}
                </span>
                <span {...elementProps('chat.agents-option-meta')} class="oc-agents-meta">
                  <span {...elementProps('chat.agents-option-status')}>{spoken(row.status)}</span>
                  {row.since !== undefined && (
                    <span {...elementProps('chat.agents-option-time')}>
                      {seconds(Math.max(0, now - row.since), { strings, language })}
                    </span>
                  )}
                </span>
              </span>
            );
          }}
        />
      )}
    </div>
  );
}
