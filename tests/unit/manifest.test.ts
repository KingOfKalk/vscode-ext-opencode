import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { minimumVersion } from '../../scripts/vscode.mjs';
import { COMMANDS, CONTEXT, EXTENSION_ID, SETTINGS, VIEW_TYPES, VIEWS } from '../../src/ids';
import {
  DEFAULT_MAX_TEXT_SIZE_KB,
  MAX_MAX_TEXT_SIZE_KB,
  MIN_MAX_TEXT_SIZE_KB,
} from '../../src/review/manager';
import { WELCOME_STATES } from '../../src/ui/sessionsWelcome';
import { ICON } from '../../src/ui/statusBarText';

interface Command {
  command: string;
  title: string;
  category?: string;
  icon?: string;
}

interface MenuEntry {
  command: string;
  when?: string;
  group?: string;
}

interface WelcomeEntry {
  view: string;
  when: string;
  contents: string;
}

interface Setting {
  type: string;
  default: unknown;
  scope?: string;
  minimum?: number;
  maximum?: number;
  markdownDescription?: string;
  enum?: string[];
  enumDescriptions?: string[];
  enumItemLabels?: string[];
}

interface Manifest {
  name: string;
  displayName: string;
  description: string;
  publisher: string;
  icon: string;
  version: string;
  license: string;
  main: string;
  extensionKind: string[];
  categories: string[];
  engines: { vscode: string; node: string };
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
  activationEvents?: string[];
  capabilities?: {
    untrustedWorkspaces?: {
      supported: string;
      description: string;
      restrictedConfigurations?: string[];
    };
  };
  contributes: {
    commands: Command[];
    configuration: { title: string; properties: Record<string, Setting> };
    icons: Record<
      string,
      { description: string; default: { fontPath: string; fontCharacter: string } }
    >;
    viewsContainers: { activitybar: { id: string; title: string; icon: string }[] };
    views: Record<string, { id: string; name: string; visibility?: string }[]>;
    viewsWelcome: WelcomeEntry[];
    menus: Record<string, MenuEntry[]>;
    keybindings?: { command: string; key: string; when?: string; mac?: string; args?: unknown }[];
  };
}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as Manifest;
const nls = JSON.parse(
  readFileSync(new URL('../../package.nls.json', import.meta.url), 'utf8'),
) as Record<string, string>;

/** The English text of a `%key%` value of package.json. */
const english = (value: string | undefined) => nls[/^%(.+)%$/.exec(value ?? '')?.[1] ?? ''];

/**
 * `EXTENSION_CATEGORIES` of VS Code 1.95.0, the minimum (`engines.vscode`), copied from
 * `src/vs/platform/extensions/common/extensions.ts` at tag 1.95.0 of github.com/microsoft/vscode.
 * The manifest reference page of the VS Code docs lists fewer (no "AI", no "Chat").
 */
const VSCODE_1_95_CATEGORIES = [
  'AI',
  'Azure',
  'Chat',
  'Data Science',
  'Debuggers',
  'Extension Packs',
  'Education',
  'Formatters',
  'Keymaps',
  'Language Packs',
  'Linters',
  'Machine Learning',
  'Notebooks',
  'Programming Languages',
  'SCM Providers',
  'Snippets',
  'Testing',
  'Themes',
  'Visualization',
  'Other',
];

/** The categories the extension is listed under (SPEC-DIST-02, #438). */
const WANTED_CATEGORIES = ['AI', 'Chat'];

/** What is wrong with the `categories` of a manifest; empty if nothing is. */
function categoryProblems(categories: readonly string[]): string[] {
  const problems = categories
    .filter((category) => !VSCODE_1_95_CATEGORIES.includes(category))
    .map((category) => `unknown in VS Code 1.95.0: ${category}`);
  if (categories.length === 0) problems.push('no category');
  if (categories.includes('Other')) problems.push('Other is not wanted');
  if (JSON.stringify([...categories].sort()) !== JSON.stringify(WANTED_CATEGORIES)) {
    problems.push(`expected exactly ${WANTED_CATEGORIES.join(' and ')}`);
  }
  return problems;
}

