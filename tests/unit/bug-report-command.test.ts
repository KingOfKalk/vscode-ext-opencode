// NFR-REL-06 (#431, decision 6 (a) of #20): "OpenCode: Collect Bug Report" opens the report as an
// untitled Markdown document; Copy copies what the document holds, Open Issue Page copies it too
// and opens the issue form. Nothing is sent by the extension.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  binaryResolved,
  type BugReportDeps,
  describeFailure,
  ExitRecorder,
  ISSUE_MAX_CHARS,
  issueFormUrl,
  type ManagerFacts,
  registerBugReport,
} from '../../src/diagnostics/command';
import { COMMANDS } from '../../src/ids';
import type { InstanceFailure } from '../../src/instance/manager';
import type { ExitInfo, RunningInstance } from '../../src/instance/process';
import { Logger } from '../../src/log/logger';
import { LogRing } from '../../src/log/ring';
import { mock } from './vscode-mock';

const ROOT = join(import.meta.dirname, '..', '..');
const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as unknown;
const REVIEW = 'Review this before you share it. It has no prompts, answers or file contents.';

function manager(overrides: Partial<ManagerFacts> = {}): ManagerFacts & { fire(): void } {
  const listeners = new Set<(change: { state: 'running' }) => void>();
  return {
    state: 'idle',
    failure: undefined,
    instance: undefined,
    checkedBinary: undefined,
    onDidChangeState: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire: () => {
      for (const listener of listeners) listener({ state: 'running' });
    },
    ...overrides,
  };
}

function deps(overrides: Partial<BugReportDeps> = {}): BugReportDeps {
  const lines: string[] = [];
  const sink = {
    trace: (m: string) => lines.push(m),
    debug: (m: string) => lines.push(m),
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
    error: (m: string) => lines.push(m),
  };
  return {
    manager: manager(),
    connection: { status: { state: 'disconnected' } },
    providers: { state: 'unknown' },
    store: {
      rootSessions: () => [],
      sessions: () => [],
      workingSessions: () => [],
      waitingSessions: () => [],
      permissions: () => [],
      held: undefined,
    },
    logger: new Logger(sink),
    rings: { extension: new LogRing(), server: new LogRing() },
    logLevel: () => 3,
    serverLogLevel: () => undefined,
    rootFolder: () => '/home/alice/work',
    extension: {
      version: '0.8.0',
      commit: undefined,
      dev: false,
      packageJSON: { repository: (PACKAGE as { repository: unknown }).repository },
    },
    storage: { workspace: '/home/alice/.cfg/ws', global: '/home/alice/.cfg/global' },
    ...overrides,
  };
}

/** The document the command opens: the test may edit or close it. */
interface FakeDocument {
  text: string;
  isClosed: boolean;
  getText(): string;
}

let opened: FakeDocument[] = [];
let registered: { dispose(): void }[] = [];

beforeEach(() => {
  opened = [];
  mock.notifications = [];
  mock.external = [];
  mock.clipboard = '';
  mock.answer = undefined;
  mock.shownDocuments = [];
  vi.spyOn(vscode.workspace, 'openTextDocument').mockImplementation(((options: {
    language?: string;
    content?: string;
  }) => {
    expect(options.language).toBe('markdown');
    const document: FakeDocument = {
      text: options.content ?? '',
      isClosed: false,
      getText: () => document.text,
    };
    opened.push(document);
    return Promise.resolve(document);
  }) as never);
});

afterEach(() => {
  for (const each of registered.splice(0)) each.dispose();
  vi.restoreAllMocks();
});

async function run(made: BugReportDeps = deps()): Promise<void> {
  registered = registerBugReport(made);
  const command = mock.commands.get(COMMANDS.bugReportCollect);
  if (!command) throw new Error('not registered');
  await command();
}

