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
    unknownPart: t('Unknown content: {0}', '{0}'),
    rawData: t('Data'),
    copy: t('Copy'),
    plainText: t('Text'),
    toolStatus: {
      streaming: t('Preparing'),
      running: t('Running'),
      completed: t('Done'),
      error: t('Failed'),
      interrupted: t('Interrupted'),
    },
    seconds: t('{0} s', '{0}'),
    toolInput: t('Input'),
    toolOutput: t('Output'),
    toolError: t('Error'),
    showAll: t('Show all {0} lines', '{0}'),
    incomplete: t('Incomplete: OpenCode stopped before this was saved.'),
    gap: t('The beginning of this text is missing.'),
    jumpToLatest: t('Jump to latest'),
    loadingOlder: t('Loading older messages...'),
    task: t('Task'),
    answering: t('OpenCode is answering'),
    answerFinished: t('Answer finished'),
    answerFinishedFile: t('Answer finished, 1 file changed'),
    answerFinishedFiles: t('Answer finished, {0} files changed', '{0}'),
    answerFailed: t('The answer failed'),
    answerStopped: t('The answer was stopped'),
    input: t('Message to OpenCode'),
    placeholder: t('Ask OpenCode'),
    deleted: t('This session was deleted.'),
    close: t('Close'),
    retry: t('Retry'),
    loading: t('Loading the session...'),
    folder: t('Folder: {0}', '{0}'),
    send: t('Send'),
    stop: t('Stop'),
    sendBlocked: t('Not connected to OpenCode. Your message is kept.'),
    tooLong: t('The message is too long: {0} characters at most.', '{0}'),
    noProvider: t('No model provider is set up in OpenCode.'),
    providerGuide: t('How to set one up'),
    providerLogin: t('Log in'),
    cancelled: t('Cancelled'),
    compactAndRetry: t('Compact and retry'),
    errorDetails: t('OpenCode reported: {0}', '{0}'),
    retrying: t('Retrying in {0} s (attempt {1})', '{0}', '{1}'),
    pendingPermission: t('Permission needed: {0}', '{0}'),
    pendingQuestion: t('Question waiting: {0}', '{0}'),
    pendingNote: t(
      'This version cannot answer it yet: stop the session, or change the OpenCode rule that asks (user guide, Known pitfalls).',
    ),
    keyHint: t('Enter to send · Shift+Enter for a new line'),
    workingOn: t('Working: {0}', '{0}'),
    model: t('Model'),
    agent: t('Agent'),
    writing: t('Being written'),
  };
}
