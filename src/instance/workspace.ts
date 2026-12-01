// Where the instance runs and keeps its data (SPEC-INST-03, SPEC-INST-12, SPEC-INST-13). Plain
// values in, plain values out, so the unit tests need no VS Code.
import { join } from 'node:path';
import type { OpencodeLogLevel } from './process';

/**
 * The session root folder (SPEC-INST-12): the first workspace folder on disk, else the home
 * directory (empty window).
 */
export function sessionRoot(
  folders: readonly { scheme: string; fsPath: string }[] | undefined,
  home: string,
): string {
  const first = folders?.[0];
  return first && first.scheme === 'file' ? first.fsPath : home;
}

/**
 * `OPENCODE_DB` (SPEC-INST-03, OS-5: one database per workspace): `<storage>/opencode/opencode.db`
 * with a workspace, else `<globalStorage>/opencode/no-workspace.db`.
 */
export function databasePath(storage: string | undefined, globalStorage: string): string {
  return storage === undefined
    ? join(globalStorage, 'opencode', 'no-workspace.db')
    : join(storage, 'opencode', 'opencode.db');
}

/** `vscode.LogLevel`: Off 0, Trace 1, Debug 2, Info 3, Warning 4, Error 5. */
export function opencodeLogLevel(level: number): OpencodeLogLevel {
  switch (level) {
    case 1:
    case 2:
      return 'DEBUG';
    case 3:
      return 'INFO';
    case 4:
      return 'WARN';
    default:
      return 'ERROR';
  }
}
