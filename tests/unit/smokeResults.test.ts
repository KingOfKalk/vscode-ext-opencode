import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderTestSummary } from '../../scripts/ci-summary.mjs';
import {
  hostProblems,
  LOGS,
  problems,
  readChannelLog,
  readLog,
  toReport,
  type CheckResult,
  VIEW_CHECK,
  webviewModules,
  withoutExpectedProblems,
} from '../smoke/results.mjs';

const at = (time: string, text: string) => `2026-11-24 22:15:${time} ${text}`;

describe('readLog', () => {
  let profile: string;

  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'smoke-'));
  });

  afterEach(() => {
    rmSync(profile, { recursive: true });
  });

  it('is empty without a log', () => {
    expect(readLog(profile, LOGS.host)).toBe('');
  });

  it('finds the log of the run', () => {
    const dir = join(profile, 'logs/20261124T221540/window1/exthost');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'exthost.log'), 'text\n');
    expect(readLog(profile, LOGS.host)).toBe('text\n');
  });

  it('finds a channel log of the extension, in any case of its ID, and no other', () => {
    const ours = join(
      profile,
      'logs/20261124T221540/window1/exthost/KingOfKalk.vscode-ext-opencode',
    );
    const other = join(profile, 'logs/20261124T221540/window1/exthost/someone.else');
    mkdirSync(ours, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(ours, 'OpenCode.log'), 'ours\n');
    writeFileSync(join(other, 'OpenCode.log'), 'theirs\n');
    expect(readChannelLog(profile, 'OpenCode')).toBe('ours\n');
    expect(readChannelLog(profile, 'OpenCode Server')).toBe('');
  });
});

describe('problems', () => {
  it('is empty without errors and warnings', () => {
    const log = [
      at('43.382', '[info] Extension activated'),
      at('43.400', '[info] Settings changed: {"message":"[error] no"}'),
      '',
    ].join('\n');
    expect(problems(log)).toEqual([]);
  });

  it('returns errors and warnings with the lines that belong to them', () => {
    const error = `${at('44.000', '[error] Error: boom')}\n\tat a.js:1:1`;
    const warning = at('45.000', '[warning] Something odd');
    const log = [at('43.000', '[info] a'), error, at('44.500', '[info] b'), warning, ''].join('\n');
    expect(problems(log)).toEqual([error, warning]);
  });
});

describe('withoutExpectedProblems', () => {
  const failed = at('44.000', '[error] OpenCode failed: notFound');
  const message = at(
    '44.001',
    '[error] OpenCode was not found at /tmp/vsx-a/no-opencode/opencode. Install it or correct its path.',
  );
  const entries = (...lines: string[]) => problems(lines.join('\n'));

  it('drops the two errors of opening the view with a binary path that names no file, and nothing else', () => {
    const crashed = at('44.002', '[error] OpenCode failed: crashed');
    const onPath = at(
      '44.003',
      '[error] OpenCode was not found on PATH. Install it or set its path.',
    );
    const warning = at('44.004', '[warning] OpenCode failed: notFound');
    expect(
      withoutExpectedProblems(entries(failed, message, crashed, onPath, warning), {
        viewChecked: true,
      }),
    ).toEqual([crashed, onPath, warning]);
  });

  it('allows each of them once: a second one is a problem', () => {
    const again = at('44.005', '[error] OpenCode failed: notFound');
    const againMessage = at(
      '44.006',
      '[error] OpenCode was not found at /tmp/vsx-a/no-opencode/opencode. Install it or correct its path.',
    );
    expect(
      withoutExpectedProblems(entries(failed, message, again, againMessage), { viewChecked: true }),
    ).toEqual([again, againMessage]);
  });

  it('allows nothing when the view check did not pass', () => {
    expect(withoutExpectedProblems(entries(failed, message), { viewChecked: false })).toEqual([
      failed,
      message,
    ]);
  });

  it('names the check that run.mjs and suite.ts share', () => {
    expect(VIEW_CHECK).toContain('opening the view container');
  });
});

describe('hostProblems', () => {
  const end = at('50.735', '[info] Extension host terminating: received terminate message');
  const ours = `${at('44.000', '[error] Error: boom')}\n\tat /tmp/vsx-a/extensions/kingofkalk.vscode-ext-opencode-0.0.0/dist/extension.js:1:1`;
  const oursWarning = at(
    '44.000',
    '[warning] [kingofkalk.vscode-ext-opencode] Accessing a resource',
  );
  const unknown = at('44.000', '[error] Error: boom');
  const builtIn = `${at('44.000', '[error] Error: x')}\n\tat /c/resources/app/extensions/git/dist/main.js:1:1`;
  const builtInWarning = at('44.000', '[warning] [vscode.git] Accessing a resource');

  it.each([
    ['an error with a file of the extension', ours],
    ['a warning about the extension', oursWarning],
    ['an error from an unknown place', unknown],
    ['an error through a built-in extension', `${builtIn}\n\tat ${ours}`],
  ])('reports %s', (_name, entry) => {
    expect(hostProblems([at('43.000', '[info] a'), entry, end].join('\n'))).toEqual([entry]);
  });

  it.each([
    ['an error of a built-in extension', builtIn],
    ['a warning of a built-in extension', builtInWarning],
    [
      'the warning about the suite',
      [
        at(
          '44.000',
          "[warning] Could not identify extension for 'vscode' require call from file:///tmp/vsx-a/driver/suite.js. These are the extension path mappings: ",
        ),
        '\tfile:///tmp/vsx-a/extensions/kingofkalk.vscode-ext-opencode-0.0.0 -> kingofkalk.vscode-ext-opencode',
      ].join('\n'),
    ],
  ])('ignores %s', (_name, entry) => {
    expect(hostProblems([entry, end].join('\n'))).toEqual([]);
  });

  it('while VS Code ends, reports only what names the extension', () => {
    expect(hostProblems([end, unknown].join('\n'))).toEqual([]);
    expect(hostProblems([end, ours].join('\n'))).toEqual([ours]);
  });
});

