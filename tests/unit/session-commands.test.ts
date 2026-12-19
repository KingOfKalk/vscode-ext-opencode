// SPEC-SES-02, -04, SPEC-SES-06: `opencode.session.new`, `opencode.session.open`,
// `opencode.session.quickPick` and the command the welcome content uses to open the user guide,
// with the stand-in `vscode`.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { Connection } from '../../src/api/connection';
import { OpenCodeError } from '../../src/api/errors';
import type { RunningInstance } from '../../src/instance/process';
import type { Logger } from '../../src/log/logger';
import { SessionOpeners } from '../../src/sessions/actions';
import {
  DOUBLE_CLICK_MS,
  escapeCodicons,
  registerSessionCommands,
  SELECTION_WAIT_MS,
} from '../../src/sessions/commands';
import type { PickEntry } from '../../src/ui/sessionOverview';
import type { SessionRow } from '../../src/ui/sessionRows';
import { commands, mock } from './vscode-mock';

const row = (id: string, label: string, statusText: string): SessionRow => ({
  id,
  kind: 'root',
  parentID: undefined,
  childCount: 0,
  label,
  description: '· 5 min',
  status: 'idle',
  statusText,
  icon: 'circle-outline',
  color: undefined,
  tooltip: '',
  accessibleLabel: `${label}, ${statusText}`,
});

