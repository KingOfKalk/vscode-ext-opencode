// @vitest-environment jsdom
// SPEC-CHAT-10 (FR-CHAT-11 to -13, NFR-SEC-06, issue 390): Mermaid diagrams in an answer. jsdom
// has no layout, so Mermaid itself does not run here: a stand-in renderer gives its results, and
// the real rendering is in tests/e2e/diagram.spec.ts. What is tested here: which fence is a diagram
// and when it is closed, the states and texts of the block, Copy source and Show source, the
// cache and the queue, and the cleaning of the SVG (`cleanSvg`, `placeSvg`), which needs no layout.
import { cleanup, render, waitFor } from '@testing-library/preact';
// Mermaid's own d3, to count the ticks its Gantt axis draws.
import { timeDay, timeHour, timeMinute, timeMonth, timeSecond, timeWeek } from 'd3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiagramStrings } from '../../src/chat/protocol';
import { focusedDiagram, toggleDiagram } from '../../src/webview/diagram';
import {
  CODE_OF,
  fenceClosed,
  Markdown,
  type MarkdownContext,
  parse,
} from '../../src/webview/markdown';
import {
  cachedDiagrams,
  cleanSvg,
  configKeys,
  configuration,
  contrast,
  DIAGRAM_CACHE_CHARACTERS,
  DIAGRAM_CACHE_SIZE,
  type DiagramResult,
  diagramTheme,
  elementsOf,
  frontMatterOf,
  ganttTicks,
  ganttWithin,
  hasSettings,
  type GanttDb,
  ID_TOKEN,
  isTooLargeMessage,
  labelOn,
  MAX_CACHED_SVG,
  MAX_DIAGRAM_ELEMENTS,
  MAX_DIAGRAM_SOURCE,
  MAX_DIAGRAM_STATEMENTS,
  MAX_GANTT_ENTRIES,
  MAX_GANTT_FORMAT,
  MAX_GANTT_TICKS,
  parseDiagram,
  placeSvg,
  RENDER_GIVE_UP_MS,
  RENDER_TIMEOUT_MS,
  renderDiagram,
  scopedCss,
  scopedSelector,
  setDiagramRenderer,
  settingsIgnored,
  statementsOf,
} from '../../src/webview/mermaid';

const STRINGS: DiagramStrings = {
  language: 'Mermaid',
  name: 'Diagram',
  showSource: 'Show source',
  copySource: 'Copy source',
  writing: 'Diagram is still being written.',
  invalid: 'Diagram could not be rendered: {0}',
  tooLarge: 'This diagram is too large to draw.',
  excludes: 'Excluded days (excludes) are not shown.',
  settings: 'Diagram settings (init) are ignored.',
};

const copied: string[] = [];
const toggled: string[] = [];

const CONTEXT: MarkdownContext = {
  task: 'Task',
  plainText: 'Text',
  copy: 'Copy code',
  copied: 'Copied',
  copyCode: (code) => copied.push(code),
  diagram: {
    strings: STRINGS,
    copied: 'Copied',
    copy: (code) => copied.push(code),
    // The host runs the command back in the page (FR-UI-01): the stand-in does it at once.
    toggle: (key) => {
      toggled.push(key);
      toggleDiagram(key);
    },
  },
};

/** An SVG as Mermaid draws it, with the token for its IDs. */
function svgOf(text: string, extra = ''): string {
  return `<svg id="${ID_TOKEN}" width="120" height="47" xmlns="http://www.w3.org/2000/svg" aria-roledescription="flowchart-v2" role="graphics-document document">${extra}<style>#${ID_TOKEN} .node{fill:red}</style><defs><marker id="${ID_TOKEN}_flowchart-pointEnd"></marker></defs><g><text>${text}</text><path marker-end="url(#${ID_TOKEN}_flowchart-pointEnd)"></path></g></svg>`;
}

/** The stand-in renderer: draws `graph` sources, fails on `broken`, is too large on `huge`. */
const calls: string[] = [];
const standIn = async (source: string): Promise<DiagramResult> => {
  calls.push(source);
  await Promise.resolve();
  if (source.startsWith('broken')) return { kind: 'invalid', message: 'Parse error on line 1' };
  if (source.startsWith('huge')) return { kind: 'too-large' };
  const title = /accTitle: (.*)/.exec(source)?.[1] ?? '';
  const description = /accDescr: (.*)/.exec(source)?.[1] ?? '';
  const svg = svgOf(source.split('\n')[0] ?? '');
  // A diagram with settings of its own, a Gantt chart with `excludes`: drawn with a notice.
  if (source.startsWith('settings'))
    return { kind: 'svg', svg, title, description, settings: true };
  if (source.startsWith('excludes'))
    return { kind: 'svg', svg, title, description, excludes: true };
  return { kind: 'svg', svg, title, description };
};

beforeEach(() => {
  copied.length = 0;
  toggled.length = 0;
  calls.length = 0;
  setDiagramRenderer(standIn);
});
afterEach(() => {
  cleanup();
  setDiagramRenderer(undefined);
});

function answer(source: string, streaming = false) {
  return render(
    <div class="oc-markdown">
      <Markdown source={source} context={CONTEXT} streaming={streaming} />
    </div>,
  );
}

const fence = (body: string, info = 'mermaid') => `\`\`\`${info}\n${body}\n\`\`\``;
const diagrams = (root: ParentNode) => [
  ...root.querySelectorAll<HTMLElement>('[data-oc-id="chat.diagram"]'),
];

describe('which fence is a diagram, and when it is closed', () => {
  it('a `mermaid` fence (any case, with more info) is a diagram; other fences stay code blocks', () => {
    const { container } = answer(
      [
        fence('graph TD; A'),
        fence('graph TD; B', 'Mermaid title'),
        fence('x', 'js'),
        fence('y', ''),
      ].join('\n\n'),
    );
    expect(diagrams(container)).toHaveLength(2);
    expect(container.querySelectorAll('[data-oc-id="chat.code-block"]')).toHaveLength(2);
  });

  it('without the diagram texts (an older host) a mermaid fence is a code block', () => {
    const { container } = render(
      <Markdown source={fence('graph TD; A')} context={{ ...CONTEXT, diagram: undefined }} />,
    );
    expect(diagrams(container)).toHaveLength(0);
    expect(container.querySelector('[data-oc-id="chat.code-language"]')?.textContent).toBe(
      'mermaid',
    );
  });

  it('checks the fence own last line, streaming or not', () => {
    const closed = (source: string) => {
      const lines = source.split('\n');
      const token = parse(source).find((item) => item.type === 'fence');
      return token ? fenceClosed(token, lines) : undefined;
    };
    expect(closed('```mermaid\ngraph TD\n```')).toBe(true);
    expect(closed('```mermaid\ngraph TD\n```\n\nmore')).toBe(true);
    expect(closed('```mermaid\ngraph TD')).toBe(false);
    expect(closed('```mermaid\n')).toBe(false);
    expect(closed('```mermaid')).toBe(false);
    // A shorter or other closing fence does not close it.
    expect(closed('````mermaid\ngraph TD\n```')).toBe(false);
    expect(closed('~~~mermaid\ngraph TD\n```')).toBe(false);
    expect(closed('~~~mermaid\ngraph TD\n~~~~')).toBe(true);
    // In a quote and in a list.
    expect(closed('> ```mermaid\n> graph TD\n> ```')).toBe(true);
    expect(closed('- item\n\n  ```mermaid\n  graph TD\n  ```')).toBe(true);
    expect(closed('> ```mermaid\n> graph TD')).toBe(false);
  });
});

