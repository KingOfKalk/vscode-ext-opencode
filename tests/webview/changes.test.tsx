// @vitest-environment jsdom
// SPEC-CHG-02 per message, SPEC-CHG-03, FR-CHG-01, -08, -09, -18, FR-UI-01 (#228): the changed
// files under an answer and their diffs, as a user and a screen reader get them, driven by host
// messages, queried by role first.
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
  ViewTurnChanges,
} from '../../src/chat/protocol';
import { MAX_DIFF_LINES, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { SHOWN_CHANGES } from '../../src/webview/changes';
import { diffLines } from '../../src/webview/diff';
import { MAX_KEPT_DIFFS } from '../../src/webview/state';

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
const turn = (files: ViewChange[], extra: Partial<ViewTurnChanges> = {}): ViewTurnChanges => ({
  turn: 'msg_1',
  state: 'ready',
  files,
  ...extra,
});
const answer = (changes?: ViewTurnChanges): ViewMessage => ({
  id: 'msg_2',
  role: 'assistant',
  parts: [{ kind: 'text', text: 'Done.', state: 'done' }],
  ...(changes ? { changes } : {}),
});
const MESSAGES = (changes?: ViewTurnChanges): ViewMessage[] => [
  { id: 'msg_1', role: 'user', text: 'Go' },
  answer(changes),
];

/** A patch of one hunk: `count` lines replaced at line `at`, with three lines of context. */
function patchOf(count: number, at = 1): string {
  const lines = [`Index: a.ts`, '='.repeat(10), '--- a.ts\t', '+++ a.ts\t'];
  lines.push(`@@ -${String(at)},${String(count)} +${String(at)},${String(count)} @@`);
  for (let index = 0; index < count; index++) lines.push(`-old ${String(index)}`);
  for (let index = 0; index < count; index++) lines.push(`+new ${String(index)}`);
  return `${lines.join('\n')}\n`;
}

describe('the changed files under an answer (SPEC-CHG-02, #228)', () => {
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
  const strings = (language = 'en') =>
    chatStrings((key, ...args) =>
      ((language === 'de' ? DE[key] : undefined) ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
        String(args[Number(index)]),
      ),
    );
  const initOf = (messages: ViewMessage[], language = 'en'): HostMessage => ({
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language,
    strings: strings(language),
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
  });
  const show = async (messages: ViewMessage[], language = 'en') => {
    stop = start(api, root);
    await host(initOf(messages, language));
  };
  /** Clicks a button and, as the host does, runs its command in the page (FR-UI-01). */
  const click = async (button: HTMLElement) => {
    const before = posted.length;
    fireEvent.click(button);
    const sent = posted.slice(before).at(-1) as { command?: string; block?: string } | undefined;
    const action = Object.values(WEBVIEW_ACTIONS).find((entry) => entry.command === sent?.command);
    expect(action, 'the button runs a command').toBeDefined();
    if (action && 'run' in action && action.run !== 'copyCode') {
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
  const toggle = (name: RegExp | string) => screen.getByRole('button', { name });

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

  describe('the list', () => {
    it('0 files: no block, and none for an answer without changes', async () => {
      await show(MESSAGES());
      expect(byID('chat.changes')).toEqual([]);
      expect(screen.queryByRole('heading', { name: /Changed files/ })).toBeNull();
    });

    it('1 file: the heading counts it, the row says path, kind, lines and state', async () => {
      await show(MESSAGES(turn([row('src/app.ts', { added: 3, removed: 1 })])));
      const block = screen.getByRole('region', { name: 'Changed files (1)' });
      const button = within(block).getByRole('button', {
        name: 'src/app.ts, modified, 3 lines added, 1 removed, Not reviewed',
      });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(byID('chat.change-added')[0]?.textContent).toBe('+3');
      expect(byID('chat.change-removed')[0]?.textContent).toBe('−1');
      // The folder and the name apart: the folder gives way first.
      expect(byID('chat.change-folder')[0]?.textContent).toBe('src/');
      expect(byID('chat.change-name')[0]?.textContent).toBe('app.ts');
    });

    it('30 files: all rows, no Show all', async () => {
      const files = Array.from({ length: 30 }, (_, index) => row(`f${String(index)}.ts`));
      await show(MESSAGES(turn(files)));
      expect(byID('chat.change')).toHaveLength(30);
      expect(byID('chat.changes-show-all')).toEqual([]);
    });

    it(`1,000 files: ${String(SHOWN_CHANGES)} rows, then Show all (opencode.chat.showAll) shows all`, async () => {
      const files = Array.from({ length: 1000 }, (_, index) => row(`f${String(index)}.ts`));
      await show(MESSAGES(turn(files, { moreChanges: 20 })));
      expect(screen.getByRole('region', { name: 'Changed files (1,020)' })).toBeDefined();
      expect(byID('chat.change')).toHaveLength(SHOWN_CHANGES);
      expect(screen.getByText(/^20 more files are not listed here/)).toBeDefined();
      await click(toggle('Show all 1,000 files'));
      expect(byID('chat.change')).toHaveLength(1000);
      expect(byID('chat.changes-show-all')).toEqual([]);
    });

    // SPEC-CHG-02 AC-1
    it('a 2 MB PNG: "added, binary, 2.0 MB", no diff to open (AC-1 of SPEC-CHG-02)', async () => {
      await show(
        MESSAGES(
          turn([
            row('img/logo.png', {
              kind: 'added',
              added: 0,
              removed: 0,
              binary: true,
              size: 2 * 1024 * 1024,
            }),
          ]),
        ),
      );
      const shown = byID('chat.change-shown')[0];
      expect(shown?.textContent).toContain('added');
      expect(byID('chat.change-spoken')[0]?.textContent).toBe(
        'img/logo.png, added, binary, 2.0 MB, Not reviewed',
      );
      expect(byID('chat.change-toggle')).toEqual([]);
      expect(byID('chat.change-lines')).toEqual([]);
    });

    // SPEC-CHG-02 AC-2
    it('a deleted file: "deleted, 1.2 KB", no diff (AC-2 of SPEC-CHG-02, FR-CHG-18)', async () => {
      await show(
        MESSAGES(turn([row('old.ts', { kind: 'deleted', added: 0, removed: 40, size: 1229 })])),
      );
      expect(byID('chat.change-spoken')[0]?.textContent).toBe(
        'old.ts, deleted, 1.2 KB, 0 lines added, 40 removed, Not reviewed',
      );
      expect(byID('chat.change-toggle')).toEqual([]);
    });

    it('a file past the size limit says so, with its size, and opens no diff', async () => {
      await show(MESSAGES(turn([row('big.json', { size: 900 * 1024, tooLarge: true })])));
      expect(byID('chat.change-spoken')[0]?.textContent).toBe(
        'big.json, modified, too large for a diff, 900.0 KB, 1 line added, 1 removed, Not reviewed',
      );
    });

    it('a path of 260 characters: whole in the name and the hover, cut by the style sheet only', async () => {
      const path = `${'deep/'.repeat(50)}file-name.ts`.slice(-260);
      expect(path).toHaveLength(260);
      await show(MESSAGES(turn([row(path)])));
      expect(byID('chat.change-path')[0]?.getAttribute('title')).toBe(path);
      expect(toggle(new RegExp(`^${path.replace(/[.]/g, '\\.')}, modified`))).toBeDefined();
      expect(byID('chat.change-name')[0]?.textContent).toBe('file-name.ts');
    });

    it('bidi characters and markup in a name: shown as escapes and text, never markup', async () => {
      const path = 'src/‮gpj.exe<img src=x onerror=alert(1)>.ts';
      await show(MESSAGES(turn([row(path)])));
      expect(root.querySelector('img')).toBeNull();
      const name = byID('chat.change-name')[0];
      expect(name?.textContent).toBe('\\u{202E}gpj.exe<img src=x onerror=alert(1)>.ts');
      expect(name?.textContent).not.toContain('‮');
      expect(
        toggle(
          'src/\\u{202E}gpj.exe<img src=x onerror=alert(1)>.ts, modified, 1 line added, 1 removed, Not reviewed',
        ),
      ).toBeDefined();
    });

    it('a staged revert (SPEC-CHG-07): a reverted block is dimmed and its heading says so; 0, 1, n', async () => {
      const turns = (reverted: boolean[]): ViewMessage[] =>
        reverted.flatMap((each, index) => [
          { id: `msg_u${String(index)}`, role: 'user' as const, text: 'Go' },
          {
            ...answer(
              turn([row(`f${String(index)}.ts`)], {
                turn: `msg_u${String(index)}`,
                ...(each ? { reverted: true as const } : {}),
              }),
            ),
            id: `msg_a${String(index)}`,
          },
        ]);
      const states = () => byID('chat.changes').map((each) => each.getAttribute('data-oc-state'));
      // 0 reverted.
      await show(turns([false]));
      expect(states()).toEqual(['ready']);
      expect(screen.getByRole('region', { name: 'Changed files (1)' })).toBeDefined();
      stop?.();
      // 1 of 2: only the later one.
      await show(turns([false, true]));
      expect(states()).toEqual(['ready', 'reverted']);
      expect(screen.getByRole('region', { name: 'Changed files (1), reverted' })).toBeDefined();
      // Its rows still open their diffs.
      expect(byID('chat.change-toggle')).toHaveLength(2);
      stop?.();
      // n: all of them.
      await show(turns([true, true, true]));
      expect(states()).toEqual(['reverted', 'reverted', 'reverted']);
    });

    it('a reverted block in German', async () => {
      await show(MESSAGES(turn([row('a.ts')], { reverted: true })), 'de');
      expect(
        screen.getByRole('region', { name: 'Geänderte Dateien (1), zurückgesetzt' }),
      ).toBeDefined();
    });

    it('the review states in words', async () => {
      await show(
        MESSAGES(
          turn([
            row('a.ts', { state: 'accepted' }),
            row('b.ts', { state: 'discarded' }),
            row('c.ts'),
          ]),
        ),
      );
      expect(byID('chat.change-state').map((each) => each.textContent)).toEqual([
        'Accepted',
        'Discarded',
        'Not reviewed',
      ]);
    });

    it('reading, failed, and no snapshots: a note each', async () => {
      await show(MESSAGES(turn([], { state: 'loading' })));
      expect(screen.getByText('Reading the changed files...').getAttribute('role')).toBe('status');
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        messages: [answer(turn([row('a.ts')], { state: 'failed' }))],
      });
      expect(screen.getByText('The changed files could not be read.')).toBeDefined();
      expect(byID('chat.change')).toHaveLength(1);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        messages: [answer(turn([], { state: 'snapshotsOff' }))],
      });
      expect(byID('chat.changes')).toEqual([]);
      expect(byID('chat.changes-note')[0]?.textContent).toMatch(/^Changes are not tracked here/);
    });

    it('updates live while the turn runs: the same file changed in 5 steps', async () => {
      await show(MESSAGES(turn([row('a.ts', { added: 1, removed: 0 })], { state: 'loading' })));
      await click(toggle(/^a\.ts, modified/));
      for (let step = 2; step <= 5; step++) {
        await host({
          type: 'patch',
          protocol: PROTOCOL,
          messages: [
            answer(turn([row('a.ts', { added: step, removed: 0 })], { state: 'loading' })),
          ],
        });
        expect(toggle(new RegExp(`^a\\.ts, modified, ${String(step)} lines added`))).toBeDefined();
      }
      // The open diff was asked for again after each step: the newest query counts.
      expect(queries().map((query) => query.seq)).toEqual([0, 1, 2, 3, 4]);
    });

    it('German: the heading, kinds, states and counts in German', async () => {
      await show(MESSAGES(turn([row('a.ts', { kind: 'added', added: 1200, removed: 0 })])), 'de');
      expect(screen.getByRole('heading', { name: 'Geänderte Dateien (1)' })).toBeDefined();
      expect(byID('chat.change-kind')[0]?.textContent).toBe(DE.added);
      expect(byID('chat.change-state')[0]?.textContent).toBe(DE['Not reviewed']);
      expect(byID('chat.change-added')[0]?.textContent).toBe('+1.200');
    });
  });

  describe('the diff (SPEC-CHG-03)', () => {
    const open = async (changes = turn([row('src/a.ts')])) => {
      await show(MESSAGES(changes));
      await click(toggle(/^src\/a\.ts, modified/));
      return queries().at(-1);
    };

    it('opens on click: asks the host (diffQuery) once, then shows "Loading the diff..."', async () => {
      const query = await open();
      expect(query).toEqual({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_1',
        path: 'src/a.ts',
        view: 'compact',
        seq: 0,
      });
      expect(toggle(/^src\/a\.ts/).getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('Loading the diff...').getAttribute('role')).toBe('status');
      // A render that asks again changes nothing.
      await host({ type: 'theme', protocol: PROTOCOL, theme: 'light' });
      expect(queries()).toHaveLength(1);
    });

    it('a 1-line diff: both line numbers, the glyphs, and "removed line 1" for a screen reader', async () => {
      const query = await open();
      await answerDiff(query, { patch: patchOf(1) });
      const lines = byID('chat.diff-line');
      expect(lines.map((line) => line.dataset.ocState)).toEqual(['hunk', 'removed', 'added']);
      expect(byID('chat.diff-spoken').map((each) => each.textContent)).toEqual([
        'removed line 1: ',
        'added line 1: ',
      ]);
      expect(byID('chat.diff-glyph').map((each) => each.textContent)).toEqual(['−', '+']);
      expect(byID('chat.diff-text').map((each) => each.textContent)).toEqual([
        'removed line 1: old 0',
        'added line 1: new 0',
      ]);
      // #249: no `ins`/`del`, whose role a screen reader would say before "added line 1".
      expect(root.querySelectorAll('ins, del')).toHaveLength(0);
      expect(byID('chat.diff-number').map((each) => each.textContent)).toEqual(['1', '', '', '1']);
      expect(screen.getByRole('group', { name: 'Diff of src/a.ts' }).tabIndex).toBe(0);
    });

    it('AC-1: a 400-line file with one changed line shows 8 lines', async () => {
      const query = await open();
      const patch = [
        '@@ -197,7 +197,7 @@',
        ' line 197',
        ' line 198',
        ' line 199',
        '-line 200',
        '+line 200 changed',
        ' line 201',
        ' line 202',
        ' line 203',
        '',
      ].join('\n');
      await answerDiff(query, { patch });
      const shown = byID('chat.diff-line').filter((line) => line.dataset.ocState !== 'hunk');
      expect(shown).toHaveLength(8);
      expect(byID('chat.diff-spoken').map((each) => each.textContent)).toEqual([
        'line 197: ',
        'line 198: ',
        'line 199: ',
        'removed line 200: ',
        'added line 200: ',
        'line 201: ',
        'line 202: ',
        'line 203: ',
      ]);
    });

    it(`50,000 changed lines: the host's first ${String(MAX_DIFF_LINES)}, then how many more`, async () => {
      const query = await open();
      const patch = patchOf(50_000).split('\n').slice(0, MAX_DIFF_LINES).join('\n');
      await answerDiff(query, { patch, moreLines: 100_004 - MAX_DIFF_LINES });
      expect(byID('chat.diff-line').length).toBeLessThanOrEqual(MAX_DIFF_LINES);
      expect(screen.getByText('95,004 more lines are not shown.')).toBeDefined();
    });

    it('a line cut at 1 MiB says so', async () => {
      const query = await open();
      await answerDiff(query, { patch: `@@ -1 +1 @@\n+${'x'.repeat(1000)}`, cutLine: true });
      expect(screen.getByText('The last line is cut.')).toBeDefined();
    });

    // SPEC-CHG-03 AC-2
    it('Whole file (opencode.review.toggleWhole) asks for the whole view, and Compact diff back', async () => {
      const query = await open();
      await answerDiff(query, { patch: patchOf(1) });
      await click(toggle('Whole file'));
      const whole = queries().at(-1);
      expect(whole?.view).toBe('whole');
      expect(byID('chat.diff')[0]?.dataset.ocState).toBe('reading');
      await answerDiff(whole, { patch: `@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n` });
      expect(byID('chat.diff')[0]?.dataset.ocState).toBe('whole');
      await click(toggle('Compact diff'));
      // The compact view left the screen and is asked for again.
      expect(queries().at(-1)?.view).toBe('compact');
    });

    it('a switch keeps the lines of the view before until the answer comes: no "Loading" in between (issue 270)', async () => {
      const query = await open();
      await answerDiff(query, { patch: patchOf(3) });
      const lines = byID('chat.diff-line').length;
      expect(lines).toBeGreaterThan(0);
      await click(toggle('Whole file'));
      // Asked for, not answered: `reading`, with the old lines and without the note.
      expect(byID('chat.diff')[0]?.dataset.ocState).toBe('reading');
      expect(byID('chat.diff-line')).toHaveLength(lines);
      expect(screen.queryByText('Loading the diff...')).toBeNull();
      await answerDiff(queries().at(-1), { patch: `@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n` });
      expect(byID('chat.diff')[0]?.dataset.ocState).toBe('whole');
      expect(byID('chat.diff-line')).toHaveLength(5);
    });

    it('a whole file past the cap comes as the compact diff, with the reason', async () => {
      const query = await open();
      await click(toggle('Whole file'));
      await answerDiff(queries().at(-1), {
        view: 'compact',
        reason: 'truncated',
        patch: patchOf(1),
      });
      expect(query?.view).toBe('compact');
      expect(
        screen.getByText('The whole file is too large to read: this is the compact diff.'),
      ).toBeDefined();
      expect(byID('chat.diff')[0]?.dataset.ocState).toBe('truncated');
    });

    it('gone and failed: the reason in words, no lines', async () => {
      for (const reason of ['gone', 'failed'] as const) {
        const query = await open();
        await answerDiff(query, { reason });
        expect(byID('chat.diff')[0]?.dataset.ocState).toBe(reason);
        expect(byID('chat.diff-line')).toEqual([]);
        stop?.();
        stop = undefined;
        posted = [];
      }
    });

    it('takes only the answer to the newest query of a change; a stale or malformed one is dropped', async () => {
      const query = await open();
      await answerDiff({ ...(query as DiffQueryMessage), seq: 99 }, { patch: patchOf(1) });
      await host({
        type: 'diff',
        protocol: PROTOCOL,
        seq: 0,
        turn: 'msg_1',
        path: 'src/a.ts',
        view: 'sideways',
      } as never);
      expect(byID('chat.diff-line')).toEqual([]);
      await answerDiff(query, { patch: patchOf(1) });
      expect(byID('chat.diff-line')).toHaveLength(3);
    });

    it('closing the row drops its diff; opening it again asks again', async () => {
      const query = await open();
      await answerDiff(query, { patch: patchOf(1) });
      await click(toggle(/^src\/a\.ts/));
      expect(byID('chat.diff')).toEqual([]);
      await click(toggle(/^src\/a\.ts/));
      expect(queries().map((each) => each.seq)).toEqual([0, 1]);
    });

    it('a resync (the same session sent again): the open diff stays; a change that changed asks again', async () => {
      const query = await open();
      await answerDiff(query, { patch: patchOf(1) });
      // The same list again: nothing to ask, the diff as it was.
      await host(initOf(MESSAGES(turn([row('src/a.ts')]))));
      expect(queries()).toHaveLength(1);
      expect(byID('chat.diff-line')).toHaveLength(3);
      // The file changed while the view was away: asked again, the old lines kept until it comes.
      await host(initOf(MESSAGES(turn([row('src/a.ts', { added: 2, removed: 2 })]))));
      expect(queries().map((each) => each.seq)).toEqual([0, 1]);
      expect(byID('chat.diff-line')).toHaveLength(3);
      await answerDiff(queries().at(-1), { patch: patchOf(2) });
      expect(byID('chat.diff-line')).toHaveLength(5);
    });

    it(`${String(MAX_KEPT_DIFFS + 1)} rows open at once: each asks once, none asks without end`, async () => {
      const files = Array.from({ length: MAX_KEPT_DIFFS + 1 }, (_, index) =>
        row(`f${String(index)}.ts`),
      );
      await show(MESSAGES(turn(files)));
      await click(toggle(`Show all ${String(MAX_KEPT_DIFFS + 1)} files`));
      for (const button of byID('chat.change-toggle')) await click(button);
      await host({ type: 'theme', protocol: PROTOCOL, theme: 'light' });
      expect(queries()).toHaveLength(MAX_KEPT_DIFFS + 1);
    });

    it.each([1, MAX_KEPT_DIFFS, MAX_KEPT_DIFFS + 1, 120])(
      '#249: %i rows open, every one answered: none stays on "Loading the diff..." (the first one either)',
      async (count) => {
        const files = Array.from({ length: count }, (_, index) => row(`f${String(index)}.ts`));
        await show(MESSAGES(turn(files)));
        if (count > SHOWN_CHANGES) await click(toggle(`Show all ${String(count)} files`));
        for (const button of byID('chat.change-toggle')) await click(button);
        for (const query of queries()) await answerDiff(query, { patch: patchOf(1) });
        expect(queries()).toHaveLength(count);
        expect(byID('chat.diff').map((each) => each.dataset.ocState)).toEqual(
          Array.from({ length: count }, () => 'compact'),
        );
        expect(screen.queryByText('Loading the diff...')).toBeNull();
        // Closed again, the rows' diffs go; opened again, each asks anew and is answered.
        for (const button of byID('chat.change-toggle')) await click(button);
        expect(byID('chat.diff')).toHaveLength(0);
        await click(byID('chat.change-toggle')[0] as HTMLElement);
        expect(queries()).toHaveLength(count + 1);
        await answerDiff(queries().at(-1), { patch: patchOf(2) });
        expect(byID('chat.diff')[0]?.dataset.ocState).toBe('compact');
      },
      // 120 rows of drawn diffs take 2 s on a fast machine and over 5 s on a CI runner.
      30_000,
    );

    it('the patch is text: markup and bidi characters in a line are never markup', async () => {
      const query = await open();
      await answerDiff(query, { patch: '@@ -0,0 +1 @@\n+<img src=x onerror=alert(1)>‮evil\n' });
      expect(root.querySelector('img')).toBeNull();
      expect(byID('chat.diff-text')[0]?.textContent).toBe(
        'added line 1: <img src=x onerror=alert(1)>\\u{202E}evil',
      );
    });
  });

  describe('Open diff and Open all (SPEC-CHG-04, FR-CHG-02, -11, issue 232)', () => {
    const commands = () =>
      posted.filter((message) =>
        ([WEBVIEW_ACTIONS.openDiff.command, WEBVIEW_ACTIONS.openAll.command] as string[]).includes(
          (message as { command?: string }).command ?? '',
        ),
      ) as {
        command: string;
        change?: { turn: string; path: string };
        turn?: string;
      }[];
    const rowOf = (path: RegExp) => toggle(path).closest('li') as HTMLElement;

    it('0 files: no Open all; 1 file: an Open diff beside the row and an Open all at the heading, each sends its change or turn', async () => {
      await show(MESSAGES(turn([])));
      expect(byID('chat.changes-open-all')).toEqual([]);
      stop?.();
      await show(MESSAGES(turn([row('src/a.ts')])));
      const block = screen.getByRole('region', { name: 'Changed files (1)' });
      const openDiff = within(rowOf(/^src\/a\.ts, modified/)).getByRole('button', {
        name: 'Open diff',
      });
      expect(openDiff.dataset.ocId).toBe('chat.change-open-diff');
      expect(openDiff.dataset.ocState).toBeUndefined();
      expect(openDiff.getAttribute('aria-disabled')).toBeNull();
      expect(openDiff.title).toBe('Open diff');
      fireEvent.click(openDiff);
      fireEvent.click(within(block).getByRole('button', { name: 'Open all' }));
      expect(commands()).toEqual([
        {
          type: 'command',
          sessionID: 'ses_a',
          command: WEBVIEW_ACTIONS.openDiff.command,
          change: { turn: 'msg_1', path: 'src/a.ts' },
        },
        {
          type: 'command',
          sessionID: 'ses_a',
          command: WEBVIEW_ACTIONS.openAll.command,
          turn: 'msg_1',
        },
      ]);
    });

    it.each([50, 1000])(
      '%i files: one Open all for the block, an Open diff per row shown',
      async (count) => {
        const files = Array.from({ length: count }, (_, index) => row(`f${String(index)}.ts`));
        await show(MESSAGES(turn(files)));
        expect(byID('chat.changes-open-all')).toHaveLength(1);
        expect(byID('chat.change-open-diff')).toHaveLength(Math.min(count, SHOWN_CHANGES));
        fireEvent.click(screen.getByRole('button', { name: 'Open all' }));
        expect(commands().map((message) => message.turn)).toEqual(['msg_1']);
      },
    );

    it('a binary file and one without a "before" side: Open diff stays focusable, says why in its tooltip and sends nothing', async () => {
      await show(
        MESSAGES(
          turn([
            row('img/logo.png', { kind: 'added', added: 0, removed: 0, binary: true }),
            row('src/big.ts', { noBefore: true }),
          ]),
        ),
      );
      const [binary, noBefore] = byID('chat.change-open-diff');
      expect(binary?.dataset.ocState).toBe('binary');
      expect(binary?.getAttribute('aria-disabled')).toBe('true');
      expect(binary?.title).toBe('Binary file: no diff.');
      expect(noBefore?.dataset.ocState).toBe('no-before');
      expect(noBefore?.title).toBe('The content before this change is not available.');
      fireEvent.click(binary as HTMLElement);
      fireEvent.click(noBefore as HTMLElement);
      expect(commands()).toEqual([]);
      // Open all still offers the others (the host leaves these out and says so).
      expect(byID('chat.changes-open-all')).toHaveLength(1);
    });

    it('the open diff has Open diff in its bar, beside Whole file; without a "before" side it is disabled with a tooltip', async () => {
      await show(MESSAGES(turn([row('src/a.ts'), row('src/b.ts', { noBefore: true })])));
      await click(toggle(/^src\/a\.ts, modified/));
      await click(toggle(/^src\/b\.ts, modified/));
      const [enabled, disabled] = byID('chat.diff-open-diff');
      expect(enabled?.textContent).toBe('Open diff');
      expect(enabled?.dataset.ocState).toBeUndefined();
      expect(enabled?.title).toBe('');
      expect(disabled?.dataset.ocState).toBe('no-before');
      expect(disabled?.getAttribute('aria-disabled')).toBe('true');
      expect(disabled?.title).toBe('The content before this change is not available.');
      fireEvent.click(enabled as HTMLElement);
      fireEvent.click(disabled as HTMLElement);
      expect(commands().map((message) => message.change)).toEqual([
        { turn: 'msg_1', path: 'src/a.ts' },
      ]);
    });

    it('from the Command Palette: Open diff of the focused row, Open all of the focused block; a blocked or no focused row sends nothing', async () => {
      await show(
        MESSAGES(
          turn([row('src/a.ts'), row('img/logo.png', { binary: true, added: 0, removed: 0 })]),
        ),
      );
      const run = (action: 'openDiff' | 'openAll') =>
        host({ type: 'run', protocol: PROTOCOL, action });
      document.body.focus();
      await run('openDiff');
      await run('openAll');
      expect(commands()).toEqual([]);
      toggle(/^src\/a\.ts, modified/).focus();
      await run('openDiff');
      await run('openAll');
      byID('chat.change-open-diff')[1]?.focus();
      await run('openDiff');
      expect(commands().map(({ change, turn: of }) => change ?? of)).toEqual([
        { turn: 'msg_1', path: 'src/a.ts' },
        'msg_1',
      ]);
    });

    it('in German: "Diff öffnen" and "Alle öffnen"', async () => {
      await show(MESSAGES(turn([row('src/a.ts')])), 'de');
      expect(screen.getAllByRole('button', { name: 'Diff öffnen' })).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Alle öffnen' })).toBeDefined();
    });
  });

  describe('Accept and Discard (SPEC-CHG-05, FR-CHG-03, issue 233)', () => {
    const commands = () =>
      posted.filter((message) =>
        ([WEBVIEW_ACTIONS.accept.command, WEBVIEW_ACTIONS.discard.command] as string[]).includes(
          (message as { command?: string }).command ?? '',
        ),
      ) as { command: string; change?: { turn: string; path: string } }[];
    const rowOf = (path: RegExp) => toggle(path).closest('li') as HTMLElement;

    it('1 file: Accept and Discard after Open diff, each sends its change', async () => {
      await show(MESSAGES(turn([row('src/a.ts')])));
      const line = rowOf(/^src\/a\.ts, modified/);
      const accept = within(line).getByRole('button', { name: 'Accept' });
      const discard = within(line).getByRole('button', { name: 'Discard' });
      expect([accept.dataset.ocId, discard.dataset.ocId]).toEqual([
        'chat.change-accept',
        'chat.change-discard',
      ]);
      // In the row's order: Open diff, Accept, Discard.
      const buttons = within(line)
        .getAllByRole('button')
        .map((button) => button.dataset.ocId);
      expect(buttons.slice(-3)).toEqual([
        'chat.change-open-diff',
        'chat.change-accept',
        'chat.change-discard',
      ]);
      expect(accept.title).toBe('Accept');
      expect(discard.title).toBe('Discard');
      fireEvent.click(accept);
      fireEvent.click(discard);
      expect(commands()).toEqual([
        {
          type: 'command',
          sessionID: 'ses_a',
          command: WEBVIEW_ACTIONS.accept.command,
          change: { turn: 'msg_1', path: 'src/a.ts' },
        },
        {
          type: 'command',
          sessionID: 'ses_a',
          command: WEBVIEW_ACTIONS.discard.command,
          change: { turn: 'msg_1', path: 'src/a.ts' },
        },
      ]);
    });

    it('0 files: no buttons; 1,000 files: one pair per row shown', async () => {
      await show(MESSAGES(turn([])));
      expect(byID('chat.change-accept')).toEqual([]);
      stop?.();
      const files = Array.from({ length: 1000 }, (_, index) => row(`f${String(index)}.ts`));
      await show(MESSAGES(turn(files)));
      expect(byID('chat.change-accept')).toHaveLength(SHOWN_CHANGES);
      expect(byID('chat.change-discard')).toHaveLength(SHOWN_CHANGES);
    });

    it('a running turn: neither button', async () => {
      await show(MESSAGES(turn([row('src/a.ts')], { running: true })));
      expect(byID('chat.change-accept')).toEqual([]);
      expect(byID('chat.change-discard')).toEqual([]);
    });

    it('accepted: Accept disabled; discarded: no Accept, Discard disabled; binary or no "before" side: Discard says to use Revert; nothing is sent', async () => {
      await show(
        MESSAGES(
          turn([
            row('a.ts', { state: 'accepted' }),
            row('b.ts', { state: 'discarded' }),
            row('c.png', { binary: true, added: 0, removed: 0 }),
            row('d.ts', { noBefore: true }),
          ]),
        ),
      );
      const accepts = byID('chat.change-accept');
      const discards = byID('chat.change-discard');
      expect(accepts).toHaveLength(3);
      expect(accepts[0]?.dataset.ocState).toBe('accepted');
      expect(accepts[0]?.getAttribute('aria-disabled')).toBe('true');
      expect(accepts[0]?.title).toBe('Accepted');
      expect(discards.map((button) => button.dataset.ocState)).toEqual([
        undefined,
        'discarded',
        'use-revert',
        'use-revert',
      ]);
      expect(discards.map((button) => button.title)).toEqual([
        'Discard',
        'Discarded',
        'Use Revert to before this message',
        'Use Revert to before this message',
      ]);
      fireEvent.click(accepts[0] as HTMLElement);
      for (const button of discards.slice(1)) fireEvent.click(button);
      expect(commands()).toEqual([]);
    });

    it('while the session works: Discard disabled, "Stop the agent first to discard."; Accept still works', async () => {
      stop = start(api, root);
      const init = initOf(MESSAGES(turn([row('a.ts')]))) as HostMessage & {
        session: Record<string, unknown>;
      };
      await host({ ...init, session: { ...init.session, busy: true } } as HostMessage);
      const [discard] = byID('chat.change-discard');
      expect(discard?.dataset.ocState).toBe('busy');
      expect(discard?.title).toBe('Stop the agent first to discard.');
      fireEvent.click(discard as HTMLElement);
      fireEvent.click(byID('chat.change-accept')[0] as HTMLElement);
      expect(commands().map((message) => message.command)).toEqual([
        WEBVIEW_ACTIONS.accept.command,
      ]);
    });

    it('without the texts of its host (no Accept and Discard there): no buttons', async () => {
      stop = start(api, root);
      const init = initOf(MESSAGES(turn([row('a.ts')]))) as HostMessage & {
        strings: ReturnType<typeof strings>;
      };
      const changes = { ...init.strings.changes };
      delete changes.accept;
      delete changes.discard;
      await host({ ...init, strings: { ...init.strings, changes } } as HostMessage);
      expect(byID('chat.change-accept')).toEqual([]);
      expect(byID('chat.change-discard')).toEqual([]);
    });

    it('from the Command Palette: the focused row; a disabled one or none sends nothing', async () => {
      await show(MESSAGES(turn([row('a.ts'), row('b.ts', { state: 'discarded' })])));
      const run = (action: 'accept' | 'discard') =>
        host({ type: 'run', protocol: PROTOCOL, action });
      document.body.focus();
      await run('accept');
      await run('discard');
      expect(commands()).toEqual([]);
      toggle(/^a\.ts, modified/).focus();
      await run('accept');
      await run('discard');
      toggle(/^b\.ts, modified/).focus();
      await run('accept');
      await run('discard');
      expect(commands().map((message) => [message.command, message.change?.path])).toEqual([
        [WEBVIEW_ACTIONS.accept.command, 'a.ts'],
        [WEBVIEW_ACTIONS.discard.command, 'a.ts'],
      ]);
    });

    it('in German: "Annehmen" and "Verwerfen"', async () => {
      await show(MESSAGES(turn([row('src/a.ts')])), 'de');
      expect(screen.getByRole('button', { name: 'Annehmen' })).toBeDefined();
      expect(screen.getByRole('button', { name: 'Verwerfen' })).toBeDefined();
    });
  });
});

