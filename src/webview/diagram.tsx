// A Mermaid diagram in an answer (SPEC-CHAT-10, FR-CHAT-11 to -13, issue 390): a fenced block with
// the language `mermaid`. Its header names the language and has Show source (a toggle) and Copy
// source; below it the diagram, drawn when it comes into view, or its source:
// - the fence is still open (the answer is writing it): the source, "Diagram is still being written.";
// - closed, not drawn yet: the source;
// - drawn: the SVG (mermaid.ts, cleaned before it is placed), an image named by the diagram's
//   `accTitle` and `accDescr`, else "Diagram"; as wide as drawn up to the answer's width, then it
//   scrolls sideways; its box as high as drawn, rounded up to the grid unit (issue 132);
// - invalid: the source and "Diagram could not be rendered: <message>";
// - over the limits (mermaid.ts: characters, statements, nodes and edges, time): the source and
//   "This diagram is too large to draw.".
// The buttons run commands through the host (FR-UI-01): Copy source `opencode.chat.copyCode` with
// exactly the fenced content, Show source `opencode.chat.toggleDiagramSource` with the diagram's key.
import { useSignalEffect } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { DiagramStrings } from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import {
  cachedDiagram,
  type DiagramResult,
  newDiagramId,
  placeSvg,
  renderDiagram,
  themeGeneration,
} from './mermaid';

/** The diagrams on the page by their key: what `toggleDiagramSource` switches. */
const TOGGLES = new Map<string, () => void>();

/** The key of the focused diagram, if a diagram (or a button of it) has the focus. */
export function focusedDiagram(): string | undefined {
  const active = document.activeElement;
  const element = active instanceof Element ? active.closest<HTMLElement>('[data-diagram]') : null;
  return element?.dataset.diagram;
}

/**
 * `opencode.chat.toggleDiagramSource` in the page: the diagram named, else the focused one, shows
 * its source or its diagram again. A key no diagram on the page has does nothing.
 */
export function toggleDiagram(key: string | undefined): void {
  const toggle = key === undefined ? undefined : TOGGLES.get(key);
  toggle?.();
}

/** What a diagram needs from the app. */
export interface DiagramContext {
  strings: DiagramStrings;
  /** Copy source: through the host, exactly the fenced content. */
  copy: (source: string) => void;
  /** Show source: through the host, which runs the command back in this page. */
  toggle: (key: string) => void;
  /** "Copied", and the Copy button: the code block's. */
  copied: string;
}

/** The state of a diagram's block: the state of `chat.diagram` (docs/ui-elements.md). */
type Shown = 'writing' | 'rendering' | 'rendered' | 'invalid' | 'too-large';

/** "Diagram could not be rendered: {0}" filled in. */
function fill(text: string, value: string): string {
  return text.replace('{0}', value);
}

