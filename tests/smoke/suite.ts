// Runs in the extension host of a real VS Code, next to the installed .vsix. Bundled by run.mjs
// into the temporary directory of the run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, EXTENSION_ID, VIEWS } from '../../src/ids';
import {
  BEFORE_SCHEME,
  type BeforeSide,
  beforeParts,
  MAX_OPEN_ALL,
  parseBefore,
} from '../../src/review/documents';
import { type CheckResult, VIEW_CHECK, webviewModules } from './results.mjs';

/** The suite is in `driver/` of the directory that run.mjs made for this run. */
const DIR = dirname(__dirname);
const EXTENSIONS = join(DIR, 'extensions');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rejects if `action` does not finish in time. */
async function within<T>(seconds: number, what: string, action: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what} did not finish within ${seconds} s`));
    }, seconds * 1000);
  });
  try {
    return await Promise.race([action, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(what: string, condition: () => boolean, seconds = 15): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!condition()) {
    if (Date.now() > end) {
      throw new Error(`waited ${seconds} s, but this did not happen: ${what}`);
    }
    await sleep(50);
  }
}

function extension(): vscode.Extension<unknown> {
  const found = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(found, `${EXTENSION_ID} is not installed`);
  return found;
}

/** Windows paths differ in case (VS Code writes the drive letter in lower case). */
const comparable = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);

function installed(): Promise<void> {
  const { extensionPath } = extension();
  assert.ok(
    comparable(extensionPath).startsWith(comparable(`${EXTENSIONS}${sep}`)),
    `${extensionPath} is not in the extensions directory of this run (${EXTENSIONS})`,
  );
  return Promise.resolve();
}

async function commandListed(): Promise<void> {
  const commands = await within(10, 'the list of commands', vscode.commands.getCommands(true));
  for (const command of Object.values(COMMANDS)) {
    assert.ok(commands.includes(command), `${command} is not registered`);
  }
}

/** SPEC-INST-02: `onStartupFinished` activates it, before any command runs. */
async function activatesOnStartup(): Promise<void> {
  await until('the extension is active', () => extension().isActive, 30);
}

/**
 * The command lines of the child processes of this extension host. Linux: /proc; macOS: `ps`;
 * Windows: the process table through PowerShell. A listing that fails fails the check, which would
 * pass without one.
 */
function childProcesses(): string[] {
  if (process.platform === 'win32') {
    const listing = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${String(process.pid)}' | ForEach-Object { $_.CommandLine }`,
      ],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true },
    );
    return listing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }
  if (process.platform === 'darwin') {
    const listing = execFileSync('ps', ['-A', '-o', 'ppid=,command='], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    return listing.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      return match?.[2] !== undefined && Number(match[1]) === process.pid ? [match[2]] : [];
    });
  }
  const found: string[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (ppid === process.pid) {
        found.push(readFileSync(`/proc/${entry}/cmdline`, 'utf8').replaceAll('\0', ' ').trim());
      }
    } catch {
      // Gone in between.
    }
  }
  return found;
}

/** SPEC-INST-02 AC-1: without OpenCode UI, no OpenCode process (here OpenCode is not installed). */
async function startsNoProcess(): Promise<void> {
  await sleep(2000);
  assert.deepEqual(
    childProcesses().filter((cmdline) => /opencode/i.test(cmdline)),
    [],
    'an OpenCode process runs',
  );
}

async function activates(): Promise<void> {
  await within(
    30,
    `the command ${COMMANDS.showVersion}`,
    vscode.commands.executeCommand(COMMANDS.showVersion),
  );
  await until('the extension is active', () => extension().isActive);
}

/** The text of the "OpenCode" log channel of this run, as far as it is written; '' if there is none. */
function ownLog(): string {
  const logs = join(DIR, 'profile', 'logs');
  try {
    return readdirSync(logs, { recursive: true, encoding: 'utf8' })
      .filter(
        (file) =>
          file.endsWith(`${sep}OpenCode.log`) &&
          file.toLowerCase().split(sep).includes(EXTENSION_ID.toLowerCase()),
      )
      .map((file) => readFileSync(join(logs, file), 'utf8'))
      .join('');
  } catch {
    return '';
  }
}

