// The texts and fix actions of the instance Notifications (SPEC-INST-01, -03, -06, -10).
import { describe, expect, it } from 'vitest';
import type { InstanceFailure } from '../../src/instance/manager';
import {
  actionLabel,
  failureActions,
  failureMessage,
  manageTrustLabel,
  untrustedMessage,
} from '../../src/instance/messages';
import { format } from './l10n-format';

const FAILURES: [InstanceFailure, string][] = [
  [
    { kind: 'notFound', configured: '' },
    'OpenCode was not found on PATH. Install it or set its path.',
  ],
  [
    { kind: 'notFound', configured: '/opt/opencode' },
    'OpenCode was not found at /opt/opencode. Install it or correct its path.',
  ],
  [
    { kind: 'versionTimeout', path: '/bin/opencode' },
    '/bin/opencode --version did not answer within 10 s.',
  ],
  [
    { kind: 'versionFailed', path: '/bin/opencode', detail: 'exit 2' },
    '/bin/opencode --version failed: exit 2',
  ],
  [
    { kind: 'versionUnreadable', path: '/bin/opencode', output: 'dev' },
    '/bin/opencode --version printed no version: dev',
  ],
  [
    { kind: 'tooOld', path: '/bin/opencode', version: '2.3.2', minimum: '2.4.1' },
    'OpenCode 2.3.2 is older than the supported minimum 2.4.1.',
  ],
  [{ kind: 'spawnFailed', detail: 'EACCES' }, 'OpenCode could not be started: EACCES'],
  [
    { kind: 'pathTooLong', length: 400, limit: 258 },
    'The workspace path is 400 characters long, but Windows starts OpenCode in a folder of at most 258 characters (MAX_PATH). Move the workspace to a shorter path.',
  ],
  [
    { kind: 'unsafePath', path: 'C:\\a%b\\opencode.cmd' },
    'The path C:\\a%b\\opencode.cmd contains % or ", which the Windows shell would interpret. Move OpenCode to a folder without these characters.',
  ],
  [{ kind: 'aborted' }, 'Starting OpenCode was cancelled.'],
  [
    { kind: 'startTimeout', stderrTail: [] },
    'OpenCode did not start within 15 s.\nOpenCode wrote nothing to its log.',
  ],
  [
    { kind: 'exitedEarly', code: 3, signal: null, stderrTail: ['a', 'b'] },
    'OpenCode exited while starting (3).\nLast lines of its log:\na\nb',
  ],
  [
    { kind: 'badUrlLine', stderrTail: ['x'] },
    'OpenCode did not report its address.\nLast lines of its log:\nx',
  ],
  [
    { kind: 'notLoopback', url: 'http://0.0.0.0:1' },
    'OpenCode listens on http://0.0.0.0:1, which is not a loopback address. It was stopped.',
  ],
  [{ kind: 'infoFailed', detail: 'HTTP 500' }, 'OpenCode started but does not answer: HTTP 500'],
  [
    { kind: 'crashed', exit: { code: 1, signal: null }, stderrTail: [] },
    'OpenCode stopped unexpectedly.',
  ],
];

describe('failureMessage', () => {
  it.each(FAILURES)('%j', (failure, message) => {
    expect(failureMessage(failure, format)).toBe(message);
  });
});

describe('failureMessage without the log (the "OpenCode" channel, SPEC-PLAT-04)', () => {
  it('leaves the server lines out', () => {
    const failure: InstanceFailure = { kind: 'startTimeout', stderrTail: ['server line 1'] };
    expect(failureMessage(failure, format, false)).toBe('OpenCode did not start within 15 s.');
    expect(
      failureMessage(
        { kind: 'exitedEarly', code: 1, signal: null, stderrTail: ['x'] },
        format,
        false,
      ),
    ).toBe('OpenCode exited while starting (1).');
    expect(failureMessage({ kind: 'badUrlLine', stderrTail: ['x'] }, format, false)).toBe(
      'OpenCode did not report its address.',
    );
  });
});

describe('failureActions', () => {
  it('offers the three fix actions for binary problems (SPEC-INST-01)', () => {
    expect(failureActions({ kind: 'notFound', configured: '' })).toEqual([
      'installGuide',
      'setPath',
      'retry',
    ]);
    expect(failureActions(FAILURES[5]![0])).toEqual(['installGuide', 'setPath', 'retry']);
  });

  it('offers Restart and Show log after repeated crashes (SPEC-INST-06 AC-2)', () => {
    const crashed = FAILURES.at(-1)![0];
    expect(failureActions(crashed).map((action) => actionLabel(action, format))).toEqual([
      'Restart',
      'Show log',
    ]);
  });

  it('offers the log and Retry after a start failure', () => {
    expect(failureActions({ kind: 'startTimeout', stderrTail: [] })).toEqual(['showLog', 'retry']);
  });

  it('labels every action', () => {
    for (const action of ['installGuide', 'setPath', 'retry', 'restart', 'showLog'] as const) {
      expect(actionLabel(action, format)).not.toBe('');
    }
  });
});

describe('Workspace Trust texts (SPEC-INST-10)', () => {
  it('explains why and offers to manage trust', () => {
    expect(untrustedMessage(format)).toBe(
      'OpenCode needs a trusted workspace because the agent can run code from this folder.',
    );
    expect(manageTrustLabel(format)).toBe('Manage Workspace Trust');
  });
});