describe('toReport', () => {
  const suite = (results: CheckResult[], message = '') => ({
    file: 'tests/smoke/suite.ts',
    results,
    message,
  });
  const results: CheckResult[] = [
    { name: 'a works', status: 'passed' },
    { name: 'b works', status: 'failed', error: 'AssertionError: nope' },
    { name: 'c works', status: 'running' },
    { name: 'd works', status: 'pending' },
  ];

  it('is a report that ci-summary.mjs renders', () => {
    const report = toReport([suite(results)], 1000, 3500);
    const out = renderTestSummary(report, '/repo', 'failure', 'Smoke');
    expect(out).toContain('## Smoke\n');
    expect(out).toContain('| Passed | 1 |');
    expect(out).toContain('| Failed | 2 |');
    expect(out).toContain('| Skipped | 1 |');
    expect(out).toContain('| Total | 4 |');
    expect(out).toContain('Duration: 2.50 s');
    expect(out).toContain('#### tests/smoke/suite.ts › b works\n\n```text\nAssertionError: nope');
    expect(out).toContain('#### tests/smoke/suite.ts › c works\n\n```text\ndid not finish');
    expect(out).not.toContain('a works');
  });

  it('has a problem outside the checks', () => {
    const report = toReport(
      [suite([{ name: 'a works', status: 'passed' }], 'VS Code ended')],
      0,
      1,
    );
    const out = renderTestSummary(report, '/repo', 'failure');
    expect(out).toContain('#### tests/smoke/suite.ts\n\n```text\nVS Code ended\n```');
  });

  it('has no failures if all is well', () => {
    const report = toReport([suite([{ name: 'a works', status: 'passed' }])], 0, 1);
    expect(report.testResults[0]?.status).toBe('passed');
    expect(renderTestSummary(report, '/repo', 'success')).not.toContain('Failed tests');
  });

  it('counts the checks of all stages and names the stage of a failure', () => {
    const restart = {
      file: 'tests/smoke/restart.mjs',
      results: [{ name: 'restores', status: 'failed', error: 'count: expected 3, got 0' } as const],
      message: '',
    };
    const report = toReport([suite([{ name: 'a works', status: 'passed' }]), restart], 0, 1);
    expect(report.testResults.map(({ status }) => status)).toEqual(['passed', 'failed']);
    const out = renderTestSummary(report, '/repo', 'failure');
    expect(out).toContain('| Passed | 1 |');
    expect(out).toContain('| Failed | 1 |');
    expect(out).toContain('#### tests/smoke/restart.mjs › restores\n\n```text\ncount: expected 3');
  });
});

describe('webviewModules (SPEC-CHAT-11, issue 390)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'webview-'));
    mkdirSync(join(root, 'chunks'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true });
  });

  const write = (file: string, text: string) => writeFileSync(join(root, file), text);

  it('follows static and dynamic imports, minified or not, from main.js through the chunks', () => {
    write(
      'main.js',
      'import{a as b}from"./chunks/chunk-AAAA1111.js";const m=()=>import("./chunks/mermaid.core-BBBB2222.js");',
    );
    write('chunks/chunk-AAAA1111.js', 'export const a = 1;');
    write(
      'chunks/mermaid.core-BBBB2222.js',
      "import './chunk-AAAA1111.js';\nexport { x } from './flow-CCCC3333.js';",
    );
    write('chunks/flow-CCCC3333.js', 'export const x = 2;');
    expect(webviewModules(root)).toEqual({
      modules: [
        'chunks/chunk-AAAA1111.js',
        'chunks/flow-CCCC3333.js',
        'chunks/mermaid.core-BBBB2222.js',
        'main.js',
      ],
      missing: [],
      unused: [],
    });
  });

  it('names an import that is no file, one out of the folder, and a chunk nothing imports', () => {
    write('main.js', 'import"./chunks/gone-AAAA1111.js";import("../outside.js");');
    write('chunks/left-BBBB2222.js', '');
    expect(webviewModules(root)).toEqual({
      modules: ['main.js'],
      missing: ['../outside.js', 'chunks/gone-AAAA1111.js'],
      unused: ['chunks/left-BBBB2222.js'],
    });
  });

  it('without main.js: nothing, and main.js missing', () => {
    expect(webviewModules(root)).toEqual({ modules: [], missing: ['main.js'], unused: [] });
  });
});
