// Mermaid diagrams (SPEC-CHAT-10, NFR-SEC-06, issue 390): loads Mermaid with the first diagram
// (`import()`: a chunk of dist/webview/chunks, SPEC-CHAT-11), renders one diagram at a time in theme
// colours, and keeps the cleaned SVGs of the last 50 diagrams by source and theme.
//
// Security: Mermaid runs with `securityLevel: "strict"` and `startOnLoad: false`, within limits for
// every diagram type (characters, statements, nodes and edges, Gantt formats and ticks, time; no
// excluded days of a Gantt chart), and a diagram changes none of Mermaid's settings: every key of its
// configuration is `secure`, so its `%%{init}%%` directive and its front matter `config` are ignored,
// and one that still changed a setting is not drawn (`settingsIgnored`). It is laid out off the
// page, in a box of its own (`contain: strict`). Its SVG is foreign markup, the first in the chat
// editor: it is never set as HTML as it comes, but cleaned again (`cleanSvg`, DOMPurify) and
// imported as nodes: no script, no `on*` attribute, no link but to `#…` of the diagram itself, no
// CSS and no ID that reaches outside the diagram (`placeSvg`). The page's content security policy
// (`script-src` by nonce, `connect-src 'none'`) is the line behind it.
import DOMPurify from 'dompurify';
import { signal } from '@preact/signals';

/** The longest source Mermaid draws (`maxTextSize`); a longer one is "too large to draw". */
export const MAX_DIAGRAM_SOURCE = 50_000;
/** The most statements (lines, `;` parts) of a source Mermaid parses; more is "too large to draw". */
export const MAX_DIAGRAM_STATEMENTS = 2_000;
/**
 * The most elements (nodes and edges) of a diagram Mermaid lays out, of every type; more is "too
 * large to draw". The layout runs in the page: at 400 the slowest types (a mind map, an
 * architecture diagram) block it for well under a second on a fast machine, under the 5 s of a
 * frame on a slow one.
 */
export const MAX_DIAGRAM_ELEMENTS = 400;
/** The most edges Mermaid draws (`maxEdges`, flowcharts only); more is "too large to draw". */
export const MAX_DIAGRAM_EDGES = 500;
/**
 * A render that has not ended after this shows as too large; it is not given up: its result is kept
 * when it ends, and the next diagram waits for it (Mermaid draws one at a time), at most
 * `RENDER_GIVE_UP_MS`. A timer cannot cut into a layout that blocks the page: the limits do that.
 */
export const RENDER_TIMEOUT_MS = 20_000;
/** A render that has not ended after this holds up the next diagram no longer. */
export const RENDER_GIVE_UP_MS = 120_000;
/** The longest `dateFormat` or `axisFormat` of a Gantt chart: Mermaid applies it to every date. */
export const MAX_GANTT_FORMAT = 64;
/** The most entries of `excludes` and `includes` of a Gantt chart (counted, not applied). */
export const MAX_GANTT_ENTRIES = 100;
/** The most ticks of a Gantt chart's axis (`tickInterval` over its dates); Mermaid's own is 10,000. */
export const MAX_GANTT_TICKS = 1_000;
/** How many rendered diagrams the cache keeps, by source and theme; the oldest goes first. */
export const DIAGRAM_CACHE_SIZE = 50;
/** The most characters of SVG the cache holds in all; the oldest go first. */
export const DIAGRAM_CACHE_CHARACTERS = 20_000_000;
/** A result with a longer SVG is not kept in the cache. */
export const MAX_CACHED_SVG = 4_000_000;
/** The parser's message in "Diagram could not be rendered: <message>" is cut after this. */
export const MAX_DIAGRAM_ERROR = 500;

/** What rendering a diagram gave: its SVG, or why there is none. */
export type DiagramResult =
  | {
      kind: 'svg';
      /** The cleaned SVG, its IDs prefixed with `ID_TOKEN` (`placeSvg` makes them unique). */
      svg: string;
      /** The diagram's accessible title and description (`accTitle`, `accDescr`), if it has them. */
      title: string;
      description: string;
      /** A Gantt chart with `excludes`: drawn without its excluded days (`plainGantt`). */
      excludes?: true;
      /** A diagram with settings of its own (`hasSettings`): drawn without them. */
      settings?: true;
    }
  | { kind: 'invalid'; message: string }
  | {
      kind: 'too-large';
      /**
       * Not ended after `RENDER_TIMEOUT_MS`: not kept; the render's own result is, once it ends, so
       * the diagram draws when it is shown again.
       */
      late?: boolean;
    };

/** Renders one diagram; tests replace it (`setDiagramRenderer`). */
export type DiagramRenderer = (source: string, theme: DiagramTheme) => Promise<DiagramResult>;

/** The colours and the font of the diagrams, from the theme's `--vscode-*` variables. */
export interface DiagramTheme {
  dark: boolean;
  /** One key per theme: the cache keeps a diagram per theme. */
  key: string;
  variables: Record<string, string | boolean>;
}

/**
 * The prefix of every ID in a rendered SVG: Mermaid prefixes its IDs (markers, gradients, the
 * style's selectors) with the ID it renders with. Each diagram on the page replaces it with an ID
 * of its own, so the markers of two diagrams never mix, also of two with the same source.
 */
export const ID_TOKEN = 'ocdiagramtoken';

/**
 * The colours of the diagrams: custom properties of styles/diagram.css, each a `--vscode-*`
 * variable (the theme's colours, no other); read from the page when a diagram renders.
 */
const COLOUR_PROPERTIES = {
  background: '--oc-diagram-background',
  foreground: '--oc-diagram-foreground',
  node: '--oc-diagram-node',
  border: '--oc-diagram-border',
  accent: '--oc-diagram-accent',
  muted: '--oc-diagram-muted',
  error: '--oc-diagram-error',
  scale: [
    '--oc-diagram-scale-0',
    '--oc-diagram-scale-1',
    '--oc-diagram-scale-2',
    '--oc-diagram-scale-3',
    '--oc-diagram-scale-4',
    '--oc-diagram-scale-5',
  ],
} as const;

