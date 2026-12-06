// The candidates of file links of a message (SPEC-CHAT-12): what the webview asks the host about
// (`resolvePaths`). The host decides; the webview links only what it named (`paths`).
import type { ViewMessage } from '../chat/protocol';
import { MAX_PATH_CANDIDATES, MAX_PATH_LENGTH } from '../chat/paths';
import { pathCandidates } from './markdown';

/** Messages are replaced, never changed: their candidates are found once per message object. */
const CANDIDATES = new WeakMap<ViewMessage, string[]>();

/**
 * The candidates of an answer, each once, in reading order, the first `MAX_PATH_CANDIDATES`: those
 * of its texts and reasoning (markdown.tsx) and the files of its tool calls. None for a user's
 * message: only answers link files.
 */
export function messageCandidates(message: ViewMessage): string[] {
  const known = CANDIDATES.get(message);
  if (known) return known;
  const found = new Set<string>();
  const add = (candidate: string) => {
    if (found.size < MAX_PATH_CANDIDATES && candidate.length <= MAX_PATH_LENGTH) {
      found.add(candidate);
    }
  };
  if (message.role === 'assistant') {
    for (const part of message.parts ?? []) {
      if (found.size >= MAX_PATH_CANDIDATES) break;
      if (part.kind === 'text' || part.kind === 'reasoning') {
        for (const candidate of pathCandidates(part.text)) add(candidate);
      } else if (part.kind === 'tool' && part.file !== undefined) {
        add(part.file);
      }
    }
  }
  const candidates = [...found];
  CANDIDATES.set(message, candidates);
  return candidates;
}

/** A short fingerprint of a list (FNV-1a): what a message asked last, without keeping it all. */
export function fingerprint(items: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const item of items) {
    for (let index = 0; index < item.length; index++) {
      hash ^= item.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    // The separator: `a`, `b` is no `ab`.
    hash ^= 0x0a;
    hash = Math.imul(hash, 0x01000193);
  }
  return `${String(items.length)}:${(hash >>> 0).toString(16)}`;
}
