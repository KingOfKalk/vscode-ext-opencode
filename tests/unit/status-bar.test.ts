// SPEC-SES-03, connection part: texts of the Status Bar item per connection state, in English and
// German, and the item itself with the stand-in `vscode`.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Connection, type ConnectionStatus, type InstanceSource } from '../../src/api/connection';
import type { InstanceFailure, InstanceState, StateChange } from '../../src/instance/manager';
import type { RunningInstance } from '../../src/instance/process';
import { SessionStore } from '../../src/store/store';
import { ConnectionStatusBar } from '../../src/ui/statusBar';
import { escapeMarkdown, ICON, statusBarView } from '../../src/ui/statusBarText';
import { format } from './l10n-format';
import { type MarkdownString, mock } from './vscode-mock';

const german = JSON.parse(
  readFileSync(new URL('../../l10n/bundle.l10n.de.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const inGerman: typeof format = (message, ...args) => format(german[message] ?? message, ...args);

const NOT_FOUND: InstanceFailure = { kind: 'notFound', configured: '' };

const CASES: [string, ConnectionStatus][] = [
  ['connected', { state: 'connected', version: '2.4.2' }],
  ['connecting', { state: 'connecting' }],
  ['disconnected', { state: 'disconnected' }],
  ['untrusted', { state: 'error', reason: { kind: 'untrusted' } }],
  ['failed', { state: 'error', reason: { kind: 'failed', failure: NOT_FOUND } }],
];

describe('statusBarView (SPEC-SES-03)', () => {
  it('shows only the icon when connected, and the connection state in words otherwise', () => {
    const text = CASES.map(([, status]) => statusBarView(status, format).text);
    expect(text).toEqual([
      ICON,
      `${ICON} connecting`,
      `${ICON} disconnected`,
      `${ICON} OpenCode: restricted`,
      `${ICON} error`,
    ]);
  });

  it('spells the state out for screen readers', () => {
    const labels = CASES.map(([, status]) => statusBarView(status, format).label);
    expect(labels).toEqual([
      'OpenCode connected',
      'OpenCode connecting',
      'OpenCode disconnected',
      'OpenCode in restricted mode',
      'OpenCode error',
    ]);
  });

  it('has the state, the version and, where it helps, the Retry link or the trust action in the tooltip', () => {
    const [connected, connecting, disconnected, untrusted, failed] = CASES.map(([, status]) =>
      statusBarView({ ...status, version: '2.4.2' }, format),
    );
    expect(connected?.tooltip).toBe('**OpenCode connected**\n\nOpenCode version: 2\\.4\\.2');
    expect(connected?.commands).toEqual([]);
    expect(connecting?.commands).toEqual([]);
    expect(disconnected?.tooltip).toContain('[Retry](command:opencode.instance.retry)');
    expect(disconnected?.commands).toEqual(['opencode.instance.retry']);
    expect(untrusted?.tooltip).toContain('OpenCode needs a trusted workspace');
    expect(untrusted?.tooltip).toContain(
      '[Manage Workspace Trust](command:workbench.trust.manage)',
    );
    expect(untrusted?.commands).toEqual(['workbench.trust.manage']);
    expect(failed?.tooltip).toContain('OpenCode was not found on PATH');
    expect(failed?.tooltip).toContain('(command:opencode.instance.retry)');
  });

  it('does not call restricted mode an error, in English or German', () => {
    const [, status] = CASES.find(([name]) => name === 'untrusted') ?? [];
    if (!status) throw new Error('no case');
    for (const translate of [format, inGerman]) {
      const view = statusBarView(status, translate);
      expect(`${view.text} ${view.label}`).not.toMatch(/error|fehler/i);
    }
  });

  it('uses the error colour for a real error only, not for restricted mode (owner decision 2026-12-02)', () => {
    expect(CASES.map(([, status]) => statusBarView(status, format).error)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  it('does not let a failure message become Markdown', () => {
    const view = statusBarView(
      {
        state: 'error',
        reason: {
          kind: 'failed',
          failure: { kind: 'spawnFailed', detail: '[x](command:evil) *b*' },
        },
      },
      format,
    );
    expect(view.tooltip).toContain('\\[x\\]\\(command:evil\\) \\*b\\*');
    expect(escapeMarkdown('a_b <c>')).toBe('a\\_b \\<c\\>');
  });

  it('is in German with the German bundle, for every state', () => {
    const text = CASES.map(([, status]) => statusBarView(status, inGerman).text);
    expect(text).toEqual([
      ICON,
      `${ICON} verbindet`,
      `${ICON} getrennt`,
      `${ICON} OpenCode: eingeschränkt`,
      `${ICON} Fehler`,
    ]);
    expect(CASES.map(([, status]) => statusBarView(status, inGerman).label)).toEqual([
      'OpenCode verbunden',
      'OpenCode stellt die Verbindung her',
      'OpenCode ist nicht verbunden',
      'OpenCode im eingeschränkten Modus',
      'OpenCode-Fehler',
    ]);
    expect(statusBarView({ state: 'connected', version: '2.4.2' }, inGerman).tooltip).toContain(
      'OpenCode\\-Version: 2\\.4\\.2',
    );
  });
});

class FakeSource implements InstanceSource {
  state: InstanceState = 'idle';
  instance: RunningInstance | undefined;
  failure: InstanceFailure | undefined;
  private readonly listeners = new Set<(change: StateChange) => void>();
  onDidChangeState(listener: (change: StateChange) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  credentialsRejected(): void {
    // Not needed here.
  }
  set(state: InstanceState, failure?: InstanceFailure): void {
    this.state = state;
    this.failure = failure;
    for (const listener of this.listeners) listener({ state });
  }
}

describe('ConnectionStatusBar', () => {
  let source: FakeSource;
  let connection: Connection;
  let bar: ConnectionStatusBar;

  beforeEach(() => {
    mock.reset();
    source = new FakeSource();
    connection = new Connection({
      source,
      store: new SessionStore({ debug: () => undefined, warn: () => undefined }),
      log: {
        info: () => undefined,
        warn: () => undefined,
        debug: () => undefined,
        apiCall: () => undefined,
        event: () => undefined,
      },
    });
    bar = new ConnectionStatusBar(connection);
  });

  afterEach(() => {
    bar.dispose();
    connection.dispose();
  });

  const item = () => {
    const found = mock.statusBarItems[0];
    if (!found) throw new Error('no item');
    return found;
  };

  it('is there from the start, on the left with priority 100, and says disconnected (SPEC-INST-02 AC-1)', () => {
    expect(mock.statusBarItems).toHaveLength(1);
    expect(item()).toMatchObject({
      alignment: 1,
      priority: 100,
      visible: true,
      name: 'OpenCode',
      text: `${ICON} disconnected`,
      accessibilityInformation: { label: 'OpenCode disconnected' },
    });
    expect(item().backgroundColor).toBeUndefined();
  });

  it('follows every state at once and trusts only the commands of its tooltip', () => {
    source.set('starting');
    expect(item().text).toBe(`${ICON} connecting`);
    expect((item().tooltip as MarkdownString).isTrusted).toEqual({ enabledCommands: [] });
    source.set('stopped');
    expect(item().text).toBe(`${ICON} disconnected`);
    expect((item().tooltip as MarkdownString).isTrusted).toEqual({
      enabledCommands: ['opencode.instance.retry'],
    });
    source.set('untrusted');
    expect(item()).toMatchObject({
      text: `${ICON} OpenCode: restricted`,
      accessibilityInformation: { label: 'OpenCode in restricted mode' },
    });
    expect(item().backgroundColor).toBeUndefined();
    expect((item().tooltip as MarkdownString).isTrusted).toEqual({
      enabledCommands: ['workbench.trust.manage'],
    });
    source.set('failed', NOT_FOUND);
    expect(item().text).toBe(`${ICON} error`);
    expect(item().backgroundColor).toEqual({ id: 'statusBarItem.errorBackground' });
    source.set('idle');
    expect(item().backgroundColor).toBeUndefined();
  });

  it('is removed on dispose', () => {
    bar.dispose();
    expect(item().visible).toBe(false);
  });
});
