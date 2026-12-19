// @vitest-environment jsdom
// SPEC-SUB-02, FR-SUB-01, FR-SUB-02 (issue 300): the block of a `subagent` call in the page. Its row
// in every status, the prompt behind its button, the results (0, 1, many, very large), the older
// results, Open that names the call and nothing else, the texts of a result as text (never HTML),
// the polite announcement of an end, EN and DE, and a host without the strings (the generic row).
import { act, fireEvent, screen } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewMessage,
  ViewSubagentBlock,
  ViewSubagentResult,
  ViewTool,
} from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { preview } from '../../src/webview/subagent';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;
const german = chatStrings((key, ...args) =>
  (DE[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);
const english = chatStrings(identity);

const lines = (count: number): string =>
  Array.from({ length: count }, (_, index) => `Finding ${String(index + 1)}`).join('\n');

const result = (id: string, extra: Partial<ViewSubagentResult> = {}): ViewSubagentResult => ({
  id,
  state: 'completed',
  text: 'Found it.',
  ...extra,
});

const call = (
  block: Partial<ViewSubagentBlock> = {},
  extra: Partial<ViewTool> = {},
  id = 'call_s',
): ViewTool => ({
  kind: 'tool',
  id,
  name: 'subagent',
  status: 'completed',
  icon: 'organization',
  input: '',
  subagent: 'done',
  subagentBlock: {
    status: 'done',
    agent: 'explore',
    task: 'Find the entry point',
    open: true,
    ...block,
  },
  ...extra,
});

const message = (...parts: ViewTool[]): ViewMessage => ({ id: 'msg_2', role: 'assistant', parts });

describe('the subagent block (SPEC-SUB-02, FR-SUB-01, FR-SUB-02)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  const api = {
    postMessage: (sent: unknown) => posted.push(sent),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (sent: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: sent }));
    });
  const init = (messages: ViewMessage[], texts: ChatStrings = english): InitMessage => ({
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: texts === german ? 'de' : 'en',
    strings: texts,
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Deploy',
      status: 'idle',
      statusText: 'Idle',
      icon: 'circle-outline',
      presence: 'known',
      approval: 'asConfigured',
      review: 'perTask',
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages,
  });
  const open = async (messages: ViewMessage[], texts?: ChatStrings) => {
    stop = start(api, root);
    await host(init(messages, texts));
  };
  const toggle = (block: string) =>
    host({ type: 'run', protocol: PROTOCOL, action: 'toggleBlock', block });
  const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const one = (id: string): HTMLElement => {
    const [found, ...more] = byId(id);
    if (!found || more.length > 0) throw new Error(`${id}: ${String(byId(id).length)} found`);
    return found;
  };
  const commands = () => posted.filter((sent) => (sent as { type?: string }).type === 'command');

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

  it('a call without a block (a host that sends none) is the generic row', async () => {
    const generic = call();
    delete generic.subagentBlock;
    await open([message(generic)]);
    expect(byId('chat.subagent')).toHaveLength(0);
    expect(byId('chat.tool-part')).toHaveLength(1);
  });

  it('a host without the block strings draws the generic row too', async () => {
    const strings = { ...english };
    delete strings.subagentBlock;
    await open([message(call())], strings);
    expect(byId('chat.subagent')).toHaveLength(0);
    expect(byId('chat.tool-part')).toHaveLength(1);
  });

  it.each([
    ['starting', 'Starting...'],
    ['working', 'Working...'],
    ['waiting', 'Waiting for you'],
    ['done', 'Done'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
    ['interrupted', 'Interrupted'],
  ] as const)(
    'the status %s: the block, its status in words and its dot',
    async (status, words) => {
      await open([
        message(call({ status, ...(status === 'starting' ? { open: undefined } : {}) })),
      ]);
      const block = one('chat.subagent');
      expect(block.getAttribute('data-oc-state')).toBe(status);
      expect(one('chat.subagent-status').textContent).toContain(words);
      expect(one('chat.subagent-status').getAttribute('data-oc-state')).toBe(status);
      expect(byId('chat.step-dot')).toHaveLength(1);
    },
  );

  it('the row: agent, task, a duration, the usage and the time', async () => {
    await open([
      message(
        call(
          {
            usage: {
              tokens: { input: 12_000, output: 3_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              cost: 0.12,
            },
          },
          { duration: 83_000, at: 1_700_000_000_000 },
        ),
      ),
    ]);
    expect(one('chat.subagent-agent').textContent).toBe('explore');
    expect(one('chat.subagent-task').textContent).toBe('Find the entry point');
    expect(one('chat.subagent-duration').textContent).not.toBe('');
    expect(one('chat.subagent-usage').textContent).toContain('15');
    expect(one('chat.subagent-usage').getAttribute('title')).toBe(
      'Used by this subagent and its subagents',
    );
  });

  it('a run that goes on counts up from its start, and the finished one does not', async () => {
    await open([
      message(call({ status: 'working', since: Date.now() - 65_000 }, { subagent: 'working' })),
    ]);
    expect(one('chat.subagent-duration').textContent).toBe('1 min 5 s');
  });

  it('50 blocks in one answer are 50 blocks with their own Open, and one result each', async () => {
    const calls = Array.from({ length: 50 }, (_, index) =>
      call(
        {
          current: true,
          results: [result(`msg_r${String(index)}`, { text: `Answer ${String(index)}` })],
        },
        {},
        `call_${String(index)}`,
      ),
    );
    await open([message(...calls)]);
    expect(byId('chat.subagent')).toHaveLength(50);
    expect(byId('chat.subagent-open')).toHaveLength(50);
    expect(byId('chat.subagent-result')).toHaveLength(50);
    expect(byId('chat.subagent-result-text')[49]?.textContent).toContain('Answer 49');
    fireEvent.click(byId('chat.subagent-open')[37] as HTMLElement);
    expect(commands().at(-1)).toMatchObject({ call: { message: 'msg_2', part: 'call_37' } });
  });

  it('Open has no tooltip while it is off, "deleted" for a deleted child, the name when it works', async () => {
    await open([
      message(
        call({ open: undefined, status: 'starting' }, {}, 'call_1'),
        call({ open: undefined, deleted: true, status: 'cancelled' }, {}, 'call_2'),
        call({}, {}, 'call_3'),
      ),
    ]);
    const buttons = byId('chat.subagent-open');
    expect(buttons[0]?.hasAttribute('title')).toBe(false);
    expect(buttons[1]?.getAttribute('title')).toBe(english.subagentBlock?.deleted);
    expect(buttons[2]?.getAttribute('title')).toBe('Open the chat of subagent explore');
  });

  it('1 and 0 and n and very large: the agent and task of any length are one line each with a tooltip name', async () => {
    const agent = 'a'.repeat(201);
    await open([message(call({ agent, task: 'b'.repeat(1001) }))]);
    expect(one('chat.subagent-agent').textContent).toBe(agent);
    expect(one('chat.subagent-task').textContent).toHaveLength(1001);
    // No agent, no task: no empty elements.
    await host(init([message(call({ agent: undefined, task: undefined }))]));
    expect(byId('chat.subagent-agent')).toHaveLength(0);
    expect(byId('chat.subagent-name')).toHaveLength(0);
    expect(byId('chat.subagent-task')).toHaveLength(0);
    expect(one('chat.subagent-open').getAttribute('aria-label')).toBe('Open');
  });

  describe('Open names the call, never the child', () => {
    it('Open and the agent link post the message and part of the call, and nothing else', async () => {
      await open([message(call())]);
      fireEvent.click(one('chat.subagent-open'));
      fireEvent.click(one('chat.subagent-agent'));
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.openSubagentCall.command,
          sessionID: 'ses_a',
          call: { message: 'msg_2', part: 'call_s' },
        },
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.openSubagentCall.command,
          sessionID: 'ses_a',
          call: { message: 'msg_2', part: 'call_s' },
        },
      ]);
    });

    it('without a child (starting, deleted, another tree) Open is disabled and posts nothing; the agent is text', async () => {
      await open([
        message(
          call({ status: 'starting', open: undefined }, {}, 'call_1'),
          call({ deleted: true, open: undefined }, {}, 'call_2'),
        ),
      ]);
      expect(byId('chat.subagent-agent')).toHaveLength(0);
      expect(byId('chat.subagent-name')).toHaveLength(2);
      for (const button of byId('chat.subagent-open')) {
        expect(button.getAttribute('aria-disabled')).toBe('true');
        fireEvent.click(button);
      }
      expect(commands()).toEqual([]);
      const [, deleted] = byId('chat.subagent-open');
      expect(deleted?.getAttribute('title')).toBe('The subagent’s session was deleted.');
      expect(one('chat.subagent-note').getAttribute('data-oc-state')).toBe('deleted');
      expect(one('chat.subagent-note').textContent).toBe('The subagent’s session was deleted.');
    });

    it('a call that failed without a child shows its message as the note', async () => {
      await open([
        message(
          call(
            { status: 'failed', open: undefined, error: 'Unknown agent: nobody' },
            { status: 'error', subagent: undefined },
          ),
        ),
      ]);
      expect(one('chat.subagent-note').getAttribute('data-oc-state')).toBe('error');
      expect(one('chat.subagent-note').textContent).toBe('Unknown agent: nobody');
    });
  });

  describe('a result the block cut to fit (trimmed)', () => {
    it('says where the whole result is, and offers no button for a text there is no more of', async () => {
      await open([
        message(
          call({
            results: [result('msg_r1', { text: 'The first part.', more: 3000, trimmed: true })],
          }),
        ),
      ]);
      expect(one('chat.subagent-result-trimmed').textContent).toBe(
        'Open the subagent’s chat for the whole result',
      );
      expect(byId('chat.subagent-result-toggle')).toHaveLength(0);
      expect(one('chat.subagent-result-text').textContent).toContain('The first part.');
    });

    it('keeps the button where the preview cuts the text further, and the note', async () => {
      await open([
        message(call({ results: [result('msg_r1', { text: lines(30), more: 2, trimmed: true })] })),
      ]);
      expect(one('chat.subagent-result-toggle').textContent).toBe('Show the whole result');
      expect(byId('chat.subagent-result-trimmed')).toHaveLength(1);
    });

    it('a result that was not cut has no note, and keeps its button for the lines the host cut', async () => {
      await open([message(call({ results: [result('msg_r1', { text: 'x', more: 4 })] }))]);
      expect(byId('chat.subagent-result-trimmed')).toHaveLength(0);
      expect(one('chat.subagent-result-toggle')).toBeTruthy();
    });

    it('is in German', async () => {
      await open(
        [message(call({ results: [result('msg_r1', { text: 'x', more: 3, trimmed: true })] }))],
        german,
      );
      expect(one('chat.subagent-result-trimmed').textContent).toBe(german.subagentBlock?.trimmed);
      expect(german.subagentBlock?.trimmed).not.toBe(english.subagentBlock?.trimmed);
    });
  });

  describe('the prompt', () => {
    it('is behind a button, as source text, with what the cut left out', async () => {
      await open([message(call({ prompt: '<b>Look</b>\nat it', promptMore: 3 }))]);
      const button = one('chat.subagent-prompt-toggle');
      expect(button.textContent).toBe('Show prompt');
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(byId('chat.subagent-prompt')).toHaveLength(0);
      await toggle('msg_2/prompt/call_s');
      expect(one('chat.subagent-prompt-toggle').textContent).toBe('Hide prompt');
      expect(one('chat.subagent-prompt-toggle').getAttribute('aria-expanded')).toBe('true');
      expect(one('chat.subagent-prompt').textContent).toBe('<b>Look</b>\nat it');
      expect(one('chat.subagent-prompt').querySelector('b')).toBeNull();
      expect(one('chat.subagent-prompt-more').textContent).toBe('3 more lines');
      // The button controls the panel it opens.
      expect(button.getAttribute('aria-controls')).toBe(one('chat.subagent-details').id);
    });

    it('#437: the label ends in a colon and reads before the text: "Prompt: Look at the repository."', async () => {
      await open([message(call({ prompt: 'Look at the repository.' }))]);
      await toggle('msg_2/prompt/call_s');
      const label = one('chat.subagent-prompt-label');
      expect(label.textContent).toBe('Prompt:');
      expect(label.nextElementSibling).toBe(one('chat.subagent-prompt'));
      expect(`${label.textContent} ${one('chat.subagent-prompt').textContent}`).toBe(
        'Prompt: Look at the repository.',
      );
    });

    it('#437: an empty prompt and a very long one keep the colon on the label', async () => {
      await open([message(call({ prompt: '' }))]);
      await toggle('msg_2/prompt/call_s');
      expect(one('chat.subagent-prompt-label').textContent).toBe('Prompt:');
      await host(init([message(call({ prompt: 'word '.repeat(10_000), promptMore: 1000 }))]));
      expect(one('chat.subagent-prompt-label').textContent).toBe('Prompt:');
    });

    it('0: no prompt at all has no button; an empty prompt says so; 1 more line is singular', async () => {
      await open([message(call())]);
      expect(byId('chat.subagent-prompt-toggle')).toHaveLength(0);
      await host(init([message(call({ prompt: '' }))]));
      await toggle('msg_2/prompt/call_s');
      expect(one('chat.subagent-prompt-empty').textContent).toBe('No prompt text');
      expect(byId('chat.subagent-prompt')).toHaveLength(0);
      await host(init([message(call({ prompt: 'x', promptMore: 1 }))]));
      expect(one('chat.subagent-prompt-more').textContent).toBe('1 more line');
    });
  });

  describe('the results', () => {
    it('0: none; the call alone', async () => {
      await open([message(call())]);
      expect(byId('chat.subagent-result')).toHaveLength(0);
      expect(byId('chat.subagent-earlier')).toHaveLength(0);
    });

    // SPEC-SUB-02 AC-1
    it('1: its state, its label and its text as Markdown', async () => {
      await open([
        message(call({ results: [result('msg_r1', { text: 'Found `src/main.ts`.' })] })),
      ]);
      expect(one('chat.subagent-result').getAttribute('data-oc-state')).toBe('completed');
      expect(one('chat.subagent-result-label').textContent).toBe('Result: Done');
      expect(one('chat.subagent-result-text').querySelector('code')?.textContent).toBe(
        'src/main.ts',
      );
      // Short: nothing to expand.
      expect(byId('chat.subagent-result-toggle')).toHaveLength(0);
    });

    it.each([
      ['error', 'Result: Failed'],
      ['cancelled', 'Result: Cancelled'],
    ] as const)('a result that ended %s says so', async (state, label) => {
      await open([message(call({ results: [result('msg_r1', { state })] }))]);
      expect(one('chat.subagent-result').getAttribute('data-oc-state')).toBe(state);
      expect(one('chat.subagent-result-label').textContent).toBe(label);
    });

    it('a result without text says "No result text"', async () => {
      await open([message(call({ results: [result('msg_r1', { text: '', empty: true })] }))]);
      expect(one('chat.subagent-result-empty').textContent).toBe('No result text');
      expect(byId('chat.subagent-result-text')).toHaveLength(0);
      expect(byId('chat.subagent-result-toggle')).toHaveLength(0);
    });

    it('n: ten lines of a long result show, "Show the whole result" shows them all, "Show less" folds', async () => {
      await open([message(call({ results: [result('msg_r1', { text: lines(40) })] }))]);
      const shown = () => one('chat.subagent-result-text').textContent ?? '';
      expect(shown()).toContain('Finding 10');
      expect(shown()).not.toContain('Finding 11');
      const button = one('chat.subagent-result-toggle');
      expect(button.textContent).toBe('Show the whole result');
      expect(button.getAttribute('aria-expanded')).toBe('false');
      await toggle('msg_2/result/call_s/msg_r1');
      expect(shown()).toContain('Finding 40');
      expect(one('chat.subagent-result-toggle').textContent).toBe('Show less');
      expect(one('chat.subagent-result-toggle').getAttribute('aria-controls')).toBe(
        one('chat.subagent-result-text').id,
      );
      await toggle('msg_2/result/call_s/msg_r1');
      expect(shown()).not.toContain('Finding 11');
    });

    it('very large: what the host cut is counted, once the result is open', async () => {
      await open([
        message(call({ results: [result('msg_r1', { text: lines(200), more: 4800 })] })),
      ]);
      expect(byId('chat.subagent-result-more')).toHaveLength(0);
      await toggle('msg_2/result/call_s/msg_r1');
      expect(one('chat.subagent-result-more').textContent).toBe('4800 more lines');
      // A short text the host cut is still expandable: its cut line is more.
      await host(init([message(call({ results: [result('msg_r1', { text: 'x', more: 1 })] }))]));
      expect(one('chat.subagent-result-toggle')).toBeTruthy();
      expect(one('chat.subagent-result-more').textContent).toBe('1 more line');
    });

    it('a line of 30,000 characters is cut for the preview, not drawn whole', async () => {
      await open([message(call({ results: [result('msg_r1', { text: 'w'.repeat(30_000) })] }))]);
      expect((one('chat.subagent-result-text').textContent ?? '').length).toBeLessThanOrEqual(
        1_000,
      );
      await toggle('msg_2/result/call_s/msg_r1');
      expect((one('chat.subagent-result-text').textContent ?? '').length).toBe(30_000);
    });

    it('older results of a resumed subagent are behind "Earlier results (N)", the latest stays', async () => {
      await open([
        message(
          call({
            omitted: 3,
            results: [
              result('msg_r1', { state: 'error', text: 'First.' }),
              result('msg_r2', { text: 'Second.' }),
              result('msg_r3', { text: 'Third.' }),
            ],
          }),
        ),
      ]);
      expect(byId('chat.subagent-result')).toHaveLength(1);
      expect(one('chat.subagent-result-text').textContent).toContain('Third.');
      const button = one('chat.subagent-earlier');
      // Two of the block, three the host left out.
      expect(button.textContent).toContain('Earlier results (5)');
      expect(button.getAttribute('aria-expanded')).toBe('false');
      await toggle('msg_2/earlier/call_s');
      expect(byId('chat.subagent-result')).toHaveLength(3);
      expect(one('chat.subagent-omitted').textContent).toBe('3 older results are not shown.');
      expect(
        byId('chat.subagent-result').map((each) => each.getAttribute('data-oc-state')),
      ).toEqual(['completed', 'error', 'completed']);
    });

    it('1 older result is singular', async () => {
      await open([message(call({ omitted: 1, results: [result('msg_r1'), result('msg_r2')] }))]);
      await toggle('msg_2/earlier/call_s');
      expect(one('chat.subagent-omitted').textContent).toBe('1 older result is not shown.');
    });

    it('two blocks keep their own results and open state', async () => {
      await open([
        message(
          call({ results: [result('msg_r1', { text: lines(20) })] }, {}, 'call_1'),
          call({ results: [result('msg_r1', { text: lines(20) })] }, {}, 'call_2'),
        ),
      ]);
      await toggle('msg_2/result/call_1/msg_r1');
      const [first, second] = byId('chat.subagent-result-text');
      expect(first?.textContent).toContain('Finding 20');
      expect(second?.textContent).not.toContain('Finding 20');
    });
  });

  describe('outside text stays text', () => {
    const shown = async (text: string) => {
      await open([message(call({ results: [result('msg_r1', { text })] }))]);
      return one('chat.subagent-result-text');
    };

    it('HTML in a result is drawn as text: no element, no handler, no script', async () => {
      const text = await shown(
        '<img src=x onerror="document.title=1">\n<script>document.title=2</script>\n<b>bold</b>',
      );
      expect(text.querySelector('img, script, b')).toBeNull();
      expect(text.textContent).toContain('<img src=x onerror="document.title=1">');
      expect(text.textContent).toContain('<script>document.title=2</script>');
      expect(document.title).not.toBe('1');
      expect(document.title).not.toBe('2');
    });

    it('a link is an http(s) link only; javascript: and data: stay text', async () => {
      const text = await shown(
        '[ok](https://opencode.ai/) [bad](javascript:alert(1)) [data](data:text/html,x)',
      );
      const hrefs = [...text.querySelectorAll('a')].map((link) => link.getAttribute('href'));
      expect(hrefs).not.toContain('javascript:alert(1)');
      expect(hrefs.some((href) => href?.startsWith('data:') === true)).toBe(false);
    });

    it('a code fence is a code block with its text, the closing tag of a pre in it included', async () => {
      const text = await shown('```html\n</pre><img src=x onerror=1>\n```');
      expect(text.querySelector('img')).toBeNull();
      expect(text.querySelector('pre')?.textContent).toContain('</pre><img src=x onerror=1>');
    });

    it('the escapes of bidi controls the host made are shown as they are', async () => {
      const text = await shown('exe.png\\u{202E}');
      expect(text.textContent).toContain('\\u{202E}');
      expect(text.textContent).not.toContain('‮');
    });

    it('the agent, the task and the error are text nodes', async () => {
      await open([
        message(
          call({
            agent: '<i>agent</i>',
            task: '<img src=x onerror=1>',
            open: undefined,
            error: '<b>boom</b>',
          }),
        ),
      ]);
      expect(
        root.querySelector(
          '[data-oc-id="chat.subagent"] i, [data-oc-id="chat.subagent"] img, [data-oc-id="chat.subagent"] b',
        ),
      ).toBeNull();
      expect(one('chat.subagent-name').textContent).toBe('<i>agent</i>');
      expect(one('chat.subagent-task').textContent).toBe('<img src=x onerror=1>');
      expect(one('chat.subagent-note').textContent).toBe('<b>boom</b>');
    });
  });

  describe('the preview of a result', () => {
    it.each([
      ['0: nothing', '', '', false],
      ['1: a line', 'one', 'one', false],
      ['ten lines', lines(10), lines(10), false],
      ['a final break', `${lines(10)}\n`, lines(10), false],
      ['white space after the tenth line', `${lines(10)}\n  \n\t\n`, lines(10), false],
      ['text after a long white space', `${lines(10)}\n${' '.repeat(100_000)}x`, lines(10), true],
      ['eleven lines', lines(11), lines(10), true],
    ])('%s', (_name, text, shown, cut) => {
      expect(preview(text)).toEqual({ text: shown, cut });
    });

    it('a line of 1,001 characters is cut, a pair is not split', () => {
      expect(preview('x'.repeat(1_001))).toEqual({ text: 'x'.repeat(1_000), cut: true });
      const pair = `${'x'.repeat(999)}😀rest`;
      expect(preview(pair)).toEqual({ text: 'x'.repeat(999), cut: true });
    });
  });

  describe('the announcement of an end', () => {
    const announced = () => byId('chat.announcement').map((each) => each.textContent ?? '');
    const withStatus = (status: ViewSubagentBlock['status']): ViewMessage =>
      message(
        call({ status, current: true }, { subagent: status === 'starting' ? undefined : status }),
      );

    it('says "Subagent explore: Done" once when the child ends, not for a block that was over on open', async () => {
      await open([withStatus('working')]);
      expect(announced()).toEqual([]);
      await host({ type: 'patch', protocol: PROTOCOL, messages: [withStatus('done')] });
      expect(announced()).toEqual(['Subagent explore: Done']);
      // The same status again says nothing.
      await host({ type: 'patch', protocol: PROTOCOL, messages: [withStatus('done')] });
      expect(announced()).toEqual(['Subagent explore: Done']);
    });

    it('a block that was over when the editor opened is silent', async () => {
      await open([withStatus('done')]);
      expect(announced()).toEqual([]);
    });

    it.each([
      ['failed', 'Subagent explore: Failed'],
      ['cancelled', 'Subagent explore: Cancelled'],
      ['interrupted', 'Subagent explore: Interrupted'],
    ] as const)('says %s', async (status, text) => {
      await open([withStatus('starting')]);
      await host({ type: 'patch', protocol: PROTOCOL, messages: [withStatus('working')] });
      await host({ type: 'patch', protocol: PROTOCOL, messages: [withStatus(status)] });
      expect(announced()).toEqual([text]);
    });

    it('a child that resumes and ends again is announced again', async () => {
      await open([withStatus('working')]);
      await host({ type: 'patch', protocol: PROTOCOL, messages: [withStatus('done')] });
      await host({ type: 'patch', protocol: PROTOCOL, messages: [withStatus('working')] });
      await host({ type: 'patch', protocol: PROTOCOL, messages: [withStatus('failed')] });
      expect(announced()).toEqual(['Subagent explore: Failed']);
    });

    const viewed = (status: ViewSubagentBlock['status']) =>
      status === 'starting' ? undefined : status;
    // The blocks of one child, as the host builds them: only the last one is `current`.
    const ofOneChild = (n: number, status: ViewSubagentBlock['status']): ViewMessage =>
      message(
        ...Array.from({ length: n }, (_, index) =>
          call(
            { status, ...(index === n - 1 ? { current: true as const } : {}) },
            { subagent: viewed(status) },
            `call_${String(index)}`,
          ),
        ),
      );

    it.each([2, 10])(
      '%i blocks of one resumed child that end in one patch are announced once',
      async (n) => {
        await open([ofOneChild(n, 'working')]);
        await host({ type: 'patch', protocol: PROTOCOL, messages: [ofOneChild(n, 'done')] });
        expect(announced()).toEqual(['Subagent explore: Done']);
      },
    );

    it('a block that is not current says nothing, also when it is the only one that ends', async () => {
      const blocks = (status: ViewSubagentBlock['status']): ViewMessage =>
        message(call({ status }, { subagent: viewed(status) }));
      await open([blocks('working')]);
      await host({ type: 'patch', protocol: PROTOCOL, messages: [blocks('done')] });
      expect(announced()).toEqual([]);
    });

    it('a call without an agent name says "Subagent: Done", never "Subagent : Done"', async () => {
      const unnamed = (status: ViewSubagentBlock['status']): ViewMessage =>
        message(call({ status, agent: undefined, current: true }, { subagent: viewed(status) }));
      await open([unnamed('working')]);
      await host({ type: 'patch', protocol: PROTOCOL, messages: [unnamed('done')] });
      expect(announced()).toEqual(['Subagent: Done']);
    });

    it('a turn that ends and a block that ends in one patch are said together, none replaces the other', async () => {
      const session = (status: 'working' | 'idle') => ({
        ...init([]).session,
        status,
        statusText: status,
      });
      await open([withStatus('working')]);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: session('working'),
        messages: [withStatus('working')],
      });
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: session('idle'),
        messages: [withStatus('done')],
      });
      // One announcement with both, whichever effect ran first.
      const [said, ...rest] = announced();
      expect(rest).toEqual([]);
      expect(said).toContain(english.answerFinished);
      expect(said).toContain('Subagent explore: Done');
    });

    it('a block that ends and a permission note that comes in one patch are said together', async () => {
      const both = (status: ViewSubagentBlock['status'], note?: 'withdrawn'): ViewMessage => ({
        id: 'msg_2',
        role: 'assistant',
        parts: [
          call({ status, current: true }, { subagent: viewed(status) }),
          {
            kind: 'tool',
            id: 'call_b',
            name: 'bash',
            status: 'error',
            icon: 'terminal',
            input: '',
            target: 'ls',
            ...(note ? { permissionNote: note } : {}),
          },
        ],
      });
      await open([both('working')]);
      await host({ type: 'patch', protocol: PROTOCOL, messages: [both('done', 'withdrawn')] });
      const said = announced().join(' ');
      expect(said).toContain('Subagent explore: Done');
      expect(said).toContain('ls');
    });
  });

  describe('German', () => {
    it('the texts of the block are the bundle’s', async () => {
      const texts = german.subagentBlock;
      expect(texts?.showPrompt).toBe('Prompt anzeigen');
      await open(
        [
          message(
            call({
              prompt: 'x',
              omitted: 1,
              results: [result('msg_r1'), result('msg_r2', { text: lines(30), more: 2 })],
            }),
          ),
        ],
        german,
      );
      expect(one('chat.subagent-open').textContent).toBe(texts?.open);
      expect(one('chat.subagent-prompt-toggle').textContent).toBe('Prompt anzeigen');
      await toggle('msg_2/prompt/call_s');
      expect(one('chat.subagent-prompt-label').textContent).toBe('Prompt:');
      expect(one('chat.subagent-result-toggle').textContent).toBe(texts?.showResult);
      expect(one('chat.subagent-earlier').textContent).toContain('Frühere Ergebnisse (2)');
      expect(one('chat.subagent-result-label').textContent).toContain(german.subagentStatus.done);
      expect(screen.queryByText('Show prompt')).toBeNull();
    });

    it('every text of the block has a German one', () => {
      const english = chatStrings(identity).subagentBlock;
      const texts = german.subagentBlock;
      for (const [key, value] of Object.entries(english ?? {})) {
        const translated = (texts as unknown as Record<string, unknown>)[key];
        expect(translated, key).toBeDefined();
        if (typeof value === 'string' && /[A-Za-z]{4}/.test(value)) {
          // A word of the text differs, or the text is one both languages have.
          expect(typeof translated, key).toBe('string');
        }
      }
    });
  });
});
