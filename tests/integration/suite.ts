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
import type { FileDiff, SessionRecord } from '../../src/store/model';
import type { DisplayStatus } from '../../src/store/status';
import type { McpServer } from '../../src/status/mcp';
import type { ProviderInfo } from '../../src/status/providers';
import { loginText, mcpStateLabel, type StatusRow, statusRows } from '../../src/status/rows';
import { MAX_ROW_TITLE, sessionTree, statusLabel } from '../../src/ui/sessionRows';
import { sessionItem } from '../../src/ui/sessionsView';
import { statusItem } from '../../src/ui/statusView';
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
  MCP_LOGIN,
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

/** Waits for `condition`; `what` as a function tells the state at the end, not at the start. */
async function until(
  what: string | (() => string),
  condition: () => boolean,
  seconds = 30,
): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!condition()) {
    if (Date.now() > end) {
      const told = typeof what === 'string' ? what : what();
      throw new Error(`waited ${seconds} s, but this did not happen: ${told}`);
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

/** Every editor group: its column, whether it is active, the labels of its tabs. */
const describeGroups = () =>
  JSON.stringify(
    vscode.window.tabGroups.all.map((group) => ({
      group: group.viewColumn,
      active: group.isActive,
      tabs: group.tabs.map((tab) => tab.label),
    })),
  );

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
 * SPEC-CFG-08: the Status view is collapsed at first and reads nothing; opened, it lists the three
 * MCP servers of the config, one connected, one failed and one that needs a login. A real VS Code
 * shows the suite no tree, so it reads the log line the view writes when its lists change (counts
 * only).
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
    `the Status view lists ${MCP_SERVERS.ok.name} (connected), ${MCP_SERVERS.fails.name} (failed) and ${MCP_LOGIN.name} (needs login)`,
    () => /Status view: 3 MCP servers \(connected 1, failed 1, needs login 1\)/.test(ownLog()),
    60,
  );
  // Nothing of the servers is logged: no name, title or error.
  for (const text of [
    MCP_SERVERS.ok.name,
    MCP_SERVERS.fails.name,
    MCP_LOGIN.name,
    'Fixture title',
  ]) {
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
  // The check before ends in the chat editor of session A, opened by Open Session.
  await until(
    () => `the chat editor of session A is active: ${describeGroups()}`,
    () => activeChat() !== undefined,
  );
  const groups = vscode.window.tabGroups.all.length;
  await execute('workbench.action.newGroupRight');
  // New Session opens in the active editor group: the new one, empty, must be active. The input box
  // of A takes the focus, and with it its group, a moment after Open Session (a message to its
  // webview, which the suite cannot see): the new group must stay active for 10 looks in a row
  // (1 s); if A's group took it back, the suite focuses the new group again.
  const fresh = () =>
    vscode.window.tabGroups.all.length === groups + 1 &&
    vscode.window.tabGroups.activeTabGroup.tabs.length === 0;
  let steady = 0;
  const end = Date.now() + 30_000;
  while (steady < 10) {
    if (Date.now() > end)
      assert.fail(`the new editor group did not stay active: ${describeGroups()}`);
    if (fresh()) steady++;
    else {
      steady = 0;
      if (vscode.window.tabGroups.all.length === groups + 1)
        await execute('workbench.action.focusRightGroup');
    }
    await sleep(100);
  }
  await execute(COMMANDS.sessionNew);
  await until(
    () => `two chat editors are open in two groups: ${describeGroups()}`,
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

// NFR-UX-01, SPEC-PLAT-02, SPEC-PLAT-03 (#429): the native views and the Quick Picks by keyboard.
// A key is what its keybinding runs: the suite runs the command the key is bound to, with the
// arguments of the binding in the installed manifest (Enter, F2 and Delete of the Sessions view), or
// the command VS Code binds the key to (`list.focusDown` is Down, `quickInput.accept` is Enter in a
// Quick Pick, `workbench.action.closeQuickOpen` is Escape). The suite sees no tree and no Quick
// Pick: it sees which chat editor is active, the tabs, the terminals, the log and whether a command
// still waits for the user. What it cannot drive (a modal dialog, a context menu, Tab between the
// parts of VS Code, a screen reader) is on the release checklist.

/** A keybinding of the manifest. */
interface Binding {
  command: string;
  key: string;
  when?: string;
  args?: unknown;
}

/** The keybinding of `key` in the Sessions view, from the manifest of the installed extension. */
function sessionsKey(key: 'enter' | 'f2' | 'delete'): Binding {
  const { contributes } = extension().packageJSON as { contributes: { keybindings: Binding[] } };
  const found = contributes.keybindings.find(
    (binding) =>
      binding.key === key && (binding.when ?? '').includes(`focusedView == ${VIEWS.sessions}`),
  );
  assert.ok(found, `the Sessions view has no key ${key}`);
  return found;
}

/** Presses `key` in the Sessions view: runs what its keybinding runs, with its arguments. */
function press(key: 'enter' | 'f2' | 'delete'): Thenable<unknown> {
  const { command, args } = sessionsKey(key);
  return vscode.commands.executeCommand(command, args);
}

/** A command that may wait for the user (a Quick Pick, an input box): whether it has ended. */
interface Running {
  name: string;
  settled: boolean;
  error: Error | undefined;
  done: Promise<void>;
}

function begin(name: string, run: () => Thenable<unknown>): Running {
  const running: Running = { name, settled: false, error: undefined, done: Promise.resolve() };
  running.done = Promise.resolve(run()).then(
    () => {
      running.settled = true;
    },
    (error: unknown) => {
      running.settled = true;
      running.error = error instanceof Error ? error : new Error(String(error));
    },
  );
  return running;
}

/** It still waits after `ms`: what it showed waits for a choice. */
async function waits(running: Running, ms = 1500): Promise<void> {
  // An extension sees no Quick Pick or input box of another one (no API tells what the Quick Input
  // shows), so a command still running after a moment is the sign that it waits for the user.
  await sleep(ms);
  assert.ok(!running.settled, `${running.name} did not wait for a choice`);
}

/** It ends without waiting for anyone: nothing was shown that waits (an empty list says so). */
async function endsAtOnce(running: Running): Promise<void> {
  await within(5, running.name, running.done);
  if (running.error !== undefined) throw running.error;
}

/**
 * Escape (`workbench.action.closeQuickOpen`) until the command ends: a list that reads first (the
 * models, the agents) shows a moment later. It must end within 10 s.
 */
async function escape(running: Running): Promise<void> {
  const end = Date.now() + 10_000;
  while (!running.settled && Date.now() < end) {
    await execute('workbench.action.closeQuickOpen');
    await sleep(300);
  }
  assert.ok(running.settled, `Escape did not end ${running.name}`);
  if (running.error !== undefined) throw running.error;
}

/** Enter in an open Quick Pick or input box (`quickInput.accept`); the command must end. */
async function accept(running: Running): Promise<void> {
  await execute('quickInput.accept');
  await within(10, `Enter in ${running.name}`, running.done);
  if (running.error !== undefined) throw running.error;
}

/** The Command Palette (Ctrl+Shift+P): types `title` and presses Enter on the first match. */
async function palette(title: string): Promise<void> {
  await execute('workbench.action.quickOpen', `>${title}`);
  // The palette filters as it opens; Enter takes the first match. The suite cannot see the matches
  // (no API shows the Quick Open list), so it gives the filter a moment; every caller then checks
  // the effect of the command it wanted (a log line, a chat editor, a tab).
  await sleep(700);
  await execute('workbench.action.acceptSelectedQuickOpenItem');
}

/** The active chat editor as "<group>/<index>", the tab a key opened; undefined if none is. */
function activeChat(): string | undefined {
  const group = vscode.window.tabGroups.activeTabGroup;
  const tab = group.activeTab;
  if (
    !(tab?.input instanceof vscode.TabInputWebview) ||
    !tab.input.viewType.endsWith(VIEW_TYPES.chat)
  ) {
    return undefined;
  }
  return `${String(group.viewColumn)}/${String(group.tabs.indexOf(tab))}`;
}

/**
 * Moves in the Sessions view with `moves` (`list.focusFirst` is Home, `list.focusDown` Down, ...),
 * presses Enter and returns the chat editor that is active then. The view gets the focus first
 * (Enter moved it to the chat editor); the row that had the focus keeps it. It does not wait for
 * the chat editor's page to load: Enter asks it for the focus in its input box, which the page takes
 * only while it has the focus, so the next key, Quick Pick or input box keeps it (#457).
 */
async function enterOn(...moves: string[]): Promise<string | undefined> {
  await execute(`${VIEWS.sessions}.focus`);
  for (const move of moves) await execute(move);
  const before = activeChat();
  await within(30, 'Enter in the Sessions view', press('enter'));
  // The chat editor comes to the front a moment after the command; a row whose chat editor is in
  // front already changes nothing.
  const end = Date.now() + 3000;
  while (activeChat() === before && Date.now() < end) await sleep(20);
  return activeChat();
}

/**
 * #457: Enter on Home and End in turn (two chat editors in one group: the one Enter brings to the
 * front loads its page again, and asks for the focus in its input box once loaded), and at once
 * `open` shows a Quick Pick or an input box: it waits for a choice, the late page takes no focus
 * from it, and Escape closes it. `times` Enters; no chat editor opens or closes.
 */
async function pickRightAfterEnter(
  name: string,
  open: () => Thenable<unknown>,
  times: number,
): Promise<void> {
  const tabs = chatTabs().length;
  for (let index = 0; index < times; index++) {
    await enterOn(index % 2 === 0 ? 'list.focusFirst' : 'list.focusLast');
    const running = begin(
      `${name} right after Enter (${String(index + 1)} of ${String(times)})`,
      open,
    );
    await waits(running);
    await escape(running);
  }
  assert.equal(chatTabs().length, tabs, `the chat editors changed: ${describeTabs()}`);
}

/**
 * NFR-UX-01.1, SPEC-SES-02 AC-1 (#457) with 3 sessions: Open Session and F2 right after Enter in
 * the Sessions view wait for a choice, 4 times each.
 */
async function picksRightAfterEnter(): Promise<void> {
  await pickRightAfterEnter(
    'Open Session',
    () => vscode.commands.executeCommand(COMMANDS.sessionOpen),
    4,
  );
  await pickRightAfterEnter(
    'F2 in the Sessions view',
    async () => {
      await execute(`${VIEWS.sessions}.focus`);
      return press('f2');
    },
    4,
  );
}

/** The labels of the chat editors, by their place ("<group>/<index>"). */
function chatLabels(): Map<string, string> {
  const labels = new Map<string, string>();
  for (const group of vscode.window.tabGroups.all) {
    group.tabs.forEach((tab, index) => {
      if (
        tab.input instanceof vscode.TabInputWebview &&
        tab.input.viewType.endsWith(VIEW_TYPES.chat)
      )
        labels.set(`${String(group.viewColumn)}/${String(index)}`, tab.label);
    });
  }
  return labels;
}

/** A session of the stand-in store of `rowsRead`. */
function record(id: string, title: string, updated: number): SessionRecord {
  return {
    id,
    title,
    directory: '/work',
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    archived: false,
    metadata: {},
    time: { created: updated, updated },
  };
}

/**
 * NFR-UX-01.2, SPEC-PLAT-03, SPEC-CFG-08: the tree items the extension gives VS Code read "<name>,
 * <state>". A real VS Code shows the suite no tree, so the suite builds the items with the
 * extension's own code (`sessionItem`, `statusItem`) on the real API, from rows of stand-in data:
 * Sessions with 0, 1, 3 and 1,000 sessions in every status, a very long title; Status with 0 MCP
 * servers and with every state, one of them needing a login (its row gets the menus of "Log In to
 * MCP Server"), and the providers.
 */
function rowsRead(): Promise<void> {
  const t = vscode.l10n.t;
  const now = Date.now();
  const statuses: DisplayStatus[] = [
    'idle',
    'working',
    'waiting-permission',
    'waiting-answer',
    'waiting-review',
    'done',
    'cancelled',
    'interrupted',
    'error',
  ];
  for (const count of [0, 1, 3, 1000]) {
    const sessions = Array.from({ length: count }, (_, index) =>
      record(
        `ses_${String(index)}`,
        index === 1 ? 'x'.repeat(5000) : `Session ${String(index)}`,
        now - index * 60_000,
      ),
    );
    const tree = sessionTree(
      {
        sessions: () => sessions,
        displayStatus: (id) => statuses[Number(id.slice(4)) % statuses.length] ?? 'idle',
        hasFlag: () => false,
      },
      { root: '/work', now, language: 'en', t },
    );
    assert.equal(tree.roots.length, count, `not ${String(count)} rows`);
    // The title as the row must show it, from the data, not from the row: one line of at most
    // MAX_ROW_TITLE characters, a longer one cut with an ellipsis.
    const titles = new Map(sessions.map((session) => [session.id, session.title ?? '']));
    const shown = (title: string) =>
      title.length > MAX_ROW_TITLE ? `${title.slice(0, MAX_ROW_TITLE - 1)}…` : title;
    for (const row of tree.roots) {
      const item = sessionItem(row);
      assert.ok(item instanceof vscode.TreeItem);
      const title = shown(titles.get(row.id) ?? '');
      assert.equal(item.label, title);
      assert.ok(title.length <= MAX_ROW_TITLE, `the label of ${row.id} is too long`);
      const label = item.accessibilityInformation?.label ?? '';
      assert.ok(
        label.startsWith(`${title}, ${statusLabel(row.status, t)}, `),
        `the row of ${row.id} reads "${label.slice(0, 80)}"`,
      );
    }
  }
  const servers: McpServer[] = [
    { name: 'ok', state: 'connected' },
    { name: 'starting', state: 'pending' },
    { name: 'off', state: 'disabled' },
    { name: 'broken', state: 'failed', error: 'exit 3' },
    { name: 'login', state: 'needs_auth', error: 'unauthorized' },
    { name: 'odd', state: 'unknown' },
  ];
  const providers: ProviderInfo[] = [
    { id: 'mock', name: 'Mock', login: 'logged-in', kinds: ['key'] },
    { id: 'other', name: 'Other', login: 'needs-login', kinds: [] },
  ];
  for (const mcp of [[], servers]) {
    const groups = statusRows({
      mcp: { servers: mcp, loaded: true },
      providers: { list: providers, loaded: true },
      canLogin: true,
      acceptsLogin: () => true,
      language: 'en',
      t,
    });
    const [mcpGroup, providerGroup] = groups;
    assert.ok(mcpGroup && providerGroup);
    const read = (row: StatusRow) => statusItem(row).accessibilityInformation?.label;
    if (mcp.length === 0) {
      // The empty group says so in its one row, which opens the guide (Enter, see statusEmpty).
      assert.equal(read(mcpGroup), 'MCP servers');
      assert.deepEqual(
        mcpGroup.children.map((row) => [read(row), statusItem(row).command?.command]),
        [['No MCP servers are configured.', COMMANDS.guideOpen]],
      );
    } else {
      assert.equal(read(mcpGroup), 'MCP servers, 6 servers, 1 of 6 connected');
      assert.deepEqual(
        mcpGroup.children.map(read),
        servers.map(({ name, state }) => `${name}, ${mcpStateLabel(state, t)}`),
      );
      // Only the row that needs a login has the menus of "Log In to MCP Server" (package.json).
      assert.deepEqual(
        mcpGroup.children.map((row) => statusItem(row).contextValue),
        servers.map(({ state }) =>
          state === 'needs_auth' ? 'status.mcp.needsLogin' : 'status.mcp',
        ),
      );
    }
    assert.deepEqual(
      providerGroup.children.map(read),
      providers.map((provider) => `${provider.name}, ${loginText(provider, t)}`),
    );
  }
  return Promise.resolve();
}

/**
 * NFR-UX-01.1 with 0 sessions: Enter, F2 and Delete of the Sessions view act on nothing (no row is
 * selected; the view shows its welcome content), and Open Session and Show Sessions from the
 * Command Palette say there is none instead of an empty Quick Pick. Nothing waits for the user.
 */
async function keysWithoutSessions(): Promise<void> {
  await execute(`${VIEWS.sessions}.focus`);
  for (const key of ['enter', 'f2', 'delete'] as const) {
    await endsAtOnce(begin(`${key} in the Sessions view`, () => press(key)));
  }
  for (const command of [COMMANDS.sessionOpen, COMMANDS.sessionQuickPick]) {
    await endsAtOnce(begin(command, () => vscode.commands.executeCommand(command)));
  }
  assert.equal(chatTabs().length, 0, `a chat editor opened: ${describeTabs()}`);
}

/**
 * NFR-UX-01.1 with 1 session: Home and Enter focus its chat editor, no second one opens; F2 opens
 * the rename box, Escape closes it and the title stays; Open Session lists it, Enter opens it.
 */
async function keysWithOneSession(): Promise<void> {
  const opened = await enterOn('list.focusFirst');
  assert.ok(opened, `Enter did not bring a chat editor to the front: ${describeTabs()}`);
  assert.equal(chatTabs().length, 1, `a second chat editor opened: ${describeTabs()}`);
  await execute(`${VIEWS.sessions}.focus`);
  const rename = begin('F2 in the Sessions view', () => press('f2'));
  await waits(rename);
  await escape(rename);
  assert.deepEqual([...chatLabels().values()], ['Mock title'], 'Escape changed the title');
  const open = begin('Open Session', () => vscode.commands.executeCommand(COMMANDS.sessionOpen));
  await waits(open);
  await accept(open);
  await until(`its chat editor is in front: ${describeTabs()}`, () => activeChat() === opened);
  assert.equal(chatTabs().length, 1, `a second chat editor opened: ${describeTabs()}`);
  // #457: its chat editor closed, Enter opens a new one, whose page loads and then asks for the
  // focus; Open Session at once waits for a choice all the same.
  const chatEditors = vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.filter(
      (tab) =>
        tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(VIEW_TYPES.chat),
    ),
  );
  await within(30, 'closing its chat editor', vscode.window.tabGroups.close(chatEditors));
  assert.equal(chatTabs().length, 0, `its chat editor is still open: ${describeTabs()}`);
  assert.ok(await enterOn('list.focusFirst'), `Enter opened no chat editor: ${describeTabs()}`);
  const right = begin('Open Session right after Enter', () =>
    vscode.commands.executeCommand(COMMANDS.sessionOpen),
  );
  await waits(right);
  await escape(right);
  assert.equal(chatTabs().length, 1, `a second chat editor opened: ${describeTabs()}`);
}

/**
 * NFR-UX-01.1 and SPEC-CFG-08 with n MCP servers, one of them needing a login: Refresh from the
 * Command Palette reads them again, and "Log In to MCP Server" opens the login terminal of the
 * server, which the suite closes at once (no login). The action is in the row's context menu and
 * inline; the suite cannot open a menu, so it runs the menu's command with what the menu passes,
 * the row of the server (its `loginServer`).
 */
async function statusLogin(): Promise<void> {
  await execute(`${VIEWS.status}.focus`);
  const reads = () =>
    ownLog()
      .split('\n')
      .filter((line) => line.includes('MCP servers read: ')).length;
  const before = reads();
  await palette('OpenCode: Refresh Status');
  await until('Refresh read the MCP servers again', () => reads() > before);
  const opened = new Promise<vscode.Terminal>((resolve) => {
    const listener = vscode.window.onDidOpenTerminal((terminal) => {
      if (terminal.name !== 'OpenCode MCP Login') return;
      listener.dispose();
      resolve(terminal);
    });
  });
  await execute(COMMANDS.statusMcpLogin, { loginServer: MCP_LOGIN.name });
  const terminal = await within(30, 'the login terminal', opened);
  terminal.dispose();
  await until('the login terminal is closed', () => !vscode.window.terminals.includes(terminal));
  assert.ok(ownLog().includes('Opened the MCP login terminal'), 'the log does not say so');
  assert.ok(!ownLog().includes(MCP_LOGIN.name), 'the log names the server');
}

/** The empty text editors that `showSessions` opens. */
const untitledTabs = () =>
  vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter(
      (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === 'untitled',
    );
const untitledOpen = () => untitledTabs().length > 0;

/**
 * Show Sessions from the Command Palette, `moves` in its list, Enter: returns the chat editor that
 * comes to the front. An empty text editor is in front before, so a chat editor in front means the
 * pick opened it; the text editor is closed again.
 */
async function showSessions(...moves: string[]): Promise<string | undefined> {
  await execute('workbench.action.files.newUntitledFile');
  assert.equal(activeChat(), undefined, `a chat editor is still in front: ${describeTabs()}`);
  await palette('OpenCode: Show Sessions');
  // Its Quick Pick opens a moment later; the suite cannot see it (see `waits`).
  await sleep(1000);
  for (const move of moves) await execute(move);
  await execute('quickInput.accept');
  const end = Date.now() + 10_000;
  while (activeChat() === undefined && Date.now() < end) await sleep(100);
  const opened = activeChat() !== undefined;
  await vscode.window.tabGroups.close(untitledTabs());
  // The text editor opened next to the active one: its place counts only once it is closed.
  await until('the empty text editor closed', () => !untitledOpen());
  return opened ? activeChat() : undefined;
}

/**
 * Shows every chat editor once, group by group, so that each is revived: VS Code revives a restored
 * background tab only when it shows, and until then the extension does not know it, so opening its
 * session would open a second tab (which merges into the first when that one shows, chat/editors.ts).
 */
async function reviveChats(): Promise<void> {
  const groups = [
    'workbench.action.focusFirstEditorGroup',
    'workbench.action.focusSecondEditorGroup',
  ];
  for (const [index, group] of vscode.window.tabGroups.all.entries()) {
    const focus = groups[index];
    assert.ok(focus, `more than ${String(groups.length)} editor groups: ${describeTabs()}`);
    await execute(focus);
    for (let tab = 1; tab <= group.tabs.length; tab++) {
      await execute(`workbench.action.openEditorAtIndex${String(tab)}`);
      // The webview loads in its own time; the suite sees no sign of it (the tab is active at once).
      await sleep(500);
    }
  }
}

/**
 * NFR-UX-01.1 with 3 sessions: Home, Down, Down, each with Enter, bring the 3 chat editors to the
 * front one by one (the row with the focus is the one Enter opens, not the selected one), Up and
 * End go back; Show Sessions from the Command Palette opens one with Enter and another with Down
 * and Enter (its own order, SPEC-SES-04); F2 and Escape change nothing, F2, a new title and Enter
 * rename the session of the row (its tab shows it).
 */
async function keysWithThreeSessions(): Promise<void> {
  await reviveChats();
  const walk = [
    await enterOn('list.focusFirst'),
    await enterOn('list.focusDown'),
    await enterOn('list.focusDown'),
  ];
  const [first, second, third] = walk;
  assert.equal(
    new Set(walk.filter((tab) => tab !== undefined)).size,
    3,
    `Home, Down, Down with Enter did not reach 3 chat editors: ${JSON.stringify(walk)}; ${describeTabs()}`,
  );
  assert.equal(await enterOn('list.focusUp'), second, 'Up and Enter');
  assert.equal(await enterOn('list.focusLast'), third, 'End and Enter');
  assert.equal(chatTabs().length, 3, `a chat editor opened: ${describeTabs()}`);
  // The Command Palette: Show Sessions, Enter on the first entry, then Down and Enter. Its order
  // is its own (those waiting first, SPEC-SES-04), so the two need only differ.
  const picked = [await showSessions(), await showSessions('quickInput.next')];
  assert.ok(
    picked.every((tab) => tab !== undefined && walk.includes(tab)) && picked[0] !== picked[1],
    `Enter and Down, Enter in Show Sessions did not open 2 of the chat editors: ${JSON.stringify(picked)}; ${describeTabs()}`,
  );
  // F2 on the first row: Escape keeps the title, a new one is taken with Enter.
  await enterOn('list.focusFirst');
  await execute(`${VIEWS.sessions}.focus`);
  const kept = begin('F2 in the Sessions view', () => press('f2'));
  await waits(kept);
  await escape(kept);
  assert.equal(chatLabels().get(first ?? ''), 'Mock title', 'Escape changed the title');
  const title = 'Renamed by keyboard';
  await vscode.env.clipboard.writeText(title);
  const rename = begin('F2 in the Sessions view', () => press('f2'));
  await waits(rename);
  // The rename box has the title selected: Paste replaces it.
  await execute('editor.action.clipboardPasteAction');
  // The input box takes the paste in its own time; it is not visible to the suite either.
  await sleep(300);
  await accept(rename);
  await until(
    `the tab shows the new title: ${describeTabs()}`,
    () => chatLabels().get(first ?? '') === title,
  );
  // F2 on a row whose chat editor is not open: `list.select` opens it without the focus while the
  // rename box shows; the box stays while the new chat editor loads, and Escape closes it. The
  // renamed session waits for its review (its files of phase 1), so it is the first row
  // (SPEC-SES-01) and Home reaches it.
  const tabOf = (label: string) =>
    vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter(
        (tab) =>
          tab.input instanceof vscode.TabInputWebview &&
          tab.input.viewType.endsWith(VIEW_TYPES.chat) &&
          tab.label === label,
      );
  await within(30, 'closing its chat editor', vscode.window.tabGroups.close(tabOf(title)));
  assert.equal(chatTabs().length, 2, `its chat editor is still open: ${describeTabs()}`);
  await execute(`${VIEWS.sessions}.focus`);
  await execute('list.focusFirst');
  const unopened = begin('F2 on a row without a chat editor', () => press('f2'));
  await until(`F2 opened its chat editor: ${describeTabs()}`, () => tabOf(title).length === 1);
  await waits(unopened, 2500);
  await escape(unopened);
  assert.equal(chatTabs().length, 3, `the chat editors changed: ${describeTabs()}`);
  assert.equal(tabOf(title).length, 1, 'Escape changed the title');
}

/**
 * The commands that open a Quick Pick of the extension (`showQuickPick`, `createQuickPick` in
 * src/): each is in the Command Palette, in a chat editor at least. Rename, Delete and Compact list
 * the sessions only without an active chat editor (the list of Open Session); Revert lists the
 * messages of the session. The pick of `openEditorsHost.ts` belongs to "Use agent's version" of a
 * card, not to a command.
 */
const QUICK_PICKS = [
  COMMANDS.sessionOpen,
  COMMANDS.sessionQuickPick,
  COMMANDS.sessionRename,
  COMMANDS.sessionDelete,
  COMMANDS.sessionCompact,
  COMMANDS.sessionActions,
  COMMANDS.sessionSetReviewMode,
  COMMANDS.sessionSetApprovalMode,
  COMMANDS.sessionSelectModel,
  COMMANDS.sessionSelectAgent,
  COMMANDS.sessionRevert,
  COMMANDS.chatAddContext,
  COMMANDS.approvalsShow,
  COMMANDS.sessionShowSavedEditApprovals,
  COMMANDS.subagentsShow,
  COMMANDS.instructionsEdit,
];

/**
 * NFR-UX-01.1: every Quick Pick of the extension is reached from the Command Palette and works by
 * keyboard. Each command is registered and not hidden from the palette. With a chat editor active,
 * those with entries wait for a choice and close with Down and Escape (n: 3 sessions, the 6
 * session actions, the review and approval modes, the models and agents, the kinds of context);
 * those with none say so and wait for nothing (0: saved approvals, saved edit approvals, running
 * subagents). Client Instructions (a Quick Pick that does not hold its command): End and Enter
 * open the combined text.
 */
async function quickPicksByKeyboard(): Promise<void> {
  const registered = new Set(await vscode.commands.getCommands(true));
  const { contributes } = extension().packageJSON as {
    contributes: {
      commands: { command: string }[];
      menus: { commandPalette: { command: string; when?: string }[] };
    };
  };
  for (const command of QUICK_PICKS) {
    assert.ok(registered.has(command), `${command} is not registered`);
    assert.ok(
      contributes.commands.some((entry) => entry.command === command),
      `${command} is not contributed`,
    );
    assert.ok(
      !contributes.menus.commandPalette.some(
        (entry) => entry.command === command && entry.when === 'false',
      ),
      `${command} is hidden from the Command Palette`,
    );
  }
  // The chat editor in front has the focus, as after Enter in the Sessions view.
  await execute('workbench.action.focusActiveEditorGroup');
  assert.ok(activeChat(), `no chat editor is active: ${describeTabs()}`);
  const front = activeChat();
  for (const command of [
    COMMANDS.sessionOpen,
    COMMANDS.sessionQuickPick,
    COMMANDS.sessionActions,
    COMMANDS.sessionSetReviewMode,
    COMMANDS.sessionSetApprovalMode,
    COMMANDS.sessionSelectModel,
    COMMANDS.sessionSelectAgent,
    COMMANDS.chatAddContext,
  ]) {
    const running = begin(command, () => vscode.commands.executeCommand(command));
    await waits(running);
    await execute('quickInput.next');
    await escape(running);
    assert.equal(activeChat(), front, `Escape in ${command} left another editor in front`);
  }
  for (const command of [
    COMMANDS.approvalsShow,
    COMMANDS.sessionShowSavedEditApprovals,
    COMMANDS.subagentsShow,
  ]) {
    await endsAtOnce(begin(command, () => vscode.commands.executeCommand(command)));
  }
  const texts = () => textTabs().length;
  const before = texts();
  await execute(COMMANDS.instructionsEdit);
  // The list reads the levels before it shows: End and Enter until the combined text opens.
  const end = Date.now() + 15_000;
  while (texts() === before && Date.now() < end) {
    await sleep(500);
    await execute('quickInput.last');
    await execute('quickInput.accept');
  }
  assert.ok(
    texts() > before,
    'End and Enter in Client Instructions did not open the combined text',
  );
  await within(30, 'closing the text editors', vscode.window.tabGroups.close(textTabs()));
  assert.equal(chatTabs().length, 3, `the chat editors changed: ${describeTabs()}`);
}

/** The Markdown previews of the user guide (a webview panel, or the preview editor). */
const guideTabs = () =>
  vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.filter(
      (tab) =>
        (tab.input instanceof vscode.TabInputWebview ||
          tab.input instanceof vscode.TabInputCustom) &&
        tab.input.viewType.includes('markdown'),
    ),
  );

/** Every tab: its kind, the view type of a webview and its label. */
const allTabs = () =>
  JSON.stringify(
    vscode.window.tabGroups.all.flatMap((group) =>
      group.tabs.map((tab) => [
        tab.input?.constructor.name,
        tab.input instanceof vscode.TabInputWebview ? tab.input.viewType : undefined,
        tab.label,
      ]),
    ),
  );

/**
 * NFR-UX-01.1 and SPEC-CFG-08 with 0 MCP servers (phase 2 configures none): the Status view lists
 * none; Home, Down and Enter reach the row "No MCP servers are configured.", which opens the user
 * guide; Refresh from the Command Palette reads again.
 */
async function statusEmpty(): Promise<void> {
  await execute(`${VIEWS.status}.focus`);
  await until(
    'the Status view lists 0 MCP servers',
    () => /Status view: 0 MCP servers \(connected 0, failed 0, needs login 0\)/.test(ownLog()),
    60,
  );
  assert.equal(guideTabs().length, 0, 'the user guide is open');
  // The view draws its rows a moment after it opens: Home, Down and Enter until the guide opens.
  const end = Date.now() + 30_000;
  while (guideTabs().length === 0 && Date.now() < end) {
    await execute(`${VIEWS.status}.focus`);
    await execute('list.focusFirst');
    await execute('list.focusDown');
    await execute('list.select');
    await sleep(1000);
  }
  assert.equal(guideTabs().length, 1, `Enter on the row did not open the user guide: ${allTabs()}`);
  await within(30, 'closing the user guide', vscode.window.tabGroups.close(guideTabs()));
  const reads = () =>
    ownLog()
      .split('\n')
      .filter((line) => line.includes('MCP servers read: 0')).length;
  const before = reads();
  await palette('OpenCode: Refresh Status');
  await until('Refresh read the MCP servers again', () => reads() > before);
}

/**
 * NFR-UX-01.1 with 1,000 sessions: 996 more by OpenCode's API (no prompt), as another client of
 * the instance would make them. The rows rank the sessions that work or wait for the user first
 * (SPEC-SES-01): the renamed session of phase 1 waits for its review, so it stays the first row
 * and the first entry of Open Session (whose entries are the rows); the new ones follow. Open
 * Session: Enter on its first entry brings the renamed session's chat editor to the front; Down
 * and Enter open a new session once the view has them, which the suite sees as a new chat editor
 * "Untitled session". Then Home and Enter in the view bring the renamed session to the front
 * again, End and Enter the oldest session, of phase 1 (open already: no new chat editor), and Open
 * Session goes to its last entry with End and closes with Escape. #457: 984 come in a burst; 6 are
 * created while Open Session is open and 6 while the rename box is open (F2 on the oldest row):
 * the view refreshes and both keep waiting for a choice; Open Session right after End and Enter
 * waits too.
 */
async function keysWithThousandSessions(): Promise<void> {
  const [instance] = guarded.values();
  assert.ok(instance, 'no instance is guarded');
  const directory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(directory, 'no workspace folder');
  // The extension writes the approval mode of each session it learns of (a debug line).
  const learned = () =>
    ownLog()
      .split('\n')
      .filter((line) => line.includes('Wrote the approval mode')).length;
  const known = learned();
  let made = 0;
  /** `count` more sessions, 12 at a time; resolves once the extension learned of them. */
  const create = async (count: number) => {
    for (let done = 0; done < count; done += 12) {
      await Promise.all(
        Array.from({ length: Math.min(12, count - done) }, () =>
          instance.client.request('POST', '/api/session', { body: { location: { directory } } }),
        ),
      );
    }
    made += count;
    await until(
      () => `the extension learned of the ${String(made)} sessions: ${String(learned() - known)}`,
      () => learned() - known >= made,
      60,
    );
    // The view redraws at most every 250 ms (SPEC-API-10).
    await sleep(1000);
  };
  await create(984);
  const renamed = 'Renamed by keyboard';
  const activeLabel = () => vscode.window.tabGroups.activeTabGroup.activeTab?.label;
  const tabs = chatTabs().length;
  // The first entry: the waiting session, whose chat editor is open. Sessions created while the
  // Quick Pick is open redraw the view; the Quick Pick stays.
  const first = begin('Open Session', () => vscode.commands.executeCommand(COMMANDS.sessionOpen));
  await waits(first);
  await create(6);
  assert.ok(!first.settled, 'Open Session closed when sessions were created');
  await accept(first);
  await until(
    () =>
      `Enter on the first entry of Open Session brought "${renamed}" to the front: ${describeGroups()}`,
    () => activeLabel() === renamed,
  );
  assert.equal(
    chatTabs().length,
    tabs,
    `the first entry opened a chat editor: ${describeGroups()}`,
  );
  // VS Code itself focuses the chat editor Open Session brought to the front once its page has
  // loaded; its check that nothing else took the focus meanwhile can pass just before a Quick Pick
  // shows, and the late focus message lands after it: seen once in 3 runs on Linux (#457; the page
  // reported the window's focus, not its input box's, whose request waited). That is VS Code's bug
  // microsoft/vscode#353962, fixed by microsoft/vscode#354148 (merged 2026-12-18, after 1.151.1).
  // The extension cannot see or delay that focus; it needs the next Quick Pick at the very moment
  // the page has loaded. Drop this wait once the oldest VS Code the tests run has that fix.
  await sleep(1000);
  // The second entry: a new session.
  const second = begin('Open Session', () => vscode.commands.executeCommand(COMMANDS.sessionOpen));
  await waits(second);
  await execute('quickInput.next');
  await accept(second);
  await until(
    () => `Down and Enter in Open Session opened a new session: ${describeGroups()}`,
    () => chatTabs().length === tabs + 1 && activeLabel() === 'Untitled session',
  );
  const fresh = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(fresh, 'no active tab');
  await within(30, 'closing the new chat editor', vscode.window.tabGroups.close(fresh));
  // The view: Home is the waiting session, End the oldest one; both chat editors are open.
  await enterOn('list.focusFirst');
  assert.equal(activeLabel(), renamed, `Home and Enter: ${describeGroups()}`);
  // The oldest session is one of phase 1, titled by the mock.
  await enterOn('list.focusLast');
  assert.equal(activeLabel(), 'Mock title', `End and Enter: ${describeGroups()}`);
  assert.equal(
    chatTabs().length,
    tabs,
    `Home or End and Enter opened a chat editor: ${describeGroups()}`,
  );
  const open = begin('Open Session right after Enter', () =>
    vscode.commands.executeCommand(COMMANDS.sessionOpen),
  );
  await waits(open);
  await execute('quickInput.last');
  await escape(open);
  // F2 on the oldest row; sessions created while the rename box is open redraw the view; the box
  // stays, and Escape keeps the title.
  await execute(`${VIEWS.sessions}.focus`);
  await execute('list.focusLast');
  const rename = begin('F2 in the Sessions view', () => press('f2'));
  await waits(rename);
  await create(6);
  assert.ok(!rename.settled, 'the rename box closed when sessions were created');
  await escape(rename);
  assert.equal(activeLabel(), 'Mock title', `Escape changed the title: ${describeGroups()}`);
  assert.equal(made, 996);
}

/** The name of the check of `guardHolds`, the last of each phase. */
const GUARD_HOLDS =
  'OpenCode had the backstop and the mock pinned; every step ran on the mock LLM, which served it (#411)';

type Check = [name: string, check: () => Promise<void>];

/** The checks of each phase; the network test (SPEC-PLAT-05 AC-1) is the runner's. */
const CHECKS: Record<string, Check[]> = {
  '1': [
    ['is installed from the .vsix', installed],
    [
      'the rows of the Sessions and Status views read "<name>, <state>" (NFR-UX-01.2, SPEC-PLAT-03)',
      rowsRead,
    ],
    ['opening the view starts OpenCode, which runs (SPEC-INST-02 AC-2)', viewStartsInstance],
    [
      'no session: Enter, F2 and Delete in the Sessions view act on nothing, the session Quick Picks say so (NFR-UX-01.1)',
      keysWithoutSessions,
    ],
    [
      'the Status view is collapsed and reads nothing; opened, it lists the MCP servers (SPEC-CFG-08)',
      statusViewListsServers,
    ],
    [
      'New session opens a chat editor; a message reaches the mock LLM (SPEC-SES-02)',
      newSessionAndSend,
    ],
    [
      'one session: Home and Enter, F2 and Escape, Open Session and Enter; Open Session right after Enter on a closed chat editor (NFR-UX-01.1, #457)',
      keysWithOneSession,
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
      'the Status view with 3 MCP servers: Refresh from the Command Palette, Log In to MCP Server opens its terminal (NFR-UX-01.1, SPEC-CFG-08)',
      statusLogin,
    ],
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
      '3 sessions: Home, Down, Up, End and Enter open their chat editors; Show Sessions from the Command Palette; F2 renames (NFR-UX-01.1)',
      keysWithThreeSessions,
    ],
    [
      '3 sessions: Open Session and F2 right after Enter in the Sessions view wait for a choice, the chat editor that loads takes no focus from them (NFR-UX-01.1, #457)',
      picksRightAfterEnter,
    ],
    [
      'every Quick Pick is in the Command Palette and works with Down, Enter and Escape (NFR-UX-01.1)',
      quickPicksByKeyboard,
    ],
    [
      'the Status view with 0 MCP servers: Home, Down and Enter open the guide; Refresh (NFR-UX-01.1, SPEC-CFG-08)',
      statusEmpty,
    ],
    [
      'a turn on a provider other than the mock is refused by the backstop, no step ends (#411)',
      strayStaysLocal,
    ],
    [
      '1,000 sessions: Open Session lists them after the waiting one; Home, End and Enter in the view; Open Session and F2 stay open while sessions are created (NFR-UX-01.1, #457)',
      keysWithThousandSessions,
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
