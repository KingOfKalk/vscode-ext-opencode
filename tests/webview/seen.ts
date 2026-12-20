// The text of a Thinking row as a sighted user sees it (issue 476): the counter is drawn from the
// `data-text` of its element by the style sheet (no text node, so it is not part of the name of the
// button, WCAG 2.5.3), and the name for screen readers of the plain row is hidden.

/** The counter of a Thinking row: its text, which the style sheet draws. */
export const clockText = (clock: Element): string => clock.getAttribute('data-text') ?? '';

/** The visible text of `node`: the counters as drawn, the hidden names left out. */
export function seenText(node: Element | null | undefined): string {
  const clone = node?.cloneNode(true) as Element | undefined;
  if (!clone) return '';
  clone.querySelectorAll('[data-oc-id="chat.reasoning-name"]').forEach((name) => name.remove());
  clone.querySelectorAll('[data-oc-id="chat.reasoning-clock"]').forEach((clock) => {
    clock.replaceWith(clone.ownerDocument.createTextNode(clockText(clock)));
  });
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}
