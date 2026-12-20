// The driver of the uninstall test (uninstall.mjs, SPEC-INST-14, NFR-REL-07, #430): an extension
// under development, activated with `*`, bundled into the run directory, never into the .vsix.
// Phases `empty` (a window without a folder) and `session` (the workspace): the extension under
// test starts its instance with a new session; the driver then waits until the runner has checked
// it (and, in `session`, uninstalled the extension). Phases `after` and `again`: VS Code started
// again; the driver waits until the runner has seen VS Code's clean-up of the uninstalled extension
// settle (#472), then writes which extensions it sees. Each phase ends with the driver quitting
// VS Code.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { EXTENSION_ID } from '../../src/ids';
import { UNINSTALL_FILES, type UninstallReport } from './uninstall-shared.mjs';

/** The bundle is in `driver/` of the run directory. */
const DIR = dirname(__dirname);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) return false;
    await sleep(100);
  }
  return true;
}

export function activate(): void {
  const phase = readFileSync(join(DIR, UNINSTALL_FILES.phase), 'utf8').trim();
  const report: UninstallReport = { phase, installed: false, extensions: [] };
  void (async () => {
    try {
      if (phase === 'empty' || phase === 'session') {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        report.installed = extension !== undefined;
        if (extension) {
          await extension.activate();
          // Starts the instance (SPEC-INST-02) and creates a session; no prompt is sent.
          await vscode.commands.executeCommand('opencode.session.new');
        }
        writeFileSync(join(DIR, UNINSTALL_FILES.ready), '');
        // The runner checks the instance (and in `session` uninstalls the extension) first.
        report.released = await until(() => existsSync(join(DIR, UNINSTALL_FILES.go)), 120_000);
      } else {
        writeFileSync(join(DIR, UNINSTALL_FILES.ready), '');
        // The runner waits for VS Code's clean-up of the uninstalled extension first (#472).
        report.released = await until(() => existsSync(join(DIR, UNINSTALL_FILES.go)), 120_000);
        report.installed = vscode.extensions.getExtension(EXTENSION_ID) !== undefined;
      }
      // The extension under test and this driver share the publisher.
      report.extensions = vscode.extensions.all
        .map((each) => each.id)
        .filter((id) => id.toLowerCase().startsWith('kingofkalk.'));
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
    } finally {
      writeFileSync(join(DIR, UNINSTALL_FILES.report(phase)), JSON.stringify(report));
      await vscode.commands.executeCommand('workbench.action.quit');
    }
  })();
}

export function deactivate(): void {}
