// @vitest-environment jsdom
// SPEC-CHG-02 per session, FR-CHG-01 (issue 254): the session's changes panel in the app. "Changes
// (n)" in the header, hidden at 0; the panel opens and closes from the host's `run`, asks for its
// groups (`changesQuery`) and shows the answer: groups newest first, the first 20 open, a closed
// one read only once opened, a turn of more than 1,000 files in pages, "Load earlier messages".
// Escape closes it and gives the focus back to the button. In English and German.
import { act, fireEvent, screen } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChangesQueryMessage,
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewChange,
  ViewChangesGroup,
  ViewMessage,
  ViewSession,
} from '../../src/chat/protocol';
import { OPEN_GROUPS, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { changesGroupKey } from '../../src/webview/state';

const ROOT = join(import.meta.dirname, '..', '..');
const bundle = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as Record<string, string>;
const texts = (translations?: Record<string, string>): ChatStrings =>
  chatStrings((key, ...args) =>
    (translations?.[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
      String(args[Number(index)]),
    ),
  );
const EN = texts();

const view = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Changes',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  approval: 'asConfigured',
  ...extra,
});

const change = (path: string, extra: Partial<ViewChange> = {}): ViewChange => ({
  path,
  kind: 'modified',
  added: 1,
  removed: 1,
  state: 'unreviewed',
  ...extra,
});
const paths = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => change(`src/f${String(from + index)}.ts`));

/** A group of `files` files; open ones (by the host's default) come with their first page. */
const group = (
  index: number,
  files: number,
  extra: Partial<ViewChangesGroup> = {},
): ViewChangesGroup => ({
  turn: `msg_u${String(index)}`,
  messageID: `msg_a${String(index)}`,
  title: `Ask ${String(index)}`,
  at: Date.UTC(2026, 11, 8, 9, 0, index),
  files,
  reviewed: 0,
  rows: {
    page: 0,
    changes: { turn: `msg_u${String(index)}`, state: 'ready', files: paths(files) },
  },
  ...extra,
});

