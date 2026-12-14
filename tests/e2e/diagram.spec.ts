// SPEC-CHAT-10, SPEC-CHAT-11 (issue 390): Mermaid diagrams on the real chat page, with its content
// security policy and the release bundle, where Mermaid comes as chunks. What jsdom cannot do: Mermaid
// draws, the chunks load under the page's nonce, the SVG is cleaned, the theme's colours reach the
// diagram, a theme change draws it again, and the limits, states and commands of the block. The
// `diagram` fixture of fixtures.ts adds the checks every state gets: axe, the icons, the loud palette.
import { expect, type Page, test } from '@playwright/test';
import type { ViewMessage } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { computedOf, contrastRatio, parseComputed, type Rgba, strayColours } from './colors';
import { deStrings, init, user } from './fixtures';
import { type Chat, openChat } from './harness';
import { DARK_MODERN, HC_DARK, HC_LIGHT, LIGHT_MODERN, LOUD, PALETTE } from './themes';

/** Mermaid loads and draws in the page: more time than a plain state. */
const DRAWN = 30_000;

const fence = (body: string) => `\`\`\`mermaid\n${body}\n\`\`\``;

const answer = (id: string, text: string, state: 'done' | 'streaming' = 'done'): ViewMessage => ({
  id,
  role: 'assistant',
  parts: [{ kind: 'text', text, state }],
});

const show = (chat: Chat, messages: ViewMessage[]) => chat.send(init({ messages }));

const DIAGRAM = '[data-oc-id="chat.diagram"]';
const diagrams = (page: Page) => page.locator(DIAGRAM);

/**
 * Brings each of the `count` diagrams into view, one after the other, and waits until it is no
 * longer waiting to be drawn: a diagram is drawn only once it comes into view.
 */
async function drawAll(page: Page, count: number): Promise<void> {
  await expect(diagrams(page)).toHaveCount(count);
  for (let index = 0; index < count; index += 1) {
    const block = diagrams(page).nth(index);
    await block.scrollIntoViewIfNeeded();
    await expect(block).not.toHaveAttribute('data-oc-state', 'rendering', { timeout: DRAWN });
  }
}

/** The states of the diagrams, in order. */
const states = (page: Page) =>
  diagrams(page).evaluateAll((all) => all.map((each) => each.getAttribute('data-oc-state')));

/**
 * What no diagram may cause: errors, requests out of the page, violations, and what Mermaid leaves
 * in the page of its renders (its measuring elements, with IDs of the diagram).
 */
async function expectClean(chat: Chat): Promise<void> {
  expect(await chat.violations(), 'content security policy violations').toEqual([]);
  expect(chat.errors, 'console errors').toEqual([]);
  expect(chat.foreign, 'requests outside the webview origin').toEqual([]);
  await expect(chat.page.locator('body > [id*="diagram"]'), "Mermaid's leftovers").toHaveCount(0);
}