describe('the states of a diagram (SPEC-CHAT-10)', () => {
  it('0 diagrams: an answer without one renders nothing and asks nothing', () => {
    const { container } = answer('Just text.');
    expect(diagrams(container)).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it('1 diagram: drawn, named "Diagram", with its header (AC-1)', async () => {
    const { container } = answer(fence('graph TD; A-->B'));
    const [diagram] = diagrams(container);
    expect(diagram?.dataset.ocState).toBe('rendering');
    // The source shows until the SVG is there.
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-source"]')?.textContent).toBe(
      'graph TD; A-->B',
    );
    await waitFor(() => expect(diagram?.dataset.ocState).toBe('rendered'));
    const image = diagram?.querySelector('[data-oc-id="chat.diagram-svg"]');
    expect(image?.getAttribute('role')).toBe('img');
    expect(image?.getAttribute('aria-label')).toBe('Diagram');
    expect(image?.querySelector('svg')).not.toBeNull();
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-source"]')).toBeNull();
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-language"]')?.textContent).toBe(
      'Mermaid',
    );
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-notice"]')).toBeNull();
  });

  it('10 diagrams in one answer: each drawn, one at a time, with IDs of its own', async () => {
    const source = Array.from({ length: 10 }, (_, index) =>
      fence(`graph TD; N${String(index)}`),
    ).join('\n\n');
    const { container } = answer(source);
    await waitFor(() =>
      expect(diagrams(container).every((item) => item.dataset.ocState === 'rendered')).toBe(true),
    );
    expect(calls).toHaveLength(10);
    const ids = [...container.querySelectorAll('svg')].map((svg) => svg.id);
    expect(new Set(ids).size).toBe(10);
    for (const id of ids) expect(id).not.toContain(ID_TOKEN);
  });

  it('two diagrams of the same source: rendered once (the cache), markers of their own', async () => {
    const { container } = answer(`${fence('graph TD; same')}\n\n${fence('graph TD; same')}`);
    await waitFor(() =>
      expect(diagrams(container).every((item) => item.dataset.ocState === 'rendered')).toBe(true),
    );
    expect(calls).toEqual(['graph TD; same']);
    const markers = [...container.querySelectorAll('marker')].map((marker) => marker.id);
    expect(new Set(markers).size).toBe(2);
    const ends = [...container.querySelectorAll('path')].map((path) =>
      path.getAttribute('marker-end'),
    );
    expect(ends).toEqual(markers.map((id) => `url(#${id})`));
  });

  it('named by accTitle and accDescr', async () => {
    const { container } = answer(
      fence('graph TD; A\naccTitle: Build flow\naccDescr: From commit to release'),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-oc-id="chat.diagram-svg"]')?.getAttribute('aria-label'),
      ).toBe('Build flow. From commit to release'),
    );
  });

  // SPEC-CHAT-10 AC-2
  it('still being written: the source and the notice, nothing rendered (AC-2)', () => {
    const { container } = answer('```mermaid\ngraph TD; A-->', true);
    const [diagram] = diagrams(container);
    expect(diagram?.dataset.ocState).toBe('writing');
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-notice"]')?.textContent).toBe(
      'Diagram is still being written.',
    );
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-source"]')?.textContent).toBe(
      'graph TD; A-->',
    );
    expect(calls).toEqual([]);
  });

  it('streaming, then closed: drawn once the closing fence is there (AC-2)', async () => {
    const view = answer('```mermaid\ngraph TD; A-->B', true);
    expect(diagrams(view.container)[0]?.dataset.ocState).toBe('writing');
    view.rerender(
      <div class="oc-markdown">
        <Markdown source={'```mermaid\ngraph TD; A-->B\n```'} context={CONTEXT} streaming />
      </div>,
    );
    // A closed fence at the end of a part that still streams is drawn.
    await waitFor(() => expect(diagrams(view.container)[0]?.dataset.ocState).toBe('rendered'));
    expect(calls).toEqual(['graph TD; A-->B']);
  });

  // SPEC-CHAT-10 AC-3
  it('invalid: the source and the message as text (AC-3)', async () => {
    const { container } = answer(fence('broken <b>x</b>'));
    const [diagram] = diagrams(container);
    await waitFor(() => expect(diagram?.dataset.ocState).toBe('invalid'));
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-notice"]')?.textContent).toBe(
      'Diagram could not be rendered: Parse error on line 1',
    );
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-source"]')?.textContent).toBe(
      'broken <b>x</b>',
    );
    expect(diagram?.querySelector('b')).toBeNull();
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-toggle"]')).toBeNull();
  });

  it('too large: the source and the notice', async () => {
    const { container } = answer(fence('huge'));
    const [diagram] = diagrams(container);
    await waitFor(() => expect(diagram?.dataset.ocState).toBe('too-large'));
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-notice"]')?.textContent).toBe(
      'This diagram is too large to draw.',
    );
  });

  it.each([
    ['settings of its own (init)', 'settings', 'Diagram settings (init) are ignored.'],
    ['a Gantt chart with excluded days', 'excludes', 'Excluded days (excludes) are not shown.'],
  ])(
    'drawn without %s: a notice under the drawing, none while the source shows',
    async (_, body, text) => {
      const { container } = answer(`${fence(body)}\n\n${fence('graph TD; A')}`);
      const [diagram, plain] = diagrams(container);
      await waitFor(() => expect(plain?.dataset.ocState).toBe('rendered'));
      expect(diagram?.dataset.ocState).toBe('rendered');
      const notices = (root?: HTMLElement) => [
        ...(root?.querySelectorAll('[data-oc-id="chat.diagram-notice"]') ?? []),
      ];
      expect(notices(diagram).map((notice) => notice.textContent)).toEqual([text]);
      // After the drawing; none under a diagram without them.
      expect(
        diagram?.querySelector(
          '[data-oc-id="chat.diagram-svg"] ~ [data-oc-id="chat.diagram-notice"]',
        ),
      ).not.toBeNull();
      expect(notices(plain)).toEqual([]);
      diagram?.querySelector<HTMLButtonElement>('[data-oc-id="chat.diagram-toggle"]')?.click();
      await waitFor(() =>
        expect(diagram?.querySelector('[data-oc-id="chat.diagram-source"]')).not.toBeNull(),
      );
      expect(notices(diagram)).toEqual([]);
    },
  );
});

