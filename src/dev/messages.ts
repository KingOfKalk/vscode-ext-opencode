// The message the dev commands send to a chat editor (SPEC-DIST-06): not part of the chat
// protocol (src/chat/protocol.ts), which has no dev message. It carries no `protocol` field, so
// the app ignores it; only the dev tools of the webview (src/webview/dev) read it.

/** What a dev command makes the webview do. */
export type DevAction = 'showElementIds' | 'toggleLoudPalette';

export interface DevMessage {
  type: 'dev';
  action: DevAction;
}

const ACTIONS: readonly string[] = ['showElementIds', 'toggleLoudPalette'] satisfies DevAction[];

export function isDevMessage(value: unknown): value is DevMessage {
  if (typeof value !== 'object' || value === null) return false;
  const { type, action } = value as { type?: unknown; action?: unknown };
  return type === 'dev' && typeof action === 'string' && ACTIONS.includes(action);
}
