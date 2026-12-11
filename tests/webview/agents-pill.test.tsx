// @vitest-environment jsdom
// SPEC-SUB-04, FR-SUB-01, FR-SUB-02, FR-UI-01 (issue 301): the "N agents" pill of the input toolbar
// and the list of the running subagents, in the app. 0, 1, 5, 50 and 1,000 running subagents; depth
// 1, 2 and 10; a name and a task of 260 characters; the list open while one ends, while all end and
// while a new one starts; the focus back to the pill; the keyboard only; the German plurals.
import { act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewRunningAgent,
  ViewSession,
} from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import de from '../../l10n/bundle.l10n.de.json';
import { start } from '../../src/webview/app';
import { agentsText, MAX_AGENTS_SHOWN, shortCount } from '../../src/webview/agents';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);
const deStrings = chatStrings((key, ...args) =>
  ((de as Record<string, string>)[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
    String(args[Number(index)]),
  ),
);

const row = (index: number, extra: Partial<ViewRunningAgent> = {}): ViewRunningAgent => ({
  id: `ses_c${String(index)}`,
  agent: 'explore',
  task: `Task ${String(index)}`,
  status: 'working',
  level: 1,
  ...extra,
});

/** A session with `count` running subagents, `rows` of them listed. */
const running = (count: number, rows: ViewRunningAgent[], waiting = 0): Partial<ViewSession> => ({
  subagents: count,
  runningAgents: {
    rows,
    ...(count > rows.length ? { more: count - rows.length } : {}),
    ...(waiting > 0 ? { waiting } : {}),
  },
});
const rowsOf = (count: number): ViewRunningAgent[] =>
  Array.from({ length: count }, (_, index) => row(index));

const view = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Agents',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  ...extra,
});

const init = (
  session: ViewSession,
  texts: ChatStrings = strings,
  language = 'en',
): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language,
  strings: texts,
  theme: 'dark',
  session,
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
});