describe('Copy source and Show source', () => {
  // SPEC-CHAT-10 AC-4
  it('Copy source copies exactly the fenced content (AC-4)', async () => {
    const body = 'graph TD\n  A["a <b>&amp;</b>"] --> B\n\n  %% comment  ';
    const { container } = answer(fence(body));
    const button = container.querySelector<HTMLButtonElement>('[data-oc-id="chat.diagram-copy"]');
    expect(button?.getAttribute('aria-label')).toBe('Copy source');
    button?.click();
    expect(copied).toEqual([body]);
    await waitFor(() => expect(button?.dataset.ocState).toBe('copied'));
    // "OpenCode: Copy Code" on the focused block takes the same text.
    const [diagram] = diagrams(container);
    expect(diagram && CODE_OF.get(diagram)).toBe(body);
  });

  it('Show source runs its command; pressed, the source shows instead of the diagram', async () => {
    const { container } = answer(fence('graph TD; A'));
    const [diagram] = diagrams(container);
    await waitFor(() => expect(diagram?.dataset.ocState).toBe('rendered'));
    const toggle = () =>
      container.querySelector<HTMLButtonElement>('[data-oc-id="chat.diagram-toggle"]');
    expect(toggle()?.getAttribute('aria-pressed')).toBe('false');
    expect(toggle()?.getAttribute('aria-label')).toBe('Show source');
    toggle()?.click();
    expect(toggled).toEqual([diagram?.dataset.diagram]);
    await waitFor(() => expect(toggle()?.getAttribute('aria-pressed')).toBe('true'));
    expect(toggle()?.dataset.ocState).toBe('pressed');
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-source"]')?.textContent).toBe(
      'graph TD; A',
    );
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-svg"]')).toBeNull();
    toggle()?.click();
    await waitFor(() => expect(toggle()?.getAttribute('aria-pressed')).toBe('false'));
    expect(diagram?.querySelector('[data-oc-id="chat.diagram-svg"]')).not.toBeNull();
  });

  it('the command without a key toggles the focused diagram; none focused, nothing', async () => {
    const { container } = answer(`${fence('graph TD; A')}\n\n${fence('graph TD; B')}`);
    await waitFor(() =>
      expect(diagrams(container).every((item) => item.dataset.ocState === 'rendered')).toBe(true),
    );
    expect(focusedDiagram()).toBeUndefined();
    toggleDiagram(focusedDiagram());
    toggleDiagram('no-such-diagram');
    expect(container.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
    const second = diagrams(container)[1];
    second?.querySelector<HTMLButtonElement>('[data-oc-id="chat.diagram-copy"]')?.focus();
    expect(focusedDiagram()).toBe(second?.dataset.diagram);
    toggleDiagram(focusedDiagram());
    await waitFor(() =>
      expect(
        second?.querySelector('[data-oc-id="chat.diagram-toggle"]')?.getAttribute('aria-pressed'),
      ).toBe('true'),
    );
    expect(
      diagrams(container)[0]
        ?.querySelector('[data-oc-id="chat.diagram-toggle"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
  });
});

describe('the cache and the queue', () => {
  it('renders one diagram at a time, in order', async () => {
    let running = 0;
    let most = 0;
    setDiagramRenderer(async (source) => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      return { kind: 'invalid', message: source };
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) => renderDiagram(`q${String(index)}`)),
    );
    expect(most).toBe(1);
    expect(results.map((result) => (result.kind === 'invalid' ? result.message : ''))).toEqual([
      'q0',
      'q1',
      'q2',
      'q3',
      'q4',
    ]);
  });

  it('keeps at most 50 results; the oldest goes first', async () => {
    for (let index = 0; index < DIAGRAM_CACHE_SIZE + 10; index++) {
      await renderDiagram(`graph TD; C${String(index)}`);
    }
    expect(cachedDiagrams()).toBe(DIAGRAM_CACHE_SIZE);
    calls.length = 0;
    await renderDiagram(`graph TD; C${String(DIAGRAM_CACHE_SIZE + 9)}`);
    expect(calls).toEqual([]);
    await renderDiagram('graph TD; C0');
    expect(calls).toEqual(['graph TD; C0']);
  });

  it('a renderer that throws gives an invalid diagram, and the queue goes on', async () => {
    setDiagramRenderer((source) => {
      if (source === 'throw') return Promise.reject(new Error('x'.repeat(2000)));
      return Promise.resolve({ kind: 'too-large' });
    });
    const failed = await renderDiagram('throw');
    expect(failed.kind).toBe('invalid');
    expect(failed.kind === 'invalid' && failed.message.length).toBe(501);
    expect((await renderDiagram('next')).kind).toBe('too-large');
  });

  it('a diagram drawn before shows its drawing in its first render, at its height (the history renders it again)', async () => {
    await renderDiagram('graph TD; again');
    const { container } = answer(fence('graph TD; again'));
    // No task in between: the first render already has the SVG.
    expect(diagrams(container).map((each) => each.dataset.ocState)).toEqual(['rendered']);
    expect(container.querySelector('[data-oc-id="chat.diagram-svg"] svg')).not.toBeNull();
    // Not drawn before, or still being written: its source first.
    const other = answer(`${fence('graph TD; new')}\n\n\`\`\`mermaid\ngraph TD; again`);
    expect(diagrams(other.container).map((each) => each.dataset.ocState)).toEqual([
      'rendering',
      'writing',
    ]);
  });

  it('the limit of Mermaid is the limit of the real renderer', () => {
    expect(MAX_DIAGRAM_SOURCE).toBe(50_000);
  });

  it('keeps no result with an SVG over its limit, and at most its characters in all (oldest out)', async () => {
    const big = (fill: number): Promise<DiagramResult> =>
      Promise.resolve({ kind: 'svg', svg: 'x'.repeat(fill), title: '', description: '' });
    setDiagramRenderer((source) => big(source === 'huge' ? MAX_CACHED_SVG + 1 : MAX_CACHED_SVG));
    await renderDiagram('huge');
    expect(cachedDiagrams()).toBe(0);
    const fits = Math.floor(DIAGRAM_CACHE_CHARACTERS / MAX_CACHED_SVG);
    for (let index = 0; index <= fits; index++) await renderDiagram(`big ${String(index)}`);
    expect(cachedDiagrams()).toBe(fits);
  });

  it('a render given up after the time limit is not kept: the diagram is tried again', async () => {
    setDiagramRenderer(() => Promise.resolve({ kind: 'too-large', late: true }));
    expect((await renderDiagram('slow')).kind).toBe('too-large');
    expect(cachedDiagrams()).toBe(0);
  });

  it('a render on its way after the time limit: "too large" at once, the next waits for its end, its result is kept', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const releases = new Map<string, () => void>();
      setDiagramRenderer(async (source) => {
        calls.push(source);
        await new Promise<void>((resolve) => releases.set(source, resolve));
        return { kind: 'svg', svg: svgOf(source), title: '', description: '' };
      });
      const slow = renderDiagram('graph TD; slow');
      const next = renderDiagram('graph TD; next');
      await vi.advanceTimersByTimeAsync(RENDER_TIMEOUT_MS);
      expect(await slow).toEqual({ kind: 'too-large', late: true });
      // Mermaid draws one at a time: the next has not started.
      expect(calls).toEqual(['graph TD; slow']);
      releases.get('graph TD; slow')?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(['graph TD; slow', 'graph TD; next']);
      releases.get('graph TD; next')?.();
      expect((await next).kind).toBe('svg');
      // Shown again (back in view): the slow one draws from the cache.
      expect((await renderDiagram('graph TD; slow')).kind).toBe('svg');
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a render that never ends holds up the next one for at most RENDER_GIVE_UP_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      setDiagramRenderer(async (source) => {
        calls.push(source);
        if (source === 'stuck') await new Promise<void>(() => undefined);
        return { kind: 'too-large' };
      });
      const stuck = renderDiagram('stuck');
      const next = renderDiagram('next');
      await vi.advanceTimersByTimeAsync(RENDER_TIMEOUT_MS);
      expect((await stuck).kind).toBe('too-large');
      await vi.advanceTimersByTimeAsync(RENDER_GIVE_UP_MS - RENDER_TIMEOUT_MS - 1);
      expect(calls).toEqual(['stuck']);
      await vi.advanceTimersByTimeAsync(1);
      expect(await next).toEqual({ kind: 'too-large' });
      expect(calls).toEqual(['stuck', 'next']);
      expect(cachedDiagrams()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a result of an earlier source is not shown while the new source renders', async () => {
    let release: (() => void) | undefined;
    setDiagramRenderer(async (source) => {
      if (source.includes('second')) await new Promise<void>((resolve) => (release = resolve));
      return { kind: 'svg', svg: svgOf(source), title: '', description: '' };
    });
    const view = answer(fence('graph TD; first'));
    await waitFor(() => expect(diagrams(view.container)[0]?.dataset.ocState).toBe('rendered'));
    view.rerender(
      <div class="oc-markdown">
        <Markdown source={fence('graph TD; second')} context={CONTEXT} streaming={false} />
      </div>,
    );
    await waitFor(() => expect(release).toBeDefined());
    expect(diagrams(view.container)[0]?.dataset.ocState).toBe('rendering');
    expect(view.container.querySelector('[data-oc-id="chat.diagram-svg"]')).toBeNull();
    release?.();
    await waitFor(() => expect(diagrams(view.container)[0]?.dataset.ocState).toBe('rendered'));
    expect(view.container.querySelector('[data-oc-id="chat.diagram-svg"] text')?.textContent).toBe(
      'graph TD; second',
    );
  });
});