describe('diffLines: a unified diff, leniently', () => {
  it('leaves out the file headers and counts each hunk by its header', () => {
    const lines = diffLines(
      [
        'Index: a.ts',
        '===',
        '--- a.ts',
        '+++ a.ts',
        '@@ -3,2 +3,2 @@',
        '--- x',
        '+++ y',
        ' z',
        '',
      ].join('\n'),
    );
    expect(lines.map(({ kind, text, old, new: next }) => ({ kind, text, old, new: next }))).toEqual(
      [
        { kind: 'hunk', text: '@@ -3,2 +3,2 @@', old: undefined, new: undefined },
        { kind: 'removed', text: '-- x', old: 3, new: undefined },
        { kind: 'added', text: '++ y', old: undefined, new: 3 },
        { kind: 'context', text: 'z', old: 4, new: 4 },
      ],
    );
  });

  it('several hunks, a missing newline at the end, CRLF and an empty patch', () => {
    const lines = diffLines(
      '@@ -1 +1 @@\r\n-a\r\n+b\r\n\\ No newline at end of file\n@@ -9 +9,2 @@\n x\n+y\n',
    );
    expect(lines.map((line) => line.kind)).toEqual([
      'hunk',
      'removed',
      'added',
      'noNewline',
      'hunk',
      'context',
      'added',
    ]);
    expect(lines[2]?.text).toBe('b');
    expect(lines.at(-1)?.new).toBe(10);
    expect(diffLines('')).toEqual([]);
    expect(diffLines('Index: a.ts\n===\n')).toEqual([]);
  });
});