/** Copy source, as the Copy of a code block: "Copied" with a check mark for 2 s. */
function CopySource({ source, context }: { source: string; context: DiagramContext }) {
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (copied === 0) return undefined;
    const timer = setTimeout(() => setCopied(0), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = context.strings.copySource;
  return (
    <>
      <span {...elementProps('chat.copy-status')} class="oc-copy-status" role="status">
        {copied > 0 ? context.copied : ''}
      </span>
      <button
        {...elementProps('chat.diagram-copy', copied > 0 ? 'copied' : undefined)}
        class="oc-icon-button oc-copy-button"
        type="button"
        aria-label={label}
        title={label}
        onClick={() => {
          context.copy(source);
          setCopied((count) => count + 1);
        }}
      >
        <Codicon id="chat.copy-icon" name={copied > 0 ? 'check' : 'copy'} />
      </button>
    </>
  );
}

/** The drawn SVG, placed once per result, with IDs of this diagram. */
function DiagramSvg({ svg, id, label }: { svg: string; id: string; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return undefined;
    const placed = placeSvg(svg, id);
    element.replaceChildren(...(placed ? [placed] : []));
    if (!placed) return undefined;
    // The box is as high as the SVG and a horizontal scroll bar (when the diagram is wider than the
    // answer), rounded up to the grid unit (issue 132); again when the answer's width changes.
    const height = Number.parseFloat(placed.getAttribute('height') ?? '');
    const drawn = Math.ceil(
      Number.isFinite(height) ? height : placed.getBoundingClientRect().height,
    );
    const fit = () => {
      const bar = Math.max(0, element.offsetHeight - element.clientHeight);
      const total = `${String(drawn + bar)}px`;
      element.style.height = `calc(round(up, ${total}, var(--oc-grid)) - ${String(bar)}px)`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [svg, id]);
  return (
    <div
      {...elementProps('chat.diagram-svg')}
      class="oc-diagram-svg"
      role="img"
      aria-label={label}
      ref={box}
    />
  );
}

/**
 * A Mermaid diagram. `closed`: its closing fence is there (else the answer is still writing it).
 * `codes`: where the block's source is kept for "OpenCode: Copy Code" on the focused block.
 */
export function Diagram({
  source,
  closed,
  context,
  codes,
}: {
  source: string;
  closed: boolean;
  context: DiagramContext;
  codes: WeakMap<Element, string>;
}) {
  const { strings } = context;
  const root = useRef<HTMLDivElement>(null);
  const [key] = useState(newDiagramId);
  const [inView, setInView] = useState(typeof IntersectionObserver === 'undefined');
  // Drawn before (the history renders it again): at once, at its height (`cachedDiagram`). Kept
  // with its source: a result of another source (the answer changed it) is never shown.
  const [rendered, setRendered] = useState<{ source: string; result: DiagramResult } | undefined>(
    () => {
      const cached = closed ? cachedDiagram(source) : undefined;
      return cached && { source, result: cached };
    },
  );
  const result = rendered?.source === source ? rendered.result : undefined;
  const [showSource, setShowSource] = useState(false);
  const [generation, setGeneration] = useState(themeGeneration.peek());

  useSignalEffect(() => {
    setGeneration(themeGeneration.value);
  });

  useEffect(() => {
    TOGGLES.set(key, () => setShowSource((shown) => !shown));
    return () => {
      TOGGLES.delete(key);
    };
  }, [key]);

  useEffect(() => {
    const element = root.current;
    if (!element || typeof IntersectionObserver === 'undefined') return undefined;
    // In view as the latest entry says: a theme change draws again only the diagrams in view.
    const observer = new IntersectionObserver((entries) => {
      const latest = entries.at(-1);
      if (latest) setInView(latest.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The latest render asked for: only its result is shown (an earlier one, of another source or
  // theme, is not). Leaving the view asks for nothing, so a render on its way still lands.
  const asked = useRef(0);
  useEffect(() => {
    if (!closed || !inView) return;
    asked.current++;
    const ticket = asked.current;
    void renderDiagram(source).then((done) => {
      if (asked.current === ticket) setRendered({ source, result: done });
    });
  }, [source, closed, inView, generation]);

  const shown: Shown = !closed
    ? 'writing'
    : result === undefined
      ? 'rendering'
      : result.kind === 'svg'
        ? 'rendered'
        : result.kind;
  const drawn = result?.kind === 'svg' && closed ? result : undefined;
  const label = drawn
    ? [drawn.title, drawn.description].filter((text) => text !== '').join('. ') || strings.name
    : strings.name;
  const notice =
    shown === 'writing'
      ? strings.writing
      : shown === 'invalid' && result?.kind === 'invalid'
        ? fill(strings.invalid, result.message)
        : shown === 'too-large'
          ? strings.tooLarge
          : undefined;
  const sourceShown = !drawn || showSource;
  return (
    <div
      {...elementProps('chat.diagram', shown)}
      class="oc-code-block oc-diagram"
      data-code-block=""
      data-diagram={key}
      ref={(element) => {
        root.current = element;
        if (element) codes.set(element, source);
      }}
    >
      <div {...elementProps('chat.diagram-header')} class="oc-code-header">
        <span {...elementProps('chat.diagram-language')} class="oc-code-language">
          {strings.language}
        </span>
        <CopySource source={source} context={context} />
        {drawn && (
          <button
            {...elementProps('chat.diagram-toggle', showSource ? 'pressed' : undefined)}
            class="oc-icon-button oc-diagram-toggle"
            type="button"
            aria-pressed={showSource ? 'true' : 'false'}
            aria-label={strings.showSource}
            title={strings.showSource}
            onClick={() => context.toggle(key)}
          >
            <Codicon id="chat.diagram-toggle-icon" name="code" />
          </button>
        )}
      </div>
      {notice !== undefined && (
        <p {...elementProps('chat.diagram-notice')} class="oc-diagram-notice">
          {notice}
        </p>
      )}
      {sourceShown ? (
        <pre {...elementProps('chat.diagram-source')} class="oc-code oc-diagram-source">
          {source}
        </pre>
      ) : (
        <DiagramSvg svg={drawn.svg} id={key} label={label} />
      )}
      {!sourceShown && drawn?.excludes === true && (
        <p {...elementProps('chat.diagram-notice')} class="oc-diagram-notice">
          {strings.excludes}
        </p>
      )}
      {!sourceShown && drawn?.settings === true && (
        <p {...elementProps('chat.diagram-notice')} class="oc-diagram-notice">
          {strings.settings}
        </p>
      )}
    </div>
  );
}
