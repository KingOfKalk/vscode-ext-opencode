// "OpenCode Dev: Show Element IDs" (SPEC-DIST-06): a label with the `data-oc-id` on every element
// that has one, in the dev build only. A fixed overlay that takes no pointer events; the labels
// follow scrolling, resizing and changes of the page, at most `REDRAW_MS` apart. Colours are theme
// variables, styles are set from here, so nothing of it is in main.css.

/** In the dev bundle only: scripts/check-vsix.mjs looks for it in a release. */
export const ELEMENT_IDS_MARKER = 'oc-dev-element-ids';

/** The most labels drawn at once; the badge counts the rest. */
export const MAX_LABELS = 400;
/** The least time between two redraws, in ms: about four a second, whatever the page does. */
export const REDRAW_MS = 250;
/** The height of a label, in px: labels at one spot are stacked by it. */
const LABEL_HEIGHT = 12;

/** Whether an element is drawn at all, and where. */
function visibleRect(el: Element, win: Window): DOMRect | undefined {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return undefined;
  if (
    rect.bottom < 0 ||
    rect.right < 0 ||
    rect.top > win.innerHeight ||
    rect.left > win.innerWidth
  ) {
    return undefined;
  }
  return rect;
}

/** The number of ancestors that have an ID: a child's label sits below its parent's. */
function depthOf(el: Element): number {
  let depth = 0;
  for (let up = el.parentElement; up; up = up.parentElement) {
    if (up.hasAttribute('data-oc-id')) depth++;
  }
  return depth;
}

function style(el: HTMLElement, css: Record<string, string>): void {
  for (const [name, value] of Object.entries(css)) el.style.setProperty(name, value);
}

/**
 * Draws the labels into `overlay`: 0 elements gives the badge only. All boxes are read first and
 * the labels are written in one go, so the page lays out once, not once per element. Labels that
 * would sit on the same spot are moved down one label height each, so none hides another
 * completely.
 */
export function drawLabels(doc: Document, win: Window, overlay: HTMLElement): void {
  const elements = [...doc.querySelectorAll('[data-oc-id]')];
  // Read phase: nothing is written to the page until every box is known.
  const boxes = elements.flatMap((el) => {
    const rect = visibleRect(el, win);
    return rect ? [{ id: el.getAttribute('data-oc-id') ?? '', rect, depth: depthOf(el) }] : [];
  });
  // Write phase: into a fragment, then into the page once.
  const fragment = doc.createDocumentFragment();
  const taken = new Set<string>();
  let drawn = 0;
  for (const { id, rect, depth } of boxes) {
    if (drawn >= MAX_LABELS) break;
    const left = Math.round(rect.left);
    let top = Math.round(rect.top) + depth * LABEL_HEIGHT;
    while (taken.has(`${String(left)},${String(top)}`)) top += LABEL_HEIGHT;
    taken.add(`${String(left)},${String(top)}`);
    const label = doc.createElement('div');
    label.textContent = id;
    style(label, {
      position: 'absolute',
      left: `${String(left)}px`,
      top: `${String(top)}px`,
      padding: '0 3px',
      font: `10px/${String(LABEL_HEIGHT)}px var(--vscode-editor-font-family, monospace)`,
      'white-space': 'nowrap',
      color: 'var(--vscode-badge-foreground)',
      background: 'var(--vscode-badge-background)',
      outline: '1px solid var(--vscode-contrastBorder, transparent)',
    });
    fragment.append(label);
    drawn++;
  }
  const badge = doc.createElement('div');
  badge.textContent = `${String(elements.length)} element IDs, ${String(boxes.length)} in view${
    boxes.length > drawn ? `, ${String(drawn)} labelled` : ''
  }`;
  style(badge, {
    position: 'absolute',
    right: '4px',
    bottom: '4px',
    padding: '2px 6px',
    font: '11px var(--vscode-font-family, sans-serif)',
    color: 'var(--vscode-statusBar-foreground)',
    background: 'var(--vscode-statusBar-background)',
    outline: '1px solid var(--vscode-contrastBorder, transparent)',
  });
  fragment.append(badge);
  overlay.replaceChildren(fragment);
}

/** The overlay of one page: `toggle()` shows or hides it and returns whether it shows. */
export function createElementIds(
  doc: Document,
  win: Window & typeof globalThis,
): { toggle(): boolean } {
  let stop: (() => void) | undefined;
  const show = () => {
    const overlay = doc.createElement('div');
    overlay.id = ELEMENT_IDS_MARKER;
    overlay.setAttribute('aria-hidden', 'true');
    style(overlay, {
      position: 'fixed',
      inset: '0',
      'z-index': '2147483647',
      'pointer-events': 'none',
      overflow: 'hidden',
    });
    doc.body.append(overlay);
    let lastDraw = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    const redraw = () => {
      frame = undefined;
      lastDraw = Date.now();
      drawLabels(doc, win, overlay);
    };
    /** A redraw at the next frame, but not sooner than `REDRAW_MS` after the last one. */
    const schedule = () => {
      if (timer !== undefined || frame !== undefined) return;
      timer = setTimeout(
        () => {
          timer = undefined;
          frame = win.requestAnimationFrame(redraw);
        },
        Math.max(0, lastDraw + REDRAW_MS - Date.now()),
      );
    };
    // What the overlay does to itself is no change of the page.
    const observer = new win.MutationObserver((records) => {
      if (records.every((record) => overlay.contains(record.target))) return;
      schedule();
    });
    observer.observe(doc.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-oc-id', 'class', 'style', 'hidden'],
    });
    win.addEventListener('scroll', schedule, true);
    win.addEventListener('resize', schedule);
    redraw();
    return () => {
      observer.disconnect();
      win.removeEventListener('scroll', schedule, true);
      win.removeEventListener('resize', schedule);
      clearTimeout(timer);
      if (frame !== undefined) win.cancelAnimationFrame(frame);
      overlay.remove();
    };
  };
  return {
    toggle() {
      if (stop) {
        stop();
        stop = undefined;
      } else {
        stop = show();
      }
      return stop !== undefined;
    },
  };
}
