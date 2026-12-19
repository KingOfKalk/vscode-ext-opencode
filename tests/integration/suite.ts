// The Integration suite (SPEC-DIST-05): runs in the extension host of a real VS Code, next to the
// installed .vsix, with a real OpenCode and the mock LLM. It drives the extension only as a user
// does, through commands, and observes only logs, `window.tabGroups`, commands and the turn log of
// the mock (decision 7 of #14): the .vsix has no test API. One check calls a module of the
// extension's source directly, bundled into the suite: the revert of open editors (SPEC-CHG-08),
// whose safety depends on the real VS Code; so does one of Open diff and Open all (SPEC-CHG-04),
// whose "before" side the installed extension serves; and one of Discard and its undo (SPEC-CHG-05),
// which writes and deletes files through the real VS Code. The driver runs it; run.mjs bundles
// both into the run directory. Phase 1 is a session; phase 2 starts VS Code again on the same
// profile: the chat editors come back, the session that worked is interrupted (SPEC-INST-07, -09).
// Each phase ends by quitting VS Code. The guard of #411 (`guard.ts`) talks to OpenCode itself: it
// checks the environment of every instance the extension started before the suite sends anything,
// watches its steps, and the last checks of phase 2 send a turn to a provider other than the mock.
import assert from 'node:assert/strict';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, EXTENSION_ID, VIEW_TYPES, VIEWS } from '../../src/ids';
import { BEFORE_SCHEME, DiffOpener } from '../../src/review/documents';
import { ReviewActions } from '../../src/review/discard';
import { discardFiles } from '../../src/review/discardHost';
import { workspaceFiles } from '../../src/review/files';
import type { Change } from '../../src/review/manager';
import type { FileDiff } from '../../src/store/model';
import { vscodeOpenEditorsHost } from '../../src/review/openEditorsHost';
import type { CheckResult } from '../smoke/results.mjs';
import {
  type GuardedInstance,
  guardInstance,
  instanceEnvironment,
  instanceStarts,
  type StreamEvent,
} from './guard';
import {
  EDIT,
  EDITED,
  FILES,
  HANGING,
  MCP_SERVERS,
  type MockLog,
  OPENCODE_VERSION,
  PROMPTS,
  STRAY,
} from './shared.mjs';

/** The chat editors per group at the end of phase 1, for phase 2. */
const LAYOUT = 'layout.json';

/** The suite is in `driver/` of the directory that run.mjs made for this run. */
const DIR = dirname(__dirname);
const EXTENSIONS = join(DIR, 'extensions');
const PHASE = readFileSync(join(DIR, FILES.phase), 'utf8').trim();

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

async function until(what: string, condition: () => boolean, seconds = 30): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!condition()) {
    if (Date.now() > end) {
      throw new Error(`waited ${seconds} s, but this did not happen: ${what}`);
    }
    await sleep(100);
  }
}

const execute = (command: string, ...args: unknown[]) =>
  within(30, `the command ${command}`, vscode.commands.executeCommand(command, ...args));

/**
 * The text of the "OpenCode" log channel of this start of VS Code, as far as it is written: VS Code
 * starts a new log directory per start, so the newest one is this phase's.
 */
function ownLog(): string {
  const logs = join(DIR, 'profile', 'logs');
  try {
    const newest = readdirSync(logs).sort().at(-1);
    if (newest === undefined) return '';
    const dir = join(logs, newest);
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter(
        (file) =>
          file.endsWith(`${sep}OpenCode.log`) &&
          file.toLowerCase().split(sep).includes(EXTENSION_ID.toLowerCase()),
      )
      .map((file) => readFileSync(join(dir, file), 'utf8'))
      .join('');
  } catch {
    return '';
  }
}

function mockLog(): MockLog {
  const file = join(DIR, FILES.mockLog);
  if (!existsSync(file)) return { turns: [], released: false, served: 0 };
  return JSON.parse(readFileSync(file, 'utf8')) as MockLog;
}

/** The turns (not the title requests) of a prompt that reached the mock LLM. */
const turnsOf = (key: keyof typeof PROMPTS) =>
  mockLog().turns.filter((turn) => !turn.title && turn.prompts.includes(key));

/** The turn of a prompt that reached the mock LLM, if any. */
const turnOf = (key: keyof typeof PROMPTS) => turnsOf(key)[0];

interface ChatTab {
  group: vscode.ViewColumn;
  label: string;
  /** The active tab of the active group. */
  active: boolean;
}

/** The chat editors (SPEC-CHAT-01) in `window.tabGroups`, also those not revived yet. */
function chatTabs(): ChatTab[] {
  return vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs
      .filter(
        (tab) =>
          tab.input instanceof vscode.TabInputWebview &&
          tab.input.viewType.endsWith(VIEW_TYPES.chat),
      )
      .map((tab) => ({
        group: group.viewColumn,
        label: tab.label,
        active: group.isActive && tab.isActive,
      })),
  );
}

const describeTabs = () => JSON.stringify(chatTabs());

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

/** The instance of this phase runs and the connection to it is up (SPEC-INST-03, SPEC-API-04). */
async function instanceRuns(): Promise<void> {
  await until('OpenCode was found', () =>
    ownLog().includes(`OpenCode ${OPENCODE_VERSION} found at`),
  );
  await until('the instance runs', () => ownLog().includes('Instance state: running'), 60);
  assert.match(
    ownLog(),
    new RegExp(
      `OpenCode ${OPENCODE_VERSION.replaceAll('.', '\\.')} runs at http://127\\.0\\.0\\.1:\\d+ `,
    ),
  );
  await until('the connection is up', () => ownLog().includes('Connected to OpenCode'));
  await guardStarts();
}

