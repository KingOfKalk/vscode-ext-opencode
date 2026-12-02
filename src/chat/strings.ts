// The texts of the chat editor webview, localized by the host and sent in `init` (SPEC-PLAT-01,
// SPEC-CHAT-17): the webview has no language logic of its own.
import type { Translate } from '../instance/messages';
import type { ChatStrings } from './protocol';

/**
 * Texts with `{0}` keep it: the webview fills it in. `{0}` is passed as the argument, so `l10n.t`
 * gives it back as it is.
 */
export function chatStrings(t: Translate): ChatStrings {
  return {
    history: t('Messages'),
    empty: t('No messages yet.'),
    you: t('You'),
    assistant: t('OpenCode'),
    thinking: t('Thinking'),
    tool: t('Tool: {0}', '{0}'),
    unknownPart: t('Not shown yet: {0}', '{0}'),
    input: t('Message to OpenCode'),
    placeholder: t('Ask OpenCode'),
    deleted: t('This session was deleted.'),
    close: t('Close'),
    retry: t('Retry'),
    loading: t('Loading the session...'),
    folder: t('Folder: {0}', '{0}'),
  };
}
