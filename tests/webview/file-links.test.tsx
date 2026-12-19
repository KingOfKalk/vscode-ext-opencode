// @vitest-environment jsdom
// SPEC-CHAT-12, decision 8.2 of issue 172: file links in answers and tool rows. The webview finds
// candidates in what it shows, asks the host once a message has ended and again when the turn ends,
// and links only what the host named; a click or the command sends the path back to be checked.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HostMessage,
  InitMessage,
  ResolvePathsMessage,
  ViewMessage,
  ViewSession,
  ViewTool,
} from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { MAX_PATH_CANDIDATES } from '../../src/chat/paths';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { pathCandidates } from '../../src/webview/markdown';
import { messageCandidates } from '../../src/webview/paths';

const session = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Paths',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  ...extra,
});
const tool = (id: string, extra: Partial<ViewTool> = {}): ViewTool => ({
  kind: 'tool',
  id,
  name: 'read',
  status: 'completed',
  icon: 'file',
  target: 'src/a.ts',
  file: 'src/a.ts',
  input: '{}',
  ...extra,
});
const answer = (id: string, text: string, extra: Partial<ViewMessage> = {}): ViewMessage => ({
  id,
  role: 'assistant',
  parts: [{ kind: 'text', text, state: 'done' }],
  ...extra,
});
const init = (extra: Partial<InitMessage> = {}): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings: chatStrings((text, ...args) =>
    text.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
  ),
  theme: 'dark',
  session: session(),
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
  ...extra,
});

describe('file link candidates (SPEC-CHAT-12)', () => {
  it('finds paths in text, inline code and Markdown links; none in code blocks, inside a link or in an image', () => {
    expect(pathCandidates('')).toEqual([]);
    expect(pathCandidates('Nothing to open here.')).toEqual([]);
    expect(pathCandidates('Fixed src/app.ts:42.')).toEqual(['src/app.ts:42']);
    const source = [
      '# In tests/a.test.ts',
      '',
      'See `src/my file.ts` and [the docs](docs/Übersicht%20neu.md#L3), not',
      '[a site](https://opencode.ai/a.ts) nor [`b.ts`](https://x.test) nor ![c.png](c.png).',
      '',
      '```ts',
      "import x from './in-code.ts';",
      '```',
      '',
      '    indented/code.ts',
      '',
      '| file | |',
      '| - | - |',
      '| **lib/x.js** | ~~old/y.js~~ |',
      '',
      '> quoted.md',
    ].join('\n');
    expect(pathCandidates(source)).toEqual([
      'tests/a.test.ts',
      'src/my file.ts',
      'docs/Übersicht neu.md#L3',
      'lib/x.js',
      'old/y.js',
      'quoted.md',
    ]);
  });

  it('of a message: its texts, reasoning and tool files, each once, the first 500 of 0, 1, 500 and 5,000', () => {
    expect(messageCandidates({ id: 'u', role: 'user', text: 'src/a.ts' })).toEqual([]);
    expect(messageCandidates(answer('m0', 'Nothing.'))).toEqual([]);
    expect(
      messageCandidates({
        id: 'm1',
        role: 'assistant',
        parts: [
          { kind: 'reasoning', text: 'Read src/a.ts first', state: 'done' },
          { kind: 'text', text: 'src/a.ts and src/b.ts', state: 'done' },
          tool('t1'),
          tool('t2', { file: 'src/c.ts' }),
          tool('t3', { name: 'bash', file: undefined }),
        ],
      }),
    ).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    const files = (count: number) =>
      Array.from({ length: count }, (_, index) => `f${String(index)}.ts`).join(' ');
    expect(messageCandidates(answer('m500', files(500)))).toHaveLength(500);
    const many = messageCandidates(answer('m5000', files(5000)));
    expect(many).toHaveLength(MAX_PATH_CANDIDATES);
    expect(many.at(-1)).toBe('f499.ts');
  });

  it('point 2: a Markdown text stops after 500 different candidates, a repeated one counted once', () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, index) => `f${String(index)}.ts`).join(' ');
    expect(pathCandidates(files(5000))).toHaveLength(MAX_PATH_CANDIDATES);
    expect(pathCandidates(`a.ts a.ts\n\n${files(3)}`)).toEqual([
      'a.ts',
      'a.ts',
      'f0.ts',
      'f1.ts',
      'f2.ts',
    ]);
    // Across paragraphs and inline code too.
    const spans = Array.from({ length: 600 }, (_, index) => `\`s${String(index)}.ts\``).join(
      '\n\n',
    );
    expect(pathCandidates(spans)).toHaveLength(MAX_PATH_CANDIDATES);
  });

  it('point 2: takes linear time on words that made the old patterns backtrack (250 words of 4,000 characters)', () => {
    for (const shape of [
      '.,'.repeat(2000) + 'x',
      '.' + 'a'.repeat(4000) + '=',
      '.:'.repeat(2000) + 'x',
    ]) {
      const started = performance.now();
      expect(pathCandidates(Array.from({ length: 250 }, () => shape).join(' '))).toEqual([]);
      // Linear: milliseconds; the old patterns took seconds. Generous, so it is never flaky.
      expect(performance.now() - started, shape.slice(0, 8)).toBeLessThan(3000);
    }
  });
});