/** The guarded instances of this phase, by pid (#411). */
const guarded = new Map<number, GuardedInstance>();

/** The isolated HOME of the run (`assertMockOnly`). */
const HOME = { home: join(DIR, 'home'), config: join(DIR, 'home', '.config') };

/**
 * #411: guards each instance of this phase's "OpenCode" log not guarded yet: its environment must
 * have the backstop and pin the mock LLM, checked before the suite sends anything; then its steps
 * are checked against the mock's count of served requests.
 */
async function guardStarts(): Promise<void> {
  for (const start of instanceStarts(ownLog())) {
    if (guarded.has(start.pid)) continue;
    guarded.set(
      start.pid,
      await guardInstance(
        start,
        HOME,
        () => mockLog().served,
        (pid) => instanceEnvironment(DIR, pid),
      ),
    );
  }
}

/** The first violation a guard of this phase found, if any. */
const violation = () =>
  [...guarded.values()].map(({ guard }) => guard.violation).find((found) => found !== undefined);

/** SPEC-INST-02 AC-2: opening the OpenCode view container starts the instance. */
async function viewStartsInstance(): Promise<void> {
  assert.ok(
    !ownLog().includes('Instance state: checking'),
    'the instance was started before the view opened',
  );
  await execute(`workbench.view.extension.${VIEWS.container}`);
  await instanceRuns();
}

/**
 * SPEC-CFG-08: the Status view is collapsed at first and reads nothing; opened, it lists the two MCP
 * servers of the config, one connected and one failed. A real VS Code shows the suite no tree, so
 * it reads the log line the view writes when its lists change (counts only).
 */
async function statusViewListsServers(): Promise<void> {
  // The servers of the config run since OpenCode started; the collapsed view has read nothing.
  await sleep(1500);
  assert.ok(
    !ownLog().includes('Status view:'),
    'the Status view read the servers before it was opened',
  );
  // The command of the view exists only if the view is contributed; it opens and expands it.
  await execute(`${VIEWS.status}.focus`);
  await until(
    `the Status view lists ${MCP_SERVERS.ok.name} (connected) and ${MCP_SERVERS.fails.name} (failed)`,
    () => /Status view: 2 MCP servers \(connected 1, failed 1, needs login 0\)/.test(ownLog()),
    60,
  );
  // Nothing of the servers is logged: no name, title or error.
  for (const text of [MCP_SERVERS.ok.name, MCP_SERVERS.fails.name, 'Fixture title']) {
    assert.ok(!ownLog().includes(text), `the log names ${text}`);
  }
}

/** Tries to send a prompt this often; each try waits this long for it at the mock. */
const SEND_TRIES = 3;
const SEND_WAIT_MS = 15_000;

/**
 * Types a prompt into the input box of the active chat editor and sends it, as a user does: the
 * text goes in with Paste (the webview handles Paste of VS Code), Send is the command of Enter
 * (SPEC-CHAT-05). It tries again only if the prompt has not reached the mock after a long wait: a
 * webview that was not ready yet took neither the paste nor the send. A send that went out is
 * never repeated, and the check fails if the mock got a prompt twice (`exactlyOnce`).
 */
async function sendPrompt(key: keyof typeof PROMPTS): Promise<void> {
  await sendText(key, PROMPTS[key], () => turnOf(key) !== undefined);
}

/** `sendPrompt` for any text: `reached` says whether its turn is at the mock. */
async function sendText(name: string, text: string, reached: () => boolean): Promise<void> {
  for (let attempt = 1; !reached(); attempt++) {
    if (attempt > SEND_TRIES) {
      throw new Error(`prompt ${name} did not reach the mock LLM in ${String(SEND_TRIES)} tries`);
    }
    await vscode.env.clipboard.writeText(text);
    await execute(COMMANDS.chatFocusInput);
    await sleep(500);
    await execute('editor.action.clipboardPasteAction');
    await sleep(500);
    await execute(COMMANDS.chatSend);
    const wait = Date.now() + SEND_WAIT_MS;
    while (!reached() && Date.now() < wait) await sleep(100);
  }
}

/** The mock got each prompt once: no send went out twice. */
function exactlyOnce(key: keyof typeof PROMPTS): void {
  assert.equal(turnsOf(key).length, 1, `prompt ${key} reached the mock LLM more than once`);
}

/** SPEC-SES-02: New session opens a chat editor in the active group; the first message goes out. */
async function newSessionAndSend(): Promise<void> {
  await execute(COMMANDS.sessionNew);
  await until(`one chat editor is open: ${describeTabs()}`, () => chatTabs().length === 1);
  const [tab] = chatTabs();
  assert.ok(tab?.active, `the chat editor is not active: ${describeTabs()}`);
  await sendPrompt('a');
  // OpenCode names the session through the mock; the name reaches the tab through the event
  // stream and the store.
  await until(`the tab shows the session title: ${describeTabs()}`, () =>
    chatTabs().some((candidate) => candidate.label === 'Mock title'),
  );
}

/**
 * SPEC-CHAT-01 AC-2: a second session in a second editor group, both turns at the mock at the
 * same time (the mock holds the answer to A until B has arrived), and both answers stream.
 */
