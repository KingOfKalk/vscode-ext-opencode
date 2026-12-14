// Mermaid diagrams (SPEC-CHAT-10, NFR-SEC-06, issue 390): loads Mermaid with the first diagram
// (`import()`: a chunk of dist/webview/chunks, SPEC-CHAT-11), renders one diagram at a time in theme
// colours, and keeps the cleaned SVGs of the last 50 diagrams by source and theme.
//
// Security: Mermaid runs with `securityLevel: "strict"` and `startOnLoad: false`, its own limits on
// (`maxTextSize`, `maxEdges`), and a diagram's own `%%{init}%%` cannot change them nor the theme,
// its CSS or the sanitizer (`secure`). Its SVG is foreign markup, the first in the chat editor: it
// is never set as HTML as it comes, but cleaned again (`cleanSvg`, DOMPurify) and imported as
// nodes: no script, no `on*` attribute, no link but to `#…` of the diagram itself. The page's
// content security policy (`script-src` by nonce, `connect-src 'none'`) is the line behind it.
import DOMPurify from 'dompurify';
import { signal } from '@preact/signals';

/** The longest source Mermaid draws (`maxTextSize`); a longer one is "too large to draw". */
export const MAX_DIAGRAM_SOURCE = 50_000;
/** The most edges Mermaid draws (`maxEdges`); more is "too large to draw". */
export const MAX_DIAGRAM_EDGES = 500;
/** How many rendered diagrams the cache keeps, by source and theme; the oldest goes first. */
export const DIAGRAM_CACHE_SIZE = 50;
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
    }
  | { kind: 'invalid'; message: string }
  | { kind: 'too-large' };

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
// covers the labels; this pass covers the whole SVG, whatever Mermaid let through.

/** An attribute that may hold a link: only `#…`, a part of the diagram itself, stays. */
const LINK_ATTRIBUTES = ['href', 'xlink:href', 'src', 'action', 'formaction', 'srcset', 'ping'];

let hooked = false;

/** Removes from an element what may run or load: `on*`, links out of the diagram. */
function strip(element: Element): void {
  for (const attribute of [...element.attributes]) {
    const name = attribute.name.toLowerCase();
    if (name.startsWith('on')) element.removeAttribute(attribute.name);
    else if (LINK_ATTRIBUTES.includes(name) && !attribute.value.trim().startsWith('#')) {
      element.removeAttribute(attribute.name);
    }
  }
}

/**
 * The cleaned SVG of Mermaid's output, as a fragment of nodes: DOMPurify with the SVG, HTML and
 * MathML profiles (HTML for the labels in `foreignObject`, MathML for their math), no `script`, no `on*`, no link but `#…`, no
 * `foreignObject` content outside DOMPurify's HTML profile; then every element checked once more.
 * Undefined if nothing of it is an SVG.
 */
export function cleanSvg(svg: string): DocumentFragment | undefined {
  if (!hooked) {
    hooked = true;
    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node instanceof Element) strip(node);
    });
  }
  const fragment = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true, mathMl: true },
    ADD_TAGS: ['foreignObject', 'style', 'use'],
    ADD_ATTR: ['dominant-baseline'],
    // The labels: HTML inside `foreignObject`, kept as HTML (as Mermaid's own pass does).
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea'],
    FORBID_ATTR: ['formaction', 'action', 'ping'],
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  // DOMPurify gives no fragment where it cannot run (no DOM).
  if (!fragment) return undefined;
  for (const element of fragment.querySelectorAll('*')) strip(element);
  for (const element of fragment.querySelectorAll('script')) element.remove();
  return fragment.querySelector('svg') ? fragment : undefined;
}

let nextId = 0;

/** A new ID for a diagram on the page, for its SVG's IDs. */
export function newDiagramId(): string {
  nextId++;
  return `ocdiagram${String(nextId)}`;
}

/**
 * The SVG of a result for one diagram: its IDs prefixed with `id`, cleaned (`cleanSvg`), its links
 * inert, its size as drawn. Undefined if nothing of it is left.
 */
