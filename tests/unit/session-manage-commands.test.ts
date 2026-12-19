// SPEC-SES-02, SPEC-SES-06, FR-SES-02, -06, -11: `opencode.session.rename`, `.delete`, `.compact`
// and `.actions` (the menu of the chat editor's `...` button) with the stand-in `vscode`. 0, 1, n
// and very large: no, one and 500 sessions in the Quick Pick, no, one and 30 child sessions in the
// modal, titles of 10,000 characters and with control characters.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import type { Logger } from '../../src/log/logger';
import { type ManageClient, type ManageStore, SessionManager } from '../../src/sessions/manage';
import { registerManageCommands, SESSION_ACTIONS } from '../../src/sessions/manageCommands';
import type { SessionRow } from '../../src/ui/sessionRows';
import { format } from './l10n-format';
import { commands, mock } from './vscode-mock';

const row = (id: string, label: string): SessionRow => ({
  id,
  kind: 'root',
  parentID: undefined,
  childCount: 0,
  label,
  description: '· 5 min',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  color: undefined,
  tooltip: '',
  accessibleLabel: label,
});

interface Fake {
  title?: string;
  children: string[];
  busy: boolean;
}

describe('session management commands', () => {
  let sessions: Map<string, Fake>;
  let rows: SessionRow[];
  let active: string | undefined;
  let selected: string | undefined;
  /** Told when the selection of the view changes (`focusedRow`). */
  let selectionListeners: Set<() => void>;
  let closed: string[][];
  let updateSession: ReturnType<typeof vi.fn<ManageClient['updateSession']>>;
  let deleteSession: ReturnType<typeof vi.fn<ManageClient['deleteSession']>>;
  let stop: ReturnType<
    typeof vi.fn<(id: string) => Promise<{ ok: true } | { ok: false; error: string }>>
  >;
  let compact: ReturnType<
    typeof vi.fn<(id: string) => Promise<{ ok: true } | { ok: false; error: string }>>
  >;
  let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
  let order: string[];

  const run = (command: string, ...args: unknown[]) => {
    const handler = mock.commands.get(command);
    if (!handler) throw new Error(`${command} is not registered`);
    return handler(...args) as Promise<void>;
  };
  const add = (id: string, title: string | undefined, children: string[] = [], busy = false) => {
    sessions.set(id, { ...(title === undefined ? {} : { title }), children, busy });
  };

  beforeEach(() => {
    mock.reset();
    sessions = new Map();
    rows = [];
    active = undefined;
    selected = undefined;
    selectionListeners = new Set();
    closed = [];
    order = [];
    updateSession = vi.fn<ManageClient['updateSession']>().mockResolvedValue(undefined);
    deleteSession = vi.fn<ManageClient['deleteSession']>().mockImplementation((id) => {
      order.push(`delete ${id}`);
      return Promise.resolve();
    });
    stop = vi.fn().mockImplementation((id: string) => {
      order.push(`stop ${id}`);
      return Promise.resolve({ ok: true });
    });
    compact = vi.fn().mockResolvedValue({ ok: true });
    logger = { info: vi.fn(), warn: vi.fn() };
    const store: ManageStore = {
      session: (id) => sessions.get(id),
      descendants: (id) => {
        const all: { id: string }[] = [];
        const walk = (parent: string) => {
          for (const child of sessions.get(parent)?.children ?? []) {
            walk(child);
            all.push({ id: child });
          }
        };
        walk(id);
        return all;
      },
      treeBusy: (id) =>
        sessions.get(id)?.busy === true ||
        store.descendants(id).some((child) => sessions.get(child.id)?.busy === true),
    };
    const manager = new SessionManager({
      store,
      client: () => ({ updateSession, deleteSession }),
      stop,
      log: { debug: vi.fn(), warn: vi.fn() },
      t: format,
    });
    registerManageCommands({
      manager,
      compact,
      logger: logger as unknown as Logger,
      rows: () => rows,
      activeSessionID: () => active,
      selectedSessionID: () => selected,
      onDidChangeSelection: (listener) => {
        selectionListeners.add(listener);
        return { dispose: () => selectionListeners.delete(listener) };
      },
      closeChats: (ids) => {
        order.push(`close ${ids.join(',')}`);
        closed.push([...ids]);
      },
    });
  });

  it('registers the four commands', () => {
    expect([...mock.commands.keys()].sort()).toEqual([
      'opencode.session.actions',
      'opencode.session.compact',
      'opencode.session.delete',
      'opencode.session.rename',
    ]);
  });

  describe('which session a command acts on', () => {
    /** VS Code's `list.select`: the focused row becomes the selection, and the view says so. */
    const listSelect = (focused: string) =>
      vi.spyOn(commands, 'executeCommand').mockImplementation((...args: unknown[]) => {
        if (args[0] === 'list.select') {
          selected = focused;
          for (const listener of [...selectionListeners]) listener();
        }
        return Promise.resolve(undefined);
      });
    afterEach(() => vi.restoreAllMocks());

    beforeEach(() => {
      add('a', 'Alpha');
      add('b', 'Beta');
      mock.input = () => 'Renamed';
    });

    it('a session ID, a row of the Sessions view and the row with the keyboard focus (F2)', async () => {
      await run('opencode.session.rename', 'a');
      await run('opencode.session.rename', { id: 'b' });
      listSelect('a');
      await run('opencode.session.rename', { selected: true });
      expect(updateSession.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a']);
    });

    it('F2 and Delete act on the row with the keyboard focus: VS Code`s list.select makes it the selection first (NFR-UX-01, #429)', async () => {
      // The selection is a, Down moved the focus to b: list.select selects b.
      rows = [row('a', 'Alpha'), row('b', 'Beta')];
      selected = 'a';
      const spy = listSelect('b');
      await run('opencode.session.rename', { selected: true });
      selected = 'a';
      mock.answer = () => undefined;
      await run('opencode.session.delete', { selected: true });
      expect(spy.mock.calls).toEqual([['list.select'], ['list.select']]);
      expect(updateSession.mock.calls.map(([id]) => id)).toEqual(['b']);
      expect(mock.notifications[0]?.message).toBe('Delete the session "Beta"?');
    });

    it('Delete with the focus on a subagent and its main session selected: nothing is asked or deleted (decision 8)', async () => {
      add('a', 'Alpha', ['c']);
      add('c', 'Child');
      rows = [row('a', 'Alpha'), row('b', 'Beta')];
      selected = 'a';
      listSelect('c');
      mock.answer = () => 'Delete';
      await run('opencode.session.delete', { selected: true });
      expect(mock.notifications).toEqual([]);
      expect(deleteSession).not.toHaveBeenCalled();
      // F2 renames a subagent (decision 8: a subagent's row offers Open and Rename).
      await run('opencode.session.rename', { selected: true });
      expect(updateSession.mock.calls.map(([id]) => id)).toEqual(['c']);
    });

    it('Delete with the focus on a main session and a subagent selected: it asks for the main session', async () => {
      add('a', 'Alpha', ['c']);
      add('c', 'Child');
      rows = [row('a', 'Alpha'), row('b', 'Beta')];
      selected = 'c';
      listSelect('a');
      mock.answer = () => undefined;
      await run('opencode.session.delete', { selected: true });
      expect(mock.notifications.map((shown) => shown.message)).toEqual([
        'Delete the session "Alpha"?',
      ]);
      expect(deleteSession).not.toHaveBeenCalled();
    });

    it('nothing selected in the view, an empty ID or something else: nothing happens, nothing is asked', async () => {
      for (const target of [{ selected: true }, '', {}, { id: '' }, 42, null, ['a']]) {
        await run('opencode.session.rename', target);
      }
      expect(updateSession).not.toHaveBeenCalled();
      expect(mock.inputBoxes).toEqual([]);
      expect(mock.quickPicks).toEqual([]);
      expect(mock.notifications).toEqual([]);
    });

    it('the Command Palette takes the active chat editor', async () => {
      active = 'b';
      await run('opencode.session.rename');
      expect(updateSession).toHaveBeenCalledExactlyOnceWith('b', { title: 'Renamed' });
      expect(mock.quickPicks).toEqual([]);
    });

    it('0 sessions: says so', async () => {
      await run('opencode.session.delete');
      expect(mock.notifications).toEqual([
        { kind: 'info', message: 'There are no sessions yet.', items: [] },
      ]);
    });

    it('1 session: a Quick Pick with it, its title with codicon syntax escaped', async () => {
      rows = [row('a', '$(rocket) Alpha')];
      mock.pick = (items) => items[0];
      await run('opencode.session.rename');
      const [pick] = mock.quickPicks;
      expect(pick?.options).toMatchObject({ placeHolder: 'Select a session to rename' });
      expect(pick?.items).toEqual([
        expect.objectContaining({ label: '$(circle-outline) \\$(rocket) Alpha', id: 'a' }),
      ]);
      expect(updateSession).toHaveBeenCalledExactlyOnceWith('a', { title: 'Renamed' });
    });

    it('500 sessions: one Quick Pick with all of them, in the order of the view; Escape does nothing', async () => {
      rows = Array.from({ length: 500 }, (_, index) =>
        row(`s${String(index)}`, `Session ${String(index)}`),
      );
      await run('opencode.session.compact');
      expect(mock.quickPicks).toHaveLength(1);
      expect(mock.quickPicks[0]?.items).toHaveLength(500);
      expect(mock.quickPicks[0]?.options).toMatchObject({
        placeHolder: 'Select a session to compact',
      });
      expect(compact).not.toHaveBeenCalled();
      mock.pick = (items) => items[499];
      add('s499', 'Session 499');
      await run('opencode.session.compact');
      expect(compact).toHaveBeenCalledExactlyOnceWith('s499');
    });

    it('a session that is gone: says so and asks nothing', async () => {
      for (const command of ['rename', 'delete', 'compact']) {
        await run(`opencode.session.${command}`, 'gone');
      }
      expect(mock.notifications.map((entry) => entry.message)).toEqual([
        'This session was deleted.',
        'This session was deleted.',
        'This session was deleted.',
      ]);
      expect(mock.inputBoxes).toEqual([]);
    });
  });

  describe('opencode.session.rename (FR-SES-02)', () => {
    beforeEach(() => add('a', 'Fix the build'));

    // SPEC-SES-02 AC-4
    it('shows the title selected, and renames to what is typed', async () => {
      mock.input = () => 'Fix the tests';
      await run('opencode.session.rename', 'a');
      expect(mock.inputBoxes).toHaveLength(1);
      expect(mock.inputBoxes[0]).toMatchObject({
        title: 'Rename Session',
        value: 'Fix the build',
        valueSelection: [0, 13],
      });
      expect(updateSession).toHaveBeenCalledExactlyOnceWith('a', { title: 'Fix the tests' });
      expect(logger.info).toHaveBeenCalledExactlyOnceWith('Renamed a session');
    });

    it('Escape changes nothing', async () => {
      mock.input = () => undefined;
      await run('opencode.session.rename', 'a');
      expect(updateSession).not.toHaveBeenCalled();
    });

    it('an untouched title sends nothing, so it cannot undo a rename made in the TUI meanwhile', async () => {
      // The user opens the box, the TUI renames the session, the user presses Enter unchanged.
      mock.input = (options) => {
        add('a', 'Renamed in the TUI');
        return options.value;
      };
      await run('opencode.session.rename', 'a');
      expect(updateSession).not.toHaveBeenCalled();
      expect(mock.notifications).toEqual([]);
      // The same title written differently (control characters) is untouched too.
      add('a', 'Fix the build');
      mock.input = () => ' Fix the\nbuild ';
      await run('opencode.session.rename', 'a');
      expect(updateSession).not.toHaveBeenCalled();
    });

    it('refuses empty input as typed (0), accepts one character (1), refuses 201 (n) and 10,000 (very large)', async () => {
      let validate: ((value: string) => unknown) | undefined;
      mock.input = (options) => {
        validate = options.validateInput;
        return undefined;
      };
      await run('opencode.session.rename', 'a');
      expect(validate?.('')).toBe('The title must not be empty.');
      expect(validate?.('   ')).toBe('The title must not be empty.');
      expect(validate?.('\u0000\n')).toBe('The title must not be empty.');
      expect(validate?.('T')).toBeUndefined();
      expect(validate?.('x'.repeat(200))).toBeUndefined();
      expect(validate?.('x'.repeat(201))).toBe(
        'The title is too long: 201 characters, 200 at most.',
      );
      expect(validate?.('x'.repeat(10_000))).toBe(
        'The title is too long: 10000 characters, 200 at most.',
      );
    });

    it('sends nothing when the host refuses an empty or too long title that got past the input box', async () => {
      mock.input = () => '   ';
      await run('opencode.session.rename', 'a');
      mock.input = () => 'x'.repeat(10_000);
      await run('opencode.session.rename', 'a');
      expect(updateSession).not.toHaveBeenCalled();
      expect(mock.notifications.map((entry) => entry.message)).toEqual([
        'The title must not be empty.',
        'The title is too long: 10000 characters, 200 at most.',
      ]);
    });

    it('cleans control characters before it sends', async () => {
      mock.input = () => 'a\u0000b\nc\u202ed';
      await run('opencode.session.rename', 'a');
      expect(updateSession).toHaveBeenCalledExactlyOnceWith('a', { title: 'a b cd' });
    });

    it('offers the title of a session that has none as empty, and the one a TUI set as one clean line', async () => {
      add('none', undefined);
      add('tui', 'two\nlines\u202e');
      mock.input = () => undefined;
      await run('opencode.session.rename', 'none');
      await run('opencode.session.rename', 'tui');
      expect(mock.inputBoxes.map((box) => box.value)).toEqual(['', 'two lines']);
    });

    it('shows an error from OpenCode as a Notification', async () => {
      mock.input = () => 'New';
      updateSession.mockRejectedValue(
        new OpenCodeError(400, 'InvalidRequestError', 'Bad title', {}),
      );
      await run('opencode.session.rename', 'a');
      expect(mock.notifications).toEqual([
        {
          kind: 'error',
          message: 'The session was not renamed. OpenCode reported: Bad title',
          items: [],
        },
      ]);
      expect(logger.info).not.toHaveBeenCalled();
    });
  });

  describe('opencode.session.delete (FR-SES-11)', () => {
    /** The user answers the modal with the button of this label. */
    const answerWith = (label: string | undefined) => {
      mock.answer = (_message, items) =>
        label === undefined ? undefined : items.find((i) => i === label);
    };
    const modal = () => {
      const [first] = mock.notifications;
      const [options, ...buttons] = first?.items ?? [];
      return { message: first?.message, options: options as unknown, buttons };
    };

    it('0 children: asks first with a modal that names the title; Cancel keeps it (SPEC-SES-02 AC-2)', async () => {
      add('a', 'Fix the build');
      answerWith(undefined);
      await run('opencode.session.delete', 'a');
      expect(modal()).toEqual({
        message: 'Delete the session "Fix the build"?',
        options: {
          modal: true,
          detail: 'Its messages are deleted too. Files are not changed.',
        },
        buttons: ['Delete'],
      });
      expect(deleteSession).not.toHaveBeenCalled();
      expect(closed).toEqual([]);
    });

    it('1 child: the modal says so', async () => {
      add('a', 'A', ['b']);
      add('b', 'B');
      answerWith(undefined);
      await run('opencode.session.delete', 'a');
      expect(modal().options).toEqual({
        modal: true,
        detail: 'Its messages and its 1 child session are deleted too. Files are not changed.',
      });
    });

    // SPEC-SES-02 AC-5
    it('30 children: the modal names the number; Delete deletes, then closes the chat editors of all 31', async () => {
      const children = Array.from({ length: 30 }, (_, index) => `c${String(index)}`);
      add('a', 'A', children);
      for (const id of children) add(id, id);
      answerWith('Delete');
      await run('opencode.session.delete', 'a');
      expect(modal().options).toEqual({
        modal: true,
        detail: 'Its messages and its 30 child sessions are deleted too. Files are not changed.',
      });
      expect(deleteSession).toHaveBeenCalledExactlyOnceWith('a');
      expect(closed).toHaveLength(1);
      expect(new Set(closed[0])).toEqual(new Set(['a', ...children]));
      expect(closed[0]).toHaveLength(31);
      expect(order).toEqual(['delete a', `close ${closed[0]?.join(',') ?? ''}`]);
      expect(logger.info).toHaveBeenCalledExactlyOnceWith('Deleted a session and 30 below it');
    });

    // SPEC-SES-02 AC-6
    it('a working session: the modal says so, "Stop and Delete" stops it first, then deletes (decision 7.2)', async () => {
      add('a', 'A', ['b']);
      add('b', 'B', [], true);
      answerWith('Stop and Delete');
      await run('opencode.session.delete', 'a');
      expect(modal().buttons).toEqual(['Stop and Delete']);
      expect(modal().options).toEqual({
        modal: true,
        detail:
          'Its messages and its 1 child session are deleted too. Files are not changed.\n\nThe session is working. It is stopped first.',
      });
      expect(order.slice(0, 2)).toEqual(['stop a', 'delete a']);
      expect(closed).toEqual([['a', 'b']]);
    });

    it('asks once more, with the new numbers, when the session began to work while the modal stood open', async () => {
      add('a', 'A');
      const asked: string[] = [];
      mock.answer = (_message, items) => {
        const [detail, ...buttons] = items;
        asked.push(
          `${String((detail as unknown as { detail: string }).detail)} | ${buttons.join(',')}`,
        );
        if (asked.length === 1) add('a', 'A', [], true);
        return buttons[0];
      };
      await run('opencode.session.delete', 'a');
      expect(asked).toEqual([
        'Its messages are deleted too. Files are not changed. | Delete',
        'Its messages are deleted too. Files are not changed.\n\nThe session is working. It is stopped first. | Stop and Delete',
      ]);
      expect(order.slice(0, 2)).toEqual(['stop a', 'delete a']);
    });

    it('asks once more when child sessions came meanwhile, and Cancel on the second modal deletes nothing', async () => {
      add('a', 'A');
      let calls = 0;
      mock.answer = (_message, items) => {
        calls++;
        if (calls === 1) {
          add('a', 'A', ['b', 'c']);
          add('b', 'B');
          add('c', 'C');
          return items[1];
        }
        return undefined;
      };
      await run('opencode.session.delete', 'a');
      expect(calls).toBe(2);
      expect(mock.notifications[1]?.items[0]).toEqual({
        modal: true,
        detail: 'Its messages and its 2 child sessions are deleted too. Files are not changed.',
      });
      expect(deleteSession).not.toHaveBeenCalled();
    });

    it('asks only once when nothing changed, and says so when the session was deleted meanwhile', async () => {
      add('a', 'A', ['b']);
      add('b', 'B');
      answerWith('Delete');
      await run('opencode.session.delete', 'a');
      expect(mock.notifications).toHaveLength(1);
      mock.notifications.length = 0;
      deleteSession.mockClear();
      add('x', 'X');
      mock.answer = (_message, items) => {
        sessions.delete('x');
        return items[1];
      };
      await run('opencode.session.delete', 'x');
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'info',
        message: 'This session was deleted.',
      });
      expect(deleteSession).not.toHaveBeenCalled();
    });

    it('a working session: Cancel stops and deletes nothing', async () => {
      add('a', 'A', [], true);
      answerWith(undefined);
      await run('opencode.session.delete', 'a');
      expect(stop).not.toHaveBeenCalled();
      expect(deleteSession).not.toHaveBeenCalled();
    });

    // SPEC-SES-02 AC-8
    it('a title of 10,000 characters and with control characters stays one short line in the modal', async () => {
      add('long', 'x'.repeat(10_000));
      add('dirty', 'a\nb\u202ec\u0000d');
      answerWith(undefined);
      await run('opencode.session.delete', 'long');
      await run('opencode.session.delete', 'dirty');
      expect(mock.notifications.map((entry) => entry.message)).toEqual([
        `Delete the session "${'x'.repeat(80)}…"?`,
        'Delete the session "a bc d"?',
      ]);
    });

    it('shows the message of an error as plain text: a link, an icon and U+202E in it do not work', async () => {
      add('a', 'A');
      answerWith('Delete');
      deleteSession.mockRejectedValue(
        new OpenCodeError(500, 'UnknownError', 'boom [x](command:y) $(zap) \u202e', {}),
      );
      await run('opencode.session.delete', 'a');
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'error',
        message:
          'The session was not deleted. OpenCode reported: boom ［x］(command:y) \\$(zap) \\u{202E}',
      });
    });

    it('shows an error as a Notification, and closes no chat editor', async () => {
      add('a', 'A');
      answerWith('Delete');
      deleteSession.mockRejectedValue(new OpenCodeError(500, 'UnknownError', 'boom', {}));
      await run('opencode.session.delete', 'a');
      expect(mock.notifications.at(-1)).toEqual({
        kind: 'error',
        message: 'The session was not deleted. OpenCode reported: boom',
        items: [],
      });
      expect(closed).toEqual([]);
    });
  });

  describe('opencode.session.compact (FR-SES-06)', () => {
    it('compacts an idle session with a progress Notification "Compacting..." (SPEC-SES-02 AC-3)', async () => {
      add('a', 'Long session');
      await run('opencode.session.compact', 'a');
      expect(mock.progress.map((entry) => entry.options)).toEqual([
        { location: 15, title: 'Compacting "Long session"...' },
      ]);
      expect(compact).toHaveBeenCalledExactlyOnceWith('a');
      expect(mock.notifications).toEqual([]);
      expect(logger.info).toHaveBeenCalledExactlyOnceWith('Compacted a session');
    });

    it('shows a title with a link, an icon and U+202E in the progress Notification as plain text, cut', async () => {
      add('a', 'x [x](command:y) $(zap) \u202e');
      add('b', `${'y'.repeat(10_000)}[x](command:y)`);
      await run('opencode.session.compact', 'a');
      await run('opencode.session.compact', 'b');
      const titles = mock.progress.map((entry) => (entry.options as { title: string }).title);
      expect(titles[0]).toBe('Compacting "x ［x］(command:y) \\$(zap)"...');
      expect(titles[1]).toBe(`Compacting "${'y'.repeat(80)}…"...`);
    });

    // SPEC-SES-02 AC-7
    it('refuses while the session or a subagent works, and sends nothing', async () => {
      add('a', 'A', ['b']);
      add('b', 'B', [], true);
      await run('opencode.session.compact', 'a');
      expect(compact).not.toHaveBeenCalled();
      expect(mock.progress).toEqual([]);
      expect(mock.notifications).toEqual([
        {
          kind: 'warning',
          message: 'OpenCode is still working on this session. Wait for it or stop it.',
          items: [],
        },
      ]);
    });

    it('shows a failed compaction as an error', async () => {
      add('a', 'A');
      compact.mockResolvedValue({ ok: false, error: 'The session was not compacted.' });
      await run('opencode.session.compact', 'a');
      expect(mock.notifications).toEqual([
        { kind: 'error', message: 'The session was not compacted.', items: [] },
      ]);
      expect(logger.info).not.toHaveBeenCalled();
    });
  });

  describe('opencode.session.actions: the menu of the `...` button (decision 7.1)', () => {
    beforeEach(() => add('a', 'A'));

    it('lists Rename, Compact, Saved approvals, Client instructions and Delete, and runs the one chosen with the session ID', async () => {
      mock.pick = (items) => items[5];
      await run('opencode.session.actions', 'a');
      expect(mock.quickPicks).toHaveLength(1);
      expect(mock.quickPicks[0]?.options).toEqual({ placeHolder: 'Session actions' });
      expect(mock.quickPicks[0]?.items).toEqual([
        { label: '$(edit) Rename...', description: undefined, command: 'opencode.session.rename' },
        { label: '$(fold) Compact', description: undefined, command: 'opencode.session.compact' },
        {
          label: '$(shield) Saved approvals...',
          description: undefined,
          command: 'opencode.approvals.show',
        },
        {
          label: '$(book) Client instructions...',
          description: undefined,
          command: 'opencode.instructions.edit',
          global: true,
        },
        {
          label: '$(preview) Show combined client instructions',
          description: undefined,
          command: 'opencode.instructions.showCombined',
          global: true,
        },
        { label: '$(trash) Delete...', description: undefined, command: 'opencode.session.delete' },
      ]);
      expect(mock.executed).toEqual([['opencode.session.delete', 'a']]);
    });

    it('is easy to extend: the entries are one list', () => {
      expect(SESSION_ACTIONS.map((action) => action.command)).toEqual([
        'opencode.session.rename',
        'opencode.session.compact',
        'opencode.approvals.show',
        'opencode.instructions.edit',
        'opencode.instructions.showCombined',
        'opencode.session.delete',
      ]);
    });

    it('runs Client instructions without the session ID: the levels belong to no session (#393)', async () => {
      mock.pick = (items) => items[3];
      await run('opencode.session.actions', 'a');
      expect(mock.executed).toEqual([['opencode.instructions.edit']]);
    });

    it('runs Show combined client instructions without the session ID too (#394)', async () => {
      mock.pick = (items) => items[4];
      await run('opencode.session.actions', 'a');
      expect(mock.executed).toEqual([['opencode.instructions.showCombined']]);
    });

    it('says why Compact does not work now, while the session works, but still lists it', async () => {
      add('busy', 'Busy', [], true);
      mock.pick = (items) => items[0];
      await run('opencode.session.actions', 'busy');
      expect(mock.quickPicks[0]?.items).toContainEqual({
        label: '$(fold) Compact',
        description: 'Not while the session works',
        command: 'opencode.session.compact',
      });
    });

    it('Escape runs nothing; without an ID it takes the active chat editor, else it says what to do', async () => {
      await run('opencode.session.actions', 'a');
      expect(mock.executed).toEqual([]);
      active = 'a';
      mock.pick = (items) => items[1];
      await run('opencode.session.actions');
      expect(mock.executed).toEqual([['opencode.session.compact', 'a']]);
      active = undefined;
      mock.quickPicks.length = 0;
      await run('opencode.session.actions');
      await run('opencode.session.actions', 'gone');
      expect(mock.quickPicks).toEqual([]);
      expect(mock.notifications.map((entry) => entry.message)).toEqual([
        'Open the chat editor of a session to use its actions.',
        'Open the chat editor of a session to use its actions.',
      ]);
    });
  });
});