async function sideBySide(): Promise<void> {
  assert.ok(turnOf('a'), 'prompt A is not at the mock LLM');
  assert.equal(mockLog().released, false, 'the answer to A went out before B arrived');
  await execute('workbench.action.newGroupRight');
  await execute(COMMANDS.sessionNew);
  await until(
    `two chat editors are open in two groups: ${describeTabs()}`,
    () => chatTabs().length === 2 && new Set(chatTabs().map(({ group }) => group)).size === 2,
  );
  await sendPrompt('b');
  await until('the mock released both answers', () => mockLog().released);
  await until(`both tabs show the session title: ${describeTabs()}`, () =>
    chatTabs().every(({ label }) => label === 'Mock title'),
  );
  // OpenCode reads both answers to the end.
  await until('both answers went out to their end', () =>
    (['a', 'b'] as const).every((key) => turnOf(key)?.finished === true),
  );
  for (const key of ['a', 'b'] as const) {
    assert.equal(turnOf(key)?.aborted, false, `the answer to ${key} was aborted`);
    exactlyOnce(key);
  }
}

/**
 * SPEC-CHAT-01 AC-1: opening a session that is open from the Sessions view focuses its tab, and
 * no second tab opens. Both rows are opened in turn: `list.select` is the click (the row runs
 * `opencode.session.open` with its session and keeps the focus in the list, SPEC-SES-01, #201), and
 * Enter (its keybinding runs the command with `{selected, focus}`) focuses the chat editor of its
 * group. The row of the session in the active group changes nothing, the other one moves the focus
 * to the other group.
 */
async function openAgainFocuses(): Promise<void> {
  const activeGroup = () => chatTabs().find(({ active }) => active)?.group;
  const reached = new Set<vscode.ViewColumn | undefined>();
  const trail: string[] = [];
  // A round opens both rows. The focus command of the view takes a moment on a slow system (a
  // Windows runner): until the list has it, the row command moves nothing and both rows open the
  // same session. So the rounds go on until both chat editors were focused by a row (at most 30 s,
  // no fixed wait); each open is checked on its own: no second tab, ever.
  const end = Date.now() + 30_000;
  for (let round = 1; reached.size < 2 && Date.now() < end; round++) {
    for (const row of ['list.focusFirst', 'list.focusLast']) {
      const before = activeGroup();
      await execute(`${VIEWS.sessions}.focus`);
      await execute(row);
      await execute('list.select');
      await execute(COMMANDS.sessionOpen, { selected: true, focus: true });
      // The open takes a moment; a row of the active session changes nothing to wait for.
      const opened = Date.now() + 5000;
      while (activeGroup() === before && Date.now() < opened) await sleep(100);
      assert.equal(chatTabs().length, 2, `a second tab opened: ${describeTabs()}`);
      const group = activeGroup();
      if (group !== undefined) reached.add(group);
      trail.push(
        `round ${String(round)}, ${row}: group ${String(before)} before, ${String(activeGroup())} after`,
      );
    }
  }
  assert.equal(
    reached.size,
    2,
    `the two rows did not focus the two chat editors: ${trail.join('; ')}; tabs ${describeTabs()}`,
  );
}

/** The log line of the guard of open editors when it warns about `files` files (SPEC-CHG-08). */
const warned = (files: number) =>
  `OpenCode changed ${String(files)} files that have unsaved changes; notified`;
const warnings = () =>
  ownLog()
    .split('\n')
    .filter((line) => line.includes('; notified')).length;

/**
 * SPEC-CHG-08 AC-1 and AC-2: the agent writes two files open in the active group, `saved` without
 * and `dirty` with unsaved changes. `saved` shows the agent's text without a question; `dirty`
 * keeps the user's text in the editor, the disk has the agent's, and the warning comes for it alone
 * (the suite sees no notification: the log says so). In the end `dirty` is reverted and both are
 * closed, so that phase 2 finds no unsaved file.
 */
async function filesUnderEditors(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(folder, 'no workspace folder');
  const uri = (name: string) => vscode.Uri.joinPath(folder, name);
  const disk = (name: string) => readFileSync(uri(name).fsPath, 'utf8');
  const { saved, dirty } = EDITED;
  const savedDoc = await vscode.workspace.openTextDocument(uri(saved.name));
  const dirtyDoc = await vscode.workspace.openTextDocument(uri(dirty.name));
  await vscode.window.showTextDocument(savedDoc, { preview: false });
  const editor = await vscode.window.showTextDocument(dirtyDoc, { preview: false });
  const mine = '// the user types here\n';
  assert.ok(
    await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), mine)),
    'the edit was not applied',
  );
  assert.ok(dirtyDoc.isDirty, `${dirty.name} has no unsaved changes`);
  assert.ok(!savedDoc.isDirty, `${saved.name} has unsaved changes`);
  const before = warnings();
  // A chat editor in front again: Send goes to its session.
  await execute(`${VIEWS.sessions}.focus`);
  await execute('list.focusFirst');
  await execute('list.select');
  await execute(COMMANDS.sessionOpen, { selected: true, focus: true });
  await until(`a chat editor is active: ${describeTabs()}`, () =>
    chatTabs().some(({ active }) => active),
  );
  await sendText('D', EDIT, () => mockLog().turns.some((turn) => turn.edit));
  await until(
    'the agent wrote both files',
    () => disk(saved.name) === saved.after && disk(dirty.name) === dirty.after,
    60,
  );
  // AC-1: the new content, no unsaved changes, no warning.
  await until(`${saved.name} shows the agent's text`, () => savedDoc.getText() === saved.after);
  assert.ok(!savedDoc.isDirty, `${saved.name} has unsaved changes after the agent's write`);
  // AC-2: the warning for one file; the user's text stays, the disk has the agent's.
  await until('the warning came', () => ownLog().includes(warned(1)), 60);
  assert.equal(warnings(), before + 1, 'more than one warning');
  assert.equal(dirtyDoc.getText(), `${mine}${dirty.before}`, 'the user’s text was not kept');
  assert.ok(dirtyDoc.isDirty, `${dirty.name} lost its unsaved changes`);
  assert.equal(disk(dirty.name), dirty.after, 'the disk does not have the agent’s text');
  // Tidy up: the user's text goes (in the group that shows it), the editors close, the chat
  // editors stay as they were.
  await vscode.window.showTextDocument(dirtyDoc, { viewColumn: groupOf(dirtyDoc) });
  await execute('workbench.action.files.revert');
  await until(`${dirty.name} is reverted`, () => !dirtyDoc.isDirty);
  await within(30, 'closing the text editors', vscode.window.tabGroups.close(textTabs()));
  await until(`no text editor is open: ${describeTabs()}`, () => textTabs().length === 0);
  assert.equal(chatTabs().length, 2, `the chat editors changed: ${describeTabs()}`);
}

