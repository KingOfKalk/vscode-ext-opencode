// @vitest-environment jsdom
// SPEC-CHG-10, FR-CHG-10, -11, -16 (#235): the task result under the last answer of a task, as a
// user and a screen reader get it, driven by host messages, queried by role first.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  DiffMessage,
  DiffQueryMessage,
  HostMessage,
  ViewChange,
  ViewMessage,
  ViewTaskResult,
} from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;

const row = (path: string, extra: Partial<ViewChange> = {}): ViewChange => ({
  path,
  kind: 'modified',
  added: 1,
  removed: 1,
  state: 'unreviewed',
  ...extra,
});
const paths = (count: number) => Array.from({ length: count }, (_, i) => `src/f${String(i)}.ts`);
const task = (extra: Partial<ViewTaskResult> = {}): ViewTaskResult => ({
  from: 'msg_1',
  to: 'msg_3',
  state: 'ready',
  files: [row('src/a.ts')],
  unresolved: 1,
  ...extra,
});
const MESSAGES = (result: ViewTaskResult): ViewMessage[] => [
  { id: 'msg_1', role: 'user', text: 'Go' },
  { id: 'msg_2', role: 'assistant', parts: [{ kind: 'text', text: 'Half.', state: 'done' }] },
  { id: 'msg_3', role: 'user', text: 'More' },
  {
    id: 'msg_4',
    role: 'assistant',
    parts: [{ kind: 'text', text: 'Done.', state: 'done' }],
    taskResult: result,
  },
];