describe('session commands', () => {
  let createSession: Mock<(body: unknown) => Promise<unknown>>;
  let ensureInstance: Mock<() => Promise<RunningInstance | undefined>>;
  let openGuide: Mock<(section: string) => Promise<void>>;
  let opened: string[];
  let targets: (string | undefined)[];
  let revealed: string[];
  /** open and reveal in the order they happened. */
  let order: string[];
  let entries: PickEntry[];
  let logger: { info: Mock<(message: string) => void>; warn: Mock<(message: string) => void> };
  let rows: SessionRow[];
  /** The selected row of the view, and the clock of the double click. */
  let selected: string | undefined;
  /** Told when the selection of the view changes (`focusedRow`). */
  let selectionListeners: Set<() => void>;
  let clock: number;
  /** How long the open of a row command (`keep`) takes; 0: at once. */
  let keepOpenMs: number;
  let client: { createSession: typeof createSession } | undefined;

  const run = (command: string, ...args: unknown[]) => {
    const handler = mock.commands.get(command);
    if (!handler) throw new Error(`${command} is not registered`);
    return handler(...args);
  };

  beforeEach(() => {
    mock.reset();
    createSession = vi
      .fn<(body: unknown) => Promise<unknown>>()
      .mockResolvedValue({ id: 'ses_new' });
    client = { createSession };
    ensureInstance = vi
      .fn<() => Promise<RunningInstance | undefined>>()
      .mockResolvedValue({ url: 'http://127.0.0.1:1' } as RunningInstance);
    openGuide = vi.fn<(section: string) => Promise<void>>().mockResolvedValue(undefined);
    logger = { info: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() };
    rows = [row('a', 'Alpha', 'Working'), row('b', 'Beta', 'Idle')];
    opened = [];
    targets = [];
    selected = undefined;
    selectionListeners = new Set();
    clock = 1_000_000;
    revealed = [];
    order = [];
    entries = [];
    keepOpenMs = 0;
    const openers = new SessionOpeners();
    openers.register((id, target) => {
      const open = () => {
        opened.push(id);
        order.push(`open ${id}`);
        targets.push(target);
      };
      // A chat editor that takes a moment to show (`keepOpenMs`), for the order of a key's open.
      if (target !== 'keep' || keepOpenMs === 0) {
        open();
        return;
      }
      order.push(`start keep ${id}`);
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          open();
          resolve();
        }, keepOpenMs),
      );
    });
    registerSessionCommands({
      connection: {
        get client() {
          return client;
        },
      } as unknown as Connection,
      openers,
      logger: logger as unknown as Logger,
      rootFolder: () => '/work/api',
      ensureInstance,
      rows: () => rows,
      pickEntries: () => entries,
      reveal: (id) => {
        revealed.push(id);
        order.push(`reveal ${id}`);
      },
      selectedSessionID: () => selected,
      onDidChangeSelection: (listener) => {
        selectionListeners.add(listener);
        return { dispose: () => selectionListeners.delete(listener) };
      },
      now: () => clock,
      openGuide,
    });
  });

  it('registers the four commands', () => {
    expect([...mock.commands.keys()].sort()).toEqual([
      'opencode.guide.open',
      'opencode.session.new',
      'opencode.session.open',
      'opencode.session.quickPick',
    ]);
  });

  describe('opencode.session.new (SPEC-SES-02 AC-1, SPEC-INST-12)', () => {
    it('starts the instance, creates the session in the session root folder and opens it', async () => {
      await run('opencode.session.new');
      expect(ensureInstance).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledExactlyOnceWith({
        location: { directory: '/work/api' },
      });
      expect(opened).toEqual(['ses_new']);
      expect(mock.notifications).toEqual([]);
    });

    it('starts the session with the default review mode of the setting (SPEC-CHG-11, FR-CHG-17.1), read at each creation', async () => {
      let review: 'perTask' | 'none' = 'none';
      registerSessionCommands({
        connection: { client } as unknown as Connection,
        openers: new SessionOpeners(),
        logger: logger as unknown as Logger,
        rootFolder: () => '/work/api',
        ensureInstance,
        rows: () => rows,
        pickEntries: () => entries,
        reveal: () => undefined,
        selectedSessionID: () => undefined,
        openGuide,
        reviewDefault: () => review,
      });
      await run('opencode.session.new');
      review = 'perTask';
      await run('opencode.session.new');
      expect(createSession.mock.calls.map(([body]) => body)).toEqual([
        {
          location: { directory: '/work/api' },
          metadata: { 'vscodeExt.modes': { review: 'none' } },
        },
        {
          location: { directory: '/work/api' },
          metadata: { 'vscodeExt.modes': { review: 'perTask' } },
        },
      ]);
    });

    it('a default of "per change" creates the session without a mode, then switches it (rules and mode in one write) before its chat editor opens (#360)', async () => {
      const openers = new SessionOpeners();
      openers.register((id) => {
        order.push(`open ${id}`);
      });
      registerSessionCommands({
        connection: { client } as unknown as Connection,
        openers,
        logger: logger as unknown as Logger,
        rootFolder: () => '/work/api',
        ensureInstance,
        rows: () => rows,
        pickEntries: () => entries,
        reveal: () => undefined,
        selectedSessionID: () => undefined,
        openGuide,
        reviewDefault: () => 'perChange',
        enterPerChange: (sessionID) => {
          order.push(`enter ${sessionID}`);
          return Promise.resolve();
        },
      });
      await run('opencode.session.new');
      expect(createSession.mock.calls.map(([body]) => body)).toEqual([
        { location: { directory: '/work/api' } },
      ]);
      expect(order).toEqual(['enter ses_new', 'open ses_new']);
    });

    it('a second New Session while one is on its way joins it: one session (SPEC-CHAT-09, #168)', async () => {
      const results = await Promise.all([run('opencode.session.new'), run('opencode.session.new')]);
      expect(results).toEqual(['ses_new', 'ses_new']);
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(opened).toEqual(['ses_new']);
      // Once it is done, the next one creates another.
      await run('opencode.session.new');
      expect(createSession).toHaveBeenCalledTimes(2);
    });

    it('does nothing without an instance (untrusted workspace, failed start)', async () => {
      ensureInstance.mockResolvedValue(undefined);
      await run('opencode.session.new');
      expect(createSession).not.toHaveBeenCalled();
      expect(opened).toEqual([]);
    });

    it('does nothing without a client', async () => {
      client = undefined;
      await run('opencode.session.new');
      expect(opened).toEqual([]);
    });

    it('shows an error from OpenCode as a Notification with its type and message', async () => {
      createSession.mockRejectedValue(
        new OpenCodeError(400, 'InvalidRequestError', 'The directory does not exist.', {}),
      );
      await run('opencode.session.new');
      expect(mock.notifications).toEqual([
        {
          kind: 'error',
          message:
            'The session could not be created: The directory does not exist. (InvalidRequestError)',
          items: [],
        },
      ]);
      expect(opened).toEqual([]);
      // The log has the type only: the message may name user paths.
      expect(logger.warn).toHaveBeenCalledWith('Creating a session failed: InvalidRequestError');
    });

    it('shows a timeout the same way', async () => {
      createSession.mockRejectedValue(
        new OpenCodeError(0, 'TimeoutError', 'No answer within 30 s.', undefined),
      );
      await run('opencode.session.new');
      expect(mock.notifications[0]?.message).toBe(
        'The session could not be created: No answer within 30 s. (TimeoutError)',
      );
    });

    it('shows the server text with no link, no hidden character and at most 200 characters; the type plain (#173)', async () => {
      createSession.mockRejectedValue(
        new OpenCodeError(
          500,
          '[t](command:z)',
          `[x](command:y)\n\u202E${'a'.repeat(10_000)}`,
          undefined,
        ),
      );
      await run('opencode.session.new');
      expect(mock.notifications[0]?.message).toBe(
        `The session could not be created: ［x］(command:y)\\n\\u{202E}${'a'.repeat(176)}… (Error)`,
      );
      expect(logger.warn).toHaveBeenCalledWith('Creating a session failed: Error');
    });

    it('creates the session even before a chat editor can open it', async () => {
      mock.commands.clear();
      const openers = new SessionOpeners();
      registerSessionCommands({
        connection: { client } as unknown as Connection,
        openers,
        logger: logger as unknown as Logger,
        rootFolder: () => '/work/api',
        ensureInstance,
        rows: () => rows,
        pickEntries: () => entries,
        reveal: (id) => {
          revealed.push(id);
          order.push(`reveal ${id}`);
        },
        selectedSessionID: () => undefined,
        openGuide,
      });
      await run('opencode.session.new');
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(mock.notifications).toEqual([]);
    });

    it('ignores a second call while the first one is in flight (a double click on +)', async () => {
      let release: (value: unknown) => void = () => undefined;
      createSession.mockReturnValue(new Promise((resolve) => (release = resolve)));
      const first = run('opencode.session.new');
      const second = run('opencode.session.new');
      const third = run('opencode.session.new');
      await Promise.resolve();
      release({ id: 'ses_one' });
      await Promise.all([first, second, third]);
      expect(ensureInstance).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(opened).toEqual(['ses_one']);
    });

    it('creates another one once the first is done, also after a failure', async () => {
      createSession.mockRejectedValueOnce(new OpenCodeError(500, 'UnknownError', 'boom', {}));
      await run('opencode.session.new');
      createSession.mockResolvedValue({ id: 'ses_two' });
      await run('opencode.session.new');
      await run('opencode.session.new');
      expect(createSession).toHaveBeenCalledTimes(3);
      expect(opened).toEqual(['ses_two', 'ses_two']);
    });

    it('is free again when the instance cannot be started or throws', async () => {
      ensureInstance.mockResolvedValueOnce(undefined);
      await run('opencode.session.new');
      ensureInstance.mockRejectedValueOnce(new Error('boom'));
      await expect(run('opencode.session.new')).rejects.toThrow('boom');
      await run('opencode.session.new');
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(opened).toEqual(['ses_new']);
    });
  });

  describe('opencode.session.open (SPEC-SES-02)', () => {
    it('opens the session of a row click', async () => {
      await run('opencode.session.open', 'b');
      expect(opened).toEqual(['b']);
      expect(mock.quickPicks).toEqual([]);
    });

    it('asks with a Quick Pick in the order of the view when run without a session', async () => {
      mock.pick = (items) => items[1];
      await run('opencode.session.open');
      expect(mock.quickPicks).toHaveLength(1);
      expect(mock.quickPicks[0]?.items).toEqual([
        { label: '$(circle-outline) Alpha', description: '· 5 min', detail: 'Working', id: 'a' },
        { label: '$(circle-outline) Beta', description: '· 5 min', detail: 'Idle', id: 'b' },
      ]);
      expect(mock.quickPicks[0]?.options).toEqual({ placeHolder: 'Select a session to open' });
      expect(opened).toEqual(['b']);
    });

    it('opens nothing when the Quick Pick is dismissed', async () => {
      await run('opencode.session.open');
      expect(opened).toEqual([]);
    });

    it('says so when there is no session to pick', async () => {
      rows = [];
      await run('opencode.session.open');
      expect(mock.quickPicks).toEqual([]);
      expect(mock.notifications).toEqual([
        { kind: 'info', message: 'There are no sessions yet.', items: [] },
      ]);
    });

    it('does not draw an icon for a codicon in a title', async () => {
      rows = [row('a', '$(rocket) Deploy', 'Idle')];
      await run('opencode.session.open');
      expect(mock.quickPicks[0]?.items).toEqual([
        {
          label: '$(circle-outline) \\$(rocket) Deploy',
          description: '· 5 min',
          detail: 'Idle',
          id: 'a',
        },
      ]);
    });

    describe('selects the row in the Sessions view (SPEC-SES-01), also when its chat editor was active', () => {
      it('after the chat editor opened: a row click, the command with an ID, the Quick Pick', async () => {
        await run('opencode.session.open', 'b');
        expect(order).toEqual(['open b', 'reveal b']);
        order.length = 0;
        mock.pick = (items) => items[0];
        await run('opencode.session.open');
        expect(order).toEqual(['open a', 'reveal a']);
      });

      it('selects nothing when the Quick Pick is dismissed or there is no session', async () => {
        await run('opencode.session.open');
        rows = [];
        await run('opencode.session.open');
        expect(revealed).toEqual([]);
      });

      it('selects nothing when no chat editor can open the session', async () => {
        mock.commands.clear();
        registerSessionCommands({
          connection: { client } as unknown as Connection,
          openers: new SessionOpeners(),
          logger: logger as unknown as Logger,
          rootFolder: () => '/work/api',
          ensureInstance,
          rows: () => rows,
          pickEntries: () => entries,
          reveal: (id) => revealed.push(id),
          selectedSessionID: () => undefined,
          openGuide,
        });
        await run('opencode.session.open', 'a');
        expect(revealed).toEqual([]);
      });
    });

    describe('the focus after a click, Enter and a double click (SPEC-SES-01, #201)', () => {
      const click = (id: string) => run('opencode.session.open', { id, click: true });
      afterEach(() => vi.restoreAllMocks());

      // SPEC-SES-01 AC-7
      it('a click opens the chat editor and keeps the focus in the list', async () => {
        await click('b');
        expect(opened).toEqual(['b']);
        expect(targets).toEqual(['keep']);
        // The row is selected (without focus, SessionsView.reveal), so F2 and Delete act on it.
        expect(revealed).toEqual(['b']);
        expect(mock.quickPicks).toEqual([]);
      });

      it('a second click on the same row within the double-click time focuses the input box', async () => {
        await click('b');
        clock += DOUBLE_CLICK_MS;
        await click('b');
        expect(targets).toEqual(['keep', undefined]);
        // A third click starts over: the double click used up the first.
        clock += 10;
        await click('b');
        expect(targets).toEqual(['keep', undefined, 'keep']);
      });

      it('two clicks on different rows, or too far apart, are two single clicks', async () => {
        await click('a');
        clock += 10;
        await click('b');
        clock += DOUBLE_CLICK_MS + 1;
        await click('b');
        expect(targets).toEqual(['keep', 'keep', 'keep']);
      });

      /**
       * VS Code's `list.select` as the extension host sees it (#429): the row with the keyboard
       * focus becomes the selection, whose change is told at once, late or never, and the row's
       * command runs `runs` times (0, 1 or 2). No focused row: nothing happens.
       */
      const listSelect = (
        focused: string | undefined,
        { runs = 1, event = 'now' }: { runs?: number; event?: 'now' | 'late' | 'never' } = {},
      ) =>
        vi.spyOn(commands, 'executeCommand').mockImplementation(async (...args: unknown[]) => {
          if (args[0] !== 'list.select' || focused === undefined) return undefined;
          const select = () => {
            selected = focused;
            for (const listener of [...selectionListeners]) listener();
          };
          if (event === 'now') select();
          else if (event === 'late') setTimeout(select, 50);
          for (let i = 0; i < runs; i++) await click(focused);
          return undefined;
        });
      const afterTheMoment = () =>
        new Promise((resolve) => setTimeout(resolve, SELECTION_WAIT_MS + 50));

      // SPEC-SES-01 AC-8
      it('Enter ({selected, focus}) opens the row with the keyboard focus, with the focus in the input box', async () => {
        // The selection is a, Down moved the focus to b: list.select selects b and opens it (keep).
        selected = 'a';
        const spy = listSelect('b');
        await run('opencode.session.open', { selected: true, focus: true });
        expect(spy.mock.calls).toEqual([['list.select']]);
        expect(opened).toEqual(['b', 'b']);
        expect(targets).toEqual(['keep', undefined]);
        expect(revealed).toEqual(['b', 'b']);
      });

      it('the row command of list.select is no click, run 0, 1 or 2 times; a click after the moment is one again', async () => {
        selected = 'a';
        listSelect('b', { runs: 0 });
        await run('opencode.session.open', { selected: true, focus: true });
        vi.restoreAllMocks();
        listSelect('b', { runs: 2 });
        await run('opencode.session.open', { selected: true, focus: true });
        // Within the moment a click is no click either: two of them are no double click.
        await click('b');
        await click('b');
        expect(targets).toEqual([undefined, 'keep', 'keep', undefined, 'keep', 'keep']);
        await afterTheMoment();
        await click('b');
        await click('b');
        expect(targets.slice(6)).toEqual(['keep', undefined]);
      });

      it('the change of the selection comes after list.select returned: the new row opens, not the old one', async () => {
        selected = 'a';
        listSelect('b', { runs: 0, event: 'late' });
        await run('opencode.session.open', { selected: true, focus: true });
        expect(opened).toEqual(['b']);
      });

      it('the focused row is selected already (no change comes): its row command names it at once', async () => {
        selected = 'b';
        listSelect('b', { event: 'never' });
        const started = Date.now();
        await run('opencode.session.open', { selected: true, focus: true });
        expect(Date.now() - started).toBeLessThan(SELECTION_WAIT_MS);
        expect(opened).toEqual(['b', 'b']);
      });

      /**
       * `list.select` that returns at once; its selection change comes `eventMs` and its row
       * command `rowMs` after it (the extension host may get them in either order).
       */
      const asyncListSelect = (
        focused: string,
        { eventMs, rowMs }: { eventMs: number; rowMs: number },
      ) =>
        vi.spyOn(commands, 'executeCommand').mockImplementation((...args: unknown[]) => {
          if (args[0] !== 'list.select') return Promise.resolve(undefined);
          setTimeout(() => {
            selected = focused;
            for (const listener of [...selectionListeners]) listener();
          }, eventMs);
          setTimeout(() => void click(focused), rowMs);
          return Promise.resolve(undefined);
        });

      it('the key opens after the open of its row command is done: the row command first, its open slow', async () => {
        selected = 'a';
        keepOpenMs = 100;
        asyncListSelect('b', { eventMs: 30, rowMs: 10 });
        await run('opencode.session.open', { selected: true, focus: true });
        expect(order).toEqual(['start keep b', 'open b', 'reveal b', 'open b', 'reveal b']);
        expect(targets).toEqual(['keep', undefined]);
      });

      it('the key opens after the open of its row command is done: the selection change first', async () => {
        selected = 'a';
        keepOpenMs = 50;
        asyncListSelect('b', { eventMs: 10, rowMs: 100 });
        await run('opencode.session.open', { selected: true, focus: true });
        expect(order).toEqual(['start keep b', 'open b', 'reveal b', 'open b', 'reveal b']);
        expect(targets).toEqual(['keep', undefined]);
      });

      it('the selection changed but no row command comes: the key opens after the moment', async () => {
        selected = 'a';
        listSelect('b', { runs: 0 });
        const started = Date.now();
        await run('opencode.session.open', { selected: true, focus: true });
        expect(Date.now() - started).toBeGreaterThanOrEqual(SELECTION_WAIT_MS - 20);
        expect(targets).toEqual([undefined]);
      });

      it('neither a row command nor a change comes: nothing opens, not the old selection', async () => {
        selected = 'a';
        listSelect('b', { runs: 0, event: 'never' });
        await run('opencode.session.open', { selected: true, focus: true });
        expect(opened).toEqual([]);
      });

      it('Enter after a click on the same row is not a click: the focus goes to the input box', async () => {
        await click('a');
        selected = 'a';
        listSelect('a', { event: 'never' });
        await run('opencode.session.open', { selected: true, focus: true });
        expect(targets).toEqual(['keep', 'keep', undefined]);
      });

      it('Enter without a row opens nothing and asks nothing (0 sessions, 1, 200)', async () => {
        listSelect(undefined);
        for (const count of [0, 1, 200]) {
          rows = Array.from({ length: count }, (_, i) => row(`s${i}`, `S${i}`, 'Idle'));
          await run('opencode.session.open', { selected: true, focus: true });
        }
        expect(opened).toEqual([]);
        expect(mock.quickPicks).toEqual([]);
        expect(mock.notifications).toEqual([]);
      });

      // SPEC-SES-01 AC-9
      it('with 0, 1 and 200 sessions a click opens its row and keeps the focus in the list', async () => {
        for (const count of [1, 200]) {
          rows = Array.from({ length: count }, (_, i) => row(`s${i}`, `S${i}`, 'Idle'));
          const last = `s${count - 1}`;
          await click(last);
          clock += DOUBLE_CLICK_MS + 1;
          expect(opened.at(-1)).toBe(last);
          expect(targets.at(-1)).toBe('keep');
        }
        // 0 sessions: no row, so no click; the Command Palette says so.
        rows = [];
        await run('opencode.session.open');
        expect(mock.notifications).toEqual([
          { kind: 'info', message: 'There are no sessions yet.', items: [] },
        ]);
      });

      it('a click on the row of a child session opens its root row (the only rows are roots)', async () => {
        // Rows are root sessions only (SPEC-SUB-02): the click passes the root's ID, like any other.
        await click('a');
        expect(opened).toEqual(['a']);
        expect(revealed).toEqual(['a']);
      });

      it('the Command Palette, a session ID and a Quick Pick pick still focus the input box', async () => {
        await run('opencode.session.open', 'b');
        mock.pick = (items) => items[0];
        await run('opencode.session.open');
        await run('opencode.session.open', { id: 'a' });
        expect(targets).toEqual([undefined, undefined, undefined]);
      });

      it('ignores a click on an empty ID', async () => {
        mock.pick = (items) => items[0];
        await run('opencode.session.open', { id: '', click: true });
        expect(targets).toEqual([undefined]);
        expect(mock.quickPicks).toHaveLength(1);
      });
    });

    it('ignores an argument that is not a session ID, like a TreeItem passed by a menu', async () => {
      mock.pick = (items) => items[0];
      await run('opencode.session.open', { label: 'x' });
      expect(mock.quickPicks).toHaveLength(1);
      expect(opened).toEqual(['a']);
    });
  });

  describe('opencode.session.quickPick (SPEC-SES-04)', () => {
    const entry = (id: string, waiting: boolean, label = id): PickEntry => ({
      id,
      icon: waiting ? 'shield' : 'circle-outline',
      label,
      description: '· 5 min',
      detail: waiting ? 'Waiting for permission' : 'Idle',
      waiting,
    });

    it('lists the entries in the given order and, for a waiting session, opens it with what waits focused (AC-1)', async () => {
      entries = [entry('w', true, 'Waits'), entry('i', false, '$(rocket) Idle')];
      mock.pick = (items) => items[0];
      await run('opencode.session.quickPick');
      expect(mock.quickPicks[0]?.items).toEqual([
        {
          label: '$(shield) Waits',
          description: '· 5 min',
          detail: 'Waiting for permission',
          id: 'w',
          waiting: true,
        },
        {
          label: '$(circle-outline) \\$(rocket) Idle',
          description: '· 5 min',
          detail: 'Idle',
          id: 'i',
          waiting: false,
        },
      ]);
      expect(opened).toEqual(['w']);
      expect(targets).toEqual(['pending']);
    });

    it('draws no icon for a codicon in the description either (the agent name comes from outside)', async () => {
      entries = [{ ...entry('i', false), description: '$(rocket) explore · 5 min' }];
      mock.pick = (items) => items[0];
      await run('opencode.session.quickPick');
      expect(mock.quickPicks[0]?.items[0]).toMatchObject({
        description: '\\$(rocket) explore · 5 min',
      });
    });

    it('opens a session that does not wait with the default focus', async () => {
      entries = [entry('w', true), entry('i', false)];
      mock.pick = (items) => items[1];
      await run('opencode.session.quickPick');
      expect(opened).toEqual(['i']);
      expect(targets).toEqual([undefined]);
    });

    it('opens nothing when the Quick Pick is dismissed', async () => {
      entries = [entry('w', true)];
      await run('opencode.session.quickPick');
      expect(opened).toEqual([]);
      expect(revealed).toEqual([]);
    });

    it('selects the row of the chosen session after its chat editor opened (SPEC-SES-01), waiting or not', async () => {
      entries = [entry('w', true), entry('i', false)];
      mock.pick = (items) => items[1];
      await run('opencode.session.quickPick');
      mock.pick = (items) => items[0];
      await run('opencode.session.quickPick');
      expect(order).toEqual(['open i', 'reveal i', 'open w', 'reveal w']);
    });

    it('selects nothing when there is no session', async () => {
      await run('opencode.session.quickPick');
      expect(revealed).toEqual([]);
    });

    it('says so when there is no session to pick', async () => {
      await run('opencode.session.quickPick');
      expect(mock.quickPicks).toEqual([]);
      expect(mock.notifications).toEqual([
        { kind: 'info', message: 'There are no sessions yet.', items: [] },
      ]);
    });
  });

  describe('opencode.guide.open', () => {
    it.each(['install', 'set-up-opencode', 'provider-login'])(
      'opens the section %s',
      async (section) => {
        await run('opencode.guide.open', section);
        expect(openGuide).toHaveBeenCalledExactlyOnceWith(section);
      },
    );

    it('opens only anchors it knows: a command link must not open anything else', async () => {
      await run('opencode.guide.open', '../../etc/passwd');
      await run('opencode.guide.open', { section: 'install' });
      await run('opencode.guide.open');
      expect(openGuide.mock.calls).toEqual([[''], [''], ['']]);
    });
  });
});

describe('escapeCodicons', () => {
  it('keeps `$(` in a title text instead of an icon', () => {
    expect(escapeCodicons('$(rocket) Deploy $(a)')).toBe('\\$(rocket) Deploy \\$(a)');
    expect(escapeCodicons('Cost $5 (est.)')).toBe('Cost $5 (est.)');
  });
});