/** The text editors of all groups. */
const textTabs = () =>
  vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.filter((tab) => tab.input instanceof vscode.TabInputText),
  );

/** The group that shows a document. */
const groupOf = (document: vscode.TextDocument) =>
  vscode.window.tabGroups.all.find((group) =>
    group.tabs.some(
      (tab) =>
        tab.input instanceof vscode.TabInputText &&
        tab.input.uri.toString() === document.uri.toString(),
    ),
  )?.viewColumn;

/**
 * SPEC-CHG-08, review 1 of #246 (blocker 1, d): the revert of Use agent's version on the real VS
 * Code (openEditorsHost.ts, called directly). The document has unsaved changes in group 2, another
 * one with unsaved changes is the active editor of group 1: only the document is reverted, the
 * other keeps its text. A version other than the one the user confirmed reverts nothing. Undo in
 * the reverted document brings its text back, as the warning about other reverted documents says.
 */
async function revertHitsOnlyItsDocument(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(folder, 'no workspace folder');
  const focused = vscode.window.tabGroups.activeTabGroup.viewColumn;
  const typed = '// typed by the user\n';
  const file = (name: string) => {
    const uri = vscode.Uri.joinPath(folder, name);
    writeFileSync(uri.fsPath, 'export const value = 0;\n');
    return uri;
  };
  const target = await vscode.workspace.openTextDocument(file('revert-target.ts'));
  const other = await vscode.workspace.openTextDocument(file('revert-other.ts'));
  const type = async (document: vscode.TextDocument, viewColumn: vscode.ViewColumn) => {
    const editor = await vscode.window.showTextDocument(document, { viewColumn, preview: false });
    assert.ok(
      await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), typed)),
      'the edit was not applied',
    );
  };
  await type(target, vscode.ViewColumn.Two);
  await type(other, vscode.ViewColumn.One);
  assert.equal(vscode.window.activeTextEditor?.document, other, 'the other one is not active');
  const host = vscodeOpenEditorsHost();
  try {
    assert.deepEqual(
      await within(30, 'the revert', host.revert(target.uri.fsPath, target.version - 1)),
      { outcome: 'changed', others: [] },
      'a version the user did not confirm was reverted',
    );
    assert.ok(target.isDirty, 'the target lost its unsaved changes without a confirmed version');
    assert.deepEqual(
      await within(30, 'the revert', host.revert(target.uri.fsPath, target.version)),
      { outcome: 'reverted', others: [] },
      'the revert did not report the target alone',
    );
    assert.ok(!target.isDirty, 'the target kept its unsaved changes');
    assert.equal(groupOf(target), vscode.ViewColumn.Two, 'the target left its group');
    assert.ok(other.isDirty, 'the other document lost its unsaved changes');
    assert.equal(other.getText(), `${typed}export const value = 0;\n`, 'the other text changed');
    // Undo brings the text a revert dropped back.
    await vscode.window.showTextDocument(target, { viewColumn: vscode.ViewColumn.Two });
    await execute('undo');
    await until('Undo brought the reverted text back', () => target.getText().startsWith(typed));
  } finally {
    host.dispose();
  }
  // Tidy up: both reverted in their groups and closed, the files removed, the focus back.
  for (const document of [target, other]) {
    await vscode.window.showTextDocument(document, { viewColumn: groupOf(document) });
    await execute('workbench.action.files.revert');
  }
  await until('both are reverted', () => !target.isDirty && !other.isDirty);
  await within(30, 'closing the text editors', vscode.window.tabGroups.close(textTabs()));
  await until(`no text editor is open: ${describeTabs()}`, () => textTabs().length === 0);
  rmSync(target.uri.fsPath, { force: true });
  rmSync(other.uri.fsPath, { force: true });
  await execute(
    focused === vscode.ViewColumn.One
      ? 'workbench.action.focusFirstEditorGroup'
      : 'workbench.action.focusSecondEditorGroup',
  );
  assert.equal(chatTabs().length, 2, `the chat editors changed: ${describeTabs()}`);
}

