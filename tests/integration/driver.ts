// The extension under development that runs the Integration suite. Not VS Code's test mode
// (`--extensionTestsPath`): with it VS Code keeps the workspace state in memory only, and phase 2
// would find nothing of phase 1. Activated with `*`, before the extension under test in a fresh
// window (phase 1; phase 2 restores its view, which activates it first): from then
// on it records every outgoing connection of the extension host into the run directory, until the
// process ends (SPEC-PLAT-05 AC-1), and runs the suite. Bundled by run.mjs into the run directory,
// never into the .vsix: the shipped extension has no test code (decision 7 of #14).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { EXTENSION_ID } from '../../src/ids';
import { recordConnections } from './connections';
import { FILES } from './shared.mjs';
import { run } from './suite';

/** The bundle is in `driver/` of the run directory. */
const DIR = dirname(__dirname);

export function activate(): void {
  const phase = readFileSync(join(DIR, FILES.phase), 'utf8').trim();
  const file = join(DIR, FILES.connections(phase));
  // Synchronous: a record must be on disk even if the process ends right after the connection.
  recordConnections((entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`));
  // Had the extension activated already, it could have connected before the recording started.
  const extensionActive = vscode.extensions.getExtension(EXTENSION_ID)?.isActive ?? false;
  writeFileSync(join(DIR, FILES.recorder(phase)), JSON.stringify({ extensionActive }));
  // Not awaited: activation must not wait for the session. The suite quits VS Code in the end.
  void run();
}

/** Records on: the end of the extension (its `deactivate`) belongs to the session too. */
export function deactivate(): void {}
