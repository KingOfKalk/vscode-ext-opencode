// The extension under development that runs the Integration suite. Not VS Code's test mode
// (`--extensionTestsPath`): with it VS Code keeps the workspace state in memory only, and phase 2
// would find nothing of phase 1. Activated with `*`: from then on it records every outgoing
// connection and name lookup of the extension host into the run directory, until the process
// ends (SPEC-PLAT-05 AC-1). The runner checks that the recording started before the extension
// under test started its instance. In phase 1 it runs the canaries first. Then it runs the suite
// and quits VS Code. Bundled by run.mjs into the run directory, never into the .vsix: the shipped
// extension has no test code (decision 7 of #14).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { runCanaries } from './canaries';
import { recordConnections } from './connections';
import { type CanaryKind, type CanaryPorts, FILES, type RecorderState } from './shared.mjs';
import { run } from './suite';

/** The bundle is in `driver/` of the run directory. */
const DIR = dirname(__dirname);

export function activate(): void {
  const startedAt = Date.now();
  const phase = readFileSync(join(DIR, FILES.phase), 'utf8').trim();
  const file = join(DIR, FILES.connections(phase));
  let canary: CanaryKind | undefined;
  const state = join(DIR, FILES.recorder(phase));
  const save = (failures: number) => {
    const value: RecorderState = { startedAt, failures };
    writeFileSync(state, JSON.stringify(value));
  };
  // Synchronous: a record must be on disk even if the process ends right after the connection. A
  // record that cannot be written is counted, and the count saved where it can be.
  let failed = 0;
  recordConnections(
    (entry) => {
      try {
        appendFileSync(file, `${JSON.stringify(entry)}\n`);
      } catch (error) {
        failed++;
        try {
          save(failed);
        } catch {
          // The runner finds the state missing or the count too low; the records are short then.
        }
        throw error;
      }
    },
    { tag: () => canary },
  );
  save(0);
  void (async () => {
    try {
      if (phase === '1') {
        const ports = JSON.parse(readFileSync(join(DIR, FILES.canaries), 'utf8')) as CanaryPorts;
        await runCanaries(ports, (kind) => {
          canary = kind;
        });
      }
      await run();
    } catch (error) {
      // The suite saves its own results; this is what went wrong around it.
      console.error('The integration driver failed:', error);
    } finally {
      // Quit as a user does, so VS Code saves the layout for the next phase.
      await vscode.commands.executeCommand('workbench.action.quit');
    }
  })();
}

/** Records on: the end of the extension (its `deactivate`) belongs to the session too. */
export function deactivate(): void {}