/**
 * SPEC-CHG-04, FR-CHG-02, -11 (issue 232): Open diff and Open all on the real VS Code (documents.ts
 * and files.ts, called directly, with a stand-in review manager that lists 4 files and a link out
 * of the workspace). Open diff shows a file of the workspace against its "before" side; the
 * installed extension serves that side and does not list this change, so it reads its note, never a
 * file. A link out of the workspace opens nothing. Open all shows the 4 files in one multi-file diff
 * editor.
 */
async function nativeDiffEditor(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(folder, 'no workspace folder');
  const focused = vscode.window.tabGroups.activeTabGroup.viewColumn;
  const names = ['diff-a.ts', 'diff-b.ts', 'diff-c.ts', 'diff-d.ts'];
  for (const name of names) writeFileSync(join(folder.fsPath, name), 'export const value = 1;\n');
  const secret = join(DIR, 'outside-secret.ts');
  writeFileSync(secret, 'export const secret = 1;\n');
  symlinkSync(secret, join(folder.fsPath, 'diff-link.ts'));
  const changeOf = (path: string): Change => ({
    path,
    kind: 'modified',
    added: 1,
    removed: 1,
    binary: false,
    truncated: false,
  });
  const listed = [...names, 'diff-link.ts'];
  const files = workspaceFiles();
  const opener = new DiffOpener({
    source: {
      patches: (_sessionID, _turn, path) =>
        Promise.resolve(
          listed.includes(path)
            ? {
                change: changeOf(path),
                whole: {
                  file: path,
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-export const value = 0;\n+export const value = 1;\n`,
                },
                final: true,
              }
            : undefined,
        ),
      wholeChanges: () => Promise.resolve(names.map(changeOf)),
    },
    directory: () => folder.fsPath,
    files: {
      root: () => Promise.resolve(folder.fsPath),
      resolver: (root) => files.resolver(root),
    },
    log: { debug: () => undefined },
  });
  const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs);
  const diffTabs = () =>
    tabs().filter(
      (tab) =>
        tab.input instanceof vscode.TabInputTextDiff && tab.input.original.scheme === BEFORE_SCHEME,
    );
  const title = 'diff-a.ts (before agent change) ↔ current';
  try {
    await within(30, 'Open diff', opener.openDiff('ses_int', 'msg_int', 'diff-a.ts'));
    await until(`the diff editor of diff-a.ts is open: ${describeTabs()}`, () =>
      diffTabs().some((tab) => tab.label === title),
    );
    const input = diffTabs()[0]?.input as vscode.TabInputTextDiff;
    assert.equal(input.modified.fsPath, join(folder.fsPath, 'diff-a.ts'), 'not the file');
    const before = await within(
      30,
      'the "before" side',
      vscode.workspace.openTextDocument(input.original),
    );
    assert.equal(
      before.getText(),
      'This change is no longer available.',
      'the extension served a change its review manager does not list',
    );
    // A link out of the workspace: refused before anything opens.
    await within(30, 'Open diff of a link', opener.openDiff('ses_int', 'msg_int', 'diff-link.ts'));
    await sleep(1000);
    assert.equal(diffTabs().length, 1, 'a diff of a link out of the workspace opened');
    await within(30, 'Open all', opener.openAll('ses_int', 'msg_int'));
    // VS Code adds the count to the title of the tab: "Changes by the agent (4 files)".
    await until('the multi-file diff editor is open', () =>
      tabs().some((tab) => tab.label.startsWith('Changes by the agent')),
    );
  } finally {
    await within(
      30,
      'closing the diff editors',
      vscode.window.tabGroups.close(
        tabs().filter(
          (tab) => diffTabs().includes(tab) || tab.label.startsWith('Changes by the agent'),
        ),
      ),
    );
    for (const name of [...names, 'diff-link.ts'])
      rmSync(join(folder.fsPath, name), { force: true });
    rmSync(secret, { force: true });
  }
  await execute(
    focused === vscode.ViewColumn.One
      ? 'workbench.action.focusFirstEditorGroup'
      : 'workbench.action.focusSecondEditorGroup',
  );
  assert.equal(chatTabs().length, 2, `the chat editors changed: ${describeTabs()}`);
}

/**
 * SPEC-CHG-05, FR-CHG-15.2 (issue 233): Discard on the real VS Code (discard.ts and discardHost.ts,
 * called directly, with a stand-in review manager that lists 3 files). A modified file open in an
 * editor gets its "before" side back on disk and in the editor; Ctrl+Z in it brings the agent's
 * version back (AC-2). An added and a deleted file in one burst: the added one is deleted, the
 * deleted one created again, one note names both; Undo of the message puts both back.
 */
async function discardAndUndo(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(folder, 'no workspace folder');
  const focused = vscode.window.tabGroups.activeTabGroup.viewColumn;
  const path = (name: string) => join(folder.fsPath, name);
  const disk = (name: string) => (existsSync(path(name)) ? readFileSync(path(name), 'utf8') : null);
  const mod = {
    name: 'discard-mod.ts',
    before: 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
    after: 'export const a = 1;\nexport const b = 20;\nexport const c = 3;\n',
  };
  const added = { name: 'discard-add.ts', after: 'export const added = 1;\n' };
  const deleted = { name: 'discard-del.ts', before: 'export const deleted = 1;\n' };
  const head = (name: string, lines: string[]) =>
    `${[`diff --git a/${name} b/${name}`, ...lines].join('\n')}\n`;
  const patches: Record<string, { change: Change; whole: FileDiff }> = {
    [mod.name]: {
      change: change(mod.name, 'modified', 1, 1),
      whole: {
        file: mod.name,
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: head(mod.name, [
          `--- a/${mod.name}`,
          `+++ b/${mod.name}`,
          '@@ -1,3 +1,3 @@',
          ' export const a = 1;',
          '-export const b = 2;',
          '+export const b = 20;',
          ' export const c = 3;',
        ]),
      },
    },
    [added.name]: {
      change: change(added.name, 'added', 1, 0),
      whole: {
        file: added.name,
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: head(added.name, [
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${added.name}`,
          '@@ -0,0 +1 @@',
          '+export const added = 1;',
        ]),
      },
    },
    [deleted.name]: {
      change: change(deleted.name, 'deleted', 0, 1),
      whole: {
        file: deleted.name,
        status: 'deleted',
        additions: 0,
        deletions: 1,
        patch: head(deleted.name, [
          'deleted file mode 100644',
          `--- a/${deleted.name}`,
          '+++ /dev/null',
          '@@ -1 +0,0 @@',
          '-export const deleted = 1;',
        ]),
      },
    },
  };
  writeFileSync(path(mod.name), mod.after);
  writeFileSync(path(added.name), added.after);
  rmSync(path(deleted.name), { force: true });
  const notes: string[] = [];
  const warned: string[] = [];
  const messages: { text: string; answer: (chosen: string | undefined) => void }[] = [];
  const files = workspaceFiles();
  const actions = new ReviewActions({
    source: {
      patches: (_sessionID, _turn, name) => {
        const listed = patches[name];
        return Promise.resolve(listed ? { ...listed, final: true } : undefined);
      },
      setStates: () => Promise.resolve(),
      stateOf: () => 'unreviewed',
      running: () => false,
      laterTurns: () => [],
    },
    store: {
      session: () => ({ directory: folder.fsPath }),
      messages: () => [],
      treeBusy: () => false,
    },
    client: () => ({
      synthetic: (_sessionID, body) => {
        notes.push(body.text);
        return Promise.resolve();
      },
    }),
    files: discardFiles({
      root: () => Promise.resolve(folder.fsPath),
      resolver: (root) => files.resolver(root),
    }),
    ui: {
      confirm: () => Promise.resolve(false),
      info: (text) =>
        new Promise<string | undefined>((answer) => {
          messages.push({ text, answer });
        }),
      warn: (text) => {
        warned.push(text);
      },
    },
    log: { info: () => undefined, debug: () => undefined, warn: () => undefined },
    t: (text, ...args) =>
      text.replace(/\{(\d+)\}/g, (_all, index: string) => String(args[Number(index)])),
  });
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path(mod.name)));
  try {
    // A modified file, open in an editor: the "before" side back, then Ctrl+Z (AC-2).
    await vscode.window.showTextDocument(document, { preview: false });
    await within(30, 'Discard', actions.discard('ses_int', [{ turn: 'msg_int', path: mod.name }]));
    assert.deepEqual(warned, [], 'Discard warned');
    assert.equal(
      disk(mod.name),
      mod.before,
      'the disk does not have the content before the change',
    );
    await until(
      'the editor shows the content before the change',
      () => document.getText() === mod.before,
    );
    assert.ok(!document.isDirty, 'Discard left unsaved changes');
    assert.equal(notes.length, 1, 'not one note');
    assert.equal(
      messages[0]?.text,
      `Discarded the changes to ${mod.name}. Undo, or Ctrl+Z in its editor, puts them back.`,
    );
    await vscode.window.showTextDocument(document, { preview: false });
    await execute('undo');
    await until('Ctrl+Z brought the agent’s version back', () => document.getText() === mod.after);
    // An added and a deleted file in one burst, then Undo of its message.
    await within(
      30,
      'Discard of 2 files',
      actions.discard('ses_int', [
        { turn: 'msg_int', path: added.name },
        { turn: 'msg_int', path: deleted.name },
      ]),
    );
    assert.deepEqual(warned, [], 'Discard of 2 files warned');
    assert.equal(disk(added.name), null, 'the added file is still there');
    assert.equal(disk(deleted.name), deleted.before, 'the deleted file was not created again');
    assert.equal(notes.length, 2, 'not one note for the burst');
    const note = notes[1] ?? '';
    assert.ok(
      note.includes(JSON.stringify(added.name)) && note.includes(JSON.stringify(deleted.name)),
      `the note does not name both files: ${note}`,
    );
    assert.equal(messages[1]?.text, 'Discarded the changes to 2 files. Undo puts them back.');
    messages[1]?.answer('Undo');
    await until(
      'Undo put both files back',
      () => disk(added.name) === added.after && disk(deleted.name) === null,
    );
    assert.deepEqual(warned, [], 'Undo warned');
    assert.equal(notes.length, 3, 'Undo did not send one note');
    assert.ok(
      notes[2]?.startsWith('The user undid the discard'),
      `not the Undo note: ${notes[2] ?? ''}`,
    );
  } finally {
    for (const message of messages) message.answer(undefined);
    await vscode.window.showTextDocument(document, { viewColumn: groupOf(document) });
    await execute('workbench.action.files.revert');
    await until(`${mod.name} is reverted`, () => !document.isDirty);
    await within(30, 'closing the text editors', vscode.window.tabGroups.close(textTabs()));
    for (const name of [mod.name, added.name, deleted.name]) rmSync(path(name), { force: true });
  }
  await until(`no text editor is open: ${describeTabs()}`, () => textTabs().length === 0);
  await execute(
    focused === vscode.ViewColumn.One
      ? 'workbench.action.focusFirstEditorGroup'
      : 'workbench.action.focusSecondEditorGroup',
  );
  assert.equal(chatTabs().length, 2, `the chat editors changed: ${describeTabs()}`);
}