describe('the agents pill and the list of the running subagents (SPEC-SUB-04, issue 301)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const open = async (session: ViewSession, texts?: ChatStrings, language?: string) => {
    stop = start(api, root);
    await host(init(session, texts, language));
  };
  const patch = (extra: Partial<ViewSession>) =>
    host({ type: 'patch', protocol: PROTOCOL, session: view(extra) });
  const pill = () => root.querySelector<HTMLElement>('[data-oc-id="chat.agents-button"]');
  const list = () => root.querySelector<HTMLElement>('[data-oc-id="chat.agents-list"]');
  const options = () => [...root.querySelectorAll<HTMLElement>('[role="option"]')];
  const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const active = () =>
    options().findIndex((option) => option.getAttribute('data-oc-state') === 'active');
  const text = () => byId('chat.agents-text')[0]?.textContent;
  const key = (target: Element | null, name: string, shift = false) =>
    fireEvent.keyDown(target ?? document.body, { key: name, shiftKey: shift });
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command');

  beforeEach(() => {
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
  });

  describe('the pill', () => {
    it('is not there at 0, with no count, for a count that is none, and for a host without its texts', async () => {
      await open(view());
      expect(pill()).toBeNull();
      for (const subagents of [0, -1, Number.NaN, undefined]) {
        await patch({ subagents });
        expect(pill(), String(subagents)).toBeNull();
      }
      // The texts are the host's: without them there is no pill (the activity row still says it).
      const bare: ChatStrings = { ...strings };
      delete bare.agents;
      stop?.();
      root.replaceChildren();
      await open(view({ subagents: 3 }), bare);
      expect(pill()).toBeNull();
      // And not for a session the page does not know.
      stop?.();
      root.replaceChildren();
      await open(view({ subagents: 3, presence: 'deleted' }));
      expect(pill()).toBeNull();
    });

    it.each([
      [1, '1 agent'],
      [2, '2 agents'],
      [5, '5 agents'],
      [50, '50 agents'],
      [999, '999 agents'],
      [1000, '999+ agents'],
      [123_456, '999+ agents'],
    ])('%i running: "%s", before the usage in the status slot', async (count, label) => {
      await open(view({ subagents: count, ...running(count, rowsOf(Math.min(count, 5))) }));
      expect(text()).toBe(label);
      expect(pill()?.getAttribute('aria-label')).toBe(label);
      expect(pill()?.getAttribute('aria-haspopup')).toBe('listbox');
      expect(pill()?.getAttribute('aria-expanded')).toBe('false');
      expect(byId('chat.agents-icon')).toHaveLength(1);
      // The number alone, for the narrow layout (the style sheet shows one of the two).
      expect(byId('chat.agents-count')[0]?.textContent).toBe(shortCount(count));
      expect(byId('chat.agents-bell-icon')).toHaveLength(0);
      // The activity row does not repeat it, and Stop stays in the toolbar.
      expect(byId('chat.activity')).toHaveLength(0);
      expect(byId('chat.stop')).toHaveLength(1);
      const status = byId('chat.input-status')[0];
      expect(status?.firstElementChild?.getAttribute('data-oc-id')).toBe('chat.agents');
    });

    it('the German plurals: "1 Agent", "2 Agenten", "999+ Agenten"', async () => {
      await open(view({ subagents: 1, ...running(1, rowsOf(1)) }), deStrings, 'de');
      expect(text()).toBe('1 Agent');
      for (const [count, label] of [
        [2, '2 Agenten'],
        [21, '21 Agenten'],
        [1000, '999+ Agenten'],
      ] as const) {
        await patch({ subagents: count, ...running(count, rowsOf(2)) });
        expect(text(), String(count)).toBe(label);
      }
      expect(agentsText(1, deStrings.agents!, 'de')).toBe('1 Agent');
      expect(agentsText(0, deStrings.agents!, 'de')).toBe('0 Agenten');
      expect(MAX_AGENTS_SHOWN).toBe(999);
    });

    it('a bell and "N are waiting for you" in its name while one waits', async () => {
      await open(
        view({
          subagents: 3,
          ...running(3, [row(0), row(1, { status: 'waiting' }), row(2, { status: 'waiting' })], 2),
        }),
      );
      expect(pill()?.getAttribute('aria-label')).toBe('3 agents, 2 are waiting for you');
      expect(pill()?.getAttribute('title')).toMatch(/^3 agents, 2 are waiting for you\n/);
      expect(byId('chat.agents-bell-icon')).toHaveLength(1);
      await patch({ subagents: 3, ...running(3, rowsOf(3)) });
      expect(pill()?.getAttribute('aria-label')).toBe('3 agents');
      expect(byId('chat.agents-bell-icon')).toHaveLength(0);
    });

    it('the waiting text has its singular too: "1 is waiting for you", German "1 wartet auf Sie"', async () => {
      await open(view({ subagents: 3, ...running(3, rowsOf(3), 1) }));
      expect(pill()?.getAttribute('aria-label')).toBe('3 agents, 1 is waiting for you');
      stop?.();
      root.replaceChildren();
      await open(view({ subagents: 3, ...running(3, rowsOf(3), 1) }), deStrings, 'de');
      expect(pill()?.getAttribute('aria-label')).toBe('3 Agenten, 1 wartet auf Sie');
      await patch({ subagents: 3, ...running(3, rowsOf(3), 2) });
      expect(pill()?.getAttribute('aria-label')).toBe('3 Agenten, 2 warten auf Sie');
      await patch({ subagents: 1500, ...running(1500, rowsOf(2), 1000) });
      expect(pill()?.getAttribute('aria-label')).toBe('999+ Agenten, 999+ warten auf Sie');
    });

    it('goes when the last one ends, and comes back with a new one', async () => {
      await open(view({ subagents: 1, ...running(1, rowsOf(1)) }));
      expect(pill()).not.toBeNull();
      await patch({ subagents: 0, runningAgents: undefined });
      expect(pill()).toBeNull();
      await patch({ subagents: 2, ...running(2, rowsOf(2)) });
      expect(text()).toBe('2 agents');
    });

    it('goes while it has the focus: the focus moves to the input box, not to the page', async () => {
      await open(view({ subagents: 1, ...running(1, rowsOf(1)) }));
      pill()?.focus();
      expect(document.activeElement).toBe(pill());
      await patch({ subagents: 0, runningAgents: undefined });
      expect(pill()).toBeNull();
      expect(document.activeElement).toBe(byId('chat.input')[0]);
      // Not while the focus is somewhere else: it stays where it is.
      await patch({ subagents: 1, ...running(1, rowsOf(1)) });
      const other = document.createElement('button');
      document.body.append(other);
      other.focus();
      await patch({ subagents: 0, runningAgents: undefined });
      expect(document.activeElement).toBe(other);
      other.remove();
    });
  });

  describe('the list', () => {
    it.each([
      ['a click', (target: HTMLElement) => fireEvent.click(target)],
      ['Down', (target: HTMLElement) => key(target, 'ArrowDown')],
      ['Up', (target: HTMLElement) => key(target, 'ArrowUp')],
    ])('opens with %s, takes the focus and names the pill expanded', async (_, act1) => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      expect(list()).toBeNull();
      act1(pill()!);
      expect(list()).not.toBeNull();
      expect(document.activeElement).toBe(list());
      expect(list()?.getAttribute('role')).toBe('listbox');
      expect(list()?.getAttribute('aria-label')).toBe('Running subagents');
      expect(pill()?.getAttribute('aria-expanded')).toBe('true');
      expect(pill()?.getAttribute('data-oc-state')).toBe('expanded');
      expect(options()).toHaveLength(2);
      expect(active()).toBe(0);
    });

    it('marks the active row selected, as the other popups do, and no other', async () => {
      await open(view({ subagents: 3, ...running(3, rowsOf(3)) }));
      fireEvent.click(pill()!);
      const marked = () =>
        options()
          .map((option, index) => (option.getAttribute('aria-selected') === 'true' ? index : -1))
          .filter((index) => index >= 0);
      expect(marked()).toEqual([0]);
      key(list(), 'End');
      expect(marked()).toEqual([2]);
      // The note that none are left is no row to choose: nothing is selected.
      await patch({ subagents: 0, runningAgents: undefined });
      expect(options()).toHaveLength(1);
      expect(marked()).toEqual([]);
    });

    it('a button: Enter and Space open it as a click does', async () => {
      await open(view({ subagents: 1, ...running(1, rowsOf(1)) }));
      // A button answers Enter and Space with a click; jsdom does not, so the click stands for both.
      expect(pill()?.tagName).toBe('BUTTON');
      expect(pill()?.getAttribute('type')).toBe('button');
      fireEvent.click(pill()!);
      expect(list()).not.toBeNull();
      // A second click closes it.
      fireEvent.click(pill()!);
      expect(list()).toBeNull();
    });

    it.each([1, 5, 50])('%i running: one row each with agent, task and status', async (count) => {
      await open(view({ subagents: count, ...running(count, rowsOf(count)) }));
      fireEvent.click(pill()!);
      expect(options()).toHaveLength(count);
      expect(byId('chat.agents-option-agent')[0]?.textContent).toBe('explore');
      expect(byId('chat.agents-option-task')[0]?.textContent).toBe('Task 0');
      expect(byId('chat.agents-option-status')[0]?.textContent).toBe('Working...');
      expect(byId('chat.agents-option-icon')).toHaveLength(count);
      expect(byId('chat.agents-more')).toHaveLength(0);
    });

    it('1,000 running: 200 rows and "and 800 more", which runs the Status Bar Quick Pick', async () => {
      await open(view({ subagents: 1000, ...running(1000, rowsOf(200)) }));
      fireEvent.click(pill()!);
      expect(options()).toHaveLength(201);
      expect(byId('chat.agents-more')[0]?.textContent).toBe('and 800 more');
      key(list(), 'End');
      expect(options().at(-1)?.getAttribute('data-oc-id')).toBe('chat.agents-more');
      expect(active()).toBe(200);
      posted = [];
      key(list(), 'Enter');
      expect(commands()).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.showSessions.command, sessionID: 'ses_a' },
      ]);
      expect(list()).toBeNull();
    });

    it.each([
      [1, [1]],
      [2, [1, 2]],
      [10, [1, 2, 3, 3, 3, 3, 3, 3, 3, 3]],
    ])(
      'depth %i: indented by the level, three at most, the level in words for screen readers',
      async (depth, levels) => {
        const rows = levels.map((level, index) => row(index, { level }));
        await open(view({ subagents: depth, ...running(depth, rows) }));
        fireEvent.click(pill()!);
        const classes = byId('chat.agents-option-row').map(
          (each) => /oc-agents-level-(\d)/.exec(each.className)?.[1],
        );
        expect(classes).toEqual(levels.map(String));
        // "Level 2" and "Level 3" are read; the first level needs no word.
        expect(byId('chat.agents-option-level').map((each) => each.textContent)).toEqual(
          levels.filter((level) => level > 1).map((level) => `Level ${String(level)}`),
        );
      },
    );

    // The tree connector "╰" (issue 327) is CSS (agents.css): jsdom draws no pseudo-element, so these
    // check that it is no content of the DOM, which a screen reader would read; the drawn connector
    // (content, colour, place at 320 px) is checked in the E2E fixture `agents-pill`.
    it.each([1, 5, 50])(
      '%i rows: every row has the connector class, no text of it, and its accessible text is unchanged',
      async (count) => {
        const rows = Array.from({ length: count }, (_, index) =>
          row(index, { level: (index % 3) + 1 }),
        );
        await open(view({ subagents: count, ...running(count, rows) }));
        fireEvent.click(pill()!);
        const rowElements = byId('chat.agents-option-row');
        expect(rowElements).toHaveLength(count);
        for (const [index, each] of rowElements.entries()) {
          expect(each.classList.contains('oc-agents-row')).toBe(true);
          expect(each.textContent).not.toContain('╰');
          expect(each.querySelector('img, svg')).toBeNull();
          // The agent, the level in words (from the second level), the task, the status.
          const level = (index % 3) + 1;
          expect(each.textContent).toBe(
            `explore${level > 1 ? `Level ${String(level)}` : ''}Task ${String(index)}Working...`,
          );
        }
      },
    );

    it('a row of level 3 (the cap of any depth) keeps its indent and connector; a task and an agent of 300 characters stay whole', async () => {
      const agent = 'A'.repeat(300);
      const task = 'T'.repeat(300);
      await open(
        view({
          subagents: 2,
          ...running(2, [row(0, { level: 3, agent, task }), row(1, { level: 3 })]),
        }),
      );
      fireEvent.click(pill()!);
      const rowElements = byId('chat.agents-option-row');
      expect(rowElements.map((each) => each.className)).toEqual([
        'oc-agents-row oc-agents-level-3',
        'oc-agents-row oc-agents-level-3',
      ]);
      expect(rowElements[0]?.textContent).not.toContain('╰');
      expect(byId('chat.agents-option-agent')[0]?.textContent).toBe(agent);
      expect(byId('chat.agents-option-task')[0]?.textContent).toBe(task);
    });

    it('260 characters of agent and task are text: whole, one text node, never markup', async () => {
      const agent = `<img src=x onerror=alert(1)>${'A'.repeat(232)}`;
      const task = `<b>bold</b>${'T'.repeat(249)}`;
      expect(agent).toHaveLength(260);
      expect(task).toHaveLength(260);
      await open(view({ subagents: 1, ...running(1, [row(0, { agent, task })]) }));
      fireEvent.click(pill()!);
      const name = byId('chat.agents-option-agent')[0];
      expect(name?.textContent).toBe(agent);
      expect(name?.childNodes).toHaveLength(1);
      expect(byId('chat.agents-option-task')[0]?.textContent).toBe(task);
      expect(list()?.querySelector('img, b')).toBeNull();
      // Hidden characters arrive as the host's escapes and stay as they are.
      await patch({
        subagents: 1,
        ...running(1, [row(0, { agent: 'x\\u{202E}y', task: 'a\\u{2066}b' })]),
      });
      expect(byId('chat.agents-option-agent')[0]?.textContent).toBe('x\\u{202E}y');
    });

    it('a row without an agent says "Subagent", without a task has none, a waiting one has a bell', async () => {
      await open(
        view({
          subagents: 2,
          ...running(
            2,
            [{ id: 'ses_n', status: 'working', level: 1 }, row(1, { status: 'waiting' })],
            1,
          ),
        }),
      );
      fireEvent.click(pill()!);
      expect(byId('chat.agents-option-agent')[0]?.textContent).toBe('Subagent');
      expect(byId('chat.agents-option-task')).toHaveLength(1);
      expect(byId('chat.agents-option-status').map((each) => each.textContent)).toEqual([
        'Working...',
        'Waiting for you',
      ]);
      expect(list()?.getAttribute('aria-label')).toBe('Running subagents, 1 is waiting for you');
    });

    it('the running time of a row, from the start the host sent', async () => {
      await open(
        view({
          subagents: 2,
          ...running(2, [row(0, { since: Date.now() - 67_000 }), row(1)]),
        }),
      );
      fireEvent.click(pill()!);
      const times = byId('chat.agents-option-time');
      expect(times).toHaveLength(1);
      expect(times[0]?.textContent).toMatch(/^1 min \d+ s$/);
    });
  });

  describe('opening a subagent', () => {
    it('a click on a row posts its session ID, nothing else, and closes the list', async () => {
      await open(view({ subagents: 3, ...running(3, rowsOf(3)) }));
      fireEvent.click(pill()!);
      posted = [];
      fireEvent.click(options()[1]!);
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.openAgent.command,
          sessionID: 'ses_a',
          child: 'ses_c1',
        },
      ]);
      expect(list()).toBeNull();
      expect(document.activeElement).toBe(pill());
    });

    it('the keyboard only: the pill, Down, Down, Enter opens the third; Space too', async () => {
      await open(view({ subagents: 3, ...running(3, rowsOf(3)) }));
      pill()!.focus();
      fireEvent.click(pill()!);
      key(list(), 'ArrowDown');
      key(list(), 'ArrowDown');
      expect(active()).toBe(2);
      key(list(), 'ArrowDown');
      expect(active()).toBe(2);
      key(list(), 'Home');
      expect(active()).toBe(0);
      key(list(), 'ArrowUp');
      expect(active()).toBe(0);
      key(list(), 'End');
      posted = [];
      key(list(), 'Enter');
      expect(commands()).toMatchObject([{ child: 'ses_c2' }]);
      fireEvent.click(pill()!);
      key(list(), 'ArrowDown');
      posted = [];
      key(list(), ' ');
      expect(commands()).toMatchObject([{ child: 'ses_c1' }]);
    });

    it('the pointer moves the active row', async () => {
      await open(view({ subagents: 3, ...running(3, rowsOf(3)) }));
      fireEvent.click(pill()!);
      fireEvent.mouseMove(options()[2]!, { movementX: 3, movementY: 2 });
      expect(active()).toBe(2);
    });
  });

  describe('closing', () => {
    it('Escape closes it and the focus goes back to the pill', async () => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      fireEvent.click(pill()!);
      key(list(), 'Escape');
      expect(list()).toBeNull();
      expect(document.activeElement).toBe(pill());
      expect(pill()?.getAttribute('aria-expanded')).toBe('false');
      expect(commands()).toEqual([]);
    });

    it('Shift+Tab closes it, the focus on the pill; Tab moves on and the list closes as the focus leaves', async () => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      fireEvent.click(pill()!);
      key(list(), 'Tab', true);
      expect(list()).toBeNull();
      expect(document.activeElement).toBe(pill());
      fireEvent.click(pill()!);
      // Tab is left to the browser, which moves the focus out: the blur closes the list.
      const outside = document.createElement('button');
      root.append(outside);
      await act(() => outside.focus());
      expect(list()).toBeNull();
      expect(commands()).toEqual([]);
    });

    it('a click outside closes it, a click inside the pill does not close it twice', async () => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      fireEvent.click(pill()!);
      expect(list()).not.toBeNull();
      fireEvent.mouseDown(document.body);
      expect(list()).toBeNull();
      expect(commands()).toEqual([]);
    });

    it('does not open another subagent from a key it does not know', async () => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      fireEvent.click(pill()!);
      for (const name of ['a', 'Shift', 'PageDown', 'ArrowLeft']) key(list(), name);
      expect(list()).not.toBeNull();
      expect(commands()).toEqual([]);
    });
  });

  describe('live', () => {
    it('a subagent that ends leaves the open list; the active row stays on its subagent', async () => {
      await open(view({ subagents: 3, ...running(3, rowsOf(3)) }));
      fireEvent.click(pill()!);
      key(list(), 'ArrowDown');
      key(list(), 'ArrowDown');
      expect(options()[active()]?.textContent).toContain('Task 2');
      await patch({ subagents: 2, ...running(2, rowsOf(3).slice(1)) });
      expect(options()).toHaveLength(2);
      expect(options()[active()]?.textContent).toContain('Task 2');
      expect(text()).toBe('2 agents');
      expect(document.activeElement).toBe(list());
    });

    it('the active row that ends: the place it had, the next one moves up', async () => {
      await open(view({ subagents: 3, ...running(3, rowsOf(3)) }));
      fireEvent.click(pill()!);
      key(list(), 'ArrowDown');
      await patch({ subagents: 2, ...running(2, [row(0), row(2)]) });
      expect(options()[active()]?.textContent).toContain('Task 2');
      // The last row ends while it is active: the last one left.
      key(list(), 'End');
      await patch({ subagents: 1, ...running(1, [row(0)]) });
      expect(options()).toHaveLength(1);
      expect(active()).toBe(0);
    });

    it('a new one starts while it is open: it joins, the active row stays', async () => {
      await open(view({ subagents: 1, ...running(1, rowsOf(1)) }));
      fireEvent.click(pill()!);
      await patch({ subagents: 2, ...running(2, [row(0), row(1, { level: 2 })]) });
      expect(options()).toHaveLength(2);
      expect(active()).toBe(0);
      expect(text()).toBe('2 agents');
      expect(byId('chat.agents-option-level')).toHaveLength(1);
    });

    it('a subagent starts waiting while it is open: the bell, the name, the row', async () => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      fireEvent.click(pill()!);
      await patch({ subagents: 2, ...running(2, [row(0), row(1, { status: 'waiting' })], 1) });
      expect(byId('chat.agents-bell-icon')).toHaveLength(1);
      expect(byId('chat.agents-option-status')[1]?.textContent).toBe('Waiting for you');
      expect(options()).toHaveLength(2);
    });

    it('all end while it is open: "No subagents are working", no choice; Escape goes to the input box', async () => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      fireEvent.click(pill()!);
      await patch({ subagents: 0, runningAgents: undefined });
      expect(list()).not.toBeNull();
      const none = byId('chat.agents-empty');
      expect(none).toHaveLength(1);
      expect(none[0]?.textContent).toBe('No subagents are working');
      expect(none[0]?.getAttribute('aria-disabled')).toBe('true');
      expect(options()).toHaveLength(1);
      // It is no choice: a click, Enter and Space open nothing.
      posted = [];
      fireEvent.click(none[0]!);
      key(list(), 'Enter');
      key(list(), ' ');
      expect(commands()).toEqual([]);
      expect(list()).not.toBeNull();
      key(list(), 'Escape');
      expect(list()).toBeNull();
      expect(pill()).toBeNull();
      expect(document.activeElement).toBe(byId('chat.input')[0]);
    });

    it('the session goes while the list is open: the list closes with it', async () => {
      await open(view({ subagents: 2, ...running(2, rowsOf(2)) }));
      fireEvent.click(pill()!);
      await patch({ presence: 'deleted', subagents: 2, ...running(2, rowsOf(2)) });
      expect(list()).toBeNull();
      expect(pill()).toBeNull();
    });
  });
});