/** Every diagram type the plan names, and a label with math (KaTeX): name, source, a label. */
const TYPES: [string, string, string][] = [
  [
    'flowchart',
    'flowchart TD\n  A[Start] --> B{Is it?}\n  B -->|Yes| C[OK]\n  B -->|No| D[End]',
    'Is it?',
  ],
  [
    'sequence',
    'sequenceDiagram\n  Alice->>John: Hello John\n  John-->>Alice: Hi Alice\n  Note over Alice,John: A note',
    'Hello John',
  ],
  ['class', 'classDiagram\n  Animal <|-- Duck\n  Animal : +int age\n  Duck : +swim()', 'Animal'],
  ['state', 'stateDiagram-v2\n  [*] --> Still\n  Still --> Moving\n  Moving --> [*]', 'Moving'],
  [
    'er',
    'erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER ||--|{ LINE-ITEM : contains',
    'CUSTOMER',
  ],
  [
    'gantt',
    'gantt\n  dateFormat YYYY-MM-DD\n  title A plan\n  section A\n  Task one :a1, 2026-01-01, 3d\n  Task two :after a1, 2d',
    'Task one',
  ],
  ['pie', 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85\n  "Rats" : 15', 'Dogs'],
  ['mindmap', 'mindmap\n  root((Root))\n    A\n      A1\n    B', 'Root'],
  [
    'architecture',
    'architecture-beta\n  group api(cloud)[API]\n  service db(database)[Database] in api\n  service server(server)[Server] in api\n  db:L -- R:server',
    'Database',
  ],
  ['math', 'flowchart LR\n  A["$$x^2$$"] --> B["$$\\sqrt{y}$$"]', 'x'],
];

/** A chain of `count` nodes: `count - 1` edges. */
const chain = (count: number) =>
  `flowchart TD\n${Array.from({ length: count - 1 }, (_, index) => `  N${String(index)} --> N${String(index + 1)}`).join('\n')}`;

/** A small diagram with a comment that makes its source exactly `length` characters long. */
const padded = (length: number) => {
  const head = 'flowchart TD\n  A --> B\n%% ';
  return head + 'x'.repeat(length - head.length);
};

test.describe('Mermaid diagrams (SPEC-CHAT-10)', () => {
  test.describe.configure({ timeout: 180_000 });

  test('Mermaid loads as chunks under the page nonce; every type draws without a violation (SPEC-CHAT-11)', async ({
    page,
  }) => {
    const chunks: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/chunks/')) chunks.push(path);
    });
    const chat = await openChat(page, DARK_MODERN);
    await show(chat, [user('msg_u', 'Draw'), answer('msg_a', 'No diagram here.')]);
    await expect(page.locator('[data-oc-id="chat.md-paragraph"]')).toHaveCount(1);
    const before = chunks.length;
    await show(chat, [
      user('msg_u', 'Draw'),
      answer('msg_a', TYPES.map(([, body]) => fence(body)).join('\n\nNext:\n\n')),
    ]);
    await drawAll(page, TYPES.length);
    expect(await states(page), TYPES.map(([name]) => name).join(', ')).toEqual(
      TYPES.map(() => 'rendered'),
    );
    // Each shows its labels: text in SVG `text` or HTML in `foreignObject`, not only shapes. The
    // diagram's own SVG only, not the icons drawn in it (architecture).
    const texts = await page
      .locator('[data-oc-id="chat.diagram-svg"] > svg')
      .evaluateAll((all) =>
        all.map((svg) =>
          [...svg.querySelectorAll('text, foreignObject')]
            .map((each) => each.textContent ?? '')
            .join(' '),
        ),
      );
    TYPES.forEach(([name, , label], index) => {
      expect(texts[index], name).toContain(label);
    });
    // Mermaid itself came later, as chunks of the page's origin, when the first diagram needed it.
    expect(chunks.length).toBeGreaterThan(before);
    await expectClean(chat);
  });

  test('each type in an answer of its own, one after the other: Mermaid leaves nothing in the page', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    for (const [name, body] of TYPES) {
      await show(chat, [answer(`msg_${name}`, fence(body))]);
      await drawAll(page, 1);
      expect(await states(page), name).toEqual(['rendered']);
    }
    await expectClean(chat);
  });

  test('script in a label or a link: nothing runs, no handler and no link out in the DOM (AC-5)', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const attacks = [
      'flowchart TD\n  A["<img src=x onerror=window.__ran=1>"] --> B',
      'flowchart TD\n  A["<img src=https://example.com/x.png> <video src=x></video>"] --> B',
      'flowchart TD\n  A --> B\n  click A "javascript:window.__ran=2"',
      'flowchart TD\n  A --> B\n  click A call alert(1)',
      'flowchart TD\n  A["<a href=\'https://example.com\'>link</a>"] --> B',
      'flowchart TD\n  A --> B\n  click B href "https://example.com" _blank',
      '%%{init: {"securityLevel": "loose", "themeCSS": "* { background: url(https://example.com/x) }"}}%%\nflowchart TD\n  A["<img src=x onerror=window.__ran=3>"] --> B',
    ];
    await page.evaluate(() => {
      window.alert = () => {
        (window as unknown as { __ran?: number }).__ran = 4;
      };
    });
    await show(chat, [answer('msg_a', attacks.map(fence).join('\n\n'))]);
    await drawAll(page, attacks.length);
    // Click every node: a handler Mermaid binds in its `loose` mode must not exist.
    for (const node of await page.locator('[data-oc-id="chat.diagram-svg"] .node').all()) {
      await node.click({ force: true });
    }
    expect(await page.evaluate(() => (window as unknown as { __ran?: number }).__ran)).toBe(
      undefined,
    );
    const found = await page.locator(DIAGRAM).evaluateAll((blocks) => {
      const bad: string[] = [];
      for (const block of blocks) {
        for (const element of block.querySelectorAll('*')) {
          if (element.localName === 'script') bad.push('script');
          for (const attribute of element.attributes) {
            const name = attribute.name.toLowerCase();
            if (name.startsWith('on')) bad.push(`${element.localName} ${name}`);
            if (/(^|:)href$|^src$/.test(name) && !attribute.value.startsWith('#')) {
              bad.push(`${element.localName} ${name}=${attribute.value}`);
            }
          }
        }
      }
      return bad;
    });
    expect(found).toEqual([]);
    await expectClean(chat);
  });

  for (const [label, body, state] of [
    ['1 node', 'flowchart TD\n  A', 'rendered'],
    ['200 nodes', chain(200), 'rendered'],
    ['5,000 nodes', chain(5000), 'too-large'],
    ['50,000 characters', padded(50_000), 'rendered'],
    ['50,001 characters', padded(50_001), 'too-large'],
  ] as const) {
    test(`a diagram of ${label}: ${state}`, async ({ page }) => {
      const chat = await openChat(page, DARK_MODERN);
      await show(chat, [answer('msg_a', fence(body))]);
      await drawAll(page, 1);
      expect(await states(page)).toEqual([state]);
      if (state === 'too-large') {
        await expect(page.locator('[data-oc-id="chat.diagram-notice"]')).toHaveText(
          'This diagram is too large to draw.',
        );
        await expect(page.locator('[data-oc-id="chat.diagram-source"]')).toHaveText(body);
      } else {
        // No wider than the answer (a wider diagram scrolls sideways in its box), as high as drawn.
        const box = await page.locator('[data-oc-id="chat.diagram-svg"]').evaluate((element) => {
          const svg = element.querySelector('svg')?.getBoundingClientRect();
          const block = element.closest('[data-oc-id="chat.diagram"]')?.getBoundingClientRect();
          return {
            fits: element.getBoundingClientRect().width <= (block?.width ?? 0) + 0.5,
            tall: (svg?.height ?? 0) <= element.clientHeight + 0.5,
          };
        });
        expect(box).toEqual({ fits: true, tall: true });
      }
      await expectClean(chat);
    });
  }

  test('invalid: its source and the message, no empty box (AC-3)', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    const body = 'flowchart TD\n  A[unclosed --> B';
    await show(chat, [answer('msg_a', fence(body))]);
    await drawAll(page, 1);
    expect(await states(page)).toEqual(['invalid']);
    await expect(page.locator('[data-oc-id="chat.diagram-notice"]')).toContainText(
      'Diagram could not be rendered: ',
    );
    await expect(page.locator('[data-oc-id="chat.diagram-source"]')).toHaveText(body);
    await expect(page.locator('[data-oc-id="chat.diagram-svg"]')).toHaveCount(0);
    await expectClean(chat);
  });

  test('streaming: the source and the notice, drawn as soon as its fence closes (AC-2)', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    await show(chat, [answer('msg_a', '```mermaid\nflowchart TD\n  A --> B', 'streaming')]);
    await expect(diagrams(page)).toHaveAttribute('data-oc-state', 'writing');
    await expect(page.locator('[data-oc-id="chat.diagram-notice"]')).toHaveText(
      'Diagram is still being written.',
    );
    // The closing fence arrives while the part still streams: drawn.
    await show(chat, [answer('msg_a', fence('flowchart TD\n  A --> B'), 'streaming')]);
    await expect(diagrams(page)).toHaveAttribute('data-oc-state', 'rendered', { timeout: DRAWN });
    await expect(page.locator('[data-oc-id="chat.diagram-notice"]')).toHaveCount(0);
    await expectClean(chat);
  });

  test('0, 1 and 10 diagrams in an answer, each with IDs of its own', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    for (const count of [0, 1, 10]) {
      const text = Array.from({ length: count }, (_, index) =>
        fence(`flowchart LR\n  A${String(index)}[Start] --> B${String(index)}[End]`),
      ).join('\n\n');
      await show(chat, [answer(`msg_${String(count)}`, `Diagrams: ${String(count)}\n\n${text}`)]);
      await drawAll(page, count);
      expect(await states(page)).toEqual(Array.from({ length: count }, () => 'rendered'));
      const ids = await page
        .locator('[data-oc-id="chat.diagram-svg"] [id]')
        .evaluateAll((all) => all.map((element) => element.id));
      expect(ids.length - new Set(ids).size, 'IDs used twice').toBe(0);
    }
    await expectClean(chat);
  });

  test('100 diagrams in 1,000 messages: only those in view are drawn', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    const messages: ViewMessage[] = Array.from({ length: 1000 }, (_, index) =>
      index % 10 === 9
        ? answer(`msg_${String(index)}`, fence(`flowchart LR\n  X${String(index)} --> Y`))
        : user(`msg_${String(index)}`, `message ${String(index)}`),
    );
    await show(chat, messages);
    await expect(diagrams(page).last()).toHaveAttribute('data-oc-state', 'rendered', {
      timeout: DRAWN,
    });
    // Once drawn: a frame and a layout within 5 s (issue #115).
    const started = Date.now();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            void document.body.getBoundingClientRect();
            resolve();
          });
        }),
    );
    expect(Date.now() - started, 'a frame and a layout').toBeLessThan(5000);
    // Only the diagrams in the history's window are in the page, and only those in view drawn.
    expect(await diagrams(page).count()).toBeLessThan(100);
    expect(await page.locator(`${DIAGRAM}[data-oc-state="rendered"]`).count()).toBeGreaterThan(0);
    await expectClean(chat);
  });

  test('Copy source copies exactly the fence; Show source; keyboard only (AC-4)', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const body = 'flowchart TD\n  A["a &amp; <b>"] --> B\n\n  %% end';
    await show(chat, [answer('msg_a', fence(body))]);
    await drawAll(page, 1);
    await page.locator('[data-oc-id="chat.diagram-copy"]').focus();
    await page.keyboard.press('Enter');
    const posted = async () =>
      (await chat.posted()) as { command?: string; text?: string; block?: string }[];
    expect((await posted()).filter((each) => each.command === 'opencode.chat.copyCode')).toEqual([
      { type: 'command', command: 'opencode.chat.copyCode', sessionID: 'ses_e2e', text: body },
    ]);
    await expect(page.locator('[data-oc-id="chat.diagram-copy"]')).toHaveAttribute(
      'data-oc-state',
      'copied',
    );
    // Show source: the button posts its command, the host runs it back in the page.
    await page.keyboard.press('Tab');
    await expect(page.locator('[data-oc-id="chat.diagram-toggle"]')).toBeFocused();
    await page.keyboard.press('Enter');
    const toggle = (await posted()).find(
      (each) => each.command === 'opencode.chat.toggleDiagramSource',
    );
    expect(toggle?.block).toMatch(/^ocdiagram\d+$/);
    await chat.send({
      type: 'run',
      protocol: PROTOCOL,
      action: 'toggleDiagramSource',
      block: toggle?.block ?? '',
    });
    const button = page.locator('[data-oc-id="chat.diagram-toggle"]');
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-oc-id="chat.diagram-source"]')).toHaveText(body);
    // From the Command Palette: no block, the focused diagram.
    await expect(button).toBeFocused();
    await chat.send({ type: 'run', protocol: PROTOCOL, action: 'toggleDiagramSource' });
    await expect(button).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('[data-oc-id="chat.diagram-svg"] svg')).toHaveCount(1);
    await expectClean(chat);
  });

  test('German texts', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await chat.send(
      init({
        language: 'de',
        strings: deStrings,
        messages: [
          answer('msg_a', fence('flowchart TD\n  A[unclosed --> B')),
          answer('msg_b', '```mermaid\nflowchart TD', 'streaming'),
        ],
      }),
    );
    await drawAll(page, 2);
    await expect(page.locator('[data-oc-id="chat.diagram-notice"]')).toHaveText([
      /^Das Diagramm konnte nicht gezeichnet werden: /,
      'Das Diagramm wird noch geschrieben.',
    ]);
    await expect(page.getByRole('button', { name: 'Quelltext kopieren' })).toHaveCount(2);
    await expect(page.locator('[data-oc-id="chat.diagram-language"]').first()).toHaveText(
      'Mermaid',
    );
  });
});