describe('the limits of every diagram type (SPEC-CHAT-10)', () => {
  it('counts the statements of a source: lines and `;` parts, no blank ones, no comments', () => {
    expect(statementsOf('')).toBe(0);
    expect(statementsOf('flowchart TD')).toBe(1);
    expect(statementsOf('flowchart TD\n  A --> B; B --> C\n\n  %% a comment\n  C')).toBe(4);
    const many = `stateDiagram-v2\n${'  a --> b\n'.repeat(MAX_DIAGRAM_STATEMENTS)}`;
    expect(statementsOf(many)).toBe(MAX_DIAGRAM_STATEMENTS + 1);
  });

  it("counts a parsed diagram's nodes and edges: from getData, else its own lists", () => {
    const list = (count: number) => Array.from({ length: count }, (_, index) => index);
    expect(elementsOf({ getData: () => ({ nodes: list(3), edges: list(2) }) })).toBe(5);
    expect(elementsOf({ getData: () => ({ nodes: [] }) })).toBe(0);
    // Sequence: actors (a map) and messages.
    expect(
      elementsOf({
        getActors: () => new Map(list(4).map((index) => [String(index), index])),
        getMessages: () => list(MAX_DIAGRAM_ELEMENTS),
      }),
    ).toBe(MAX_DIAGRAM_ELEMENTS + 4);
    // A type without either: undefined (its statements stand in).
    expect(elementsOf({ getQuadrantData: () => ({}) })).toBeUndefined();
    expect(elementsOf(undefined)).toBeUndefined();
  });

  it("takes only Mermaid's own messages as too large, not a parser message that quotes the source", () => {
    expect(isTooLargeMessage('Edge limit exceeded. 501 edges found, but the limit is 500.')).toBe(
      true,
    );
    expect(isTooLargeMessage('Maximum text size in diagram exceeded')).toBe(true);
    expect(
      isTooLargeMessage("Parse error on line 2:\n A --> exceed[\n---^\nExpecting 'SQE', got 'EOF'"),
    ).toBe(false);
    expect(isTooLargeMessage('too many cooks')).toBe(false);
  });

  describe('Gantt charts are parsed without their excluded days (Mermaid itself)', () => {
    const mermaid = async () => {
      const api = (await import('mermaid')).default;
      api.initialize({ startOnLoad: false, securityLevel: 'strict' });
      return api;
    };
    const gantt = (...lines: string[]) => ['gantt', '  dateFormat YYYY-MM-DD', ...lines].join('\n');
    const names = (db: unknown) =>
      ((db as { getTasks: () => { task: string }[] }).getTasks() ?? []).map((task) =>
        task.task.trim(),
      );

    it('`;` in a task name is part of the name, as Mermaid reads it; no excluded day is left', async () => {
      const api = await mermaid();
      const diagram = await parseDiagram(
        api,
        gantt(
          '  excludes weekends',
          '  a0 :a0, 2000-01-01, 1d',
          '  A;excludes x:60y #:2000-01-01, 1d',
        ),
      );
      const db = diagram.db as GanttDb;
      expect(diagram.type).toBe('gantt');
      expect(db.getExcludes?.()).toEqual([]);
      expect(names(db)).toEqual(['a0', 'A;excludes x', '#']);
      expect(ganttWithin(db)).toBe(true);
    }, 30_000);

    it('`until` a task that excluded days would shift: compiled at once, nothing stepped through', async () => {
      const api = await mermaid();
      const chain = Array.from(
        { length: 17 },
        (_, index) =>
          `  a${String(index)} :a${String(index)}, ${index === 0 ? '2000-01-01' : `after a${String(index - 1)}`}, 3650d`,
      );
      const until = Array.from(
        { length: 300 },
        (_, index) => `  b${String(index)} :b${String(index)}, 2175-01-01, until c`,
      );
      const diagram = await parseDiagram(
        api,
        gantt('  excludes weekends', ...chain, '  c :c, after a16, 1d', ...until),
      );
      const start = performance.now();
      expect(names(diagram.db)).toHaveLength(318);
      expect(performance.now() - start).toBeLessThan(2000);
      expect(ganttWithin(diagram.db as GanttDb)).toBe(true);
    }, 30_000);

    it('the formats and the entries of `excludes` and `includes` have limits: at, over', async () => {
      const api = await mermaid();
      const within = async (...lines: string[]) =>
        ganttWithin((await parseDiagram(api, ['gantt', ...lines].join('\n'))).db as GanttDb);
      const task = '  a :a, 2000-01-01, 1d';
      const format = (length: number) => `  dateFormat ${'Y'.repeat(length)}`;
      expect(await within(format(MAX_GANTT_FORMAT), task)).toBe(true);
      expect(await within(format(MAX_GANTT_FORMAT + 1), task)).toBe(false);
      expect(await within(`  axisFormat ${'%Y'.repeat(MAX_GANTT_FORMAT / 2 + 1)}`, task)).toBe(
        false,
      );
      const dates = (count: number) =>
        Array.from(
          { length: count },
          (_, index) => `2001-01-${String(1 + (index % 28)).padStart(2, '0')}`,
        );
      expect(
        await within(
          `  excludes ${dates(MAX_GANTT_ENTRIES - 1).join(',')}`,
          '  includes 2001-02-01',
          task,
        ),
      ).toBe(true);
      expect(
        await within(
          `  excludes ${dates(MAX_GANTT_ENTRIES).join(',')}`,
          '  includes 2001-02-01',
          task,
        ),
      ).toBe(false);
      // No `excludes`: nothing counted, nothing to note.
      expect(await within('  dateFormat YYYY-MM-DD', task)).toBe(true);
    }, 30_000);

    it('the first Gantt chart is parsed again only if it filled the lists of excluded days', async () => {
      /** A stand-in for Mermaid: a new Gantt data object, whose parse calls the setters given. */
      const standIn = (excludes: string, includes: string) => {
        let parses = 0;
        const lists = { excludes: [] as string[], includes: [] as string[] };
        const db: GanttDb = {
          setExcludes: (text) => (lists.excludes = text.split(',')),
          setIncludes: (text) => (lists.includes = text.split(',')),
          getExcludes: () => lists.excludes,
          getIncludes: () => lists.includes,
        };
        const api = {
          mermaidAPI: {
            getDiagramFromText: () => {
              parses++;
              lists.excludes = [];
              lists.includes = [];
              if (excludes !== '') db.setExcludes?.(excludes);
              if (includes !== '') db.setIncludes?.(includes);
              return Promise.resolve({ type: 'gantt', db });
            },
          },
        } as unknown as Parameters<typeof parseDiagram>[0];
        return { api, db, parses: () => parses };
      };
      const plain = standIn('', '');
      await parseDiagram(plain.api, 'gantt');
      expect(plain.parses()).toBe(1);
      expect(ganttWithin(plain.db)).toBe(true);
      const excluded = standIn('weekends,2026-12-24', '');
      await parseDiagram(excluded.api, 'gantt');
      expect(excluded.parses()).toBe(2);
      expect(excluded.db.getExcludes?.()).toEqual([]);
      expect(ganttWithin(excluded.db)).toBe(true);
      const included = standIn('', '2026-12-26');
      await parseDiagram(included.api, 'gantt');
      expect(included.parses()).toBe(2);
      expect(included.db.getIncludes?.()).toEqual([]);
      // Several in both lists: parsed again once, both lists emptied.
      const several = standIn('weekends,2026-12-24,2026-12-31', '2026-12-26,2027-01-02');
      await parseDiagram(several.api, 'gantt');
      expect(several.parses()).toBe(2);
      expect(several.db.getExcludes?.()).toEqual([]);
      expect(several.db.getIncludes?.()).toEqual([]);
      expect(ganttWithin(several.db)).toBe(true);
      // Once replaced, every later chart is parsed once.
      await parseDiagram(excluded.api, 'gantt');
      expect(excluded.parses()).toBe(3);
    });
  });
});

