// SPEC-CHAT-10, NFR-SEC-06 (issue 419): the chat editor gives Mermaid every key of its configuration
// as `secure` (`configuration` in src/webview/mermaid.ts), so a diagram's own settings change
// nothing. That also stops Mermaid's own `setConfig` calls: in Mermaid 12.4.1 the `init` of the
// flowchart and the agent flow (`flowchart.arrowMarkerAbsolute`, `layout`) and the ELK layout
// (`syncHostConfig`). In 12.4.1 they set nothing the site's configuration does not have already,
// and no drawing needs them. The `init` of the sequence diagram calls `setConfig` (`sequence.wrap`)
// only when the site sets the top-level `wrap`, which the chat editor does not (asserted below), so
// that call never runs here.
//
// This pins that for every type Mermaid registers: each diagram is drawn in Chromium with Mermaid's
// own bundle, with the chat editor's configuration and with the same but only Mermaid's default
// `secure` keys, where its own `setConfig` calls take effect. Afterwards neither configuration
// differs from the site's, and both drawings are the same. When a Mermaid update makes a drawing
// depend on its own `setConfig` calls, this fails, and the full `secure` list needs another look
// before the update ships.
//
// On every Mermaid update, bring `TYPES` up to date: the test fails when Mermaid registers a type
// that `TYPES` does not draw, or no longer registers one that it does.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { configuration, diagramTheme } from '../../src/webview/mermaid';

const MERMAID = join(__dirname, '..', '..', 'node_modules', 'mermaid');
const VERSION = (
  JSON.parse(readFileSync(join(MERMAID, 'package.json'), 'utf8')) as { version: string }
).version;

