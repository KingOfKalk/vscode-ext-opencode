// SPEC-SES-01 welcome content, SPEC-INST-01 AC-1, SPEC-INST-10 AC-1, SPEC-INST-12, SPEC-CFG-09:
// which welcome state and which notices the Sessions view shows for every state of the instance,
// the connection and the provider check.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ConnectionStatus } from '../../src/api/connection';
import type { ProviderState } from '../../src/api/providers';
import type { InstanceFailure, InstanceState } from '../../src/instance/manager';
import {
  folderInUse,
  treeMessage,
  viewDescription,
  type WelcomeState,
  welcomeState,
} from '../../src/ui/sessionsWelcome';
import { format } from './l10n-format';

const german = JSON.parse(
  readFileSync(new URL('../../l10n/bundle.l10n.de.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const inGerman: typeof format = (message, ...args) => format(german[message] ?? message, ...args);

const failed = (failure: InstanceFailure): ConnectionStatus => ({
  state: 'error',
  reason: { kind: 'failed', failure },
});
const CONNECTED: ConnectionStatus = { state: 'connected', version: '2.4.2' };

const state = (
  status: ConnectionStatus,
  options: { instance?: InstanceState; provider?: ProviderState; rows?: number } = {},
): WelcomeState =>
  welcomeState({
    status,
    instance: options.instance ?? 'running',
    provider: options.provider ?? 'ok',
    rows: options.rows ?? 0,
  });

describe('welcomeState', () => {
  it('explains restricted mode and starts nothing (SPEC-INST-10 AC-1)', () => {
    expect(
      state({ state: 'error', reason: { kind: 'untrusted' } }, { instance: 'untrusted' }),
    ).toBe('untrusted');
  });

  it('offers the three fix actions when OpenCode is missing, too old or unusable (SPEC-INST-01 AC-1)', () => {
    for (const failure of [
      { kind: 'notFound', configured: '' },
      { kind: 'notFound', configured: '/opt/opencode' },
    ] satisfies InstanceFailure[]) {
      expect(state(failed(failure), { instance: 'failed' }), failure.kind).toBe('notFound');
    }
    expect(
      state(failed({ kind: 'tooOld', path: '/x', version: '2.3.2', minimum: '2.4.1' }), {
        instance: 'failed',
      }),
    ).toBe('tooOld');
  });

  it('does not say "not found" for a binary that exists but cannot be used', () => {
    for (const failure of [
      { kind: 'unsafePath', path: 'C:\\a%b\\opencode.cmd' },
      { kind: 'versionTimeout', path: '/x' },
      { kind: 'versionFailed', path: '/x', detail: 'boom' },
      { kind: 'versionUnreadable', path: '/x', output: '?' },
    ] satisfies InstanceFailure[]) {
      expect(state(failed(failure), { instance: 'failed' }), failure.kind).toBe('unusable');
      // The reason is above the list: the welcome text itself is static.
      expect(
        treeMessage(
          {
            status: failed(failure),
            instance: 'failed',
            provider: 'unknown',
            rows: 0,
            hasFolder: true,
          },
          format,
        ),
        failure.kind,
      ).toBeTruthy();
    }
  });

  it('offers Retry when the server did not start, crashed or was lost', () => {
    for (const failure of [
      { kind: 'spawnFailed', detail: 'EACCES' },
      { kind: 'startTimeout', stderrTail: [] },
      { kind: 'crashed', exit: { code: 1, signal: null }, stderrTail: [] },
    ] satisfies InstanceFailure[]) {
      expect(state(failed(failure), { instance: 'failed' }), failure.kind).toBe('disconnected');
    }
    expect(state({ state: 'disconnected' }, { instance: 'running' })).toBe('disconnected');
    expect(state({ state: 'disconnected' }, { instance: 'stopped' })).toBe('disconnected');
  });

  it('says "connecting" while the view starts the instance, so Retry does not flash (SPEC-INST-02 AC-2)', () => {
    expect(state({ state: 'disconnected' }, { instance: 'idle' })).toBe('connecting');
    for (const instance of ['checking', 'starting', 'restarting', 'running'] as const) {
      expect(state({ state: 'connecting' }, { instance }), instance).toBe('connecting');
    }
  });

  it('shows the missing provider before the empty list (SPEC-CFG-09)', () => {
    expect(state(CONNECTED, { provider: 'none' })).toBe('noProvider');
    expect(state(CONNECTED, { provider: 'none', rows: 3 })).toBe('noProvider');
  });

  it('waits for the first provider check before it says there are no sessions', () => {
    expect(state(CONNECTED, { provider: 'checking' })).toBe('connecting');
    expect(state(CONNECTED, { provider: 'checking', rows: 2 })).toBe('none');
  });

  it('offers "Start a session" when all is well and nothing is there yet', () => {
    expect(state(CONNECTED, { provider: 'ok' })).toBe('empty');
    // A failed provider check blocks nothing.
    expect(state(CONNECTED, { provider: 'unknown' })).toBe('empty');
  });

  it('shows no welcome content when there are rows', () => {
    expect(state(CONNECTED, { provider: 'ok', rows: 1 })).toBe('none');
  });
});

describe('treeMessage', () => {
  const message = (
    status: ConnectionStatus,
    options: { provider?: ProviderState; rows?: number; hasFolder?: boolean } = {},
    t: typeof format = format,
  ) =>
    treeMessage(
      {
        status,
        instance: 'running',
        provider: options.provider ?? 'ok',
        rows: options.rows ?? 0,
        hasFolder: options.hasFolder ?? true,
      },
      t,
    );

  it('says why the server is not usable, without the server log', () => {
    expect(message(failed({ kind: 'notFound', configured: '' }))).toBe(
      'OpenCode was not found on PATH. Install it or set its path.',
    );
    expect(message(failed({ kind: 'startTimeout', stderrTail: ['secret line'] }))).toBe(
      'OpenCode did not start within 15 s.',
    );
  });

  it('is in German with the German bundle', () => {
    expect(message(failed({ kind: 'notFound', configured: '' }), {}, inGerman)).toBe(
      'OpenCode wurde nicht im PATH gefunden. Installieren Sie es oder legen Sie seinen Pfad fest.',
    );
  });

  it('says that no folder is open (SPEC-INST-12 AC-1), also next to other notices', () => {
    expect(message(CONNECTED, { hasFolder: false })).toBe(
      'No folder is open: sessions are not tied to a project.',
    );
    expect(message(CONNECTED, { hasFolder: false }, inGerman)).toBe(
      'Es ist kein Ordner geöffnet: Sitzungen sind keinem Projekt zugeordnet.',
    );
    expect(message(failed({ kind: 'notFound', configured: '' }), { hasFolder: false })).toBe(
      'OpenCode was not found on PATH. Install it or set its path.\n' +
        'No folder is open: sessions are not tied to a project.',
    );
  });

  it('adds the missing provider above existing rows, where the welcome content does not show (SPEC-CFG-09)', () => {
    expect(message(CONNECTED, { provider: 'none', rows: 2 })).toBe(
      'No model provider is set up in OpenCode.',
    );
    // With no rows the welcome content says it.
    expect(message(CONNECTED, { provider: 'none', rows: 0 })).toBeUndefined();
  });

  it('is empty when there is nothing to say', () => {
    expect(message(CONNECTED, { rows: 2 })).toBeUndefined();
    expect(message({ state: 'connecting' })).toBeUndefined();
    expect(message({ state: 'error', reason: { kind: 'untrusted' } })).toBeUndefined();
  });
});

describe('folderInUse and viewDescription (SPEC-INST-12 AC-1)', () => {
  const api = { name: 'api', scheme: 'file' };
  const web = { name: 'web', scheme: 'file' };
  const remote = { name: 'remote', scheme: 'vscode-vfs' };

  it('is the first folder, as the instance takes it, if it is on disk', () => {
    expect(folderInUse([api, web])).toBe(api);
    expect(folderInUse([remote, api])).toBeUndefined();
    expect(folderInUse([])).toBeUndefined();
    expect(folderInUse(undefined)).toBeUndefined();
  });

  it('names the folder in use in a multi-root workspace only', () => {
    expect(viewDescription([api, web])).toBe('api');
    expect(viewDescription([api])).toBeUndefined();
    expect(viewDescription([])).toBeUndefined();
    expect(viewDescription(undefined)).toBeUndefined();
  });

  it('names no folder when the first one is not on disk: the instance runs in the home directory', () => {
    expect(viewDescription([remote, api])).toBeUndefined();
  });
});