/** A colour as `[r, g, b]` (0-255), for the contrast of a label on a colour of the scale. */
function rgbOf(colour: string): [number, number, number] | undefined {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(colour.trim())?.[1];
  if (hex) {
    const full =
      hex.length <= 4
        ? hex
            .slice(0, 3)
            .split('')
            .map((c) => c + c)
            .join('')
        : hex.slice(0, 6);
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as [number, number, number];
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(colour.trim());
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : undefined;
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** The WCAG contrast ratio of two colours; 1 if either is not a colour this reads. */
export function contrast(a: string, b: string): number {
  const x = rgbOf(a);
  const y = rgbOf(b);
  if (!x || !y) return 1;
  const [light, dark] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** Of the theme's background and foreground, the one that reads better on `fill`. */
export function labelOn(fill: string, background: string, foreground: string): string {
  return contrast(fill, background) > contrast(fill, foreground) ? background : foreground;
}

/**
 * The theme of the diagrams from the page's colours (SPEC-CHAT-10): Mermaid's `base` theme with
 * every variable it has for the diagram types set from the theme's colours, so Mermaid derives as
 * few colours of its own as it can. `read` gives a custom property's value (the page's, in tests a
 * stand-in); `dark`: the body has a dark or a high contrast dark class.
 */
export function diagramTheme(read: (name: string) => string, dark: boolean): DiagramTheme {
  const get = (name: string) => read(name).trim();
  const background = get(COLOUR_PROPERTIES.background);
  const foreground = get(COLOUR_PROPERTIES.foreground);
  const node = get(COLOUR_PROPERTIES.node);
  const border = get(COLOUR_PROPERTIES.border);
  const accent = get(COLOUR_PROPERTIES.accent);
  const muted = get(COLOUR_PROPERTIES.muted);
  const error = get(COLOUR_PROPERTIES.error);
  const scale = COLOUR_PROPERTIES.scale.map(get);
  const fontFamily = get('--vscode-font-family');
  const fontSize = get('--vscode-font-size');
  const variables: Record<string, string | boolean> = {};
  const set = (value: string | boolean, ...names: string[]) => {
    // A variable the theme leaves empty is left to Mermaid.
    if (value === '') return;
    for (const name of names) variables[name] = value;
  };
  set(dark, 'darkMode');
  set(fontFamily, 'fontFamily');
  set(fontSize, 'fontSize');
  set(
    background,
    'background',
    'clusterBkg',
    'edgeLabelBackground',
    'labelBackground',
    'attributeBackgroundColorOdd',
  );
  set(
    foreground,
    'textColor',
    'primaryTextColor',
    'secondaryTextColor',
    'tertiaryTextColor',
    'nodeTextColor',
    'titleColor',
    'lineColor',
    'defaultLinkColor',
    'arrowheadColor',
    'noteTextColor',
    'actorTextColor',
    'actorLineColor',
    'signalColor',
    'signalTextColor',
    'labelTextColor',
    'loopTextColor',
    'sequenceNumberColor',
    'classText',
    'taskTextColor',
    'taskTextOutsideColor',
    'taskTextLightColor',
    'taskTextDarkColor',
    'taskTextClickableColor',
    'pieTitleTextColor',
    'pieLegendTextColor',
    'pieStrokeColor',
    'pieOuterStrokeColor',
    'relationLabelColor',
    'transitionColor',
    'transitionLabelColor',
    'stateLabelColor',
    'quadrantTitleFill',
    'quadrantPointTextFill',
    'quadrantXAxisTextFill',
    'quadrantYAxisTextFill',
    'quadrantInternalBorderStrokeFill',
    'quadrantExternalBorderStrokeFill',
    'archEdgeColor',
    'archEdgeArrowColor',
    'archGroupBorderColor',
  );
  set(
    node,
    'primaryColor',
    'secondaryColor',
    'tertiaryColor',
    'mainBkg',
    'secondBkg',
    'noteBkgColor',
    'actorBkg',
    'labelBoxBkgColor',
    'activationBkgColor',
    'sectionBkgColor',
    'altSectionBkgColor',
    'sectionBkgColor2',
    'altBackground',
    'taskBkgColor',
    'doneTaskBkgColor',
    'personBkg',
    'attributeBackgroundColorEven',
    'relationLabelBackground',
    'stateBkg',
    'compositeBackground',
    'compositeTitleBackground',
    'innerEndBackground',
    'specialStateColor',
    'quadrant1Fill',
    'quadrant2Fill',
    'quadrant3Fill',
    'quadrant4Fill',
    'requirementBackground',
  );
  set(
    border,
    'primaryBorderColor',
    'secondaryBorderColor',
    'tertiaryBorderColor',
    'nodeBorder',
    'clusterBorder',
    'noteBorderColor',
    'actorBorder',
    'labelBoxBorderColor',
    'activationBorderColor',
    'taskBorderColor',
    'doneTaskBorderColor',
    'gridColor',
    'requirementBorderColor',
  );
  set(accent, 'activeTaskBkgColor', 'activeTaskBorderColor', 'todayLineColor', 'quadrantPointFill');
  set(muted, 'excludeBkgColor');
  set(error, 'critBkgColor', 'critBorderColor', 'errorBkgColor');
  set(foreground, 'errorTextColor', 'requirementTextColor', 'stateBorder');
  // The colour scales (mindmap, timeline, journey, pie, git, kanban): the chart colours, in turn,
  // each label in the theme's background or foreground, whichever reads better on it.
  const colours = scale.filter((value) => value !== '');
  if (colours.length > 0) {
    for (let index = 0; index < 12; index++) {
      const fill = colours[index % colours.length] ?? '';
      const label = labelOn(fill, background, foreground);
      set(fill, `cScale${String(index)}`, `cScalePeer${String(index)}`, `pie${String(index + 1)}`);
      set(label, `cScaleLabel${String(index)}`, `cScaleInv${String(index)}`);
      if (index < 8) {
        set(fill, `git${String(index)}`);
        set(label, `gitBranchLabel${String(index)}`, `gitInv${String(index)}`);
      }
      if (index === 0) set(label, 'pieSectionTextColor');
    }
    set(colours[0] ?? '', 'fillType0', 'commitLabelBackground');
    set(foreground, 'commitLabelColor', 'tagLabelColor', 'tagLabelBorder');
    set(node, 'tagLabelBackground');
  }
  return {
    dark,
    key: JSON.stringify([dark, variables]),
    variables,
  };
}

/** The theme of the page now. */
function pageTheme(): DiagramTheme {
  const style = getComputedStyle(document.documentElement);
  const classes = document.body.classList;
  const dark =
    classes.contains('vscode-dark') ||
    (classes.contains('vscode-high-contrast') && !classes.contains('vscode-high-contrast-light'));
  return diagramTheme((name) => style.getPropertyValue(name), dark);
}

// The SVG, cleaned again (F11 of the plan on #19). Mermaid's own DOMPurify pass in strict mode
// covers the labels; this pass covers the whole SVG, whatever Mermaid let through. Its labels are
// HTML in `foreignObject` (Mermaid lays them out as HTML), so the SVG is cleaned as HTML with
// DOMPurify's SVG, HTML and MathML profiles, not parsed as XML (the plan's F11 assumed XML).

/** An attribute that may hold a link: only `#…`, a part of the diagram itself, stays. */
const LINK_ATTRIBUTES = [
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'srcset',
  'ping',
  'poster',
  'background',
  'cite',
  'data',
];

/** The elements that show media: none in a label, none in a diagram. */
const MEDIA_TAGS = ['img', 'image', 'picture', 'source', 'video', 'audio', 'track'];

/** CSS that loads something: a `url()` that is not `#…` of the diagram, an image set, an import. */
const LOADS = /url\(\s*(?!['"]?\s*#)|image-set\(|@import/i;

/**
 * CSS that sets a custom property, or reads one that is not the page's (`--oc-…`, `--vscode-…`) or
 * Mermaid's own (`--mermaid-…`): `--x: u\72 l(…)` keeps a `url()` hidden in its text, and `var(--x)`
 * puts it back. Mermaid sets `--mermaid-font-family` in a rule of `:root`, which is not kept (it is
 * not the diagram's): its rules that read it fall back to the font the diagram inherits, the theme's.
 */
const CUSTOM = /(?:^|[\s;{])--[^\s:;{}]*\s*:|var\(\s*(?!--(?:oc|vscode|mermaid)-)/i;

/** SVG attributes that take a paint, a filter, a mask or a marker: a `url()` only to `#…`. */
const PAINT_ATTRIBUTES = [
  'fill',
  'stroke',
  'filter',
  'mask',
  'clip-path',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
];

/** The ARIA attributes that name other elements by ID. */
const ID_REFERENCES = [
  'aria-activedescendant',
  'aria-controls',
  'aria-describedby',
  'aria-details',
  'aria-errormessage',
  'aria-flowto',
  'aria-labelledby',
  'aria-owns',
];

let hooked = false;

/**
 * CSS that loads something, or could: a custom property, or an escape (`\`), which a value the
 * browser keeps as it is (`var(--oc-x, u\72 l(…))`) does not decode. Mermaid writes none.
 */
const mayLoad = (text: string): boolean =>
  LOADS.test(text) || CUSTOM.test(text) || text.includes('\\');

/**
 * Whether an element's style attribute loads something, or could (`mayLoad`): its text, and the
 * browser's own reading of it (escapes decoded: `u\72 l(…)` is a `url(…)` there).
 */
function styleLoads(element: Element, value: string): boolean {
  if (mayLoad(value)) return true;
  // Read, never set: the browser's reading of the attribute.
  const { style } = element as Partial<ElementCSSInlineStyle>;
  return typeof style?.cssText === 'string' && mayLoad(style.cssText);
}

/** Removes from an element what may run or load: `on*`, links out of the diagram, CSS that loads. */
function strip(element: Element): void {
  for (const attribute of [...element.attributes]) {
    const name = attribute.name.toLowerCase();
    if (name.startsWith('on')) element.removeAttribute(attribute.name);
    else if (LINK_ATTRIBUTES.includes(name) && !attribute.value.trim().startsWith('#')) {
      element.removeAttribute(attribute.name);
    } else if (name === 'style' && styleLoads(element, attribute.value)) {
      element.removeAttribute(attribute.name);
    } else if (
      PAINT_ATTRIBUTES.includes(name) &&
      (LOADS.test(attribute.value) || attribute.value.includes('\\'))
    ) {
      element.removeAttribute(attribute.name);
    }
  }
}

/**
 * `strip` in every pass of DOMPurify, once: this module's and Mermaid's own, which cleans each label
 * before Mermaid lays it out in the page (the bundle has one DOMPurify, so both share its hooks): a
 * label's style that would load an image is gone before it is laid out.
 */
function hookStrip(): void {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node instanceof Element) strip(node);
  });
}

/**
 * The cleaned SVG of Mermaid's output, as a fragment of nodes: DOMPurify with the SVG, HTML and
 * MathML profiles (HTML for the labels in `foreignObject`, MathML for their math), no `script`, no
 * `on*`, no link but `#…`, no style attribute that loads, no `foreignObject` content outside
 * DOMPurify's HTML profile; then every element checked once more. Its `style` elements are left to
 * `placeSvg`, which knows the diagram's ID. Undefined if nothing of it is an SVG.
 */
export function cleanSvg(svg: string): DocumentFragment | undefined {
  hookStrip();
  const fragment = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true, mathMl: true },
    ADD_TAGS: ['foreignObject', 'style', 'use'],
    // Mermaid's own data attributes (the look of a node, element types, a node's ID): its style
    // selects by them; no other `data-*` (the page's own `data-oc-*` least of all).
    ADD_ATTR: ['dominant-baseline', 'data-look', 'data-et', 'data-id'],
    // The labels: HTML inside `foreignObject`, kept as HTML (as Mermaid's own pass does).
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_TAGS: [
      'script',
      'iframe',
      'object',
      'embed',
      'form',
      'input',
      'button',
      'textarea',
      'select',
      'dialog',
      // Media, as in Mermaid's pass over the labels: nothing of a diagram loads.
      ...MEDIA_TAGS,
    ],
    // Nothing of a label reaches an element of the page (`for`, `form`, popovers) or the focus.
    FORBID_ATTR: [
      'formaction',
      'action',
      'ping',
      'for',
      'form',
      'autofocus',
      'contenteditable',
      'popover',
      'popovertarget',
      'popovertargetaction',
      'commandfor',
      'command',
      'anchor',
    ],
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  // DOMPurify gives no fragment where it cannot run (no DOM).
  if (!fragment) return undefined;
  for (const element of fragment.querySelectorAll('*')) strip(element);
  for (const element of fragment.querySelectorAll('script')) element.remove();
  return fragment.querySelector('svg') ? fragment : undefined;
}

/** Splits a selector list at its top-level commas (not in `()`, `[]` or a string). */
function selectorsOf(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let at = 0; at < list.length; at++) {
    const char = list[at];
    if (quote !== undefined) {
      if (char === '\\') at++;
      else if (char === quote) quote = undefined;
    } else if (char === '\\') at++;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth--;
    else if (char === ',' && depth === 0) {
      parts.push(list.slice(start, at));
      start = at + 1;
    }
  }
  parts.push(list.slice(start));
  return parts.map((part) => part.trim());
}

/**
 * Whether every selector of a list selects only within the diagram `id`: it starts with `#id`, and
 * no sibling combinator (`~`, `+`) follows the diagram's own compound selector, which would reach
 * the elements next to the diagram.
 */
export function scopedSelector(list: string, id: string): boolean {
  const head = `#${id}`;
  return selectorsOf(list).every((selector) => {
    if (!selector.startsWith(head)) return false;
    let at = head.length;
    // `#ocdiagram7x` is another ID.
    if (/[\w\-\\]/.test(selector[at] ?? '')) return false;
    let depth = 0;
    let quote: string | undefined;
    for (; at < selector.length; at++) {
      const char = selector[at] ?? '';
      if (quote !== undefined) {
        if (char === '\\') at++;
        else if (char === quote) quote = undefined;
      } else if (char === '\\') at++;
      else if (char === '"' || char === "'") quote = char;
      else if (char === '(' || char === '[') depth++;
      else if (char === ')' || char === ']') depth--;
      else if (depth === 0 && /[\s>~+]/.test(char)) break;
    }
    const rest = selector.slice(at).trimStart();
    return !rest.startsWith('~') && !rest.startsWith('+');
  });
}

/** The rules of a style sheet's text, parsed by the browser without applying them; none if it cannot. */
function rulesOf(text: string): CSSRule[] {
  try {
    // A constructed sheet: never in the page, and it ignores `@import`.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    return [...sheet.cssRules];
  } catch {
    // Where there is no constructed sheet (jsdom): a style element of a document of its own.
    try {
      const document = window.document.implementation.createHTMLDocument('');
      const style = document.createElement('style');
      style.textContent = text;
      document.head.append(style);
      return [...(style.sheet?.cssRules ?? [])];
    } catch {
      return [];
    }
  }
}

/** Whether a rule of a diagram's style sheet stays: only within the diagram, loading nothing. */
function ruleKept(rule: CSSRule, id: string): boolean {
  const text = rule.cssText;
  // No custom property of the diagram's own and no escape: one could hide a `url()` (`u\72 l(…)`).
  if (mayLoad(text)) return false;
  if ('selectorText' in rule) {
    // A nested rule is relative to its parent; Mermaid writes none (its CSS is flat).
    const nested = 'cssRules' in rule && (rule.cssRules as CSSRuleList).length > 0;
    return !nested && scopedSelector(String(rule.selectorText), id);
  }
  if (/^@(media|supports)\b/i.test(text)) {
    return [...(rule as CSSGroupingRule).cssRules].every((inner) => ruleKept(inner, id));
  }
  // Mermaid's animations (a dashed edge): a name of the page's own is not taken over.
  const keyframes = /^@(?:-webkit-)?keyframes\s+([^\s{]+)/i.exec(text);
  if (keyframes) return !/^(oc-|codicon)/i.test(keyframes[1] ?? '');
  // `@import`, `@font-face`, `@property`, `@layer`, `@namespace`, `@page` and anything else.
  return false;
}

/**
 * The CSS of a diagram's style sheet that stays: the rules that select only within the diagram
 * `id` (`#id …`) and load nothing; the rest is dropped. Mermaid namespaces its own rules so.
 */
export function scopedCss(text: string, id: string): string {
  return rulesOf(text)
    .filter((rule) => ruleKept(rule, id))
    .map((rule) => rule.cssText)
    .join('\n');
}

let nextId = 0;

/** A new ID for a diagram on the page, for its SVG's IDs. */
export function newDiagramId(): string {
  nextId++;
  return `ocdiagram${String(nextId)}`;
}

/** Whether an ID is one of the diagram `id`'s: the diagram's own, or with its prefix. */
const ownId = (value: string, id: string) =>
  value === id || value.startsWith(`${id}-`) || value.startsWith(`${id}_`);

/**
 * The diagram's CSS and IDs kept to the diagram (SPEC-CHAT-10, NFR-SEC-06): its one style sheet,
 * Mermaid's, directly in the root, scoped (`scopedCss`), any other `style` element (one in a label)
 * removed; no ID of a label's HTML; every other ID with the diagram's prefix (Mermaid writes a few
 * without), the links and references to it too; no class of the page's own (`oc-…`).
 */
function keepToDiagram(element: SVGSVGElement, id: string): void {
  for (const style of element.querySelectorAll('style')) {
    const css = style.parentNode === element ? scopedCss(style.textContent ?? '', id) : '';
    if (css === '') style.remove();
    else style.textContent = css;
  }
  for (const labelled of element.querySelectorAll('foreignObject [id]')) {
    labelled.removeAttribute('id');
  }
  const renamed = new Map<string, string>();
  for (const named of element.querySelectorAll('[id]')) {
    if (ownId(named.id, id)) continue;
    const next = `${id}-${named.id}`;
    renamed.set(named.id, next);
    named.id = next;
  }
  const all = [element, ...element.querySelectorAll('*')];
  for (const each of all) {
    const classes = each.getAttribute('class');
    if (classes !== null && /(^|\s)oc-/i.test(classes)) {
      each.setAttribute(
        'class',
        classes
          .split(/\s+/)
          .filter((name) => name !== '' && !/^oc-/i.test(name))
          .join(' '),
      );
    }
    if (renamed.size === 0) continue;
    for (const attribute of [...each.attributes]) {
      const name = attribute.name.toLowerCase();
      if (ID_REFERENCES.includes(name)) {
        each.setAttribute(
          attribute.name,
          attribute.value
            .split(/\s+/)
            .map((ref) => renamed.get(ref) ?? ref)
            .join(' '),
        );
      } else if (attribute.value.includes('#')) {
        const value = attribute.value
          .replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g, (whole, quote: string, ref: string) => {
            const next = renamed.get(ref);
            return next === undefined ? whole : `url(${quote}#${next}${quote})`;
          })
          .replace(/^#(.+)$/, (whole, ref: string) => {
            const next = renamed.get(ref);
            return next === undefined ? whole : `#${next}`;
          });
        if (value !== attribute.value) each.setAttribute(attribute.name, value);
      }
    }
  }
}

/**
 * The SVG of a result for one diagram: its IDs prefixed with `id`, cleaned (`cleanSvg`), its CSS
 * and IDs kept to the diagram (`keepToDiagram`), its links inert, its size as drawn. Undefined if
 * nothing of it is left.
 */
export function placeSvg(svg: string, id: string): SVGSVGElement | undefined {
  const fragment = cleanSvg(svg.replaceAll(ID_TOKEN, id));
  const element = fragment?.querySelector('svg');
  if (!element) return undefined;
  element.id = id;
  keepToDiagram(element, id);
  // Links that are left (`#…`) still never navigate: the app intercepts every click of a link.
  for (const link of element.querySelectorAll('a')) link.setAttribute('tabindex', '-1');
  // Mermaid draws a few markers in black whatever the theme: in the theme's foreground instead.
  for (const painted of element.querySelectorAll('[stroke="black" i], [fill="black" i]')) {
    for (const name of ['stroke', 'fill']) {
      if (painted.getAttribute(name)?.toLowerCase() === 'black') {
        painted.setAttribute(name, 'currentColor');
      }
    }
  }
  // Mermaid's own icons (the services and groups of architecture diagrams) bring their colours
  // inline, blue and white whatever the theme: the square behind the pictogram in the accent, the
  // pictogram in the node colour, as on a button. A part drawn without fill or stroke stays so.
  for (const icon of element.querySelectorAll('svg svg')) {
    const square = icon.querySelector(':scope > g > rect:first-child');
    for (const painted of icon.querySelectorAll('[style]')) {
      const colour = painted === square ? 'var(--oc-diagram-accent)' : 'var(--oc-diagram-node)';
      const inline = painted.getAttribute('style') ?? '';
      painted.setAttribute(
        'style',
        inline.replace(/(^|;)(\s*(?:fill|stroke)\s*:)(?!\s*none\b)\s*[^;]*/gi, `$1$2 ${colour}`),
      );
    }
  }
  // The wrapper is the image and carries the name (role="img"): the SVG itself is not read.
  element.setAttribute('aria-hidden', 'true');
  element.removeAttribute('role');
  element.removeAttribute('aria-roledescription');
  element.removeAttribute('aria-labelledby');
  element.removeAttribute('aria-describedby');
  element.setAttribute('focusable', 'false');
  return element;
}

// Mermaid itself.

export type MermaidApi = (typeof import('mermaid'))['default'];

let loading: Promise<MermaidApi> | undefined;

/** Mermaid, loaded with the first diagram (a chunk of its own), then kept. */
function mermaid(): Promise<MermaidApi> {
  loading ??= import('mermaid').then((module) => module.default);
  return loading;
}

/** Mermaid's own messages for a diagram over its limits, as they start (never text of the source). */
const TOO_LARGE = /^(maximum text size in diagram exceeded|edge limit exceeded\b)/i;

/** Whether an error message is one of Mermaid's own for a diagram over its limits. */
export const isTooLargeMessage = (message: string): boolean => TOO_LARGE.test(message.trim());

/**
 * Every key of a configuration, at any depth (a list's own, not its entries'). Mermaid drops a key of
 * a directive that is not one of its configuration's (at any depth), and a key that is `secure`
 * (at any depth): with all of them `secure`, nothing of a directive is left.
 */
export function configKeys(config: unknown): string[] {
  const keys = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      keys.add(key);
      walk(inner);
    }
  };
  walk(config);
  return [...keys];
}

