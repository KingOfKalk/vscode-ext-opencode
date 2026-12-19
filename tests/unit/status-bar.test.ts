// SPEC-SES-03: texts of the Status Bar item per connection state and with the session counts, in
// English and German, and the item itself with the stand-in `vscode`.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection, type ConnectionStatus, type InstanceSource } from '../../src/api/connection';
import type { InstanceFailure, InstanceState, StateChange } from '../../src/instance/manager';
import type { RunningInstance } from '../../src/instance/process';
import { SessionStore } from '../../src/store/store';
import { StatusBar } from '../../src/ui/statusBar';
import {
  escapeMarkdown,
  ICON,
  type StatusSummary,
  statusBarView,
} from '../../src/ui/statusBarText';
import { format } from './l10n-format';
import { type MarkdownString, mock } from './vscode-mock';
import { answered, asks, ev, fill, newStore, ROOT, started } from './waiting-fixture';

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
      `${ICON}   connecting`,
      `${ICON}   disconnected`,
      `${ICON}   restricted`,
      `${ICON}   error`,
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
      `${ICON}   verbindet`,
      `${ICON}   getrennt`,
      `${ICON}   eingeschränkt`,
      `${ICON}   Fehler`,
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

const SUMMARY: StatusSummary = {
  open: 2,
  working: 1,
  waiting: 2,
  subagents: 1,
  lines: [
    { title: 'Fix the build', statusText: 'Waiting for permission', subagents: 1 },
    { title: 'a | b', statusText: 'Working', subagents: 0 },
  ],
  hidden: 0,
};
const CONNECTED: ConnectionStatus = { state: 'connected', version: '2.4.2' };

