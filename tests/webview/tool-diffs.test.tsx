// @vitest-environment jsdom
// SPEC-CHAT-04, SPEC-CHG-03, FR-UI-01, decision 8 of #16 (#234): the diffs in the rows of `edit` and
// `patch` calls, and "Show in changed files" for the others, as a user and a screen reader get
// them, driven by host messages, queried by role first.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChatStrings,
  DiffMessage,
  DiffQueryMessage,
  HostMessage,
  ViewChange,
  ViewMessage,
  ViewTool,
  ViewToolFile,
} from '../../src/chat/protocol';
import { PROTOCOL, SHOWN_CHANGES, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;

const file = (path: string, extra: Partial<ViewToolFile> = {}): ViewToolFile => ({
  path,
  kind: 'modified',
  added: 1,
  removed: 1,
  ...extra,
});
const call = (name: string, extra: Partial<ViewTool> = {}): ViewTool => ({
  kind: 'tool',
  id: 'call_1',
  name,
  status: 'completed',
  icon: name === 'write' ? 'new-file' : 'edit',
  input: '{}',
  ...extra,
});
const editOf = (files: ViewToolFile[], extra: Partial<ViewTool> = {}): ViewTool =>
  call('edit', {
    target: files[0]?.path ?? 'a.ts',
    files,
    changed: {
      added: files.reduce((sum, one) => sum + one.added, 0),
      removed: files.reduce((sum, one) => sum + one.removed, 0),
    },
    ...extra,
  });
const answer = (part: ViewTool, changes?: ViewMessage['changes']): ViewMessage => ({
  id: 'msg_2',
  role: 'assistant',
  parts: [part],
  ...(changes ? { changes } : {}),
});
const MESSAGES = (part: ViewTool, changes?: ViewMessage['changes']): ViewMessage[] => [
  { id: 'msg_1', role: 'user', text: 'Go' },
  answer(part, changes),
];
const change = (path: string): ViewChange => ({
  path,
  kind: 'modified',
  added: 1,
  removed: 1,
  state: 'unreviewed',
});

const PATCH = [
  'Index: src/a.ts',
  '='.repeat(10),
  '--- src/a.ts',
  '+++ src/a.ts',
  '@@ -1,2 +1,2 @@',
  ' keep',
  '-old',
  '+new',
  '',
].join('\n');

describe('the diffs in the rows of edit and patch calls (SPEC-CHAT-04, #234)', () => {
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
  const strings = (language = 'en'): ChatStrings =>
    chatStrings((key, ...args) =>
      ((language === 'de' ? DE[key] : undefined) ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
        String(args[Number(index)]),
      ),
    );
  const initOf = (messages: ViewMessage[], language = 'en', old = false): HostMessage => {
    const { changes, ...rest } = strings(language);
    return {
      type: 'init',
      protocol: PROTOCOL,
      sessionID: 'ses_a',
      language,
      // An older host sends no `changes` strings.
      strings: old ? rest : { ...rest, changes },
      theme: 'dark',
      session: {
        id: 'ses_a',
        title: 'Session',
        status: 'idle',
        statusText: 'Idle',
        icon: 'circle-outline',
        presence: 'known',
      },
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
      messages,
    };
  };
  const show = async (messages: ViewMessage[], language = 'en', old = false) => {
    stop = start(api, root);
    await host(initOf(messages, language, old));
  };
  /** Clicks a button and, as the host does, runs its command in the page (FR-UI-01). */
  const click = async (button: HTMLElement) => {
    const before = posted.length;
    fireEvent.click(button);
    const sent = posted.slice(before).at(-1) as { command?: string; block?: string } | undefined;
    const action = Object.values(WEBVIEW_ACTIONS).find((entry) => entry.command === sent?.command);
    expect(action, 'the button runs a command').toBeDefined();
    if (action && 'run' in action && action.run !== 'copyCode' && action.run !== 'revealChange') {
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: action.run,
        ...(sent?.block !== undefined ? { block: sent.block } : {}),
      });
    }
  };
  const byID = (id: string) =>
    Array.from(root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`));
  const queries = () =>
    posted.filter(
      (message): message is DiffQueryMessage => (message as DiffQueryMessage).type === 'diffQuery',
    );
  const answerDiff = (query: DiffQueryMessage | undefined, extra: Partial<DiffMessage>) =>
    host({
      type: 'diff',
      protocol: PROTOCOL,
      seq: query?.seq ?? -1,
      turn: query?.turn ?? '',
      path: query?.path ?? '',
      view: query?.view ?? 'compact',
      ...extra,
    });
  const openCall = (name: RegExp | string) => click(screen.getByRole('button', { name }));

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

  describe('the row', () => {
    // SPEC-CHAT-04 AC-5
    it('an edit of 1 file: "+3 −1" at the end of the row, in the name of the button', async () => {
      await show(MESSAGES(editOf([file('src/a.ts', { added: 3, removed: 1 })])));
      expect(byID('chat.tool-lines')[0]?.textContent).toBe('+3 −1');
      expect(screen.getByRole('button', { name: /^edit src\/a\.ts, \+3 −1, Done/ })).toBeDefined();
    });

    it('a call without a diff of its own (or an older host) has no counts', async () => {
      await show(MESSAGES(call('edit', { target: 'src/a.ts', reveal: true })));
      expect(byID('chat.tool-lines')).toEqual([]);
      stop?.();
      posted = [];
      await show(MESSAGES(editOf([file('src/a.ts')])), 'en', true);
      expect(byID('chat.tool-lines')).toEqual([]);
      await openCall(/^edit src\/a\.ts/);
      // Expanded: input and output as before, no diffs, no query.
      expect(byID('chat.tool-diffs')).toEqual([]);
      expect(queries()).toEqual([]);
    });
  });

  describe('the diffs of an expanded row', () => {
    it('1 file (an edit with one hunk): its diff is open at once and asks for call 0 of the message; no whole-file toggle', async () => {
      await show(MESSAGES(editOf([file('src/a.ts')])));
      expect(byID('chat.tool-diffs')).toEqual([]);
      await openCall(/^edit src\/a\.ts/);
      expect(byID('chat.tool-diff-file')).toHaveLength(1);
      const [query] = queries();
      expect(query).toMatchObject({
        type: 'diffQuery',
        sessionID: 'ses_a',
        view: 'compact',
        call: { messageID: 'msg_2', callID: 'call_1', index: 0 },
      });
      expect(byID('chat.diff')[0]?.getAttribute('data-oc-state')).toBe('reading');
      await answerDiff(query, { patch: PATCH });
      expect(byID('chat.diff')[0]?.getAttribute('data-oc-state')).toBe('compact');
      expect(byID('chat.diff-line').map((line) => line.getAttribute('data-oc-state'))).toEqual([
        'hunk',
        'context',
        'removed',
        'added',
      ]);
      expect(screen.getByRole('group', { name: 'Diff of src/a.ts' })).toBeDefined();
      // The same diff box, with no toolbar: the compact diff only.
      expect(byID('chat.diff-bar')).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Whole file' })).toBeNull();
    });

    it('3 hunks of a replaceAll are one file, one box', async () => {
      const patch = [
        'Index: r.txt',
        '=',
        '--- r.txt',
        '+++ r.txt',
        ...[1, 50, 100].flatMap((at) => [`@@ -${String(at)},1 +${String(at)},1 @@`, '-x', '+y']),
        '',
      ].join('\n');
      await show(MESSAGES(editOf([file('r.txt', { added: 3, removed: 3 })])));
      await openCall(/^edit r\.txt/);
      await answerDiff(queries()[0], { patch });
      expect(byID('chat.diff-line').filter((line) => line.dataset.ocState === 'hunk')).toHaveLength(
        3,
      );
      expect(byID('chat.tool-lines')[0]?.textContent).toBe('+3 −3');
    });

    it('3 files (a patch call): the rows are closed; a row opens its own diff, with its index', async () => {
      const files = [
        file('src/a.ts'),
        file('src/b.ts', { kind: 'added' }),
        file('c.ts', { kind: 'deleted', added: 0, removed: 4 }),
      ];
      await show(MESSAGES(editOf(files, { name: 'patch', target: 'src/a.ts and 2 more' })));
      await openCall(/^patch src\/a\.ts and 2 more/);
      expect(byID('chat.tool-diff-file').map((row) => row.dataset.ocState)).toEqual([
        'modified',
        'added',
        'deleted',
      ]);
      expect(byID('chat.diff')).toEqual([]);
      expect(queries()).toEqual([]);
      const second = screen.getByRole('button', {
        name: 'src/b.ts, added, 1 line added, 1 removed',
      });
      expect(second.getAttribute('aria-expanded')).toBe('false');
      await click(second);
      expect(second.getAttribute('aria-expanded')).toBe('true');
      expect(queries().map((query) => query.call)).toEqual([
        { messageID: 'msg_2', callID: 'call_1', index: 1 },
      ]);
      // The kind and the counts of the row, as text.
      expect(byID('chat.tool-diff-spoken')[2]?.textContent).toBe(
        'c.ts, deleted, 0 lines added, 4 removed',
      );
      await click(second);
      expect(byID('chat.diff')).toEqual([]);
    });

    it('1,000 files: 50 rows and Show all (opencode.chat.showAll); 20 more past the list say so', async () => {
      const files = Array.from({ length: 1000 }, (_, index) => file(`dir/f${String(index)}.ts`));
      await show(MESSAGES(editOf(files, { name: 'patch', moreFiles: 20 })));
      await openCall(/^patch dir\/f0\.ts/);
      expect(byID('chat.tool-diff-file')).toHaveLength(SHOWN_CHANGES);
      expect(screen.getByText(/^20 more files are not listed here/)).toBeDefined();
      await click(screen.getByRole('button', { name: 'Show all 1,000 files' }));
      expect(byID('chat.tool-diff-file')).toHaveLength(1000);
      expect(byID('chat.tool-diffs-show-all')).toEqual([]);
      // Closed rows ask for nothing.
      expect(queries()).toEqual([]);
    });

    it('a diff cut at 5,000 lines says how many lines are left out; a gone or failed one says so', async () => {
      await show(MESSAGES(editOf([file('src/a.ts')])));
      await openCall(/^edit src\/a\.ts/);
      await answerDiff(queries()[0], { patch: PATCH, moreLines: 45_005 });
      expect(screen.getByText('45,005 more lines are not shown.')).toBeDefined();
      stop?.();
      posted = [];
      await show(MESSAGES(editOf([file('src/a.ts')])));
      await openCall(/^edit src\/a\.ts/);
      await answerDiff(queries()[0], { reason: 'gone' });
      expect(screen.getByText('This change is no longer available.')).toBeDefined();
      expect(byID('chat.diff')[0]?.getAttribute('data-oc-state')).toBe('gone');
    });

    it('a path outside the session folder, with markup and bidi characters: text, never markup', async () => {
      const path = '/other/‮gpj<img src=x onerror=alert(1)>.ts';
      await show(MESSAGES(editOf([file(path)])));
      await openCall(/^edit /);
      expect(root.querySelector('img')).toBeNull();
      expect(byID('chat.tool-diff-path')[0]?.textContent).toContain('\\u{202E}gpj<img');
      expect(byID('chat.tool-diff-path')[0]?.textContent).not.toContain('‮');
    });

    it('German: kinds and counts in the names of the rows', async () => {
      await show(MESSAGES(editOf([file('src/a.ts', { added: 2 }), file('b.ts')])), 'de');
      await openCall(/^edit src\/a\.ts/);
      expect(byID('chat.tool-diff-spoken')[0]?.textContent).toBe(
        `src/a.ts, ${DE['modified'] ?? '?'}, ${DE['{0} lines added, {1} removed'] ?? '?'}`
          .replace('{0}', '2')
          .replace('{1}', '1'),
      );
    });
  });

  describe('Show in changed files (opencode.chat.revealChange)', () => {
    // SPEC-CHAT-04 AC-6
    it('a write row has the button; it names the call by its block and nothing else', async () => {
      await show(MESSAGES(call('write', { target: 'src/new.ts', reveal: true })));
      const button = screen.getByRole('button', { name: 'Show in changed files' });
      expect(byID('chat.tool-row')).toHaveLength(1);
      fireEvent.click(button);
      expect(posted.at(-1)).toEqual({
        type: 'command',
        command: WEBVIEW_ACTIONS.revealChange.command,
        sessionID: 'ses_a',
        block: 'msg_2/tool/call_1',
      });
    });

    it('an edit without metadata.files, or cut, has it too; a call with its own diff has not', async () => {
      await show(MESSAGES(call('edit', { target: 'a.ts', reveal: true })));
      expect(byID('chat.tool-reveal')).toHaveLength(1);
      stop?.();
      await show(MESSAGES(editOf([file('a.ts')])));
      expect(byID('chat.tool-reveal')).toEqual([]);
      stop?.();
      await show(MESSAGES(call('write', { target: 'a.ts', reveal: true })), 'en', true);
      expect(byID('chat.tool-reveal')).toEqual([]);
    });

    it('from the Command Palette the focused tool row posts its block', async () => {
      await show(MESSAGES(call('write', { target: 'src/new.ts', reveal: true })));
      screen.getByRole('button', { name: /^write src\/new\.ts/ }).focus();
      await host({ type: 'run', protocol: PROTOCOL, action: 'revealChange' });
      expect(posted.at(-1)).toMatchObject({
        type: 'command',
        command: 'opencode.chat.revealChange',
        block: 'msg_2/tool/call_1',
      });
    });

    it('the key of a change row the host sends opens the row and gives it the focus', async () => {
      const changes = {
        turn: 'msg_1',
        state: 'ready' as const,
        files: [change('src/a.ts'), change('b.ts')],
      };
      await show(MESSAGES(call('write', { target: 'src/a.ts', reveal: true }), changes));
      expect(byID('chat.change-toggle').map((row) => row.getAttribute('aria-expanded'))).toEqual([
        'false',
        'false',
      ]);
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'revealChange',
        block: 'msg_2/change/src/a.ts',
      });
      await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
      const [first] = byID('chat.change-toggle');
      expect(first?.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(first);
      expect(byID('chat.change-toggle')[1]?.getAttribute('aria-expanded')).toBe('false');
    });

    it('a file past the first 50 rows shows all rows first', async () => {
      const files = Array.from({ length: 60 }, (_, index) => change(`f${String(index)}.ts`));
      const changes = { turn: 'msg_1', state: 'ready' as const, files };
      await show(MESSAGES(call('write', { target: 'f59.ts', reveal: true }), changes));
      expect(byID('chat.change')).toHaveLength(SHOWN_CHANGES);
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'revealChange',
        block: 'msg_2/change/f59.ts',
      });
      await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
      expect(byID('chat.change')).toHaveLength(60);
      const row = byID('chat.change-toggle').find(
        (one) => one.dataset.block === 'msg_2/change/f59.ts',
      );
      expect(document.activeElement).toBe(row);
    });

    it('German: the name of the button', async () => {
      await show(MESSAGES(call('write', { target: 'a.ts', reveal: true })), 'de');
      expect(
        screen.getByRole('button', { name: DE['Show in changed files'] ?? '?' }),
      ).toBeDefined();
    });
  });

  it('within the row of a call: nothing else changes (the tool details still show input and output)', async () => {
    await show(MESSAGES(editOf([file('src/a.ts')], { output: 'Edit applied.' })));
    await openCall(/^edit src\/a\.ts/);
    const details = byID('chat.tool-details')[0];
    expect(details && within(details).getByText('Edit applied.')).toBeDefined();
  });
});