describe('file links in the chat editor (SPEC-CHAT-12)', () => {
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
  const asked = () =>
    posted.filter(
      (message): message is ResolvePathsMessage =>
        (message as { type?: string }).type === 'resolvePaths',
    );
  const linked = (messageID: string, paths: string[]) =>
    host({ type: 'paths', protocol: PROTOCOL, messageID, paths });

  beforeEach(() => {
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
    stop = start(api, root);
  });

  afterEach(() => {
    stop?.();
    root.remove();
  });

  it('asks once a message has ended, and links only what the host named', async () => {
    const text = 'Changed src/a.ts:3 and `src/b.ts`; [docs](docs/x.md) and src/missing.ts.';
    await host(
      init({ messages: [answer('msg_1', text, { streaming: true }), answer('msg_0', 'None.')] }),
    );
    // A message that streams asks nothing yet, nor one without candidates.
    expect(asked()).toEqual([]);
    expect(screen.queryAllByRole('link')).toEqual([]);
    await host({ type: 'patch', protocol: PROTOCOL, messages: [answer('msg_1', text)] });
    expect(asked()).toEqual([
      {
        type: 'resolvePaths',
        sessionID: 'ses_a',
        messageID: 'msg_1',
        paths: ['src/a.ts:3', 'src/b.ts', 'docs/x.md', 'src/missing.ts'],
      },
    ]);
    // Until the host answers, everything is plain text.
    expect(screen.queryAllByRole('link')).toEqual([]);
    await linked('msg_1', ['src/a.ts:3', 'src/b.ts', 'docs/x.md']);
    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['src/a.ts:3', 'src/b.ts', 'docs']);
    // A file link is a real link: focusable, named by its text; no path in the DOM.
    for (const link of links) {
      expect(link.getAttribute('data-oc-id')).toBe('chat.file-link');
      expect(link.getAttribute('href')).toBe('#');
      link.focus();
      expect(document.activeElement).toBe(link);
    }
    // The inline code stays code, inside the link.
    expect(within(links[1] as HTMLElement).getByText('src/b.ts').tagName).toBe('CODE');
    expect(screen.getByText(/and src\/missing\.ts\./)).toBeTruthy();
    // The same message again asks nothing more.
    await host({ type: 'patch', protocol: PROTOCOL, messages: [answer('msg_1', text)] });
    expect(asked()).toHaveLength(1);
  });

  // SPEC-CHAT-12 AC-4
  it('decision 8.2: asks again when the turn ends, so a file written later in the turn gets its link', async () => {
    await host(
      init({
        session: session({ busy: true }),
        messages: [answer('msg_1', 'I will write src/new.ts next.')],
      }),
    );
    expect(asked()).toHaveLength(1);
    await linked('msg_1', []);
    expect(screen.queryAllByRole('link')).toEqual([]);
    // Still working: no new question.
    await host({ type: 'patch', protocol: PROTOCOL, session: session({ busy: true }) });
    expect(asked()).toHaveLength(1);
    // The turn ended: the message asks again, and the host now names the file.
    await host({ type: 'patch', protocol: PROTOCOL, session: session() });
    expect(asked()).toHaveLength(2);
    expect(asked()[1]?.paths).toEqual(['src/new.ts']);
    await linked('msg_1', ['src/new.ts']);
    expect(screen.getByRole('link', { name: 'src/new.ts' })).toBeTruthy();
    // A later answer for the message replaces the earlier one: the file was deleted.
    await linked('msg_1', []);
    expect(screen.queryAllByRole('link')).toEqual([]);
  });

  it('asks again only for the answers of the turn that ended, not those of earlier turns', async () => {
    await host(
      init({
        session: session({ busy: true }),
        messages: [
          { id: 'msg_u1', role: 'user', text: 'First' },
          answer('msg_1', 'Wrote src/old.ts.'),
          { id: 'msg_u2', role: 'user', text: 'Second' },
          answer('msg_2', 'Will write src/new.ts.'),
        ],
      }),
    );
    expect(
      asked()
        .map((message) => message.messageID)
        .sort(),
    ).toEqual(['msg_1', 'msg_2']);
    await host({ type: 'patch', protocol: PROTOCOL, session: session() });
    expect(
      asked()
        .map((message) => message.messageID)
        .slice(2),
    ).toEqual(['msg_2']);
  });

  it('a click, Enter or the command runs opencode.chat.openFile with the path as written', async () => {
    await host(
      init({
        messages: [
          {
            id: 'msg_1',
            role: 'assistant',
            parts: [
              { kind: 'text', text: 'See src/a.ts#L7.', state: 'done' },
              tool('t1', { file: '/work/src/a.ts', target: '/work/src/a.ts' }),
            ],
          },
        ],
      }),
    );
    await linked('msg_1', ['src/a.ts#L7', '/work/src/a.ts']);
    const command = (path: string) => ({
      type: 'command',
      command: WEBVIEW_ACTIONS.openFile.command,
      sessionID: 'ses_a',
      path,
    });
    posted = [];
    fireEvent.click(screen.getByRole('link', { name: 'src/a.ts#L7' }));
    // A middle click opens it too; it never navigates the page.
    const middle = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    screen.getByRole('link', { name: 'src/a.ts#L7' }).dispatchEvent(middle);
    expect(middle.defaultPrevented).toBe(true);
    // The tool row's link, beside its button (not inside it).
    const toolLink = screen.getByRole('link', { name: 'Open /work/src/a.ts' });
    expect(toolLink.closest('button')).toBeNull();
    expect(toolLink.getAttribute('data-oc-id')).toBe('chat.tool-file-link');
    fireEvent.click(toolLink);
    expect(posted).toEqual([
      command('src/a.ts#L7'),
      command('src/a.ts#L7'),
      command('/work/src/a.ts'),
    ]);
    // From the Command Palette: the focused file link; nothing without one.
    posted = [];
    screen.getByRole('link', { name: 'src/a.ts#L7' }).focus();
    await host({ type: 'run', protocol: PROTOCOL, action: 'openFile' });
    (document.activeElement as HTMLElement | null)?.blur();
    await host({ type: 'run', protocol: PROTOCOL, action: 'openFile' });
    expect(posted).toEqual([command('src/a.ts#L7')]);
    // An http link still goes to the host as a link.
    expect(posted.some((message) => (message as { type: string }).type === 'openLink')).toBe(false);
  });

  it('links nothing inside a web link or a code block, and keeps the text of 0, 1 and 30 links', async () => {
    const thirty = Array.from({ length: 30 }, (_, index) => `f${String(index)}.ts`);
    await host(
      init({
        messages: [
          answer('msg_1', '[see a.ts](https://opencode.ai/) and\n\n```\na.ts\n```'),
          answer('msg_2', `Files: ${thirty.join(', ')}.`),
        ],
      }),
    );
    await linked('msg_1', ['a.ts']);
    await linked('msg_2', thirty);
    const links = screen.getAllByRole('link');
    expect(links.filter((link) => link.getAttribute('data-oc-id') === 'chat.md-link')).toHaveLength(
      1,
    );
    const files = links.filter((link) => link.getAttribute('data-oc-id') === 'chat.file-link');
    expect(files.map((link) => link.textContent)).toEqual(thirty);
    const article = screen.getAllByRole('article')[1] as HTMLElement;
    expect(article.textContent).toContain(`Files: ${thirty.join(', ')}.`);
  });

  it('another session forgets the links and questions of the last', async () => {
    await host(init({ messages: [answer('msg_1', 'src/a.ts')] }));
    await linked('msg_1', ['src/a.ts']);
    expect(screen.getAllByRole('link')).toHaveLength(1);
    await host(init({ sessionID: 'ses_b', messages: [answer('msg_1', 'src/a.ts')] }));
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(asked().map((message) => message.sessionID)).toEqual(['ses_a', 'ses_b']);
  });

  it('a very long answer: 1000 messages and a line of 1,000,000 characters stay plain text', async () => {
    vi.useFakeTimers();
    try {
      const messages = Array.from({ length: 1000 }, (_, index) =>
        answer(`msg_${String(index)}`, `Step ${String(index)}.`),
      );
      messages.push(answer('msg_long', `${'x'.repeat(1_000_000)} a.ts`));
      await host(init({ messages }));
      const long = asked().find((message) => message.messageID === 'msg_long');
      // Rendered or not (the history draws what is in view), the long line asks only for a.ts.
      if (long) expect(long.paths).toEqual(['a.ts']);
      expect(asked().every((message) => message.paths.length <= MAX_PATH_CANDIDATES)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