/** A change of the stand-in review manager of Discard. */
const change = (path: string, kind: Change['kind'], added: number, removed: number): Change => ({
  path,
  kind,
  added,
  removed,
  binary: false,
  truncated: false,
});

/** The chat editors per group, in the order of the groups: `[2, 1]` is 2, then 1. */
const perGroup = () => {
  const counts = new Map<vscode.ViewColumn, number>();
  for (const { group } of chatTabs()) counts.set(group, (counts.get(group) ?? 0) + 1);
  return [...counts.entries()].sort(([a], [b]) => a - b).map(([, count]) => count);
};

/**
 * SPEC-INST-07, SPEC-INST-09: a third chat editor, in the active group, whose turn still works
 * when VS Code quits (the mock never answers it). Three editors in two groups.
 */
async function thirdEditorWorks(): Promise<void> {
  await execute(COMMANDS.sessionNew);
  await until(
    `three chat editors are open in two groups: ${describeTabs()}`,
    () => chatTabs().length === 3 && perGroup().length === 2,
  );
  await sendText('C', HANGING, () => mockLog().turns.some((turn) => turn.hanging));
  // OpenCode names the session while the turn works.
  await until(`every tab shows its session title: ${describeTabs()}`, () =>
    chatTabs().every(({ label }) => label === 'Mock title'),
  );
  // The turn started before the model was asked; the running set took it with that change.
  await sleep(1000);
  // The layout phase 2 must find again (SPEC-INST-09 AC-1).
  writeFileSync(join(DIR, LAYOUT), JSON.stringify(perGroup()));
}