describe('Collect Bug Report (NFR-REL-06)', () => {
  it('opens the report as Markdown with the review line first, shortened, and offers Copy and Open Issue Page', async () => {
    const extension = new LogRing();
    extension.push(
      'info',
      'Starting OpenCode in /home/alice/work, database /home/alice/.cfg/ws/opencode/opencode.db',
    );
    await run(deps({ rings: { extension, server: new LogRing() } }));
    expect(opened).toHaveLength(1);
    const text = opened[0]?.text ?? '';
    expect(text.split('\n')[0]).toBe(`> ${REVIEW}`);
    expect(text).not.toContain('alice');
    expect(text).toContain(
      'Starting OpenCode in <workspace>, database <storage>/opencode/opencode.db',
    );
    expect(mock.shownDocuments).toHaveLength(1);
    expect(mock.notifications).toEqual([
      {
        kind: 'info',
        message: 'Review the bug report in the editor, then copy it or open the issue page.',
        items: ['Copy', 'Open Issue Page'],
      },
    ]);
    // Nothing leaves on its own.
    expect(mock.clipboard).toBe('');
    expect(mock.external).toEqual([]);
  });

  it('Copy copies what the document holds now, with the user’s edits; then offers Open Issue Page', async () => {
    mock.answer = (message, items) => {
      if (items.includes('Copy')) {
        if (opened[0]) opened[0].text = 'edited by the user';
        return 'Copy';
      }
      return undefined;
    };
    await run();
    expect(mock.clipboard).toBe('edited by the user');
    expect(mock.notifications.at(-1)).toEqual({
      kind: 'info',
      message: 'The bug report is on the clipboard.',
      items: ['Open Issue Page'],
    });
    expect(mock.external).toEqual([]);
  });

  it('Open Issue Page copies the report and opens the issue form, nothing else', async () => {
    mock.answer = (_message, items) =>
      items.includes('Open Issue Page') ? 'Open Issue Page' : undefined;
    await run();
    expect(mock.external).toEqual([
      'https://github.com/KingOfKalk/vscode-ext-opencode/issues/new?template=bug.yml',
    ]);
    expect(mock.clipboard).toBe(opened[0]?.text);
    expect(mock.notifications.at(-1)?.message).toBe(
      'The bug report is on the clipboard: paste it into the issue form.',
    );
  });

  it('a report over 65,536 characters: save and attach', async () => {
    const extension = new LogRing();
    for (let i = 0; i < 2_000; i++) extension.push('info', `line ${String(i)} ${'z'.repeat(100)}`);
    mock.answer = (_message, items) =>
      items.includes('Open Issue Page') ? 'Open Issue Page' : undefined;
    await run(deps({ rings: { extension, server: new LogRing() } }));
    expect(opened[0]?.text.length).toBeGreaterThan(ISSUE_MAX_CHARS);
    expect(mock.clipboard).toBe(opened[0]?.text);
    expect(mock.notifications.at(-1)?.message).toBe(
      'The bug report is on the clipboard, but it is longer than an issue takes (65,536 characters): save it as a file and attach it to the issue.',
    );
  });

  it.each(['Copy', 'Open Issue Page'])(
    'edited, then closed (Save As or Don’t Save): %s copies nothing, never the collected text, and says so',
    async (action) => {
      mock.answer = (_message, items) => {
        const document = opened[0];
        if (document && items.includes(action)) {
          document.text = 'the user took the name out';
          document.isClosed = true;
          return action;
        }
        return undefined;
      };
      await run();
      expect(mock.clipboard).toBe('');
      expect(mock.external).toEqual([]);
      expect(mock.notifications.at(-1)).toEqual({
        kind: 'warning',
        message: 'The report editor was closed. Collect the report again.',
        items: [],
      });
    },
  );

  it('edited, then Copy, then edited again and Open Issue Page: each copies the latest text', async () => {
    mock.answer = (_message, items) => {
      const document = opened[0];
      if (!document) return undefined;
      if (items.includes('Copy')) {
        document.text = 'first edit';
        return 'Copy';
      }
      if (items.includes('Open Issue Page')) {
        expect(mock.clipboard).toBe('first edit');
        document.text = 'second edit';
        return 'Open Issue Page';
      }
      return undefined;
    };
    await run();
    expect(mock.clipboard).toBe('second edit');
    expect(mock.external).toHaveLength(1);
  });

  it('closed after Copy: Open Issue Page opens nothing and the clipboard keeps the edited text', async () => {
    mock.answer = (_message, items) => {
      const document = opened[0];
      if (!document) return undefined;
      if (items.includes('Copy')) {
        document.text = 'edited';
        return 'Copy';
      }
      if (items.includes('Open Issue Page')) {
        document.isClosed = true;
        return 'Open Issue Page';
      }
      return undefined;
    };
    await run();
    expect(mock.clipboard).toBe('edited');
    expect(mock.external).toEqual([]);
    expect(mock.notifications.at(-1)?.message).toBe(
      'The report editor was closed. Collect the report again.',
    );
  });

  it('without a repository URL there is no Open Issue Page', async () => {
    await run(
      deps({ extension: { version: '1', commit: undefined, dev: false, packageJSON: {} } }),
    );
    expect(mock.notifications[0]?.items).toEqual(['Copy']);
  });

  it('logs the size and the counts only', async () => {
    const lines: string[] = [];
    const logger = new Logger({
      trace: () => undefined,
      debug: () => undefined,
      info: (m) => lines.push(m),
      warn: () => undefined,
      error: () => undefined,
    });
    await run(deps({ logger }));
    expect(lines).toEqual([
      expect.stringMatching(/^Collected a bug report: \d+ bytes, 0 \+ 0 log lines$/),
    ]);
  });

  it('the MCP seam: a section provider adds its section', async () => {
    await run(
      deps({
        sections: () => [
          { title: 'MCP servers', empty: 'No MCP servers are configured.', lines: [] },
        ],
      }),
    );
    expect(opened[0]?.text).toContain('## MCP servers\n\nNo MCP servers are configured.');
  });
});