describe("a diagram's own settings are ignored (SPEC-CHAT-10, Mermaid itself)", () => {
  const mermaid = async () => {
    const api = (await import('mermaid')).default;
    api.initialize(
      configuration(
        diagramTheme(() => '', true),
        api.mermaidAPI.defaultConfig,
      ),
    );
    return api;
  };
  const init = (config: unknown, ...lines: string[]) =>
    [`%%{init: ${JSON.stringify(config)}}%%`, ...lines].join('\n');
  const BIG = 100_000;
  const LONG_FORMAT = '%Y'.repeat(24_000);
  const GANTT = [
    'gantt',
    '  dateFormat YYYY-MM-DD',
    '  tickInterval 1day',
    '  a :a, 2000-01-01, 9800d',
  ];

  it.each([
    [
      'a Gantt chart: an axis format of 48,000 characters',
      init({ gantt: { axisFormat: LONG_FORMAT } }, ...GANTT),
    ],
    [
      'a Gantt chart: the same in front matter `config`',
      ['---', 'config:', '  gantt:', `    axisFormat: "${LONG_FORMAT}"`, '---', ...GANTT].join(
        '\n',
      ),
    ],
    [
      'a Gantt chart: front matter `displayMode`',
      ['---', 'displayMode: compact', '---', ...GANTT].join('\n'),
    ],
    [
      'a flowchart',
      init(
        { flowchart: { nodeSpacing: BIG, rankSpacing: BIG, padding: BIG, curve: 'step' } },
        'flowchart TD',
        '  A --> B',
      ),
    ],
    [
      'a sequence diagram',
      init(
        { sequence: { actorMargin: BIG, width: BIG, height: BIG, mirrorActors: true } },
        'sequenceDiagram',
        '  A->>B: hi',
      ),
    ],
    [
      'a class diagram',
      init({ class: { padding: BIG, nodeSpacing: BIG } }, 'classDiagram', '  A <|-- B'),
    ],
    [
      'a state diagram',
      init(
        { state: { padding: BIG, nodeSpacing: BIG, rankSpacing: BIG } },
        'stateDiagram-v2',
        '  [*] --> A',
      ),
    ],
    [
      'a git graph',
      init(
        { gitGraph: { diagramPadding: BIG, rotateCommitLabel: false } },
        'gitGraph',
        '  commit',
        '  commit',
      ),
    ],
    [
      'a mind map',
      init({ mindmap: { padding: BIG, maxNodeWidth: BIG } }, 'mindmap', '  root', '    a'),
    ],
    [
      'a timeline',
      init({ timeline: { padding: BIG, width: BIG, leftMargin: BIG } }, 'timeline', '  2000 : a'),
    ],
    [
      'any type: the settings of every diagram',
      init(
        {
          fontSize: BIG,
          layout: 'elk',
          look: 'handDrawn',
          wrap: true,
          theme: 'dark',
          securityLevel: 'loose',
          themeCSS: 'body{display:none}',
          unknown: 1,
        },
        'flowchart TD',
        '  A --> B',
      ),
    ],
    [
      '`%%{initialize}%%`',
      `%%{initialize: {"flowchart": {"padding": ${String(BIG)}}}}%%\nflowchart TD\n  A --> B`,
    ],
    ['`%%{wrap}%%`', '%%{wrap}%%\nsequenceDiagram\n  A->>B: hi'],
  ])(
    '%s: parsed as Mermaid renders it, with nothing of its settings left',
    async (_, source) => {
      const api = await mermaid();
      expect(hasSettings(source)).toBe(true);
      await api.mermaidAPI.parse(source);
      expect(settingsIgnored(api)).toBe(true);
      expect(api.mermaidAPI.getConfig().gantt?.axisFormat).not.toBe(LONG_FORMAT);
    },
    30_000,
  );

  it('without every key `secure`, a setting gets through, and that is seen (fail closed)', async () => {
    const api = (await import('mermaid')).default;
    api.initialize({ startOnLoad: false, securityLevel: 'strict' });
    await api.mermaidAPI.parse(init({ gantt: { axisFormat: LONG_FORMAT } }, ...GANTT));
    expect(settingsIgnored(api)).toBe(false);
    // Back to this module's configuration.
    await mermaid();
  }, 30_000);

  it('a diagram without settings: no notice; a comment or a title is no setting', () => {
    expect(hasSettings('flowchart TD\n  A --> B')).toBe(false);
    expect(hasSettings('%% init: nothing\nflowchart TD\n  A --> B')).toBe(false);
    expect(hasSettings('---\ntitle: Plan\n---\nflowchart TD\n  A --> B')).toBe(false);
    expect(hasSettings('  %%{ init: {} }%%\nflowchart TD')).toBe(true);
    expect(hasSettings('---\ntitle: Plan\nconfig:\n  look: neo\n---\nflowchart TD')).toBe(true);
    // Indented, in flow style, quoted: the front matter as Mermaid reads it (YAML).
    expect(hasSettings('  ---  \r\n  {"config": {"look": "neo"}}\r\n  ---\r\nflowchart TD')).toBe(
      true,
    );
    expect(hasSettings('---\ntitle: config\n---\nflowchart TD\n  A --> B')).toBe(false);
    // No closing line: no front matter.
    expect(hasSettings('---\nconfig:\n  look: neo\nflowchart TD')).toBe(false);
    // Settings that are empty: Mermaid takes nothing, the notice shows all the same (over-marked).
    expect(hasSettings('---\nconfig: {}\n---\nflowchart TD')).toBe(true);
    // A front matter of 0 lines, and a very long one.
    expect(hasSettings('---\n\n---\nflowchart TD')).toBe(false);
    const long = `---\n${'title: x\n'.repeat(5_000)}config:\n  look: neo\n---\nflowchart TD`;
    expect(hasSettings(long)).toBe(true);
  });

  // Mermaid's own reading of each source: with only its default `secure` keys, `parse` gives the
  // settings it took from the directives and the front matter.
  it.each([
    ['no settings', 'flowchart TD\n  A --> B', false],
    ['a title', '---\ntitle: Plan\n---\nflowchart TD\n  A --> B', false],
    ['`config:` in a quoted title', '---\ntitle: "config: x"\n---\nflowchart TD\n  A --> B', false],
    [
      '`displayMode:` in a quoted title',
      "---\ntitle: 'displayMode: compact'\n---\nflowchart TD\n  A --> B",
      false,
    ],
    [
      '`config:` in a block text',
      '---\ntitle: |\n  config: x\n---\nflowchart TD\n  A --> B',
      false,
    ],
    ['`config:` in a flow mapping value', '---\n{"title": "config: x"}\n---\nflowchart TD', false],
    ['`config: null`', '---\nconfig: null\n---\nflowchart TD\n  A --> B', false],
    ['`config:` with nothing', '---\nconfig:\n---\nflowchart TD\n  A --> B', false],
    ['a front matter `config`', '---\nconfig:\n  look: neo\n---\nflowchart TD\n  A --> B', true],
    [
      'an indented front matter',
      '  ---\n  config:\n    look: neo\n  ---\nflowchart TD\n  A --> B',
      true,
    ],
    [
      'a front matter indented by a tab',
      '\t---\n\tconfig:\n\t  look: neo\n\t---\nflowchart TD\n  A --> B',
      true,
    ],
    [
      'a front matter whose lines are deeper than its fences',
      '  ---\n    config:\n      look: neo\n  ---\nflowchart TD\n  A --> B',
      true,
    ],
    ['a flow mapping', '---\n{"config": {"look": "neo"}}\n---\nflowchart TD\n  A --> B', true],
    [
      '`displayMode`',
      '---\ndisplayMode: compact\n---\ngantt\n  dateFormat YYYY-MM-DD\n  a :a, 2000-01-01, 1d',
      true,
    ],
    ['`%%{init}%%`', '%%{init: {"look": "neo"}}%%\nflowchart TD\n  A --> B', true],
    ['`%%{wrap}%%`', '%%{wrap}%%\nsequenceDiagram\n  A->>B: hi', true],
    ['a name that ends in `init`', '%%{myinit: {"look": "neo"}}%%\nflowchart TD\n  A --> B', true],
    ['`INIT` in capitals', '%%{INIT: {"look": "neo"}}%%\nflowchart TD\n  A --> B', false],
    [
      'a directive after a front matter',
      '---\ntitle: Plan\n---\n%%{init: {"look": "neo"}}%%\nflowchart TD\n  A --> B',
      true,
    ],
    [
      'a doubled quote in a quoted flow mapping value',
      "---\n{title: 'it''s, config: x', a: 1}\n---\nflowchart TD\n  A --> B",
      false,
    ],
    // YAML this module does not read: the loose match, toward the notice.
    [
      'an explicit key `? config`',
      '---\n? config\n: {look: neo}\n---\nflowchart TD\n  A --> B',
      true,
    ],
    [
      'an apostrophe in a plain value of a flow mapping',
      "---\n{title: it's, config: {look: neo}}\n---\nflowchart TD\n  A --> B",
      true,
    ],
    [
      'a comment in a flow mapping',
      '---\n{\n  # a comment\n  config: {look: neo}\n}\n---\nflowchart TD\n  A --> B',
      true,
    ],
    ['a tagged key', '---\n!!str config: {look: neo}\n---\nflowchart TD\n  A --> B', true],
    ['an anchored mapping', '---\n&a {config: {look: neo}}\n---\nflowchart TD\n  A --> B', true],
    ['an escaped key', '---\n"\\x63onfig": {look: neo}\n---\nflowchart TD\n  A --> B', true],
  ])(
    '%s: the notice as Mermaid reads the source',
    async (_, source, settings) => {
      const api = (await import('mermaid')).default;
      api.initialize({ startOnLoad: false, securityLevel: 'strict' });
      const parsed = await api.mermaidAPI.parse(source);
      const taken = configKeys(parsed.config).length > 0;
      // Back to this module's configuration.
      await mermaid();
      expect(taken, 'Mermaid took settings').toBe(settings);
      expect(hasSettings(source)).toBe(settings);
    },
    30_000,
  );

  it('the front matter as Mermaid finds it: indentation, its fences, its end', () => {
    expect(frontMatterOf('---\ntitle: a\n---\nflowchart TD')).toEqual({
      indent: '',
      body: 'title: a',
      length: 17,
    });
    expect(frontMatterOf('  ---\n  title: a\n  ---\nflowchart TD')?.indent).toBe('  ');
    // The closing fence in another indentation, a blank line first, the end without a line break.
    expect(frontMatterOf('  ---\n  title: a\n---\nflowchart TD')).toBeUndefined();
    expect(frontMatterOf('\n---\ntitle: a\n---\nflowchart TD')).toBeUndefined();
    expect(frontMatterOf('---\ntitle: a\n---')).toBeUndefined();
    // The first closing fence, not the last.
    expect(frontMatterOf('---\na: 1\n---\nb\n---\nc')?.body).toBe('a: 1');
  });

  it('compares the whole configuration with the site configuration read once per render', () => {
    const api = (config: unknown, site: unknown) =>
      ({
        mermaidAPI: { getConfig: () => config, getSiteConfig: () => site },
      }) as unknown as Parameters<typeof settingsIgnored>[0];
    expect(settingsIgnored(api({ a: { b: 1 } }, { a: { b: 1 } }))).toBe(true);
    expect(settingsIgnored(api({ a: { b: 1 } }, { a: { b: 2 } }))).toBe(false);
    expect(settingsIgnored(api({ a: { b: 1 }, c: 1 }, { a: { b: 1 } }))).toBe(false);
    // The snapshot, not the site configuration now: a change of the site since is seen too.
    expect(settingsIgnored(api({ a: 2 }, { a: 2 }), { a: 1 })).toBe(false);
  });

  it('every key of a configuration, at any depth, once', () => {
    expect(configKeys({ a: 1, b: { c: 2, a: [{ d: 3 }] }, e: null })).toEqual(['a', 'b', 'c', 'e']);
    expect(configKeys(undefined)).toEqual([]);
  });

  it('the ticks of a Gantt chart: its `tickInterval` over its dates; at the limit, over it', async () => {
    const api = await mermaid();
    const ticks = async (...lines: string[]) =>
      ganttTicks(
        (await parseDiagram(api, ['gantt', '  dateFormat YYYY-MM-DD HH:mm', ...lines].join('\n')))
          .db,
      );
    const hours = (count: number) => `  a :a, 2000-01-01 00:00, ${String(count)}h`;
    expect(await ticks('  tickInterval 1hour', hours(MAX_GANTT_TICKS - 1))).toBe(MAX_GANTT_TICKS);
    expect(await ticks('  tickInterval 1hour', hours(MAX_GANTT_TICKS))).toBe(MAX_GANTT_TICKS + 1);
    // More than one unit: d3 keeps the hours of each day that are a multiple of 2, so at most one
    // more a day.
    const two = await ticks('  tickInterval 2hour', hours(MAX_GANTT_TICKS));
    expect(two).toBeGreaterThanOrEqual(MAX_GANTT_TICKS / 2 + 1);
    expect(two).toBeLessThan(MAX_GANTT_TICKS / 2 + MAX_GANTT_TICKS / 23 + 10);
    // No interval, or one Mermaid does not read: Mermaid chooses about 10.
    expect(await ticks(hours(MAX_GANTT_TICKS * 10))).toBe(0);
    expect(await ticks('  tickInterval 0day', hours(MAX_GANTT_TICKS * 10))).toBe(0);
    // A day is counted as 23 hours, a month as 28 days: never fewer ticks than Mermaid draws.
    expect(await ticks('  tickInterval 1day', '  a :a, 2000-01-01 00:00, 9800d')).toBeGreaterThan(
      9800,
    );
    // Untrimmed, as Mermaid matches it: with a space or a tab after it, or two spaces before it,
    // it is no interval of the chart's own, and Mermaid draws about 10 ticks of its own.
    const over = hours(MAX_GANTT_TICKS * 10);
    expect(await ticks('  tickInterval 1hour ', over)).toBe(0);
    expect(await ticks('  tickInterval 1hour\t', over)).toBe(0);
    expect(await ticks('  tickInterval  1hour', over)).toBe(0);
    expect(await ticks('  tickInterval\t1hour', hours(MAX_GANTT_TICKS - 1))).toBe(MAX_GANTT_TICKS);
    // At the cap with a padded interval: drawn with Mermaid's ticks.
    expect(await ticks('  tickInterval 1hour  ', hours(MAX_GANTT_TICKS))).toBe(0);
    // No interval of the chart's own: the site's (Mermaid's `gantt.tickInterval`), if it has one.
    const chart = ['gantt', '  dateFormat YYYY-MM-DD HH:mm', over].join('\n');
    const { db } = await parseDiagram(api, chart);
    expect(ganttTicks(db, '1hour')).toBe(MAX_GANTT_TICKS * 10 + 1);
    expect(ganttTicks(db, undefined)).toBe(0);
  }, 30_000);

  /** The ticks Mermaid's axis draws (d3's `scale.ticks(interval)`), from the first start to the last end. */
  const D3_UNITS = {
    second: timeSecond,
    minute: timeMinute,
    hour: timeHour,
    day: timeDay,
    week: timeWeek,
    month: timeMonth,
  } as const;
  const drawn = (interval: string, start: Date, end: Date) => {
    const [, every = '', unit = ''] = /^(\d+)(\w+)$/.exec(interval) ?? [];
    const range = D3_UNITS[unit as keyof typeof D3_UNITS].every(Number(every));
    return range?.range(start, new Date(end.getTime() + 1)).length ?? 0;
  };
  const span = (db: unknown) => {
    const times = (db as GanttDb & { getTasks: () => { startTime: Date; endTime: Date }[] })
      .getTasks()
      .flatMap((task) => [task.startTime.getTime(), task.endTime.getTime()]);
    return [new Date(Math.min(...times)), new Date(Math.max(...times))] as const;
  };

  // d3 keeps the units whose number in their hour, day, month or year is a multiple of n: `59minute`
  // draws minutes 0 and 59 of every hour, about twice what the interval alone gives, at the cap.
  it.each([
    ['59minute', '2000-01-01 00:00', '2000-02-11 22:00'],
    ['23hour', '2000-01-01 00:00', '2002-08-15 09:00'],
    ['30day', '2000-01-01 00:00', '2078-08-22 00:00'],
    ['11month', '2000-01-01 00:00', '2842-06-01 00:00'],
  ])(
    '`tickInterval %s` from %s to %s: over the cap, as Mermaid draws it',
    async (interval, from, to) => {
      const api = (await import('mermaid')).default;
      const { db } = await parseDiagram(
        api,
        [
          'gantt',
          '  dateFormat YYYY-MM-DD HH:mm',
          `  tickInterval ${interval}`,
          `  a :a, ${from}, ${to}`,
        ].join('\n'),
      );
      const [start, end] = span(db);
      const count = drawn(interval, start, end);
      expect(count).toBeGreaterThan(MAX_GANTT_TICKS);
      expect(ganttTicks(db)).toBeGreaterThanOrEqual(count);
    },
    30_000,
  );

  it('never fewer ticks than Mermaid draws: every unit, intervals of 1 to 90, any span', () => {
    // A fixed sequence of starts and spans, from none to several periods (a year of months).
    let seed = 419;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const base = new Date(2000, 0, 1).getTime();
    const LENGTH = {
      second: 1_000,
      minute: 60_000,
      hour: 3_600_000,
      day: 86_400_000,
      week: 604_800_000,
      month: 2_629_746_000,
    };
    let checked = 0;
    for (const unit of Object.keys(D3_UNITS) as (keyof typeof D3_UNITS)[]) {
      for (const every of [1, 2, 3, 7, 11, 13, 23, 30, 59, 90]) {
        for (let run = 0; run < 12; run++) {
          const start = new Date(base + Math.floor(next() * 30 * 365 * 86_400_000));
          const end = new Date(start.getTime() + Math.floor(next() * every * 40 * LENGTH[unit]));
          const interval = `${String(every)}${unit}`;
          const db = {
            getTickInterval: () => interval,
            getTasks: () => [{ startTime: start, endTime: end }],
          };
          expect(
            ganttTicks(db),
            `${interval} from ${start.toISOString()} to ${end.toISOString()}`,
          ).toBeGreaterThanOrEqual(drawn(interval, start, end));
          checked++;
        }
      }
    }
    expect(checked).toBe(6 * 10 * 12);
  });
});