describe('package.json manifest', () => {
  it('has the extension ID KingOfKalk.vscode-ext-opencode', () => {
    expect(`${pkg.publisher}.${pkg.name}`).toBe('KingOfKalk.vscode-ext-opencode');
    expect(EXTENSION_ID).toBe('KingOfKalk.vscode-ext-opencode');
  });

  it('is named OpenCode and MIT licensed', () => {
    expect(pkg.displayName).toBe('OpenCode');
    expect(pkg.description).toBe('Native VS Code UI for OpenCode.');
    expect(pkg.license).toBe('MIT');
  });

  it('runs in the workspace, from the one bundle', () => {
    expect(pkg.extensionKind).toEqual(['workspace']);
    expect(pkg.main).toBe('./dist/extension.js');
  });

  it('is listed under the categories AI and Chat, and not under Other (SPEC-DIST-02, #438)', () => {
    expect(pkg.categories).toEqual(['AI', 'Chat']);
    expect(categoryProblems(pkg.categories)).toEqual([]);
    // Both are valid at the minimum VS Code, so the .vsix installs there.
    expect(minimumVersion(pkg.engines.vscode)).toBe('1.95.0');
  });

  it.each([
    [[], ['no category', 'expected exactly AI and Chat']],
    [['Other'], ['Other is not wanted', 'expected exactly AI and Chat']],
    [
      ['AI', 'Chat', 'Other'],
      ['Other is not wanted', 'expected exactly AI and Chat'],
    ],
    [['AI'], ['expected exactly AI and Chat']],
    [
      ['AI', 'Chat', 'Bots'],
      ['unknown in VS Code 1.95.0: Bots', 'expected exactly AI and Chat'],
    ],
    [['AI', 'Chat'], []],
  ])('judges the categories %j: %j', (categories, problems) => {
    expect(categoryProblems(categories)).toEqual(problems);
  });

  it('pins engines.vscode to @types/vscode', () => {
    expect(pkg.engines.vscode).toBe('^1.95.0');
    expect(pkg.devDependencies['@types/vscode']).toBe('1.95.0');
  });

  it('pins every development dependency exactly', () => {
    for (const [name, version] of Object.entries(pkg.devDependencies)) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it('has no publish script', () => {
    expect(Object.keys(pkg.scripts).filter((s) => s.includes('publish'))).toEqual([]);
  });

  it('leaves everything but the manifest, l10n, icons, user guide, readme, license, changelog, bundles and notices out of the .vsix', () => {
    const lines = readFileSync(new URL('../../.vscodeignore', import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(lines).toEqual([
      '**',
      '!package.json',
      '!package.nls.json',
      '!package.nls.de.json',
      '!l10n/bundle.l10n.json',
      '!l10n/bundle.l10n.de.json',
      '!media/icon.png',
      '!media/opencode.woff',
      '!media/opencode.svg',
      '!docs/user-guide.md',
      '!README.md',
      '!LICENSE',
      '!CHANGELOG.md',
      '!dist/extension.js',
      '!dist/webview/main.js',
      '!dist/webview/main.css',
      '!dist/webview/codicon.ttf',
      '!dist/webview/chunks/*.js',
      '!dist/icons/*.svg',
      '!dist/THIRD-PARTY-NOTICES.txt',
      '!dist/instructions/default.md',
    ]);
    expect(pkg).not.toHaveProperty('files');
  });

  it('activates on startup, when the Sessions view opens (SPEC-INST-02) and to restore a chat editor (SPEC-INST-09): no `*`', () => {
    expect(pkg.activationEvents).toEqual([
      'onStartupFinished',
      'onView:opencode.sessions',
      'onWebviewPanel:opencode.chat',
      // The virtual files of the user level and the default override (#393): a restored editor tab.
      'onFileSystem:opencode-instruction-settings',
    ]);
    expect(pkg.activationEvents).toContain(`onWebviewPanel:${VIEW_TYPES.chat}`);
    expect(pkg.activationEvents).toContain(`onView:${VIEWS.sessions}`);
  });

  it('supports untrusted workspaces in limited mode with the SPEC-INST-10 text', () => {
    expect(pkg.capabilities?.untrustedWorkspaces?.supported).toBe('limited');
    expect(english(pkg.capabilities?.untrustedWorkspaces?.description)).toBe(
      'OpenCode runs an agent that can read and change files and run commands. It starts only in trusted workspaces.',
    );
  });

  it('an untrusted workspace cannot set the review mode default of the user (SPEC-CHG-11, #229): it is a restricted setting, and every restricted setting exists', () => {
    const restricted = pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? [];
    expect(restricted).toEqual(['opencode.reviewMode.default']);
    for (const key of restricted) {
      expect(Object.keys(pkg.contributes.configuration.properties), key).toContain(key);
    }
  });
});

describe('commands', () => {
  const { commands } = pkg.contributes;

  it('contributes the commands in the category OpenCode, with localized titles', () => {
    expect(commands.map((c) => [c.command, english(c.title), c.category])).toEqual([
      ['opencode.showVersion', 'Show Version', 'OpenCode'],
      ['opencode.logs.show', 'Show Log', 'OpenCode'],
      ['opencode.logs.showServer', 'Show Server Log', 'OpenCode'],
      ['opencode.instance.retry', 'Retry Starting the Server', 'OpenCode'],
      ['opencode.instance.stop', 'Stop Server', 'OpenCode'],
      ['opencode.instance.restart', 'Restart Server', 'OpenCode'],
      ['opencode.auth.login', 'Log In to a Model Provider', 'OpenCode'],
      ['opencode.session.new', 'New Session', 'OpenCode'],
      ['opencode.session.open', 'Open Session', 'OpenCode'],
      ['opencode.session.quickPick', 'Show Sessions', 'OpenCode'],
      ['opencode.guide.open', 'Open User Guide', 'OpenCode'],
      ['opencode.chat.close', 'Close Chat Editor', 'OpenCode'],
      ['opencode.chat.copyCode', 'Copy Code', 'OpenCode'],
      ['opencode.chat.toggleDiagramSource', 'Switch Between Diagram and Its Source', 'OpenCode'],
      ['opencode.chat.toggleBlock', 'Expand or Collapse Block', 'OpenCode'],
      ['opencode.chat.showAll', 'Show All Output', 'OpenCode'],
      ['opencode.review.toggleWhole', 'Switch Between Whole File and Compact Diff', 'OpenCode'],
      ['opencode.chat.revealChange', 'Show Tool Call in Changed Files', 'OpenCode'],
      ['opencode.review.openDiff', 'Open Changed File in Diff Editor', 'OpenCode'],
      ['opencode.review.openAll', 'Open All Changed Files in Diff Editor', 'OpenCode'],
      ['opencode.review.accept', 'Accept Changed File', 'OpenCode'],
      ['opencode.review.discard', 'Discard Changed File', 'OpenCode'],
      ['opencode.review.acceptAll', 'Accept All Changes of the Task', 'OpenCode'],
      ['opencode.review.discardAll', 'Discard All Changes of the Task', 'OpenCode'],
      ['opencode.review.showChanges', "Show or Hide the Session's Changes", 'OpenCode'],
      ['opencode.chat.loadOlder', 'Load Earlier Messages', 'OpenCode'],
      ['opencode.chat.jumpToLatest', 'Jump to Latest', 'OpenCode'],
      ['opencode.chat.toggleTodo', 'Show or Hide the Todo List', 'OpenCode'],
      ['opencode.chat.openFile', 'Open File Link', 'OpenCode'],
      ['opencode.chat.send', 'Send Message', 'OpenCode'],
      ['opencode.chat.cancel', 'Stop', 'OpenCode'],
      ['opencode.chat.focusInput', 'Focus Input Box', 'OpenCode'],
      ['opencode.chat.retry', 'Retry Message', 'OpenCode'],
      ['opencode.chat.compactAndRetry', 'Compact Session and Retry Message', 'OpenCode'],
      ['opencode.pending.focusNext', 'Focus Next Pending Request', 'OpenCode'],
      ['opencode.pending.allowOnce', 'Allow Once', 'OpenCode'],
      ['opencode.pending.allowForSession', 'Allow for This Session', 'OpenCode'],
      ['opencode.pending.allowAndSave', 'Allow and Save for This Project', 'OpenCode'],
      ['opencode.pending.accept', 'Accept Held Change', 'OpenCode'],
      ['opencode.pending.reject', 'Reject Held Change', 'OpenCode'],
      ['opencode.pending.deny', 'Deny Permission Request', 'OpenCode'],
      ['opencode.pending.submitForm', 'Submit Answers', 'OpenCode'],
      ['opencode.pending.dismissForm', 'Dismiss Question', 'OpenCode'],
      ['opencode.session.setApprovalMode', 'Set Approval Mode', 'OpenCode'],
      ['opencode.session.setReviewMode', 'Set Review Mode', 'OpenCode'],
      ['opencode.session.selectModel', 'Select Model', 'OpenCode'],
      ['opencode.session.selectAgent', 'Select Agent', 'OpenCode'],
      ['opencode.session.cycleAgent', 'Switch to Next Agent', 'OpenCode'],
      ['opencode.chat.continueInterrupted', 'Continue Interrupted Session', 'OpenCode'],
      ['opencode.session.rename', 'Rename Session', 'OpenCode'],
      ['opencode.session.delete', 'Delete Session', 'OpenCode'],
      ['opencode.session.compact', 'Compact Session', 'OpenCode'],
      ['opencode.session.actions', 'Show Session Actions', 'OpenCode'],
      ['opencode.session.revert', 'Revert Session to Before a Message...', 'OpenCode'],
      ['opencode.session.undoRevert', 'Undo Revert', 'OpenCode'],
      ['opencode.approvals.show', 'Show Saved Approvals and Session Grants', 'OpenCode'],
      ['opencode.session.showSavedEditApprovals', 'Show Saved Edit Approvals', 'OpenCode'],
      ['opencode.session.removeSavedEditApprovals', 'Remove Saved Edit Approvals', 'OpenCode'],
      ['opencode.queue.edit', 'Edit Queued Message', 'OpenCode'],
      ['opencode.queue.remove', 'Remove Queued Message', 'OpenCode'],
      ['opencode.queue.removeAll', 'Remove All Queued Messages', 'OpenCode'],
      ['opencode.queue.sendNow', 'Send Queue Now', 'OpenCode'],
      ['opencode.queue.sendAll', 'Send Held Messages and Draft', 'OpenCode'],
      ['opencode.queue.removeHeldAndSend', 'Remove Held Messages and Send Draft', 'OpenCode'],
      ['opencode.sendSelection', 'Send Selection to OpenCode', 'OpenCode'],
      ['opencode.sendToOpenCode', 'Send to OpenCode', 'OpenCode'],
      ['opencode.fixWithOpenCode', 'Fix with OpenCode', 'OpenCode'],
      ['opencode.chat.addContext', 'Add Context to Message', 'OpenCode'],
      ['opencode.chat.removeContext', 'Remove Context Item', 'OpenCode'],
      ['opencode.chat.slashCommands', 'Insert Slash Command', 'OpenCode'],
      ['opencode.slashCommands.resetAllowed', 'Reset Allowed Slash Commands', 'OpenCode'],
      ['opencode.subagent.open', 'Open Subagent Chat', 'OpenCode'],
      ['opencode.session.openParent', 'Open Main Session of Subagent', 'OpenCode'],
      ['opencode.pending.openRequester', 'Open Chat of the Subagent that Asks', 'OpenCode'],
      ['opencode.review.openHeldDiff', 'Open Held Change in Diff Editor', 'OpenCode'],
      ['opencode.review.openSubagent', 'Open Chat of a Subagent of the Task', 'OpenCode'],
      ['opencode.subagent.openCall', 'Open Chat of the Subagent of a Call', 'OpenCode'],
      ['opencode.subagent.openChild', 'Open Chat of a Running Subagent', 'OpenCode'],
      ['opencode.subagents.show', 'Show Running Subagents', 'OpenCode'],
      ['opencode.instructions.edit', 'Edit Client Instructions...', 'OpenCode'],
      ['opencode.instructions.setEnabled', 'Turn Client Instruction Level On or Off', 'OpenCode'],
      ['opencode.instructions.reset', 'Reset Default Client Instructions', 'OpenCode'],
      [
        'opencode.instructions.compareDefault',
        'Compare Default Client Instructions with the Shipped Default',
        'OpenCode',
      ],
      [
        'opencode.instructions.dismissNewerDefault',
        'Dismiss the Notice of a Newer Default',
        'OpenCode',
      ],
      ['opencode.instructions.showCombined', 'Show Combined Client Instructions', 'OpenCode'],
      ['opencode.status.refresh', 'Refresh Status', 'OpenCode'],
      ['opencode.status.guide', 'Open User Guide: Status', 'OpenCode'],
      ['opencode.status.mcpLogin', 'Log In to MCP Server', 'OpenCode'],
      ['opencode.data.delete', 'Delete Data of This Workspace...', 'OpenCode'],
    ]);
  });

  it('keeps the command that opens a guide section out of the Command Palette, and offers the chat editor commands only in a chat editor', () => {
    const inChat = `activeWebviewPanelId == '${VIEW_TYPES.chat}'`;
    const inFile = 'editorIsOpen && resourceScheme == file';
    expect(pkg.contributes.menus.commandPalette).toEqual([
      { command: COMMANDS.guideOpen, when: 'false' },
      { command: COMMANDS.chatClose, when: inChat },
      { command: COMMANDS.chatCopyCode, when: inChat },
      { command: COMMANDS.chatToggleDiagramSource, when: inChat },
      { command: COMMANDS.chatToggleBlock, when: inChat },
      { command: COMMANDS.chatShowAll, when: inChat },
      { command: COMMANDS.reviewToggleWhole, when: inChat },
      { command: COMMANDS.chatRevealChange, when: inChat },
      { command: COMMANDS.reviewOpenDiff, when: inChat },
      { command: COMMANDS.reviewOpenAll, when: inChat },
      { command: COMMANDS.reviewAccept, when: inChat },
      { command: COMMANDS.reviewDiscard, when: inChat },
      { command: COMMANDS.reviewAcceptAll, when: inChat },
      { command: COMMANDS.reviewDiscardAll, when: inChat },
      { command: COMMANDS.reviewShowChanges, when: inChat },
      { command: COMMANDS.chatLoadOlder, when: inChat },
      { command: COMMANDS.chatJumpToLatest, when: inChat },
      { command: COMMANDS.chatToggleTodo, when: inChat },
      { command: COMMANDS.chatOpenFile, when: inChat },
      { command: COMMANDS.chatSend, when: inChat },
      { command: COMMANDS.chatCancel, when: inChat },
      { command: COMMANDS.chatFocusInput, when: inChat },
      { command: COMMANDS.chatRetry, when: inChat },
      { command: COMMANDS.chatCompactAndRetry, when: inChat },
      { command: COMMANDS.pendingFocusNext, when: inChat },
      { command: COMMANDS.pendingAllowOnce, when: inChat },
      { command: COMMANDS.pendingAllowForSession, when: inChat },
      { command: COMMANDS.pendingAllowAndSave, when: inChat },
      { command: COMMANDS.pendingDeny, when: inChat },
      { command: COMMANDS.pendingAccept, when: inChat },
      { command: COMMANDS.pendingReject, when: inChat },
      { command: COMMANDS.pendingSubmitForm, when: inChat },
      { command: COMMANDS.pendingDismissForm, when: inChat },
      { command: COMMANDS.sessionSetApprovalMode, when: inChat },
      { command: COMMANDS.sessionSetReviewMode, when: inChat },
      { command: COMMANDS.sessionShowSavedEditApprovals, when: inChat },
      { command: COMMANDS.sessionRemoveSavedEditApprovals, when: inChat },
      { command: COMMANDS.sessionSelectModel, when: inChat },
      { command: COMMANDS.sessionSelectAgent, when: inChat },
      { command: COMMANDS.sessionCycleAgent, when: inChat },
      { command: COMMANDS.chatContinueInterrupted, when: inChat },
      { command: COMMANDS.queueEdit, when: inChat },
      { command: COMMANDS.queueRemove, when: inChat },
      { command: COMMANDS.queueRemoveAll, when: inChat },
      { command: COMMANDS.queueSendNow, when: inChat },
      { command: COMMANDS.queueSendAll, when: inChat },
      { command: COMMANDS.queueRemoveHeldAndSend, when: inChat },
      { command: COMMANDS.sessionActions, when: inChat },
      { command: COMMANDS.sessionRevert, when: inChat },
      { command: COMMANDS.sessionUndoRevert, when: inChat },
      // Send to OpenCode (#168): in a text editor of a file; the chips' commands in a chat editor.
      { command: COMMANDS.sendSelection, when: inFile },
      { command: COMMANDS.sendToOpenCode, when: inFile },
      { command: COMMANDS.fixWithOpenCode, when: inFile },
      { command: COMMANDS.chatAddContext, when: inChat },
      { command: COMMANDS.chatRemoveContext, when: inChat },
      { command: COMMANDS.chatSlashCommands, when: inChat },
      // A subagent's chat editor (#299): the parent link; Open takes a session and a child ID, so no Palette entry.
      { command: COMMANDS.subagentOpen, when: 'false' },
      { command: COMMANDS.sessionOpenParent, when: inChat },
      // The link of a subagent's card (#304): it takes the card's ID from the chat editor, so no Palette entry.
      { command: COMMANDS.pendingOpenRequester, when: 'false' },
      // A subagent's line of a task result (#303): it takes a task and a child ID, so no Palette entry.
      { command: COMMANDS.reviewOpenSubagent, when: 'false' },
      // Open diff of a held file (issue 358) names its request and file, so no Palette entry.
      { command: COMMANDS.reviewOpenHeldDiff, when: 'false' },
      { command: COMMANDS.subagentOpenCall, when: 'false' },
      // A row of the running subagents' list (issue 301) names its child; the Quick Pick of them is for a chat editor.
      { command: COMMANDS.subagentOpenChild, when: 'false' },
      { command: COMMANDS.subagentsShow, when: inChat },
      // The client instructions (#393): Turn on or off names a level and a state, Compare and Dismiss are
      // the CodeLens of the default's editor, so no Palette entry; Edit and Reset are in it.
      { command: COMMANDS.instructionsSetEnabled, when: 'false' },
      { command: COMMANDS.instructionsCompareDefault, when: 'false' },
      { command: COMMANDS.instructionsDismissNewerDefault, when: 'false' },
      { command: COMMANDS.statusMcpLogin, when: 'false' },
    ]);
  });

  // SPEC-SES-06 AC-1
  it('every command the spec names is a contributed command of the category "OpenCode", so the Palette lists it and the Keyboard Shortcuts editor can bind it', () => {
    const spec = readFileSync(
      new URL('../../docs/specs/sessions-statusbar.md', import.meta.url),
      'utf8',
    );
    const list = spec.split('\n').find((line) => line.startsWith('- Initial command set'));
    expect(list).toBeDefined();
    // The IDs run up to the last one, `chat.close`; what follows is prose that names `guide.open` again.
    const named = (list ?? '').slice(
      0,
      (list ?? '').indexOf('`chat.close`') + '`chat.close`'.length,
    );
    const ids = [...named.matchAll(/`([A-Za-z]+(?:\.[A-Za-z]+)?)`/g)].map(
      (match) => match[1] ?? '',
    );
    // 0 would mean the list was not found; n is the whole list (57 when written).
    expect(ids.length).toBeGreaterThan(50);
    expect(new Set(ids).size).toBe(ids.length);
    const contributed = new Map(pkg.contributes.commands.map((one) => [one.command, one]));
    const missing = ids.filter((id) => !contributed.has(`opencode.${id}`));
    expect(missing, 'named in the spec, not contributed').toEqual([]);
    for (const id of ids) {
      expect(contributed.get(`opencode.${id}`)?.category, id).toBe('OpenCode');
    }
    // What the Palette hides altogether is `guide.open` among them, and the spec says so.
    const hidden = new Set(
      (pkg.contributes.menus.commandPalette ?? [])
        .filter((entry) => entry.when === 'false')
        .map((entry) => entry.command),
    );
    expect(ids.filter((id) => hidden.has(`opencode.${id}`))).toEqual(['guide.open']);
    expect(list).toContain('not `guide.open`');
  });

  it('offers Send to OpenCode in the editor, Explorer and editor tab context menus, for files on disk only (SPEC-CHAT-19)', () => {
    const { menus } = pkg.contributes;
    expect(menus['editor/context']).toEqual([
      {
        command: COMMANDS.sendSelection,
        when: 'editorHasSelection && resourceScheme == file',
        group: 'opencode@1',
      },
      {
        command: COMMANDS.sendToOpenCode,
        when: '!editorHasSelection && resourceScheme == file',
        group: 'opencode@1',
      },
    ]);
    for (const menu of ['explorer/context', 'editor/title/context'] as const) {
      expect(menus[menu], menu).toEqual([
        { command: COMMANDS.sendToOpenCode, when: 'resourceScheme == file', group: 'opencode@1' },
      ]);
    }
  });

  it('offers Continue as an inline action of an interrupted row of the Sessions view only (SPEC-INST-07), and Open and Rename in the menu of every row, Compact and Delete in that of a main session only (SPEC-SES-02, decision 8 of v0.6.0)', () => {
    const any = `view == ${VIEWS.sessions} && viewItem =~ /^session\\./`;
    const root = `view == ${VIEWS.sessions} && viewItem =~ /^session\\.root/`;
    expect(
      pkg.contributes.menus['view/item/context']?.filter((entry) =>
        (entry.when ?? '').includes(VIEWS.sessions),
      ),
    ).toEqual([
      {
        command: COMMANDS.chatContinueInterrupted,
        when: `view == ${VIEWS.sessions} && viewItem == session.root.interrupted`,
        group: 'inline',
      },
      { command: COMMANDS.sessionOpen, when: any, group: '0_open@1' },
      { command: COMMANDS.sessionRename, when: any, group: '1_modification@1' },
      { command: COMMANDS.sessionCompact, when: root, group: '1_modification@2' },
      { command: COMMANDS.sessionDelete, when: root, group: '1_modification@3' },
    ]);
    const continueCommand = commands.find((c) => c.command === COMMANDS.chatContinueInterrupted);
    expect(continueCommand?.icon).toBe('$(debug-continue)');
  });

  it('binds Enter to Send and Escape to Stop in the input box of a chat editor, Ctrl/Cmd+Alt+P to the next pending card and Ctrl/Cmd+. to the next agent in a chat editor, rebindable (SPEC-SES-06, SPEC-CFG-07)', () => {
    const inChat = `activeWebviewPanelId == '${VIEW_TYPES.chat}'`;
    const when = `${inChat} && ${CONTEXT.chatInputFocused}`;
    // The page has the focus, not a field or a list of it (its own key: `activeWebviewPanelId` stays
    // the chat editor's while the focus is in the Side Bar or the Panel, issue 202).
    const outsideInput = `${inChat} && ${CONTEXT.chatPageFocused} && !${CONTEXT.chatInputFocused} && !inputFocus && !listFocus`;
    expect(pkg.contributes.keybindings).toEqual([
      { command: COMMANDS.chatSend, key: 'enter', when },
      { command: COMMANDS.chatCancel, key: 'escape', when },
      { command: COMMANDS.pendingFocusNext, key: 'ctrl+alt+p', mac: 'cmd+alt+p', when: inChat },
      { command: COMMANDS.sessionCycleAgent, key: 'ctrl+.', mac: 'cmd+.', when: inChat },
      // SPEC-SES-02 (issue 202): F2 and Delete in a chat editor act on its session when the focus is
      // in the page but not in a field or a list of it (there Delete deletes a character). Not while
      // a list or an input box of VS Code has the focus; the Sessions view's keys below come later
      // and win.
      { command: COMMANDS.sessionRename, key: 'f2', when: outsideInput },
      { command: COMMANDS.sessionDelete, key: 'delete', mac: 'cmd+backspace', when: outsideInput },
      // SPEC-SES-02: F2 and Delete in the Sessions view act on the selected row.
      {
        command: COMMANDS.sessionRename,
        key: 'f2',
        when: `focusedView == ${VIEWS.sessions} && listFocus && !inputFocus`,
        args: { selected: true },
      },
      {
        command: COMMANDS.sessionDelete,
        key: 'delete',
        mac: 'cmd+backspace',
        when: `focusedView == ${VIEWS.sessions} && listFocus && !inputFocus`,
        args: { selected: true },
      },
      // SPEC-SES-01: Enter opens the selected row with the focus in the input box (a click keeps it in the list).
      {
        command: COMMANDS.sessionOpen,
        key: 'enter',
        when: `focusedView == ${VIEWS.sessions} && listFocus && !inputFocus`,
        args: { selected: true, focus: true },
      },
      // SPEC-CHAT-19: Send Selection to OpenCode in a text editor of a file.
      {
        command: COMMANDS.sendSelection,
        key: 'ctrl+alt+o',
        mac: 'cmd+alt+o',
        when: 'editorTextFocus && resourceScheme == file',
      },
    ]);
  });

  it('declares exactly the commands of ids.ts, each once', () => {
    const declared = commands.map((c) => c.command);
    expect(new Set(declared).size).toBe(declared.length);
    expect([...declared].sort()).toEqual(Object.values(COMMANDS).sort());
  });

  it('uses no command or setting ID in src/ outside ids.ts', () => {
    const dir = join(import.meta.dirname, '..', '..', 'src');
    const files = (function list(path: string): string[] {
      return readdirSync(path).flatMap((name) => {
        const full = join(path, name);
        return statSync(full).isDirectory() ? list(full) : name.endsWith('.ts') ? [full] : [];
      });
    })(dir).filter((file) => !file.endsWith('/ids.ts'));
    expect(files.some((file) => file.endsWith('extension.ts'))).toBe(true);
    for (const file of files) {
      // Code only: comments may name IDs. File names (`opencode.db`, `opencode.json`) are no IDs.
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/['"`]opencode\.(?!(?:db|exe|cmd|json|jsonc)['"`])/);
    }
  });
});

describe('Sessions view (SPEC-SES-01)', () => {
  const { contributes } = pkg;
  const nlsDe = JSON.parse(
    readFileSync(new URL('../../package.nls.de.json', import.meta.url), 'utf8'),
  ) as Record<string, string>;
  const declared = contributes.commands.map((c) => c.command);
  /** Commands of VS Code itself that the welcome content may run. */
  const BUILTIN = ['workbench.trust.manage', 'workbench.action.openSettings'];
  const links = (text: string | undefined) =>
    [...(text ?? '').matchAll(/\]\(command:([^?)]+)(?:\?([^)]*))?\)/g)].map((m) => [m[1], m[2]]);

  it('has the Activity Bar container `opencode` with a monochrome icon that is in the .vsix', () => {
    expect(contributes.viewsContainers.activitybar).toEqual([
      { id: VIEWS.container, title: 'OpenCode', icon: 'media/opencode.svg' },
    ]);
    const svg = readFileSync(new URL('../../media/opencode.svg', import.meta.url), 'utf8');
    expect(svg).toContain('currentColor');
    // One colour, no embedded images, scripts or outside references.
    expect(svg).not.toMatch(/<image|<script|href=|#[0-9a-f]{3,6}\b|rgb\(/i);
    // The letters "OC" are drawn as shapes: no text, no font to depend on.
    expect(svg).not.toMatch(/<text|font/i);
    expect(svg).toMatch(/viewBox="0 0 24 24"/);
  });

  it('has an extension icon: a 128x128 PNG that is in the .vsix, drawn from media/icon.svg', () => {
    expect(pkg.icon).toBe('media/icon.png');
    const png = readFileSync(new URL('../../media/icon.png', import.meta.url));
    // PNG signature, then the IHDR chunk: width and height as 32-bit big-endian numbers.
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.readUInt32BE(16)).toBe(128);
    expect(png.readUInt32BE(20)).toBe(128);
    const source = readFileSync(new URL('../../media/icon.svg', import.meta.url), 'utf8');
    expect(source).toMatch(/viewBox="0 0 24 24"/);
    // Shapes only, no text and no outside references; the source stays out of the .vsix.
    expect(source).not.toMatch(/<text|<image|<script|href=|font/i);
    const ignore = readFileSync(new URL('../../.vscodeignore', import.meta.url), 'utf8');
    expect(ignore).toContain('!media/icon.png');
    expect(ignore).not.toContain('icon.svg');
  });

  it('contributes the product icon `opencode-icon` of the Status Bar item from a woff that is in the .vsix', () => {
    // `contributes.icons` exists since VS Code 1.54.
    const [major, minor] = minimumVersion(pkg.engines.vscode).split('.').map(Number);
    expect(major === 1 && (minor ?? 0) >= 54).toBe(true);
    expect(pkg.contributes.icons).toEqual({
      'opencode-icon': {
        description: 'OpenCode',
        default: { fontPath: './media/opencode.woff', fontCharacter: '\\E001' },
      },
    });
    // The font file: a WOFF (signature "wOFF"), packaged; its glyph source is not.
    const woff = readFileSync(new URL('../../media/opencode.woff', import.meta.url));
    expect(woff.subarray(0, 4).toString('latin1')).toBe('wOFF');
    const ignore = readFileSync(new URL('../../.vscodeignore', import.meta.url), 'utf8');
    expect(ignore).toContain('!media/opencode.woff');
    expect(ignore).not.toContain('glyphs');
    // The item uses it by that ID, in every state.
    expect(ICON).toBe('$(opencode-icon)');
    // The glyph is a filled outline (a font glyph cannot be a stroke), no text or reference.
    const glyph = readFileSync(
      new URL('../../media/glyphs/opencode-icon.svg', import.meta.url),
      'utf8',
    );
    expect(glyph).not.toMatch(/<text|<image|<script|href=|font|stroke/i);
  });

  it('has the views `opencode.sessions` "Sessions" and `opencode.status` "Status" in the container, Status below Sessions and collapsed (SPEC-CFG-08)', () => {
    expect(Object.keys(contributes.views)).toEqual([VIEWS.container]);
    expect(contributes.views[VIEWS.container]?.map((v) => [v.id, english(v.name)])).toEqual([
      [VIEWS.sessions, 'Sessions'],
      [VIEWS.status, 'Status'],
    ]);
    expect(nlsDe['view.sessions.name']).toBe('Sitzungen');
    expect(nlsDe['view.status.name']).toBe('Status');
    const [sessions, status] = contributes.views[VIEWS.container] ?? [];
    expect(sessions).not.toHaveProperty('visibility');
    expect(status).toHaveProperty('visibility', 'collapsed');
  });

  it('puts Refresh and "Open User Guide: Status" in the title bar of the Status view; the only item of its rows with a menu is Log In to MCP Server (SPEC-CFG-08, Q7(a))', () => {
    const forStatus = contributes.menus['view/title']?.filter((entry) =>
      (entry.when ?? '').includes(VIEWS.status),
    );
    expect(forStatus).toEqual([
      {
        command: COMMANDS.statusRefresh,
        when: `view == ${VIEWS.status}`,
        group: 'navigation@1',
      },
      { command: COMMANDS.statusGuide, when: `view == ${VIEWS.status}`, group: 'navigation@2' },
    ]);
    for (const [command, icon] of [
      [COMMANDS.statusRefresh, '$(refresh)'],
      [COMMANDS.statusGuide, '$(question)'],
    ] as const) {
      expect(contributes.commands.find((c) => c.command === command)?.icon).toBe(icon);
    }
    expect(nlsDe['command.status.refresh.title']).toBe('Status aktualisieren');
    expect(nlsDe['command.status.guide.title']).toBe('Benutzerhandbuch öffnen: Status');
    // The only action of the rows: Log In to MCP Server, inline and in the context menu, for a
    // server that needs a login, and not in the Command Palette (it needs the row).
    const onRows = contributes.menus['view/item/context']?.filter((entry) =>
      (entry.when ?? '').includes(VIEWS.status),
    );
    const when = `view == ${VIEWS.status} && viewItem == status.mcp.needsLogin`;
    expect(onRows).toEqual([
      { command: COMMANDS.statusMcpLogin, when, group: 'inline' },
      { command: COMMANDS.statusMcpLogin, when, group: '0_login@1' },
    ]);
    expect(contributes.commands.find((c) => c.command === COMMANDS.statusMcpLogin)?.icon).toBe(
      '$(sign-in)',
    );
    expect(pkg.contributes.menus.commandPalette).toContainEqual({
      command: COMMANDS.statusMcpLogin,
      when: 'false',
    });
    expect(nls['command.status.mcpLogin.title']).toBe('Log In to MCP Server');
    expect(nlsDe['command.status.mcpLogin.title']).toBe('Beim MCP-Server anmelden');
  });

  it('puts `+` (New Session) in the title bar of the view, and Client Instructions in its `...` menu (#393)', () => {
    expect(
      contributes.menus['view/title']?.filter((entry) =>
        (entry.when ?? '').includes(VIEWS.sessions),
      ),
    ).toEqual([
      { command: COMMANDS.sessionNew, when: `view == ${VIEWS.sessions}`, group: 'navigation' },
      {
        command: COMMANDS.instructionsEdit,
        when: `view == ${VIEWS.sessions}`,
        group: 'instructions@1',
      },
      {
        command: COMMANDS.instructionsShowCombined,
        when: `view == ${VIEWS.sessions}`,
        group: 'instructions@2',
      },
    ]);
    const command = contributes.commands.find((c) => c.command === COMMANDS.sessionNew);
    expect(command?.icon).toBe('$(add)');
  });

  it('has welcome content for every state that shows it, and no other', () => {
    const states = contributes.viewsWelcome.map((entry) => {
      expect(entry.view).toBe(VIEWS.sessions);
      const match = new RegExp(
        `^${CONTEXT.sessionsWelcome.replace(/\./g, '\\.')} == '(\\w+)'$`,
      ).exec(entry.when);
      expect(match, entry.when).not.toBeNull();
      return match?.[1];
    });
    expect([...states].sort()).toEqual(WELCOME_STATES.filter((state) => state !== 'none').sort());
  });

  it('gives every welcome text in English and German, with the same buttons, all running known commands', () => {
    for (const entry of contributes.viewsWelcome) {
      const key = /^%(.+)%$/.exec(entry.contents)?.[1] ?? '';
      expect(nls[key], key).toBeTruthy();
      expect(nlsDe[key], key).toBeTruthy();
      expect(links(nlsDe[key])).toEqual(links(nls[key]));
      for (const [command] of links(nls[key])) {
        expect([...declared, ...BUILTIN], `${key}: ${command ?? ''}`).toContain(command);
      }
    }
  });

  it('offers the three fix actions, Retry, Manage Workspace Trust and Start a session where the specs say so', () => {
    const buttons = (key: string) => links(nls[key]).map(([command]) => command);
    expect(buttons('viewsWelcome.untrusted')).toEqual(['workbench.trust.manage']);
    for (const key of ['viewsWelcome.notFound', 'viewsWelcome.tooOld', 'viewsWelcome.unusable']) {
      expect(buttons(key)).toEqual([
        COMMANDS.guideOpen,
        'workbench.action.openSettings',
        COMMANDS.retry,
      ]);
    }
    expect(buttons('viewsWelcome.disconnected')).toEqual([COMMANDS.retry, COMMANDS.showLog]);
    expect(buttons('viewsWelcome.noProvider')).toEqual([COMMANDS.guideOpen, COMMANDS.login]);
    expect(buttons('viewsWelcome.empty')).toEqual([COMMANDS.sessionNew]);
  });
});

describe('settings', () => {
  const { configuration } = pkg.contributes;

  it('declares exactly the settings of ids.ts', () => {
    expect(Object.keys(configuration.properties).sort()).toEqual(Object.values(SETTINGS).sort());
    expect(configuration.title).toBe('OpenCode');
  });

  it('opencode.binaryPath: a machine setting, empty by default, stating where sessions are visible (SPEC-INST-11)', () => {
    const setting = configuration.properties['opencode.binaryPath'];
    expect(setting).toMatchObject({ type: 'string', default: '', scope: 'machine' });
    expect(english(setting?.markdownDescription)).toContain(
      'The extension starts its own OpenCode server per window with its own session database. Sessions created here are not visible in an OpenCode TUI started separately; a TUI sees them only when it connects to this server.',
    );
  });

  // SPEC-INST-11 AC-1
  it('opencode.binaryPath is the first setting of the Settings page, and its text needs no expanding', () => {
    // VS Code lists the settings of one category in the order they are declared, unless one has an
    // `order`; none has, so the first key is the first setting, under the title "OpenCode" the
    // filter matches. A `markdownDescription` is shown whole under the setting: no enum, no tag
    // and no deprecation hides or folds it.
    const keys = Object.keys(configuration.properties);
    expect(keys[0]).toBe('opencode.binaryPath');
    const raw = configuration.properties as unknown as Record<string, Record<string, unknown>>;
    for (const [key, setting] of Object.entries(raw)) {
      expect(setting.order, `${key} has an order`).toBeUndefined();
    }
    const setting = raw['opencode.binaryPath'] ?? {};
    for (const hiding of ['tags', 'deprecationMessage', 'markdownDeprecationMessage', 'enum']) {
      expect(setting[hiding], hiding).toBeUndefined();
    }
    expect(setting.description).toBeUndefined();
    // The text of the guide's section reaches the user in both languages of the Settings page.
    const german = JSON.parse(
      readFileSync(new URL('../../package.nls.de.json', import.meta.url), 'utf8'),
    ) as Record<string, string>;
    expect(german['config.binaryPath.markdownDescription']).toContain(
      'Hier erstellte Sitzungen sind in einer separat gestarteten OpenCode-TUI nicht sichtbar',
    );
  });

  it('opencode.reviewMode.default: "perChange", "perTask" (the default) or "none", the strictest first, with a text in English and German each (SPEC-CHG-11, FR-CHG-17.1)', () => {
    const setting = configuration.properties['opencode.reviewMode.default'];
    expect(setting).toMatchObject({
      type: 'string',
      default: 'perTask',
      enum: ['perChange', 'perTask', 'none'],
    });
    expect(setting?.scope).toBeUndefined();
    expect(setting?.enumDescriptions).toHaveLength(3);
    expect(setting?.enumItemLabels).toHaveLength(3);
    expect(english(setting?.markdownDescription)).toContain('review mode of new sessions');
    expect(english(setting?.enumItemLabels?.[0])).toBe('Per change');
    expect(english(setting?.enumItemLabels?.[1])).toBe('Per task');
    expect(english(setting?.enumItemLabels?.[2])).toBe('No review');
    expect(english(setting?.enumDescriptions?.[0])).toBe(
      'Every change waits for your review before it is written.',
    );
    const german = JSON.parse(
      readFileSync(new URL('../../package.nls.de.json', import.meta.url), 'utf8'),
    ) as Record<string, string>;
    expect(german['config.reviewMode.default.perChange.label']).toBe('Pro Änderung');
    expect(german['config.reviewMode.default.perTask.label']).toBe('Pro Aufgabe');
    expect(german['config.reviewMode.default.none.label']).toBe('Keine');
    expect(german['config.reviewMode.default.markdownDescription']).toContain('Sitzungen');
  });

  it('opencode.diff.maxTextSizeKB: a whole number from 1 to 10,240, 512 by default, as the review manager reads it (FR-CHG-18)', () => {
    const setting = configuration.properties['opencode.diff.maxTextSizeKB'];
    expect(setting).toMatchObject({
      type: 'integer',
      default: DEFAULT_MAX_TEXT_SIZE_KB,
      minimum: MIN_MAX_TEXT_SIZE_KB,
      maximum: MAX_MAX_TEXT_SIZE_KB,
    });
    expect(DEFAULT_MAX_TEXT_SIZE_KB).toBe(512);
    expect(english(setting?.markdownDescription)).toContain('1 to 10,240');
  });
});

describe('CI', () => {
  it('names the smoke job after the minimum VS Code version in engines.vscode', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    );
    expect(workflow).toContain(`label: ${minimumVersion(pkg.engines.vscode)}\n`);
  });

  // Required checks: their names must not change, and they must report on every pull request.
  it('runs Lifecycle (windows), Lifecycle (linux) and Lifecycle (macos) on pinned runners, without path filters (issues #85, #127)', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    );
    expect(workflow).toContain('    name: Lifecycle (${{ matrix.label }})\n');
    expect(workflow).toContain('          - label: windows\n            runner: windows-2025\n');
    expect(workflow).toContain('          - label: linux\n            runner: ubuntu-26.04\n');
    expect(workflow).toContain('          - label: macos\n            runner: macos-26\n');
    expect(workflow).not.toMatch(/-latest\b/);
    expect(workflow).not.toMatch(/^\s+paths(-ignore)?:/m);
  });
});