/** Whether two values of a configuration are the same: their keys and values, in any order. */
function sameConfig(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameConfig(left[key], right[key]))
  );
}

/**
 * Whether the configuration Mermaid applies now is its site's, the one of `initialize`: after it
 * parsed or rendered a diagram, nothing of the diagram's own settings is left in it. The whole
 * configuration, not only the keys a diagram's directives name: Mermaid derives other keys from
 * them (a `theme` gives `themeVariables`; `look`, `layout` and `theme` of a type's section go to
 * the top), and its own `setConfig` calls change keys no directive names. `site`: the site's
 * configuration, read once per render (`getSiteConfig` copies all of it on every call).
 */
export function settingsIgnored(
  api: Pick<MermaidApi, 'mermaidAPI'>,
  site: unknown = api.mermaidAPI.getSiteConfig(),
): boolean {
  return sameConfig(api.mermaidAPI.getConfig(), site);
}

/**
 * The directives with settings, as Mermaid 12.4.1 reads them (`detectInit`, `detectDirective`):
 * `%%{` and a name that ends in `init` or `initialize`, or is `wrap`, in this case.
 */
const DIRECTIVE = /%%\{\s*(?:\w*(?:init|initialize)|wrap)\b/;

/** Whether a character is white space (`\s`); a line break. */
const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);
const isBreak = (char: string | undefined) => char === '\n' || char === '\r';