describe('the SVG is cleaned before it is placed (F11, SPEC-CHAT-10 AC-5)', () => {
  const dirty = (inner: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="${ID_TOKEN}">${inner}</svg>`;

  it.each([
    ['a script', '<script>window.__ran = 1</script><g></g>'],
    ['an on* attribute', '<g onclick="window.__ran = 1" onload="window.__ran = 1"><rect/></g>'],
    ['an image with onerror', '<image href="x" onerror="window.__ran = 1"/>'],
    ['a javascript: link', '<a href="javascript:alert(1)"><text>x</text></a>'],
    ['an xlink:href out', '<a xlink:href="https://example.com"><text>x</text></a>'],
    ['a web link', '<a href="https://example.com"><text>x</text></a>'],
    ['a data: link', '<a href="data:text/html,<script>1</script>"><text>x</text></a>'],
    [
      'HTML in a foreignObject',
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.__ran = 1"/><iframe src="https://example.com"></iframe><span>label</span></div></foreignObject>',
    ],
    ['a use of another document', '<use href="https://example.com/a.svg#x"/>'],
    [
      'media and their links in a label',
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><video poster="https://example.com/p.png"><source src="https://example.com/v.mp4"/><track src="https://example.com/t.vtt"/></video><audio src="https://example.com/a.mp3"></audio><picture><img src="https://example.com/i.png"/></picture><table background="https://example.com/b.png"><tr><td>x</td></tr></table><q cite="https://example.com/q">q</q></div></foreignObject><image href="https://example.com/i.png"/>',
    ],
  ])('%s: nothing that runs or loads stays', (_, inner) => {
    const svg = placeSvg(dirty(inner), 'ocdiagram1');
    expect(svg).toBeDefined();
    const all = [svg as Element, ...(svg?.querySelectorAll('*') ?? [])];
    const media = ['img', 'image', 'picture', 'source', 'video', 'audio', 'track'];
    for (const element of all) {
      expect(element.localName).not.toBe('script');
      expect(element.localName).not.toBe('iframe');
      expect(media).not.toContain(element.localName);
      for (const attribute of element.attributes) {
        expect(attribute.name.toLowerCase().startsWith('on'), attribute.name).toBe(false);
        if (/href|src|poster|background|cite/i.test(attribute.name)) {
          expect(attribute.value.startsWith('#')).toBe(true);
        }
      }
    }
    expect((window as unknown as { __ran?: number }).__ran).toBeUndefined();
  });

  it('keeps what the drawing needs: shapes, text, its style, links within it, and its IDs', () => {
    const svg = placeSvg(svgOf('Label', '<use href="#ocdiagramtoken_a"/>'), 'ocdiagram7');
    expect(svg?.id).toBe('ocdiagram7');
    expect(svg?.querySelector('text')?.textContent).toBe('Label');
    expect(svg?.querySelector('style')?.textContent).toContain('#ocdiagram7 .node');
    expect(svg?.querySelector('marker')?.id).toBe('ocdiagram7_flowchart-pointEnd');
    expect(svg?.querySelector('use')?.getAttribute('href')).toBe('#ocdiagram7_a');
    // The wrapper is the image: the SVG itself is not read.
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.getAttribute('role')).toBeNull();
  });

  it('keeps the HTML labels in foreignObject, their text and classes (cleaned like the rest)', () => {
    const label =
      '<g class="node"><foreignObject width="60" height="24"><div xmlns="http://www.w3.org/1999/xhtml" style="display: table-cell;">' +
      '<span class="nodeLabel"><p>Is it?</p></span><img src="x" onerror="window.__ran=5"></div></foreignObject></g>';
    const svg = placeSvg(svgOf('Label', label), 'ocdiagram10');
    const kept = svg?.querySelector('foreignObject .nodeLabel');
    expect(kept?.textContent).toBe('Is it?');
    expect(kept?.namespaceURI).toBe('http://www.w3.org/1999/xhtml');
    const image = svg?.querySelector('foreignObject img');
    expect(image?.getAttribute('onerror') ?? null).toBeNull();
    expect(image?.getAttribute('src') ?? null).toBeNull();
  });

  it('keeps the math of a label (MathML), without its links', () => {
    const label =
      '<g class="node"><foreignObject width="60" height="24"><div xmlns="http://www.w3.org/1999/xhtml">' +
      '<span class="nodeLabel"><math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mi href="javascript:alert(1)">x</mi><mn>2</mn></msup></math></span></div></foreignObject></g>';
    const svg = placeSvg(svgOf('Math', label), 'ocdiagram11');
    const math = svg?.querySelector('foreignObject math');
    expect(math?.textContent).toBe('x2');
    expect(math?.namespaceURI).toBe('http://www.w3.org/1998/Math/MathML');
    expect(math?.querySelector('mi')?.getAttribute('href') ?? null).toBeNull();
  });

  it("draws Mermaid's black markers in the theme's foreground, other colours as they are", () => {
    const svg = placeSvg(
      svgOf(
        'Label',
        '<marker><path stroke="black" fill="none"/><path fill="BLACK"/><path fill="red"/></marker>',
      ),
      'ocdiagram8',
    );
    const paths = [...(svg?.querySelectorAll('marker path') ?? [])].slice(-3);
    expect(paths.map((path) => [path.getAttribute('stroke'), path.getAttribute('fill')])).toEqual([
      ['currentColor', 'none'],
      [null, 'currentColor'],
      [null, 'red'],
    ]);
  });

  it("draws Mermaid's architecture icons in the theme: the square in the accent, the pictogram in the node colour", () => {
    const icon =
      '<g class="architecture-service"><svg viewBox="0 0 80 80"><g>' +
      '<rect width="80" height="80" style="fill: blue; stroke-width: 0px;"/>' +
      '<path d="m0,0" style="fill: none; stroke: white; stroke-width: 2px;"/>' +
      '<text style="fill: white; font-size: 67px;">?</text>' +
      '</g></svg></g>';
    const svg = placeSvg(svgOf('Label', icon), 'ocdiagram9');
    const styles = [...(svg?.querySelectorAll('svg svg [style]') ?? [])].map((each) =>
      each.getAttribute('style'),
    );
    expect(styles).toEqual([
      'fill: var(--oc-diagram-accent); stroke-width: 0px;',
      'fill: none; stroke: var(--oc-diagram-node); stroke-width: 2px;',
      'fill: var(--oc-diagram-node); font-size: 67px;',
    ]);
  });

  it('nothing of it an SVG: nothing placed', () => {
    expect(cleanSvg('<div>no svg</div>')).toBeUndefined();
    expect(cleanSvg('')).toBeUndefined();
    expect(placeSvg('<script>1</script>', 'x')).toBeUndefined();
  });
});

describe("the diagram's CSS and IDs stay in the diagram (SPEC-CHAT-10, NFR-SEC-06)", () => {
  const ID = 'ocdiagram7';
  const withStyle = (css: string, inner = '') =>
    `<svg xmlns="http://www.w3.org/2000/svg" id="${ID_TOKEN}"><style>${css}</style><g>${inner}</g></svg>`;
  const styleOf = (svg: SVGSVGElement | undefined) =>
    [...(svg?.querySelectorAll('style') ?? [])].map((style) => style.textContent);

  it.each([
    ['the diagram itself', `#${ID}`, true],
    ['an element in it', `#${ID} .node rect`, true],
    ['a child, a state of the root', `#${ID} > g, #${ID}:hover .a`, true],
    ['a sibling within it', `#${ID} .a + .b, #${ID} .a ~ .b`, true],
    ['a string with a comma', `#${ID} [title="a, b"]`, true],
    ['the page', 'body', false],
    ['the root', ':root', false],
    ['everything', '*', false],
    ['the page around it', `html #${ID} .a`, false],
    ['another diagram', '#ocdiagram70 .a', false],
    ['the elements next to it', `#${ID} ~ div`, false],
    ['the element after it', `#${ID}+div`, false],
    ['one of a list outside', `#${ID} .a, [data-oc-id$=permission-deny]`, false],
  ])('a selector of %s: kept %s', (_, selector, kept) => {
    expect(scopedSelector(selector, ID)).toBe(kept);
  });

  it("keeps the diagram's own rules and drops every other one", () => {
    const css = [
      `#${ID} .node{fill:red}`,
      `#${ID} .marker{marker-end:url(#${ID}_end)}`,
      'body{display:none}',
      '[data-oc-id$=permission-deny]{display:none!important}',
      `#${ID} .a{background:url(https://example.com/x.png)}`,
      `@import url("https://example.com/a.css");`,
      `@media all{body{display:none}}`,
      `@media all{#${ID} .b{fill:blue}}`,
      `@font-face{font-family:x;src:url(https://example.com/f.woff)}`,
      `@keyframes oc-pulse{from{opacity:0}}`,
      `@keyframes dash{to{stroke-dashoffset:0}}`,
    ].join('\n');
    const kept = scopedCss(css, ID);
    expect(kept).toContain(`#${ID} .node`);
    expect(kept).toContain(`#${ID}_end`);
    expect(kept).toContain(`#${ID} .b`);
    expect(kept).toContain('dash');
    expect(kept).not.toMatch(/body|permission|example\.com|@import|font-face|oc-pulse/);
    expect(scopedCss('', ID)).toBe('');
  });

  it("removes a style element in a label, anywhere but the root's, and an empty one", () => {
    const label = `<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><span>Plan</span><style>[data-oc-id$=permission-deny]{display:none!important}</style></div></foreignObject><g><style>*{color:red}</style></g>`;
    const svg = placeSvg(withStyle(`#${ID_TOKEN} .node{fill:red}`, label), ID);
    expect(styleOf(svg)).toHaveLength(1);
    expect(svg?.querySelector(':scope > style')?.textContent).toContain(`#${ID} .node`);
    expect(svg?.querySelector('foreignObject span')?.textContent).toBe('Plan');
    // Nothing of it scoped: no style element at all.
    expect(styleOf(placeSvg(withStyle('body{display:none}'), ID))).toEqual([]);
  });

  it('drops a style attribute that loads something, keeps one that does not', () => {
    const svg = placeSvg(
      withStyle(
        '',
        `<rect class="a" style="fill: url(https://example.com/x.png)"/><rect class="b" style="fill: url(#${ID_TOKEN}_g)"/><rect class="c" style="fill: red"/>`,
      ),
      ID,
    );
    expect(svg?.querySelector('.a')?.getAttribute('style')).toBeNull();
    expect(svg?.querySelector('.b')?.getAttribute('style')).toContain(`#${ID}_g`);
    expect(svg?.querySelector('.c')?.getAttribute('style')).toBe('fill: red');
  });

  it("gives a label's HTML no ID, every other ID the diagram's prefix, and its references", () => {
    const inner =
      '<g id="actor0"><rect id="root-0"/></g><use href="#actor0"/><path marker-end="url(#root-0)"/>' +
      `<g id="${ID_TOKEN}-flowchart-A-0" aria-labelledby="actor0 other"></g>` +
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><span id="oc-deny-hint-1" class="nodeLabel oc-card-warning-text" data-oc-id="chat.permission-deny" data-look="neo" for="x">x</span></div></foreignObject>';
    const svg = placeSvg(withStyle('', inner), ID);
    const ids = [...(svg?.querySelectorAll('[id]') ?? [])].map((element) => element.id);
    expect(ids).toEqual([`${ID}-actor0`, `${ID}-root-0`, `${ID}-flowchart-A-0`]);
    expect(svg?.querySelector('use')?.getAttribute('href')).toBe(`#${ID}-actor0`);
    expect(svg?.querySelector('path')?.getAttribute('marker-end')).toBe(`url(#${ID}-root-0)`);
    expect(svg?.querySelector('[aria-labelledby]')?.getAttribute('aria-labelledby')).toBe(
      `${ID}-actor0 other`,
    );
    const label = svg?.querySelector('foreignObject span');
    expect(label?.getAttribute('class')).toBe('nodeLabel');
    expect(label?.getAttribute('data-oc-id')).toBeNull();
    expect(label?.getAttribute('for')).toBeNull();
    // Mermaid's own data attribute stays: its style selects by it.
    expect(label?.getAttribute('data-look')).toBe('neo');
  });

  it('drops a style with a custom property of its own, and a paint attribute that loads', () => {
    const svg = placeSvg(
      withStyle(
        `#${ID_TOKEN} .d { --x: red; } #${ID_TOKEN} .e { fill: var(--x); } #${ID_TOKEN} .f { fill: var(--oc-diagram-node); }`,
        '<rect class="a" style="--x: u\\72 l(https://example.com/x.png); background: var(--x)"/>' +
          '<rect class="b" style="fill: var(--y)"/><rect class="c" style="fill: var(--vscode-foreground)"/>' +
          '<rect class="p" fill="url(https://example.com/p.png)" stroke="u\\72 l(https://example.com/s.png)" filter="url(https://example.com/f.svg#a)" mask="url(data:image/svg+xml,x)" cursor="url(https://example.com/c.cur), auto"/>' +
          `<path class="m" marker-end="url(#${ID_TOKEN}_end)" fill="red"/>`,
      ),
      ID,
    );
    expect(svg?.querySelector('.a')?.getAttribute('style')).toBeNull();
    expect(svg?.querySelector('.b')?.getAttribute('style')).toBeNull();
    expect(svg?.querySelector('.c')?.getAttribute('style')).toBe('fill: var(--vscode-foreground)');
    const paint = svg?.querySelector('.p');
    for (const name of ['fill', 'stroke', 'filter', 'mask', 'cursor']) {
      expect(paint?.getAttribute(name), name).toBeNull();
    }
    expect(svg?.querySelector('.m')?.getAttribute('marker-end')).toBe(`url(#${ID}_end)`);
    expect(svg?.querySelector('.m')?.getAttribute('fill')).toBe('red');
    const css = styleOf(svg).join('\n');
    expect(css).not.toContain('--x');
    expect(css).toContain('var(--oc-diagram-node)');
  });

  it('drops a style and a rule with an escape: a `url()` hidden in the fallback of a page variable', () => {
    const hidden = 'var(--oc-diagram-node, u\\72 l(https://example.com/x.png))';
    const svg = placeSvg(
      withStyle(
        `#${ID_TOKEN} .g { fill: ${hidden}; } #${ID_TOKEN} .h { content: "\\2014"; } #${ID_TOKEN} .k { fill: var(--oc-diagram-node, red); }`,
        `<rect class="a" style="fill: ${hidden}"/><rect class="b" style="fill: var(--oc-diagram-node, red)"/>`,
      ),
      ID,
    );
    expect(svg?.querySelector('.a')?.getAttribute('style')).toBeNull();
    expect(svg?.querySelector('.b')?.getAttribute('style')).toBe(
      'fill: var(--oc-diagram-node, red)',
    );
    const css = styleOf(svg).join('\n');
    expect(css).not.toContain('example.com');
    expect(css).not.toContain('\\');
    expect(css).toContain(`#${ID} .k`);
  });
});

