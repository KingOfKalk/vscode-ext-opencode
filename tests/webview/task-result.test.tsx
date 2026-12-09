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

  it('German: the heading and the buttons', async () => {
    await show(task({ files: paths(2).map((path) => row(path)), unresolved: 2 }), 'de');
    expect(screen.getByRole('heading', { name: /^Ergebnis der Aufgabe/ }).textContent).toBe(
      'Ergebnis der Aufgabe: 2 Dateien geändert, 2 zu prüfen',
    );
    expect(screen.getByRole('button', { name: 'Alle annehmen' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Alle verwerfen' })).toBeDefined();
  });
});