/** One diagram of every type Mermaid 12.4.1 registers (`addDiagrams`), by its detector's ID. */
const TYPES: [string, string][] = [
  [
    'flowchart-v2',
    'flowchart TD\n  A[Start] --> B{Is it?}\n  B -->|Yes| C[OK]\n  B -->|No| D[End]',
  ],
  ['flowchart-v2 (graph)', 'graph LR\n  A --> B\n  A --> C'],
  ['flowchart-elk', 'flowchart-elk TD\n  A --> B\n  A --> C'],
  [
    'sequence',
    'sequenceDiagram\n  Alice->>John: Hello John\n  John-->>Alice: Hi Alice\n  Note over Alice,John: A note',
  ],
  ['classDiagram', 'classDiagram\n  Animal <|-- Duck\n  Animal : +int age\n  Duck : +swim()'],
  ['stateDiagram', 'stateDiagram-v2\n  [*] --> Still\n  Still --> Moving\n  Moving --> [*]'],
  ['stateDiagram (v1 keyword)', 'stateDiagram\n  [*] --> Still\n  Still --> [*]'],
  ['er', 'erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER ||--|{ LINE-ITEM : contains'],
  [
    'gantt',
    'gantt\n  dateFormat YYYY-MM-DD\n  title A plan\n  section A\n  Task one :a1, 2026-01-01, 3d\n  Task two :after a1, 2d',
  ],
  ['pie', 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85'],
  ['mindmap', 'mindmap\n  root((Root))\n    A\n      A1\n    B'],
  [
    'architecture',
    'architecture-beta\n  group api(cloud)[API]\n  service db(database)[Database] in api\n  service server(server)[Server] in api\n  db:L -- R:server',
  ],
  ['journey', 'journey\n  title My day\n  section Go\n    Make tea: 5: Me\n    Work: 1: Me, Cat'],
  ['timeline', 'timeline\n  title History\n  2002 : LinkedIn\n  2004 : Facebook'],
  [
    'gitGraph',
    'gitGraph\n  commit id: "a"\n  branch dev\n  commit id: "b"\n  checkout main\n  merge dev id: "c"',
  ],
  [
    'quadrantChart',
    'quadrantChart\n  title Reach\n  x-axis Low --> High\n  y-axis Low --> High\n  A: [0.3, 0.6]\n  B: [0.45, 0.23]',
  ],
  [
    'xychart',
    'xychart-beta\n  title "Sales"\n  x-axis [jan, feb, mar]\n  y-axis "Revenue" 0 --> 100\n  bar [10, 50, 30]\n  line [10, 50, 30]',
  ],
  [
    'requirement',
    'requirementDiagram\n  requirement r1 {\n    id: 1\n    text: the test\n    risk: high\n    verifymethod: test\n  }\n  element e1 {\n    type: simulation\n  }\n  e1 - satisfies -> r1',
  ],
  ['sankey', 'sankey-beta\n  A,B,10\n  A,C,5'],
  ['packet', 'packet-beta\n  0-15: "Source Port"\n  16-31: "Destination Port"'],
  ['block', 'block-beta\n  columns 2\n  a["A"] b["B"]\n  a --> b'],
  ['kanban', 'kanban\n  todo[Todo]\n    t1[Write]\n  done[Done]\n    t2[Test]'],
  ['radar', 'radar-beta\n  axis a["A"], b["B"], c["C"]\n  curve x["X"]{1, 2, 3}'],
  ['c4', 'C4Context\n  Person(a, "User")\n  System(b, "System")\n  Rel(a, b, "Uses")'],
  ['treemap', 'treemap-beta\n"Root"\n    "A": 10\n    "B": 20'],
  ['info', 'info'],
  ['venn', 'venn-beta\n  set A\n  set B\n  union A,B'],
  ['ishikawa', 'ishikawa-beta\n  Problem\n    Cause A\n      Detail\n    Cause B'],
  ['usecase', 'usecase-beta\n  actor User\n  User --> "Log in"'],
  [
    'swimlane',
    'swimlane-beta\n  subgraph L1\n    a1[Start]\n  end\n  subgraph L2\n    b1[End]\n  end\n  a1 --> b1',
  ],
  [
    'wardley',
    'wardley-beta\n  title Tea\n  component Cup [0.7, 0.8]\n  component Tea [0.5, 0.5]\n  Cup -> Tea',
  ],
  ['cynefin', 'cynefin-beta\n  clear\n    "A"\n  complex\n    "B"'],
  ['railroad', 'railroad-beta\n  rule = sequence(terminal("a"), nonterminal("b"));'],
  ['railroadEbnf', 'railroad-ebnf-beta\n  digit = "0" | "1" ;'],
  ['railroadAbnf', 'railroad-abnf-beta\n  rule = "a" / "b";'],
  ['railroadPeg', 'railroad-peg-beta\n  Rule <- "a" / "b";'],
  ['treeView', 'treeView-beta\n  root\n    a\n    b'],
  ['eventmodeling', 'eventmodeling\n  tf 01 cmd Submit\n  tf 02 evt Submitted ->> 01'],
  ['agentflow', 'agentflow\n  a --> b'],
];

/** A drawing, or why there is none, and the keys that differ from the site's afterwards. */
interface Drawn {
  svg?: string;
  error?: string;
  changed: string[];
}

/**
 * A drawing without what differs from one drawing to the next: Mermaid numbers its IDs with
 * counters that go on from one render to the next (`actor1`, then `actor3`). Every ID and each of
 * its uses is replaced by the place of its first use among the IDs, in one pass.
 */
function normalised(svg: string): string {
  const ids = [
    ...new Set([...svg.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1] ?? '')),
  ].filter((id) => id !== '' && id !== 'pin');
  if (ids.length === 0) return svg;
  const place = new Map(ids.map((id, index) => [id, `id${String(index)}`]));
  const any = [...ids]
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return svg.replace(
    new RegExp(`(?<![\\w-])(?:${any})(?![\\w-])`, 'g'),
    (id) => place.get(id) ?? id,
  );
}

