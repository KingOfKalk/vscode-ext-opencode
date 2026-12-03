// Why an answer failed, in words (SPEC-CHAT-16): the cause from OpenCode's error type, with the
// context overflow of OS-3, which has no type of its own. No VS Code API here.
import type { Translate } from '../instance/messages';
import type { ViewError } from './protocol';

/** The error type of a step that was stopped (an interrupt): no error, "Cancelled" (SPEC-CHAT-07). */
export const ABORTED = 'aborted';

/** The cause shown for an error type; `overflow` is the OS-3 sequence (the store marks it). */
export function errorCause(type: string, overflow: boolean, t: Translate): string {
  if (overflow) return t('Context window exceeded; compaction suggested');
  switch (type) {
    case 'provider.auth':
      return t('Authentication with the provider failed');
    case 'provider.rate-limit':
      return t('Rate limit reached');
    case 'provider.quota':
    case 'provider.free-limit':
    case 'provider.go-limit':
    case 'provider.budget-limit':
    case 'provider.model-budget-limit':
    case 'provider.chatgpt-limit':
    case 'provider.chatgpt-workspace-limit':
      return t('Quota exceeded');
    case 'provider.transport':
    case 'provider.timeout':
      return t('Network failure or timeout');
    case 'provider.content-filter':
      return t('The provider blocked the answer (content filter)');
    default:
      return t('OpenCode reported an error: {0}', type);
  }
}

/**
 * The error block of a failed step. `partial`: the step shows text, Thinking or tool calls before
 * the error; when the provider stopped it (`provider.*`), the block says the answer is incomplete.
 */
export function viewError(
  error: { type: string; message: string },
  overflow: boolean,
  t: Translate,
  partial = false,
): ViewError {
  const view: ViewError = {
    cause: errorCause(error.type, overflow, t),
    message: error.message,
    type: error.type,
  };
  if (overflow) view.overflow = true;
  if (partial && error.type.startsWith('provider.')) view.incomplete = true;
  return view;
}
