// The dev tools of the chat editor (SPEC-DIST-06), installed by src/webview/main.tsx behind
// `if (__DEV__)`: they answer the dev commands of the extension host.
import { isDevMessage } from '../../dev/messages';
import { createElementIds } from './elementIds';
import { createLoudPalette } from './loudPalette';

/** Listens for the dev messages of the host; returns a function that stops it. */
export function installDevTools(
  win: Window & typeof globalThis,
  variables: readonly string[],
): () => void {
  const ids = createElementIds(win.document, win);
  const palette = createLoudPalette(win.document, variables);
  const onMessage = (event: MessageEvent) => {
    if (!isDevMessage(event.data)) return;
    if (event.data.action === 'showElementIds') ids.toggle();
    else palette.toggle();
  };
  win.addEventListener('message', onMessage);
  return () => win.removeEventListener('message', onMessage);
}