/** The fill of the first node's shape and the colour of its label, as the browser computes them. */
async function nodeColours(page: Page): Promise<{ fill: string; label: string }> {
  return page
    .locator('[data-oc-id="chat.diagram-svg"] .node')
    .first()
    .evaluate((node) => {
      const shape = node.querySelector('rect, polygon, circle, path');
      const html = node.querySelector('.nodeLabel');
      const text = node.querySelector('text');
      return {
        fill: shape ? getComputedStyle(shape).fill : '',
        // A label there is, drawn: none would fail the test (no colour to read).
        label: html ? getComputedStyle(html).color : text ? getComputedStyle(text).fill : '',
      };
    });
}

const rgba = (value: string): Rgba => {
  const colour = parseComputed(value);
  if (!colour) throw new Error(`not a colour: ${value}`);
  return colour;
};

test.describe('Mermaid diagrams in the themes (SPEC-CHAT-10 AC-1)', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const theme of [DARK_MODERN, LIGHT_MODERN, HC_DARK, HC_LIGHT]) {
    test(`${theme.name}: a node in the editor's colours, its label reads (4.5:1)`, async ({
      page,
    }) => {
      const chat = await openChat(page, theme);
      await show(chat, [answer('msg_a', fence('flowchart TD\n  A[Start] --> B[End]'))]);
      await drawAll(page, 1);
      const { fill, label } = await nodeColours(page);
      const editor = computedOf(theme.variables['--vscode-editor-background'] ?? '#000000');
      expect(rgba(fill)).toEqual(editor);
      expect(contrastRatio(rgba(label), rgba(fill)), `${label} on ${fill}`).toBeGreaterThanOrEqual(
        4.5,
      );
      await expectClean(chat);
    });
  }

  test('a theme change draws the diagram again in the new colours', async ({ page }) => {
    const chat = await openChat(page, DARK_MODERN);
    await show(chat, [answer('msg_a', fence('flowchart TD\n  A[Start] --> B[End]'))]);
    await drawAll(page, 1);
    const dark = await nodeColours(page);
    // What VS Code does: the new theme's variables on the root, its kind on `body`, then `theme`.
    await page.evaluate(
      ({ variables, classes }) => {
        for (const [name, value] of Object.entries(variables)) {
          document.documentElement.style.setProperty(name, value);
        }
        document.body.classList.remove('vscode-dark');
        document.body.classList.add(...classes);
      },
      { variables: LIGHT_MODERN.variables, classes: LIGHT_MODERN.bodyClasses },
    );
    await chat.send({ type: 'theme', protocol: PROTOCOL, theme: 'light' });
    await expect
      .poll(async () => (await nodeColours(page)).fill, { timeout: DRAWN })
      .not.toBe(dark.fill);
    const light = await nodeColours(page);
    expect(rgba(light.fill)).toEqual(
      computedOf(LIGHT_MODERN.variables['--vscode-editor-background'] ?? '#ffffff'),
    );
    expect(contrastRatio(rgba(light.label), rgba(light.fill))).toBeGreaterThanOrEqual(4.5);
    await expectClean(chat);
  });

  test('the loud palette: every type draws only in colours of the theme', async ({ page }) => {
    const chat = await openChat(page, LOUD);
    await show(chat, [answer('msg_a', TYPES.map(([, body]) => fence(body)).join('\n\n'))]);
    await drawAll(page, TYPES.length);
    const stray = strayColours(await chat.colours(), PALETTE);
    expect(stray).toEqual([]);
    await expectClean(chat);
  });
});