describe('statusBarView with the session counts (SPEC-SES-03)', () => {
  it('shows the counts, zero ones hidden except the open count', () => {
    expect(statusBarView(CONNECTED, format, SUMMARY).text).toBe(
      `${ICON}   $(window) 2   $(sync) 1   $(bell) 2   $(organization) 1`,
    );
    expect(
      statusBarView(CONNECTED, format, {
        ...SUMMARY,
        open: 0,
        working: 0,
        waiting: 0,
        subagents: 0,
      }).text,
    ).toBe(`${ICON}   $(window) 0`);
    expect(statusBarView(CONNECTED, format, { ...SUMMARY, working: 0, subagents: 0 }).text).toBe(
      `${ICON}   $(window) 2   $(bell) 2`,
    );
  });

  it('spaces the parts: three spaces after the icon and between groups, one between icon and number (#146)', () => {
    const zero = { ...SUMMARY, open: 0, working: 0, waiting: 0, subagents: 0 };
    const cases: [string, StatusSummary, string][] = [
      // 0: only the open count.
      ['0 counts', zero, '$(window) 0'],
      // 1: one group beside the open count.
      ['1 group', { ...zero, open: 1, working: 1 }, '$(window) 1   $(sync) 1'],
      // n: all four groups.
      [
        'all groups',
        { ...zero, open: 3, working: 2, waiting: 1, subagents: 4 },
        '$(window) 3   $(sync) 2   $(bell) 1   $(organization) 4',
      ],
      // Very large counts stay whole numbers with the same spacing.
      [
        'very large counts',
        { ...zero, open: 1000, working: 1000, waiting: 1000, subagents: 1000 },
        '$(window) 1000   $(sync) 1000   $(bell) 1000   $(organization) 1000',
      ],
    ];
    for (const [name, summary, counts] of cases) {
      const { text } = statusBarView(CONNECTED, format, summary);
      expect(text, name).toBe(`${ICON}   ${counts}`);
      // Runs of one or three spaces only, none at either end.
      expect(text, name).not.toMatch(/ {4}|(?<! ) {2}(?! )|^ | $/);
    }
  });

  it('puts the same three spaces after the icon in the states with a word, in German too (#146)', () => {
    for (const translate of [format, inGerman]) {
      for (const [name, status] of CASES) {
        if (name === 'connected') continue;
        const { text } = statusBarView(status, translate, SUMMARY);
        expect(text.startsWith(`${ICON}   `), name).toBe(true);
        expect(text.slice(ICON.length + 3), name).toMatch(/^\S+$/);
      }
    }
  });

  it('keeps the label as it was, whatever the spacing (#146)', () => {
    const big = { ...SUMMARY, open: 1000, working: 1000, waiting: 1000, subagents: 1000 };
    expect(statusBarView(CONNECTED, format, big).label).toBe(
      'OpenCode connected, 1000 open, 1000 working, 1000 are waiting for you, 1000 subagents running',
    );
  });

  it('spells the counts out for screen readers', () => {
    expect(statusBarView(CONNECTED, format, { ...SUMMARY, waiting: 2 }).label).toBe(
      'OpenCode connected, 2 open, 1 working, 2 are waiting for you, 1 subagent running',
    );
    expect(statusBarView(CONNECTED, format, { ...SUMMARY, subagents: 3 }).label).toContain(
      '3 subagents running',
    );
    expect(
      statusBarView(CONNECTED, format, { ...SUMMARY, working: 0, waiting: 0, subagents: 0 }).label,
    ).toBe('OpenCode connected, 2 open');
  });

  it('uses the warning colour while someone waits, and not for an error or for restricted mode', () => {
    expect(statusBarView(CONNECTED, format, SUMMARY).warning).toBe(true);
    expect(statusBarView(CONNECTED, format, { ...SUMMARY, waiting: 0 }).warning).toBe(false);
    expect(statusBarView(CONNECTED, format).warning).toBe(false);
    for (const [name, status] of CASES) {
      if (name === 'connected') continue;
      const view = statusBarView(status, format, SUMMARY);
      expect(view.warning, name).toBe(false);
      // Not connected: no counts, the connection text as before.
      expect(view.text, name).not.toContain('$(window)');
    }
  });

  it('has a table of the sessions in the tooltip, between the state and the version', () => {
    const view = statusBarView(CONNECTED, format, SUMMARY);
    expect(view.tooltip).toBe(
      [
        '**OpenCode connected**',
        [
          '| Session | Status | Subagents |',
          '| --- | --- | --- |',
          '| Fix the build | Waiting for permission | 1 |',
          '| a \\| b | Working | 0 |',
        ].join('\n'),
        'OpenCode version: 2\\.4\\.2',
      ].join('\n\n'),
    );
    expect(view.commands).toEqual([]);
  });

  it('keeps a title from breaking the table or becoming Markdown', () => {
    const view = statusBarView(CONNECTED, format, {
      ...SUMMARY,
      lines: [{ title: '[x](command:evil)\n| **b**', statusText: 'Working', subagents: 0 }],
    });
    expect(view.tooltip).toContain('| \\[x\\]\\(command:evil\\) \\| \\*\\*b\\*\\* | Working | 0 |');
  });

  it('says how many rows it leaves out, and has no table without rows', () => {
    expect(statusBarView(CONNECTED, format, { ...SUMMARY, hidden: 3 }).tooltip).toContain(
      'and 3 more',
    );
    const none = statusBarView(CONNECTED, format, { ...SUMMARY, lines: [] });
    expect(none.tooltip).toBe('**OpenCode connected**\n\nOpenCode version: 2\\.4\\.2');
  });

  it('is in German with the German bundle', () => {
    const view = statusBarView(CONNECTED, inGerman, { ...SUMMARY, subagents: 2 });
    expect(view.label).toBe(
      'OpenCode verbunden, 2 geöffnet, 1 in Arbeit, 2 warten auf Sie, 2 Subagenten aktiv',
    );
    expect(view.tooltip).toContain('| Sitzung | Status | Subagenten |');
    expect(statusBarView(CONNECTED, inGerman, { ...SUMMARY, subagents: 1 }).label).toContain(
      '1 Subagent aktiv',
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

describe('StatusBar', () => {
  let source: FakeSource;
  let connection: Connection;
  let store: SessionStore;
  let bar: StatusBar;

  beforeEach(() => {
    mock.reset();
    source = new FakeSource();
    store = newStore();
    connection = new Connection({
      source,
      store,
      log: {
        info: () => undefined,
        warn: () => undefined,
        debug: () => undefined,
        apiCall: () => undefined,
        event: () => undefined,
      },
    });
    bar = new StatusBar({ connection, store, rootFolder: () => ROOT });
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
      text: `${ICON}   disconnected`,
      accessibilityInformation: { label: 'OpenCode disconnected' },
    });
    expect(item().backgroundColor).toBeUndefined();
  });

  // SPEC-SES-03 AC-3
  it('follows every state at once and trusts only the commands of its tooltip', () => {
    source.set('starting');
    expect(item().text).toBe(`${ICON}   connecting`);
    expect((item().tooltip as MarkdownString).isTrusted).toEqual({ enabledCommands: [] });
    source.set('stopped');
    expect(item().text).toBe(`${ICON}   disconnected`);
    expect((item().tooltip as MarkdownString).isTrusted).toEqual({
      enabledCommands: ['opencode.instance.retry'],
    });
    source.set('untrusted');
    expect(item()).toMatchObject({
      text: `${ICON}   restricted`,
      accessibilityInformation: { label: 'OpenCode in restricted mode' },
    });
    expect(item().backgroundColor).toBeUndefined();
    expect((item().tooltip as MarkdownString).isTrusted).toEqual({
      enabledCommands: ['workbench.trust.manage'],
    });
    source.set('failed', NOT_FOUND);
    expect(item().text).toBe(`${ICON}   error`);
    expect(item().backgroundColor).toEqual({ id: 'statusBarItem.errorBackground' });
    source.set('idle');
    expect(item().backgroundColor).toBeUndefined();
  });

  it('runs the Quick Pick of sessions on a click (SPEC-SES-04)', () => {
    expect(item().command).toBe('opencode.session.quickPick');
  });

  it('is removed on dispose', () => {
    bar.dispose();
    expect(item().visible).toBe(false);
  });
});

describe('StatusBar with sessions (SPEC-SES-03 AC-1, SPEC-API-10)', () => {
  class FakeConnection {
    status: ConnectionStatus = { state: 'connected', version: '2.4.2' };
    private readonly listeners = new Set<(status: ConnectionStatus) => void>();
    onDidChangeState(listener: (status: ConnectionStatus) => void) {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    }
    set(status: ConnectionStatus): void {
      this.status = status;
      for (const listener of [...this.listeners]) listener(status);
    }
  }

  let store: SessionStore;
  let connection: FakeConnection;
  let bar: StatusBar;
  let open: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    mock.reset();
    store = newStore();
    open = [];
    store.registerOpenSessions(() => open);
    connection = new FakeConnection();
    fill(
      store,
      [
        { id: 'A', title: 'Alpha' },
        { id: 'B', title: 'Beta' },
        { id: 'C', parentID: 'B', agent: 'explore' },
      ],
      {
        active: ['A', 'C'],
      },
    );
    asks(store, 'per_1', 'C');
    open = ['A', 'B'];
    bar = new StatusBar({ connection, store, rootFolder: () => ROOT });
  });

  afterEach(() => {
    bar.dispose();
    vi.useRealTimers();
  });

  const item = () => {
    const found = mock.statusBarItems[0];
    if (!found) throw new Error('no item');
    return found;
  };

  it('shows the four numbers and lists the sessions (AC-1)', () => {
    expect(item().text).toBe(`${ICON}   $(window) 2   $(sync) 1   $(bell) 1   $(organization) 1`);
    expect(item().accessibilityInformation).toEqual({
      label: 'OpenCode connected, 2 open, 1 working, 1 is waiting for you, 1 subagent running',
    });
    const tooltip = (item().tooltip as MarkdownString).value;
    expect(tooltip).toContain('| Beta \\(explore\\) | Waiting for permission | 0 |');
    expect(tooltip).toContain('| Alpha | Working | 0 |');
    expect(tooltip).toContain('| Beta | Idle | 1 |');
  });

  it('has the warning colour while someone waits, and loses it when the request is answered', () => {
    expect(item().backgroundColor).toEqual({ id: 'statusBarItem.warningBackground' });
    vi.advanceTimersByTime(300);
    answered(store, 'per_1', 'C');
    vi.advanceTimersByTime(300);
    expect(item().backgroundColor).toBeUndefined();
    expect(item().text).toBe(`${ICON}   $(window) 2   $(sync) 1   $(organization) 1`);
  });

  it('shows the error colour, not the warning one, for a failed instance', () => {
    connection.set({ state: 'error', reason: { kind: 'failed', failure: NOT_FOUND } });
    expect(item().text).toBe(`${ICON}   error`);
    expect(item().backgroundColor).toEqual({ id: 'statusBarItem.errorBackground' });
  });

  it('follows the connection state at once, without waiting for the throttle (AC-2)', () => {
    connection.set({ state: 'connecting' });
    expect(item().text).toBe(`${ICON}   connecting`);
    connection.set({ state: 'connected', version: '2.4.2' });
    expect(item().text).toContain('$(window) 2');
  });

  it('redraws on a store change at most every 250 ms, and the last state always shows', () => {
    const before = item().text;
    // The first change after the start runs at once; the next ones collapse into one at the end.
    started(store, 'B');
    expect(item().text).not.toBe(before);
    const mid = item().text;
    answered(store, 'per_1', 'C');
    store.applyEvent(ev('session.execution.succeeded', { sessionID: 'A' }));
    expect(item().text).toBe(mid);
    vi.advanceTimersByTime(250);
    expect(item().text).toBe(`${ICON}   $(window) 2   $(sync) 1   $(organization) 1`);
  });

  it('ignores changes it does not show', () => {
    const text = item().tooltip;
    store.applyEvent(ev('model.updated', {}));
    vi.advanceTimersByTime(1_000);
    expect(item().tooltip).toBe(text);
  });

  it('counts the open chat editors again after refresh()', () => {
    open = ['A'];
    bar.refresh();
    vi.advanceTimersByTime(300);
    expect(item().text).toContain('$(window) 1');
  });

  it('stops listening on dispose', () => {
    bar.dispose();
    started(store, 'B');
    vi.advanceTimersByTime(1_000);
    expect(item().visible).toBe(false);
  });
});