/**
 * A diagram's front matter as Mermaid 12.4.1 finds it (`matchFrontMatter`, after it made every line
 * break `\n`): a first line `---`, indented by spaces or tabs only, up to the next line of the same
 * indentation and `---`; `length`: up to the end of that line. Undefined if there is none.
 */
export function frontMatterOf(
  text: string,
): { indent: string; body: string; length: number } | undefined {
  let cursor = 0;
  while (cursor < text.length && isSpace(text[cursor]) && !isBreak(text[cursor])) cursor++;
  const indent = text.slice(0, cursor);
  if (!text.startsWith('---', cursor)) return undefined;
  const openingEnds: number[] = [];
  for (let at = cursor + 3; at < text.length && isSpace(text[at]); at++) {
    if (isBreak(text[at])) openingEnds.push(at);
  }
  const first = openingEnds[0];
  if (first === undefined) return undefined;
  const fence = `${indent}---`;
  /** The last line break of the white space from `from` on, or -1. */
  const lastBreak = (from: number) => {
    let found = -1;
    for (let at = from; at < text.length && isSpace(text[at]); at++) {
      if (isBreak(text[at])) found = at;
    }
    return found;
  };
  const closingEnd = (at: number) =>
    isBreak(text[at]) && text.startsWith(fence, at + 1) ? lastBreak(at + 1 + fence.length) : -1;
  let lastClosing = -1;
  for (let at = first + 1; at < text.length; at++) {
    if (closingEnd(at) !== -1) lastClosing = at;
  }
  if (lastClosing === -1) return undefined;
  const openingEnd = openingEnds.filter((end) => end < lastClosing).at(-1) ?? first;
  for (let at = openingEnd + 1; at <= lastClosing; at++) {
    const end = closingEnd(at);
    if (end !== -1) return { indent, body: text.slice(openingEnd + 1, at), length: end + 1 };
  }
  return undefined;
}

