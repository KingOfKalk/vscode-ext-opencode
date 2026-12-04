// The message the dev commands send to a chat editor (SPEC-DIST-06): not part of the chat
// protocol (src/chat/protocol.ts), which has no dev message. It carries no `protocol` field, so
// the app ignores it; only the dev tools of the webview (src/webview/dev) read it.

/**
 * The `type` of a dev message, and a marker of the dev build: scripts/check-vsix.mjs looks for it
 * in a release, so a release that has any code of this module fails.
 */
export const DEV_MESSAGE_TYPE = 'oc-dev-message';

/** What a dev command makes the webview do. */
export type DevAction = 'showElementIds' | 'toggleLoudPalette';

export interface DevMessage {
  type: typeof DEV_MESSAGE_TYPE;
  action: DevAction;
}

const ACTIONS: readonly string[] = ['showElementIds', 'toggleLoudPalette'] satisfies DevAction[];

export function isDevMessage(value: unknown): value is DevMessage {
  if (typeof value !== 'object' || value === null) return false;
  const { type, action } = value as { type?: unknown; action?: unknown };
  return type === DEV_MESSAGE_TYPE && typeof action === 'string' && ACTIONS.includes(action);
}