/**
 * SPEC-INST-02 AC-2, SPEC-INST-01 AC-1: opening the OpenCode view container shows the Sessions
 * view, which starts the instance. OpenCode is not installed here, so the binary check runs and
 * fails; the extension stays active and logs why (run.mjs allows exactly these errors). Before
 * this check nothing has started the instance (`startsNoProcess`, and no "checking" in the log).
 */
async function viewContainerStartsInstance(): Promise<void> {
  const command = `workbench.view.extension.${VIEWS.container}`;
  const commands = await within(10, 'the list of commands', vscode.commands.getCommands(true));
  assert.ok(
    commands.includes(command),
    `${command} is not a command: the view container is missing`,
  );
  assert.ok(
    !ownLog().includes('Instance state: checking'),
    'the instance was started before the view opened',
  );
  await within(30, command, vscode.commands.executeCommand(command));
  await until('the extension is active', () => extension().isActive);
  await until('the view started the binary check', () =>
    ownLog().includes('Instance state: checking'),
  );
  // `opencode.binaryPath` of this run names no file (run.mjs): the check fails as "not found at".
  await until('OpenCode is reported as not found', () =>
    ownLog().includes('OpenCode was not found at'),
  );
}

/** ADR-4: the review (SPEC-CHG) opens its multi-file diff with this built-in command. */
async function changesCommand(): Promise<void> {
  const commands = await within(10, 'the list of commands', vscode.commands.getCommands(true));
  assert.ok(commands.includes('vscode.changes'), 'vscode.changes is not a command of this VS Code');
}

/**
 * SPEC-CHG-04 (issue 232): Open diff and Open all on this VS Code. The "before" side of a change is
 * a document of `opencode-before:`, which the extension serves only for a change its review
 * manager lists: here none (no OpenCode), so it reads the note, never a file. `vscode.diff` opens
 * one such pair; `vscode.changes` opens 4 and `MAX_OPEN_ALL` of them in the multi-file diff editor.
 * The URI of an awkward path (spaces, `#`, `%`, `?`, `&side=empty`, non-ASCII, 260 characters)
 * survives VS Code's `Uri` as a string and back; a path that starts with `//` makes no URI.
 */
async function nativeDiffEditor(): Promise<void> {
  const ref = (path: string, of: BeforeSide) => ({
    sessionID: 'ses_smoke',
    turn: 'msg_smoke',
    path,
    side: of,
  });
  const side = (path: string, of: BeforeSide) => vscode.Uri.from(beforeParts(ref(path, of)));
  const awkward = [
    'src/a b.ts',
    'src/#1.ts',
    'src/100%.ts',
    'src/what?.ts',
    'src/&side=empty.ts',
    'src/ünï/日本語.ts',
    `src/${'x'.repeat(250)}.ts`,
    'a.ts',
  ];
  for (const path of awkward) {
    for (const of of ['before', 'empty'] as const) {
      const back = parseBefore(vscode.Uri.parse(side(path, of).toString()));
      assert.deepEqual(back, ref(path, of), `the URI of ${path} (${of}) does not round-trip`);
    }
  }
  assert.throws(
    () => vscode.Uri.from({ scheme: BEFORE_SCHEME, path: '//x.ts' }),
    'VS Code makes a URI of a path that starts with //',
  );
  const note = 'This change is no longer available.';
  for (const path of ['src/a.ts', 'src/ünï/a b #1 100% what?&side=empty.ts']) {
    const document = await within(
      10,
      `the "before" side of ${path}`,
      vscode.workspace.openTextDocument(side(path, 'before')),
    );
    assert.equal(
      document.getText(),
      note,
      `the "before" side of a change nobody lists (${path}) is not the note`,
    );
  }
  const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs);
  const title = 'a.ts (before agent change) ↔ current';
  await within(
    10,
    'vscode.diff',
    vscode.commands.executeCommand(
      'vscode.diff',
      side('src/a.ts', 'before'),
      side('src/a.ts', 'empty'),
      title,
      { preview: true },
    ),
  );
  await until('the diff editor is open', () =>
    tabs().some((tab) => tab.label === title && tab.input instanceof vscode.TabInputTextDiff),
  );
  const opened = [title];
  for (const count of [4, MAX_OPEN_ALL]) {
    const name = `Changes by the agent (${String(count)})`;
    const rows = Array.from({ length: count }, (_, index) => {
      const path = `src/f${String(index)}.ts`;
      return [vscode.Uri.file(`/smoke/${path}`), side(path, 'before'), side(path, 'empty')];
    });
    await within(
      30,
      `vscode.changes of ${String(count)} files`,
      vscode.commands.executeCommand('vscode.changes', name, rows),
    );
    // VS Code adds the count to the title of the tab: "<title> (4 files)".
    await until(
      `the multi-file diff editor of ${String(count)} files is open`,
      () => tabs().some((tab) => tab.label.startsWith(name)),
      30,
    ).catch((error: unknown) => {
      const open = tabs().map(
        (tab) =>
          `${tab.label} (${typeof tab.input === 'object' && tab.input !== null ? tab.input.constructor.name : 'none'})`,
      );
      throw new Error(`${String(error)}; the tabs: ${JSON.stringify(open)}`);
    });
    opened.push(name);
  }
  await within(
    10,
    'closing the diff editors',
    vscode.window.tabGroups.close(
      tabs().filter((tab) => opened.some((label) => tab.label.startsWith(label))),
    ),
  );
}