/** A value without its comment (` # …`), unless it is quoted. */
const valueOf = (value: string) =>
  (/^\s*["']/.test(value) ? value : value.replace(/(^|\s)#.*$/, '')).trim();

/**
 * Whether a value of the front matter is one Mermaid takes (`if (parsed.config)`): not empty,
 * `null`, `~`, `false`, a zero or an empty string (YAML's JSON schema). Anything else counts.
 */
const takes = (value: string) =>
  !/^(?:|~|null|Null|NULL|false|False|FALSE|[-+]?0+(?:\.0*)?|[-+]?\.0+|""|'')$/.test(
    valueOf(value),
  );

/** A top-level `config` or `displayMode` of a flow mapping (`{…}`), and its value. */
const FLOW_SETTING = /^\s*(["']?)(?:config|displayMode)\1\s*:([\s\S]*)$/;
/** The same as a line of a block mapping, at the mapping's indentation. */
const BLOCK_SETTING = /^(["']?)(?:config|displayMode)\1[^\S\n]*:(?=\s|$)(.*)$/;

/**
 * The top-level entries of the flow mapping that starts at `from` (`{`), split at `,`. A quote
 * opens a string only where a value or key starts (`it's` is plain text). Undefined where this
 * reading stops short: a comment (` #`), a string or the mapping left open.
 */
function flowEntries(text: string, from: number): string[] | undefined {
  const entries: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = from + 1;
  /** The last character that is not white space, outside strings. */
  let last = '';
  for (let at = from; at < text.length; at++) {
    const char = text[at] ?? '';
    if (quote !== undefined) {
      if (char === '\\' && quote === '"') at++;
      else if (char === "'" && quote === "'" && text[at + 1] === "'") at++;
      else if (char === quote) {
        quote = undefined;
        last = char;
      }
      continue;
    }
    if (/\s/.test(char)) continue;
    if ((char === '"' || char === "'") && '{[,:'.includes(last)) quote = char;
    else if (char === '#' && /\s/.test(text[at - 1] ?? '')) return undefined;
    else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') {
      if (depth === 1) {
        entries.push(text.slice(start, at));
        return entries;
      }
      depth--;
    } else if (char === ',' && depth === 1) {
      entries.push(text.slice(start, at));
      start = at + 1;
    }
    last = char;
  }
  return undefined;
}

/**
 * YAML this reading does not follow: an explicit key (`? config`), a tag (`!!str config`), an
 * anchor or alias (`&a {config: …}`), an escape in a double-quoted string (`"\x63onfig"`).
 */
const UNREAD_YAML = /(?:^|[\s{[,:])(?:\?(?:\s|$)|!|[&*][^\s,[\]{}])|"[^"\n]*\\/m;

/**
 * Where the YAML is beyond this reading: `config` or `displayMode` anywhere before a `:`, or any
 * escaped double-quoted key. The notice shows rather than miss one (over-marked).
 */
const LOOSE_SETTING =
  /(?:^|[\s{,?!&*])["']?(?:config|displayMode)["']?\s*:|"[^"\n]*\\[^"\n]*"\s*:/m;

/** The indentation of a line (spaces). */
const indentOf = (line: string) => line.length - line.trimStart().length;

/**
 * Whether the YAML of a front matter has a top-level `config` or `displayMode` that Mermaid takes:
 * a key of its mapping, block or flow, never text in a value (`title: "config: x"`). YAML beyond
 * this reading (`UNREAD_YAML`, a comment or an open string in a flow mapping) falls back to
 * `LOOSE_SETTING`.
 */
function frontMatterSettings(yaml: string): boolean {
  if (UNREAD_YAML.test(yaml)) return LOOSE_SETTING.test(yaml);
  const lines = yaml.split('\n');
  const content = (line: string) => line.trim() !== '' && !line.trimStart().startsWith('#');
  const first = lines.findIndex(content);
  const head = lines[first];
  if (head === undefined) return false;
  const base = indentOf(head);
  if (head.trimStart().startsWith('{')) {
    const from = lines.slice(0, first).reduce((sum, line) => sum + line.length + 1, 0) + base;
    const entries = flowEntries(yaml, from);
    if (!entries) return LOOSE_SETTING.test(yaml);
    return entries.some((entry) => {
      const value = FLOW_SETTING.exec(entry)?.[2];
      return value !== undefined && takes(value);
    });
  }
  return lines.some((line, index) => {
    if (!content(line) || indentOf(line) !== base) return false;
    const value = BLOCK_SETTING.exec(line.slice(base))?.[2];
    if (value === undefined) return false;
    if (valueOf(value) !== '') return takes(value);
    // `config:` with its value on the next lines: deeper, or a list at the same indentation.
    const next = lines.slice(index + 1).find(content);
    if (next === undefined) return false;
    return indentOf(next) > base || (indentOf(next) === base && /^-(\s|$)/.test(next.trimStart()));
  });
}

/**
 * Whether a diagram has settings of its own, which are ignored: a directive `%%{init}%%`,
 * `%%{initialize}%%` or `%%{wrap}%%` after the front matter, or a front matter (`frontMatterOf`)
 * with a top-level `config` or `displayMode`, its lines without the front matter's indentation, as
 * Mermaid 12.4.1 reads them (`extractFrontMatter`). For the notice only; that they are ignored is
 * `secure`'s, and `settingsIgnored` checks it.
 */
export function hasSettings(source: string): boolean {
  const text = source.replace(/\r\n?/g, '\n');
  const front = frontMatterOf(text);
  if (DIRECTIVE.test(front ? text.slice(front.length) : text)) return true;
  if (!front) return false;
  const yaml = front.body
    .split('\n')
    .map((line) => (line.startsWith(front.indent) ? line.slice(front.indent.length) : line))
    .join('\n');
  return frontMatterSettings(yaml);
}

/** The configuration of Mermaid for a theme (SPEC-CHAT-10); `defaults`: Mermaid's own. */
export function configuration(theme: DiagramTheme, defaults: unknown) {
  return {
    startOnLoad: false,
    securityLevel: 'strict' as const,
    theme: 'base' as const,
    // No drop shadow (the neo look draws one in a grey of Mermaid's, not a colour of the theme).
    themeVariables: { ...theme.variables, dropShadow: 'none' },
    darkMode: theme.dark,
    maxTextSize: MAX_DIAGRAM_SOURCE,
    maxEdges: MAX_DIAGRAM_EDGES,
    suppressErrorRendering: true,
    // No style and no media in a label: a `<style>` there would apply to the whole page (only the
    // style sheet Mermaid builds is scoped to the diagram), and Mermaid lays labels out in the page,
    // where an image would load. `style` is Mermaid's own default, which a configuration replaces.
    dompurifyConfig: {
      FORBID_TAGS: ['style', ...MEDIA_TAGS, 'iframe'],
    },
    // Mermaid draws the background of an HTML label half transparent, a colour no theme has: the
    // diagram's background instead (its own rules come first; these, scoped to the diagram, win).
    themeCSS:
      '.labelBkg, [data-look=neo].labelBkg { background-color: var(--oc-diagram-background); }',
    // Fatal only: a parse error is shown in the diagram's block, not on the console.
    logLevel: 'fatal' as const,
    // What a diagram's `%%{init}%%` or front matter `config` may change: nothing. Every key of
    // Mermaid's configuration (its layout and sizes too: `gantt.axisFormat` bounds nothing), and
    // these by name.
    secure: [
      ...configKeys(defaults),
      'secure',
      'securityLevel',
      'startOnLoad',
      'maxTextSize',
      'maxEdges',
      'suppressErrorRendering',
      'logLevel',
      'theme',
      'themeVariables',
      'themeCSS',
      'darkMode',
      'fontFamily',
      'altFontFamily',
      'fontSize',
      'dompurifyConfig',
      'htmlLabels',
      'arrowMarkerAbsolute',
    ],
    // Drawn as wide as needed; the block scrolls sideways when it is wider than the answer.
    flowchart: { useMaxWidth: false },
    sequence: { useMaxWidth: false },
    class: { useMaxWidth: false },
    state: { useMaxWidth: false },
    er: { useMaxWidth: false },
    gantt: { useMaxWidth: false },
    pie: { useMaxWidth: false },
    journey: { useMaxWidth: false },
    timeline: { useMaxWidth: false },
    mindmap: { useMaxWidth: false },
    gitGraph: { useMaxWidth: false },
    requirement: { useMaxWidth: false },
    quadrantChart: { useMaxWidth: false },
    xyChart: { useMaxWidth: false },
    sankey: { useMaxWidth: false },
    block: { useMaxWidth: false },
    packet: { useMaxWidth: false },
    architecture: { useMaxWidth: false },
    kanban: { useMaxWidth: false },
    radar: { useMaxWidth: false },
    c4: { useMaxWidth: false },
  };
}

/** The text of an error, as text, cut. */
function messageOf(error: unknown): string {
  const text =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'str' in error
        ? String(error.str)
        : String(error);
  const trimmed = text.trim();
  return trimmed.length > MAX_DIAGRAM_ERROR ? `${trimmed.slice(0, MAX_DIAGRAM_ERROR)}…` : trimmed;
}

/** The text of the first element of `tag` in an SVG string, if any. */
function firstText(svg: string, tag: string): string {
  const match = new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`).exec(svg);
  const text = match?.[1] ?? '';
  // Entities as Mermaid writes them; the text is only used as an accessible name.
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

/** A render is on its way: its elements in the page are Mermaid's to remove. */
let drawing = false;

/**
 * Removes what Mermaid left in the page of earlier renders: some diagram types (class, state,
 * mind map, architecture, a math label) leave their measuring element (`d` and the render's ID)
 * in `body`, visible, with IDs of the diagram, and some add it only after the render ended.
 */
function sweep(): void {
  if (drawing) return;
  const left = document.querySelectorAll(`body > [id^="d${ID_TOKEN}"], body > [id^="${ID_TOKEN}"]`);
  for (const element of left) element.remove();
}

/** Sweeps whenever something is added to `body` while no render is on its way. */
let sweeper: MutationObserver | undefined;

function watchLeftovers(): void {
  if (sweeper || typeof MutationObserver === 'undefined') return;
  sweeper = new MutationObserver(sweep);
  sweeper.observe(document.body, { childList: true });
}

/**
 * The statements of a source: its lines and `;`-separated parts, without blank ones and comments
 * (`%%`). Counted before Mermaid parses it: cheap, and the same for every diagram type.
 */
export function statementsOf(source: string): number {
  let count = 0;
  for (const line of source.split(/[\n;]/)) {
    const text = line.trim();
    if (text !== '' && !text.startsWith('%%')) count++;
  }
  return count;
}

/** How many entries a value of a diagram's data holds: a list's, a map's or a set's. */
function sizeOf(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value instanceof Map || value instanceof Set) return value.size;
  return 0;
}

/** The lists of the diagram types that have no `getData` (sequence, gantt, pie, architecture, …). */
const ELEMENT_LISTS = [
  'getActors',
  'getMessages',
  'getBoxes',
  'getTasks',
  'getSections',
  'getNodes',
  'getGroups',
  'getEdges',
  'getBlocksFlat',
  'getCommits',
  'getBranches',
  'getAxes',
  'getCurves',
  'getC4ShapeArray',
  'getRels',
  'getBoundaries',
  'getPacket',
];

/**
 * The elements of a parsed diagram that Mermaid lays out: its nodes and edges. Most types give
 * them as `getData()` (flowchart, state, class, ER, mind map, kanban); the others as lists of their
 * own (actors and messages, tasks, services and edges, …), which are added up. Undefined for a type
 * that has neither: its statements stand in for them.
 */
export function elementsOf(db: unknown): number | undefined {
  if (typeof db !== 'object' || db === null) return undefined;
  const lists = db as Record<string, unknown>;
  const call = (name: string): unknown => {
    const method = lists[name];
    return typeof method === 'function' ? (method as () => unknown).call(db) : undefined;
  };
  const data = call('getData');
  if (
    typeof data === 'object' &&
    data !== null &&
    Array.isArray((data as { nodes?: unknown }).nodes)
  ) {
    const { nodes, edges } = data as { nodes: unknown[]; edges?: unknown };
    return nodes.length + sizeOf(edges);
  }
  let count = 0;
  let found = false;
  for (const name of ELEMENT_LISTS) {
    if (typeof lists[name] !== 'function') continue;
    found = true;
    count += sizeOf(call(name));
  }
  return found ? count : undefined;
}

/** A promise that gives `fallback` after `ms`, unless `work` settles first. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The parts of Mermaid's Gantt data (one object for every Gantt chart) this module touches. */
export interface GanttDb {
  setExcludes?: (text: string) => void;
  setIncludes?: (text: string) => void;
  getExcludes?: () => unknown;
  getIncludes?: () => unknown;
  getDateFormat?: () => unknown;
  getAxisFormat?: () => unknown;
}

/** The `excludes` and `includes` entries of the Gantt chart parsed last (not applied). */
const ganttEntries = { excludes: 0, includes: 0 };

/** The Gantt data objects whose setters `plainGantt` replaced (Mermaid has one). */
const plainGantts = new WeakSet<object>();

/** The entries of an `excludes` or `includes` statement, as Mermaid splits them. */
const entriesOf = (text: unknown) =>
  String(text)
    .split(/[\s,]+/)
    .filter((entry) => entry !== '').length;

/**
 * Gantt charts are drawn without their excluded days. With `excludes`, Mermaid steps through every
 * day of a task, in the page, in each of up to 11 compile passes, at a cost that grows with the
 * date format, and shifts later tasks by the days it skips: nothing read from the source bounds
 * that (`until`, `after`). So Mermaid's two setters of its one Gantt data object are replaced,
 * once, by ones that only count the entries: the lists stay empty, and Mermaid never steps
 * through days (`includes` only acts on excluded days). True when they were replaced now: the
 * chart parsed before still has its lists.
 */
function plainGantt(db: GanttDb): boolean {
  if (plainGantts.has(db)) return false;
  plainGantts.add(db);
  db.setExcludes = (text) => {
    ganttEntries.excludes += entriesOf(text);
  };
  db.setIncludes = (text) => {
    ganttEntries.includes += entriesOf(text);
  };
  return true;
}

/** A Gantt chart with a task Mermaid cannot date: it would draw it at `NaN`. */
export const GANTT_UNRESOLVED =
  'A task has no start or end date (an `after` or `until` that never resolves, such as a task after itself).';

/** A diagram whose settings Mermaid applied all the same: not drawn (`settingsIgnored`). */
export const SETTINGS_KEPT = 'The settings of the diagram (init) could not be ignored.';

/** Whether every task of a parsed Gantt chart has its dates (compiled once, as the count did). */
function ganttResolved(db: unknown): boolean {
  const tasks = (db as { getTasks?: () => unknown }).getTasks?.();
  const dated = (value: unknown) => value instanceof Date && !Number.isNaN(value.getTime());
  return (
    Array.isArray(tasks) &&
    tasks.every(
      (task: { startTime?: unknown; endTime?: unknown }) =>
        dated(task.startTime) && dated(task.endTime),
    )
  );
}

/** Whether a list of a Gantt chart's data is empty. */
const emptyList = (list: unknown) => Array.isArray(list) && list.length === 0;

/**
 * Parses a source; a Gantt chart without its excluded days, which are counted. The first Gantt
 * chart is parsed before its setters are replaced: again only if it filled the lists (it had
 * `excludes` or `includes`); empty lists have nothing to count, nothing to step through.
 */
export async function parseDiagram(api: MermaidApi, source: string) {
  ganttEntries.excludes = 0;
  ganttEntries.includes = 0;
  const diagram = await api.mermaidAPI.getDiagramFromText(source);
  const db = diagram.db as GanttDb;
  if (diagram.type !== 'gantt' || !plainGantt(db)) return diagram;
  if (emptyList(db.getExcludes?.()) && emptyList(db.getIncludes?.())) return diagram;
  ganttEntries.excludes = 0;
  ganttEntries.includes = 0;
  return api.mermaidAPI.getDiagramFromText(source);
}

/**
 * Whether a parsed Gantt chart is within the limits: no excluded day left to step through, at most
 * `MAX_GANTT_ENTRIES` entries of `excludes` and `includes`, and formats of at most
 * `MAX_GANTT_FORMAT` characters (Mermaid applies them to every date and every tick).
 */
export function ganttWithin(db: GanttDb): boolean {
  const excludes = db.getExcludes?.();
  const includes = db.getIncludes?.();
  if (!Array.isArray(excludes) || excludes.length > 0) return false;
  if (!Array.isArray(includes) || includes.length > 0) return false;
  if (ganttEntries.excludes + ganttEntries.includes > MAX_GANTT_ENTRIES) return false;
  const format = (value: unknown) => (typeof value === 'string' ? value.trim().length : 0);
  return (
    format(db.getDateFormat?.()) <= MAX_GANTT_FORMAT &&
    format(db.getAxisFormat?.()) <= MAX_GANTT_FORMAT
  );
}

/** The shortest length of each unit of a `tickInterval` (a month: 28 days; a day: 23 hours). */
const TICK_UNITS: Record<string, number> = {
  millisecond: 1,
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
  day: 23 * 3_600_000,
  week: 7 * 23 * 3_600_000,
  month: 28 * 24 * 3_600_000,
};

/**
 * The shortest period in which d3's units of more than one (`timeHour.every(n)`, Mermaid's axis)
 * count again from 0: they keep the units whose number within it (`getMinutes()`, …) is a multiple
 * of n, so each period starts with a tick of its own (`59minute`: minutes 0 and 59 of every hour).
 * A week counts from 1970 and a millisecond from 0: no period.
 */
const TICK_PERIODS: Record<string, number> = {
  second: 60_000,
  minute: 3_600_000,
  hour: 23 * 3_600_000,
  day: 28 * 24 * 3_600_000,
  month: 365 * 24 * 3_600_000,
};
const YEAR = 365 * 24 * 3_600_000;

/** A `tickInterval` as Mermaid 12.4.1 matches it (its Gantt renderer), untrimmed. */
const TICK_INTERVAL = /^([1-9]\d*)(millisecond|second|minute|hour|day|week|month)$/;

/**
 * The ticks of a parsed Gantt chart's axis, at most (0: Mermaid chooses about 10): its
 * `tickInterval`, as Mermaid reads it, over its dates, from the first start to the last end.
 * Mermaid keeps the text after `tickInterval ` as it is and matches it untrimmed, its site's
 * `gantt.tickInterval` (`configured`) when the chart has none: `1day ` (a space after it) is no
 * interval of its own, and Mermaid draws its own ticks.
 *
 * An upper bound, never fewer than Mermaid draws: a unit at its shortest (a day of 23 hours, a
 * month of 28 days), and for n > 1 of a unit that counts again in each period (`TICK_PERIODS`)
 * one more tick per period, two more at the ends, and two more a year for the clock changes (a
 * local hour cut to 30 minutes starts its minutes again).
 */
export function ganttTicks(db: unknown, configured?: unknown): number {
  const data = db as { getTickInterval?: () => unknown; getTasks?: () => unknown };
  const text = data.getTickInterval?.() || configured;
  const interval = TICK_INTERVAL.exec(typeof text === 'string' ? text : '');
  if (!interval) return 0;
  const tasks = data.getTasks?.();
  if (!Array.isArray(tasks) || tasks.length === 0) return 0;
  const times = (tasks as { startTime?: unknown; endTime?: unknown }[]).flatMap((task) =>
    [task.startTime, task.endTime].map((time) =>
      time instanceof Date ? time.getTime() : Number.NaN,
    ),
  );
  const span = Math.max(...times) - Math.min(...times);
  if (!Number.isFinite(span)) return Number.POSITIVE_INFINITY;
  const every = Number(interval[1]);
  const unit = interval[2] ?? '';
  const ticks = Math.floor(span / (every * (TICK_UNITS[unit] ?? 1))) + 1;
  const period = TICK_PERIODS[unit];
  if (every <= 1 || period === undefined) return ticks;
  return ticks + Math.floor(span / period) + 2 + 2 * (Math.floor(span / YEAR) + 1);
}

/**
 * Where Mermaid lays a diagram out (`.oc-diagram-stage`, styles/diagram.css): off the page, clipped
 * (`contain: strict`), hidden, and the containing block of anything `fixed` in a label, so nothing of
 * a diagram covers the page while it is laid out, as after (`contain: paint` of the diagram's box).
 */
function stage(): HTMLDivElement {
  const element = document.createElement('div');
  element.className = 'oc-diagram-stage';
  element.setAttribute('aria-hidden', 'true');
  document.body.append(element);
  return element;
}

let renders = 0;

/** Renders with Mermaid: the real renderer. */
const mermaidRenderer: DiagramRenderer = async (source, theme) => {
  if (source.length > MAX_DIAGRAM_SOURCE || statementsOf(source) > MAX_DIAGRAM_STATEMENTS) {
    return { kind: 'too-large' };
  }
  hookStrip();
  const api = await mermaid();
  api.initialize(configuration(theme, api.mermaidAPI.defaultConfig));
  // The site's configuration as `initialize` left it: what each check compares with.
  const site = api.mermaidAPI.getSiteConfig();
  const settings = hasSettings(source);
  // Parsed once to count what Mermaid would lay out, before it lays it out: the layout of every
  // type runs in the page and blocks it while it runs (SPEC-CHAT-10, the limits).
  let excludes = false;
  try {
    const diagram = await parseDiagram(api, source);
    if (diagram.type === 'gantt') {
      if (!ganttWithin(diagram.db as GanttDb)) return { kind: 'too-large' };
      excludes = ganttEntries.excludes > 0;
    }
    // A type without lists of its elements: its statements, against the same limit.
    const elements = elementsOf(diagram.db) ?? statementsOf(source);
    if (elements > MAX_DIAGRAM_ELEMENTS) return { kind: 'too-large' };
    if (diagram.type === 'gantt' && !ganttResolved(diagram.db)) {
      return { kind: 'invalid', message: GANTT_UNRESOLVED };
    }
    if (
      diagram.type === 'gantt' &&
      ganttTicks(diagram.db, site.gantt?.tickInterval) > MAX_GANTT_TICKS
    ) {
      return { kind: 'too-large' };
    }
    // Then as Mermaid renders it, with the diagram's settings applied: none may be left. Within
    // the limits only (a second parse); after the counts of the Gantt entries were read.
    await api.mermaidAPI.parse(source);
    if (!settingsIgnored(api, site)) return { kind: 'invalid', message: SETTINGS_KEPT };
  } catch (error) {
    const message = messageOf(error);
    return isTooLargeMessage(message) ? { kind: 'too-large' } : { kind: 'invalid', message };
  }
  renders++;
  const id = `${ID_TOKEN}${String(renders)}`;
  watchLeftovers();
  drawing = true;
  const container = stage();
  // Mermaid's render without its own queue: this module's queue waits for it.
  try {
    const { svg } = await api.mermaidAPI.render(id, source, container);
    // Drawn with the site's settings only, or not at all.
    if (!settingsIgnored(api, site)) return { kind: 'invalid', message: SETTINGS_KEPT };
    // One token for every render: the IDs are made unique when the SVG is placed.
    const tokenised = svg.replaceAll(id, ID_TOKEN);
    return {
      kind: 'svg',
      svg: tokenised,
      title: firstText(tokenised, 'title'),
      description: firstText(tokenised, 'desc'),
      ...(excludes ? { excludes: true as const } : {}),
      ...(settings ? { settings: true as const } : {}),
    };
  } catch (error) {
    const message = messageOf(error);
    return isTooLargeMessage(message) ? { kind: 'too-large' } : { kind: 'invalid', message };
  } finally {
    // What Mermaid leaves in the page: its measuring element, after a failed render too, and
    // what it adds later (the observer).
    container.remove();
    drawing = false;
    sweep();
  }
};

let renderer: DiagramRenderer = mermaidRenderer;

/** Tests render with a stand-in; `undefined`: Mermaid again. Empties the cache. */
export function setDiagramRenderer(next: DiagramRenderer | undefined): void {
  renderer = next ?? mermaidRenderer;
  clearCache();
}

// The cache and the queue.

const cache = new Map<string, DiagramResult>();
let cachedCharacters = 0;
let queue: Promise<unknown> = Promise.resolve();

const charactersOf = (result: DiagramResult) => (result.kind === 'svg' ? result.svg.length : 0);

/** Drops a result from the cache. */
function forget(key: string): void {
  const result = cache.get(key);
  if (result === undefined) return;
  cache.delete(key);
  cachedCharacters -= charactersOf(result);
}

/**
 * Keeps a result, as the newest: not one with an SVG over `MAX_CACHED_SVG` (nor a `late` one,
 * which only stands in for a render still on its way); then the oldest go until at most
 * `DIAGRAM_CACHE_SIZE` results and `DIAGRAM_CACHE_CHARACTERS` characters of SVG are kept.
 */
function remember(key: string, result: DiagramResult): void {
  forget(key);
  if (result.kind === 'too-large' && result.late === true) return;
  if (charactersOf(result) > MAX_CACHED_SVG) return;
  cache.set(key, result);
  cachedCharacters += charactersOf(result);
  while (cache.size > DIAGRAM_CACHE_SIZE || cachedCharacters > DIAGRAM_CACHE_CHARACTERS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    forget(oldest);
  }
}

/** Empties the cache. */
function clearCache(): void {
  cache.clear();
  cachedCharacters = 0;
}

/** How many results the cache holds (tests). */
export function cachedDiagrams(): number {
  return cache.size;
}

/**
 * The result of a diagram in the theme of the page now, if the cache has it: what a diagram the
 * history renders again (scrolled back into its window) shows in its first render. Shown a moment
 * later instead, its height would change after the history measured it, and what the history
 * shows would move.
 */
export function cachedDiagram(source: string): DiagramResult | undefined {
  return cache.get(`${pageTheme().key}\n${source}`);
}

/**
 * Rises when the theme changed (the body's classes or the root's style, where VS Code puts the
 * theme): the cache is emptied and the diagrams in view render again.
 */
export const themeGeneration = signal(0);

let watching = false;

/** Watches the theme: once, from the first diagram on. */
function watchTheme(): void {
  if (watching || typeof MutationObserver === 'undefined') return;
  watching = true;
  let last = pageTheme().key;
  const changed = () => {
    const now = pageTheme().key;
    if (now === last) return;
    last = now;
    clearCache();
    themeGeneration.value++;
  };
  const observer = new MutationObserver(changed);
  observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
}

/**
 * The result of a diagram in the theme of the page now: from the cache, else rendered after the
 * diagrams asked before it (one at a time: Mermaid measures in the page, and its state is one).
 * A render that has not ended after `RENDER_TIMEOUT_MS` gives "too large" (`late`) at once; the
 * next diagram still waits for its end, at most `RENDER_GIVE_UP_MS`, and its result is kept then.
 */
export function renderDiagram(source: string): Promise<DiagramResult> {
  watchTheme();
  const theme = pageTheme();
  const key = `${theme.key}\n${source}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return Promise.resolve(cached);
  }
  let ended: Promise<unknown> = Promise.resolve();
  const result = queue.then(() => {
    const again = cache.get(key);
    if (again) return again;
    const rendering = (async (): Promise<DiagramResult> => {
      let done: DiagramResult;
      try {
        done = await renderer(source, theme);
      } catch (error) {
        done = { kind: 'invalid', message: messageOf(error) };
      }
      remember(key, done);
      return done;
    })();
    ended = within(rendering, RENDER_GIVE_UP_MS, undefined);
    return within<DiagramResult>(rendering, RENDER_TIMEOUT_MS, { kind: 'too-large', late: true });
  });
  queue = result.then(
    () => ended,
    () => undefined,
  );
  return result;
}
