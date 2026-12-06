// User-facing texts of the instance manager (SPEC-INST-01, -03, -06, -10). Every text goes through
// `t`, which is `vscode.l10n.t` in the extension (SPEC-PLAT-01); the unit tests pass a formatter.
import type { InstanceFailure } from './manager';

export type Translate = (message: string, ...args: (string | number | boolean)[]) => string;

/** The fix actions a failure Notification offers (SPEC-INST-01, SPEC-INST-06). */
export type FixAction = 'installGuide' | 'setPath' | 'retry' | 'restart' | 'showLog';

/**
 * The text of a failure. With `withLog` (the Notification, SPEC-INST-03 AC-4) it ends with the last
 * lines of the server log; without (the "OpenCode" channel, SPEC-PLAT-04) server output stays in
 * the "OpenCode Server" channel.
 */
export function failureMessage(failure: InstanceFailure, t: Translate, withLog = true): string {
  const tail = (lines: string[]) =>
    !withLog
      ? ''
      : lines.length === 0
        ? `\n${t('OpenCode wrote nothing to its log.')}`
        : `\n${t('Last lines of its log:')}\n${lines.join('\n')}`;
  switch (failure.kind) {
    case 'notFound':
      return failure.configured.trim() === ''
        ? t('OpenCode was not found on PATH. Install it or set its path.')
        : t('OpenCode was not found at {0}. Install it or correct its path.', failure.configured);
    case 'unsafePath':
      return t(
        'The path {0} contains % or ", which the Windows shell would interpret. Move OpenCode to a folder without these characters.',
        failure.path,
      );
    case 'versionTimeout':
      return t('{0} --version did not answer within 10 s.', failure.path);
    case 'versionFailed':
      return t('{0} --version failed: {1}', failure.path, failure.detail);
    case 'versionUnreadable':
      return t('{0} --version printed no version: {1}', failure.path, failure.output);
    case 'tooOld':
      return t(
        'OpenCode {0} is older than the supported minimum {1}.',
        failure.version,
        failure.minimum,
      );
    case 'spawnFailed':
      return t('OpenCode could not be started: {0}', failure.detail);
    case 'pathTooLong':
      return t(
        'The workspace path is {0} characters long, but Windows starts OpenCode in a folder of at most {1} characters (MAX_PATH). Move the workspace to a shorter path.',
        failure.length,
        failure.limit,
      );
    case 'startTimeout':
      return `${t('OpenCode did not start within 15 s.')}${tail(failure.stderrTail)}`;
    case 'exitedEarly':
      return `${t('OpenCode exited while starting ({0}).', failure.signal ?? String(failure.code))}${tail(failure.stderrTail)}`;
    case 'badUrlLine':
      return `${t('OpenCode did not report its address.')}${tail(failure.stderrTail)}`;
    case 'notLoopback':
      return t(
        'OpenCode listens on {0}, which is not a loopback address. It was stopped.',
        failure.url,
      );
    case 'infoFailed':
      return t('OpenCode started but does not answer: {0}', failure.detail);
    case 'aborted':
      return t('Starting OpenCode was cancelled.');
    case 'crashed':
      return t('OpenCode stopped unexpectedly.');
  }
}

/** Binary problems offer the three fix actions; a start failure the log; a crash "Restart". */
export function failureActions(failure: InstanceFailure): FixAction[] {
  switch (failure.kind) {
    case 'notFound':
    case 'unsafePath':
    case 'versionTimeout':
    case 'versionFailed':
    case 'versionUnreadable':
    case 'tooOld':
      return ['installGuide', 'setPath', 'retry'];
    case 'crashed':
      return ['restart', 'showLog'];
    default:
      return ['showLog', 'retry'];
  }
}

export function actionLabel(action: FixAction, t: Translate): string {
  switch (action) {
    case 'installGuide':
      return t('Open install guide');
    case 'setPath':
      return t('Set path');
    case 'retry':
      return t('Retry');
    case 'restart':
      return t('Restart');
    case 'showLog':
      return t('Show log');
  }
}

/** The one-time warning per version above the tested range (SPEC-INST-01 AC-3). */
export function newerVersionMessage(version: string, range: string, t: Translate): string {
  return t(
    'OpenCode {0} is newer than the tested range {1}; some features may not work.',
    version,
    range,
  );
}

/** SPEC-INST-10: for commands that need the instance in an untrusted workspace. */
export function untrustedMessage(t: Translate): string {
  return t('OpenCode needs a trusted workspace because the agent can run code from this folder.');
}

export function manageTrustLabel(t: Translate): string {
  return t('Manage Workspace Trust');
}
