// @vitest-environment jsdom
// SPEC-CHAT-03, SPEC-CHAT-04, SPEC-API-08, SPEC-API-09, SPEC-API-10, SPEC-PLAT-02, SPEC-PLAT-03,
// FR-CHAT-22, NFR-SEC-06: the history as a screen reader and a user see it, driven by host
// messages, queried by role first.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HostMessage,
  InitMessage,
  ViewMessage,
  ViewPart,
  ViewTool,
} from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import de from '../../l10n/bundle.l10n.de.json';
import hljs from 'highlight.js/lib/common';
import MarkdownIt from 'markdown-it';
import { start } from '../../src/webview/app';
import { COPIED_MS, lineCount } from '../../src/webview/markdown';
import { OLDER_RETRY_MS } from '../../src/webview/history';
import { seenText } from './seen';
import { MessageView } from '../../src/webview/parts';
import type { WebviewApi } from '../../src/webview/state';
import { type Browser, browser, JUMP_ROW, layOut, PADDING, scrollTo, stack } from './layout';

const assistant = (
  id: string,
  parts: ViewPart[],
  extra: Partial<ViewMessage> = {},
): ViewMessage => ({
  id,
  role: 'assistant',
  parts,
  ...extra,
});
const text = (value: string, state: 'streaming' | 'done' = 'done'): ViewPart => ({
  kind: 'text',
  text: value,
  state,
});
const tool = (extra: Partial<ViewTool> = {}): ViewTool => ({
  kind: 'tool',
  id: 'call_1',
  name: 'read',
  status: 'completed',
  icon: 'file',
  target: 'src/a.ts',
  input: '{\n  "path": "src/a.ts"\n}',
  output: '1: export const a = 1;',
  duration: 120,
  ...extra,
});

function init(messages: ViewMessage[], extra: Partial<InitMessage> = {}): InitMessage {
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings: chatStrings((key, ...args) =>
      key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
    ),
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
    ...extra,
  };
}