/**
 * SPEC-CHAT-11, F10 of issue 390: the chat editor's bundle as installed. main.js and every module
 * it imports, statically or with `import()` (Mermaid and its diagram types, as chunks), are files of
 * dist/webview, the chat editor's only local resource root; every chunk is imported by one. That the
 * webview loads them under its content security policy is not visible from here (the extension host
 * sees neither the webview's DOM nor its console, and a chat editor needs a session of a running
 * OpenCode): the E2E tests load the same bundle under the same policy.
 */
function webviewModulesShip(): Promise<void> {
  const { modules, missing, unused } = webviewModules(
    join(extension().extensionPath, 'dist', 'webview'),
  );
  assert.deepEqual(missing, [], 'modules the chat editor imports that are not installed');
  assert.deepEqual(unused, [], 'chunks no module imports');
  assert.ok(
    modules.some((file) => /^chunks\/mermaid/i.test(file)),
    `no Mermaid chunk among ${JSON.stringify(modules)}`,
  );
  return Promise.resolve();
}

const CHECKS: [name: string, check: () => Promise<void>][] = [
  ['is installed from the .vsix', installed],
  ['activates on startup without OpenCode installed (SPEC-INST-02)', activatesOnStartup],
  ['starts no OpenCode process (SPEC-INST-02 AC-1)', startsNoProcess],
  ['activates when its command runs', activates],
  ['registers its commands', commandListed],
  ['ships every module the chat editor imports (SPEC-CHAT-11)', webviewModulesShip],
  ['has the built-in command vscode.changes (ADR-4)', changesCommand],
  [
    'opens the "before" side of a change in vscode.diff and vscode.changes, 4 and 500 files; awkward paths round-trip (SPEC-CHG-04)',
    nativeDiffEditor,
  ],
  [VIEW_CHECK, viewContainerStartsInstance],
];

/** Called by VS Code. The results go to a file, also while a check hangs. */
export async function run(): Promise<void> {
  const results = CHECKS.map(([name]): CheckResult => ({ name, status: 'pending' }));
  const save = () => {
    const file = join(DIR, 'results.json');
    // Renamed: a VS Code that ends in between never leaves half a file.
    writeFileSync(`${file}.part`, JSON.stringify(results));
    renameSync(`${file}.part`, file);
  };
  for (const [index, [name, check]] of CHECKS.entries()) {
    results[index] = { name, status: 'running' };
    save();
    try {
      await within(60, 'the check', check());
      results[index] = { name, status: 'passed' };
    } catch (error) {
      const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
      results[index] = { name, status: 'failed', error: text };
      // Without the extension the others can only fail, too.
      if (index === 0) break;
    } finally {
      save();
    }
  }
  // VS Code logs an unhandled rejection only after a second.
  await sleep(2000);
  if (results.some(({ status }) => status !== 'passed')) {
    throw new Error('not all checks passed');
  }
}