export function placeSvg(svg: string, id: string): SVGSVGElement | undefined {
  const fragment = cleanSvg(svg.replaceAll(ID_TOKEN, id));
  const element = fragment?.querySelector('svg');
  if (!element) return undefined;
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

type MermaidApi = (typeof import('mermaid'))['default'];

let loading: Promise<MermaidApi> | undefined;

/** Mermaid, loaded with the first diagram (a chunk of its own), then kept. */
function mermaid(): Promise<MermaidApi> {
  loading ??= import('mermaid').then((module) => module.default);
  return loading;
}

/** Mermaid's messages for a diagram over its limits. */
const TOO_LARGE = /maximum text size|edge limit exceeded|too many|exceed/i;

/** The configuration of Mermaid for a theme (SPEC-CHAT-10). */
function configuration(theme: DiagramTheme) {
  return {
    startOnLoad: false,
    securityLevel: 'strict' as const,
    theme: 'base' as const,
    themeVariables: theme.variables,
    darkMode: theme.dark,
    maxTextSize: MAX_DIAGRAM_SOURCE,
    maxEdges: MAX_DIAGRAM_EDGES,
    suppressErrorRendering: true,
    // No media in a label: Mermaid lays labels out in the page, where an image would load.
    dompurifyConfig: {
      FORBID_TAGS: ['img', 'image', 'picture', 'source', 'video', 'audio', 'track', 'iframe'],
    },
    // Mermaid draws the background of an HTML label half transparent, a colour no theme has: the
    // diagram's background instead (its own rules come first; these, scoped to the diagram, win).
    themeCSS:
      '.labelBkg, [data-look=neo].labelBkg { background-color: var(--oc-diagram-background); }',
    // Fatal only: a parse error is shown in the diagram's block, not on the console.
    logLevel: 'fatal' as const,
    // What a diagram's `%%{init}%%` may not change: the security settings, the theme and its CSS,
    // the sanitizer's configuration.
    secure: [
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

let renders = 0;

/** Renders with Mermaid: the real renderer. */
const mermaidRenderer: DiagramRenderer = async (source, theme) => {
  if (source.length > MAX_DIAGRAM_SOURCE) return { kind: 'too-large' };
  const api = await mermaid();
  api.initialize(configuration(theme));
  try {
    await api.parse(source);
  } catch (error) {
    const message = messageOf(error);
    return TOO_LARGE.test(message) ? { kind: 'too-large' } : { kind: 'invalid', message };
  }
  renders++;
  watchLeftovers();
  drawing = true;
  try {
    const { svg } = await api.render(`${ID_TOKEN}${String(renders)}`, source);
    // One token for every render: the IDs are made unique when the SVG is placed.
    const tokenised = svg.replaceAll(`${ID_TOKEN}${String(renders)}`, ID_TOKEN);
    return {
      kind: 'svg',
      svg: tokenised,
      title: firstText(tokenised, 'title'),
      description: firstText(tokenised, 'desc'),
    };
  } catch (error) {
    const message = messageOf(error);
    return TOO_LARGE.test(message) ? { kind: 'too-large' } : { kind: 'invalid', message };
  } finally {
    // What Mermaid leaves in the page: its measuring element, after a failed render too, and
    // what it adds later (the observer).
    drawing = false;
    sweep();
  }
};

let renderer: DiagramRenderer = mermaidRenderer;

/** Tests render with a stand-in; `undefined`: Mermaid again. Empties the cache. */
export function setDiagramRenderer(next: DiagramRenderer | undefined): void {
  renderer = next ?? mermaidRenderer;
  cache.clear();
}

// The cache and the queue.

const cache = new Map<string, DiagramResult>();
let queue: Promise<unknown> = Promise.resolve();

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
    cache.clear();
    themeGeneration.value++;
  };
  const observer = new MutationObserver(changed);
  observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
}

/**
 * The result of a diagram in the theme of the page now: from the cache, else rendered after the
 * diagrams asked before it (one at a time: Mermaid measures in the page).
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
  const result = queue.then(async () => {
    const again = cache.get(key);
    if (again) return again;
    let done: DiagramResult;
    try {
      done = await renderer(source, theme);
    } catch (error) {
      done = { kind: 'invalid', message: messageOf(error) };
    }
    cache.set(key, done);
    while (cache.size > DIAGRAM_CACHE_SIZE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return done;
  });
  queue = result.catch(() => undefined);
  return result;
}