describe('history rendering', () => {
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
  const show = async (messages: ViewMessage[], extra: Partial<InitMessage> = {}) => {
    stop = start(api, root);
    await host(init(messages, extra));
  };
  const patch = (messages: ViewMessage[], extra: Partial<HostMessage> = {}) =>
    host({ type: 'patch', protocol: PROTOCOL, messages, ...extra } as HostMessage);
  /** What a button posted: the host runs the command and answers `run` (FR-UI-01). */
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command') as {
      command: string;
      text?: string;
      block?: string;
    }[];
  /** Clicks a button the way the host carries out its command: the click, then `run`. */
  const click = async (button: HTMLElement) => {
    posted = [];
    fireEvent.click(button);
    const sent = commands().at(-1);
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

  beforeEach(() => {
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
    document.body.className = '';
    vi.useRealTimers();
  });

  describe('Markdown (SPEC-CHAT-03)', () => {
    it('renders CommonMark with GFM tables, task lists and strikethrough', async () => {
      await show([
        assistant('msg_1', [
          text(
            [
              '# Title',
              '',
              'Some **bold**, *italic*, ~~old~~ and `code`.',
              '',
              '- [x] done',
              '- [ ] open',
              '',
              '| Tool | Status |',
              '| :--- | ---: |',
              '| read | done |',
            ].join('\n'),
          ),
        ]),
      ]);
      const log = screen.getByRole('log');
      // Model headings go below the message heading (level 2).
      expect(within(log).getByRole('heading', { level: 3, name: 'Title' })).toBeTruthy();
      expect(within(log).getByText('bold').tagName).toBe('STRONG');
      expect(within(log).getByText('italic').tagName).toBe('EM');
      expect(within(log).getByText('old').tagName).toBe('S');
      expect(within(log).getByText('code').tagName).toBe('CODE');
      const boxes = within(log).getAllByRole<HTMLInputElement>('checkbox', { name: 'Task' });
      expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([
        [true, true],
        [false, true],
      ]);
      const table = within(log).getByRole('table');
      expect(
        within(table)
          .getAllByRole('columnheader')
          .map((cell) => cell.textContent),
      ).toEqual(['Tool', 'Status']);
      expect(
        within(table)
          .getAllByRole('cell')
          .map((cell) => cell.textContent),
      ).toEqual(['read', 'done']);
    });

    it('AC-3 and NFR-SEC-06: shows raw HTML and script URLs as text, makes only http(s) links', async () => {
      const attacks = [
        '<img src=x onerror=alert(1)>',
        '<script>alert(1)</script>',
        '<iframe src="https://evil.test"></iframe>',
        '<svg onload=alert(1)><circle/></svg>',
        '<style>body{display:none}</style>',
        '<a href="javascript:alert(1)">html link</a>',
        '[js](javascript:alert(1))',
        '[JS](JaVaScRiPt:alert(1))',
        '[data](data:text/html,<script>alert(1)</script>)',
        '[command](command:opencode.auth.login)',
        '[vscode](vscode://settings)',
        '[file](file:///etc/passwd)',
        '[relative](src/a.ts)',
        '<javascript:alert(1)>',
        '![img](javascript:alert(1))',
        '![pixel](https://evil.test/p.png)',
        '[web](https://opencode.ai/docs "Docs")',
        '<https://opencode.ai/>',
        '&lt;b&gt;entity&lt;/b&gt;',
      ];
      await show([
        assistant(
          'msg_1',
          [
            text(attacks.join('\n\n')),
            text('```"><img src=x onerror=alert(1)>\ncode\n```'),
            { kind: 'reasoning', text: '<img src=y onerror=alert(2)>', state: 'streaming' },
          ],
          { streaming: true },
        ),
      ]);
      // Thinking is collapsed from the start (#476): open it to see its text.
      await click(screen.getByRole('button', { name: /^Thinking/ }));
      const log = screen.getByRole('log');
      for (const tag of ['img', 'script', 'iframe', 'svg', 'style', 'object', 'embed']) {
        expect(root.querySelector(tag), tag).toBeNull();
      }
      expect(root.querySelector('[onerror], [onload], [onclick]')).toBeNull();
      expect(within(log).getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
      expect(within(log).getByText('<script>alert(1)</script>')).toBeTruthy();
      expect(within(log).getByText('<img src=y onerror=alert(2)>')).toBeTruthy();
      expect(within(log).getByText('<b>entity</b>')).toBeTruthy();
      // The fence's info string is a label, as text.
      expect(within(log).getByText('"><img')).toBeTruthy();
      const links = within(log).getAllByRole('link');
      expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
        ['pixel', 'https://evil.test/p.png'],
        ['web', 'https://opencode.ai/docs'],
        ['https://opencode.ai/', 'https://opencode.ai/'],
      ]);
      // The other links are text, inert: markdown-it refuses script URLs, the rest stay plain.
      for (const shown of [
        '[js](javascript:alert(1))',
        '[JS](JaVaScRiPt:alert(1))',
        '<a href="javascript:alert(1)">html link</a>',
        '<javascript:alert(1)>',
        'command',
        'vscode',
        'relative',
      ]) {
        expect(log.textContent).toContain(shown);
      }
      // A click on a link goes to the host, which opens http(s) only (SPEC-CHAT-11).
      posted = [];
      fireEvent.click(links[1] as HTMLElement);
      expect(posted).toEqual([{ type: 'openLink', url: 'https://opencode.ai/docs' }]);
    });
  });

  describe('code blocks (SPEC-CHAT-03 AC-1)', () => {
    const CODE = 'const answer: number = 42;\nconsole.log(`<b>${answer}</b>`);';

    it('highlights a fenced ts block with token classes, names the language, and Copy sends exactly the code', async () => {
      await show([assistant('msg_1', [text(`Here:\n\n\`\`\`ts\n${CODE}\n\`\`\`\n`)])]);
      const log = screen.getByRole('log');
      const code = log.querySelector('pre code');
      expect(code?.textContent).toBe(CODE);
      const keyword = [...(code?.querySelectorAll('span') ?? [])].find(
        (span) => span.textContent === 'const',
      );
      expect(keyword?.className).toBe('hljs-keyword');
      expect(code?.querySelector('.hljs-string, .hljs-subst')).not.toBeNull();
      expect(within(log).getByText('ts')).toBeTruthy();
      await click(within(log).getByRole('button', { name: 'Copy code' }));
      expect(commands()).toEqual([
        { type: 'command', command: 'opencode.chat.copyCode', sessionID: 'ses_a', text: CODE },
      ]);
    });

    it('highlights the code block a stream is writing only once it is followed by more or ends, each block once', async () => {
      const calls = vi.spyOn(hljs, 'highlight');
      const streaming = (value: string) =>
        assistant('msg_1', [text(value, 'streaming')], { streaming: true });
      const code = () => screen.getByRole('log').querySelector('pre code');
      try {
        await show([streaming('```ts\nconst a')]);
        for (const value of ['```ts\nconst a = 1;', '```ts\nconst a = 1;\nconst b = 2;\n```']) {
          await patch([streaming(value)]);
        }
        // Still at the end of the stream: plain text, never highlighted on a delta.
        expect(calls).not.toHaveBeenCalled();
        expect(code()?.querySelector('span')).toBeNull();
        const closed = '```ts\nconst a = 1;\nconst b = 2;\n```\n\nAnd';
        await patch([streaming(closed)]);
        expect(calls).toHaveBeenCalledTimes(1);
        for (const value of [`${closed} more`, `${closed} more text`]) {
          await patch([streaming(value)]);
        }
        expect(calls).toHaveBeenCalledTimes(1);
        expect(code()?.querySelector('.hljs-keyword')?.textContent).toBe('const');
        // A block at the end of a part that ended is highlighted.
        await patch([assistant('msg_1', [text('```ts\nlet c = 3;\n```')])]);
        expect(calls).toHaveBeenCalledTimes(2);
      } finally {
        calls.mockRestore();
      }
    });

    it('shows code of an unknown language plain, labelled "Text" without one', async () => {
      await show([assistant('msg_1', [text('```nolang\n<b>x</b>\n```\n\n    indented')])]);
      const blocks = screen.getByRole('log').querySelectorAll('pre code');
      expect([...blocks].map((block) => [block.textContent, block.children.length])).toEqual([
        ['<b>x</b>', 0],
        ['indented', 0],
      ]);
      expect(screen.getByText('nolang')).toBeTruthy();
      expect(screen.getByText('Text')).toBeTruthy();
    });

    describe('line numbers (SPEC-CHAT-03 AC-4, issue #69)', () => {
      const gutters = () =>
        [...screen.getByRole('log').querySelectorAll('[data-oc-id="chat.code-gutter"]')].map(
          (gutter) => gutter.textContent,
        );
      const codes = () => [...screen.getByRole('log').querySelectorAll('pre code')];

      it('numbers every line in a gutter hidden from screen readers; the code text stays exactly the code', async () => {
        await show([assistant('msg_1', [text(`\`\`\`ts\n${CODE}\n\`\`\``)])]);
        const gutter = screen
          .getByRole('log')
          .querySelector('[data-oc-id="chat.code-gutter"]') as HTMLElement;
        expect(gutter.textContent).toBe('1\n2');
        expect(gutter.getAttribute('aria-hidden')).toBe('true');
        // The gutter is beside the code, not in it: the code's text is the code only. That a
        // mouse or keyboard selection copies no number needs a real engine (jsdom has no
        // selection copy): an owner check until the E2E job covers it.
        expect(codes()[0]?.textContent).toBe(CODE);
        expect(codes()[0]?.contains(gutter)).toBe(false);
      });

      it('has as many numbers as lines: one line, a blank line, trailing line breaks, no code', async () => {
        const block = (code: string) => `\`\`\`\n${code}\n\`\`\``;
        await show([
          assistant('msg_1', [
            // A final line break ends the last line (a browser draws no line for it); a blank line is one.
            text(
              [block('one'), block('a\n\nc'), block('a\n'), block('a\n\n'), '```\n```'].join(
                '\n\n',
              ),
            ),
          ]),
        ]);
        expect(gutters()).toEqual(['1', '1\n2\n3', '1', '1\n2', '']);
        expect(codes().map((code) => code.textContent)).toEqual([
          'one',
          'a\n\nc',
          'a\n',
          'a\n\n',
          '',
        ]);
      });

      it('counts the lines of the code (the trailing newline case)', () => {
        expect(['', 'a', 'a\n', 'a\n\n', 'a\nb', '\n'].map((code) => lineCount(code))).toEqual([
          0, 1, 1, 2, 2, 1,
        ]);
      });

      it('numbers a tall block up to its last line', async () => {
        const lines = Array.from({ length: 120 }, (_, index) => `line ${String(index + 1)}`);
        await show([assistant('msg_1', [text(`\`\`\`\n${lines.join('\n')}\n\`\`\``)])]);
        const numbers = gutters()[0]?.split('\n');
        expect(numbers).toHaveLength(120);
        expect(numbers?.at(0)).toBe('1');
        expect(numbers?.at(-1)).toBe('120');
        expect(codes()[0]?.textContent).toBe(lines.join('\n'));
      });

      it('keeps a token over several lines whole, so it is coloured on every line', async () => {
        const code = 'const a = 1;\n/* one\n two\n three */\nconst b = 2;';
        await show([assistant('msg_1', [text(`\`\`\`ts\n${code}\n\`\`\``)])]);
        expect(gutters()).toEqual(['1\n2\n3\n4\n5']);
        const comment = codes()[0]?.querySelector('.hljs-comment');
        expect(comment?.textContent).toBe('/* one\n two\n three */');
        expect(codes()[0]?.textContent).toBe(code);
      });

      it('numbers the block a stream is still writing, before it is highlighted', async () => {
        const streaming = (value: string) =>
          assistant('msg_1', [text(value, 'streaming')], { streaming: true });
        await show([streaming('```ts\nconst a')]);
        expect(gutters()).toEqual(['1']);
        await patch([streaming('```ts\nconst a = 1;\nconst b = 2;')]);
        expect(gutters()).toEqual(['1\n2']);
        // Still plain (not highlighted), and the code is exactly what was written.
        expect(codes()[0]?.querySelector('span')).toBeNull();
        expect(codes()[0]?.textContent).toBe('const a = 1;\nconst b = 2;');
      });

      it('numbers each block from 1, also in reasoning', async () => {
        await show([
          assistant(
            'msg_1',
            [
              { kind: 'reasoning', text: '```\nx\ny\nz\n```', state: 'streaming' },
              text('```\na\nb\n```\n\n```\nc\n```'),
            ],
            { streaming: true },
          ),
        ]);
        await click(screen.getByRole('button', { name: /^Thinking/ }));
        expect(gutters()).toEqual(['1\n2\n3', '1\n2', '1']);
      });
    });

    it('copies the focused code block, else the last, when Copy Code runs from the Command Palette', async () => {
      await show([assistant('msg_1', [text('```\nfirst\n```\n\n```\nsecond\n```')])]);
      const [first] = screen.getAllByRole('button', { name: 'Copy code' });
      await host({ type: 'run', protocol: PROTOCOL, action: 'copyCode' });
      expect(commands().at(-1)?.text).toBe('second');
      first?.focus();
      await host({ type: 'run', protocol: PROTOCOL, action: 'copyCode' });
      expect(commands().at(-1)?.text).toBe('first');
    });

    it('Copy is an icon named "Copy code" that Tab reaches; after a click its copied state and "Copied" for 2 s, said politely (#44)', async () => {
      vi.useFakeTimers();
      await show([assistant('msg_1', [text('```ts\nconst a = 1;\n```')])]);
      const copy = screen.getByRole('button', { name: 'Copy code' });
      // No word, only the icon; the name is the label, and the tooltip says it too.
      expect(copy.textContent).toBe('');
      expect(copy.getAttribute('title')).toBe('Copy code');
      const icon = () => copy.querySelector('[data-oc-id="chat.copy-icon"]');
      expect(copy.getAttribute('data-oc-state')).toBeNull();
      expect(icon()?.getAttribute('aria-hidden')).toBe('true');
      // In the tab order, not taken out of it: the style sheet hides it by opacity only.
      expect(copy.tabIndex).toBe(0);
      expect(copy.hidden).toBe(false);
      copy.focus();
      expect(document.activeElement).toBe(copy);
      // The polite live region is there before anything is said in it.
      const status = within(screen.getByRole('log')).getByRole('status');
      expect(status.getAttribute('data-oc-id')).toBe('chat.copy-status');
      expect(status.textContent).toBe('');

      await click(copy);
      expect(commands()).toEqual([
        {
          type: 'command',
          command: 'opencode.chat.copyCode',
          sessionID: 'ses_a',
          text: 'const a = 1;',
        },
      ]);
      expect(copy.getAttribute('data-oc-state')).toBe('copied');
      expect(status.textContent).toBe('Copied');
      // The name stays: only the live region speaks, once.
      expect(screen.getByRole('button', { name: 'Copy code' })).toBe(copy);

      await act(() => {
        vi.advanceTimersByTime(COPIED_MS - 1);
      });
      expect(status.textContent).toBe('Copied');
      // A second click starts the 2 s again.
      await click(copy);
      await act(() => {
        vi.advanceTimersByTime(COPIED_MS - 1);
      });
      expect(copy.getAttribute('data-oc-state')).toBe('copied');
      await act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(copy.getAttribute('data-oc-state')).toBeNull();
      expect(status.textContent).toBe('');
    });

    it('each code block shows its own copied state: none, one, two one after the other, 30 blocks (#107)', async () => {
      vi.useFakeTimers();
      const block = (code: string) => `\`\`\`ts\n${code}\n\`\`\``;
      await show([
        assistant('msg_1', [text(`${block('const a = 1;')}\n\n${block('const b = 2;')}`)]),
      ]);
      const [first, second] = screen.getAllByRole('button', { name: 'Copy code' });
      if (!first || !second) throw new Error('two code blocks have two Copy buttons');
      const state = () => [first, second].map((copy) => copy.getAttribute('data-oc-state'));
      const icons = () =>
        [first, second].map((copy) =>
          copy.querySelector('.codicon')?.classList.contains('codicon-check'),
        );
      // 0: nothing clicked, nothing copied.
      expect(state()).toEqual([null, null]);
      expect(icons()).toEqual([false, false]);
      // 1: one click: only its block shows the check.
      await click(first);
      expect(state()).toEqual(['copied', null]);
      expect(icons()).toEqual([true, false]);
      // Two blocks one after the other: each has its own 2 s, from its own click.
      await act(() => {
        vi.advanceTimersByTime(COPIED_MS - 500);
      });
      await click(second);
      expect(state()).toEqual(['copied', 'copied']);
      await act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(state()).toEqual([null, 'copied']);
      await act(() => {
        vi.advanceTimersByTime(COPIED_MS - 500);
      });
      expect(state()).toEqual([null, null]);
      expect(icons()).toEqual([false, false]);
      // Every block of a long answer has its own state: 30 blocks, the last one clicked.
      await patch([
        assistant('msg_1', [
          text(
            Array.from({ length: 30 }, (_, index) => block(`const n = ${String(index)};`)).join(
              '\n\n',
            ),
          ),
        ]),
      ]);
      const buttons = screen.getAllByRole('button', { name: 'Copy code' });
      expect(buttons).toHaveLength(30);
      await click(buttons[29] as HTMLElement);
      expect(
        buttons
          .map((copy, index) => (copy.getAttribute('data-oc-state') ? index : -1))
          .filter((index) => index >= 0),
      ).toEqual([29]);
    });

    it('clears the 2 s of Copy when its code block goes away', async () => {
      vi.useFakeTimers();
      await show([assistant('msg_1', [text('```ts\nconst a = 1;\n```')])]);
      const before = vi.getTimerCount();
      await click(screen.getByRole('button', { name: 'Copy code' }));
      expect(vi.getTimerCount()).toBe(before + 1);
      // The text no longer has the code block: its Copy unmounts, and its timer with it.
      await patch([assistant('msg_1', [text('No code any more.')])]);
      expect(screen.queryByRole('button', { name: 'Copy code' })).toBeNull();
      expect(vi.getTimerCount()).toBe(before);
    });
  });

  describe('streaming parts and tool blocks (SPEC-CHAT-04)', () => {
    it('streams text deltas into the same part, rendering only the message and parsing only the part that changed', async () => {
      const renders = vi.spyOn(MessageView.prototype, 'render');
      const parses = vi.spyOn(MarkdownIt.prototype, 'parse');
      const streaming = (delta: string) =>
        assistant('msg_2', [text('First part, done.'), text(delta, 'streaming')], {
          streaming: true,
        });
      try {
        await show([
          { id: 'msg_u', role: 'user', text: 'Hi' },
          assistant('msg_1', [text('An **earlier** answer.')]),
          streaming('Hel'),
        ]);
        renders.mockClear();
        parses.mockClear();
        await patch([streaming('Hello **wor')]);
        // An emphasis still open is its source until it closes.
        expect(screen.getByRole('log').textContent).toContain('Hello **wor');
        await patch([streaming('Hello **world**')]);
        expect(screen.getByText('world').tagName).toBe('STRONG');
        const rendered = renders.mock.contexts.map(
          (view) => (view as MessageView).props.message.id,
        );
        expect(rendered).toEqual(['msg_2', 'msg_2']);
        expect(parses.mock.calls.map(([source]) => source)).toEqual([
          'Hello **wor',
          'Hello **world**',
        ]);
      } finally {
        renders.mockRestore();
        parses.mockRestore();
      }
    });

    // SPEC-CHAT-04 AC-2
    it('AC-2 (#476): "Thinking" is collapsed from the start, while it streams and after it; the user\'s choice wins', async () => {
      const reasoning = (state: 'streaming' | 'done'): ViewPart => ({
        kind: 'reasoning',
        text: 'Weighing **options**',
        state,
        ...(state === 'done' ? { duration: 4230 } : {}),
      });
      await show([assistant('msg_1', [reasoning('streaming')], { streaming: true })]);
      const button = screen.getByRole('button', { name: 'Thinking…' });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByText('options')).toBeNull();
      // The reasoning ended, the step still runs: still collapsed, and it says how long it took.
      await patch([
        assistant('msg_1', [reasoning('done'), text('Answer', 'streaming')], { streaming: true }),
      ]);
      const thought = () => screen.getByRole('button', { name: 'Thought, 4.2 s' });
      expect(thought().getAttribute('aria-expanded')).toBe('false');
      await patch([assistant('msg_1', [reasoning('done'), text('Answer')])]);
      expect(thought().getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByText('options')).toBeNull();
      // The user's choice wins: expanded with toggleBlock.
      await click(thought());
      expect(commands()).toEqual([
        {
          type: 'command',
          command: 'opencode.chat.toggleBlock',
          sessionID: 'ses_a',
          block: 'msg_1/reasoning/0',
        },
      ]);
      expect(thought().getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('options')).toBeTruthy();
    });

    it('keeps what the user opened open while the thinking streams on and ends (#476)', async () => {
      const reasoning = (value: string, state: 'streaming' | 'done' = 'streaming'): ViewPart => ({
        kind: 'reasoning',
        text: value,
        state,
      });
      await show([assistant('msg_1', [reasoning('Weighing')], { streaming: true })]);
      await click(screen.getByRole('button', { name: /^Thinking…/ }));
      expect(screen.getByText('Weighing')).toBeTruthy();
      await patch([assistant('msg_1', [reasoning('Weighing options')], { streaming: true })]);
      const toggle = screen.getByRole('button', { name: /^Thinking…/ });
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('Weighing options')).toBeTruthy();
      await patch([assistant('msg_1', [reasoning('Weighing options', 'done'), text('Answer')])]);
      expect(screen.getByRole('button', { name: 'Thought' }).getAttribute('aria-expanded')).toBe(
        'true',
      );
      // Closed by the user, it stays closed too.
      await click(screen.getByRole('button', { name: 'Thought' }));
      expect(screen.getByRole('button', { name: 'Thought' }).getAttribute('aria-expanded')).toBe(
        'false',
      );
    });

    it('streamed thinking text (an OpenAI-compatible model) is collapsed while the answer streams (#476)', async () => {
      await show([
        assistant(
          'msg_1',
          [
            { kind: 'reasoning', text: 'Weighing options', state: 'done', duration: 2000 },
            text('The answer so', 'streaming'),
          ],
          { streaming: true },
        ),
      ]);
      expect(screen.getByRole('button', { name: /^Thought/ }).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(screen.queryByText('Weighing options')).toBeNull();
      expect(screen.getByText('The answer so')).toBeTruthy();
    });

    it('labels reasoning with text that ended "Thought" when its times are unknown', async () => {
      await show([
        assistant('msg_1', [{ kind: 'reasoning', text: 'Weighing options', state: 'done' }]),
      ]);
      expect(screen.getByRole('button', { name: 'Thought' }).getAttribute('aria-expanded')).toBe(
        'false',
      );
    });

    // SPEC-CHAT-04 AC-3
    it('shows reasoning without text as a plain row with no toggle: "Thinking… N s" while it streams, then "Thought for N s" (#44)', async () => {
      const empty = (state: 'streaming' | 'done' | 'incomplete', duration?: number): ViewPart => ({
        kind: 'reasoning',
        text: '',
        state,
        ...(duration === undefined ? {} : { duration }),
      });
      const row = () => {
        const part = root.querySelector<HTMLElement>('[data-oc-id="chat.reasoning-part"]');
        return {
          state: part?.getAttribute('data-oc-state'),
          // What is seen: the counter as drawn, without the hidden name for screen readers.
          text: seenText(part),
          // Nothing to open: no button, no disclosure, no body.
          buttons: part ? within(part).queryAllByRole('button').length : -1,
          expanded: part?.querySelector('[aria-expanded]') ?? null,
          body: part?.querySelector('[data-oc-id="chat.reasoning-text"]') ?? null,
          heading: part ? within(part).queryAllByRole('heading').length : -1,
          dot: part?.querySelector('[data-oc-id="chat.step-dot"]')?.getAttribute('data-oc-state'),
        };
      };
      const plain = { buttons: 0, expanded: null, body: null, heading: 0, dot: 'thinking' };
      // Thinking… 0 s: the plain row counts too (#476).
      await show([assistant('msg_1', [empty('streaming')], { streaming: true })]);
      expect(row()).toEqual({ ...plain, state: 'streaming', text: 'Thinking… 0 s' });
      await patch([
        assistant('msg_1', [empty('done', 12_400), text('Answer', 'streaming')], {
          streaming: true,
        }),
      ]);
      expect(row()).toEqual({ ...plain, state: 'done', text: 'Thought 12 s' });
      await patch([assistant('msg_1', [empty('done', 12_400), text('Answer')])]);
      expect(row()).toEqual({ ...plain, state: 'done', text: 'Thought 12 s' });
      expect(screen.queryByRole('button', { name: /Thinking|Thought/ })).toBeNull();
      // Without its times (a part a snapshot brought without them): just "Thought".
      await patch([assistant('msg_1', [empty('done'), text('Answer')])]);
      expect(row()).toEqual({ ...plain, state: 'done', text: 'Thought' });
      // White space only is no text either.
      await patch([
        assistant('msg_1', [{ kind: 'reasoning', text: ' \n', state: 'done' }, text('Answer')]),
      ]);
      expect(row()).toEqual({ ...plain, state: 'done', text: 'Thought' });
      // Cut off by the end of the instance: no longer "Thinking…".
      await patch([
        assistant(
          'msg_1',
          [empty('incomplete'), { kind: 'text', text: 'An', state: 'incomplete' }],
          {
            incomplete: true,
          },
        ),
      ]);
      expect(row()).toEqual({ ...plain, state: 'incomplete', text: 'Thought', dot: 'interrupted' });
    });

    it('turns the plain row into the Thinking toggle when text arrives after an empty start', async () => {
      const reasoning = (value: string): ViewPart => ({
        kind: 'reasoning',
        text: value,
        state: 'streaming',
      });
      await show([assistant('msg_1', [reasoning('')], { streaming: true })]);
      expect(screen.queryByRole('button', { name: /^Thinking/ })).toBeNull();
      expect(seenText(root.querySelector('[data-oc-id="chat.reasoning-row"]'))).toBe(
        'Thinking… 0 s',
      );
      await patch([assistant('msg_1', [reasoning('Weighing **options**')], { streaming: true })]);
      // Collapsed (AC-2, #476); the plain row is gone.
      const toggle = screen.getByRole('button', { name: 'Thinking…' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByText('options')).toBeNull();
      expect(root.querySelector('[data-oc-id="chat.reasoning-row"]')).toBeNull();
    });

    it('AC-1: a read call is a collapsed block "read src/a.ts"; expanded it shows the input and the result', async () => {
      await show([assistant('msg_1', [tool()])]);
      const button = screen.getByRole('button', { name: 'read src/a.ts, Done, 0.12 s' });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      // Collapsed, the region is not there, and the button does not point to it.
      expect(button.getAttribute('aria-controls')).toBeNull();
      expect(screen.queryByText('1: export const a = 1;')).toBeNull();
      await click(button);
      expect(button.getAttribute('aria-expanded')).toBe('true');
      const details = document.getElementById(button.getAttribute('aria-controls') ?? '');
      expect(details).not.toBeNull();
      expect(within(details as HTMLElement).getByText('Input:')).toBeTruthy();
      expect(within(details as HTMLElement).getByText(/"path": "src\/a.ts"/)).toBeTruthy();
      expect(within(details as HTMLElement).getByText('1: export const a = 1;')).toBeTruthy();
    });

    describe('#437: every label of the detail column ends in a colon', () => {
      const LABELS = ['chat.tool-input-label', 'chat.tool-output-label', 'chat.tool-error-label'];
      /** The label texts shown in the details of the one tool block, by element ID. */
      const labels = () =>
        Object.fromEntries(
          LABELS.map((id) => [id, root.querySelector(`[data-oc-id="${id}"]`)?.textContent]),
        );

      it('a call with an input only shows "Input:" and no other label', async () => {
        await show([assistant('msg_1', [tool({ output: undefined })])]);
        await click(screen.getByRole('button', { name: /^read src\/a.ts/ }));
        expect(labels()).toEqual({ 'chat.tool-input-label': 'Input:' });
      });

      it('a call with an input and an output shows "Input:" and "Output:"', async () => {
        await show([assistant('msg_1', [tool()])]);
        await click(screen.getByRole('button', { name: /^read src\/a.ts/ }));
        expect(labels()).toEqual({
          'chat.tool-input-label': 'Input:',
          'chat.tool-output-label': 'Output:',
        });
      });

      it('a failed call shows "Input:" and "Error:", and the label reads before its text', async () => {
        await show([
          assistant('msg_1', [
            tool({
              name: 'shell',
              target: 'npm test',
              status: 'error',
              output: undefined,
              error: 'exit 1',
            }),
          ]),
        ]);
        await click(screen.getByRole('button', { name: /^shell npm test/ }));
        expect(labels()).toEqual({
          'chat.tool-input-label': 'Input:',
          'chat.tool-error-label': 'Error:',
        });
        const label = root.querySelector('[data-oc-id="chat.tool-error-label"]');
        expect(label?.nextElementSibling?.getAttribute('data-oc-id')).toBe('chat.tool-error');
        expect(`${label?.textContent} ${label?.nextElementSibling?.textContent}`).toBe(
          'Error: exit 1',
        );
      });

      it('a call with an empty output and a very long output keeps the colon', async () => {
        await show([assistant('msg_1', [tool({ output: '' })])]);
        await click(screen.getByRole('button', { name: /^read src\/a.ts/ }));
        expect(labels()['chat.tool-output-label']).toBe('Output:');
        const long = Array.from({ length: 1000 }, (_, index) => `line ${String(index)}`).join('\n');
        await patch([assistant('msg_1', [tool({ output: long })])]);
        expect(labels()['chat.tool-output-label']).toBe('Output:');
      });

      it('German: "Eingabe:", "Ausgabe:" and "Fehler:", from the same texts plus the colon', async () => {
        const german = chatStrings((key, ...args) =>
          ((de as Record<string, string>)[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
            String(args[Number(index)]),
          ),
        );
        await show([assistant('msg_1', [tool({ status: 'error', error: 'exit 1' })])], {
          language: 'de',
          strings: german,
        });
        await click(screen.getByRole('button', { name: /^read src\/a.ts/ }));
        expect(labels()).toEqual({
          'chat.tool-input-label': 'Eingabe:',
          'chat.tool-output-label': 'Ausgabe:',
          'chat.tool-error-label': 'Fehler:',
        });
      });
    });

    it('shows a shell call with its command, running and then failed with its error', async () => {
      const shell = tool({
        id: 'call_2',
        name: 'shell',
        icon: 'terminal',
        target: 'npm test',
        status: 'running',
        input: '{"command":"npm test"}',
        output: undefined,
        duration: undefined,
      });
      await show([assistant('msg_1', [shell], { streaming: true })]);
      expect(screen.getByRole('button', { name: 'shell npm test, Running' })).toBeTruthy();
      await patch([
        assistant('msg_1', [{ ...shell, status: 'error', error: 'exit 1', duration: 2500 }]),
      ]);
      const button = screen.getByRole('button', { name: 'shell npm test, Failed, 2.5 s' });
      await click(button);
      expect(screen.getByText('Error:')).toBeTruthy();
      expect(screen.getByText('exit 1')).toBeTruthy();
    });

    it('#94, SPEC-PERM-08: a call with a pending request says "Waiting for you" with the bell, then Running after Allow once, or its end state after a deny', async () => {
      const call = tool({
        id: 'call_w',
        name: 'shell',
        icon: 'terminal',
        target: 'npm test',
        status: 'waiting',
        input: '{"command":"npm test"}',
        output: undefined,
        duration: undefined,
      });
      const row = () => ({
        part: root.querySelector('[data-oc-id="chat.tool-part"]')?.getAttribute('data-oc-state'),
        status: root
          .querySelector('[data-oc-id="chat.tool-status"]')
          ?.getAttribute('data-oc-state'),
        icon: root
          .querySelector('[data-oc-id="chat.tool-status-icon"]')
          ?.className.match(/codicon-([a-z~-]+)/)?.[1],
        dot: root
          .querySelector('[data-oc-id="chat.tool-part"] [data-oc-id="chat.step-dot"]')
          ?.getAttribute('data-oc-state'),
      });
      await show([assistant('msg_1', [call], { streaming: true })]);
      expect(screen.getByRole('button', { name: 'shell npm test, Waiting for you' })).toBeTruthy();
      expect(row()).toEqual({ part: 'waiting', status: 'waiting', icon: 'bell', dot: 'running' });
      // Allow once: the call runs.
      await patch([assistant('msg_1', [{ ...call, status: 'running' }], { streaming: true })]);
      expect(screen.getByRole('button', { name: 'shell npm test, Running' })).toBeTruthy();
      expect(row()).toEqual({
        part: 'running',
        status: null,
        icon: 'loading',
        dot: 'running',
      });
      // A deny, the call failed: its end state.
      await patch([assistant('msg_1', [{ ...call, status: 'waiting' }], { streaming: true })]);
      await patch([
        assistant('msg_1', [{ ...call, status: 'error', error: 'rejected', duration: 100 }]),
      ]);
      expect(screen.getByRole('button', { name: 'shell npm test, Failed, 0.1 s' })).toBeTruthy();
      expect(row().status).toBeNull();
      // The row adds no live announcement of its own.
      expect(root.querySelector('[data-oc-id="chat.announcer"]')?.textContent).toBe('');
    });

    it('#94: 0, 1 and many calls wait at once; each row says so on its own', async () => {
      const calls = (count: number, status: ViewTool['status']) =>
        Array.from({ length: count }, (_, index) =>
          tool({ id: `call_${String(index)}`, status, duration: undefined }),
        );
      const waiting = () =>
        root.querySelectorAll('[data-oc-id="chat.tool-part"][data-oc-state="waiting"]').length;
      await show([assistant('msg_1', calls(0, 'waiting'), { streaming: true })]);
      expect(waiting()).toBe(0);
      await patch([assistant('msg_1', calls(1, 'waiting'), { streaming: true })]);
      expect(waiting()).toBe(1);
      await patch([assistant('msg_1', calls(30, 'waiting'), { streaming: true })]);
      expect(waiting()).toBe(30);
      expect(
        screen.getAllByRole('button', { name: 'read src/a.ts, Waiting for you' }),
      ).toHaveLength(30);
      // One by one back to running.
      await patch([
        assistant(
          'msg_1',
          calls(30, 'waiting').map((call, index) =>
            index === 29 ? { ...call, status: 'running' as const } : call,
          ),
          {
            streaming: true,
          },
        ),
      ]);
      expect(waiting()).toBe(29);
    });

    it('SPEC-SUB-02: a subagent row says how its child is doing in words, then how long it ran', async () => {
      const call = tool({
        id: 'call_s',
        name: 'subagent',
        icon: 'tools',
        target: undefined,
        input: '{"agent": "general"}',
        output: 'The subagent is working in the background.',
        duration: 20,
      });
      // Before the child is known: the call itself, as for any tool.
      await show([assistant('msg_1', [call])]);
      expect(screen.getByRole('button', { name: 'subagent, Done, 0.02 s' })).toBeTruthy();
      const status = () => root.querySelector('[data-oc-id="chat.tool-status"]');
      const dot = () =>
        root.querySelector('[data-oc-id="chat.tool-part"] [data-oc-id="chat.step-dot"]');
      expect(status()?.hasAttribute('data-oc-state')).toBe(false);

      const rows: [ViewTool, string, string, string | null][] = [
        [
          { ...call, subagent: 'working', duration: undefined },
          'subagent, Working...',
          'working',
          'running',
        ],
        [
          { ...call, subagent: 'waiting', duration: undefined },
          'subagent, Waiting for you',
          'waiting',
          'running',
        ],
        [{ ...call, subagent: 'done', duration: 3200 }, 'subagent, Done, 3.2 s', 'done', 'done'],
        [
          { ...call, subagent: 'failed', duration: 3200 },
          'subagent, Failed, 3.2 s',
          'failed',
          'error',
        ],
        [
          { ...call, subagent: 'cancelled', duration: 1500 },
          'subagent, Cancelled, 1.5 s',
          'cancelled',
          'interrupted',
        ],
        [
          { ...call, subagent: 'interrupted', duration: undefined },
          'subagent, Interrupted',
          'interrupted',
          'interrupted',
        ],
      ];
      for (const [part, name, state, dotState] of rows) {
        await patch([assistant('msg_1', [part])]);
        const button = screen.getByRole('button', { name });
        const row = button.closest<HTMLElement>('[data-oc-id="chat.tool-row"]');
        expect(within(row as HTMLElement).getByText(name.split(', ')[1] ?? '')).toBeTruthy();
        expect(status()?.getAttribute('data-oc-state')).toBe(state);
        expect(dot()?.getAttribute('data-oc-state')).toBe(dotState);
        // The call's own state stays: it ended at once.
        expect(
          root.querySelector('[data-oc-id="chat.tool-part"]')?.getAttribute('data-oc-state'),
        ).toBe('completed');
      }
    });

    it('SPEC-API-08 AC-2: an unknown tool is a generic block with its input and output; an unknown part shows its JSON', async () => {
      await show([
        assistant('msg_1', [
          tool({
            id: 'call_9',
            name: 'newtool',
            icon: 'tools',
            target: undefined,
            input: '{"x": 1}',
            output: 'done',
          }),
          { kind: 'unknown', type: 'future-part', json: '{\n  "type": "future-part"\n}' },
        ]),
      ]);
      const generic = screen.getByRole('button', { name: /^newtool, Done/ });
      await click(generic);
      expect(screen.getByText('{"x": 1}')).toBeTruthy();
      expect(screen.getByText('done')).toBeTruthy();
      const unknown = screen.getByRole('button', { name: 'Unknown content: future-part' });
      expect(unknown.getAttribute('aria-expanded')).toBe('false');
      await click(unknown);
      expect(screen.getByText(/"type": "future-part"/)).toBeTruthy();
    });

    it('counts a trailing line break as no line: 200 lines show whole, 201 are cut', async () => {
      const lines = (count: number) =>
        `${Array.from({ length: count }, (_, index) => `line ${String(index)}`).join('\n')}\n`;
      await show([
        assistant('msg_1', [
          tool({ id: 'call_a', output: lines(200) }),
          tool({ id: 'call_b', output: lines(201) }),
        ]),
      ]);
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'toggleBlock',
        block: 'msg_1/tool/call_a',
      });
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'toggleBlock',
        block: 'msg_1/tool/call_b',
      });
      expect(
        screen.getAllByRole('button', { name: /^Show all/ }).map((button) => button.textContent),
      ).toEqual(['Show all 201 lines']);
    });

    it('gives every expanded region its own ID, also for block keys that differ only in symbols', async () => {
      await show([
        assistant('msg_1', [tool({ id: 'a/b' }), tool({ id: 'a-b' }), tool({ id: 'a_b' })]),
      ]);
      const buttons = screen.getAllByRole('button', { name: /^read/ });
      for (const button of buttons) await click(button);
      const ids = buttons.map((button) => button.getAttribute('aria-controls') ?? '');
      expect(new Set(ids).size).toBe(3);
      for (const id of ids) expect(document.getElementById(id)).not.toBeNull();
    });

    it('cuts the output after 200 lines with "Show all"', async () => {
      const output = Array.from({ length: 250 }, (_, index) => `line ${String(index + 1)}`).join(
        '\n',
      );
      await show([assistant('msg_1', [tool({ output })])]);
      await click(screen.getByRole('button', { name: /^read src\/a.ts/ }));
      const shown = () => root.querySelector('[data-oc-id="chat.tool-output"]')?.textContent ?? '';
      expect(shown().split('\n')).toHaveLength(200);
      await click(screen.getByRole('button', { name: 'Show all 250 lines' }));
      expect(commands().at(-1)).toMatchObject({
        command: 'opencode.chat.showAll',
        block: 'msg_1/tool/call_1',
      });
      expect(shown().split('\n')).toHaveLength(250);
      expect(screen.queryByRole('button', { name: 'Show all 250 lines' })).toBeNull();
    });

    it('toggles the focused block when the command runs from the Command Palette', async () => {
      await show([assistant('msg_1', [tool()])]);
      const button = screen.getByRole('button', { name: /^read src\/a.ts/ });
      await host({ type: 'run', protocol: PROTOCOL, action: 'toggleBlock' });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      button.focus();
      await host({ type: 'run', protocol: PROTOCOL, action: 'toggleBlock' });
      expect(button.getAttribute('aria-expanded')).toBe('true');
      await host({ type: 'run', protocol: PROTOCOL, action: 'toggleBlock' });
      expect(button.getAttribute('aria-expanded')).toBe('false');
    });
  });

  describe('missed and lost text (SPEC-API-09)', () => {
    it('shows a leading "…" while a part lacks its beginning, until it ends', async () => {
      await show([
        assistant('msg_1', [{ kind: 'text', text: 'rest of it', state: 'streaming', gap: true }], {
          streaming: true,
        }),
      ]);
      const gap = screen.getByRole('img', { name: 'The beginning of this text is missing.' });
      expect(gap.textContent).toBe('…');
      // It leads the first line, inside its paragraph.
      expect(gap.parentElement?.tagName).toBe('P');
      expect(gap.parentElement?.textContent).toBe('…rest of it');
      await patch([assistant('msg_1', [text('the whole of it')])]);
      expect(
        screen.queryByRole('img', { name: 'The beginning of this text is missing.' }),
      ).toBeNull();
    });

    it('notes a message OpenCode never saved, and shows it as no longer streaming', async () => {
      await show([
        assistant(
          'msg_1',
          [
            { kind: 'reasoning', text: 'hmm', state: 'incomplete' },
            { kind: 'text', text: 'half', state: 'incomplete' },
            tool({ status: 'interrupted', output: undefined, duration: undefined }),
          ],
          { incomplete: true },
        ),
      ]);
      expect(screen.getByRole('article').getAttribute('aria-busy')).toBeNull();
      expect(screen.getByRole('button', { name: 'Thought' }).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(screen.getByRole('button', { name: 'read src/a.ts, Interrupted' })).toBeTruthy();
      expect(root.querySelector('.codicon-modifier-spin')).toBeNull();
      expect(
        within(screen.getByRole('article')).getByText(
          'Incomplete: OpenCode stopped before this was saved.',
        ),
      ).toBeTruthy();
    });
  });

  describe('following the newest output (FR-CHAT-22, SPEC-CHAT-03 AC-2)', () => {
    const streaming = (value: string) =>
      assistant('msg_1', [text(value, 'streaming')], { streaming: true });

    it('keeps the history at the bottom while within 40 px of it', async () => {
      await show([streaming('a')]);
      const log = screen.getByRole('log');
      const box = layOut(log, { scrollHeight: 1000, clientHeight: 500, scrollTop: 500 });
      scrollTo(log, 470);
      box.scrollHeight = 1400;
      await patch([streaming('a b')]);
      expect(log.scrollTop).toBe(900);
      expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();
    });

    it('AC-2: scrolled up 300 px, the view does not move while output streams, and Jump to latest is visible', async () => {
      await show([streaming('a')]);
      const log = screen.getByRole('log');
      const box = layOut(log, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 });
      scrollTo(log, 1200);
      for (const value of ['a b', 'a b c', 'a b c d']) {
        box.scrollHeight += 200;
        await patch([streaming(value)]);
        expect(log.scrollTop).toBe(1200);
      }
      const jump = screen.getByRole('button', { name: 'Jump to latest' });
      await click(jump);
      expect(commands()).toEqual([
        { type: 'command', command: 'opencode.chat.jumpToLatest', sessionID: 'ses_a' },
      ]);
      expect(log.scrollTop).toBe(box.scrollHeight - box.clientHeight);
      expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();
      // Following again.
      box.scrollHeight += 300;
      await patch([streaming('a b c d e')]);
      expect(log.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    });

    it('scrolls with Page Up and Page Down, also from a button in it (SPEC-PLAT-02)', async () => {
      await show([assistant('msg_1', [tool()])]);
      const log = screen.getByRole('log');
      layOut(log, { scrollHeight: 3000, clientHeight: 500, scrollTop: 2500 });
      fireEvent.keyDown(log, { key: 'PageUp' });
      expect(log.scrollTop).toBe(2050);
      fireEvent.keyDown(screen.getByRole('button', { name: /^read/ }), { key: 'PageUp' });
      expect(log.scrollTop).toBe(1600);
      fireEvent.keyDown(log, { key: 'PageDown' });
      expect(log.scrollTop).toBe(2050);
    });
  });

  describe('history pages (SPEC-API-10)', () => {
    const many = (count: number, from = 0) =>
      Array.from({ length: count }, (_, index): ViewMessage => ({
        id: `msg_${String(from + index).padStart(3, '0')}`,
        role: 'user',
        text: `Message ${String(from + index)}`,
      }));

    it('renders only the messages near the viewport, spacers for the rest', async () => {
      await show(many(200));
      const log = screen.getByRole('log');
      layOut(log, { scrollHeight: 24_000, clientHeight: 500, scrollTop: 0 });
      scrollTo(log, 0);
      await act(() => undefined);
      const rendered = screen.getAllByRole('article');
      expect(rendered.length).toBeGreaterThan(0);
      expect(rendered.length).toBeLessThan(30);
      expect(rendered[0]?.textContent).toContain('Message 0');
      scrollTo(log, 12_000);
      await act(() => undefined);
      const middle = screen.getAllByRole('article').map((article) => article.textContent ?? '');
      expect(middle.some((entry) => entry.includes('Message 100'))).toBe(true);
      expect(middle.some((entry) => entry.includes('Message 0'))).toBe(false);
    });

    it('renders only the newest messages before the viewport is known', async () => {
      await show(many(200));
      const rendered = screen.getAllByRole('article');
      expect(rendered).toHaveLength(20);
      expect(rendered.at(-1)?.textContent).toContain('Message 199');
    });

    it('observes the size of rendered messages only, and only those that came or went', async () => {
      const observed = new Set<Element>();
      const calls = { observe: 0, unobserve: 0, disconnect: 0 };
      class FakeResizeObserver {
        observe(element: Element) {
          calls.observe++;
          observed.add(element);
        }
        unobserve(element: Element) {
          calls.unobserve++;
          observed.delete(element);
        }
        disconnect() {
          calls.disconnect++;
          observed.clear();
        }
      }
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      try {
        await show(many(200));
        const log = screen.getByRole('log');
        const articles = () => new Set<Element>(screen.getAllByRole('article'));
        expect(observed).toEqual(new Set([log, ...articles()]));
        const first = calls.observe;
        // A patch that changes no rendered message: nothing observed anew.
        await patch([{ id: 'msg_199', role: 'user', text: 'Message 199 changed' }]);
        expect(calls.observe).toBe(first);
        layOut(log, { scrollHeight: 24_000, clientHeight: 500, scrollTop: 0 });
        scrollTo(log, 0);
        await act(() => undefined);
        expect(observed).toEqual(new Set([log, ...articles()]));
        expect(calls.unobserve).toBeGreaterThan(0);
        expect(calls.disconnect).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('asks for an older page again on a scroll when the request failed or got no answer', async () => {
      vi.useFakeTimers();
      await show(many(50, 100), { history: { older: true, loadingOlder: false } });
      const log = screen.getByRole('log');
      layOut(log, { scrollHeight: 6000, clientHeight: 500, scrollTop: 5500 });
      const requests = () =>
        posted.filter((message) => (message as { type?: string }).type === 'loadOlder').length;
      scrollTo(log, 50);
      expect(requests()).toBe(1);
      // It loads, then stops without a page (the request failed): no request until a scroll.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        history: { older: true, loadingOlder: true },
      });
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        history: { older: true, loadingOlder: false },
      });
      expect(requests()).toBe(1);
      scrollTo(log, 40);
      expect(requests()).toBe(2);
      // Dropped (no answer at all): again on a scroll after a while, not before.
      scrollTo(log, 30);
      expect(requests()).toBe(2);
      vi.advanceTimersByTime(OLDER_RETRY_MS + 1);
      scrollTo(log, 20);
      expect(requests()).toBe(3);
    });

    it('keeps the message with the focus rendered when it scrolls out of the window (SPEC-PLAT-02)', async () => {
      await show([assistant('msg_000', [tool()]), ...many(199, 1)]);
      const log = screen.getByRole('log');
      layOut(log, { scrollHeight: 24_000, clientHeight: 500, scrollTop: 0 });
      scrollTo(log, 0);
      await act(() => undefined);
      const button = screen.getByRole('button', { name: /^read src\/a.ts/ });
      button.focus();
      scrollTo(log, 12_000);
      await act(() => undefined);
      expect(screen.getAllByRole('article').length).toBeLessThan(40);
      expect(button.isConnected).toBe(true);
      expect(document.activeElement).toBe(button);
      // Once the focus leaves the history, the message may go.
      screen.getByRole('textbox').focus();
      scrollTo(log, 15_000);
      await act(() => undefined);
      expect(button.isConnected).toBe(false);
    });

    it('keeps the first visible message in place when an older page comes in above it (scroll anchoring)', async () => {
      await show(many(50, 100), { history: { older: true, loadingOlder: false } });
      const log = screen.getByRole('log');
      // The older messages are taller than the estimate the virtualizer has for them.
      const { undo } = stack(log, (article) =>
        Number((article.dataset.messageId ?? '').slice(4)) < 100 ? 300 : 100,
      );
      try {
        // Twice: the first scroll measures the messages, the second lands on the measured layout.
        scrollTo(log, 2050);
        await act(() => undefined);
        scrollTo(log, 2050);
        await act(() => undefined);
        const position = (id: string) => {
          const article = log.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
          return article ? article.offsetTop - log.scrollTop : undefined;
        };
        expect(position('msg_120')).toBe(-50);
        // Virtualized: the messages far below are spacer.
        expect(log.querySelector('[data-message-id="msg_149"]')).toBeNull();
        await host({
          type: 'patch',
          protocol: PROTOCOL,
          history: { older: true, loadingOlder: false },
          messages: many(50, 50),
          order: [...many(50, 50), ...many(50, 100)].map((message) => message.id),
        });
        await act(() => undefined);
        await act(() => undefined);
        expect(position('msg_120')).toBe(-50);
        expect(log.scrollTop).toBeGreaterThan(7000);
        expect(screen.queryByRole('button', { name: 'Jump to latest' })).not.toBeNull();
      } finally {
        undo();
      }
    });

    it('asks for the next older page once when the top is reached, and shows that it loads', async () => {
      await show(many(50, 100), { history: { older: true, loadingOlder: false } });
      const log = screen.getByRole('log');
      layOut(log, { scrollHeight: 6000, clientHeight: 500, scrollTop: 5500 });
      scrollTo(log, 3000);
      expect(
        posted.filter((message) => (message as { type?: string }).type === 'loadOlder'),
      ).toEqual([]);
      scrollTo(log, 100);
      scrollTo(log, 50);
      expect(
        posted.filter((message) => (message as { type?: string }).type === 'loadOlder'),
      ).toEqual([{ type: 'loadOlder', sessionID: 'ses_a' }]);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        history: { older: true, loadingOlder: true },
      });
      expect(screen.getByText('Loading older messages...')).toBeTruthy();
      // The older page comes in before the others.
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        history: { older: false, loadingOlder: false },
        messages: many(50, 50),
        order: [...many(50, 50), ...many(50, 100)].map((message) => message.id),
      });
      expect(screen.queryByText('Loading older messages...')).toBeNull();
    });
  });

  describe('opening a long session (FR-CHAT-22, SPEC-CHAT-03, SPEC-CHAT-06, SPEC-API-10)', () => {
    /** Turns of ten: the user's message, 60 px, then nine short steps of 30 px. */
    const turns = (count: number, from: number): ViewMessage[] =>
      Array.from({ length: count }, (_, index) => {
        const n = from + index;
        const id = `msg_${String(n).padStart(3, '0')}`;
        return n % 10 === 0
          ? { id, role: 'user', text: `Message ${String(n)}` }
          : assistant(id, [text(`Step ${String(n)}`)]);
      });
    const heightOf = (id: string) => (Number(id.slice(4)) % 10 === 0 ? 60 : 30);
    /** The newest message, and a longer version of it, as output streams into it. */
    const NEWEST = 'msg_159';
    const longer = (opened: Browser, grow = 0) => {
      opened.page.heightOf = (id) => (id === NEWEST ? 300 : heightOf(id) + grow);
      return patch([assistant(NEWEST, [text('Step 159, longer')])]);
    };
    let page: Browser | undefined;
    afterEach(() => {
      page?.undo();
      page = undefined;
    });
    /** Opens a session of 60 messages, more than a page, in a browser-like layout. */
    const open = async (clientHeight: number, extra: Partial<WebviewApi> = {}) => {
      page?.undo();
      const opened = browser({ clientHeight, heightOf });
      page = opened;
      stop?.();
      stop = start({ ...api, ...extra }, root);
      await host(init(turns(60, 100), { history: { older: true, loadingOlder: false } }));
      return opened;
    };
    const jump = () => screen.queryByRole('button', { name: 'Jump to latest' });
    /** At the bottom, following, Jump to latest hidden, no blank area. */
    const expectPinned = (opened: Browser) => {
      expect(opened.fromBottom()).toBe(0);
      expect(jump()).toBeNull();
      expect(opened.blank()).toBe(0);
    };
    /** Where a message is in the viewport; undefined when it is not rendered. */
    const position = (opened: Browser, id: string) => {
      const article = opened.history().querySelector<HTMLElement>(`[data-message-id="${id}"]`);
      return article ? article.offsetTop - opened.history().scrollTop : undefined;
    };
    const requests = () =>
      posted.filter((message) => (message as { type?: string }).type === 'loadOlder');

    it('opens at the newest message, following, with the viewport full of messages', async () => {
      const opened = await open(600);
      await opened.frames(5);
      expectPinned(opened);
      expect(position(opened, NEWEST)).toBe(600 - PADDING.bottom - 30);
      expect(requests()).toEqual([]);
    });

    it('opens following when the history has no height yet', async () => {
      const opened = await open(0);
      await opened.frames(2);
      opened.page.clientHeight = 600;
      await opened.frames(5);
      expectPinned(opened);
    });

    it('renders for where the view is after it moved without a scroll event, then follows on', async () => {
      const opened = await open(600);
      await opened.frames(5);
      opened.place(0);
      // A render before any scroll event: the messages at the top, no blank area.
      await longer(opened);
      expect(opened.blank()).toBe(0);
      expect(position(opened, 'msg_100')).toBe(PADDING.top);
      // No scroll event came by the frame's resize observations: still following.
      await opened.frames(3);
      expectPinned(opened);
    });

    it.each([
      ['the input area grows', (opened: Browser) => (opened.page.clientHeight -= 120)],
      ['the header shrinks', (opened: Browser) => (opened.page.clientHeight += 120)],
      [
        'the messages grow (a font loads)',
        (opened: Browser) => (opened.page.heightOf = (id) => heightOf(id) + 12),
      ],
    ])(
      'keeps following when %s before the scroll event of its own scrolling',
      async (_, change) => {
        const opened = await open(600);
        // The history scrolled itself to the bottom; the page changes before that scroll's event.
        change(opened);
        await opened.frames(5);
        expectPinned(opened);
        // Still following: new output keeps it at the bottom.
        await longer(opened, 12);
        await opened.frames(3);
        expectPinned(opened);
      },
    );

    it('stops following when the user scrolls up, stays while output streams, and Jump to latest follows again', async () => {
      const opened = await open(600);
      await opened.frames(5);
      const bottom = opened.history().scrollTop;
      await opened.scroll(bottom - 300);
      // The messages above measured as they come into view: the view stays where it is.
      await opened.frames(3);
      const place = position(opened, 'msg_140');
      expect(place).toBeDefined();
      expect(jump()).not.toBeNull();
      expect(opened.blank()).toBe(0);
      await longer(opened);
      await opened.frames(3);
      expect(position(opened, 'msg_140')).toBe(place);
      expect(jump()).not.toBeNull();
      // From the keyboard: the focus goes to the history when the button goes (SPEC-PLAT-02).
      (jump() as HTMLElement).focus();
      await click(jump() as HTMLElement);
      expect(document.activeElement).toBe(opened.history());
      await opened.frames(3);
      expectPinned(opened);
    });

    it('stops following when the user scrolls up while its own scroll event is still to come', async () => {
      const opened = await open(600);
      await opened.frames(5);
      await longer(opened);
      // The history followed the output; the user scrolls up before that scroll's event.
      await opened.scroll(opened.history().scrollTop - 300);
      await opened.frames(3);
      expect(jump()).not.toBeNull();
      // 300 px, and the row of Jump to latest that now takes from the history.
      expect(opened.fromBottom()).toBeCloseTo(300 + JUMP_ROW);
    });

    it('stops following when the user scrolls up and output comes before the scroll event', async () => {
      const opened = await open(600);
      await opened.frames(5);
      // The user scrolls up; new output is rendered before the scroll event of that scroll.
      opened.history().scrollTop -= 300;
      const place = position(opened, 'msg_140');
      await longer(opened);
      await opened.frames(3);
      expect(jump()).not.toBeNull();
      expect(position(opened, 'msg_140')).toBe(place);
      expect(opened.fromBottom()).toBeGreaterThan(300);
      expect(opened.blank()).toBe(0);
    });

    it.each([
      ['the wheel, 10 px a step', 10, (log: HTMLElement) => fireEvent.wheel(log, { deltaY: -10 })],
      [
        'ArrowUp, 40 px a step',
        40,
        (log: HTMLElement) => fireEvent.keyDown(log, { key: 'ArrowUp' }),
      ],
    ])(
      'stops following when the user scrolls up by %s while output streams',
      async (_, step, input) => {
        const opened = await open(600);
        await opened.frames(5);
        const place = position(opened, 'msg_150') ?? 0;
        for (let index = 1; index <= 4; index++) {
          // The input, the browser scrolls, and output (as tall as before) comes before the
          // scroll event: within 40 px of the bottom, the render would pin the view back.
          input(opened.history());
          opened.history().scrollTop -= step;
          await patch([assistant(NEWEST, [text(`Step 159, ${String(index)}`)])]);
          await opened.frame();
          expect(jump()).not.toBeNull();
        }
        expect(position(opened, 'msg_150')).toBeCloseTo(place + 4 * step);
        expect(opened.blank()).toBe(0);
      },
    );

    it('keeps following when the user scrolls up less than 40 px', async () => {
      const opened = await open(600);
      await opened.frames(5);
      await opened.scroll(opened.history().scrollTop - 30);
      await opened.frames(2);
      expect(jump()).toBeNull();
      await longer(opened);
      await opened.frames(3);
      expectPinned(opened);
    });

    it('loads an older page at the top without moving the view', async () => {
      const opened = await open(600);
      await opened.frames(5);
      for (const top of [1200, 800, 400, 100, 0]) await opened.scroll(top);
      await opened.frames(2);
      expect(requests()).toEqual([{ type: 'loadOlder', sessionID: 'ses_a' }]);
      const first = position(opened, 'msg_100');
      expect(first).toBe(PADDING.top);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        history: { older: false, loadingOlder: false },
        messages: turns(50, 50),
        order: [...turns(50, 50), ...turns(60, 100)].map((message) => message.id),
      });
      await opened.frames(5);
      expect(position(opened, 'msg_100')).toBe(first);
      expect(opened.blank()).toBe(0);
      expect(jump()).not.toBeNull();
    });

    it('follows after restoring a position within 40 px of the bottom (SPEC-CHAT-06)', async () => {
      // What an earlier version saved while it followed: the first visible message at the bottom.
      const opened = await open(600, {
        getState: () => ({
          protocol: PROTOCOL,
          sessionID: 'ses_a',
          draft: '',
          contextItems: [],
          scrollAnchor: { messageID: 'msg_141', offset: 16 },
        }),
      });
      expect(jump()).toBeNull();
      await opened.frames(5);
      expectPinned(opened);
    });

    it('restores a position the user scrolled to after a reload (SPEC-CHAT-06)', async () => {
      const opened = await open(600, {
        getState: () => ({
          protocol: PROTOCOL,
          sessionID: 'ses_a',
          draft: '',
          contextItems: [],
          scrollAnchor: { messageID: 'msg_120', offset: 10 },
        }),
      });
      await opened.frames(5);
      expect(position(opened, 'msg_120')).toBe(-10);
      expect(jump()).not.toBeNull();
      expect(opened.blank()).toBe(0);
    });

    it('saves no position while following: a reload opens following again (SPEC-CHAT-06)', async () => {
      const saved: unknown[] = [];
      const opened = await open(600, {
        setState: (state: unknown) => {
          saved.push(state);
        },
      });
      await opened.frames(5);
      await longer(opened);
      await opened.frames(3);
      expect(saved.length).toBeGreaterThan(0);
      expect(saved.at(-1)).not.toHaveProperty('scrollAnchor');
      const reopened = await open(600, { getState: () => saved.at(-1) });
      await reopened.frames(5);
      expectPinned(reopened);
    });

    describe('messages of fractional heights, laid out to the subpixel (issue #115)', () => {
      /**
       * `count` messages by turns, a user's 52.4 px and an answer 37.65 px tall (lines of 1.4 times
       * the font size), the last one `tall` px: a very long line at the end.
       */
      const openFractional = async (count: number, tall: number) => {
        page?.undo();
        const messages = Array.from({ length: count }, (_, index): ViewMessage => {
          const id = `msg_${String(index).padStart(4, '0')}`;
          return index % 2 === 0
            ? { id, role: 'user', text: `Question ${String(index)}` }
            : assistant(id, [text(`Answer ${String(index)}`)]);
        });
        const last = messages.at(-1)?.id;
        const heightOf = (id: string) =>
          id === last ? tall : Number(id.slice(4)) % 2 === 0 ? 52.4 : 37.65;
        const opened = browser({ clientHeight: 821, heightOf, subpixel: true });
        page = opened;
        stop?.();
        stop = start(api, root);
        await host(init(messages));
        await opened.frames(5);
        return opened;
      };
      const rendered = (opened: Browser) =>
        opened.history().querySelectorAll('[data-message-id]').length;

      it.each([
        ['no message', 0],
        ['one message', 1],
        ['60 messages', 60],
      ])('opens %s at the bottom and settles', async (_, count) => {
        const opened = await openFractional(count, 2533.7);
        await opened.frames(3);
        expect(rendered(opened) > 0).toBe(count > 0);
        expect(jump()).toBeNull();
        expect(opened.fromBottom()).toBe(0);
        expect(opened.blank()).toBe(0);
      });

      it('settles wherever the user scrolls up to in 1000 messages, a very tall one last', async () => {
        // The height a message measures must not depend on where the list begins: offsetTop
        // rounds to whole pixels, so the difference of two offsets changes by 1 px with the
        // fraction of the spacer above, and that spacer comes from the estimate of these very
        // heights. The history rendered again and again then, in microtasks: the page hung.
        const opened = await openFractional(1000, 2533.7);
        /** Where the view is and what it shows. */
        const view = () => [
          opened.history().scrollTop,
          [...opened.history().querySelectorAll<HTMLElement>('[data-message-id]')]
            .map((article) => article.dataset.messageId)
            .join(),
        ];
        // Up by 97 px at a time, as a scroll bar drags, through 60 positions.
        for (let step = 0; step < 60; step++) {
          await opened.scroll(opened.history().scrollTop - 97);
          await opened.frames(3);
          const settled = view();
          await opened.frames(2);
          expect(view()).toEqual(settled);
          expect(opened.blank()).toBe(0);
        }
        expect(jump()).not.toBeNull();
        // Back to the newest: following again.
        await click(jump() as HTMLElement);
        await opened.frames(3);
        expect(jump()).toBeNull();
        expect(opened.fromBottom()).toBe(0);
      });
    });
  });

  describe('announcements (SPEC-PLAT-03)', () => {
    const status = (value: 'idle' | 'working' | 'done' | 'error' | 'cancelled') =>
      host({
        type: 'patch',
        protocol: PROTOCOL,
        session: { ...init([]).session, status: value, statusText: value },
      });
    const region = () => root.querySelector('[aria-live="polite"]') as HTMLElement;

    it('says when an answer starts and ends, once, and never the streaming text', async () => {
      await show([{ id: 'msg_u', role: 'user', text: 'Go' }]);
      expect(region().textContent).toBe('');
      await status('working');
      expect(region().textContent).toBe('OpenCode is answering');
      await patch([assistant('msg_1', [text('Partial answer', 'streaming')], { streaming: true })]);
      expect(region().textContent).toBe('OpenCode is answering');
      await patch(
        [
          assistant('msg_1', [text('Partial answer, done')], { files: ['a.ts', 'b.ts'] }),
          assistant('msg_2', [text('More')], { files: ['b.ts', 'c.ts'] }),
        ],
        { order: ['msg_u', 'msg_1', 'msg_2'] },
      );
      await status('done');
      expect(region().textContent).toBe('Answer finished, 3 files changed');
      await status('idle');
      expect(region().textContent).toBe('Answer finished, 3 files changed');
      await status('working');
      await status('error');
      expect(region().textContent).toBe('The answer failed');
      await status('working');
      await status('cancelled');
      expect(region().textContent).toBe('The answer was stopped');
    });

    it('reads the finished answer once with a screen reader', async () => {
      document.body.classList.add('vscode-using-screen-reader');
      await show([{ id: 'msg_u', role: 'user', text: 'Go' }]);
      await status('working');
      await patch([assistant('msg_1', [text('The **fix** is in `a.ts`.')])], {
        order: ['msg_u', 'msg_1'],
      });
      await status('done');
      expect(region().textContent).toBe('Answer finished. The fix is in a.ts.');
    });
  });

  describe('the chips of a sent message (SPEC-CHAT-09, FR-CTX-05, #195)', () => {
    const sent = (context: unknown, id = 'msg_u'): ViewMessage =>
      ({
        id,
        role: 'user',
        text: 'look at these',
        ...(context === undefined ? {} : { context }),
      }) as ViewMessage;
    const many = (count: number): ViewMessage['context'] =>
      Array.from({ length: count }, (_, index) => ({
        kind: 'file' as const,
        label: `src/file${String(index)}.ts`,
      }));
    const list = () => screen.queryByRole('list', { name: 'Context' });

    // SPEC-CHAT-09 AC-5
    it('1: a read-only list named "Context" below the text, one list item per chip in words', async () => {
      await show([
        sent([
          { kind: 'file', label: 'src/a.ts' },
          { kind: 'selection', label: 'src/b.ts', start: 3, end: 10 },
          { kind: 'folder', label: 'docs/' },
          { kind: 'agent', label: 'reviewer' },
        ]),
      ]);
      const chips = list();
      expect(chips?.getAttribute('data-oc-id')).toBe('chat.user-chips');
      const items = within(chips as HTMLElement).getAllByRole('listitem');
      // The words come from a visually hidden span a browse mode reads; the item has no name of its own.
      expect(
        items.map(
          (item) => item.querySelector('[data-oc-id="chat.user-chip-spoken"]')?.textContent,
        ),
      ).toEqual(['src/a.ts', 'src/b.ts, lines 3 to 10', 'docs/', 'subagent reviewer']);
      expect(items.map((item) => item.getAttribute('aria-label'))).toEqual([
        null,
        null,
        null,
        null,
      ]);
      // The visible label is hidden from screen readers (heard once) and holds the tooltip.
      const labels = items.map((item) => item.querySelector('[data-oc-id="chat.user-chip-label"]'));
      expect(labels.map((label) => label?.getAttribute('aria-hidden'))).toEqual([
        'true',
        'true',
        'true',
        'true',
      ]);
      expect(labels.map((label) => label?.getAttribute('title'))).toEqual([
        'src/a.ts',
        'src/b.ts:3-10',
        'docs/',
        '@reviewer',
      ]);
      expect(items.map((item) => item.getAttribute('title'))).toEqual([null, null, null, null]);
      expect(
        items.map((item) => item.querySelector('[data-oc-id="chat.user-chip-label"]')?.textContent),
      ).toEqual(['src/a.ts', 'src/b.ts:3-10', 'docs/', '@reviewer']);
      expect(
        items.map(
          (item) =>
            item.querySelector('[data-oc-id="chat.user-chip-icon"]')?.className.split(' ')[1],
        ),
      ).toEqual(['codicon-file', 'codicon-list-selection', 'codicon-folder', 'codicon-hubot']);
      // Read-only: nothing to press, nothing to tab to; it follows the text, before the time.
      expect(within(chips as HTMLElement).queryAllByRole('button')).toHaveLength(0);
      expect(chips?.querySelectorAll('[tabindex]')).toHaveLength(0);
      const article = chips?.closest('article');
      const order = [...(article?.children ?? [])].map((child) => child.getAttribute('data-oc-id'));
      expect(order.indexOf('chat.user-text')).toBe(order.indexOf('chat.user-chips') - 1);
    });

    it('1: a single line says "line"', async () => {
      await show([sent([{ kind: 'selection', label: 'a.ts', start: 4, end: 4 }])]);
      expect(root.querySelector('[data-oc-id="chat.user-chip-spoken"]')?.textContent).toBe(
        'a.ts, line 4',
      );
    });

    it('a sensitive name shows its badge, hidden from screen readers, and says it in words (#196)', async () => {
      await show([
        sent([
          { kind: 'file', label: '.env', sensitive: true },
          { kind: 'selection', label: 'keys/a.pem', start: 3, end: 10, sensitive: true },
          { kind: 'file', label: 'src/a.ts' },
          // Only `true` counts; an agent has no badge.
          { kind: 'file', label: 'b.ts', sensitive: 'yes' },
          { kind: 'agent', label: 'build', sensitive: true },
        ]),
      ]);
      const items = within(list() as HTMLElement).getAllByRole('listitem');
      expect(
        items.map(
          (item) => item.querySelector('[data-oc-id="chat.user-chip-spoken"]')?.textContent,
        ),
      ).toEqual([
        '.env, sensitive',
        'keys/a.pem, lines 3 to 10, sensitive',
        'src/a.ts',
        'b.ts',
        'subagent build',
      ]);
      const badges = items.map((item) => item.querySelector('[data-oc-id="chat.user-chip-badge"]'));
      expect(badges.map((badge) => badge?.textContent ?? null)).toEqual([
        'sensitive',
        'sensitive',
        null,
        null,
        null,
      ]);
      expect(badges[0]?.getAttribute('data-oc-state')).toBe('sensitive');
      expect(badges[0]?.getAttribute('aria-hidden')).toBe('true');
    });

    it('0: no `context`, an empty one or one without a chip shows no list', async () => {
      await show([sent(undefined, 'msg_a'), sent([], 'msg_b'), sent([{ kind: 'nope' }], 'msg_c')]);
      expect(list()).toBeNull();
      expect(root.querySelector('[data-oc-id="chat.user-chips"]')).toBeNull();
      expect(screen.getAllByText('look at these')).toHaveLength(3);
    });

    it('takes only chips that are chips: the rest is dropped, 201 become 200', async () => {
      await show([
        sent([
          { kind: 'file', label: 'ok.ts' },
          { kind: 'file', label: '' },
          { kind: 'selection', label: 'bad.ts', start: 9, end: 2 },
          { kind: 'file', label: 'x'.repeat(4097) },
        ]),
      ]);
      expect(within(list() as HTMLElement).getAllByRole('listitem')).toHaveLength(1);
      await patch([sent(many(201), 'msg_u')]);
      expect(within(list() as HTMLElement).getAllByRole('listitem')).toHaveLength(200);
    });

    it('100 chips, and a 4,096-character label with its whole text as the tooltip', async () => {
      const long = 'n'.repeat(4096);
      await show([sent([...(many(100) ?? []), { kind: 'folder', label: long }])]);
      const items = within(list() as HTMLElement).getAllByRole('listitem');
      expect(items).toHaveLength(101);
      expect(items[100]?.querySelector('.oc-chip-label')?.getAttribute('title')).toBe(long);
      expect(items.at(-1)?.querySelector('.oc-chip-label')?.textContent).toBe(long);
    });

    it('a patch brings the chips of a new message, and the same message again keeps its list', async () => {
      const chips = [{ kind: 'file', label: 'a.ts' }];
      await show([sent(undefined)]);
      expect(list()).toBeNull();
      await patch([sent(chips)]);
      expect(within(list() as HTMLElement).getAllByRole('listitem')).toHaveLength(1);
      // The same message again, and with another text: the list stays, once.
      await patch([sent(chips)]);
      await patch([{ ...sent(chips), text: 'another text' }]);
      expect(screen.getByText('another text')).toBeTruthy();
      expect(screen.getAllByRole('list', { name: 'Context' })).toHaveLength(1);
      expect(within(list() as HTMLElement).getAllByRole('listitem')).toHaveLength(1);
    });

    it('shows no list where the host sent no strings of the chips', async () => {
      const base = init([sent([{ kind: 'file', label: 'a.ts' }])]);
      stop = start(api, root);
      const strings = { ...base.strings, context: undefined };
      await host({ ...base, strings });
      expect(list()).toBeNull();
      expect(screen.getByText('look at these')).toBeTruthy();
    });

    it('dims the chips of a reverted message with it', async () => {
      const base = init([sent([{ kind: 'file', label: 'a.ts' }])]);
      stop = start(api, root);
      await host({ ...base, session: { ...base.session, revert: { messageID: 'msg_u' } } });
      const article = root.querySelector('article');
      expect(article?.getAttribute('data-oc-state')).toBe('reverted');
      expect(article?.querySelector('[data-oc-id="chat.user-chips"]')).not.toBeNull();
    });
  });
});