describe('the task result (SPEC-CHG-10, #235)', () => {
  let posted: unknown[];
  let stop: (() => void) | undefined;
  let root: HTMLElement;
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const show = async (result: ViewTaskResult, language = 'en', busy = false) => {
    stop = start(api, root);
    await host({
      type: 'init',
      protocol: PROTOCOL,
      sessionID: 'ses_a',
      language,
      strings: chatStrings((key, ...args) =>
        ((language === 'de' ? DE[key] : undefined) ?? key).replace(
          /\{(\d+)\}/g,
          (_, index: string) => String(args[Number(index)]),
        ),
      ),
      theme: 'dark',
      session: {
        id: 'ses_a',
        title: 'Session',
        status: 'idle',
        statusText: 'Idle',
        icon: 'circle-outline',
        presence: 'known',
        ...(busy ? { busy: true } : {}),
      },
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
      messages: MESSAGES(result),
    });
  };
  /** Clicks a button and, as the host does, runs its command in the page (FR-UI-01). */
  const click = async (button: HTMLElement) => {
    const before = posted.length;
    fireEvent.click(button);
    const sent = posted.slice(before).at(-1) as { command?: string; block?: string } | undefined;
    const action = Object.values(WEBVIEW_ACTIONS).find((entry) => entry.command === sent?.command);
    if (action && 'run' in action && action.run !== 'copyCode') {
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: action.run,
        ...(sent?.block !== undefined ? { block: sent.block } : {}),
      });
    }
  };
  const region = () => screen.getByRole('region', { name: /^Task result/ });
  const byID = (id: string) =>
    Array.from(root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`));
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command') as {
      command: string;
      turn?: string;
      to?: string;
      change?: { turn: string; path: string; to?: string };
      path?: string;
    }[];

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

  it('0 files: "No files changed.", no Accept all, Discard all or Open all', async () => {
    await show(task({ files: [], unresolved: 0 }));
    expect(within(region()).getByRole('heading').textContent).toBe(
      'Task result: 0 files changed, 0 to review',
    );
    expect(within(region()).getByText('No files changed.')).toBeDefined();
    expect(within(region()).queryByRole('button', { name: 'Accept all' })).toBeNull();
    expect(within(region()).queryByRole('button', { name: 'Open all' })).toBeNull();
  });

  it('1 file: the heading counts it, Accept all, Discard all and Open all name the task', async () => {
    await show(task());
    expect(within(region()).getByRole('heading').textContent).toBe(
      'Task result: 1 file changed, 1 to review',
    );
    // The answer's own list is not there: the task result takes its place.
    expect(byID('chat.changes')).toHaveLength(0);
    fireEvent.click(within(region()).getByRole('button', { name: 'Accept all' }));
    fireEvent.click(within(region()).getByRole('button', { name: 'Discard all' }));
    fireEvent.click(within(region()).getByRole('button', { name: 'Open all' }));
    fireEvent.click(within(region()).getByRole('button', { name: 'Accept' }));
    expect(commands()).toEqual([
      expect.objectContaining({
        command: WEBVIEW_ACTIONS.acceptAll.command,
        turn: 'msg_1',
        to: 'msg_3',
      }),
      expect.objectContaining({
        command: WEBVIEW_ACTIONS.discardAll.command,
        turn: 'msg_1',
        to: 'msg_3',
      }),
      expect.objectContaining({
        command: WEBVIEW_ACTIONS.openAll.command,
        turn: 'msg_1',
        to: 'msg_3',
      }),
      expect.objectContaining({
        command: WEBVIEW_ACTIONS.accept.command,
        change: { turn: 'msg_1', path: 'src/a.ts', to: 'msg_3' },
      }),
    ]);
  });

  it('a task of one user turn names no `to`', async () => {
    const one = task();
    delete one.to;
    await show(one);
    fireEvent.click(within(region()).getByRole('button', { name: 'Accept all' }));
    expect(commands()[0]?.turn).toBe('msg_1');
    expect(commands()[0]?.to).toBeUndefined();
  });

  it('30 files: all rows; 1,000 and more: 50 rows, Show all, and the note of the rest', async () => {
    await show(task({ files: paths(30).map((path) => row(path)), unresolved: 30 }));
    expect(byID('chat.change')).toHaveLength(30);
    stop?.();
    root.replaceChildren();
    await show(
      task({ files: paths(1000).map((path) => row(path)), moreChanges: 40, unresolved: 1040 }),
    );
    expect(byID('chat.change')).toHaveLength(50);
    expect(within(region()).getByRole('heading').textContent).toBe(
      'Task result: 1,040 files changed, 1,040 to review',
    );
    await click(screen.getByRole('button', { name: 'Show all 1,000 files' }));
    expect(byID('chat.change')).toHaveLength(1000);
    expect(byID('chat.task-note').map((note) => note.dataset.ocState)).toEqual(['more']);
  });

  it('snapshots off: the note alone; with files counted past the rows, Accept all (review 2 of #303, M2)', async () => {
    await show(task({ state: 'snapshotsOff', files: [], unresolved: 0 }));
    expect(screen.queryByRole('region', { name: /^Task result/ })).toBeNull();
    expect(byID('chat.task-note').map((note) => note.dataset.ocState)).toEqual(['snapshots-off']);
    stop?.();
    root.remove();
    root = document.createElement('div');
    document.body.append(root);
    await show(task({ state: 'snapshotsOff', files: [], moreChanges: 1, unresolved: 1 }));
    fireEvent.click(within(region()).getByRole('button', { name: 'Accept all' }));
    expect(commands()).toEqual([
      expect.objectContaining({ command: WEBVIEW_ACTIONS.acceptAll.command, turn: 'msg_1' }),
    ]);
  });

  it('nothing left to review: Accept all is disabled and posts nothing', async () => {
    await show(task({ files: [row('src/a.ts', { state: 'accepted' })], unresolved: 0 }));
    const accept = within(region()).getByRole('button', { name: 'Accept all' });
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(accept);
    expect(commands()).toEqual([]);
  });

  it('while the agent works: Discard all is disabled and says why', async () => {
    await show(task(), 'en', true);
    const discard = within(region()).getByRole('button', { name: 'Discard all' });
    expect(discard.getAttribute('aria-disabled')).toBe('true');
    expect(discard.getAttribute('title')).toBe('Stop the agent first to discard.');
    fireEvent.click(discard);
    expect(commands()).toEqual([]);
  });

  it('a file no diff lists: Open file and Accept, Discard disabled with the reason, and the note', async () => {
    await show(task({ unlisted: [{ path: 'gen/out.ts', state: 'unreviewed' }], unresolved: 2 }));
    const item = byID('chat.task-unlisted')[0];
    if (!item) throw new Error('no row');
    const discard = within(item).getByRole('button', { name: 'Discard' });
    expect(discard.getAttribute('aria-disabled')).toBe('true');
    expect(discard.getAttribute('title')).toBe('Use Revert to before this message');
    fireEvent.click(discard);
    fireEvent.click(within(item).getByRole('button', { name: 'Open file' }));
    fireEvent.click(within(item).getByRole('button', { name: 'Accept' }));
    expect(commands()).toEqual([
      // I4: the change, not a path the host would read as a link.
      expect.objectContaining({
        command: WEBVIEW_ACTIONS.openFile.command,
        change: { turn: 'msg_1', to: 'msg_3', path: 'gen/out.ts' },
      }),
      expect.objectContaining({
        command: WEBVIEW_ACTIONS.accept.command,
        change: { turn: 'msg_1', to: 'msg_3', path: 'gen/out.ts' },
      }),
    ]);
    expect(byID('chat.task-note').map((note) => note.dataset.ocState)).toEqual(['unlisted']);
  });

  it('while its files are read: "Task result", no count (review 1)', async () => {
    await show(task({ state: 'loading', files: [], unresolved: 0 }));
    expect(within(region()).getByRole('heading').textContent).toBe('Task result');
    expect(region().dataset.ocState).toBe('reading');
  });

  it('Show all sits right below the rows it reveals, before the files no diff lists (review 1)', async () => {
    await show(
      task({
        files: paths(60).map((path) => row(path)),
        unlisted: [{ path: 'gen/out.ts', state: 'unreviewed' }],
        unresolved: 61,
      }),
    );
    const order = Array.from(
      region().querySelectorAll<HTMLElement>(
        '[data-oc-id="chat.changes-show-all"], [data-oc-id="chat.task-unlisted"], [data-oc-id="chat.task-note"]',
      ),
    ).map((element) => element.dataset.ocId);
    expect(order).toEqual(['chat.changes-show-all', 'chat.task-unlisted', 'chat.task-note']);
    await click(screen.getByRole('button', { name: 'Show all 60 files' }));
    const rows = Array.from(
      region().querySelectorAll<HTMLElement>(
        '[data-oc-id="chat.change"], [data-oc-id="chat.task-unlisted"]',
      ),
    );
    expect(rows).toHaveLength(61);
    expect(rows.at(-1)?.dataset.ocId).toBe('chat.task-unlisted');
  });

  it('a staged revert took the task back: dimmed, its heading says so, no review', async () => {
    await show(task({ reverted: true }));
    expect(region().dataset.ocState).toBe('reverted');
    expect(within(region()).getByRole('heading').textContent).toBe(
      'Task result: 1 file changed, reverted',
    );
    expect(within(region()).queryByRole('button', { name: 'Accept all' })).toBeNull();
    expect(within(region()).queryByRole('button', { name: 'Accept' })).toBeNull();
  });

  it('a row opens its diff: the query names the task, the answer with it is shown', async () => {
    await show(task());
    await click(screen.getByRole('button', { name: /^src\/a\.ts, modified/ }));
    const query = posted.find(
      (message): message is DiffQueryMessage => (message as DiffQueryMessage).type === 'diffQuery',
    );
    expect(query).toMatchObject({ turn: 'msg_1', to: 'msg_3', path: 'src/a.ts' });
    const answer: DiffMessage = {
      type: 'diff',
      protocol: PROTOCOL,
      seq: query?.seq ?? -1,
      turn: 'msg_1',
      to: 'msg_3',
      path: 'src/a.ts',
      view: query?.view ?? 'compact',
      patch: '@@ -1 +1 @@\n-old\n+new\n',
    };
    await host(answer);
    expect(byID('chat.diff-line').map((line) => line.dataset.ocState)).toEqual([
      'hunk',
      'removed',
      'added',
    ]);
  });

  it('#343 (review 2 of #350, R2-N5): counts that are a lower bound say "at least", in the heading and the note of the rest (1 and n), also in German', async () => {
    const cases: [number, string, string][] = [
      [
        1,
        'Task result: at least 2 files changed, 2 to review',
        'At least 1 more file is not listed here: some subagents count as one file each. Open it in the diff editor or in the session’s changes.',
      ],
      [
        40,
        'Task result: at least 41 files changed, 41 to review',
        'At least 40 more files are not listed here: some subagents count as one file each. Open them in the diff editor or in the session’s changes.',
      ],
    ];
    for (const [more, heading, note] of cases) {
      stop?.();
      root.replaceChildren();
      await show(
        task({ files: [row('src/a.ts')], moreChanges: more, unresolved: more + 1, atLeast: true }),
      );
      expect(within(region()).getByRole('heading').textContent).toBe(heading);
      const notes = byID('chat.task-note').filter((one) => one.dataset.ocState === 'more');
      expect(notes.map((one) => one.textContent)).toEqual([note]);
    }
    stop?.();
    root.replaceChildren();
    await show(
      task({ files: [row('src/a.ts')], moreChanges: 1, unresolved: 2, atLeast: true }),
      'de',
    );
    expect(screen.getByRole('heading', { name: /^Ergebnis der Aufgabe/ }).textContent).toBe(
      'Ergebnis der Aufgabe: mindestens 2 Dateien geändert, 2 zu prüfen',
    );
  });

  it('German: the heading and the buttons', async () => {
    await show(task({ files: paths(2).map((path) => row(path)), unresolved: 2 }), 'de');
    expect(screen.getByRole('heading', { name: /^Ergebnis der Aufgabe/ }).textContent).toBe(
      'Ergebnis der Aufgabe: 2 Dateien geändert, 2 zu prüfen',
    );
    expect(screen.getByRole('button', { name: 'Alle annehmen' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Alle verwerfen' })).toBeDefined();
  });

  describe('rows that changed again after the task (#286)', () => {
    const marks = () => byID('chat.change-again').map((mark) => mark.textContent);

    it('none: no mark, no note, Discard as before', async () => {
      await show(task());
      expect(marks()).toEqual([]);
      expect(byID('chat.task-note')).toEqual([]);
      expect(byID('chat.change-discard')[0]?.dataset.ocState).toBeUndefined();
    });

    it('1: the row is marked, read with its name, its Discard says only the task is taken out, the note counts it', async () => {
      await show(
        task({
          files: [row('src/a.ts', { changedAgain: true }), row('src/b.ts')],
          unresolved: 2,
          changedAgain: 1,
        }),
      );
      expect(marks()).toEqual(['Changed again after this task']);
      const item = byID('chat.change')[0];
      if (!item) throw new Error('no row');
      expect(
        within(item).getByRole('button', { name: /^src\/a\.ts, modified/ }).textContent,
      ).toContain('Changed again after this task');
      const discard = within(item).getByRole('button', { name: 'Discard' });
      expect(discard.dataset.ocState).toBe('task-only');
      expect(discard.title).toBe(
        'Discard takes out only this task’s changes; if they no longer apply, it asks first',
      );
      expect(discard.getAttribute('aria-disabled')).toBeNull();
      // The row's Accept posts as before: the host asks first.
      await click(within(item).getByRole('button', { name: 'Accept' }));
      expect(commands().at(-1)?.change).toEqual({ turn: 'msg_1', to: 'msg_3', path: 'src/a.ts' });
      expect(byID('chat.change-discard')[1]?.dataset.ocState).toBeUndefined();
      const note = byID('chat.task-note');
      expect(note.map((one) => one.dataset.ocState)).toEqual(['again']);
      expect(note[0]?.textContent).toMatch(/^1 file changed again after this task: its diff/);
    });

    it('n and 1,000: each marked row, the note counts all of them, also past the rows', async () => {
      const files = paths(30).map((path) => row(path, { changedAgain: true }));
      await show(task({ files, unresolved: 30, changedAgain: 30 }));
      expect(marks()).toHaveLength(30);
      expect(byID('chat.task-note')[0]?.textContent).toMatch(/^30 files changed again/);
      stop?.();
      root.innerHTML = '';
      const many = paths(1000).map((path) => row(path, { changedAgain: true }));
      await show(task({ files: many, unresolved: 1000, changedAgain: 1000, moreChanges: 5 }));
      // 50 rows first (Show all).
      expect(marks()).toHaveLength(50);
      expect(byID('chat.task-note').map((one) => one.dataset.ocState)).toEqual(['again', 'more']);
      expect(byID('chat.task-note')[0]?.textContent).toMatch(/^1,000 files changed again/);
    });

    it('review 1, M2: an accepted or discarded row shows no mark; the accepted one keeps its Discard tooltip', async () => {
      await show(
        task({
          files: [
            row('src/a.ts', { changedAgain: true, state: 'accepted' }),
            row('src/b.ts', { changedAgain: true, state: 'discarded' }),
            row('src/c.ts', { changedAgain: true }),
          ],
          unresolved: 1,
          changedAgain: 1,
        }),
      );
      expect(marks()).toEqual(['Changed again after this task']);
      expect(byID('chat.change-discard').map((one) => one.dataset.ocState)).toEqual([
        'task-only',
        'discarded',
        'task-only',
      ]);
      expect(byID('chat.task-note')[0]?.textContent).toMatch(/^1 file changed again/);
    });

    it('a discarded or busy row keeps its own Discard state; a reverted task shows no note', async () => {
      await show(
        task({
          files: [row('src/a.ts', { changedAgain: true, state: 'discarded' })],
          unresolved: 0,
          changedAgain: 1,
        }),
      );
      expect(byID('chat.change-discard')[0]?.dataset.ocState).toBe('discarded');
      stop?.();
      root.innerHTML = '';
      await show(
        task({ files: [row('src/a.ts', { changedAgain: true })], changedAgain: 1 }),
        'en',
        true,
      );
      expect(byID('chat.change-discard')[0]?.dataset.ocState).toBe('busy');
      stop?.();
      root.innerHTML = '';
      await show(
        task({ files: [row('src/a.ts', { changedAgain: true })], changedAgain: 1, reverted: true }),
      );
      expect(byID('chat.task-note')).toEqual([]);
    });

    it('German: the mark, the Discard tooltip and the note', async () => {
      await show(task({ files: [row('src/a.ts', { changedAgain: true })], changedAgain: 2 }), 'de');
      expect(marks()).toEqual(['Nach dieser Aufgabe erneut geändert']);
      expect(byID('chat.change-discard')[0]?.title).toBe(
        'Verwerfen nimmt nur die Änderungen dieser Aufgabe heraus; passen sie nicht mehr, fragt es zuerst',
      );
      expect(byID('chat.task-note')[0]?.textContent).toMatch(
        /^2 Dateien wurden nach dieser Aufgabe/,
      );
    });
  });

  describe('the marks of review mode "per change" (#359)', () => {
    const marks = () => byID('chat.change-mark').map((mark) => mark.dataset.ocState);

    it('none: no mark', async () => {
      await show(task({ files: [row('src/a.ts', { marks: [] }), row('src/b.ts')] }));
      expect(marks()).toEqual([]);
    });

    it('1 and many: each mark on its row, read with the row, in English and German', async () => {
      await show(
        task({
          files: [
            row('src/a.ts', { marks: ['withoutReview'] }),
            row('src/b.ts', { marks: ['withoutReview', 'formatter', 'afterAccept'] }),
          ],
          unresolved: 2,
        }),
      );
      expect(marks()).toEqual(['withoutReview', 'withoutReview', 'formatter', 'afterAccept']);
      expect(byID('chat.change-mark').map((mark) => mark.textContent)).toEqual([
        'Written without review',
        'Written without review',
        'Changed by formatter',
        'Changed after you accepted it',
      ]);
      const item = byID('chat.change')[1];
      if (!item) throw new Error('no row');
      expect(
        within(item).getByRole('button', { name: /^src\/b\.ts, modified/ }).textContent,
      ).toContain('Changed after you accepted it');
      stop?.();
      root.replaceChildren();
      await show(
        task({
          files: [row('src/a.ts', { marks: ['withoutReview', 'formatter', 'afterAccept'] })],
        }),
        'de',
      );
      expect(byID('chat.change-mark').map((mark) => mark.textContent)).toEqual([
        'Ohne Prüfung geschrieben',
        'Vom Formatierer geändert',
        'Nach Ihrer Annahme geändert',
      ]);
    });

    it('a resolved row shows no mark', async () => {
      await show(
        task({
          files: [
            row('src/a.ts', { state: 'accepted', marks: ['withoutReview'] }),
            row('src/b.ts', { state: 'discarded', marks: ['formatter'] }),
          ],
          unresolved: 0,
        }),
      );
      expect(marks()).toEqual([]);
    });

    it('very large: 1,000 marked rows, the first 50 rows show their mark (Show all)', async () => {
      await show(
        task({
          files: paths(1000).map((path) => row(path, { marks: ['withoutReview'] })),
          unresolved: 1000,
        }),
      );
      expect(marks()).toHaveLength(50);
    });
  });

  describe("the subagents' changes (#303)", () => {
    const sources = (count: number) => [
      {},
      ...Array.from({ length: count - 1 }, (_, i) => ({
        child: `ses_c${String(i)}`,
        name: `agent${String(i)}`,
      })),
    ];
    const by = () => byID('chat.change-sources').map((one) => one.textContent);

    it('"Changed by" with 0, 1, 5, 6 and 50 sources: up to 5 names, then "+N"', async () => {
      const cases: [number, string | undefined][] = [
        [0, undefined],
        [1, 'Changed by main session'],
        [5, 'Changed by main session, agent0, agent1, agent2, agent3'],
        [6, 'Changed by main session, agent0, agent1, agent2, agent3 +1'],
        [50, 'Changed by main session, agent0, agent1, agent2, agent3 +45'],
      ];
      for (const [count, text] of cases) {
        await show(
          task({ files: [row('src/a.ts', count === 0 ? {} : { sources: sources(count) })] }),
        );
        expect(by()).toEqual(text === undefined ? [] : [text]);
        stop?.();
        stop = undefined;
        root.replaceChildren();
      }
    });

    it('5 and 6 sources: a row opens at most 5 diffs; deleted, "N more subagents" and no-diff sources open none', async () => {
      for (const [count, shown] of [
        [5, 5],
        [6, 5],
      ] as const) {
        await show(task({ files: [row('src/a.ts', { sources: sources(count) })] }));
        await click(screen.getByRole('button', { name: /^src\/a\.ts, modified/ }));
        expect(byID('chat.change-source')).toHaveLength(shown);
        stop?.();
        stop = undefined;
        root.replaceChildren();
      }
      await show(
        task({
          files: [
            row('src/a.ts', {
              sources: [
                { noDiff: true },
                { child: 'ses_d', name: 'gone', deleted: true },
                { more: 2 },
                { child: 'ses_c', name: 'explore' },
              ],
            }),
          ],
        }),
      );
      expect(by()).toEqual(['Changed by main session, gone (deleted), 2 more subagents, explore']);
      await click(screen.getByRole('button', { name: /^src\/a\.ts, modified/ }));
      expect(byID('chat.change-source').map((one) => one.dataset.ocState)).toEqual(['child']);
    });

    it('50 subagent lines; a 10,000-character name stays one line of text; a deleted subagent with 0 files has no Open', async () => {
      const long = 'x'.repeat(10_000);
      await show(
        task({
          files: [row('src/a.ts', { sources: [{}, { child: 'ses_c0', name: long }] })],
          subagents: [
            { id: 'ses_c0', name: long, files: 1 },
            ...Array.from({ length: 48 }, (_, i) => ({
              id: `ses_c${String(i + 1)}`,
              name: `agent${String(i + 1)}`,
              files: 2,
            })),
            { id: 'ses_gone', name: 'gone', files: 0, deleted: true },
          ],
          bySubagents: 1,
        }),
      );
      const lines = byID('chat.task-subagent');
      expect(lines).toHaveLength(50);
      expect(lines[0]?.textContent).toContain(`${long}: 1 file`);
      expect(lines.at(-1)?.dataset.ocState).toBe('deleted');
      expect(lines.at(-1)?.textContent).toBe('gone (deleted): 0 files');
      expect(byID('chat.task-subagent-open')).toHaveLength(49);
      expect(within(region()).getByRole('heading').textContent).toBe(
        'Task result: 1 file changed, 1 to review (1 file by subagents)',
      );
    });

    describe("a reverted task keeps its subagents' changes reviewable (#322)", () => {
      /** The labels of the Accept and Discard buttons of the row of `path`. */
      const actions = (path: string) => {
        const item = [...byID('chat.change'), ...byID('chat.task-unlisted')].find(
          (one) =>
            one.querySelector('[data-oc-id="chat.change-path"]')?.getAttribute('title') === path,
        );
        if (!item) throw new Error(`no row ${path}`);
        return within(item)
          .queryAllByRole('button')
          .map((button) => button.getAttribute('aria-label'))
          .filter((label) => label === 'Accept' || label === 'Discard');
      };
      const explore = { child: 'ses_c', name: 'explore' };

      it('0 subagent rows: the main session’s rows offer no review, also with the host flag', async () => {
        await show(task({ reverted: true, reviewSubagents: true, files: [row('src/a.ts')] }));
        expect(region().dataset.ocState).toBe('reverted');
        expect(actions('src/a.ts')).toEqual([]);
      });

      it('1 subagent: its rows keep Accept and Discard, the main session’s own rows none, the bar Accept all and Discard all', async () => {
        await show(
          task({
            reverted: true,
            reviewSubagents: true,
            files: [
              row('src/a.ts', { sources: [{}, explore] }),
              row('src/b.ts', { sources: [explore] }),
              row('src/c.ts', { sources: [{}] }),
            ],
            unlisted: [
              { path: 'src/u.ts', state: 'unreviewed', sources: [{ more: 2 }] },
              { path: 'src/v.ts', state: 'unreviewed', sources: [{}] },
            ],
            unresolved: 3,
            bySubagents: 3,
            subagents: [{ id: 'ses_c', name: 'explore', files: 2 }],
          }),
        );
        expect(region().dataset.ocState).toBe('reverted');
        expect(within(region()).getByRole('heading').textContent).toBe(
          'Task result: 5 files changed, reverted (3 files by subagents)',
        );
        expect(actions('src/a.ts')).toEqual(['Accept', 'Discard']);
        expect(actions('src/b.ts')).toEqual(['Accept', 'Discard']);
        expect(actions('src/c.ts')).toEqual([]);
        // Rows no diff lists: Accept, and Discard disabled as ever, for "N more subagents" only.
        expect(actions('src/u.ts')).toEqual(['Accept', 'Discard']);
        expect(actions('src/v.ts')).toEqual([]);
        await click(within(region()).getByRole('button', { name: 'Accept all' }));
        await click(within(region()).getByRole('button', { name: 'Discard all' }));
        await click(byID('chat.change-accept')[1] as HTMLElement);
        expect(commands().slice(-3)).toEqual([
          expect.objectContaining({ command: WEBVIEW_ACTIONS.acceptAll.command, turn: 'msg_1' }),
          expect.objectContaining({ command: WEBVIEW_ACTIONS.discardAll.command, turn: 'msg_1' }),
          expect.objectContaining({
            command: WEBVIEW_ACTIONS.accept.command,
            change: expect.objectContaining({ path: 'src/b.ts', task: true }) as unknown,
          }),
        ]);
        // #334 (review 2 of #322, N-e): each says the result was shown reverted, so the host does
        // nothing once Undo revert brought the task back.
        expect(commands().slice(-3)).toEqual([
          expect.objectContaining({ reverted: true }),
          expect.objectContaining({ reverted: true }),
          expect.objectContaining({
            change: expect.objectContaining({ reverted: true }) as unknown,
          }),
        ]);
      });

      it('#334 (N-e): a result not shown reverted sends no `reverted`', async () => {
        await show(
          task({
            files: [row('src/b.ts', { sources: [explore] })],
            unresolved: 1,
            bySubagents: 1,
          }),
        );
        await click(within(region()).getByRole('button', { name: 'Accept all' }));
        await click(byID('chat.change-accept')[0] as HTMLElement);
        const sent = commands().slice(-2);
        expect(sent).toHaveLength(2);
        expect(sent[0]).not.toHaveProperty('reverted');
        expect(sent[1]?.change).toBeDefined();
        expect(sent[1]?.change).not.toHaveProperty('reverted');
      });

      it('a row the main session changed whose other sources are a deleted subagent or "N more" stays dimmed (review 1, M2); alone they keep Accept', async () => {
        const deleted = { child: 'ses_d', name: 'review', deleted: true as const };
        await show(
          task({
            reverted: true,
            reviewSubagents: true,
            files: [row('src/a.ts', { sources: [{}, deleted] })],
            unlisted: [
              { path: 'src/m.ts', state: 'unreviewed', sources: [{}, { more: 2 }] },
              { path: 'src/d.ts', state: 'unreviewed', sources: [deleted] },
              { path: 'src/u.ts', state: 'unreviewed', sources: [{ more: 2 }] },
              { path: 'src/x.ts', state: 'unreviewed', sources: [{}, deleted, explore] },
            ],
            unresolved: 3,
            bySubagents: 5,
          }),
        );
        expect(actions('src/a.ts')).toEqual([]);
        expect(actions('src/m.ts')).toEqual([]);
        expect(actions('src/d.ts')).toEqual(['Accept', 'Discard']);
        expect(actions('src/u.ts')).toEqual(['Accept', 'Discard']);
        // A subagent whose session is there: its own change, apart from the main session's.
        expect(actions('src/x.ts')).toEqual(['Accept', 'Discard']);
      });

      it('a subagent whose change the revert took out of the file (#332, `restored`): its row stays dimmed; with another subagent’s change still there, the row keeps its review', async () => {
        const out = { ...explore, restored: true as const };
        const other = { child: 'ses_e', name: 'general' };
        await show(
          task({
            reverted: true,
            reviewSubagents: true,
            files: [
              row('src/a.ts', { sources: [{}, out] }),
              row('src/b.ts', { sources: [{}, out, other] }),
              row('src/c.ts', { sources: [{}, out, { ...other, restored: true as const }] }),
            ],
            unresolved: 1,
            bySubagents: 3,
          }),
        );
        expect(actions('src/a.ts')).toEqual([]);
        expect(actions('src/b.ts')).toEqual(['Accept', 'Discard']);
        expect(actions('src/c.ts')).toEqual([]);
      });

      it('5 subagents and 1,000 rows: each subagent row keeps its review', async () => {
        const many = paths(1_000).map((path, i) =>
          row(path, {
            sources: [{ child: `ses_c${String(i % 5)}`, name: `agent${String(i % 5)}` }],
          }),
        );
        await show(
          task({
            reverted: true,
            reviewSubagents: true,
            files: many,
            unresolved: 1_000,
            bySubagents: 1_000,
          }),
        );
        await click(screen.getByRole('button', { name: /^Show all/ }));
        expect(byID('chat.change-accept')).toHaveLength(1_000);
      });

      it('every subagent change resolved: Accept all is disabled; without the host flag no review at all', async () => {
        await show(
          task({
            reverted: true,
            reviewSubagents: true,
            files: [row('src/b.ts', { sources: [explore], state: 'accepted' })],
            unresolved: 0,
          }),
        );
        expect(
          within(region())
            .getByRole('button', { name: 'Accept all' })
            .getAttribute('aria-disabled'),
        ).toBe('true');
        stop?.();
        stop = undefined;
        root.replaceChildren();
        await show(task({ reverted: true, files: [row('src/b.ts', { sources: [explore] })] }));
        expect(within(region()).queryByRole('button', { name: 'Accept all' })).toBeNull();
        expect(actions('src/b.ts')).toEqual([]);
      });
    });

    it('German: "Changed by", the subagent lines, "N more subagents" and the count by subagents', async () => {
      await show(
        task({
          files: [
            row('src/a.ts', { sources: [{}, { child: 'ses_c', name: 'explore' }, { more: 2 }] }),
            row('src/b.ts', { sources: [{ child: 'ses_c', name: 'explore' }] }),
          ],
          unresolved: 2,
          subagents: [
            { id: 'ses_c', name: 'explore', files: 2 },
            { id: 'ses_d', name: 'review', files: 0, deleted: true },
          ],
          bySubagents: 2,
        }),
        'de',
      );
      expect(by()).toEqual([
        'Geändert von Hauptsitzung, explore, 2 weitere Subagenten',
        'Geändert von explore',
      ]);
      expect(byID('chat.task-subagent').map((one) => one.textContent)).toEqual([
        'explore: 2 DateienÖffnen',
        'review (gelöscht): 0 Dateien',
      ]);
      expect(screen.getByRole('heading', { name: /^Ergebnis der Aufgabe/ }).textContent).toBe(
        'Ergebnis der Aufgabe: 2 Dateien geändert, 2 zu prüfen (2 Dateien durch Subagenten)',
      );
    });
  });
});