describe('the theme of the diagrams', () => {
  const variables: Record<string, string> = {
    '--oc-diagram-background': '#2b2b2b',
    '--oc-diagram-foreground': '#cccccc',
    '--oc-diagram-node': '#1f1f1f',
    '--oc-diagram-border': '#0078d4',
    '--oc-diagram-accent': '#0078d4',
    '--oc-diagram-muted': '#2b2b2b',
    '--oc-diagram-error': '#f14c4c',
    '--oc-diagram-scale-0': '#59a4f9',
    '--oc-diagram-scale-1': '#89d185',
    '--oc-diagram-scale-2': '#cca700',
    '--oc-diagram-scale-3': '#d18616',
    '--oc-diagram-scale-4': '#b180d7',
    '--oc-diagram-scale-5': '#f14c4c',
    '--vscode-font-family': 'system-ui',
    '--vscode-font-size': '13px',
  };

  it('sets the colours of every diagram type from the variables, and the font', () => {
    const theme = diagramTheme((name) => variables[name] ?? '', true);
    expect(theme.variables).toMatchObject({
      darkMode: true,
      fontFamily: 'system-ui',
      fontSize: '13px',
      background: '#2b2b2b',
      primaryColor: '#1f1f1f',
      primaryTextColor: '#cccccc',
      primaryBorderColor: '#0078d4',
      lineColor: '#cccccc',
      cScale0: '#59a4f9',
      cScale6: '#59a4f9',
      pie1: '#59a4f9',
      pie12: '#f14c4c',
      git7: '#89d185',
    });
    // Every colour the theme sets is one of the variables' values.
    const values = new Set(Object.values(variables));
    for (const [name, value] of Object.entries(theme.variables)) {
      if (typeof value === 'string' && name !== 'fontFamily' && name !== 'fontSize') {
        expect(values.has(value), `${name}: ${value}`).toBe(true);
      }
    }
  });

  it('a label on a colour of the scale is the background or foreground that reads better', () => {
    expect(labelOn('#ffffff', '#000000', '#eeeeee')).toBe('#000000');
    expect(labelOn('#000000', '#000000', '#ffffff')).toBe('#ffffff');
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21);
    expect(contrast('not a colour', '#ffffff')).toBe(1);
    expect(contrast('rgb(0, 0, 0)', '#fff')).toBeCloseTo(21);
  });

  it('leaves to Mermaid what the theme leaves empty; another theme is another key', () => {
    const empty = diagramTheme(() => '', false);
    expect(empty.variables).toEqual({ darkMode: false });
    expect(diagramTheme((name) => variables[name] ?? '', true).key).not.toBe(empty.key);
  });
});

describe('logs nothing', () => {
  it('a diagram writes nothing to the console', async () => {
    const spy = vi.spyOn(console, 'log');
    const { container } = answer(fence('broken'));
    await waitFor(() => expect(diagrams(container)[0]?.dataset.ocState).toBe('invalid'));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
