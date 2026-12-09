// The model and agent pickers (SPEC-CFG-07, FR-CFG-01, FR-CFG-02): two buttons in the toolbar of the
// input box, `Agent` and `Model`, and the "model · agent" of the header, which open the same pickers.
//
// - The agent picker is a button that opens a list of the agents above it, as the approval mode
//   picker does (approval.tsx): `aria-haspopup="listbox"`, `aria-expanded`, a `listbox` with one
//   `option` per agent, the current one `aria-selected`; Enter, Space, Down and Up open it, Up, Down,
//   Home and End move, Enter and Space choose, Escape and Shift+Tab close it, Tab moves on and the
//   list closes as the focus leaves it, a click outside closes it. Choosing runs
//   `opencode.session.selectAgent` with the agent through the host (FR-UI-01). The list is the one
//   the host sends (`InitMessage.agents`, issue 188: primary or all, not hidden; OpenCode checks
//   nothing, so the list is the filter). The picker shows the agent the host sends, so one that was not
//   switched never shows as switched. It opens from the header's agent too, through
//   `ChatState.agentPickerRequest`.
// - The model picker is a button that opens a list of the models above the toolbar the same way (the
//   rule for dialogs, issue 204: the three toolbar pickers are lists in the page), with a filter on top:
//   the focus goes to the filter, which is the combobox of the list (`aria-activedescendant`, as the
//   input box and its popup); typing filters by model, provider and ID, Up, Down, Page Up and Page
//   Down move (Home and End move the caret, as the ARIA editable combobox pattern has it, issue 218),
//   Enter chooses, Escape and Shift+Tab close it, Tab moves on. The list is the host's answer to
//   `modelsQuery` (the query that opens it makes the host read the catalog again), grouped by
//   provider, every entry naming its provider and its ID, the current model with a check mark, the
//   providers that are not set up last (choosing one opens the login); the host sends at most
//   `MAX_SHOWN_MODELS` matches, so the page says how many more match. The host filters (issue 218):
//   a change of the filter is a new query after `FILTER_DEBOUNCE_MS`, and until its answer comes the
//   list keeps the previous answer (no "Loading models..." in between); while a change of the filter
//   is not answered (the pause, or the query is out) Enter sends the query at once and chooses nothing
//   (press it again when the list shows the answer) and the list keys are ignored, so no entry of an
//   outdated list is chosen or kept active; only the answer to the newest query is said ("12 models"). The answer of an older host (no
//   `matched`) has all models: the page filters it and sends no further query. Choosing runs
//   `opencode.session.selectModel` with the model. It opens from the
//   header's model too (`ChatState.modelPickerRequest`). A host without the list's strings gets
//   `selectModel` without a model from the button: its Quick Pick, as before. The button's text is
//   the model as it reads (`modelLabel`: the catalog's name, the variant unless `default`).
// The toolbar buttons show an icon and the value only (issue 202): "Build", "Claude Sonnet 5.5". The
// whole text ("Agent: Build", "Model: Claude Sonnet 5.5 (Anthropic)") is the accessible name and
// the first line of the tooltip. Agent names are written with a capital first letter (`agentLabel`).
// A name or label from OpenCode is a text node cut by the style sheet ("…") with the whole text in
// its tooltip: a 200 character name breaks no layout. Both buttons say that a switch applies from the
// next model step, also while a turn runs.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { agentLabel } from '../chat/agentLabel';
import {
  type ChatStrings,
  MAX_MODEL_FILTER_LENGTH,
  type ModelListStrings,
  modelKey,
  type ViewAgent,
  type ViewModel,
  type ViewSession,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { filterWords } from '../chat/modelFilter';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import { type ListMove, moved } from './input/keys';
import { Listbox } from './listbox';
import { filterModels, isCurrent, type ModelEntry } from './models';
import { counted } from './format';
import { type ChatState, format, type WebviewApi } from './state';

export { agentLabel };

const LIST_ID = 'oc-agent-list';
const MODEL_LIST_ID = 'oc-model-list';

/** The keys that move in the list (the shared key table of the input box, without the pages). */
const LIST_MOVES: Record<string, ListMove> = {
  ArrowDown: 'next',
  ArrowUp: 'previous',
  Home: 'first',
  End: 'last',
};

/**
 * The keys of the model list's filter that move in the list: the arrows and the pages (long list).
 * Home and End are not here: in the filter they move the caret (the ARIA editable combobox).
 */
const MODEL_MOVES: Record<string, ListMove> = {
  ArrowDown: 'next',
  ArrowUp: 'previous',
  PageDown: 'next-page',
  PageUp: 'previous-page',
};

/** A change of the filter is sent to the host after this long without another one. */
export const FILTER_DEBOUNCE_MS = 150;

/** The DOM `id` of an option: the agent names are no `id`s, so the position stands for one. */
const optionId = (agent: ViewAgent, agents: readonly ViewAgent[]) =>
  `oc-agent-option-${String(agents.indexOf(agent))}`;

interface PickerProps {
  state: ChatState;
  session: ViewSession;
  strings: ChatStrings;
  api: WebviewApi;
}

/**
 * The agents the pickers of this session offer (issue 188): the host's list, for a session that has the
 * pickers (`agentPicker`: a known root session). None: no pickers, whatever the list says.
 */
export const pickerAgents = (state: ChatState, session: ViewSession) =>
  session.agentPicker ? state.agents.value : undefined;

/** The agent picker of the input toolbar; nothing while the host sends no agents or no strings. */
export function AgentPicker({ state, session, strings, api }: PickerProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // What had the focus when the list opened (the header's agent or the toolbar button): the focus
  // goes back there.
  const opener = useRef<HTMLElement | null>(null);
  const offered = pickerAgents(state, session);
  const agents = offered?.list;
  const request = state.agentPickerRequest.value;
  const seen = useRef(request);
  const strs = strings.pickers;
  const current = session.agent;
  const none = agents !== undefined && agents.length === 0;
  // The list takes the focus when it opens.
  useLayoutEffect(() => {
    if (open) list.current?.focus();
  }, [open]);
  // A click outside the picker closes the list.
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
  // The header's agent or the Command Palette asks for the list (not on the first render).
  useEffect(() => {
    if (request === seen.current) return;
    seen.current = request;
    if (agents === undefined || none) {
      button.current?.focus();
      return;
    }
    const from = document.activeElement;
    opener.current = from instanceof HTMLElement && from !== document.body ? from : button.current;
    setActive(
      Math.max(
        0,
        agents.findIndex((agent) => agent.name === current),
      ),
    );
    setOpen(true);
  }, [request, agents, none, current]);
  // The list went (an update without agents) while open: closed.
  useEffect(() => {
    if (open && (agents === undefined || none)) setOpen(false);
  }, [open, agents, none]);
  if (agents === undefined || strs === undefined) return null;
  const show = () => {
    if (none) return;
    opener.current = button.current;
    setActive(
      Math.max(
        0,
        agents.findIndex((agent) => agent.name === current),
      ),
    );
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    const back = opener.current?.isConnected ? opener.current : button.current;
    opener.current = null;
    back?.focus();
  };
  const choose = (agent: ViewAgent | undefined) => {
    close();
    if (agent === undefined) return;
    // Also the agent it shows: the host compares nothing, a switch to the same agent is a switch.
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS.selectAgent.command,
      sessionID: session.id,
      agent: agent.name,
    });
  };
  // The list shrank while open (an update with fewer agents): the active one stays in it.
  const at = Math.min(active, Math.max(0, agents.length - 1));
  const label = current === undefined ? strs.noAgent : agentLabel(current);
  const full = format(strs.agentCurrent, label);
  const hint = none ? strs.noAgents : strs.appliesLater;
  return (
    <div {...elementProps('chat.agent-select')} ref={root} class="oc-picker oc-picker-role">
      <button
        {...elementProps('chat.agent-picker', open ? 'expanded' : undefined)}
        ref={button}
        class="oc-picker-button"
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? LIST_ID : undefined}
        aria-disabled={none ? 'true' : undefined}
        aria-label={full}
        title={`${full}\n${hint}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (open) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          }
        }}
      >
        <Codicon id="chat.agent-picker-icon" name="hubot" />
        <span {...elementProps('chat.agent-picker-text')} class="oc-picker-text">
          {label}
        </span>
        <Codicon
          id="chat.agent-picker-chevron-icon"
          name="chevron-down"
          extra="oc-picker-chevron"
        />
      </button>
      {open && (
        <Listbox
          ids={{ list: 'chat.agent-list', option: 'chat.agent-option' }}
          id={LIST_ID}
          label={strings.agent}
          listClass="oc-dropdown oc-listbox oc-picker-list"
          optionClass="oc-listbox-option oc-picker-option"
          groups={[{ key: 'agents', options: agents }]}
          active={at}
          optionId={(agent) => optionId(agent, agents)}
          keyOf={(agent) => agent.name}
          selected={(agent) => agent.name === current}
          onHover={setActive}
          onChoose={(index) => choose(agents[index])}
          footer={
            offered?.more !== undefined && offered.more > 0
              ? {
                  id: 'chat.agent-more',
                  children: counted(strs.moreAgents, offered.more, state.language.value),
                }
              : undefined
          }
          focus={{
            ref: list,
            onKeyDown: (event) => {
              switch (event.key) {
                case 'ArrowDown':
                case 'ArrowUp':
                case 'Home':
                case 'End':
                  setActive(moved(LIST_MOVES[event.key] ?? 'next', at, agents.length));
                  break;
                case 'Enter':
                case ' ':
                  choose(agents[at]);
                  break;
                case 'Escape':
                  close();
                  break;
                case 'Tab':
                  // As the approval mode picker: Shift+Tab goes back to the button, Tab moves on
                  // and the list closes as the focus leaves it (onBlur), without choosing.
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
          render={(agent) => (
            <>
              <span {...elementProps('chat.agent-option-mark')} class="oc-listbox-mark">
                {agent.name === current && <Codicon id="chat.agent-check-icon" name="check" />}
              </span>
              <span {...elementProps('chat.agent-option-text')} class="oc-picker-option-text">
                <span {...elementProps('chat.agent-option-label')} class="oc-picker-wrap">
                  {agentLabel(agent.name)}
                </span>
                {agent.description !== undefined && (
                  <span
                    {...elementProps('chat.agent-option-description')}
                    class="oc-picker-description"
                  >
                    {agent.description}
                  </span>
                )}
              </span>
            </>
          )}
        />
      )}
    </div>
  );
}

/** The DOM `id` of an entry of the model list: its place in the host's answer (issue 191: no ID). */
const modelOptionId = (entry: ModelEntry) =>
  `oc-model-${entry.kind === 'model' ? 'option' : 'login'}-${String(entry.index)}`;

/**
 * What an option of the model list says under its name (issue 218): "Provider · model-id · 200K
 * context ...", the ID left out where the name is the ID. It wraps, a long ID whole (no cut, no
 * tooltip); screen readers get it as the option's description.
 */
const modelDescription = (model: ViewModel): string =>
  [model.provider, model.name === model.id ? undefined : model.id, model.detail]
    .filter((part) => part !== undefined)
    .join(' · ');

/** The status line of the model list, with its state (docs/ui-elements.md). */
interface ModelStatus {
  state: 'searching' | 'no-models' | 'no-matches' | 'more';
  text: string;
}

/**
 * The model picker of the input toolbar and its list (SPEC-CFG-07, issue 204); nothing while the host
 * sends no agents or no strings (a subagent's chat, a host without the pickers).
 */
export function ModelPicker({ state, session, strings, api }: PickerProps) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState(0);
  /** The query that opened the list: an answer to an older one is none of this list's. */
  const [first, setFirst] = useState(-1);
  /** The newest query of the open list: its answer is the one the list waits for. */
  const [seq, setSeq] = useState(-1);
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // What had the focus when the list opened (the header's model or the toolbar button): the focus
  // goes back there.
  const opener = useRef<HTMLElement | null>(null);
  /** The current model was put on the active entry (once per opening, for its first answer). */
  const placed = useRef(false);
  /** The filter of the newest query; the filter of each query not answered yet, by its `seq`. */
  const queried = useRef('');
  const filters = useRef(new Map<number, string>());
  const lastSaid = useRef<string | undefined>(undefined);
  /** The debounce timer of the filter's query, and whether an IME composes in the filter. */
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [composing, setComposing] = useState(false);
  const strs = strings.pickers;
  const texts: ModelListStrings | undefined = strs?.models;
  const request = state.modelPickerRequest.value;
  const seen = useRef(request);
  const latest = state.modelsAnswer.value;
  // Every answer from the opening's on, up to the newest query's: the newest one shown, so that the
  // list keeps the previous answer while the newest query is out (no "Loading" between two keys).
  const answer =
    open && latest !== undefined && latest.seq >= first && latest.seq <= seq ? latest : undefined;
  // An answer without `matched` is an older host's: all models, which the page filters itself.
  const legacy = answer !== undefined && answer.matched === undefined;
  const localFilter = legacy ? filter : '';
  // The previous answer while the answer to the newest query is out: it fits no filter but an older.
  const stale = answer !== undefined && !legacy && answer.seq !== seq;
  // The filter as the host gets it: its words, one space between (a trailing space is no change).
  const words = filterWords(filter).join(' ');
  // The filter is changed and its query not out yet: the list is the answer to an older filter.
  const pending = !legacy && answer !== undefined && words !== queried.current;
  // The list is the answer to an older filter: no entry of it is chosen, kept or announced.
  const waiting = stale || pending;
  const answered = answer === undefined ? '' : (filters.current.get(answer.seq) ?? '');
  const shown = useMemo(
    () =>
      answer !== undefined && texts !== undefined
        ? filterModels(answer, localFilter, texts.notSetUp)
        : undefined,
    [answer, localFilter, texts],
  );
  const count = shown?.flat.length ?? 0;
  // The list shrank while open (a newer answer, the filter): the active entry stays in it.
  const at = Math.min(active, Math.max(0, count - 1));
  const language = state.language.value;
  // How many models match (the host says; else what the page's own filter left), and how many of
  // them the list does not show.
  const matched =
    answer?.matched ??
    (shown?.flat.reduce((sum, entry) => sum + (entry.kind === 'model' ? 1 : 0), 0) ?? 0) +
      (shown?.more ?? 0);
  const moreMatch =
    answer?.matched === undefined ? (shown?.more ?? 0) : matched - answer.models.length;
  const status = ((): ModelStatus | undefined => {
    if (!open || texts === undefined) return undefined;
    if (answer === undefined || shown === undefined)
      return { state: 'searching', text: texts.loading };
    // No models at all: the answer to no filter, or an older host's, has none.
    if (answer.models.length === 0 && (legacy || filterWords(answered).length === 0)) {
      return { state: 'no-models', text: texts.none };
    }
    if (count === 0) return { state: 'no-matches', text: texts.noMatch };
    const parts: string[] = [];
    if (moreMatch > 0) {
      parts.push(counted(texts.moreMatch, moreMatch, language, moreMatch.toLocaleString(language)));
    }
    if (answer.moreModels > 0) {
      parts.push(
        counted(
          texts.moreModels,
          answer.moreModels,
          language,
          answer.moreModels.toLocaleString(language),
        ),
      );
    }
    if (answer.moreProviders > 0 && texts.moreProviders !== undefined) {
      parts.push(
        counted(
          texts.moreProviders,
          answer.moreProviders,
          language,
          answer.moreProviders.toLocaleString(language),
        ),
      );
    }
    return parts.length > 0 ? { state: 'more', text: parts.join(' ') } : undefined;
  })();

  // The host sends the agent list with the pickers; without it (a subagent's chat, a host without
  // the pickers) there is nothing to switch: no list, no query, no Quick Pick.
  const usable = strs !== undefined && pickerAgents(state, session) !== undefined;
  const show = (from: HTMLElement | null) => {
    if (!usable) return;
    // A host without the list's strings shows its Quick Pick.
    if (texts === undefined) {
      api.postMessage({
        type: 'command',
        command: WEBVIEW_ACTIONS.selectModel.command,
        sessionID: session.id,
      });
      return;
    }
    opener.current = from;
    const next = state.modelsSeq++;
    // The query that opens the list has no filter: the host reads the catalog again for it only.
    queried.current = '';
    filters.current.clear();
    filters.current.set(next, '');
    placed.current = false;
    setFirst(next);
    setSeq(next);
    setFilter('');
    setActive(0);
    setOpen(true);
    api.postMessage({ type: 'modelsQuery', sessionID: session.id, seq: next });
  };
  const close = () => {
    setOpen(false);
    filters.current.clear();
    const back = opener.current?.isConnected ? opener.current : button.current;
    opener.current = null;
    back?.focus();
  };
  const choose = (entry: ModelEntry | undefined) => {
    close();
    if (entry === undefined) return;
    // Also the model it shows: the host compares nothing, a switch to the same model is a switch.
    api.postMessage(
      entry.kind === 'model'
        ? {
            type: 'command',
            command: WEBVIEW_ACTIONS.selectModel.command,
            sessionID: session.id,
            model: { providerID: entry.model.providerID, id: entry.model.id },
          }
        : {
            type: 'command',
            command: WEBVIEW_ACTIONS.providerLogin.command,
            sessionID: session.id,
          },
    );
  };

  // The filter takes the focus when the list opens.
  useLayoutEffect(() => {
    if (open) field.current?.focus();
  }, [open]);
  // The first answer came: the current model is the active entry (the first one if it is not
  // listed), once. Not if a filter is typed or the answer is for one, and never for a later answer
  // (the answer to a cleared filter must not move the entry the user is on).
  useLayoutEffect(() => {
    if (answer === undefined || shown === undefined || placed.current) return;
    placed.current = true;
    if (filter !== '' || answered !== '') return;
    const current = shown.flat.findIndex(
      (entry) => entry.kind === 'model' && isCurrent(entry.model, answer.current),
    );
    setActive(Math.max(0, current));
  }, [answer, shown, filter]);
  // A change of the filter is a query to the host, after a pause in the typing; the list keeps the
  // answer it has until the answer to the newest query comes. None for an older host (its answer
  // has all models, filtered here), and none while the filter is the one of the newest query.
  // Not while an IME composes (it sends the text when it ends); at most the length the host takes.
  const query = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const text = words.slice(0, MAX_MODEL_FILTER_LENGTH);
    const next = state.modelsSeq++;
    queried.current = words;
    filters.current.set(next, text);
    setSeq(next);
    api.postMessage({ type: 'modelsQuery', sessionID: session.id, seq: next, filter: text });
  };
  useEffect(() => {
    if (!open || legacy || composing || words === queried.current) return;
    timer.current = setTimeout(query, FILTER_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [open, legacy, composing, words]);
  // The queries that an answer has passed are forgotten.
  useEffect(() => {
    if (answer === undefined) return;
    for (const key of filters.current.keys()) if (key < answer.seq) filters.current.delete(key);
  }, [answer?.seq]);
  // A click outside the picker closes the list.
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
  // The header's model asks for the list (not on the first render).
  useEffect(() => {
    if (request === seen.current) return;
    seen.current = request;
    if (!usable) return;
    const from = document.activeElement;
    show(from instanceof HTMLElement && from !== document.body ? from : button.current);
    // `show` is new on every render; the request is what counts.
  }, [request]);
  // What the list says through the polite announcer of the input box (it is no live region), once
  // per answer that changes it: "12 models", with how many more are cut when some are ("500 models
  // 19,500 more ..."), or "No model matches the filter." (issue 218). Not "Loading", which passes at
  // once, and not the answer a newer query is out for. Without the count's text (an older host)
  // only what the status line says.
  const saying = ((): string | undefined => {
    if (!open || texts === undefined || answer === undefined || waiting) return undefined;
    if (status?.state === 'no-models' || status?.state === 'no-matches') return status.text;
    const total =
      texts.count === undefined
        ? undefined
        : counted(texts.count, matched, language, matched.toLocaleString(language));
    const text = [total, status?.text].filter((part) => part !== undefined).join(' ');
    return text === '' ? undefined : text;
  })();
  useEffect(() => {
    if (!open) {
      lastSaid.current = undefined;
      return;
    }
    if (saying === undefined || saying === lastSaid.current) return;
    lastSaid.current = saying;
    state.inputSaid.value = { text: saying, count: state.inputSaid.peek().count + 1 };
  }, [state, open, saying]);

  if (!usable) return null;
  const label = session.modelLabel ?? session.model ?? strs.noModel;
  // "Model: Claude Sonnet 5.5 (Anthropic)": the provider only where the catalog names it.
  const full = format(
    strs.modelCurrent,
    session.provider === undefined ? label : `${label} (${session.provider})`,
  );
  const activeEntry = shown?.flat[at];
  const current = answer?.current;
  return (
    <div {...elementProps('chat.model-select')} ref={root} class="oc-picker oc-picker-model">
      <button
        {...elementProps('chat.model-picker', open ? 'expanded' : undefined)}
        ref={button}
        class="oc-picker-button"
        type="button"
        aria-haspopup={texts === undefined ? 'dialog' : 'listbox'}
        aria-expanded={texts === undefined ? undefined : open ? 'true' : 'false'}
        aria-controls={open && count > 0 ? MODEL_LIST_ID : undefined}
        aria-label={full}
        title={`${full}\n${strs.appliesLater}`}
        onClick={() => (open ? close() : show(button.current))}
        onKeyDown={(event) => {
          if (open || texts === undefined) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show(button.current);
          }
        }}
      >
        <Codicon id="chat.model-picker-icon" name="sparkle" />
        <span {...elementProps('chat.model-picker-text')} class="oc-picker-text">
          {label}
        </span>
        <Codicon
          id="chat.model-picker-chevron-icon"
          name="chevron-down"
          extra="oc-picker-chevron"
        />
      </button>
      {open && texts !== undefined && (
        // A press in the list (an entry, its scroll bar, a heading) leaves the focus in the filter.
        <div
          {...elementProps('chat.model-popup')}
          class="oc-dropdown oc-model-popup"
          onMouseDown={(event) => {
            if (event.target !== field.current) event.preventDefault();
          }}
        >
          <input
            {...elementProps('chat.model-filter')}
            ref={field}
            class="oc-form-input oc-model-filter"
            type="text"
            role="combobox"
            autocomplete="off"
            spellcheck={false}
            aria-autocomplete="list"
            aria-expanded={count > 0 ? 'true' : 'false'}
            aria-controls={count > 0 ? MODEL_LIST_ID : undefined}
            aria-activedescendant={activeEntry ? modelOptionId(activeEntry) : undefined}
            aria-label={texts.filter}
            placeholder={texts.filter}
            value={filter}
            // The host drops a longer filter: a paste is cut here, not left "Loading".
            maxLength={MAX_MODEL_FILTER_LENGTH}
            onInput={(event) => {
              setFilter(event.currentTarget.value);
              setActive(0);
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={(event) => {
              setFilter(event.currentTarget.value);
              setComposing(false);
            }}
            onKeyDown={(event) => {
              // An IME composes: its keys belong to it.
              if (event.isComposing || event.keyCode === 229) return;
              const move = MODEL_MOVES[event.key];
              if (move !== undefined) {
                // The entries of the answer to an older filter are not the ones the filter has now.
                if (!waiting) setActive(moved(move, at, count));
              } else if (event.key === 'Enter') {
                // The entry of the previous answer is none the filter has now: ask now, choose on the
                // next Enter, when the answer is there.
                if (waiting) {
                  if (pending) query();
                } else if (activeEntry !== undefined) choose(activeEntry);
              } else if (event.key === 'Escape' || (event.key === 'Tab' && event.shiftKey)) {
                close();
              } else return;
              // Neither the page nor VS Code sees them: Enter sends nothing, Escape stops nothing.
              event.preventDefault();
              event.stopPropagation();
            }}
            onBlur={(event) => {
              // The focus left the picker (Tab, another part of the page or of VS Code): it closes.
              const next = event.relatedTarget;
              if (next instanceof Node && root.current?.contains(next)) return;
              setOpen(false);
            }}
          />
          {shown !== undefined && count > 0 && (
            <Listbox
              ids={{
                list: 'chat.model-list',
                option: 'chat.model-option',
                group: 'chat.model-group',
                groupLabel: 'chat.model-group-label',
                groupOptions: 'chat.model-group-options',
              }}
              id={MODEL_LIST_ID}
              label={texts.list}
              listClass="oc-listbox oc-model-list"
              optionClass="oc-listbox-option oc-model-option"
              groups={shown.groups.map((group) => ({
                key: group.key,
                label: group.label,
                options: group.entries,
              }))}
              active={at}
              optionId={modelOptionId}
              keyOf={(entry) =>
                entry.kind === 'model'
                  ? `m:${modelKey(entry.model)}`
                  : `l:${entry.provider.providerID}`
              }
              optionElement={(entry) =>
                entry.kind === 'model' ? 'chat.model-option' : 'chat.model-login-option'
              }
              optionDescribedBy={(entry) => `${modelOptionId(entry)}-description`}
              // The combobox pattern, as the completion popup: the active entry is the selected one;
              // the current model says so in its name and has the check mark.
              selected={(_, index) => index === at}
              onHover={setActive}
              onChoose={(index) => choose(shown.flat[index])}
              keepFocus
              render={(entry) => (
                <>
                  <span {...elementProps('chat.model-option-mark')} class="oc-listbox-mark">
                    {entry.kind === 'model' && isCurrent(entry.model, current) && (
                      <Codicon id="chat.model-check-icon" name="check" />
                    )}
                  </span>
                  <span {...elementProps('chat.model-option-text')} class="oc-model-option-text">
                    {/* Its name, for screen readers only: "Claude Sonnet 5.5, Anthropic, current". The
                    visible name and the description are hidden from them, so the name is no more
                    than this (the description is the option's description, aria-describedby). */}
                    <span {...elementProps('chat.model-option-name')} class="oc-visually-hidden">
                      {entry.kind === 'model'
                        ? format(
                            isCurrent(entry.model, current) ? texts.optionCurrent : texts.option,
                            entry.model.name,
                            entry.model.provider,
                          )
                        : entry.provider.name}
                    </span>
                    <span
                      {...elementProps('chat.model-option-label')}
                      class="oc-picker-wrap"
                      aria-hidden="true"
                    >
                      {entry.kind === 'model' ? entry.model.name : entry.provider.name}
                    </span>
                    <span
                      {...elementProps('chat.model-option-description')}
                      id={`${modelOptionId(entry)}-description`}
                      aria-hidden="true"
                      class="oc-picker-description"
                    >
                      {entry.kind === 'login' ? texts.login : modelDescription(entry.model)}
                    </span>
                  </span>
                </>
              )}
            />
          )}
          {status !== undefined && (
            <p {...elementProps('chat.model-status', status.state)} class="oc-model-status">
              {status.text}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The model and the agent of the header (SPEC-CHAT-02, SPEC-CFG-07): buttons that open the pickers
 * of the toolbar, each with a label for screen readers; the "·" between them is the style sheet's,
 * read as a comma. Without the pickers' strings they are plain text, as before.
 */
export function HeaderMeta({ state, session, strings, api }: PickerProps) {
  if (session.model === undefined && session.agent === undefined) return null;
  // Buttons only where the host has the pickers: its strings and its agent list.
  const pickers = strings.pickers !== undefined && pickerAgents(state, session) !== undefined;
  const model = session.modelLabel ?? session.model;
  const text = (
    id: 'chat.model-label' | 'chat.agent-label' | 'chat.provider-label',
    label: string,
  ) => (
    <span {...elementProps(id)} class="oc-visually-hidden">
      {label}{' '}
    </span>
  );
  // "Anthropic · Claude Sonnet 5.5 · Build" (issue 202): the provider is plain text, before the model.
  const providerLabel = strings.toolbar?.provider;
  return (
    <span {...elementProps('chat.model-agent')} class="oc-header-meta">
      {model !== undefined && session.provider !== undefined && providerLabel !== undefined && (
        <span {...elementProps('chat.provider')} class="oc-meta-item">
          {text('chat.provider-label', providerLabel)}
          {session.provider}
        </span>
      )}
      {model !== undefined &&
        (pickers ? (
          <button
            {...elementProps('chat.model')}
            class="oc-meta-item oc-meta-button"
            type="button"
            aria-haspopup={strings.pickers?.models === undefined ? 'dialog' : 'listbox'}
            title={model}
            onClick={() => {
              // The toolbar's model list (issue 204); a host without its strings shows its Quick Pick.
              if (strings.pickers?.models !== undefined) {
                state.modelPickerRequest.value++;
                return;
              }
              api.postMessage({
                type: 'command',
                command: WEBVIEW_ACTIONS.selectModel.command,
                sessionID: session.id,
              });
            }}
          >
            {text('chat.model-label', strings.model)}
            {model}
          </button>
        ) : (
          <span {...elementProps('chat.model')} class="oc-meta-item">
            {text('chat.model-label', strings.model)}
            {model}
          </span>
        ))}
      {session.agent !== undefined &&
        (pickers ? (
          <button
            {...elementProps('chat.agent')}
            class="oc-meta-item oc-meta-button"
            type="button"
            aria-haspopup="listbox"
            title={agentLabel(session.agent)}
            onClick={() => state.agentPickerRequest.value++}
          >
            {text('chat.agent-label', strings.agent)}
            {agentLabel(session.agent)}
          </button>
        ) : (
          <span {...elementProps('chat.agent')} class="oc-meta-item">
            {text('chat.agent-label', strings.agent)}
            {agentLabel(session.agent)}
          </span>
        ))}
    </span>
  );
}