describe("the session's changes panel (SPEC-CHG-02 per session, issue 254)", () => {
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
  const init = (
    session: ViewSession,
    extra: Partial<InitMessage> = {},
    strings: ChatStrings = EN,
  ): InitMessage => ({
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings,
    theme: 'dark',
    session,
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: [],
    ...extra,
  });
  const open = async (session: ViewSession, extra: Partial<InitMessage> = {}) => {
    stop = start(api, root);
    await host(init(session, extra));
  };
  const byId = (id: string) => root.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
  const allById = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const queries = () =>
    posted.filter(
      (message): message is ChangesQueryMessage =>
        (message as { type?: string }).type === 'changesQuery',
    );
  const run = (block?: string) =>
    host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'showChanges',
      ...(block === undefined ? {} : { block }),
    });
  const answer = (groups: ViewChangesGroup[], older = false, loadingOlder = false) =>
    host({
      type: 'sessionChanges',
      protocol: PROTOCOL,
      seq: queries().at(-1)?.seq ?? 0,
      groups,
      history: { older, loadingOlder },
    });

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

  it('hides "Changes" at 0, without a count, with a count that is none, and without its strings', async () => {
    await open(view());
    expect(byId('chat.changes-button')).toBeNull();
    for (const changes of [0, -1, 1.5, Number.NaN]) {
      await host({ type: 'patch', protocol: PROTOCOL, session: view({ changes }) });
      expect(byId('chat.changes-button'), String(changes)).toBeNull();
    }
    // An older host: no panel strings, no button.
    const changes = { ...EN.changes };
    delete changes.panel;
    await host(init(view({ changes: 3 }), {}, { ...EN, changes } as ChatStrings));
    expect(byId('chat.changes-button')).toBeNull();
  });

  it.each([
    [1, 'Changes (1)'],
    [30, 'Changes (30)'],
    [1000, 'Changes (1,000)'],
    [1_000_000, 'Changes (1,000,000)'],
  ])(
    'names %i changed files "%s"; a click runs the command with no block',
    async (changes, name) => {
      await open(view({ changes }));
      const button = screen.getByRole('button', { name });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(button.getAttribute('title')).toBe(name);
      posted = [];
      fireEvent.click(button);
      expect(posted).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.showChanges.command, sessionID: 'ses_a' },
      ]);
      // Nothing opens before the host runs the command.
      expect(byId('chat.changes-panel')).toBeNull();
      expect(queries()).toEqual([]);
    },
  );

  it("opens on the host's run, asks for its groups, reads; closes on the next run and says so", async () => {
    await open(view({ changes: 2 }));
    await run();
    const panel = screen.getByRole('region', { name: 'Changes' });
    expect(panel.getAttribute('data-oc-state')).toBe('reading');
    expect(byId('chat.changes-panel-note')?.textContent).toBe('Reading the changes...');
    const button = screen.getByRole('button', { name: 'Changes (2)' });
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe(panel.id);
    expect(queries()).toEqual([
      { type: 'changesQuery', sessionID: 'ses_a', seq: 0, open: true, groups: [] },
    ]);
    await answer([group(1, 1), group(0, 1)]);
    expect(panel.getAttribute('data-oc-state')).toBeNull();
    expect(allById('chat.changes-group-title').map((each) => each.textContent)).toEqual([
      'Ask 1',
      'Ask 0',
    ]);
    await run();
    expect(byId('chat.changes-panel')).toBeNull();
    expect(queries().at(-1)).toMatchObject({ open: false, groups: [] });
    // Open again: asks anew, its old answer is gone.
    await run();
    expect(byId('chat.changes-panel')?.getAttribute('data-oc-state')).toBe('reading');
    expect(queries().at(-1)).toMatchObject({ open: true });
  });

  it('ignores an answer to an older query', async () => {
    await open(view({ changes: 2 }));
    await run();
    await host({
      type: 'sessionChanges',
      protocol: PROTOCOL,
      seq: 99,
      groups: [group(0, 1)],
      history: { older: false, loadingOlder: false },
    });
    expect(byId('chat.changes-panel')?.getAttribute('data-oc-state')).toBe('reading');
    expect(byId('chat.changes-groups')).toBeNull();
  });

  it('says so when the loaded messages changed no file', async () => {
    await open(view({ changes: 1 }));
    await run();
    await answer([]);
    expect(byId('chat.changes-panel-note')?.getAttribute('data-oc-state')).toBe('no-changes');
    expect(byId('chat.changes-panel-note')?.textContent).toBe('No changes in the loaded messages.');
    expect(byId('chat.changes-groups')).toBeNull();
  });

  it.each([1, 30, 1000])(
    'shows a group of %i files with its counts, its rows and Open all',
    async (files) => {
      await open(view({ changes: files }));
      await run();
      await answer([group(0, files, { reviewed: files === 1 ? 1 : 2 })]);
      const reviewed = files === 1 ? 1 : 2;
      expect(byId('chat.changes-group-counts')?.textContent).toBe(
        `${files === 1 ? '1 file' : `${files.toLocaleString('en')} files`} · ${String(reviewed)} of ${files.toLocaleString('en')} reviewed`,
      );
      expect(allById('chat.change')).toHaveLength(files);
      // The rows are the answers' rows: Open diff, Accept and Discard on each.
      expect(allById('chat.change-accept')).toHaveLength(files);
      posted = [];
      fireEvent.click(byId('chat.changes-group-open-all') as HTMLElement);
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.openAll.command,
          sessionID: 'ses_a',
          turn: 'msg_u0',
        },
      ]);
    },
  );

  it('marks a reverted and a running group', async () => {
    await open(view({ changes: 2 }));
    await run();
    await answer([group(1, 1, { running: true }), group(0, 1, { reverted: true })]);
    const groups = allById('chat.changes-group');
    expect(groups.map((each) => each.getAttribute('data-oc-state'))).toEqual([
      'running',
      'reverted',
    ]);
    expect(allById('chat.changes-group-counts').map((each) => each.textContent)).toEqual([
      '1 file · 0 of 1 reviewed · Running',
      '1 file · 0 of 1 reviewed · Reverted',
    ]);
  });

  it('review 1: an open group the host does not load says why, and never reads for good', async () => {
    await open(view({ changes: 3 }));
    await run();
    const unloaded = (index: number, why: 'evicted' | 'tooMany') => {
      const each = group(index, 1, { unloaded: why });
      delete each.rows;
      return each;
    };
    await answer([group(2, 1), unloaded(1, 'evicted'), unloaded(0, 'tooMany')]);
    const notes = allById('chat.changes-group-note');
    expect(notes.map((each) => each.getAttribute('data-oc-state'))).toEqual([
      'evicted',
      'too-many',
    ]);
    expect(notes.map((each) => each.textContent)).toEqual([
      'These changes did not fit beside the other open groups. Close some of them, then open this one again.',
      'Too many files are open in this panel. Close some groups to see this one.',
    ]);
    // None of them reads.
    expect(
      allById('chat.changes-note').filter(
        (each) => each.getAttribute('data-oc-state') === 'reading',
      ),
    ).toEqual([]);
  });

  it.each([51, 1000])(
    'review 1: a group of %i files shows 50 rows and "Show all", which asks for the whole page',
    async (files) => {
      await open(view({ changes: files }));
      await run();
      const shown = group(0, 50);
      shown.files = files;
      if (shown.rows) shown.rows.cut = files - 50;
      await answer([shown, group(1, 1)]);
      expect(allById('chat.change')).toHaveLength(51);
      const buttons = allById('chat.changes-group-show-all');
      expect(buttons).toHaveLength(1);
      const button = buttons[0] as HTMLElement;
      expect(button.textContent).toBe(`Show all ${files.toLocaleString('en')} files`);
      expect(button.getAttribute('data-block')).toBe('changes-panel/all/msg_u0');
      const asked = queries().length;
      posted = [];
      fireEvent.click(button);
      // The button runs the command; the host runs it back in the page.
      expect(posted).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.showAll.command,
          sessionID: 'ses_a',
          block: 'changes-panel/all/msg_u0',
        },
      ]);
      expect(queries()).toHaveLength(0);
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'showAll',
        block: 'changes-panel/all/msg_u0',
      });
      expect(queries()).toHaveLength(1);
      expect(asked).toBeGreaterThan(0);
      expect(queries().at(-1)?.groups).toEqual([
        { turn: 'msg_u0', open: true, page: 0, all: true },
      ]);
      // Closed and opened again: still shown whole.
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'toggleBlock',
        block: changesGroupKey('msg_u0'),
      });
      expect(queries().at(-1)?.groups).toEqual([
        { turn: 'msg_u0', open: false, page: 0, all: true },
      ]);
    },
  );

  it('review 1: the range of a page shown by its first 50 rows counts the whole page', async () => {
    await open(view({ changes: 2345 }));
    await run();
    await answer([
      group(0, 2345, {
        rows: {
          page: 1,
          changes: { turn: 'msg_u0', state: 'ready', files: paths(50, 1000), moreChanges: 345 },
          cut: 950,
        },
      }),
    ]);
    expect(byId('chat.changes-group-range')?.textContent).toBe('Files 1,001 to 2,000 of 2,345');
    expect(allById('chat.change')).toHaveLength(50);
    expect(byId('chat.changes-group-show-all')?.textContent).toBe('Show all 1,000 files');
    expect(allById('chat.changes-group-page').map((each) => each.textContent)).toEqual([
      'Show the previous 1,000 files',
      'Show the next 345 files',
    ]);
  });

  it('review 1: a group without a title, a long title and Open all name it', async () => {
    await open(view({ changes: 2 }));
    await run();
    const long = 'x'.repeat(200);
    await answer([group(1, 1, { title: '' }), group(0, 1, { title: long })]);
    const titles = allById('chat.changes-group-title');
    expect(titles.map((each) => each.textContent)).toEqual(['Message without text', long]);
    expect(titles.map((each) => each.getAttribute('title'))).toEqual([
      'Message without text',
      long,
    ]);
    expect(
      allById('chat.changes-group-open-all').map((each) => each.getAttribute('aria-label')),
    ).toEqual(['Open all: Message without text', `Open all: ${long}`]);
  });

  it('opens the first 20 of 21 groups; the 21st, opened, is asked for once', async () => {
    await open(view({ changes: 21 }));
    await run();
    const groups = Array.from({ length: 21 }, (_, index) => {
      const each = group(20 - index, 1);
      if (index >= OPEN_GROUPS) delete each.rows;
      return each;
    });
    await answer(groups);
    const toggles = allById('chat.changes-group-toggle');
    expect(toggles).toHaveLength(21);
    expect(toggles.map((each) => each.getAttribute('aria-expanded'))).toEqual([
      ...Array.from({ length: 20 }, () => 'true'),
      'false',
    ]);
    expect(allById('chat.changes-group-rows')).toHaveLength(20);
    const asked = queries().length;
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'toggleBlock',
      block: changesGroupKey('msg_u0'),
    });
    expect(queries()).toHaveLength(asked + 1);
    expect(queries().at(-1)?.groups).toEqual([{ turn: 'msg_u0', open: true, page: 0 }]);
    // Open, it reads until the answer comes; drawing it again asks nothing more.
    expect(allById('chat.changes-group-rows')).toHaveLength(21);
    expect(allById('chat.changes-note').at(-1)?.getAttribute('data-oc-state')).toBe('reading');
    await answer(groups.map((each, index) => (index === 20 ? group(0, 1) : each)));
    expect(queries()).toHaveLength(asked + 1);
    expect(allById('chat.change')).toHaveLength(21);
  });

  it('shows a turn of 2,001 files by 1,000: the range, the previous and the next page', async () => {
    await open(view({ changes: 2001 }));
    await run('msg_u0/page/1');
    expect(queries().at(-1)?.groups).toEqual([{ turn: 'msg_u0', open: true, page: 1 }]);
    await answer([
      group(0, 2001, {
        rows: {
          page: 1,
          changes: {
            turn: 'msg_u0',
            state: 'ready',
            files: paths(1000, 1000),
            moreChanges: 1,
          },
        },
      }),
    ]);
    expect(byId('chat.changes-group-range')?.textContent).toBe('Files 1,001 to 2,000 of 2,001');
    expect(allById('chat.change')).toHaveLength(1000);
    const [previous, next] = allById('chat.changes-group-page');
    expect(previous?.textContent).toBe('Show the previous 1,000 files');
    expect(next?.textContent).toBe('Show 1 more file');
    posted = [];
    fireEvent.click(next as HTMLElement);
    fireEvent.click(previous as HTMLElement);
    expect(posted).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.showChanges.command,
        sessionID: 'ses_a',
        block: 'msg_u0/page/2',
      },
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.showChanges.command,
        sessionID: 'ses_a',
        block: 'msg_u0/page/0',
      },
    ]);
    // The host runs it: the group stays open, on its last page.
    await run('msg_u0/page/2');
    expect(queries().at(-1)?.groups).toEqual([{ turn: 'msg_u0', open: true, page: 2 }]);
    await answer([
      group(0, 2001, {
        rows: { page: 2, changes: { turn: 'msg_u0', state: 'ready', files: paths(1, 2000) } },
      }),
    ]);
    expect(byId('chat.changes-group-range')?.textContent).toBe('Files 2,001 to 2,001 of 2,001');
    expect(
      allById('chat.changes-group-page').map((each) => each.getAttribute('data-oc-state')),
    ).toEqual(['previous']);
  });

  it('a group of 1,000 files has no pages', async () => {
    await open(view({ changes: 1000 }));
    await run();
    await answer([group(0, 1000)]);
    expect(byId('chat.changes-group-range')).toBeNull();
    expect(byId('chat.changes-group-page')).toBeNull();
  });

  it("opens from the answer's note of more files, at its group and its second page, which takes the focus", async () => {
    const messages: ViewMessage[] = [
      { id: 'msg_u0', role: 'user', text: 'Rename' },
      {
        id: 'msg_a0',
        role: 'assistant',
        parts: [{ kind: 'text', text: 'Done.', state: 'done' }],
        changes: { turn: 'msg_u0', state: 'ready', files: paths(1000), moreChanges: 1 },
      },
    ];
    await open(view({ changes: 1001 }), { messages });
    posted = [];
    fireEvent.click(screen.getByRole('button', { name: 'Show in Changes' }));
    expect(posted).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.showChanges.command,
        sessionID: 'ses_a',
        block: 'msg_u0/page/1',
      },
    ]);
    await run('msg_u0/page/1');
    expect(queries().at(-1)?.groups).toEqual([{ turn: 'msg_u0', open: true, page: 1 }]);
    await answer([
      group(1, 1),
      group(0, 1001, {
        rows: {
          page: 1,
          changes: { turn: 'msg_u0', state: 'ready', files: paths(1, 1000) },
        },
      }),
    ]);
    const toggle = allById('chat.changes-group-toggle')[1];
    expect(document.activeElement).toBe(toggle);
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  });

  it('Escape closes the panel and gives the focus back to "Changes"', async () => {
    await open(view({ changes: 1 }));
    await run();
    await answer([group(0, 1)]);
    const toggle = byId('chat.changes-group-toggle') as HTMLElement;
    toggle.focus();
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(byId('chat.changes-panel')).toBeNull();
    expect(document.activeElement).toBe(byId('chat.changes-button'));
    expect(queries().at(-1)).toMatchObject({ open: false });
  });

  it('"Load earlier messages" at the end runs its command; while the page loads it says so', async () => {
    await open(view({ changes: 1 }), { history: { older: true, loadingOlder: false } });
    await run();
    await answer([group(0, 1)], true);
    const load = screen.getByRole('button', { name: 'Load earlier messages' });
    expect(load).toBe(byId('chat.changes-load-earlier'));
    posted = [];
    fireEvent.click(load);
    expect(posted).toEqual([
      { type: 'command', command: WEBVIEW_ACTIONS.loadOlder.command, sessionID: 'ses_a' },
    ]);
    await answer([group(0, 1)], true, true);
    expect(byId('chat.changes-load-earlier')).toBeNull();
    expect(byId('chat.changes-panel-note')?.textContent).toBe('Loading earlier messages...');
    // No older page: neither.
    await answer([group(0, 1)], false);
    expect(byId('chat.changes-load-earlier')).toBeNull();
    expect(byId('chat.changes-panel-note')).toBeNull();
  });

  it('closes when another session is shown, and opens again empty', async () => {
    await open(view({ changes: 1 }));
    await run();
    await answer([group(0, 1)]);
    await host(init(view({ id: 'ses_b', changes: 1 }), { sessionID: 'ses_b' }));
    expect(byId('chat.changes-panel')).toBeNull();
  });

  it('speaks German (SPEC-PLAT-01)', async () => {
    const de = texts(bundle('l10n/bundle.l10n.de.json'));
    stop = start(api, root);
    await host({ ...init(view({ changes: 5 }), {}, de), language: 'de' });
    const button = screen.getByRole('button', { name: 'Änderungen (5)' });
    expect(button).toBe(byId('chat.changes-button'));
    await run();
    expect(screen.getByRole('region', { name: 'Änderungen' })).toBeTruthy();
    expect(byId('chat.changes-panel-note')?.textContent).toBe('Die Änderungen werden gelesen...');
    await answer(
      [
        group(0, 2001, {
          reviewed: 2,
          rows: {
            page: 1,
            changes: { turn: 'msg_u0', state: 'ready', files: paths(2, 1000), moreChanges: 999 },
          },
        }),
      ],
      true,
    );
    expect(byId('chat.changes-group-counts')?.textContent).toBe(
      '2.001 Dateien · 2 von 2.001 geprüft',
    );
    expect(byId('chat.changes-group-range')?.textContent).toBe('Dateien 1.001 bis 1.002 von 2.001');
    expect(allById('chat.changes-group-page').map((each) => each.textContent)).toEqual([
      'Die vorherigen 1.000 Dateien anzeigen',
      'Die nächsten 999 Dateien anzeigen',
    ]);
    expect(byId('chat.changes-load-earlier')?.textContent).toBe('Frühere Nachrichten laden');
    // Review 1: the untitled group, its Open all, its 50 rows and the note of one not loaded.
    const cut = group(1, 50, { title: '' });
    cut.files = 51;
    if (cut.rows) cut.rows.cut = 1;
    const evicted = group(0, 1, { unloaded: 'evicted' });
    delete evicted.rows;
    await answer([cut, evicted]);
    expect(byId('chat.changes-group-title')?.textContent).toBe('Nachricht ohne Text');
    expect(byId('chat.changes-group-open-all')?.getAttribute('aria-label')).toBe(
      'Alle öffnen: Nachricht ohne Text',
    );
    expect(byId('chat.changes-group-show-all')?.textContent).toBe('Alle 51 Dateien anzeigen');
    expect(byId('chat.changes-group-note')?.textContent).toBe(
      'Diese Änderungen passen nicht neben die anderen geöffneten Gruppen. Schließen Sie einige davon und öffnen Sie diese dann erneut.',
    );
  });
});