test(`Mermaid ${VERSION} (written for 12.4.1): no drawing of any type needs Mermaid's own setConfig calls, which the full secure list stops`, async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setContent('<!DOCTYPE html><html><head></head><body></body></html>');
  await page.addScriptTag({ path: join(MERMAID, 'dist', 'mermaid.min.js') });
  const defaults = await page.evaluate(
    () =>
      (window as unknown as { mermaid: { mermaidAPI: { defaultConfig: unknown } } }).mermaid
        .mermaidAPI.defaultConfig,
  );
  // The chat editor's configuration (the theme's colours do not matter here), with the same IDs in
  // every drawing; and the same with only Mermaid's own `secure` keys.
  const site = {
    ...configuration(
      diagramTheme(() => '', false),
      defaults,
    ),
    deterministicIds: true,
  };
  const own = { ...site, secure: (defaults as { secure: string[] }).secure };
  expect(site.secure.length, 'the full secure list').toBeGreaterThan(own.secure.length + 100);
  // The sequence diagram's `init` calls `setConfig` only for a top-level `wrap`.
  expect((site as { wrap?: unknown }).wrap, 'the site sets no top-level wrap').toBeFalsy();
  const draw = (config: unknown, source: string): Promise<Drawn> =>
    page.evaluate(
      async ([config, source]) => {
        const { mermaid } = window as unknown as {
          mermaid: {
            initialize: (config: unknown) => void;
            mermaidAPI: {
              render: (id: string, text: string) => Promise<{ svg: string }>;
              getConfig: () => unknown;
              getSiteConfig: () => unknown;
            };
          };
        };
        // The same random numbers in every drawing (rough shapes, some layouts).
        let seed = 419;
        Math.random = () => {
          seed = (seed * 16807) % 2147483647;
          return (seed - 1) / 2147483646;
        };
        const changed: string[] = [];
        const compare = (a: unknown, b: unknown, path: string) => {
          if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return;
          if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
            for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
              compare(
                (a as Record<string, unknown>)[key],
                (b as Record<string, unknown>)[key],
                path === '' ? key : `${path}.${key}`,
              );
            }
            return;
          }
          changed.push(path);
        };
        mermaid.initialize(config);
        try {
          const { svg } = await mermaid.mermaidAPI.render('pin', source);
          compare(mermaid.mermaidAPI.getConfig(), mermaid.mermaidAPI.getSiteConfig(), '');
          return { svg, changed };
        } catch (error) {
          return { error: String(error), changed };
        } finally {
          for (const left of document.querySelectorAll('body > *')) left.remove();
        }
      },
      [config, source] as const,
    );
  for (const [type, source] of TYPES) {
    const first = await draw(site, source);
    const withOwn = await draw(own, source);
    const again = await draw(site, source);
    expect(first.error, `${type}: drawn`).toBeUndefined();
    expect(withOwn.error, `${type}: drawn with Mermaid's own secure keys`).toBeUndefined();
    expect(first.changed, `${type}: the configuration after the drawing`).toEqual([]);
    expect(
      withOwn.changed,
      `${type}: what Mermaid's own setConfig calls changed, with only its own secure keys`,
    ).toEqual([]);
    // The drawing is the same each time (else the comparison says nothing), and the same when
    // Mermaid's own setConfig calls take effect.
    const drawn = normalised(first.svg ?? '');
    expect(normalised(again.svg ?? ''), `${type}: drawn the same twice`).toBe(drawn);
    expect(normalised(withOwn.svg ?? ''), `${type}: drawn the same with its own setConfig`).toBe(
      drawn,
    );
  }
  // Every type Mermaid registers is drawn above (all are registered once Mermaid has drawn).
  const registered = await page.evaluate(() =>
    (
      window as unknown as {
        mermaid: { getRegisteredDiagramsMetadata: () => { id: string }[] };
      }
    ).mermaid
      .getRegisteredDiagramsMetadata()
      .map(({ id }) => id),
  );
  expect(
    [...new Set(registered)].filter((id) => id !== 'error' && id !== '---').sort(),
    'the types Mermaid registers: bring TYPES up to date',
  ).toEqual([...new Set(TYPES.map(([type]) => type.split(' (')[0] ?? type))].sort());
  // The comparison sees a setting that does change a drawing.
  const spaced = await draw({ ...site, flowchart: { useMaxWidth: true } }, TYPES[0]?.[1] ?? '');
  const plain = await draw(site, TYPES[0]?.[1] ?? '');
  expect(normalised(spaced.svg ?? '')).not.toBe(normalised(plain.svg ?? ''));
});
