// SPEC-INST-12 session root, SPEC-INST-03 database path (OS-5), SPEC-INST-13 log level.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { databasePath, opencodeLogLevel, sessionRoot } from '../../src/instance/workspace';

describe('sessionRoot (SPEC-INST-12)', () => {
  it('is the first folder of a multi-root workspace', () => {
    expect(
      sessionRoot(
        [
          { scheme: 'file', fsPath: '/work/api' },
          { scheme: 'file', fsPath: '/work/web' },
        ],
        '/home/me',
      ),
    ).toBe('/work/api');
  });

  it('is the home directory without a folder, or for a folder not on disk', () => {
    expect(sessionRoot(undefined, '/home/me')).toBe('/home/me');
    expect(sessionRoot([], '/home/me')).toBe('/home/me');
    expect(sessionRoot([{ scheme: 'vscode-vfs', fsPath: '/repo' }], '/home/me')).toBe('/home/me');
  });
});

describe('databasePath (SPEC-INST-03, OS-5: one database per workspace)', () => {
  it('is opencode/opencode.db in the workspace storage', () => {
    expect(databasePath('/storage/ws1', '/global')).toBe(
      join('/storage/ws1', 'opencode', 'opencode.db'),
    );
  });

  it('is opencode/no-workspace.db in the global storage without a workspace', () => {
    expect(databasePath(undefined, '/global')).toBe(join('/global', 'opencode', 'no-workspace.db'));
  });
});

describe('opencodeLogLevel (SPEC-INST-13)', () => {
  it('maps the VS Code log level to OPENCODE_LOG_LEVEL', () => {
    // vscode.LogLevel: Off 0, Trace 1, Debug 2, Info 3, Warning 4, Error 5.
    expect([0, 1, 2, 3, 4, 5].map(opencodeLogLevel)).toEqual([
      'ERROR',
      'DEBUG',
      'DEBUG',
      'INFO',
      'WARN',
      'ERROR',
    ]);
  });
});