/** SPEC-CHAT-01 AC-3: no terminal for any of this. */
function noTerminal(): Promise<void> {
  assert.deepEqual(
    vscode.window.terminals.map(({ name }) => name),
    [],
    'a terminal was created',
  );
  return Promise.resolve();
}

/**
 * Phase 2, after VS Code closed and started again on the same profile: the Sessions view and the
 * chat editors come back, and they start the instance without a command (SPEC-INST-02,
 * SPEC-INST-09).
 */
async function startsByItself(): Promise<void> {
  await instanceRuns();
}

/** Phase 2 (SPEC-INST-09 AC-1): the three chat editors are back, in the groups of phase 1. */
async function editorsComeBack(): Promise<void> {
  const before = JSON.parse(readFileSync(join(DIR, LAYOUT), 'utf8')) as number[];
  await until(
    `the chat editors are back as ${JSON.stringify(before)}: ${describeTabs()}`,
    () => JSON.stringify(perGroup()) === JSON.stringify(before),
  );
  // Each shows a session: the title its tab had, not the title of a fresh editor.
  await until(`every tab shows its session title: ${describeTabs()}`, () =>
    chatTabs().every(({ label }) => label === 'Mock title'),
  );
}

/**
 * Phase 2 (SPEC-INST-07 AC-1): the session whose turn worked when VS Code quit is interrupted;
 * the two that had ended are not. The suite sees no webview: the log says how many.
 */
function workingOneInterrupted(): Promise<void> {
  return until('one session is marked interrupted', () =>
    ownLog().includes('Sessions interrupted when OpenCode ended: 1'),
  );
}

/** The first event at or after index `from` of the session `id` that `match` takes. */
const eventOf = (
  events: readonly StreamEvent[],
  from: number,
  id: string,
  match: (event: StreamEvent) => boolean,
) => events.slice(from).find((event) => event.data?.sessionID === id && match(event));

const executionEnded = (event: StreamEvent) =>
  /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type);

/**
 * #411: a request to a provider other than the mock cannot leave the machine. A turn of a new
 * session on the stray provider (`STRAY`, at a recorder of the runner on 127.0.0.2, which is not in
 * NO_PROXY) goes to the closed proxy of the backstop: OpenCode is refused at once and only
 * retries, no step ends, and the guard names the step on the stray provider. The runner checks that
 * the recorder got no connection: the refusal came from the proxy.
 */
async function strayStaysLocal(): Promise<void> {
  const [instance] = guarded.values();
  assert.ok(instance, 'no instance is guarded');
  const directory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(directory, 'no workspace folder');
  const { client, events, guard } = instance;
  const created = (await client.request('POST', '/api/session', {
    body: { location: { directory } },
  })) as { data: { id: string } };
  const id = created.data.id;
  await client.request('POST', `/api/session/${id}/model`, {
    body: { model: { providerID: STRAY.provider, id: STRAY.model } },
  });
  const from = events.length;
  await client.request('POST', `/api/session/${id}/prompt`, { body: { text: STRAY.prompt } });
  const attempt = (event: StreamEvent) =>
    event.type === 'session.retry.scheduled' || executionEnded(event);
  await until(
    'the turn on the stray provider is retried or ends',
    () => eventOf(events, from, id, attempt) !== undefined,
    10,
  );
  const first = eventOf(events, from, id, attempt);
  assert.ok(first);
  assert.equal(first.type, 'session.retry.scheduled', JSON.stringify(first));
  assert.equal(first.data?.error?.type, 'provider.transport', JSON.stringify(first));
  assert.match(String(first.data?.error?.message), /ECONNREFUSED/);
  await client.request('POST', `/api/session/${id}/interrupt`);
  await until(
    'the turn on the stray provider is interrupted',
    () => eventOf(events, from, id, executionEnded)?.type === 'session.execution.interrupted',
    10,
  );
  assert.equal(
    eventOf(events, from, id, (event) => event.type === 'session.step.ended'),
    undefined,
    'a step on the stray provider ended',
  );
  // The violation this check made on purpose; the guard checks the next steps again.
  assert.equal(
    guard.take(),
    `#404 guard: a step of ${id} started on the provider ${STRAY.provider}, not the mock`,
  );
}

