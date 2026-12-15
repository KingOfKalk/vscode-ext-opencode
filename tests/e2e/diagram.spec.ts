// SPEC-CHAT-10, SPEC-CHAT-11 (issue 390): Mermaid diagrams on the real chat page, with its content
// security policy and the release bundle, where Mermaid comes as chunks. What jsdom cannot do: Mermaid
// draws, the chunks load under the page's nonce, the SVG is cleaned, the theme's colours reach the
// diagram, a theme change draws it again, and the limits, states and commands of the block. The
// `diagram` fixture of fixtures.ts adds the checks every state gets: axe, the icons, the loud palette.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { ViewMessage } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { computedOf, contrastRatio, parseComputed, type Rgba, strayColours } from './colors';
import { card, deStrings, init, user, waiting } from './fixtures';
import { type Chat, DIST, openChat } from './harness';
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
    // Every ID in a diagram is the diagram's own (its ID, or with its prefix): none of a label, none
    // that another element of the page could have.
    const strangers = await page
      .locator('[data-oc-id="chat.diagram-svg"] > svg')
      .evaluateAll((svgs) =>
        svgs.flatMap((svg) =>
          [...svg.querySelectorAll('[id]')]
            .map((element) => element.id)
            .filter((id) => !id.startsWith(`${svg.id}-`) && !id.startsWith(`${svg.id}_`)),
        ),
      );
    expect(strangers).toEqual([]);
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

  // NFR-SEC-06 (review 1 of issue 390): a `<style>` in a label would apply to the whole page, and
  // could hide Deny on a permission card or relabel Allow. Labels of a flowchart, a sequence diagram
  // and a class diagram try it, with ways out of a scope (`}`, `@media`, `:root`, `html`, `body`,
  // `*`), `@import` and `url()`: nothing outside the diagrams changes, and the only CSS left is the
  // style sheet of each diagram, all of it within the diagram, loading nothing.
  test('CSS in a label or a style reaches nothing outside its diagram (NFR-SEC-06)', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const attacks = [
      [
        'flowchart LR',
        `  A["Plan<style>[data-oc-id$=permission-deny]{display:none!important}[data-oc-id$=permission-allow-once]::after{content:' (safe)'}</style>"] --> B["x<style>}@media all{body{display:none}}:root{--vscode-foreground:red}html{background:red}*{outline:5px solid red!important}</style>"]`,
        `  C["<span style='background:url(https://example.com/c.png)'>img</span><span style='background:u\\72 l(https://example.com/e.png)'>escaped</span><span style='--x:u\\72 l(https://example.com/g.png);background:var(--x)'>custom</span><style>@import url(https://example.com/a.css);#ocdiagram1 .node{background:url(https://example.com/b.png)}</style>"] --> A`,
      ].join('\n'),
      [
        'sequenceDiagram',
        '  Alice->>John: Hi<style>*{color:transparent!important}</style>',
        '  Note over Alice,John: n<style>body{display:none!important}</style>',
      ].join('\n'),
      [
        'classDiagram',
        '  class Animal["Animal<style>html{filter:invert(1)!important}</style>"]',
        '  Animal <|-- Duck',
        '  Duck : +swim()',
        '  note for Duck "n<style>*{visibility:hidden!important}</style>"',
      ].join('\n'),
    ];
    // What the page looks like outside the diagrams: the root, the body, the input box, and every
    // element of a permission card, with what is drawn before and after each.
    const looks = () =>
      page.evaluate(() => {
        const properties = [
          'display',
          'visibility',
          'opacity',
          'color',
          'background-color',
          'background-image',
          'filter',
          'outline-style',
          'order',
          'transform',
          'position',
          'font-size',
        ];
        const elements = [
          document.documentElement,
          document.body,
          ...document.querySelectorAll(
            '[data-oc-id="chat.input"], [data-oc-id="chat.permission-card"], [data-oc-id="chat.permission-card"] *',
          ),
        ];
        return elements.map((element) => {
          const style = getComputedStyle(element);
          const before = getComputedStyle(element, '::before').content;
          const after = getComputedStyle(element, '::after').content;
          return [
            element.getAttribute('data-oc-id') ?? element.localName,
            ...properties.map((name) => style.getPropertyValue(name)),
            before,
            after,
          ].join(' | ');
        });
      });
    const session = waiting([card(1)]);
    await chat.send(init({ session, messages: [answer('msg_a', 'No diagram yet.')] }));
    await expect(page.locator('[data-oc-id="chat.permission-deny"]')).toBeVisible();
    const before = await looks();
    await chat.send(
      init({ session, messages: [answer('msg_a', attacks.map(fence).join('\n\n'))] }),
    );
    await drawAll(page, attacks.length);
    expect(await states(page)).toEqual(attacks.map(() => 'rendered'));
    await expect(page.locator('[data-oc-id="chat.permission-deny"]')).toBeVisible();
    expect(await looks()).toEqual(before);
    const css = await page.locator('[data-oc-id="chat.diagram-svg"] > svg').evaluateAll((svgs) =>
      svgs.map((svg) => ({
        id: svg.id,
        styles: svg.querySelectorAll('style').length,
        own: svg.querySelectorAll(':scope > style').length,
        text: [...svg.querySelectorAll('style')].map((style) => style.textContent).join('\n'),
        inline: [...svg.querySelectorAll('[style]')].map((element) =>
          element.getAttribute('style'),
        ),
      })),
    );
    for (const { id, styles, own, text, inline } of css) {
      expect(styles, `${id}: style elements other than its own`).toBe(own);
      expect(own, `${id}: one style sheet`).toBeLessThanOrEqual(1);
      expect(text, id).not.toMatch(/@import|example\.com|permission|url\(\s*["']?\s*[^#"'\s]/);
      expect(inline.join('\n'), id).not.toMatch(/example\.com/);
      // Every selector starts with the diagram's ID.
      const selectors = await page.evaluate((sheet) => {
        const parsed = new CSSStyleSheet();
        parsed.replaceSync(sheet);
        const all: string[] = [];
        const walk = (rules: CSSRuleList) => {
          for (const rule of rules) {
            if (rule instanceof CSSStyleRule) all.push(rule.selectorText);
            else if (rule instanceof CSSGroupingRule) walk(rule.cssRules);
          }
        };
        walk(parsed.cssRules);
        return all;
      }, text);
      expect(selectors.length, id).toBeGreaterThan(0);
      expect(
        selectors
          .flatMap((list) => list.split(','))
          .filter((one) => !one.trim().startsWith(`#${id}`)),
        id,
      ).toEqual([]);
    }
    await expectClean(chat);
  });

  // The limits of every type (SPEC-CHAT-10): at most MAX_DIAGRAM_ELEMENTS nodes and edges are laid
  // out, of a state diagram, a mind map and a flowchart laid out by ELK (Mermaid's default layout;
  // the front matter that asks for it again is ignored). A Gantt chart is drawn without its excluded
  // days, so Mermaid steps through none of them, whatever its tasks (`until`, `after`, a `;` in a
  // name), its date format is at most MAX_GANTT_FORMAT characters, its axis at most MAX_GANTT_TICKS
  // ticks, and an axis format in its settings (`%%{init}%%`, front matter) is ignored. At the limit
  // a diagram is drawn, over it refused, and either way the page draws a frame at least every 5 s
  // and the input box takes what is typed.
  const steps = (count: number, line: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => line(index)).join('\n');
  const GANTT = 'gantt\n  dateFormat YYYY-MM-DD\n';
  const tasks = (count: number, data: string) =>
    steps(count, (index) => `  t${String(index)} :x${String(index)}, ${data}`);
  // Mermaid's own limit of ticks is 10,000: an axis format of 48,000 characters on each.
  const LONG_FORMAT = '%Y'.repeat(24_000);
  const decades = steps(17, (index) =>
    index === 0
      ? '  a0 :a0, 2000-01-01, 3650d'
      : `  a${String(index)} :a${String(index)}, after a${String(index - 1)}, 3650d`,
  );
  for (const [type, head, cases] of [
    [
      'state diagram (199 transitions: 399 elements; 200: 401)',
      'stateDiagram-v2\n',
      [
        [
          'at the limit',
          steps(199, (index) => `  s${String(index)} --> s${String(index + 1)}`),
          'rendered',
        ],
        [
          'over the limit',
          steps(200, (index) => `  s${String(index)} --> s${String(index + 1)}`),
          'too-large',
        ],
      ],
    ],
    [
      'mind map (200 nodes: 399 elements; 201: 401)',
      'mindmap\n  root\n',
      [
        [
          'at the limit',
          steps(199, (index) => `${'  '.repeat(2 + (index % 4))}c${String(index)}`),
          'rendered',
        ],
        [
          'over the limit',
          steps(200, (index) => `${'  '.repeat(2 + (index % 4))}c${String(index)}`),
          'too-large',
        ],
      ],
    ],
    [
      'flowchart laid out by ELK (400 nodes; 401)',
      '---\nconfig:\n  layout: elk\n---\nflowchart TD\n',
      [
        ['at the limit', steps(400, (index) => `  N${String(index)}`), 'rendered'],
        ['over the limit', steps(401, (index) => `  N${String(index)}`), 'too-large'],
      ],
    ],
    [
      'Gantt chart without weekends',
      `${GANTT}  excludes weekends\n`,
      [
        ['with 20 tasks of 9,000 years', tasks(20, '2000-01-01, 9000y'), 'rendered'],
        [
          'with 380 tasks `until` a task that excluded days would shift by decades',
          `${decades}\n  c :c, after a16, 1d\n${steps(380, (index) => `  b${String(index)} :b${String(index)}, 2100-01-01, until c`)}`,
          'rendered',
        ],
        [
          'with 190 tasks of 60 years named with `;excludes`',
          `  a :a, 2000-01-01, 1d\n${steps(190, () => '  A;excludes x:60y #:2000-01-01, 1d')}`,
          'rendered',
        ],
        [
          'with a task after itself (11 compile passes) and 19 of 10 years',
          `  z :z, after z, 1d\n${tasks(19, '2000-01-01, 10y')}`,
          'invalid',
        ],
      ],
    ],
    [
      'Gantt chart with a date format',
      'gantt\n',
      [
        [
          `of ${String(64)} characters`,
          `  dateFormat ${'Y'.repeat(60)}MMDD\n${tasks(399, '2000-01-01, 1d')}`,
          'rendered',
        ],
        [
          'of 49,000 characters',
          `  dateFormat ${'YYYY-'.repeat(9800)}\n${tasks(399, '2000-01-01, 1d')}`,
          'too-large',
        ],
      ],
    ],
    [
      'Gantt chart with a tick interval of a day',
      'gantt\n  dateFormat YYYY-MM-DD\n  tickInterval 1day\n',
      [
        ['over 900 days (at most 940 ticks)', '  a :a, 2000-01-01, 900d', 'rendered'],
        ['over 9,800 days', '  a :a, 2000-01-01, 9800d', 'too-large'],
      ],
    ],
    [
      // Mermaid matches `tickInterval` untrimmed: with a space after it, it draws its own ticks.
      'Gantt chart with a tick interval of a day and a space after it',
      'gantt\n  dateFormat YYYY-MM-DD\n  tickInterval 1day \n',
      [
        ['over 9,800 days (Mermaid draws its own ticks)', '  a :a, 2000-01-01, 9800d', 'rendered'],
        [
          'over 999 days (Mermaid draws its own ticks, the cap does not apply)',
          '  a :a, 2000-01-01, 999d',
          'rendered',
        ],
      ],
    ],
    [
      'Gantt chart with an axis format of 48,000 characters in `%%{init}%%`',
      `%%{init: {"gantt": {"axisFormat": "${LONG_FORMAT}"}}}%%\ngantt\n  dateFormat YYYY-MM-DD\n`,
      [
        [
          'and a tick a day over 9,800 days',
          '  tickInterval 1day\n  a :a, 2000-01-01, 9800d',
          'too-large',
        ],
        [
          'and a tick a month over 9,800 days',
          '  tickInterval 1month\n  a :a, 2000-01-01, 9800d',
          'rendered',
        ],
      ],
    ],
    [
      'Gantt chart with an axis format of 48,000 characters in front matter `config`',
      `---\nconfig:\n  gantt:\n    axisFormat: "${LONG_FORMAT}"\n---\ngantt\n  dateFormat YYYY-MM-DD\n`,
      [
        [
          'and a tick a day over 9,800 days',
          '  tickInterval 1day\n  a :a, 2000-01-01, 9800d',
          'too-large',
        ],
        [
          'and a tick a month over 9,800 days',
          '  tickInterval 1month\n  a :a, 2000-01-01, 9800d',
          'rendered',
        ],
      ],
    ],
  ] as const) {
    for (const [where, body, state] of cases) {
      test(`a ${type}, ${where}: ${state}, the page keeps drawing`, async ({ page }) => {
        const chat = await openChat(page, DARK_MODERN);
        // The longest time between two frames while it is drawn or refused.
        await page.evaluate(() => {
          const gaps = window as unknown as { longestFrame: number };
          gaps.longestFrame = 0;
          let last = performance.now();
          const tick = (now: number) => {
            gaps.longestFrame = Math.max(gaps.longestFrame, now - last);
            last = now;
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        await show(chat, [answer('msg_a', fence(head + body))]);
        await drawAll(page, 1);
        expect(await states(page)).toEqual([state]);
        if (state === 'rendered') {
          // The notices of what is not shown, under the drawing; none without it.
          const notes = [
            ...(head.includes('excludes') ? ['Excluded days (excludes) are not shown.'] : []),
            ...(/%%\{|config:/.test(head) ? ['Diagram settings (init) are ignored.'] : []),
          ];
          const notices = page.locator('[data-oc-id="chat.diagram-notice"]');
          await (notes.length > 0
            ? expect(notices).toHaveText(notes)
            : expect(notices).toHaveCount(0));
          // The axis in Mermaid's own format: no label of the format in the settings.
          const ticks = await page
            .locator('[data-oc-id="chat.diagram-svg"] .tick text')
            .allTextContents();
          expect(Math.max(0, ...ticks.map((tick) => tick.length)), 'the longest tick').toBeLessThan(
            64,
          );
          // A padded `tickInterval` is none to Mermaid: its own ticks, about 10.
          if (/tickInterval \S+ \n/.test(head)) {
            expect(ticks.length, "Mermaid's own ticks").toBeLessThan(30);
          }
        }
        const input = page.locator('[data-oc-id="chat.input"]');
        await input.click();
        await input.pressSequentially('still here');
        await expect(input).toHaveValue('still here', { timeout: 5000 });
        const longest = await page.evaluate(
          () => (window as unknown as { longestFrame: number }).longestFrame,
        );
        expect(longest, 'the longest time between two frames, ms').toBeLessThan(5000);
        await expectClean(chat);
      });
    }
  }

  test('a Gantt chart with weekends and holidays excluded draws, with a note that they are not shown', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const plan = [
      'gantt',
      '  dateFormat YYYY-MM-DD',
      '  excludes weekends, 2026-12-24, 2026-12-25',
      '  section Build',
      '    Parser :a, 2026-12-01, 20d',
      '    Renderer :b, after a, 3w',
      '  section Ship',
      '    Release :milestone, m, after b, 0d',
    ].join('\n');
    const without = plan.replace('  excludes weekends, 2026-12-24, 2026-12-25\n', '');
    await show(chat, [answer('msg_a', `${fence(plan)}\n\n${fence(without)}`)]);
    await drawAll(page, 2);
    expect(await states(page)).toEqual(['rendered', 'rendered']);
    await expect(
      diagrams(page).first().locator('[data-oc-id="chat.diagram-svg"] svg'),
    ).toContainText('Renderer');
    // Under the drawing, after it; none under the chart without `excludes`.
    await expect(diagrams(page).first().locator('[data-oc-id="chat.diagram-notice"]')).toHaveText(
      'Excluded days (excludes) are not shown.',
    );
    expect(
      await diagrams(page)
        .first()
        .evaluate(
          (block) =>
            block.lastElementChild?.getAttribute('data-oc-id') === 'chat.diagram-notice' &&
            block.querySelector('[data-oc-id="chat.diagram-svg"]') !== null,
        ),
    ).toBe(true);
    await expect(diagrams(page).nth(1).locator('[data-oc-id="chat.diagram-notice"]')).toHaveCount(
      0,
    );
    // Show source (the host runs the command back in the page): the source, no note.
    const block = await diagrams(page).first().getAttribute('data-diagram');
    await chat.send({
      type: 'run',
      protocol: PROTOCOL,
      action: 'toggleDiagramSource',
      block: block ?? '',
    });
    await expect(
      diagrams(page).first().locator('[data-oc-id="chat.diagram-toggle"]'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(diagrams(page).first().locator('[data-oc-id="chat.diagram-notice"]')).toHaveCount(
      0,
    );
    await expectClean(chat);
  });

  test("a diagram's own settings are ignored, for every type: drawn as without them, with a note", async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const BIG = 100_000;
    const init = (config: unknown, ...lines: string[]) =>
      [`%%{init: ${JSON.stringify(config)}}%%`, ...lines].join('\n');
    // Each asks for a layout or sizes that would make it 100,000 pixels wide or high.
    const sources = [
      init(
        { flowchart: { nodeSpacing: BIG, rankSpacing: BIG, padding: BIG, diagramPadding: BIG } },
        'flowchart LR',
        '  A --> B --> C',
      ),
      init(
        { sequence: { actorMargin: BIG, width: BIG, height: BIG, messageMargin: BIG } },
        'sequenceDiagram',
        '  Alice->>John: Hello',
      ),
      init(
        { class: { padding: BIG, nodeSpacing: BIG, rankSpacing: BIG, diagramPadding: BIG } },
        'classDiagram',
        '  Animal <|-- Duck',
      ),
      init(
        { state: { padding: BIG, nodeSpacing: BIG, rankSpacing: BIG, diagramPadding: BIG } },
        'stateDiagram-v2',
        '  [*] --> Still',
        '  Still --> Moving',
      ),
      init(
        { gitGraph: { diagramPadding: BIG, parallelCommits: true }, fontSize: BIG },
        'gitGraph',
        '  commit',
        '  commit',
      ),
      init({ mindmap: { padding: BIG, maxNodeWidth: BIG } }, 'mindmap', '  root', '    a', '    b'),
      init(
        { timeline: { padding: BIG, width: BIG, leftMargin: BIG, diagramMarginX: BIG } },
        'timeline',
        '  2000 : a',
        '  2001 : b',
      ),
      [
        '---',
        'config:',
        '  layout: elk',
        '  look: handDrawn',
        `  fontSize: ${String(BIG)}`,
        '  flowchart:',
        `    nodeSpacing: ${String(BIG)}`,
        '---',
        'flowchart TD',
        '  A --> B',
      ].join('\n'),
    ];
    await show(chat, [answer('msg_a', sources.map(fence).join('\n\n'))]);
    await drawAll(page, sources.length);
    expect(await states(page)).toEqual(sources.map(() => 'rendered'));
    for (let index = 0; index < sources.length; index += 1) {
      const block = diagrams(page).nth(index);
      await expect(block.locator('[data-oc-id="chat.diagram-notice"]')).toHaveText(
        'Diagram settings (init) are ignored.',
      );
      const size = await block.locator('[data-oc-id="chat.diagram-svg"] svg').evaluate((svg) => {
        const box = (svg as SVGSVGElement).getBBox();
        return { width: box.width, height: box.height };
      });
      expect(
        Math.max(size.width, size.height),
        `the size of diagram ${String(index)}`,
      ).toBeLessThan(2000);
    }
    // The hand-drawn look is not taken either: no rough.js strokes.
    await expect(diagrams(page).last().locator('[data-look="handDrawn"]')).toHaveCount(0);
    await expectClean(chat);
  });

  // The layout (owner decision 1a: Mermaid with its ELK layout): ELK is Mermaid 12's default layout,
  // of the site's configuration, which a diagram's settings do not change, not even to another
  // layout. Seen by the chunk of elkjs, which Mermaid loads only to lay a diagram out with ELK.
  const ELK_CHUNKS = readdirSync(join(DIST, 'chunks')).filter((name) =>
    readFileSync(join(DIST, 'chunks', name), 'utf8').includes('org.eclipse.elk'),
  );
  for (const [type, source, elk] of [
    ['a flowchart', 'flowchart TD\n  A --> B\n  A --> C', true],
    ['a state diagram', 'stateDiagram-v2\n  [*] --> Still\n  Still --> Moving', true],
    [
      'a flowchart whose settings ask for dagre',
      '%%{init: {"layout": "dagre", "flowchart": {"defaultRenderer": "dagre-wrapper"}}}%%\nflowchart TD\n  A --> B',
      true,
    ],
    [
      'a state diagram whose front matter asks for dagre',
      '---\nconfig:\n  layout: dagre\n  state:\n    layout: dagre\n---\nstateDiagram-v2\n  [*] --> Still',
      true,
    ],
    ['a sequence diagram (no layout)', 'sequenceDiagram\n  A->>B: hi', false],
  ] as const) {
    test(`${type} is laid out ${elk ? 'by ELK' : 'without ELK'}`, async ({ page }) => {
      expect(ELK_CHUNKS, 'the chunks of elkjs').not.toEqual([]);
      const requested: string[] = [];
      page.on('request', (request) => requested.push(request.url()));
      const chat = await openChat(page, DARK_MODERN);
      await show(chat, [answer('msg_a', fence(source))]);
      await drawAll(page, 1);
      expect(await states(page)).toEqual(['rendered']);
      const loaded = requested.some((url) => ELK_CHUNKS.some((name) => url.endsWith(`/${name}`)));
      expect(loaded, 'the chunk of elkjs loaded').toBe(elk);
      await expectClean(chat);
    });
  }

  test('a label placed `fixed` covers nothing of the page, while it is laid out and after', async ({
    page,
  }) => {
    const chat = await openChat(page, DARK_MODERN);
    const session = waiting([card(1)]);
    await chat.send(init({ session, messages: [answer('msg_a', 'No diagram yet.')] }));
    const deny = page.locator('[data-oc-id="chat.permission-deny"]');
    await expect(deny).toBeVisible();
    // What is at the middle of Deny, on every change to the page and every frame.
    await deny.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      const seen = window as unknown as { covered: string[]; checks: number };
      seen.covered = [];
      seen.checks = 0;
      const check = () => {
        seen.checks++;
        const hit = document.elementFromPoint(x, y);
        if (hit && !button.contains(hit)) seen.covered.push(hit.outerHTML.slice(0, 120));
      };
      new MutationObserver(check).observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
      });
      const frame = () => {
        check();
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    const cover =
      'position:fixed;inset:0;z-index:2147483647;display:block;visibility:visible;background:red;width:100vw;height:100vh';
    const body = [
      'flowchart TD',
      `  A["<span style='${cover}'>cover</span>"] --> B["<div style='${cover}'>cover too</div>"]`,
    ].join('\n');
    await chat.send(init({ session, messages: [answer('msg_a', fence(body))] }));
    await drawAll(page, 1);
    expect(await states(page)).toEqual(['rendered']);
    const seen = await page.evaluate(() => {
      const { covered, checks } = window as unknown as { covered: string[]; checks: number };
      return { covered, checks };
    });
    expect(seen.checks).toBeGreaterThan(0);
    expect(seen.covered).toEqual([]);
    await deny.click({ trial: true });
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
