// @vitest-environment jsdom
// SPEC-CHAT-03, SPEC-CHAT-04 (issue #109): the space between the steps of an answer. One line
// between a text, Thinking, a note or the error block and its neighbour, 8 px between two tool
// calls in a row, 8 px for a paragraph inside a step (markdown.css, not touched here), and a new
// turn starts 24 px below. The computed margins and paddings come from the real `message.css`
// with the real `MessageView`: jsdom cannot read native nesting, so the sheet is flattened first
// (esbuild, in a child process: it does not run inside jsdom) and the tokens of `tokens.css` are
// filled in, as jsdom does not resolve `var()` in a shorthand. A browser lays out nothing here:
// the line is a fixed 20 px for this test, the tokens file is checked for `1lh` on its own, and
// the E2E test measures the real distances.
import { cleanup, render } from '@testing-library/preact';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ViewMessage, ViewPart, ViewTool } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { MessageView, type PartsContext } from '../../src/webview/parts';

const STYLES = join(import.meta.dirname, '..', '..', 'src', 'webview', 'styles');
/** What `1lh` is in this test. */
const LINE = '20px';

const CONTEXT: PartsContext = {
  strings: chatStrings((key, ...args) =>
    key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
  ),
  language: 'en',
  markdown: {
    task: 'Task',
    plainText: 'Text',
    copy: 'Copy',
    copied: 'Copied',
    copyCode: () => undefined,
  },
  expanded: new Map(),
  showAll: new Set(),
  busy: false,
  treeBusy: false,
  retrying: false,
  command: () => undefined,
};

/** The text of `tokens.css`. */
const tokensSource = (): string => readFileSync(join(STYLES, 'tokens.css'), 'utf8');

/** The tokens of `tokens.css` that hold a plain value or another token, by name. */
function tokens(): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of tokensSource().matchAll(/(--oc-[\w-]+):\s*([^;]+);/g)) {
    found.set(match[1] ?? '', (match[2] ?? '').trim());
  }
  return found;
}

/** A value with its tokens resolved, `1lh` as `LINE`. */
function resolve(value: string, known: Map<string, string>): string {
  const pattern = /var\((--oc-[\w-]+)\)/g;
  let result = value;
  for (let round = 0; round < 5 && pattern.test(result); round += 1) {
    result = result.replace(pattern, (whole, name: string) => known.get(name) ?? whole);
  }
  return result.replace(/\b1lh\b/g, LINE);
}

/** `message.css` without nesting and without the tokens. */
function flatSheet(): string {
  const flat = execFileSync(
    process.execPath,
    [
      '-e',
      "const { transformSync } = require('esbuild'); process.stdout.write(transformSync(require('node:fs').readFileSync(process.argv[1], 'utf8'), { loader: 'css', target: 'chrome100' }).code)",
      join(STYLES, 'message.css'),
    ],
    { encoding: 'utf8' },
  );
  const known = tokens();
  return flat.replace(/var\((--oc-[\w-]+)\)/g, (whole, name: string) =>
    resolve(known.get(name) ?? whole, known),
  );
}

let style: HTMLStyleElement;
beforeAll(() => {
  style = document.createElement('style');
  style.textContent = flatSheet();
  document.head.append(style);
});
afterAll(() => {
  style.remove();
});
afterEach(cleanup);

const text = (value = 'Some text.'): ViewPart => ({ kind: 'text', text: value, state: 'done' });
const reasoning = (): ViewPart => ({
  kind: 'reasoning',
  text: 'Weighing options',
  state: 'done',
});
const tool = (id: string): ViewTool => ({
  kind: 'tool',
  id,
  name: 'read',
  status: 'completed',
  icon: 'file',
  target: 'src/a.ts',
  input: '{}',
});
const subagent = (id: string): ViewTool => ({ ...tool(id), name: 'subagent', subagent: 'done' });
const unknown = (): ViewPart => ({ kind: 'unknown', type: 'future', json: '{}' });
const assistant = (
  id: string,
  parts: ViewPart[],
  extra: Partial<ViewMessage> = {},
): ViewMessage => ({ id, role: 'assistant', parts, ...extra });
const user = (id: string): ViewMessage => ({ id, role: 'user', text: 'Hi' });

/** The messages of a history, as the page renders them, one after the other. */
function history(...messages: ViewMessage[]): HTMLElement {
  const { container } = render(
    <div>
      {messages.map((message, index) => (
        <MessageView
          key={message.id}
          message={message}
          next={messages[index + 1]}
          context={CONTEXT}
        />
      ))}
    </div>,
  );
  return container as HTMLElement;
}

/** The steps of an article: the parts, the notes and the error block, in order. */
const steps = (article: Element): HTMLElement[] =>
  [...article.querySelectorAll<HTMLElement>(':scope > .oc-step')].filter((step) => !step.hidden);