/**
 * #411: every instance of this phase was guarded from its start (its environment had the backstop
 * and pinned the mock LLM), and no step ran on another provider or ended without a model request at
 * the mock.
 */
function guardHolds(): Promise<void> {
  const starts = instanceStarts(ownLog());
  assert.ok(starts.length > 0, 'the "OpenCode" log names no instance');
  for (const { pid } of starts) {
    assert.ok(guarded.has(pid), `OpenCode (pid ${String(pid)}) was not guarded`);
  }
  assert.equal(violation(), undefined);
  return Promise.resolve();
}

/** The name of the check of `guardHolds`, the last of each phase. */
const GUARD_HOLDS =
  'OpenCode had the backstop and the mock pinned; every step ran on the mock LLM, which served it (#411)';

type Check = [name: string, check: () => Promise<void>];

/** The checks of each phase; the network test (SPEC-PLAT-05 AC-1) is the runner's. */
const CHECKS: Record<string, Check[]> = {
  '1': [
    ['is installed from the .vsix', installed],
    ['opening the view starts OpenCode, which runs (SPEC-INST-02 AC-2)', viewStartsInstance],
    [
      'the Status view is collapsed and reads nothing; opened, it lists the MCP servers (SPEC-CFG-08)',
      statusViewListsServers,
    ],
    [
      'New session opens a chat editor; a message reaches the mock LLM (SPEC-SES-02)',
      newSessionAndSend,
    ],
    ['two sessions side by side stream at the same time (SPEC-CHAT-01 AC-2)', sideBySide],
    [
      'opening an open session focuses its tab, no second one (SPEC-CHAT-01 AC-1)',
      openAgainFocuses,
    ],
    [
      'a file the agent writes: shown if saved, kept and warned about if unsaved (SPEC-CHG-08 AC-1, AC-2)',
      filesUnderEditors,
    ],
    [
      'Use agent’s version reverts its document only, not the active one of another group (SPEC-CHG-08, review 1 of #246)',
      revertHitsOnlyItsDocument,
    ],
    [
      'Open diff shows a workspace file against its "before" side, refuses a link out, Open all opens 4 files (SPEC-CHG-04)',
      nativeDiffEditor,
    ],
    [
      'Discard restores a modified file and Ctrl+Z brings the agent’s version back; an added and a deleted file in one burst, then Undo (SPEC-CHG-05 AC-2)',
      discardAndUndo,
    ],
    ['no terminal is created (SPEC-CHAT-01 AC-3)', noTerminal],
    [
      'a third chat editor in a group works when VS Code quits (SPEC-INST-07, -09)',
      thirdEditorWorks,
    ],
    [GUARD_HOLDS, guardHolds],
  ],
  '2': [
    ['after a restart OpenCode starts again without a command (SPEC-INST-09)', startsByItself],
    [
      'after a restart the 3 chat editors are back in their 2 groups (SPEC-INST-09 AC-1)',
      editorsComeBack,
    ],
    [
      'the session that worked when VS Code quit is interrupted (SPEC-INST-07 AC-1)',
      workingOneInterrupted,
    ],
    [
      'a turn on a provider other than the mock is refused by the backstop, no step ends (#411)',
      strayStaysLocal,
    ],
    [GUARD_HOLDS, guardHolds],
  ],
};

/** Called by the driver once it records. The results go to a file, also while a check hangs. */
export async function run(): Promise<void> {
  const checks = CHECKS[PHASE] ?? [];
  const results = checks.map(([name]): CheckResult => ({ name, status: 'pending' }));
  const save = () => {
    const file = join(DIR, FILES.results(PHASE));
    // Renamed: a VS Code that ends in between never leaves half a file.
    writeFileSync(`${file}.part`, JSON.stringify(results));
    renameSync(`${file}.part`, file);
  };
  save();
  // The driver activates early; the workbench has started when the extension under test has
  // activated (`onStartupFinished` at the latest).
  try {
    await until('the extension is active', () => extension().isActive, 60);
  } catch {
    // The first check that needs it says why.
  }
  for (const [index, [name, check]] of checks.entries()) {
    results[index] = { name, status: 'running' };
    save();
    try {
      await within(120, 'the check', check());
      // #411: a step the mock did not serve fails the check it came in, and the rest do not run.
      const found = violation();
      if (found !== undefined) throw new Error(found);
      results[index] = { name, status: 'passed' };
    } catch (error) {
      const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
      results[index] = { name, status: 'failed', error: text };
      // Each check builds on the one before: the rest can only fail, too.
      break;
    } finally {
      save();
    }
  }
  // VS Code logs an unhandled rejection only after a second.
  await sleep(2000);
}