describe('the facts of the report (NFR-REL-06)', () => {
  it('records the last exit of each instance from activation on', async () => {
    let exit: (info: ExitInfo) => void = () => undefined;
    const instance = {
      exited: new Promise<ExitInfo>((resolve) => {
        exit = resolve;
      }),
    } as unknown as RunningInstance;
    const fake = manager();
    const recorder = new ExitRecorder(fake);
    expect(recorder.last).toBeUndefined();
    (fake as { instance: RunningInstance | undefined }).instance = instance;
    fake.fire();
    fake.fire();
    exit({ code: null, signal: 'SIGTERM' });
    await instance.exited;
    expect(recorder.last).toEqual({ code: null, signal: 'SIGTERM' });
    recorder.dispose();
  });

  it('describes a failure by its kind and numbers, never its detail, output or stderr', () => {
    const secret = 'secret plan in /home/alice';
    expect(describeFailure(undefined)).toBeUndefined();
    expect(
      describeFailure({ kind: 'crashed', exit: { code: 1, signal: null }, stderrTail: [secret] }),
    ).toBe('crashed (code 1, signal none)');
    expect(
      describeFailure({ kind: 'exitedEarly', code: null, signal: 'SIGKILL', stderrTail: [secret] }),
    ).toBe('exitedEarly (code none, signal SIGKILL)');
    expect(
      describeFailure({ kind: 'tooOld', path: secret, version: '2.3.0', minimum: '2.4.1' }),
    ).toBe('tooOld (2.3.0, minimum 2.4.1)');
    expect(describeFailure({ kind: 'pathTooLong', length: 300, limit: 258 })).toBe(
      'pathTooLong (300 of 258 characters)',
    );
    const failures: InstanceFailure[] = [
      { kind: 'notFound', configured: secret },
      { kind: 'versionFailed', path: secret, detail: secret },
      { kind: 'versionUnreadable', path: secret, output: secret },
      { kind: 'spawnFailed', detail: secret },
      { kind: 'startTimeout', stderrTail: [secret] },
      { kind: 'notLoopback', url: secret },
      { kind: 'infoFailed', detail: secret },
    ];
    for (const failure of failures) {
      expect(describeFailure(failure)).toBe(failure.kind);
    }
  });

  it('says whether the binary resolved', () => {
    expect(binaryResolved({ checkedBinary: undefined, failure: undefined })).toBe(
      'not checked yet',
    );
    expect(
      binaryResolved({ checkedBinary: undefined, failure: { kind: 'notFound', configured: '' } }),
    ).toBe('no');
    expect(
      binaryResolved({ checkedBinary: undefined, failure: { kind: 'versionTimeout', path: 'x' } }),
    ).toBe('yes');
    expect(binaryResolved({ checkedBinary: undefined, failure: { kind: 'aborted' } })).toBe(
      'not checked yet',
    );
  });

  it('opens the issue form of the repository in package.json, which has the form', () => {
    expect(issueFormUrl(PACKAGE)).toBe(
      'https://github.com/KingOfKalk/vscode-ext-opencode/issues/new?template=bug.yml',
    );
    expect(issueFormUrl({ repository: { url: 'https://example.com/x.git' } })).toBeUndefined();
    expect(issueFormUrl(undefined)).toBeUndefined();
    const form = readFileSync(join(ROOT, '.github', 'ISSUE_TEMPLATE', 'bug.yml'), 'utf8');
    expect(form).toContain('id: report');
    expect(form).toContain('OpenCode: Collect Bug Report');
    // The report holds Markdown with fences: the field must not wrap it in a block of its own.
    expect(form).not.toMatch(/render:/);
    expect(readFileSync(join(ROOT, '.github', 'ISSUE_TEMPLATE', 'config.yml'), 'utf8')).toContain(
      'blank_issues_enabled: true',
    );
  });

  it('has the texts in English and German', () => {
    const de = JSON.parse(
      readFileSync(join(ROOT, 'l10n', 'bundle.l10n.de.json'), 'utf8'),
    ) as Record<string, string>;
    for (const key of [
      REVIEW,
      'Review the bug report in the editor, then copy it or open the issue page.',
      'Open Issue Page',
      'The bug report is on the clipboard.',
      'The bug report is on the clipboard: paste it into the issue form.',
      'The bug report could not be collected.',
      'The bug report could not be copied.',
      'The report editor was closed. Collect the report again.',
    ]) {
      expect(de[key], key).toBeTruthy();
      expect(de[key], key).not.toBe(key);
    }
  });
});

describe('docs/user-guide.md: Collect a bug report (NFR-REL-06, NFR-DOC-02)', () => {
  it('names the command, what the report holds and leaves out, Copy, Open Issue Page and the issue limit', () => {
    const guide = readFileSync(join(ROOT, 'docs', 'user-guide.md'), 'utf8');
    const section = guide.split('### Collect a bug report')[1]?.split('\n## ')[0] ?? '';
    for (const text of [
      '**OpenCode: Collect Bug Report**',
      'It has no prompts, answers, tool input or output, file contents, credentials or configuration values.',
      '`~`',
      '`<workspace>`',
      '**Copy**',
      '**Open Issue Page**',
      '65,536 characters',
      'The extension sends nothing itself',
    ]) {
      expect(section, text).toContain(text);
    }
  });
});