const articles = (root: HTMLElement): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>('article'),
];
const top = (element: Element): string => getComputedStyle(element).marginTop;
const bottom = (element: Element): string => getComputedStyle(element).paddingBottom;
/** The space above each step after the first of a message. */
const gaps = (article: Element): string[] => steps(article).slice(1).map(top);

const TOOL_GAP = '8px';
const LINE_GAP = LINE;
const TAIL = '8px';

describe('the tokens', () => {
  it('SPEC-CHAT-17: a step is one line apart, a tool call 8 px, with no px value in the rules', () => {
    const known = tokens();
    expect(known.get('--oc-step-gap')).toBe('1lh');
    expect(known.get('--oc-tool-gap')).toBe('var(--oc-space-2)');
    expect(known.get('--oc-space-2')).toBe('8px');
    expect(known.get('--oc-space-6')).toBe('24px');
    const rules = readFileSync(join(STYLES, 'message.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    expect(rules.match(/\b\d+px/g)?.filter((px) => px !== '1px') ?? []).toEqual([]);
  });
});

describe('the space between the steps of an answer (issue #109)', () => {
  it('0, 1: an answer without a step, and one with a single step, has no space above its first step', () => {
    const [none, one] = articles(history(assistant('a0', []), assistant('a1', [text()])));
    expect(steps(none as HTMLElement)).toHaveLength(0);
    expect(gaps(one as HTMLElement)).toEqual([]);
    expect(top(steps(one as HTMLElement)[0] as HTMLElement)).toBe('0px');
    expect(bottom(one as HTMLElement)).toBe(TAIL);
  });

  it('text after text: one line', () => {
    const [article] = articles(history(assistant('a', [text('One'), text('Two')])));
    expect(gaps(article as HTMLElement)).toEqual([LINE_GAP]);
  });

  it('text after a tool call, a tool call after text: one line', () => {
    const [article] = articles(
      history(assistant('a', [tool('c1'), text(), tool('c2'), tool('c3'), text()])),
    );
    expect(gaps(article as HTMLElement)).toEqual([LINE_GAP, LINE_GAP, TOOL_GAP, LINE_GAP]);
  });

  it('Thinking between tool calls: one line above and below it', () => {
    const [article] = articles(history(assistant('a', [tool('c1'), reasoning(), tool('c2')])));
    expect(gaps(article as HTMLElement)).toEqual([LINE_GAP, LINE_GAP]);
  });

  it('Thinking and text: one line', () => {
    const [article] = articles(history(assistant('a', [reasoning(), text(), reasoning()])));
    expect(gaps(article as HTMLElement)).toEqual([LINE_GAP, LINE_GAP]);
  });

  it('tool calls and subagent rows in a row: 8 px, like a list', () => {
    const [article] = articles(
      history(assistant('a', [tool('c1'), subagent('c2'), tool('c3'), subagent('c4')])),
    );
    expect(gaps(article as HTMLElement)).toEqual([TOOL_GAP, TOOL_GAP, TOOL_GAP]);
  });

  it('n, very large: 30 tool calls in a row are 8 px apart each, the first has no space above', () => {
    const calls = Array.from({ length: 30 }, (_, index) => tool(`c${index}`));
    const [article] = articles(history(assistant('a', calls)));
    const all = steps(article as HTMLElement);
    expect(all).toHaveLength(30);
    expect(top(all[0] as HTMLElement)).toBe('0px');
    expect(gaps(article as HTMLElement)).toEqual(Array<string>(29).fill(TOOL_GAP));
    expect(bottom(article as HTMLElement)).toBe(TAIL);
  });

  it('very large: a very long answer of many text steps and a long text keeps one line between steps', () => {
    const parts = Array.from({ length: 200 }, (_, index) =>
      text(`Paragraph ${index}\n\n${'long '.repeat(2000)}`),
    );
    const [article] = articles(history(assistant('a', parts)));
    expect(gaps(article as HTMLElement)).toEqual(Array<string>(199).fill(LINE_GAP));
  });

  it('the notes and the error block count as text steps: one line above them, from a tool call too', () => {
    const [interrupted, stopped, failed] = articles(
      history(
        assistant('a', [tool('c1'), text()], { incomplete: true }),
        assistant('b', [tool('c2')], { cancelled: true }),
        assistant('c', [tool('c3'), tool('c4')], {
          error: { cause: 'Failed', message: 'Why', type: 'unknown' },
        }),
      ),
    );
    expect(gaps(interrupted as HTMLElement)).toEqual([LINE_GAP, LINE_GAP]);
    expect(gaps(stopped as HTMLElement)).toEqual([LINE_GAP]);
    expect(gaps(failed as HTMLElement)).toEqual([TOOL_GAP, LINE_GAP]);
  });

  it('a part of an unknown type is no tool call: one line to its neighbours', () => {
    const [article] = articles(history(assistant('a', [tool('c1'), unknown(), tool('c2')])));
    expect(gaps(article as HTMLElement)).toEqual([LINE_GAP, LINE_GAP]);
  });

  it('a text with nothing to show is no step: it adds no space, nor is the first step pushed down', () => {
    const empty: ViewPart = { kind: 'text', text: '', state: 'streaming' };
    const [leading, between, trailing] = articles(
      history(
        assistant('a', [empty, tool('c1'), text()]),
        assistant('b', [tool('c2'), empty, tool('c3')]),
        assistant('c', [tool('c4'), empty]),
      ),
    );
    expect(gaps(leading as HTMLElement)).toEqual([LINE_GAP]);
    expect(top(steps(leading as HTMLElement)[0] as HTMLElement)).toBe('0px');
    expect(gaps(between as HTMLElement)).toEqual([TOOL_GAP]);
    expect(gaps(trailing as HTMLElement)).toEqual([]);
  });

  it('a paragraph inside a step is not touched: the text step has no margin of its own for it', () => {
    const [article] = articles(history(assistant('a', [text('One\n\nTwo')])));
    expect(top(steps(article as HTMLElement)[0] as HTMLElement)).toBe('0px');
  });
});

describe('the space across the messages of one turn (issue #109)', () => {
  /** The padding below each message, which is the space to the first step of the next. */
  const tails = (root: HTMLElement): string[] =>
    articles(root)
      .filter((article) => article.classList.contains('oc-message-assistant'))
      .map(bottom);

  it('text then text, text then a tool call, a tool call then text: one line, inside the message', () => {
    const root = history(
      assistant('a', [text()]),
      assistant('b', [text()]),
      assistant('c', [tool('c1')]),
      assistant('d', [text()]),
    );
    expect(tails(root)).toEqual([LINE_GAP, LINE_GAP, LINE_GAP, TAIL]);
  });

  it('a tool call then a tool call: 8 px; a tool call then Thinking: one line', () => {
    const root = history(
      assistant('a', [text(), tool('c1')]),
      assistant('b', [tool('c2')]),
      assistant('c', [tool('c3')]),
      assistant('d', [reasoning()]),
    );
    expect(tails(root)).toEqual([TOOL_GAP, TOOL_GAP, LINE_GAP, TAIL]);
  });

  it('a tool call then a message that starts with a note or the error block: one line', () => {
    const root = history(
      assistant('a', [tool('c1')]),
      assistant('b', [], { cancelled: true }),
      assistant('c', [tool('c2')]),
      assistant('d', [], { error: { cause: 'Failed', message: '', type: 'unknown' } }),
    );
    expect(tails(root)).toEqual([LINE_GAP, LINE_GAP, LINE_GAP, TAIL]);
  });

  it('a tool call that is followed by a note in its own message keeps one line to it, whatever follows', () => {
    const root = history(
      assistant('a', [tool('c1')], { incomplete: true }),
      assistant('b', [tool('c2')]),
    );
    expect(tails(root)).toEqual([LINE_GAP, TAIL]);
  });

  it('the last answer of a turn ends with its small padding, and the user message starts 24 px lower', () => {
    const root = history(user('u1'), assistant('a', [text(), tool('c1')]), user('u2'));
    const [first, second] = [...root.querySelectorAll<HTMLElement>('.oc-message-user')];
    expect(tails(root)).toEqual([TAIL]);
    expect(getComputedStyle(first as HTMLElement).paddingTop).toBe('24px');
    expect(getComputedStyle(second as HTMLElement).paddingTop).toBe('24px');
  });

  it('a turn of 30 messages with one tool call each is 8 px apart all the way', () => {
    const root = history(
      ...Array.from({ length: 30 }, (_, index) => assistant(`m${index}`, [tool(`c${index}`)])),
    );
    expect(tails(root)).toEqual([...Array<string>(29).fill(TOOL_GAP), TAIL]);
  });

  it('keeps the space when the virtualizer renders a spacer instead of the next message (issue #115)', () => {
    // The history renders only the messages near the view; the next answer of the turn may be a
    // spacer in the page. Its space must not change with that, or the height of the message
    // changes with what is rendered next to it and the history renders without end.
    const next = [assistant('b', [text()]), assistant('d', [tool('c2')])];
    const { container } = render(
      <div>
        <MessageView message={assistant('a', [text()])} next={next[0]} context={CONTEXT} />
        <div class="oc-spacer" aria-hidden="true" />
        <MessageView message={assistant('c', [tool('c1')])} next={next[1]} context={CONTEXT} />
        <div class="oc-spacer" aria-hidden="true" />
        <MessageView message={assistant('e', [tool('c3')])} context={CONTEXT} />
      </div>,
    );
    expect(tails(container as HTMLElement)).toEqual([LINE_GAP, TOOL_GAP, TAIL]);
  });
});
