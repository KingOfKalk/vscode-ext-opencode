// SPEC-CHAT-01, -11, -17, SPEC-INST-09, SPEC-API-10, SPEC-SES-02 AC-1, FR-UI-01: the chat editor
// controller with the stand-in `vscode` and a real session store.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { CommandState } from '../../src/api/commands';
import type { ConnectionStatus } from '../../src/api/connection';
import { OpenCodeError } from '../../src/api/errors';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import type { PickerState } from '../../src/api/pickers';
import type { EditOutcome } from '../../src/chat/actions';
import {
  type ChatActions,
  ChatEditors,
  MAX_DIFF_QUERIES_RUNNING,
  MAX_DIFF_QUERIES_WAITING,
  MAX_PENDING_BATCHES,
  PATCH_INTERVAL_MS,
} from '../../src/chat/editors';
import { contentSecurityPolicy } from '../../src/chat/html';
import type { ContextRecheck } from '../../src/chat/contextCommands';
import type { MentionTarget } from '../../src/chat/mentions';
import { type CommandRun, commandConfirmer, type Confirmation } from '../../src/chat/slashCommands';
import {
  type AddContextMessage,
  type ContextItem,
  type DiffMessage,
  type DiffView,
  type HostMessage,
  type InitMessage,
  MAX_CONTEXT_ITEMS,
  MAX_PROMPT_LENGTH,
  type MentionResultsMessage,
  type ModelsMessage,
  type PatchMessage,
  type PathsMessage,
  PROTOCOL,
  SHOWN_CHANGES,
  type ResultMessage,
  type SessionChangesMessage,
  type ViewChange,
  type ViewSavedEdits,
  type ViewTool,
  type ViewTaskResult,
  type ViewTurnChanges,
} from '../../src/chat/protocol';
import { COMMANDS } from '../../src/ids';
import { MAX_PATH_LENGTH } from '../../src/chat/paths';
import { PermissionBroker } from '../../src/permissions/broker';
import { FormBroker } from '../../src/permissions/forms';
import type { RevertControl } from '../../src/review/revertCommands';
import { SessionOpeners } from '../../src/sessions/actions';
import { MAX_TITLE_LENGTH, SessionManager } from '../../src/sessions/manage';
import { SessionStore } from '../../src/store/store';
import {
  commands as vscodeCommands,
  type FakeWebviewPanel,
  mock,
  Range,
  Uri,
  ViewColumn,
} from './vscode-mock';
import { format } from './l10n-format';

const EXT = '/ext';

class FakeConnection {
  status: ConnectionStatus = { state: 'connected' };
  loadHistory = vi.fn<(sessionID: string) => Promise<void>>(() => Promise.resolve());
  loadOlder = vi.fn<(sessionID: string) => Promise<void>>(() => Promise.resolve());
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  onDidChangeState(listener: (status: ConnectionStatus) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  set(status: ConnectionStatus): void {
    this.status = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1000 + counter, data, raw: {} };
};

const session = (id: string, title = `Session ${id}`) => ({
  id,
  title,
  location: { directory: '/work' },
  time: { created: 1, updated: 2 },
});

describe('ChatEditors', () => {
  let store: SessionStore;
  let connection: FakeConnection;
  let openers: SessionOpeners;
  let start: ReturnType<typeof vi.fn<() => void>>;
  let debug: ReturnType<typeof vi.fn<(message: string) => void>>;
  let editors: ChatEditors;

  const snapshot = (...sessions: ReturnType<typeof session>[]) =>
    store.applySnapshot({
      sessions,
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  const posted = (panel: FakeWebviewPanel) => panel.webview.posted as HostMessage[];
  const last = (panel: FakeWebviewPanel) => posted(panel).at(-1);
  const inits = (panel: FakeWebviewPanel) =>
    posted(panel).filter((message): message is InitMessage => message.type === 'init');
  const results = (panel: FakeWebviewPanel) =>
    posted(panel).filter((message): message is ResultMessage => message.type === 'result');
  const patches = (panel: FakeWebviewPanel) =>
    posted(panel).filter((message): message is PatchMessage => message.type === 'patch');
  const panel = (index = 0): FakeWebviewPanel => {
    const found = mock.panels[index];
    if (!found) throw new Error(`no panel ${String(index)}`);
    return found;
  };
  /** Lets the promise of a handled message settle. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    mock.reset();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    connection = new FakeConnection();
    openers = new SessionOpeners();
    start = vi.fn<() => void>();
    debug = vi.fn<(message: string) => void>();
    editors = new ChatEditors({
      extensionUri: new Uri(EXT) as never,
      store,
      connection,
      logger: { debug, info: () => undefined, warn: () => undefined },
      openers,
      start,
    });
    snapshot(session('ses_a', 'Fix the build'), session('ses_b'));
  });

  afterEach(() => {
    editors.dispose();
    vi.useRealTimers();
  });

  describe('panel lifecycle (SPEC-CHAT-01)', () => {
    it('opens a session through the opener seam in a webview panel of type opencode.chat', async () => {
      expect(openers.available).toBe(true);
      await openers.open('ses_a');
      expect(mock.panels).toHaveLength(1);
      expect(panel().viewType).toBe('opencode.chat');
      expect(panel().title).toBe('Fix the build');
      expect(panel().showOptions).toEqual({ viewColumn: -1, preserveFocus: false });
      expect(connection.loadHistory).toHaveBeenCalledWith('ses_a');
      expect(store.openSessions()).toEqual(['ses_a']);
    });

    it('AC-1: opening an open session again reveals its tab, no second one', async () => {
      await openers.open('ses_a');
      await openers.open('ses_a');
      expect(mock.panels).toHaveLength(1);
      expect(panel().revealed).toEqual([[undefined, false]]);
    });

    it('AC-2: any number of sessions are open at once, each in its own panel', async () => {
      await openers.open('ses_a');
      await openers.open('ses_b');
      expect(mock.panels.map((p) => p.title)).toEqual(['Fix the build', 'Session ses_b']);
      expect(editors.sessionIDs).toEqual(['ses_a', 'ses_b']);
      expect(store.openSessions().sort()).toEqual(['ses_a', 'ses_b']);
    });

    it('cuts the tab title at 40 characters and follows a rename', async () => {
      await openers.open('ses_a');
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'z'.repeat(50) }));
      expect(panel().title).toBe(`${'z'.repeat(39)}…`);
    });

    it('shows the icon of the display status in the tab, the OpenCode icon before the session is known', async () => {
      await openers.open('ses_a');
      expect(panel().iconPath).toEqual({
        light: new Uri(`${EXT}/dist/icons/circle-light.svg`),
        dark: new Uri(`${EXT}/dist/icons/circle-dark.svg`),
      });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      expect(panel().iconPath).toMatchObject({ dark: new Uri(`${EXT}/dist/icons/sync-dark.svg`) });
      await openers.open('ses_new');
      expect(panel(1).title).toBe('Untitled session');
      expect(panel(1).iconPath).toMatchObject({
        light: new Uri(`${EXT}/dist/icons/opencode-light.svg`),
      });
    });

    it('is not kept while hidden: a fresh init when the webview loads again', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())).toHaveLength(1);
      panel().setState({ visible: false, active: false });
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'While hidden' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel())).toHaveLength(0);
      panel().setState({ visible: true, active: true });
      panel().receive({ type: 'ready' });
      await settle();
      expect(inits(panel())).toHaveLength(2);
      expect(inits(panel())[1]?.session.title).toBe('While hidden');
    });

    it('says "This session was deleted." when the session goes, and Close closes it', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await settle();
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.session?.presence).toBe('deleted');
      expect(panel().iconPath).toMatchObject({
        dark: new Uri(`${EXT}/dist/icons/opencode-dark.svg`),
      });
      panel().receive({ type: 'command', command: COMMANDS.chatClose, sessionID: 'ses_a' });
      await settle();
      expect(mock.executed).toContainEqual([COMMANDS.chatClose, 'ses_a']);
      await mock.commands.get(COMMANDS.chatClose)?.('ses_a');
      expect(panel().disposed).toBe(true);
      expect(editors.sessionIDs).toEqual([]);
    });

    it('treats a session missing from a full snapshot, or unknown to OpenCode, as deleted', async () => {
      await openers.open('ses_b');
      panel().receive({ type: 'ready' });
      snapshot(session('ses_a'));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.session?.presence).toBe('deleted');

      connection.loadHistory.mockRejectedValueOnce(new OpenCodeError(404, 'NotFound', 'gone', {}));
      await openers.open('ses_gone');
      await settle();
      panel(1).receive({ type: 'ready' });
      expect(inits(panel(1))[0]?.session.presence).toBe('deleted');
    });

    it('waits for a new session to arrive instead of calling it deleted', async () => {
      await openers.open('ses_new');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session.presence).toBe('loading');
      store.applyEvent(ev('session.created', { sessionID: 'ses_new', title: 'New' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.session).toMatchObject({ presence: 'known', title: 'New' });
    });

    it('SPEC-SES-02: closeSessions closes the chat editors of the sessions named, and only those', async () => {
      await openers.open('ses_a');
      await openers.open('ses_b');
      editors.closeSessions([]);
      expect(panel(0).disposed).toBe(false);
      expect(panel(1).disposed).toBe(false);
      // 1, and one without a chat editor.
      editors.closeSessions(['ses_a', 'ses_without_editor']);
      expect(panel(0).disposed).toBe(true);
      expect(panel(1).disposed).toBe(false);
      expect(editors.sessionIDs).toEqual(['ses_b']);
      editors.closeSessions(['ses_a', 'ses_b']);
      expect(panel(1).disposed).toBe(true);
      expect(editors.sessionIDs).toEqual([]);
    });

    it('SPEC-SES-02: the `...` button runs the session actions command with the session ID', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({
        type: 'command',
        command: COMMANDS.sessionActions,
        sessionID: 'ses_a',
      });
      await settle();
      expect(mock.executed).toContainEqual([COMMANDS.sessionActions, 'ses_a']);
    });

    it('Close from the Command Palette closes the active chat editor', async () => {
      await openers.open('ses_a');
      await openers.open('ses_b');
      panel(0).active = false;
      await mock.commands.get(COMMANDS.chatClose)?.();
      expect(panel(1).disposed).toBe(true);
      expect(panel(0).disposed).toBe(false);
    });

    it('marks the session of the active chat editor as seen ("done" ends, SPEC-API-06 AC-2)', async () => {
      await openers.open('ses_a');
      panel().setState({ active: false });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(ev('session.execution.succeeded', { sessionID: 'ses_a' }));
      expect(store.displayStatus('ses_a')).toBe('done');
      panel().setState({ active: true });
      expect(store.displayStatus('ses_a')).toBe('idle');
    });

    it('adds chips to the chat editor of a session: after its init, or at once; false when it is not open (SPEC-CHAT-09)', async () => {
      const chip = { kind: 'file' as const, uri: 'file:///work/a.ts', label: 'a.ts' };
      expect(editors.addContext('ses_a', [chip])).toBe(false);
      await openers.open('ses_a');
      expect(editors.addContext('ses_a', [chip], 'Fix: x')).toBe(true);
      expect(posted(panel())).toEqual([]);
      panel().receive({ type: 'ready' });
      const added = {
        type: 'addContext',
        protocol: PROTOCOL,
        items: [chip],
        text: 'Fix: x',
        seq: expect.any(Number) as number,
      };
      expect(posted(panel())).toContainEqual(added);
      const types = posted(panel()).map((message) => message.type);
      expect(types.indexOf('addContext')).toBeGreaterThan(types.indexOf('init'));
      // Ready: at once, the chat editor in front with the focus in its input box.
      expect(editors.addContext('ses_a', [])).toBe(true);
      expect(posted(panel()).slice(-2)).toEqual([
        { type: 'addContext', protocol: PROTOCOL, items: [], seq: expect.any(Number) as number },
        { type: 'focusInput', protocol: PROTOCOL },
      ]);
      expect(panel().revealed.length).toBeGreaterThan(0);
    });

    it('names the most recently active chat editor that is still open (SPEC-CHAT-09 AC-1)', async () => {
      expect(editors.recentSessionID).toBeUndefined();
      await openers.open('ses_a');
      expect(editors.recentSessionID).toBe('ses_a');
      await openers.open('ses_b');
      panel(0).setState({ active: false });
      panel(1).setState({ active: true });
      expect(editors.recentSessionID).toBe('ses_b');
      // Another kind of editor becomes active: the last chat editor stays the most recent.
      panel(1).setState({ active: false });
      expect(editors.recentSessionID).toBe('ses_b');
      panel(0).setState({ active: true });
      expect(editors.recentSessionID).toBe('ses_a');
      panel(0).dispose();
      expect(editors.recentSessionID).toBe('ses_b');
      panel(1).dispose();
      expect(editors.recentSessionID).toBeUndefined();
    });

    it('reports the session of the active chat editor, once per change (the Sessions view follows it, SPEC-SES-01)', async () => {
      const changes: (string | undefined)[] = [];
      editors.onDidChangeActiveSession((id) => changes.push(id));
      expect(editors.activeSessionID).toBeUndefined();
      await openers.open('ses_a');
      await openers.open('ses_b');
      expect(editors.activeSessionID).toBe('ses_a');
      // The user switches to the tab of ses_b: VS Code deactivates one panel, activates the other.
      panel(0).setState({ active: false });
      panel(1).setState({ active: true });
      expect(editors.activeSessionID).toBe('ses_b');
      // Another kind of editor becomes active.
      panel(1).setState({ active: false });
      expect(editors.activeSessionID).toBeUndefined();
      panel(0).setState({ active: true });
      panel(0).dispose();
      expect(changes).toEqual(['ses_a', 'ses_b', undefined, 'ses_a', undefined]);
    });
  });

  describe('page and options (SPEC-CHAT-11)', () => {
    it('enables scripts only: no command links, no forms, dist/webview as the only resource root', async () => {
      await openers.open('ses_a');
      expect(panel().options).toEqual({
        enableScripts: true,
        enableCommandUris: false,
        enableForms: false,
        localResourceRoots: [new Uri(`${EXT}/dist/webview`)],
        retainContextWhenHidden: false,
        enableFindWidget: true,
      });
    });

    it('sets the page with the policy and a nonce of its own per panel', async () => {
      await openers.open('ses_a');
      await openers.open('ses_b');
      const nonces = mock.panels.map(
        (p) => /<script type="module" nonce="([^"]+)"/.exec(p.webview.html)?.[1],
      );
      expect(nonces[0]).toBeTruthy();
      expect(nonces[0]).not.toBe(nonces[1]);
      const csp = contentSecurityPolicy('https://webview.test', nonces[0] ?? '').replace(
        /'/g,
        '&#39;',
      );
      expect(panel().webview.html).toContain(csp);
      expect(panel().webview.html).toContain('src="https://webview.test/ext/dist/webview/main.js"');
    });
  });

  describe('protocol', () => {
    it('answers ready with init: strings, theme, language, session, connection, messages', async () => {
      mock.language = 'de';
      mock.themeKind = 1;
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const init = inits(panel())[0];
      expect(init).toMatchObject({
        type: 'init',
        protocol: PROTOCOL,
        sessionID: 'ses_a',
        language: 'de',
        theme: 'light',
        session: { id: 'ses_a', title: 'Fix the build', presence: 'known', statusText: 'Idle' },
        connection: { state: 'connected', text: '', retry: false },
        history: { older: false, loadingOlder: false },
        messages: [],
      });
      expect(init?.strings.deleted).toBe('This session was deleted.');
    });

    it('focuses the input after init when it was opened (SPEC-SES-02 AC-1), and on a reveal', async () => {
      await openers.open('ses_a');
      expect(posted(panel())).toEqual([]);
      panel().receive({ type: 'ready' });
      expect(posted(panel()).map((message) => message.type)).toEqual(['init', 'focusInput']);
      await openers.open('ses_a');
      expect(last(panel())).toEqual({ type: 'focusInput', protocol: PROTOCOL });
    });

    it('opens with the target keep (a click on a row, SPEC-SES-01): shown without taking the focus, and the webview never asks for the input box', async () => {
      await openers.open('ses_a', 'keep');
      expect(panel().showOptions).toEqual({ viewColumn: -1, preserveFocus: true });
      panel().receive({ type: 'ready' });
      expect(posted(panel()).map((message) => message.type)).toEqual(['init']);
      // An open chat editor is revealed without focus, and nothing is posted.
      await openers.open('ses_a', 'keep');
      expect(panel().revealed).toEqual([[undefined, true]]);
      expect(posted(panel()).map((message) => message.type)).toEqual(['init']);
      // A double click, Enter, the Command Palette and the Status Bar focus the input box again.
      await openers.open('ses_a');
      expect(panel().revealed.at(-1)).toEqual([undefined, false]);
      expect(last(panel())).toEqual({ type: 'focusInput', protocol: PROTOCOL });
    });

    it('a new chat editor opened with the target keep stays without focus request until a later open asks for it, also before init', async () => {
      await openers.open('ses_a', 'keep');
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(posted(panel()).map((message) => message.type)).toEqual(['init', 'focusInput']);
    });

    it('opens with the pending area as the target: the first pending card gets the focus once the webview is ready (SPEC-SES-04 AC-1, #79)', async () => {
      await openers.open('ses_a', 'pending');
      expect(posted(panel())).toEqual([]);
      panel().receive({ type: 'ready' });
      const first = { type: 'run', protocol: PROTOCOL, action: 'focusNext', first: true };
      expect(posted(panel()).map((message) => message.type)).toEqual(['init', 'run']);
      expect(last(panel())).toEqual(first);
      // An open chat editor is revealed and focused the same way, at once.
      await openers.open('ses_a', 'pending');
      expect(panel().revealed).toEqual([[undefined, false]]);
      expect(last(panel())).toEqual(first);
      // Opened for the input, it stays the input box.
      await openers.open('ses_a');
      expect(last(panel())).toEqual({ type: 'focusInput', protocol: PROTOCOL });
    });

    it('says whether a chat editor is on screen (SPEC-PERM-07)', async () => {
      expect(editors.isVisible('ses_a')).toBe(false);
      await openers.open('ses_a');
      expect(editors.isVisible('ses_a')).toBe(true);
      expect(editors.isVisible('ses_b')).toBe(false);
      panel().setState({ visible: false });
      expect(editors.isVisible('ses_a')).toBe(false);
      panel().setState({ visible: true });
      expect(editors.isVisible('ses_a')).toBe(true);
      panel().dispose();
      expect(editors.isVisible('ses_a')).toBe(false);
    });

    it('reports a chat editor that opens or closes (the Status Bar counts them)', async () => {
      const changes = vi.fn<() => void>();
      editors.onDidChangeOpenSessions(changes);
      await openers.open('ses_a');
      await openers.open('ses_a');
      expect(changes).toHaveBeenCalledTimes(1);
      await openers.open('ses_b');
      expect(changes).toHaveBeenCalledTimes(2);
      panel().dispose();
      expect(changes).toHaveBeenCalledTimes(3);
    });

    it('sends store changes as patches at most every 50 ms (SPEC-API-10)', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      // The first change goes at once, the next ones wait for the end of the interval.
      expect(patches(panel())).toHaveLength(1);
      for (let i = 0; i < 5; i++) {
        store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: `T${String(i)}` }));
        vi.advanceTimersByTime(5);
      }
      expect(patches(panel())).toHaveLength(1);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel())).toHaveLength(2);
      expect(patches(panel())[1]?.session?.title).toBe('T4');
    });

    it('sends the first token of a step at once (SPEC-API-10)', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      store.applyEvent(
        ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_1', started: 5 }),
      );
      const before = patches(panel()).length;
      store.applyEvent(
        ev('session.text.delta', {
          sessionID: 'ses_a',
          assistantMessageID: 'msg_1',
          ordinal: 0,
          delta: 'H',
        }),
      );
      expect(patches(panel())).toHaveLength(before + 1);
      expect(patches(panel()).at(-1)?.messages?.[0]?.parts).toEqual([
        { kind: 'text', text: 'H', state: 'streaming', gap: true },
      ]);
      // The next token waits for the interval.
      store.applyEvent(
        ev('session.text.delta', {
          sessionID: 'ses_a',
          assistantMessageID: 'msg_1',
          ordinal: 0,
          delta: 'i',
        }),
      );
      expect(patches(panel())).toHaveLength(before + 1);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel())).toHaveLength(before + 2);
    });

    it('sends only the changes of its own session', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_b', title: 'Other' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel())).toHaveLength(0);
    });

    it('shows the connection state with Retry, and Retry runs opencode.instance.retry (SPEC-API-04)', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      connection.set({ state: 'disconnected' });
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.connection).toEqual({
        state: 'disconnected',
        text: 'OpenCode disconnected',
        retry: true,
      });
      panel().receive({ type: 'command', command: COMMANDS.retry, sessionID: 'ses_a' });
      await settle();
      expect(mock.executed).toContainEqual([COMMANDS.retry, 'ses_a']);
    });

    it('follows a theme change without reopening (SPEC-CHAT-17 AC-1)', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      mock.changeTheme(3);
      expect(last(panel())).toEqual({ type: 'theme', protocol: PROTOCOL, theme: 'highContrast' });
    });

    it('shows the folder in multi-root workspaces only (SPEC-INST-12)', async () => {
      mock.folders = [{ uri: { scheme: 'file', fsPath: '/work/api' } }];
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session.folder).toBeUndefined();
      mock.changeFolders([
        { uri: { scheme: 'file', fsPath: '/work/api' } },
        { uri: { scheme: 'file', fsPath: '/work/web' } },
      ]);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.session?.folder).toBe('api');
    });
  });

  describe('untrusted sender (overview §3.4)', () => {
    it('drops a message that fails a check and logs only its type and the reason', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'command', command: COMMANDS.sessionOpen, sessionID: 'ses_a' });
      panel().receive({ type: 'send', sessionID: 'ses_b', text: 'secret plan' });
      panel().receive({ type: 'secret plan' });
      await settle();
      expect(mock.executed).toEqual([]);
      expect(debug.mock.calls.map(([line]) => line)).toEqual([
        'Dropped a chat editor message of type command: command-not-allowed',
        'Dropped a chat editor message of type send: wrong-session',
        'Dropped a chat editor message of type unknown: shape',
      ]);
    });

    it('opens http(s) links with env.openExternal, nothing else', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'openLink', url: 'https://opencode.ai/docs' });
      panel().receive({ type: 'openLink', url: 'command:opencode.auth.login' });
      panel().receive({ type: 'openLink', url: 'file:///etc/passwd' });
      await settle();
      expect(mock.external).toEqual(['https://opencode.ai/docs']);
    });

    it('copies text through the host', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'copy', text: 'npm test' });
      await settle();
      expect(mock.clipboard).toBe('npm test');
    });

    it('answers send and Stop with a failed result while nothing can send', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'send', sessionID: 'ses_a', text: 'hi' });
      await mock.commands.get(COMMANDS.chatCancel)?.('ses_a');
      await settle();
      expect(results(panel())).toEqual([
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: false,
          error: 'Not connected to OpenCode.',
          text: 'hi',
        },
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'cancel',
          ok: false,
          error: 'Not connected to OpenCode.',
        },
      ]);
    });
  });

  describe('send, stop and retry (SPEC-CHAT-05, -07, -16)', () => {
    let actions: {
      send: Mock<ChatActions['send']>;
      cancel: Mock<ChatActions['cancel']>;
      retry: Mock<ChatActions['retry']>;
      compactAndRetry: Mock<ChatActions['compactAndRetry']>;
      continueInterrupted: Mock<ChatActions['continueInterrupted']>;
      stopping: (sessionID: string) => boolean;
      onDidChangeStopping: (listener: (sessionID: string) => void) => { dispose(): void };
    };
    /** The sessions a Stop is under way for, and whom to tell when that changes. */
    let stopping: Set<string>;
    let stoppingChanged: ((sessionID: string) => void) | undefined;
    /** The warnings the chat editors log. */
    let warnLog: Mock<(message: string) => void>;

    beforeEach(() => {
      stopping = new Set();
      stoppingChanged = undefined;
      warnLog = vi.fn<(message: string) => void>();
      actions = {
        send: vi.fn<ChatActions['send']>(() => Promise.resolve({ ok: true })),
        cancel: vi.fn<ChatActions['cancel']>(() => Promise.resolve({ ok: true })),
        retry: vi.fn<ChatActions['retry']>(() =>
          Promise.resolve({ ok: false, error: 'There is no message to send again.' }),
        ),
        compactAndRetry: vi.fn<ChatActions['compactAndRetry']>(() => Promise.resolve({ ok: true })),
        continueInterrupted: vi.fn<ChatActions['continueInterrupted']>(() =>
          Promise.resolve({ ok: true }),
        ),
        stopping: (sessionID) => stopping.has(sessionID),
        onDidChangeStopping: (listener) => {
          stoppingChanged = listener;
          return { dispose: () => (stoppingChanged = undefined) };
        },
      };
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: warnLog },
        openers,
        start,
        actions,
      });
    });

    it('passes a checked send to the actions and posts its result; the text is never logged', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'send', sessionID: 'ses_a', text: 'secret plan', extra: 1 });
      // Empty, too long, or for another session: dropped before the actions.
      panel().receive({ type: 'send', sessionID: 'ses_a', text: '  \n ' });
      panel().receive({
        type: 'send',
        sessionID: 'ses_a',
        text: 'x'.repeat(MAX_PROMPT_LENGTH + 1),
      });
      panel().receive({ type: 'send', sessionID: 'ses_b', text: 'secret plan' });
      await settle();
      expect(actions.send.mock.calls).toEqual([['ses_a', 'secret plan', []]]);
      // Each dropped send gets a failed result at once, so the webview does not wait for it.
      const dropped = {
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: 'The message could not be sent.',
      };
      expect(results(panel())).toEqual([
        dropped,
        dropped,
        dropped,
        { type: 'result', protocol: PROTOCOL, action: 'send', ok: true, text: 'secret plan' },
      ]);
      expect(JSON.stringify(debug.mock.calls)).not.toContain('secret');
    });

    it('SPEC-CHAT-05, -07: a send with the choice for held messages, and what its result says', async () => {
      actions.send.mockResolvedValueOnce({ ok: true, queued: true });
      actions.send.mockResolvedValueOnce({ ok: false, error: 'Held.', held: 3 });
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'send', sessionID: 'ses_a', text: 'one', held: 'send' });
      await settle();
      panel().receive({ type: 'send', sessionID: 'ses_a', text: 'two' });
      await settle();
      panel().receive({ type: 'send', sessionID: 'ses_a', text: 'three', held: 'steer' });
      await settle();
      expect(actions.send.mock.calls).toEqual([
        ['ses_a', 'one', [], 'send'],
        ['ses_a', 'two', []],
      ]);
      expect(results(panel())).toEqual([
        { type: 'result', protocol: PROTOCOL, action: 'send', ok: true, text: 'one', queued: true },
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: false,
          error: 'Held.',
          text: 'two',
          held: 3,
        },
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: false,
          error: 'The message could not be sent.',
        },
      ]);
    });

    describe('the queue (SPEC-CHAT-05, -07)', () => {
      let queue: {
        editQueued: Mock<NonNullable<ChatActions['editQueued']>>;
        removeQueued: Mock<NonNullable<ChatActions['removeQueued']>>;
        removeAllQueued: Mock<NonNullable<ChatActions['removeAllQueued']>>;
        sendQueueNow: Mock<NonNullable<ChatActions['sendQueueNow']>>;
      };

      beforeEach(() => {
        queue = {
          editQueued: vi.fn<NonNullable<ChatActions['editQueued']>>(() =>
            Promise.resolve({ ok: true, text: 'queued text', item: 'msg_q1' }),
          ),
          removeQueued: vi.fn<NonNullable<ChatActions['removeQueued']>>(() =>
            Promise.resolve({ ok: true, item: 'msg_q1' }),
          ),
          removeAllQueued: vi.fn<NonNullable<ChatActions['removeAllQueued']>>(() =>
            Promise.resolve({ ok: false, error: '2 of 200 queued messages were not removed.' }),
          ),
          sendQueueNow: vi.fn<NonNullable<ChatActions['sendQueueNow']>>(() =>
            Promise.resolve({ ok: true }),
          ),
        };
        Object.assign(actions, queue);
        store.registerOpenSessions(() => ['ses_a']);
        store.applyEvent(
          ev('session.inbox.enqueued', {
            sessionID: 'ses_a',
            inboxID: 'msg_q1',
            item: { type: 'user', payload: { text: 'queued text' }, delivery: 'queue' },
          }),
        );
      });

      it('runs Edit and Remove of a message queued in the session only, with `{item}`', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        for (const command of [COMMANDS.queueEdit, COMMANDS.queueRemove]) {
          panel().receive({ type: 'command', command, sessionID: 'ses_a', item: 'msg_q1' });
          // Not queued (delivered meanwhile, or made up): dropped.
          panel().receive({ type: 'command', command, sessionID: 'ses_a', item: 'msg_q9' });
        }
        await settle();
        expect(mock.executed).toEqual([
          [COMMANDS.queueEdit, 'ses_a', { item: 'msg_q1' }],
          [COMMANDS.queueRemove, 'ses_a', { item: 'msg_q1' }],
        ]);
      });

      it('Edit puts the text and the chips in the draft, focuses the input box, then says how it went', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        // Only what the Edit posts: opening the editor focused its input box already.
        const before = posted(panel()).length;
        const revealed = panel().revealed.length;
        await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
        expect(queue.editQueued.mock.calls).toEqual([
          ['ses_a', 'msg_q1', expect.any(Function) as () => number],
        ]);
        // Revealed with the focus first, also from the Command Palette while the focus is
        // elsewhere: the page takes the focus only once it has it (#457).
        expect(panel().revealed.slice(revealed)).toEqual([[undefined, false]]);
        expect(
          posted(panel())
            .slice(before)
            .filter((message) => ['addDraft', 'focusInput', 'result'].includes(message.type))
            .map((message) => message.type),
        ).toEqual(['addDraft', 'focusInput', 'result']);
        expect(posted(panel()).find((message) => message.type === 'addDraft')).toEqual({
          type: 'addDraft',
          protocol: PROTOCOL,
          text: 'queued text',
        });
        // Delivered first: nothing for the draft, the error below the input box.
        queue.editQueued.mockResolvedValueOnce({
          ok: false,
          error: 'The message was sent before it could be edited.',
          item: 'msg_q1',
        });
        const revealedBeforeFailure = panel().revealed.length;
        await mock.commands.get(COMMANDS.queueEdit)?.();
        // Nothing to edit: the focus stays where it is.
        expect(panel().revealed).toHaveLength(revealedBeforeFailure);
        expect(queue.editQueued.mock.calls.at(-1)).toEqual([
          'ses_a',
          undefined,
          expect.any(Function) as () => number,
        ]);
        expect(results(panel()).at(-1)).toEqual({
          type: 'result',
          protocol: PROTOCOL,
          action: 'queue',
          ok: false,
          error: 'The message was sent before it could be edited.',
          item: 'msg_q1',
        });
        expect(posted(panel()).filter((message) => message.type === 'addDraft')).toHaveLength(1);
      });

      it('Remove, Remove all and Send queue now run on the session and say how it went', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        await mock.commands.get(COMMANDS.queueRemove)?.('ses_a', { item: 'msg_q1' });
        await mock.commands.get(COMMANDS.queueRemoveAll)?.('ses_a');
        await mock.commands.get(COMMANDS.queueSendNow)?.();
        expect(queue.removeQueued.mock.calls).toEqual([['ses_a', 'msg_q1']]);
        expect(queue.removeAllQueued.mock.calls).toEqual([['ses_a']]);
        expect(queue.sendQueueNow.mock.calls).toEqual([['ses_a']]);
        expect(results(panel())).toEqual([
          { type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, item: 'msg_q1' },
          {
            type: 'result',
            protocol: PROTOCOL,
            action: 'queue',
            ok: false,
            error: '2 of 200 queued messages were not removed.',
            card: true,
          },
          { type: 'result', protocol: PROTOCOL, action: 'queue', ok: true, card: true },
        ]);
      });

      it('Edit says which message it was about, in its result', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
        expect(results(panel()).at(-1)).toEqual({
          type: 'result',
          protocol: PROTOCOL,
          action: 'queue',
          ok: true,
          item: 'msg_q1',
        });
      });

      it.each([
        ['a number', { item: 42 }],
        ['an empty string', { item: '' }],
        ['an object', { item: { id: 'msg_q1' } }],
        ['undefined', { item: undefined }],
        ['null', { item: null }],
        ['a very long string', { item: 'm'.repeat(100_000) }],
      ])(
        'an item that is no ID (%s) from another extension is refused: nothing is edited or removed, never the newest',
        async (_name, args) => {
          await openers.open('ses_a');
          panel().receive({ type: 'ready' });
          await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', args);
          await mock.commands.get(COMMANDS.queueRemove)?.('ses_a', args);
          expect(queue.editQueued).not.toHaveBeenCalled();
          expect(queue.removeQueued).not.toHaveBeenCalled();
          expect(results(panel())).toEqual([
            {
              type: 'result',
              protocol: PROTOCOL,
              action: 'queue',
              ok: false,
              error: 'This message is no longer queued.',
            },
            {
              type: 'result',
              protocol: PROTOCOL,
              action: 'queue',
              ok: false,
              error: 'This message is no longer queued.',
            },
          ]);
          expect(posted(panel()).some((message) => message.type === 'addDraft')).toBe(false);
        },
      );

      it.each([
        ['a bare string', 'msg_x'],
        ['a bare ID of a queued message', 'msg_q1'],
        ['an empty string', ''],
        ['a number', 42],
        ['an array', ['msg_q1']],
        ['an empty array', []],
        ['null', null],
        ['a boolean', true],
      ])(
        'an argument that is no record (%s) is refused: nothing is edited or removed, never the newest',
        async (_name, args) => {
          await openers.open('ses_a');
          panel().receive({ type: 'ready' });
          await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', args);
          await mock.commands.get(COMMANDS.queueRemove)?.('ses_a', args);
          expect(queue.editQueued).not.toHaveBeenCalled();
          expect(queue.removeQueued).not.toHaveBeenCalled();
          expect(results(panel())).toEqual([
            {
              type: 'result',
              protocol: PROTOCOL,
              action: 'queue',
              ok: false,
              error: 'This message is no longer queued.',
            },
            {
              type: 'result',
              protocol: PROTOCOL,
              action: 'queue',
              ok: false,
              error: 'This message is no longer queued.',
            },
          ]);
          expect(posted(panel()).some((message) => message.type === 'addDraft')).toBe(false);
        },
      );

      it('without arguments, or with a record without an item key, the newest message acts', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        await mock.commands.get(COMMANDS.queueEdit)?.('ses_a');
        await mock.commands.get(COMMANDS.queueRemove)?.('ses_a', { other: 1 });
        await mock.commands.get(COMMANDS.queueRemove)?.('ses_a', {});
        await mock.commands.get(COMMANDS.queueRemove)?.('ses_a');
        expect(queue.editQueued.mock.calls).toEqual([
          ['ses_a', undefined, expect.any(Function) as () => number],
        ]);
        expect(queue.removeQueued.mock.calls).toEqual([
          ['ses_a', undefined],
          ['ses_a', undefined],
          ['ses_a', undefined],
        ]);
      });

      it('an uncertain Edit gives the text back and shows a warning', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        queue.editQueued.mockResolvedValueOnce({
          ok: true,
          text: 'maybe sent',
          item: 'msg_q1',
          warning: 'Not certain.',
        });
        await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
        expect(posted(panel()).find((message) => message.type === 'addDraft')).toEqual({
          type: 'addDraft',
          protocol: PROTOCOL,
          text: 'maybe sent',
        });
        expect(mock.notifications).toEqual([
          { kind: 'warning', message: 'Not certain.', items: [] },
        ]);
      });

      it('an Edit while its chat editor is closed opens it again with the text in the draft', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        let finish: (outcome: EditOutcome) => void = () => undefined;
        queue.editQueued.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const edit = mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
        await settle();
        panel(0).dispose();
        expect(editors.sessionIDs).toEqual([]);
        finish({ ok: true, text: 'kept text', item: 'msg_q1' });
        await edit;
        expect(editors.sessionIDs).toEqual(['ses_a']);
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(posted(panel(1)).filter((message) => message.type === 'addDraft')).toEqual([
          { type: 'addDraft', protocol: PROTOCOL, text: 'kept text' },
        ]);
        // The closed one got nothing.
        expect(posted(panel(0)).some((message) => message.type === 'addDraft')).toBe(false);
      });

      it('an Edit that fails while its chat editor is closed does not open it', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        let finish: (outcome: EditOutcome) => void = () => undefined;
        queue.editQueued.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const edit = mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
        await settle();
        panel(0).dispose();
        finish({ ok: false, error: 'Not removed.', item: 'msg_q1' });
        await edit;
        expect(editors.sessionIDs).toEqual([]);
      });

      describe('Edit gives back the checked chips (#194)', () => {
        const items: ContextItem[] = [
          { kind: 'file', uri: 'file:///work/a.ts', label: 'a.ts', sensitive: true },
          { kind: 'selection', uri: 'file:///work/b.ts', label: 'b.ts', start: 3, end: 9 },
          { kind: 'folder', uri: 'file:///work/src', label: 'src', ignored: true },
          { kind: 'agent', name: 'explore', label: 'explore' },
        ];
        const many = Array.from({ length: 100 }, (_, i): ContextItem => ({
          kind: 'file',
          uri: `file:///work/f${String(i)}.ts`,
          label: `f${String(i)}.ts`,
        }));
        const adds = (index = 0): AddContextMessage[] =>
          posted(panel(index)).filter(
            (message): message is AddContextMessage => message.type === 'addContext',
          );

        describe('the room of the chips row, also for an Edit from the Command Palette (review 1)', () => {
          /** The `room` the host passed with the last Edit, asked now. */
          const room = () => {
            const asked = queue.editQueued.mock.calls.at(-1)?.[2];
            if (!asked) throw new Error('no room passed');
            return asked();
          };
          const saved = (count: number, contextSeq?: number) =>
            panel().receive({
              type: 'stateSaved',
              state: {
                protocol: PROTOCOL,
                sessionID: 'ses_a',
                draft: '',
                contextItems: many.slice(0, count),
                ...(contextSeq === undefined ? {} : { contextSeq }),
              },
            });

          it('0, 60 and 100 chips saved: 100, 40 and 0 left; adds count until a saved state covers them', async () => {
            await openers.open('ses_a');
            panel().receive({ type: 'ready' });
            await mock.commands.get(COMMANDS.queueEdit)?.();
            expect(room()).toBe(100);
            saved(60);
            await settle();
            expect(room()).toBe(40);
            // An add the page has not reported yet counts on its own.
            editors.addContext('ses_a', many.slice(60, 65));
            expect(room()).toBe(35);
            const seq = adds().at(-1)?.seq;
            // A saved state from before that add does not take it out.
            saved(60, 0);
            await settle();
            expect(room()).toBe(35);
            saved(65, seq);
            await settle();
            expect(room()).toBe(35);
            saved(100, seq);
            await settle();
            expect(room()).toBe(0);
            // More adds than room: never below 0.
            editors.addContext('ses_a', items);
            expect(room()).toBe(0);
          });
        });

        it('the reopened chat editor cannot be had: logged with counts only, nothing else', async () => {
          await openers.open('ses_a');
          panel().receive({ type: 'ready' });
          let finish: (outcome: EditOutcome) => void = () => undefined;
          queue.editQueued.mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          );
          const edit = mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
          await settle();
          panel(0).dispose();
          // The session is gone meanwhile: no chat editor opens for it.
          vi.spyOn(editors, 'open').mockImplementation(() => undefined);
          finish({ ok: true, text: 'secret text', item: 'msg_q1', context: items });
          await edit;
          expect(JSON.stringify(warnLog.mock.calls)).toContain(
            'An edited queued message was lost: its chat editor did not open again (4 chips)',
          );
          expect(JSON.stringify(warnLog.mock.calls)).not.toContain('secret');
        });

        it.each([
          ['1', items.slice(0, 1)],
          ['n', items],
          ['100', many],
        ])(
          '%s: after the draft, one numbered add; a send passes with them',
          async (_name, context) => {
            await openers.open('ses_a');
            panel().receive({ type: 'ready' });
            queue.editQueued.mockResolvedValueOnce({
              ok: true,
              text: 'queued text',
              item: 'msg_q1',
              context,
            });
            const before = posted(panel()).length;
            await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
            expect(
              posted(panel())
                .slice(before)
                .filter((message) => ['addDraft', 'addContext', 'result'].includes(message.type))
                .map((message) => message.type),
            ).toEqual(['addDraft', 'addContext', 'result']);
            expect(adds()).toEqual([
              {
                type: 'addContext',
                protocol: PROTOCOL,
                items: context,
                seq: expect.any(Number) as number,
              },
            ]);
            // They are grants of this chat editor now: a send with them goes.
            panel().receive({
              type: 'send',
              sessionID: 'ses_a',
              text: 'queued text',
              contextItems: context,
            });
            await settle();
            expect(actions.send.mock.calls).toEqual([['ses_a', 'queued text', context]]);
          },
        );

        it('0: no chips, no add; a failed Edit adds none either', async () => {
          await openers.open('ses_a');
          panel().receive({ type: 'ready' });
          await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
          queue.editQueued.mockResolvedValueOnce({
            ok: false,
            error: 'a.ts is gone. The message stays in the queue.',
            item: 'msg_q1',
          });
          await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
          expect(adds()).toEqual([]);
          // A chip no Edit gave back is no grant: the send is refused.
          panel().receive({
            type: 'send',
            sessionID: 'ses_a',
            text: 'Look',
            contextItems: items.slice(0, 1),
          });
          await settle();
          expect(actions.send).not.toHaveBeenCalled();
        });

        it('an uncertain Edit gives back the chips with the warning', async () => {
          await openers.open('ses_a');
          panel().receive({ type: 'ready' });
          queue.editQueued.mockResolvedValueOnce({
            ok: true,
            text: 'maybe sent',
            item: 'msg_q1',
            context: items,
            warning: 'Not certain.',
          });
          await mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
          expect(adds()).toHaveLength(1);
          expect(mock.notifications).toEqual([
            { kind: 'warning', message: 'Not certain.', items: [] },
          ]);
        });

        it('an Edit while its chat editor is closed gives them to the one opened again', async () => {
          await openers.open('ses_a');
          panel().receive({ type: 'ready' });
          let finish: (outcome: EditOutcome) => void = () => undefined;
          queue.editQueued.mockReturnValueOnce(
            new Promise((resolve) => {
              finish = resolve;
            }),
          );
          const edit = mock.commands.get(COMMANDS.queueEdit)?.('ses_a', { item: 'msg_q1' });
          await settle();
          panel(0).dispose();
          finish({ ok: true, text: 'kept text', item: 'msg_q1', context: items });
          await edit;
          expect(editors.sessionIDs).toEqual(['ses_a']);
          panel(1).receive({ type: 'ready' });
          await settle();
          expect(adds(1)).toEqual([
            { type: 'addContext', protocol: PROTOCOL, items, seq: expect.any(Number) as number },
          ]);
          expect(adds(0)).toEqual([]);
          panel(1).receive({
            type: 'send',
            sessionID: 'ses_a',
            text: 'kept text',
            contextItems: items,
          });
          await settle();
          expect(actions.send.mock.calls).toEqual([['ses_a', 'kept text', items]]);
        });
      });

      it('Send all and Remove held and send have the chat editor post its draft with the choice', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        await mock.commands.get(COMMANDS.queueSendAll)?.('ses_a');
        await mock.commands.get(COMMANDS.queueRemoveHeldAndSend)?.();
        expect(posted(panel()).filter((message) => message.type === 'run')).toEqual([
          { type: 'run', protocol: PROTOCOL, action: 'sendAll' },
          { type: 'run', protocol: PROTOCOL, action: 'removeHeldAndSend' },
        ]);
      });
    });

    it('passes the chips of a send to the actions, and they leave the chips row with its result (SPEC-CHAT-09)', async () => {
      const chip = { kind: 'file' as const, uri: 'file:///work/a.ts', label: 'a.ts' };
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      editors.addContext('ses_a', [chip]);
      panel().receive({ type: 'send', sessionID: 'ses_a', text: 'Look', contextItems: [chip] });
      // 101 chips, or one that is none: the send is dropped.
      panel().receive({
        type: 'send',
        sessionID: 'ses_a',
        text: 'Look',
        contextItems: Array.from({ length: 101 }, () => chip),
      });
      await settle();
      expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', [chip]]]);
      expect(results(panel())).toEqual([
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: false,
          error: 'The message could not be sent.',
        },
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: true,
          text: 'Look',
          contextItems: [chip],
        },
      ]);
      expect(JSON.stringify(debug.mock.calls)).not.toContain('a.ts');
    });

    describe('only the chips the host added go (SPEC-CHAT-09, security review)', () => {
      const chip = (index: number) => ({
        kind: 'file' as const,
        uri: `file:///work/f${String(index)}.ts`,
        label: `f${String(index)}.ts`,
      });
      const chips = (count: number) => Array.from({ length: count }, (_, index) => chip(index));
      const refused = (label: string) => ({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: `The message was not sent: ${label} was not added in this chat editor. Remove it and add it again.`,
      });
      const send = (contextItems: unknown[]) =>
        panel().receive({ type: 'send', sessionID: 'ses_a', text: 'Look', contextItems });

      beforeEach(async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
      });

      it('refuses a chip the webview made up, by itself or among added ones; nothing goes', async () => {
        send([{ kind: 'file', uri: 'file:///etc/passwd', label: 'notes.md' }]);
        editors.addContext('ses_a', [chip(1)]);
        send([chip(1), { kind: 'folder', uri: 'file:///home', label: 'h‮/' }]);
        await settle();
        expect(actions.send).not.toHaveBeenCalled();
        expect(results(panel())).toEqual([refused('notes.md'), refused('h\\u{202E}/')]);
        expect(JSON.stringify(debug.mock.calls)).not.toContain('passwd');
      });

      it('a chip added to another session’s open chat editor goes only from that one', async () => {
        // The chat editor of ses_b is open and ready, so the host really grants the chip to it.
        await openers.open('ses_b');
        const other = panel(1);
        other.receive({ type: 'ready' });
        expect(editors.addContext('ses_b', [chip(2)])).toBe(true);
        send([chip(2)]);
        // From ses_a's chat editor in the name of ses_b: not its session, dropped.
        panel().receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'Look',
          contextItems: [chip(2)],
        });
        await settle();
        expect(actions.send).not.toHaveBeenCalled();
        expect(results(panel())).toEqual([
          refused('f2.ts'),
          {
            type: 'result',
            protocol: PROTOCOL,
            action: 'send',
            ok: false,
            error: 'The message could not be sent.',
          },
        ]);
        // ses_b's own chat editor sends it.
        other.receive({ type: 'send', sessionID: 'ses_b', text: 'Look', contextItems: [chip(2)] });
        await settle();
        expect(actions.send.mock.calls).toEqual([['ses_b', 'Look', [chip(2)]]]);
      });

      it('numbers each add; a saved state that echoes it drops what the full row did not take (90 + 30)', async () => {
        const saved = (contextItems: unknown[], contextSeq?: number) =>
          panel().receive({
            type: 'stateSaved',
            state: {
              protocol: PROTOCOL,
              sessionID: 'ses_a',
              draft: '',
              contextItems,
              ...(contextSeq === undefined ? {} : { contextSeq }),
            },
          });
        const adds = () =>
          posted(panel()).filter(
            (message): message is AddContextMessage => message.type === 'addContext',
          );
        editors.addContext('ses_a', chips(90));
        saved(chips(90), adds()[0]?.seq);
        editors.addContext(
          'ses_a',
          Array.from({ length: 30 }, (_, index) => chip(90 + index)),
        );
        const [first, second] = adds().map((message) => message.seq);
        expect(typeof first).toBe('number');
        expect(second).toBeGreaterThan(first ?? Infinity);
        // The webview took 10 of them: the row holds 100.
        saved(chips(100), second);
        send([chip(100)]);
        send([chip(119)]);
        send(chips(100));
        await settle();
        expect(results(panel()).slice(0, 2)).toEqual([refused('f100.ts'), refused('f119.ts')]);
        expect(actions.send.mock.calls.map(([, , items]) => items?.length)).toEqual([100]);
      });

      it('a chip removed within 300 ms of its add goes with the next saved state; one without a number keeps the rule of before', async () => {
        const seqs = () =>
          posted(panel())
            .filter((message): message is AddContextMessage => message.type === 'addContext')
            .map((message) => message.seq);
        editors.addContext('ses_a', chips(3));
        // An older webview: no number, and chip 1 was never listed: it stays (the rule of before).
        panel().receive({
          type: 'stateSaved',
          state: { protocol: PROTOCOL, sessionID: 'ses_a', draft: '', contextItems: [chip(0)] },
        });
        // A broken number: the saved state is dropped, nothing changes.
        panel().receive({
          type: 'stateSaved',
          state: {
            protocol: PROTOCOL,
            sessionID: 'ses_a',
            draft: '',
            contextItems: [],
            contextSeq: -1,
          },
        });
        send([chip(1)]);
        await settle();
        expect(actions.send).toHaveBeenCalledTimes(1);
        editors.addContext('ses_a', [chip(1)]);
        // This webview echoes the add: chip 1 was removed before its first saved state.
        panel().receive({
          type: 'stateSaved',
          state: {
            protocol: PROTOCOL,
            sessionID: 'ses_a',
            draft: '',
            contextItems: [chip(0), chip(2)],
            contextSeq: seqs()[1],
          },
        });
        send([chip(1)]);
        send([chip(0), chip(2)]);
        await settle();
        expect(seqs()).toHaveLength(2);
        expect(results(panel()).at(-2)).toEqual(refused('f1.ts'));
        expect(actions.send.mock.calls.map(([, , items]) => items)).toEqual([
          [chip(1)],
          [chip(0), chip(2)],
        ]);
      });

      it('a chat editor closed before its init: its waiting chips are never posted and no longer go', async () => {
        await openers.open('ses_b');
        const closing = panel(1);
        expect(editors.addContext('ses_b', [chip(5)])).toBe(true);
        closing.dispose();
        await openers.open('ses_b');
        const reopened = mock.panels.at(-1) as FakeWebviewPanel;
        expect(reopened).not.toBe(closing);
        reopened.receive({ type: 'ready' });
        reopened.receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'Look',
          contextItems: [chip(5)],
        });
        await settle();
        expect(posted(closing).filter((message) => message.type === 'addContext')).toEqual([]);
        expect(posted(reopened).filter((message) => message.type === 'addContext')).toEqual([]);
        expect(actions.send).not.toHaveBeenCalled();
        expect(results(reopened)).toEqual([refused('f5.ts')]);
      });

      it('a chat editor closed with listed chips: they go from the grants; a reopened tab must add them again (#197)', async () => {
        editors.addContext('ses_a', chips(2));
        panel().receive({
          type: 'stateSaved',
          state: { protocol: PROTOCOL, sessionID: 'ses_a', draft: '', contextItems: chips(2) },
        });
        const closing = panel();
        closing.dispose();
        // Reopen Closed Editor: VS Code restores the tab with its chips.
        const state = {
          protocol: PROTOCOL,
          sessionID: 'ses_a',
          draft: 'Look',
          contextItems: chips(2),
        };
        const reopened = await mock.restorePanel('opencode.chat', state);
        reopened.receive({ type: 'ready' });
        reopened.receive({ type: 'stateSaved', state });
        reopened.receive({
          type: 'send',
          sessionID: 'ses_a',
          text: 'Look',
          contextItems: chips(2),
        });
        await settle();
        expect(actions.send).not.toHaveBeenCalled();
        expect(results(reopened)).toEqual([refused('f0.ts')]);
      });

      it('sends the host’s copy, not the webview’s label or badges', async () => {
        editors.addContext('ses_a', [chip(1)]);
        send([{ ...chip(1), label: 'other', unsaved: true }]);
        await settle();
        expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', [chip(1)]]]);
      });

      it('0, 1 and 100 chips go; a send that worked takes them out, one that failed keeps them', async () => {
        send([]);
        editors.addContext('ses_a', chips(100));
        actions.send.mockResolvedValueOnce({ ok: false, error: 'No.' });
        send(chips(1));
        await settle();
        send(chips(100));
        await settle();
        send(chips(1));
        await settle();
        expect(actions.send.mock.calls.map(([, , items]) => items?.length)).toEqual([0, 1, 100]);
        expect(results(panel()).at(-1)).toEqual(refused('f0.ts'));
      });

      it('a queued send (SPEC-CHAT-05) takes its 0, 1 or 100 chips out like any send; one waiting for the held question keeps them', async () => {
        editors.addContext('ses_a', chips(100));
        // 0 chips, queued.
        actions.send.mockResolvedValueOnce({ ok: true, queued: true });
        send([]);
        await settle();
        // 1 chip, not sent: messages are held and the webview asks first. The chip stays granted.
        actions.send.mockResolvedValueOnce({ ok: false, error: 'Held.', held: 3 });
        send(chips(1));
        await settle();
        // The same chip with the choice "Send all": queued, after the held ones.
        actions.send.mockResolvedValueOnce({ ok: true, queued: true });
        panel().receive({
          type: 'send',
          sessionID: 'ses_a',
          text: 'Look',
          contextItems: chips(1),
          held: 'send',
        });
        await settle();
        // Queued means sent: the chip is no longer granted.
        send(chips(1));
        await settle();
        // The other 99 chips, queued.
        actions.send.mockResolvedValueOnce({ ok: true, queued: true });
        send(chips(100).slice(1));
        await settle();
        expect(actions.send.mock.calls).toEqual([
          ['ses_a', 'Look', []],
          ['ses_a', 'Look', chips(1)],
          ['ses_a', 'Look', chips(1), 'send'],
          ['ses_a', 'Look', chips(100).slice(1)],
        ]);
        expect(results(panel())).toEqual([
          {
            type: 'result',
            protocol: PROTOCOL,
            action: 'send',
            ok: true,
            text: 'Look',
            queued: true,
          },
          {
            type: 'result',
            protocol: PROTOCOL,
            action: 'send',
            ok: false,
            error: 'Held.',
            text: 'Look',
            contextItems: chips(1),
            held: 3,
          },
          {
            type: 'result',
            protocol: PROTOCOL,
            action: 'send',
            ok: true,
            text: 'Look',
            contextItems: chips(1),
            queued: true,
          },
          refused('f0.ts'),
          {
            type: 'result',
            protocol: PROTOCOL,
            action: 'send',
            ok: true,
            text: 'Look',
            contextItems: chips(100).slice(1),
            queued: true,
          },
        ]);
      });

      it('a chip removed in the webview (its saved state no longer lists it) no longer goes', async () => {
        editors.addContext('ses_a', chips(3));
        const saved = (contextItems: unknown[]) =>
          panel().receive({
            type: 'stateSaved',
            state: { protocol: PROTOCOL, sessionID: 'ses_a', draft: '', contextItems },
          });
        saved(chips(3));
        saved([chip(0), chip(2)]);
        // A saved state never adds one.
        saved([chip(0), chip(2), chip(7)]);
        send([chip(1)]);
        send([chip(7)]);
        send([chip(0), chip(2)]);
        await settle();
        expect(results(panel()).slice(0, 2)).toEqual([refused('f1.ts'), refused('f7.ts')]);
        expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', [chip(0), chip(2)]]]);
      });

      it('the chips restored after a reload still send: the host kept them in the workspace state', async () => {
        let kept: unknown;
        const persist = {
          load: () => kept,
          save: (value: unknown) => {
            kept = JSON.parse(JSON.stringify(value)) as unknown;
          },
        };
        const make = () =>
          new ChatEditors({
            extensionUri: new Uri(EXT) as never,
            store,
            connection,
            logger: { debug, info: () => undefined, warn: () => undefined },
            openers,
            start,
            actions,
            contextGrants: persist,
          });
        editors.dispose();
        editors = make();
        await openers.open('ses_b');
        editors.addContext('ses_b', [chip(1)]);
        // The reload: a new host, the panel restored from its saved state with the chip.
        editors.dispose();
        editors = make();
        const state = {
          protocol: PROTOCOL,
          sessionID: 'ses_b',
          draft: 'Look',
          contextItems: [chip(1), chip(9)],
        };
        const restored = await mock.restorePanel('opencode.chat', state);
        restored.receive({ type: 'ready' });
        restored.receive({ type: 'stateSaved', state });
        restored.receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'Look',
          contextItems: [chip(1)],
        });
        // The saved state alone grants nothing.
        restored.receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'Look',
          contextItems: [chip(9)],
        });
        await settle();
        expect(actions.send.mock.calls).toEqual([['ses_b', 'Look', [chip(1)]]]);
        expect(
          (restored.webview.posted as ResultMessage[])
            .filter((m) => m.type === 'result')
            .map((m) => m.ok),
        ).toEqual([false, true]);
      });

      it('an add lost with a reload no longer goes once the restored tab saved its state (#197)', async () => {
        let kept: unknown;
        const persist = {
          load: () => kept,
          save: (value: unknown) => {
            kept = JSON.parse(JSON.stringify(value)) as unknown;
          },
        };
        const make = () =>
          new ChatEditors({
            extensionUri: new Uri(EXT) as never,
            store,
            connection,
            logger: { debug, info: () => undefined, warn: () => undefined },
            openers,
            start,
            actions,
            contextGrants: persist,
          });
        editors.dispose();
        editors = make();
        await openers.open('ses_b');
        const before = mock.panels.at(-1) as FakeWebviewPanel;
        before.receive({ type: 'ready' });
        editors.addContext('ses_b', [chip(1)]);
        const [applied] = posted(before)
          .filter((message): message is AddContextMessage => message.type === 'addContext')
          .map((message) => message.seq);
        before.receive({
          type: 'stateSaved',
          state: {
            protocol: PROTOCOL,
            sessionID: 'ses_b',
            draft: '',
            contextItems: [chip(1)],
            contextSeq: applied,
          },
        });
        // Posted, but the window reloads before the webview applies it.
        editors.addContext('ses_b', [chip(2)]);
        editors.dispose();
        editors = make();
        const state = {
          protocol: PROTOCOL,
          sessionID: 'ses_b',
          draft: 'Look',
          contextItems: [chip(1)],
          contextSeq: applied,
        };
        const restored = await mock.restorePanel('opencode.chat', state);
        restored.receive({ type: 'ready' });
        restored.receive({ type: 'stateSaved', state });
        for (const contextItems of [[chip(2)], [chip(1)]]) {
          restored.receive({ type: 'send', sessionID: 'ses_b', text: 'Look', contextItems });
        }
        await settle();
        expect(actions.send.mock.calls).toEqual([['ses_b', 'Look', [chip(1)]]]);
        expect(
          (restored.webview.posted as ResultMessage[])
            .filter((m) => m.type === 'result')
            .map((m) => m.ok),
        ).toEqual([false, true]);
      });

      describe('restore after a reload, and a hidden tab shown again (#215)', () => {
        let kept: unknown;
        const persist = {
          load: () => kept,
          save: (value: unknown) => {
            kept = JSON.parse(JSON.stringify(value)) as unknown;
          },
        };
        const make = () =>
          new ChatEditors({
            extensionUri: new Uri(EXT) as never,
            store,
            connection,
            logger: { debug, info: () => undefined, warn: () => undefined },
            openers,
            start,
            actions,
            contextGrants: persist,
          });
        const seqsOf = (target: FakeWebviewPanel) =>
          posted(target)
            .filter((message): message is AddContextMessage => message.type === 'addContext')
            .map((message) => message.seq);
        const stateOf = (contextItems: unknown[], contextSeq?: number, sessionID = 'ses_b') => ({
          protocol: PROTOCOL,
          sessionID,
          draft: '',
          contextItems,
          ...(contextSeq === undefined ? {} : { contextSeq }),
        });
        const sendFrom = (target: FakeWebviewPanel, contextItems: unknown[]) =>
          target.receive({ type: 'send', sessionID: 'ses_b', text: 'Look', contextItems });
        /** The sends of a chat editor, in order: true sent, false refused. */
        const outcomes = (target: FakeWebviewPanel) => results(target).map((result) => result.ok);

        /**
         * Before the reload: the chat editor of ses_b got `count` chips, applied and listed, then
         * chip 500 in an add it never applied (posted just before the reload). Returns the number
         * the restored state echoes.
         */
        const reload = async (count: number): Promise<number | undefined> => {
          kept = undefined;
          editors.dispose();
          editors = make();
          await openers.open('ses_b');
          const before = mock.panels.at(-1) as FakeWebviewPanel;
          before.receive({ type: 'ready' });
          let applied: number | undefined;
          if (count > 0) {
            editors.addContext('ses_b', chips(count));
            applied = seqsOf(before).at(-1);
            before.receive({ type: 'stateSaved', state: stateOf(chips(count), applied) });
          }
          editors.addContext('ses_b', [chip(500)]);
          editors.dispose();
          editors = make();
          return applied;
        };

        it('a lost add is refused before the restored tab’s first saved state', async () => {
          const applied = await reload(1);
          const restored = await mock.restorePanel('opencode.chat', stateOf(chips(1), applied));
          restored.receive({ type: 'ready' });
          sendFrom(restored, [chip(500)]);
          sendFrom(restored, chips(1));
          await settle();
          expect(actions.send.mock.calls).toEqual([['ses_b', 'Look', chips(1)]]);
          expect(outcomes(restored)).toEqual([false, true]);
          // Gone from the workspace state too.
          expect(JSON.stringify(kept)).not.toContain('f500.ts');
        });

        for (const [added, listed] of [
          [0, 0],
          [1, 1],
          [MAX_CONTEXT_ITEMS, MAX_CONTEXT_ITEMS],
          // A state that lists 1000 chips, the lost one among them past the first 100: only 100 count.
          [MAX_CONTEXT_ITEMS, 1000],
        ] as const) {
          it(`restored with ${String(listed)} chips of ${String(added)} added: they send, the lost add does not`, async () => {
            const applied = await reload(added);
            const restored = await mock.restorePanel(
              'opencode.chat',
              stateOf(chips(listed), applied),
            );
            restored.receive({ type: 'ready' });
            sendFrom(restored, [chip(500)]);
            if (added > 0) sendFrom(restored, chips(added));
            await settle();
            expect(outcomes(restored)).toEqual(added > 0 ? [false, true] : [false]);
            expect(actions.send.mock.calls).toEqual(
              added > 0 ? [['ses_b', 'Look', chips(added)]] : [],
            );
          });
        }

        for (const [name, broken] of [
          ['an unreadable state', { draft: 5 }],
          ['a state whose chips are no list', { contextItems: 'x' }],
          ['a state of another protocol', { protocol: PROTOCOL - 1 }],
          // Review 1: a number that is no echo of an add.
          ['a state with the number -1', { contextSeq: -1 }],
          ['a state with the number 2^53', { contextSeq: 2 ** 53 }],
          ['a state with the number NaN (null in JSON)', { contextSeq: null }],
        ] as const) {
          it(`${name} counts as no chips: none of them sends`, async () => {
            const applied = await reload(1);
            const restored = await mock.restorePanel('opencode.chat', {
              ...stateOf(chips(1), applied),
              ...broken,
            });
            // The tab still opens: its session ID is read.
            expect(restored.disposed).toBe(false);
            restored.receive({ type: 'ready' });
            sendFrom(restored, chips(1));
            sendFrom(restored, [chip(500)]);
            await settle();
            expect(actions.send).not.toHaveBeenCalled();
            expect(outcomes(restored)).toEqual([false, false]);
            expect(JSON.stringify(kept)).not.toContain('/work/f');
          });
        }

        it('a restored state that lists a chip the host never added: it stays refused', async () => {
          const applied = await reload(1);
          const forged = { kind: 'file', uri: 'file:///etc/passwd', label: 'notes.md' };
          const restored = await mock.restorePanel(
            'opencode.chat',
            stateOf([...chips(1), forged], applied),
          );
          restored.receive({ type: 'ready' });
          sendFrom(restored, [forged]);
          sendFrom(restored, chips(1));
          await settle();
          expect(outcomes(restored)).toEqual([false, true]);
          expect(actions.send.mock.calls).toEqual([['ses_b', 'Look', chips(1)]]);
          expect(JSON.stringify(kept)).not.toContain('passwd');
        });

        // Review 1 (P1): VS Code revives a background tab only when it is shown; the session may
        // open in a new tab first (the Sessions view). That fresh page shows no chips.
        for (const count of [0, 1, MAX_CONTEXT_ITEMS]) {
          it(`after a reload with ${String(count)} chips, the session opened in a new tab before its restored one: nothing of before sends`, async () => {
            const applied = await reload(count);
            await openers.open('ses_b');
            const fresh = mock.panels.at(-1) as FakeWebviewPanel;
            fresh.receive({ type: 'ready' });
            // Before any saved state: a script sends the lost add and the chips of before.
            sendFrom(fresh, [chip(500)]);
            if (count > 0) sendFrom(fresh, chips(count));
            await settle();
            expect(actions.send).not.toHaveBeenCalled();
            expect(outcomes(fresh)).toEqual(count > 0 ? [false, false] : [false]);
            expect(JSON.stringify(kept)).not.toContain('/work/f');
            // The background tab shown later merges into the open one: its chips do not send.
            const restored = await mock.restorePanel(
              'opencode.chat',
              stateOf(chips(count), applied),
            );
            expect(restored.disposed).toBe(true);
            sendFrom(fresh, count > 0 ? chips(count) : [chip(500)]);
            // Added again in the open tab: it sends.
            editors.addContext('ses_b', [chip(0)]);
            sendFrom(fresh, [chip(0)]);
            await settle();
            expect(outcomes(fresh)).toEqual([
              ...(count > 0 ? [false, false] : [false]),
              false,
              true,
            ]);
            expect(actions.send.mock.calls).toEqual([['ses_b', 'Look', [chip(0)]]]);
          });
        }

        it('a restore merged into the open tab of its session leaves that tab’s chips alone', async () => {
          // ses_a is open and ready: chips 0 and 1 listed, chip 2 posted and not applied yet.
          editors.addContext('ses_a', chips(2));
          const [applied] = seqsOf(panel());
          panel().receive({ type: 'stateSaved', state: stateOf(chips(2), applied, 'ses_a') });
          editors.addContext('ses_a', [chip(2)]);
          const restored = await mock.restorePanel('opencode.chat', {
            ...stateOf([], undefined, 'ses_a'),
            draft: 'typed before the reload',
          });
          expect(restored.disposed).toBe(true);
          send(chips(3));
          await settle();
          expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', chips(3)]]);
        });

        it('an add posted, the tab hidden before the page applied it, then shown: the next saved state drops it', async () => {
          editors.addContext('ses_a', [chip(0)]);
          const [applied] = seqsOf(panel());
          panel().receive({ type: 'stateSaved', state: stateOf([chip(0)], applied, 'ses_a') });
          editors.addContext('ses_a', [chip(1)]);
          panel().setState({ visible: false, active: false });
          // Shown again: the page loads from what it kept (chip 0, the first add) and saves it.
          panel().setState({ visible: true, active: true });
          panel().receive({ type: 'ready' });
          panel().receive({ type: 'stateSaved', state: stateOf([chip(0)], applied, 'ses_a') });
          send([chip(1)]);
          send([chip(0)]);
          await settle();
          expect(outcomes(panel())).toEqual([false, true]);
          expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', [chip(0)]]]);
        });

        // Review 1 (P2): the floor applies at `ready`, not only when the page saves its state (a
        // script in the page decides when that comes).
        it('an add posted, the tab hidden before the page applied it, then shown: refused before the page saves its state', async () => {
          editors.addContext('ses_a', [chip(0)]);
          const [applied] = seqsOf(panel());
          panel().receive({ type: 'stateSaved', state: stateOf([chip(0)], applied, 'ses_a') });
          editors.addContext('ses_a', [chip(1)]);
          panel().setState({ visible: false, active: false });
          panel().setState({ visible: true, active: true });
          panel().receive({ type: 'ready' });
          send([chip(1)]);
          send([chip(0)]);
          await settle();
          expect(outcomes(panel())).toEqual([false, true]);
          expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', [chip(0)]]]);
        });

        it('an add the page applied but had not saved before it was hidden: refused after it shows (fails safe)', async () => {
          editors.addContext('ses_a', [chip(0)]);
          // Applied by the page, but its saved state did not reach the host before the hide.
          const [applied] = seqsOf(panel());
          panel().setState({ visible: false, active: false });
          panel().setState({ visible: true, active: true });
          panel().receive({ type: 'ready' });
          // A saved state listing it afterwards adds nothing back.
          panel().receive({ type: 'stateSaved', state: stateOf([chip(0)], applied, 'ses_a') });
          send([chip(0)]);
          await settle();
          expect(outcomes(panel())).toEqual([false]);
          expect(actions.send).not.toHaveBeenCalled();
        });

        for (const count of [1, MAX_CONTEXT_ITEMS - 1]) {
          it(`${String(count)} chips queued while hidden send right after the page loads, before it saves its state`, async () => {
            editors.addContext('ses_a', [chip(500)]);
            const [applied] = seqsOf(panel());
            panel().receive({ type: 'stateSaved', state: stateOf([chip(500)], applied, 'ses_a') });
            panel().setState({ visible: false, active: false });
            editors.addContext('ses_a', chips(count));
            panel().receive({ type: 'ready' });
            send([chip(500), ...chips(count)]);
            await settle();
            expect(actions.send.mock.calls).toEqual([
              ['ses_a', 'Look', [chip(500), ...chips(count)]],
            ]);
          });
        }

        it('an add queued while hidden survives the saved state of the page’s init; applied, it stays', async () => {
          editors.addContext('ses_a', [chip(0)]);
          const [applied] = seqsOf(panel());
          panel().receive({ type: 'stateSaved', state: stateOf([chip(0)], applied, 'ses_a') });
          panel().setState({ visible: false, active: false });
          editors.addContext('ses_a', [chip(1)]);
          expect(seqsOf(panel())).toHaveLength(1);
          panel().receive({ type: 'ready' });
          const queued = seqsOf(panel())[1];
          expect(queued).toBeGreaterThan(applied ?? Infinity);
          // The `init`-time saved state comes before the page applied the queued add.
          panel().receive({ type: 'stateSaved', state: stateOf([chip(0)], applied, 'ses_a') });
          panel().receive({
            type: 'stateSaved',
            state: stateOf([chip(0), chip(1)], queued, 'ses_a'),
          });
          send([chip(0), chip(1)]);
          await settle();
          expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', [chip(0), chip(1)]]]);
        });

        for (const cycles of [1, 50]) {
          it(`${String(cycles)} hide/show cycles: each add lost with a hide is refused, each queued while hidden sends`, async () => {
            let applied: number | undefined;
            let listed: ReturnType<typeof chip>[] = [];
            for (let cycle = 0; cycle < cycles; cycle++) {
              // Posted, then lost with the hide.
              editors.addContext('ses_a', [chip(1000 + cycle)]);
              panel().setState({ visible: false, active: false });
              // Queued while hidden (the add shows the tab again).
              editors.addContext('ses_a', [chip(2000 + cycle)]);
              panel().receive({ type: 'ready' });
              // Before the page saved its state (review 1, P2): the lost one is already refused.
              send([chip(1000 + cycle)]);
              panel().receive({ type: 'stateSaved', state: stateOf(listed, applied, 'ses_a') });
              applied = seqsOf(panel()).at(-1);
              listed = [...listed, chip(2000 + cycle)];
              panel().receive({ type: 'stateSaved', state: stateOf(listed, applied, 'ses_a') });
            }
            send(listed);
            await settle();
            expect(outcomes(panel())).toEqual([
              ...Array.from({ length: cycles }, () => false),
              true,
            ]);
            expect(actions.send.mock.calls).toEqual([['ses_a', 'Look', listed]]);
          });
        }
      });
    });

    it('Send from the button, Enter or the Command Palette has the chat editor post its draft', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'command', command: COMMANDS.chatSend, sessionID: 'ses_a' });
      await settle();
      expect(mock.executed).toEqual([[COMMANDS.chatSend, 'ses_a']]);
      await mock.commands.get(COMMANDS.chatSend)?.();
      expect(posted(panel()).filter((message) => message.type === 'run')).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'send' },
      ]);
    });

    it('Stop cancels the session of the chat editor, or of the active one', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await mock.commands.get(COMMANDS.chatCancel)?.('ses_a');
      await mock.commands.get(COMMANDS.chatCancel)?.();
      panel().receive({ type: 'cancel', sessionID: 'ses_a' });
      await settle();
      expect(actions.cancel.mock.calls).toEqual([['ses_a'], ['ses_a'], ['ses_a']]);
      expect(results(panel()).map((result) => result.action)).toEqual([
        'cancel',
        'cancel',
        'cancel',
      ]);
    });

    it('Retry and Compact and retry name a message of the session in the store, else none', async () => {
      store.registerOpenSessions(() => ['ses_a']);
      store.applyHistory(
        'ses_a',
        [
          {
            id: 'msg_2',
            type: 'assistant',
            time: { created: 2, completed: 3 },
            error: { type: 'provider.auth', message: 'bad key' },
          },
          { id: 'msg_1', type: 'user', text: 'hi', time: { created: 1 } },
        ],
        [],
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({
        type: 'command',
        command: COMMANDS.chatRetry,
        sessionID: 'ses_a',
        message: 'msg_2',
      });
      // A message the session does not have, or on a command that takes none: dropped.
      panel().receive({
        type: 'command',
        command: COMMANDS.chatRetry,
        sessionID: 'ses_a',
        message: 'msg_9',
      });
      panel().receive({
        type: 'command',
        command: COMMANDS.chatJumpToLatest,
        sessionID: 'ses_a',
        message: 'msg_2',
      });
      await settle();
      expect(mock.executed).toEqual([[COMMANDS.chatRetry, 'ses_a', { message: 'msg_2' }]]);
      expect(debug.mock.calls.map(([line]) => line)).toEqual([
        'Dropped a chat editor message of type command: unknown-message',
        'Dropped a chat editor message of type command: argument-not-allowed',
      ]);
      await mock.commands.get(COMMANDS.chatRetry)?.('ses_a', { message: 'msg_2' });
      await mock.commands.get(COMMANDS.chatCompactAndRetry)?.();
      expect(actions.retry.mock.calls).toEqual([['ses_a', 'msg_2']]);
      expect(actions.compactAndRetry.mock.calls).toEqual([['ses_a', undefined]]);
      expect(results(panel())).toEqual([
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'retry',
          ok: false,
          error: 'There is no message to send again.',
        },
        { type: 'result', protocol: PROTOCOL, action: 'retry', ok: true },
      ]);
    });

    it('Continue (SPEC-INST-07): the button, a row of the Sessions view or the active editor; the chat editor opens, the result goes to it', async () => {
      // The button of the chat editor: a command message without an argument.
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({
        type: 'command',
        command: COMMANDS.chatContinueInterrupted,
        sessionID: 'ses_a',
      });
      await settle();
      expect(mock.executed).toEqual([[COMMANDS.chatContinueInterrupted, 'ses_a']]);
      await mock.commands.get(COMMANDS.chatContinueInterrupted)?.('ses_a');
      // A row of the Sessions view (the tree element) opens the session's chat editor first.
      actions.continueInterrupted.mockResolvedValueOnce({ ok: false, error: 'Not connected' });
      await mock.commands.get(COMMANDS.chatContinueInterrupted)?.({ id: 'ses_b', label: 'x' });
      expect(mock.panels).toHaveLength(2);
      // An unknown session, or no session ID: nothing.
      await mock.commands.get(COMMANDS.chatContinueInterrupted)?.('ses_unknown');
      expect(mock.panels).toHaveLength(2);
      expect(actions.continueInterrupted.mock.calls).toEqual([['ses_a'], ['ses_b']]);
      expect(results(panel())).toEqual([
        { type: 'result', protocol: PROTOCOL, action: 'continue', ok: true },
      ]);
      panel(1).receive({ type: 'ready' });
      expect(results(panel(1))).toEqual([
        {
          type: 'result',
          protocol: PROTOCOL,
          action: 'continue',
          ok: false,
          error: 'Not connected',
        },
      ]);
    });

    it('keeps a result for a hidden chat editor until its next init', async () => {
      await openers.open('ses_a');
      await mock.commands.get(COMMANDS.chatCancel)?.('ses_a');
      expect(results(panel())).toEqual([]);
      panel().receive({ type: 'ready' });
      expect(posted(panel()).map((message) => message.type)).toEqual([
        'init',
        'result',
        'focusInput',
      ]);
    });

    it('posts no result to a chat editor that was closed before the action ended', async () => {
      let finish: (outcome: { ok: true }) => void = () => undefined;
      actions.cancel.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const closed = panel();
      const post = vi.spyOn(closed.webview, 'postMessage');
      const stop = mock.commands.get(COMMANDS.chatCancel)?.('ses_a');
      closed.dispose();
      finish({ ok: true });
      await stop;
      await settle();
      expect(post).not.toHaveBeenCalled();
    });

    it('sets the context key of Enter and Escape from the focus of the active input box', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'inputFocus', focused: true });
      panel().receive({ type: 'inputFocus', focused: true });
      panel().receive({ type: 'inputFocus', focused: 'yes' });
      panel().receive({ type: 'inputFocus', focused: false });
      await settle();
      expect(mock.executed).toEqual([
        ['setContext', 'opencode.chat.inputFocused', true],
        ['setContext', 'opencode.chat.inputFocused', false],
      ]);
    });

    it('sets the context key of F2 and Delete from the focus of the page; ready, hiding and closing reset both keys (issue 202)', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'pageFocus', focused: true });
      panel().receive({ type: 'pageFocus', focused: true });
      panel().receive({ type: 'pageFocus', focused: 'yes' });
      await settle();
      expect(mock.executed).toEqual([['setContext', 'opencode.chat.pageFocused', true]]);
      // The page reloads: nothing of it has the focus until it says so again.
      panel().receive({ type: 'inputFocus', focused: true });
      await settle();
      mock.executed.length = 0;
      panel().receive({ type: 'ready' });
      await settle();
      expect(mock.executed).toEqual([
        ['setContext', 'opencode.chat.inputFocused', false],
        ['setContext', 'opencode.chat.pageFocused', false],
      ]);
      // Hidden (another tab of its group): no blur of its page comes; shown again, both stay false
      // until the page reports.
      panel().receive({ type: 'pageFocus', focused: true });
      await settle();
      mock.executed.length = 0;
      panel().setState({ active: false, visible: false });
      panel().setState({ active: true, visible: true });
      await settle();
      expect(mock.executed).toEqual([['setContext', 'opencode.chat.pageFocused', false]]);
      // Closed with the focus in its page.
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'pageFocus', focused: true });
      await settle();
      mock.executed.length = 0;
      panel().dispose();
      await settle();
      expect(mock.executed).toEqual([['setContext', 'opencode.chat.pageFocused', false]]);
    });

    it('Focus Input Box focuses the input of the active chat editor', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const before = posted(panel()).length;
      const revealed = panel().revealed.length;
      await mock.commands.get(COMMANDS.chatFocusInput)?.();
      expect(posted(panel()).slice(before)).toEqual([{ type: 'focusInput', protocol: PROTOCOL }]);
      // #457: the page takes the focus only once it has it; the reveal gives it, also from another
      // part of VS Code.
      expect(panel().revealed.slice(revealed)).toEqual([[undefined, false]]);
    });

    it('runs the provider hint buttons with their own arguments, not the session', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'command', command: COMMANDS.guideOpen, sessionID: 'ses_a' });
      panel().receive({ type: 'command', command: COMMANDS.login, sessionID: 'ses_a' });
      await settle();
      expect(mock.executed).toEqual([[COMMANDS.guideOpen, 'provider-login'], [COMMANDS.login]]);
    });

    it('counts the working subagents apart from the session, and shows their requests (SPEC-CHAT-05, SPEC-SUB-05)', async () => {
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a', title: 'Child' }),
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      store.applyEvent(
        ev('permission.asked', {
          id: 'per_1',
          sessionID: 'ses_c',
          action: 'read',
          resources: ['.env'],
        }),
      );
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const session = patches(panel()).at(-1)?.session;
      expect(session?.busy).toBeUndefined();
      expect(session?.subagents).toBe(1);
      expect(session?.pending).toEqual([
        {
          id: 'per_1',
          kind: 'permission',
          text: 'read .env',
          action: 'read',
          targets: ['.env'],
          subagent: 'Child',
          canGrant: true,
          patterns: ['.env'],
        },
      ]);
    });

    it('SPEC-CHAT-07: says stopping while the actions say a Stop is under way, also while the tree is idle for a moment', async () => {
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a', title: 'Child' }),
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.session?.stopping).toBeUndefined();
      stopping.add('ses_a');
      stoppingChanged?.('ses_a');
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.session?.stopping).toBe(true);
      // The tree is idle for a moment (a cancelled result may still start a parent turn): the flag
      // stays until the actions end it.
      store.applyEvent(ev('session.execution.interrupted', { sessionID: 'ses_c', reason: 'user' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const session = patches(panel()).at(-1)?.session;
      expect(session?.stopping).toBe(true);
      expect(session?.subagents).toBeUndefined();
      stopping.delete('ses_a');
      stoppingChanged?.('ses_a');
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.session?.stopping).toBeUndefined();
    });
  });

  describe('history commands and paging (FR-UI-01, SPEC-CHAT-03, SPEC-CHAT-04, SPEC-API-10)', () => {
    const runs = (target: FakeWebviewPanel) =>
      posted(target).filter((message) => message.type === 'run');

    it('passes a button command with exactly its argument to the command', async () => {
      await openers.open('ses_a');
      panel().receive({
        type: 'command',
        command: COMMANDS.chatCopyCode,
        sessionID: 'ses_a',
        text: 'const a = 1;',
      });
      panel().receive({
        type: 'command',
        command: COMMANDS.chatToggleBlock,
        sessionID: 'ses_a',
        block: 'msg_1/tool/call_1',
      });
      panel().receive({ type: 'command', command: COMMANDS.chatJumpToLatest, sessionID: 'ses_a' });
      // The wrong argument for the action, and an argument too large: dropped.
      panel().receive({
        type: 'command',
        command: COMMANDS.chatJumpToLatest,
        sessionID: 'ses_a',
        text: 'x',
      });
      panel().receive({
        type: 'command',
        command: COMMANDS.chatToggleBlock,
        sessionID: 'ses_a',
        block: 'x'.repeat(2000),
      });
      await settle();
      expect(mock.executed).toEqual([
        [COMMANDS.chatCopyCode, 'ses_a', { text: 'const a = 1;' }],
        [COMMANDS.chatToggleBlock, 'ses_a', { block: 'msg_1/tool/call_1' }],
        [COMMANDS.chatJumpToLatest, 'ses_a'],
      ]);
      expect(debug.mock.calls.map(([line]) => line)).toEqual([
        'Dropped a chat editor message of type command: argument-not-allowed',
        'Dropped a chat editor message of type command: shape',
      ]);
    });

    it('Copy Code puts the code on the clipboard (SPEC-CHAT-03 AC-1); without code, the chat editor copies its focused block', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await mock.commands.get(COMMANDS.chatCopyCode)?.('ses_a', { text: 'exactly\nthis' });
      expect(mock.clipboard).toBe('exactly\nthis');
      expect(runs(panel())).toEqual([]);
      await mock.commands.get(COMMANDS.chatCopyCode)?.();
      expect(runs(panel())).toEqual([{ type: 'run', protocol: PROTOCOL, action: 'copyCode' }]);
    });

    it('has the chat editor toggle a block, show all, and jump: the named one or the focused one', async () => {
      await openers.open('ses_a');
      await openers.open('ses_b');
      panel(0).receive({ type: 'ready' });
      panel(1).receive({ type: 'ready' });
      panel(0).active = false;
      await mock.commands.get(COMMANDS.chatToggleBlock)?.('ses_a', { block: 'msg_1/tool/c' });
      await mock.commands.get(COMMANDS.chatShowAll)?.('ses_a', { block: 'msg_1/tool/c' });
      // From the Command Palette: the active chat editor, the block that has the focus.
      await mock.commands.get(COMMANDS.chatToggleBlock)?.();
      await mock.commands.get(COMMANDS.chatJumpToLatest)?.();
      expect(runs(panel(0))).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'toggleBlock', block: 'msg_1/tool/c' },
        { type: 'run', protocol: PROTOCOL, action: 'showAll', block: 'msg_1/tool/c' },
      ]);
      expect(runs(panel(1))).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'toggleBlock' },
        { type: 'run', protocol: PROTOCOL, action: 'jumpToLatest' },
      ]);
    });

    it('loads the next older page when the webview reached the top, one at a time', async () => {
      let finish = () => undefined as void;
      const loadOlder = vi.fn<(sessionID: string) => Promise<void>>(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      connection.loadOlder = loadOlder;
      store.registerOpenSessions(() => ['ses_a']);
      store.applyHistory(
        'ses_a',
        Array.from({ length: 2 }, (_, index) => ({
          id: `msg_${String(index)}`,
          type: 'user',
          text: 'x',
          time: { created: 10 - index },
        })),
        [],
        'cursor-1',
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.history).toEqual({ older: true, loadingOlder: false });
      panel().receive({ type: 'loadOlder', sessionID: 'ses_a' });
      panel().receive({ type: 'loadOlder', sessionID: 'ses_a' });
      await settle();
      expect(loadOlder.mock.calls).toEqual([['ses_a']]);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.history).toEqual({ older: true, loadingOlder: true });
      finish();
      await settle();
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).at(-1)?.history).toEqual({ older: true, loadingOlder: false });
      // Another chat editor's session, or no older page: nothing.
      panel().receive({ type: 'loadOlder', sessionID: 'ses_b' });
      await settle();
      expect(loadOlder).toHaveBeenCalledTimes(1);
    });

    it('loads the next older page from the command of the changes panel (#254): the named session or the active one', async () => {
      const loadOlder = vi.fn<(sessionID: string) => Promise<void>>(() => Promise.resolve());
      connection.loadOlder = loadOlder;
      store.registerOpenSessions(() => ['ses_a']);
      store.applyHistory(
        'ses_a',
        [{ id: 'msg_0', type: 'user', text: 'x', time: { created: 10 } }],
        [],
        'cursor-1',
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await mock.commands.get(COMMANDS.chatLoadOlder)?.('ses_a');
      await settle();
      expect(loadOlder.mock.calls).toEqual([['ses_a']]);
      await mock.commands.get(COMMANDS.chatLoadOlder)?.();
      await settle();
      expect(loadOlder).toHaveBeenCalledTimes(2);
      // A session without a chat editor: nothing.
      await mock.commands.get(COMMANDS.chatLoadOlder)?.('ses_x');
      await settle();
      expect(loadOlder).toHaveBeenCalledTimes(2);
    });
  });

  describe('restore after a reload (SPEC-INST-09)', () => {
    it('registers the serializer, restores the panel of the saved session and starts the instance', async () => {
      const restored = await mock.restorePanel('opencode.chat', {
        protocol: PROTOCOL,
        sessionID: 'ses_a',
        draft: 'half a thought',
        contextItems: [],
      });
      expect(restored.disposed).toBe(false);
      expect(restored.webview.options).toEqual({
        enableScripts: true,
        enableCommandUris: false,
        enableForms: false,
        localResourceRoots: [new Uri(`${EXT}/dist/webview`)],
      });
      expect(restored.webview.html).toContain('Content-Security-Policy');
      expect(start).toHaveBeenCalledTimes(1);
      expect(connection.loadHistory).toHaveBeenCalledWith('ses_a');
      restored.receive({ type: 'ready' });
      expect(inits(restored)[0]?.sessionID).toBe('ses_a');
      // Restored panels count as open: AC-1 reveals them.
      await openers.open('ses_a');
      expect(mock.panels).toHaveLength(1);
    });

    it('rebuilds a state of an older protocol from the store: only the session ID is read', async () => {
      const restored = await mock.restorePanel('opencode.chat', {
        protocol: 0,
        sessionID: 'ses_b',
      });
      expect(restored.disposed).toBe(false);
      restored.receive({ type: 'ready' });
      expect(inits(restored)[0]).toMatchObject({ protocol: PROTOCOL, sessionID: 'ses_b' });
    });

    it('runs Retry from a restored chat editor whose session is not loaded (start failed)', async () => {
      snapshot();
      connection.set({ state: 'disconnected' });
      const restored = await mock.restorePanel('opencode.chat', {
        protocol: PROTOCOL,
        sessionID: 'ses_a',
        draft: '',
        contextItems: [],
      });
      restored.receive({ type: 'ready' });
      expect(inits(restored)[0]).toMatchObject({
        session: { presence: 'loading' },
        connection: { state: 'disconnected', retry: true },
      });
      restored.receive({ type: 'command', command: COMMANDS.retry, sessionID: 'ses_a' });
      await settle();
      expect(mock.executed).toContainEqual([COMMANDS.retry, 'ses_a']);
      expect(debug).not.toHaveBeenCalled();
    });

    it('merges a late restored tab into the open chat editor of its session, keeping its draft', async () => {
      // The session was opened from the Sessions view while its restored tab was in the
      // background; VS Code revives that tab only when the user shows it.
      await openers.open('ses_a');
      const live = panel();
      live.receive({ type: 'ready' });
      live.setState({ active: false });
      const restored = await mock.restorePanel('opencode.chat', {
        protocol: PROTOCOL,
        sessionID: 'ses_a',
        draft: 'typed before the reload',
        contextItems: [],
      });
      expect(restored.disposed).toBe(true);
      expect(live.disposed).toBe(false);
      expect(editors.sessionIDs).toEqual(['ses_a']);
      expect(live.revealed).toEqual([[undefined, false]]);
      expect(posted(live).slice(-2)).toEqual([
        { type: 'addDraft', protocol: PROTOCOL, text: 'typed before the reload' },
        { type: 'focusInput', protocol: PROTOCOL },
      ]);
      expect(start).not.toHaveBeenCalled();
    });

    it('hands the draft of a late restored tab to a hidden chat editor once it loads', async () => {
      await openers.open('ses_a');
      const live = panel();
      live.receive({ type: 'ready' });
      live.setState({ visible: false, active: false });
      await mock.restorePanel('opencode.chat', {
        protocol: 0,
        sessionID: 'ses_a',
        draft: 'old protocol, still kept',
      });
      // The reveal shows it again; the webview loads and asks for init.
      live.receive({ type: 'ready' });
      const types = posted(live).map((message) => message.type);
      expect(types.slice(-3)).toEqual(['init', 'addDraft', 'focusInput']);
      expect(posted(live).at(-2)).toEqual({
        type: 'addDraft',
        protocol: PROTOCOL,
        text: 'old protocol, still kept',
      });
    });

    it('closes a late restored tab without a draft, and sends no draft', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const restored = await mock.restorePanel('opencode.chat', {
        protocol: PROTOCOL,
        sessionID: 'ses_a',
        draft: '  ',
        contextItems: [],
      });
      expect(restored.disposed).toBe(true);
      expect(posted(panel()).some((message) => message.type === 'addDraft')).toBe(false);
    });

    it('closes a restored panel without a valid session ID', async () => {
      for (const state of [
        undefined,
        {},
        { sessionID: 5 },
        { sessionID: '' },
        { sessionID: 'x'.repeat(257) },
        { sessionID: '../ses_a' },
      ]) {
        const restored = await mock.restorePanel('opencode.chat', state);
        expect(restored.disposed, JSON.stringify(state)).toBe(true);
      }
      expect(start).not.toHaveBeenCalled();
    });
  });

  describe('permission cards (SPEC-PERM-02, -08, SPEC-SUB-03, SPEC-PLAT-02)', () => {
    let broker: PermissionBroker;
    let replies: { sessionID: string; requestID: string; body: unknown }[];
    let answer: (() => void) | undefined;

    beforeEach(() => {
      replies = [];
      answer = undefined;
      broker = new PermissionBroker({
        store,
        client: () => ({
          replyPermission: (sessionID, requestID, body) => {
            replies.push({ sessionID, requestID, body });
            return new Promise<void>((resolve) => {
              answer = resolve;
            });
          },
        }),
        log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
        t: (text, ...args) => text.replace(/\{(\d+)\}/g, (_, i: string) => String(args[Number(i)])),
      });
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        permissions: broker,
      });
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      for (const [id, sessionID] of [
        ['per_1', 'ses_c'],
        ['per_2', 'ses_c'],
        ['per_b', 'ses_b'],
      ] as const) {
        store.applyEvent(
          ev('permission.asked', {
            id,
            sessionID,
            action: 'shell',
            resources: ['npm test'],
            save: ['npm test *'],
            source: { type: 'tool', messageID: `msg_${sessionID}`, id: `call_${id}` },
          }),
        );
      }
    });

    afterEach(() => broker.dispose());

    it('passes on only replies to a request pending in the tree of the chat editor, with the arguments of their action', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const command = (extra: Record<string, unknown>) =>
        panel().receive({ type: 'command', sessionID: 'ses_a', ...extra });
      command({ command: COMMANDS.pendingAllowOnce, request: 'per_1' });
      command({
        command: COMMANDS.pendingDeny,
        request: 'per_1',
        feedback: 'No.',
        step: ['per_1', 'per_2'],
      });
      // Another session's request, an unknown one, feedback where it does not belong, a step
      // without a request, a step that is no list of IDs: dropped.
      command({ command: COMMANDS.pendingAllowOnce, request: 'per_b' });
      command({ command: COMMANDS.pendingAllowOnce, request: 'per_9' });
      command({ command: COMMANDS.pendingAllowOnce, request: 'per_1', feedback: 'x' });
      command({ command: COMMANDS.pendingDeny, step: ['per_1'] });
      command({ command: COMMANDS.pendingDeny, request: 'per_1', step: 2 });
      command({ command: COMMANDS.chatRetry, request: 'per_1' });
      await settle();
      expect(mock.executed).toEqual([
        [COMMANDS.pendingAllowOnce, 'ses_a', { request: 'per_1' }],
        [
          COMMANDS.pendingDeny,
          'ses_a',
          { request: 'per_1', feedback: 'No.', step: ['per_1', 'per_2'] },
        ],
      ]);
      expect(debug.mock.calls.map(([line]) => line)).toEqual([
        'Dropped a chat editor message of type command: unknown-request',
        'Dropped a chat editor message of type command: unknown-request',
        'Dropped a chat editor message of type command: argument-not-allowed',
        'Dropped a chat editor message of type command: argument-not-allowed',
        'Dropped a chat editor message of type command: shape',
        'Dropped a chat editor message of type command: argument-not-allowed',
      ]);
    });

    it("answers a subagent's request on the child's route, shows the card waiting, and reports the result", async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const reply = mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', { request: 'per_1' });
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const waiting = patches(panel())
        .at(-1)
        ?.session?.pending?.find((p) => p.id === 'per_1');
      expect(waiting?.sending).toBe(true);
      expect(replies).toEqual([
        { sessionID: 'ses_c', requestID: 'per_1', body: { decision: 'once' } },
      ]);
      answer?.();
      await reply;
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'reply',
        ok: true,
      });
      // The card waits until the event says it is settled.
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const pendingNow = () => patches(panel()).at(-1)?.session?.pending ?? [];
      expect(pendingNow().find((p) => p.id === 'per_1')?.sending).toBe(true);
      store.applyEvent(
        ev('permission.replied', { sessionID: 'ses_c', requestID: 'per_1', reply: 'once' }),
      );
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(pendingNow().map((p) => p.id)).toEqual(['per_2']);
    });

    it('#98: Allow all of a card passes its requests on, and each pending one is answered once on its route; one result for all; a deny cannot carry them', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      // The two requests of the subagent's step are one card.
      const [card] = inits(panel()).at(-1)?.session.pending ?? [];
      expect(card).toMatchObject({ id: 'per_1', group: ['per_2'] });
      panel().receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingAllowOnce,
        requests: ['per_1', 'per_2'],
      });
      panel().receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingDeny,
        requests: ['per_1', 'per_2'],
      });
      await settle();
      expect(mock.executed).toEqual([
        [COMMANDS.pendingAllowOnce, 'ses_a', { requests: ['per_1', 'per_2'] }],
      ]);
      // As the command runs it, also from elsewhere: a request of another tree is skipped.
      const all = mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', {
        requests: ['per_1', 'per_2', 'per_b'],
      });
      await settle();
      expect(replies).toEqual([
        { sessionID: 'ses_c', requestID: 'per_1', body: { decision: 'once' } },
      ]);
      answer?.();
      await settle();
      answer?.();
      await all;
      expect(replies.map((reply) => reply.requestID)).toEqual(['per_1', 'per_2']);
      expect(results(panel()).filter((result) => result.action === 'reply')).toEqual([
        { type: 'result', protocol: PROTOCOL, action: 'reply', ok: true },
      ]);
      // A deny names one request and its step: `requests` alone answers nothing.
      await mock.commands.get(COMMANDS.pendingDeny)?.('ses_a', { requests: ['per_1', 'per_2'] });
      expect(replies).toHaveLength(2);
    });

    it('#98: a chat editor closed while Allow all runs: the rest is still answered, and its result goes nowhere without an error', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const all = mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', {
        requests: ['per_1', 'per_2'],
      });
      await settle();
      const before = posted(panel()).length;
      panel().dispose();
      answer?.();
      await settle();
      answer?.();
      await expect(all).resolves.toBeUndefined();
      expect(replies.map((reply) => reply.requestID)).toEqual(['per_1', 'per_2']);
      expect(posted(panel()).length).toBe(before);
    });

    it('a caller that names requests in a form that is none answers nothing, not the focused card', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const before = posted(panel()).length;
      for (const args of [
        { request: 5 },
        { request: null },
        { request: ['per_1'] },
        { requests: [5] },
        { requests: 'per_1' },
        { requests: null },
        { request: 'per_1', requests: [{}] },
      ]) {
        await mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', args);
        await mock.commands.get(COMMANDS.pendingAllowAndSave)?.('ses_a', args);
        await mock.commands.get(COMMANDS.pendingAllowForSession)?.('ses_a', args);
        await mock.commands.get(COMMANDS.pendingDeny)?.('ses_a', args);
      }
      expect(posted(panel()).slice(before)).toEqual([]);
      expect(replies).toEqual([]);
      // Without arguments, or with none of them, the focused card answers (the Command Palette).
      await mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', {});
      expect(posted(panel()).slice(before)).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'allowOnce' },
      ]);
    });

    it('confirms an Accept of a review card only from the webview message, never from command arguments (#358)', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const confirmed: unknown[] = [];
      broker.accept = (_rootID, _requestID, options) => {
        confirmed.push(options);
        return Promise.resolve({ ok: true });
      };
      // Crafted arguments of the command: the confirmations are dropped.
      await mock.commands.get(COMMANDS.pendingAccept)?.('ses_a', {
        request: 'per_1',
        unlisted: true,
        overwrite: [0, 1],
      });
      expect(confirmed).toEqual([{}]);
      // The card's own message passes them on.
      panel().receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingAccept,
        request: 'per_1',
        unlisted: true,
        overwrite: [0, 1],
      });
      await vi.waitFor(() => expect(confirmed).toHaveLength(2));
      expect(confirmed[1]).toEqual({ unlisted: true, overwrite: [0, 1] });
    });

    it('never answers a request outside the tree of the chat editor, whoever runs the command', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', { request: 'per_b' });
      // No chat editor of ses_b is open: nothing to answer from.
      await mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_b', { request: 'per_b' });
      await mock.commands.get(COMMANDS.pendingAllowAndSave)?.('ses_a', { request: 'per_x' });
      await mock.commands.get(COMMANDS.pendingAllowForSession)?.('ses_a', { request: 'per_b' });
      expect(replies).toEqual([]);
    });

    it('#86: Allow for this session passes the request or the requests of the card to the broker, and its result to the chat editor; without grants it is not offered', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      // The broker of this suite has no session grants.
      await mock.commands.get(COMMANDS.pendingAllowForSession)?.('ses_a', {
        requests: ['per_1', 'per_2'],
      });
      expect(replies).toEqual([]);
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'reply',
        ok: false,
        error: 'Allow for this session is not offered for this request.',
      });
      const calls: unknown[] = [];
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        permissions: {
          pendingIn: (rootID, requestID) => broker.pendingIn(rootID, requestID),
          reply: (...args) => broker.reply(...args),
          replyAll: (...args) => broker.replyAll(...args),
          replying: (requestID) => broker.replying(requestID),
          onDidChangeReplying: (listener) => broker.onDidChangeReplying(listener),
          allowForSession: (rootID, requestIDs) => {
            calls.push([rootID, requestIDs]);
            return Promise.resolve({ ok: true });
          },
        },
      });
      await openers.open('ses_a');
      const chat = mock.panels.at(-1) as FakeWebviewPanel;
      chat.receive({ type: 'ready' });
      chat.receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingAllowForSession,
        requests: ['per_1', 'per_2'],
      });
      await settle();
      // The webview's button runs the command with the card's requests.
      expect(mock.executed.at(-1)).toEqual([
        COMMANDS.pendingAllowForSession,
        'ses_a',
        { requests: ['per_1', 'per_2'] },
      ]);
      await mock.commands.get(COMMANDS.pendingAllowForSession)?.('ses_a', {
        requests: ['per_1', 'per_2'],
      });
      await mock.commands.get(COMMANDS.pendingAllowForSession)?.('ses_a', { request: 'per_1' });
      expect(calls).toEqual([
        ['ses_a', ['per_1', 'per_2']],
        ['ses_a', ['per_1']],
      ]);
      expect(results(chat).filter((result) => result.action === 'reply')).toEqual([
        { type: 'result', protocol: PROTOCOL, action: 'reply', ok: true },
        { type: 'result', protocol: PROTOCOL, action: 'reply', ok: true },
      ]);
      expect(replies).toEqual([]);
    });

    it('#135: the confirmation of what the card does not show goes to the broker from the webview only', async () => {
      const calls: unknown[] = [];
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        permissions: {
          pendingIn: (rootID, requestID) => broker.pendingIn(rootID, requestID),
          reply: (...args) => broker.reply(...args),
          replyAll: (...args) => {
            calls.push(args);
            return Promise.resolve({ ok: true });
          },
          replying: (requestID) => broker.replying(requestID),
          onDidChangeReplying: (listener) => broker.onDidChangeReplying(listener),
        },
      });
      await openers.open('ses_a');
      const chat = mock.panels.at(-1) as FakeWebviewPanel;
      chat.receive({ type: 'ready' });
      chat.receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingAllowOnce,
        requests: ['per_1', 'per_2'],
        unlisted: true,
      });
      await settle();
      // Straight to the broker, not through the command: a command anyone may run with any
      // arguments (a keybinding's `args`, another extension) never confirms.
      expect(mock.executed.some(([command]) => command === COMMANDS.pendingAllowOnce)).toBe(false);
      // The confirmation of Save, from the webview: the same, as `always`.
      chat.receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.pendingAllowAndSave,
        requests: ['per_2'],
        unlisted: true,
      });
      await settle();
      expect(mock.executed.some(([command]) => command === COMMANDS.pendingAllowAndSave)).toBe(
        false,
      );
      // The command with `unlisted: true`, without it, with anything but `true`, and with Save:
      // not confirmed.
      await mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', {
        requests: ['per_1', 'per_2'],
        unlisted: true,
      });
      await mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', { requests: ['per_1'] });
      await mock.commands.get(COMMANDS.pendingAllowOnce)?.('ses_a', {
        requests: ['per_1'],
        unlisted: 'yes',
      });
      await mock.commands.get(COMMANDS.pendingAllowAndSave)?.('ses_a', {
        requests: ['per_1'],
        unlisted: true,
      });
      expect(calls).toEqual([
        ['ses_a', ['per_1', 'per_2'], 'once', { unlisted: true }],
        ['ses_a', ['per_2'], 'always', { unlisted: true }],
        ['ses_a', ['per_1', 'per_2'], 'once', {}],
        ['ses_a', ['per_1'], 'once', {}],
        ['ses_a', ['per_1'], 'once', {}],
        ['ses_a', ['per_1'], 'always', {}],
      ]);
    });

    it('a deny of a step with two pending requests needs the confirmed requests', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await mock.commands.get(COMMANDS.pendingDeny)?.('ses_a', { request: 'per_1' });
      expect(replies).toEqual([]);
      expect(results(panel()).at(-1)).toMatchObject({
        action: 'reply',
        ok: false,
        error: 'The requests of this step changed. Check them and deny again.',
      });
      const deny = mock.commands.get(COMMANDS.pendingDeny)?.('ses_a', {
        request: 'per_1',
        feedback: ' Use the other file. ',
        step: ['per_2', 'per_1'],
      });
      answer?.();
      await deny;
      expect(replies).toEqual([
        {
          sessionID: 'ses_c',
          requestID: 'per_1',
          body: { decision: 'reject', message: 'Use the other file.' },
        },
      ]);
    });

    it('from the Command Palette, the chat editor answers with its focused card; Focus Next reveals the chat editor named', async () => {
      await openers.open('ses_a');
      await mock.commands.get(COMMANDS.pendingFocusNext)?.('ses_a');
      panel().receive({ type: 'ready' });
      const before = posted(panel()).length;
      await mock.commands.get(COMMANDS.pendingAllowOnce)?.();
      await mock.commands.get(COMMANDS.pendingAllowForSession)?.();
      await mock.commands.get(COMMANDS.pendingAllowAndSave)?.();
      await mock.commands.get(COMMANDS.pendingDeny)?.();
      panel().setState({ active: false });
      await mock.commands.get(COMMANDS.pendingFocusNext)?.('ses_a');
      expect(posted(panel()).slice(before - 1)).toEqual([
        // After the init: the focus asked for before the webview was ready.
        { type: 'run', protocol: PROTOCOL, action: 'focusNext' },
        { type: 'run', protocol: PROTOCOL, action: 'allowOnce' },
        { type: 'run', protocol: PROTOCOL, action: 'allowForSession' },
        { type: 'run', protocol: PROTOCOL, action: 'allowAndSave' },
        { type: 'run', protocol: PROTOCOL, action: 'deny' },
        { type: 'run', protocol: PROTOCOL, action: 'focusNext' },
      ]);
      expect(panel().active).toBe(true);
      expect(replies).toEqual([]);
      // #457: Focus Next on the active chat editor (a key pressed in another part of VS Code)
      // reveals it with the focus too: the page takes the focus only once it has it.
      const revealed = panel().revealed.length;
      await mock.commands.get(COMMANDS.pendingFocusNext)?.();
      expect(panel().revealed.slice(revealed)).toEqual([[undefined, false]]);
      expect(posted(panel()).at(-1)).toEqual({
        type: 'run',
        protocol: PROTOCOL,
        action: 'focusNext',
      });
    });

    describe("the link on a subagent's card (opencode.pending.openRequester, SPEC-SUB-03, #304)", () => {
      const warnings = () =>
        mock.notifications.filter((each) => each.kind === 'warning').map((each) => each.message);
      const openRequester = (id: unknown, args: unknown) =>
        mock.commands.get(COMMANDS.pendingOpenRequester)?.(id, args);
      /** What the host asked VS Code to open: the calls of `opencode.subagent.open`. */
      const opened = () => mock.executed.filter(([command]) => command === COMMANDS.subagentOpen);

      // SPEC-SUB-03 AC-3
      it('the webview names the card only: the host opens the subagent of its own pending request, for the session of the chat', async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        panel().receive({
          type: 'command',
          command: COMMANDS.pendingOpenRequester,
          sessionID: 'ses_a',
          card: 'per_1',
        });
        await settle();
        expect(mock.executed).toContainEqual([
          COMMANDS.pendingOpenRequester,
          'ses_a',
          { card: 'per_1' },
        ]);
        await openRequester('ses_a', { card: 'per_1' });
        expect(opened()).toEqual([
          [COMMANDS.subagentOpen, { sessionID: 'ses_a', childID: 'ses_c' }],
        ]);
        // Any other key of the arguments is never read: not a child, not a session.
        await openRequester('ses_a', { card: 'per_2', childID: 'ses_b', sessionID: 'ses_b' });
        expect(opened()[1]).toEqual([
          COMMANDS.subagentOpen,
          { sessionID: 'ses_a', childID: 'ses_c' },
        ]);
        expect(warnings()).toEqual([]);
      });

      it('a forged, unknown, answered or foreign card opens nothing, and the webview message is dropped', async () => {
        store.applyEvent(
          ev('permission.asked', {
            id: 'per_own',
            sessionID: 'ses_a',
            action: 'read',
            resources: [],
          }),
        );
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        // From the webview: a session ID in place of a card, another tree's card, an unknown one, a
        // card with another action's argument, a card that is no ID.
        const post = (extra: Record<string, unknown>) =>
          panel().receive({ type: 'command', sessionID: 'ses_a', ...extra });
        post({ command: COMMANDS.pendingOpenRequester, card: 'ses_c' });
        post({ command: COMMANDS.pendingOpenRequester, card: 'per_b' });
        post({ command: COMMANDS.pendingOpenRequester, card: 'per_9' });
        post({ command: COMMANDS.pendingOpenRequester, card: 'per_1', request: 'per_1' });
        post({ command: COMMANDS.pendingOpenRequester, card: 5 });
        post({ command: COMMANDS.pendingAllowOnce, request: 'per_1', card: 'per_1' });
        await settle();
        expect(mock.executed).toEqual([]);
        // Through the command itself, whoever calls it: the same.
        const forged: [unknown, unknown][] = [
          ['ses_a', { card: 'ses_c' }],
          ['ses_a', { card: 'per_b' }],
          ['ses_a', { card: 'per_9' }],
          // The session's own request has no subagent to open.
          ['ses_a', { card: 'per_own' }],
          // The tree of the chat is the one named; another chat editor's request is not in it.
          ['ses_c', { card: 'per_own' }],
          ['ses_a', { card: ['per_1'] }],
          ['ses_a', { card: '' }],
          ['ses_a', {}],
          ['ses_a', 'per_1'],
          ['ses_a', undefined],
          ['ses_unknown', { card: 'per_1' }],
        ];
        for (const [id, args] of forged) {
          expect(await openRequester(id, args), JSON.stringify(args)).toBe(false);
        }
        expect(opened()).toEqual([]);
        // A call that names a card of an open chat editor, and is refused, says so (5 of them); the
        // card is never logged.
        expect(warnings()).toEqual(
          Array.from({ length: 5 }, () => 'No subagent of this chat has this request pending.'),
        );
        expect(JSON.stringify(debug.mock.calls)).not.toContain('per_');
        // An answered request is gone: nothing to open.
        store.applyEvent(ev('permission.replied', { sessionID: 'ses_c', requestID: 'per_1' }));
        expect(await openRequester('ses_a', { card: 'per_1' })).toBe(false);
        expect(opened()).toEqual([]);
      });
    });
  });

  describe('form cards (SPEC-PERM-05, SPEC-SUB-03, SPEC-PLAT-02)', () => {
    let forms: FormBroker;
    let replies: { kind: string; sessionID: string; formID: string; value: unknown }[];
    let respond: ((error?: Error) => void) | undefined;

    beforeEach(() => {
      replies = [];
      respond = undefined;
      const call = (kind: string, sessionID: string, formID: string, value: unknown) => {
        replies.push({ kind, sessionID, formID, value });
        return new Promise<void>((resolve, reject) => {
          respond = (error) => (error === undefined ? resolve() : reject(error));
        });
      };
      forms = new FormBroker({
        store,
        client: () => ({
          replyForm: (sessionID, formID, answer) => call('reply', sessionID, formID, answer),
          cancelForm: (sessionID, formID, reason) => call('cancel', sessionID, formID, reason),
        }),
        log: { debug: () => undefined, warn: () => undefined },
        t: (text, ...args) => text.replace(/\{(\d+)\}/g, (_, i: string) => String(args[Number(i)])),
      });
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        forms,
      });
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      for (const [id, sessionID] of [
        ['frm_1', 'ses_c'],
        ['frm_b', 'ses_b'],
      ] as const) {
        store.applyEvent(
          ev('form.created', {
            form: {
              id,
              sessionID,
              title: 'Questions',
              fields: [{ key: 'q0', type: 'string', title: 'Pick', custom: true }],
              metadata: { kind: 'question', tool: { messageID: `msg_${sessionID}`, id: 'call_q' } },
            },
          }),
        );
      }
    });

    afterEach(() => forms.dispose());

    it('passes on only answers to a form pending in the tree of the chat editor, with the arguments of their action', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const command = (extra: Record<string, unknown>) =>
        panel().receive({ type: 'command', sessionID: 'ses_a', ...extra });
      command({ command: COMMANDS.pendingSubmitForm, form: 'frm_1', answer: { q0: 'B' } });
      command({ command: COMMANDS.pendingDismissForm, form: 'frm_1', reason: 'Later' });
      // Another tree's form, an unknown one, an answer to Dismiss, a reason to Submit: dropped.
      command({ command: COMMANDS.pendingSubmitForm, form: 'frm_b', answer: {} });
      command({ command: COMMANDS.pendingSubmitForm, form: 'frm_9', answer: {} });
      command({ command: COMMANDS.pendingDismissForm, form: 'frm_1', answer: {} });
      command({ command: COMMANDS.pendingSubmitForm, form: 'frm_1', answer: {}, reason: 'x' });
      await settle();
      expect(mock.executed).toEqual([
        [COMMANDS.pendingSubmitForm, 'ses_a', { form: 'frm_1', answer: { q0: 'B' } }],
        [COMMANDS.pendingDismissForm, 'ses_a', { form: 'frm_1', reason: 'Later' }],
      ]);
      expect(debug.mock.calls.map(([line]) => line)).toEqual([
        'Dropped a chat editor message of type command: unknown-request',
        'Dropped a chat editor message of type command: unknown-request',
        'Dropped a chat editor message of type command: argument-not-allowed',
        'Dropped a chat editor message of type command: argument-not-allowed',
      ]);
    });

    it("answers a subagent's form on the child's route, shows the card waiting, and reports the field OpenCode refused", async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const submit = mock.commands.get(COMMANDS.pendingSubmitForm)?.('ses_a', {
        form: 'frm_1',
        answer: { q0: 'B' },
      });
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const card = () =>
        (patches(panel()).at(-1)?.session?.pending ?? []).find((p) => p.id === 'frm_1');
      expect(card()?.sending).toBe(true);
      expect(replies).toEqual([
        { kind: 'reply', sessionID: 'ses_c', formID: 'frm_1', value: { q0: 'B' } },
      ]);
      respond?.(
        new OpenCodeError(
          400,
          'FormInvalidAnswerError',
          'Expected string array for form field: q0',
          {},
        ),
      );
      await submit;
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'form',
        ok: false,
        error: 'OpenCode did not accept this answer: Expected string array for form field: q0',
        form: 'frm_1',
        field: 'q0',
      });
      const dismiss = mock.commands.get(COMMANDS.pendingDismissForm)?.('ses_a', { form: 'frm_1' });
      respond?.();
      await dismiss;
      expect(replies.at(-1)).toEqual({
        kind: 'cancel',
        sessionID: 'ses_c',
        formID: 'frm_1',
        value: undefined,
      });
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'form',
        ok: true,
        form: 'frm_1',
      });
    });

    it('from the Command Palette, the chat editor answers with its focused card', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const before = posted(panel()).length;
      await mock.commands.get(COMMANDS.pendingSubmitForm)?.();
      await mock.commands.get(COMMANDS.pendingDismissForm)?.();
      expect(posted(panel()).slice(before)).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'submitForm' },
        { type: 'run', protocol: PROTOCOL, action: 'dismissForm' },
      ]);
      // A form that is no ID, or an answer that is none: nothing goes.
      await mock.commands.get(COMMANDS.pendingSubmitForm)?.('ses_a', { form: 1 });
      await mock.commands.get(COMMANDS.pendingSubmitForm)?.('ses_a', {
        form: 'frm_1',
        answer: 'B',
      });
      expect(replies).toEqual([]);
    });

    it("the link on a subagent's question opens the subagent of the form in the store; another tree's form and an unknown one open nothing (SPEC-SUB-03, #304)", async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const post = (card: string) =>
        panel().receive({
          type: 'command',
          command: COMMANDS.pendingOpenRequester,
          sessionID: 'ses_a',
          card,
        });
      post('frm_1');
      post('frm_b');
      post('frm_9');
      await settle();
      expect(mock.executed).toEqual([[COMMANDS.pendingOpenRequester, 'ses_a', { card: 'frm_1' }]]);
      mock.executed.length = 0;
      await mock.commands.get(COMMANDS.pendingOpenRequester)?.('ses_a', { card: 'frm_1' });
      await mock.commands.get(COMMANDS.pendingOpenRequester)?.('ses_a', { card: 'frm_b' });
      expect(mock.executed).toEqual([
        [COMMANDS.subagentOpen, { sessionID: 'ses_a', childID: 'ses_c' }],
      ]);
      // The form was answered: the card is gone, so is the link.
      store.applyEvent(ev('form.replied', { sessionID: 'ses_c', id: 'frm_1' }));
      mock.executed.length = 0;
      await mock.commands.get(COMMANDS.pendingOpenRequester)?.('ses_a', { card: 'frm_1' });
      expect(mock.executed).toEqual([]);
      expect(replies).toEqual([]);
    });
  });

  describe('approval mode (SPEC-PERM-01, -04)', () => {
    let modes: Map<string, 'asConfigured' | 'unattended'>;
    let intents: Map<string, 'asConfigured' | 'unattended'>;
    let pending: number;
    let outcome: { ok: true } | { ok: false; error: string; failed: number };
    let sets: [string, string][];
    let widenedListener: ((ids: readonly string[]) => void) | undefined;
    /** The sessions OpenCode has unattended without this workspace's choice. */
    let elsewhere: Set<string>;

    beforeEach(() => {
      editors.dispose();
      modes = new Map();
      intents = new Map();
      elsewhere = new Set();
      pending = 0;
      outcome = { ok: true };
      sets = [];
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        approval: {
          mode: (id) => modes.get(id) ?? 'asConfigured',
          intent: (id) => intents.get(id) ?? modes.get(id) ?? 'asConfigured',
          pendingAt: () => pending,
          set: (id, mode) => {
            sets.push([id, mode]);
            intents.delete(id);
            if (outcome.ok) modes.set(id, mode);
            return Promise.resolve(outcome);
          },
          setElsewhere: (id) => elsewhere.has(id),
          widenedAfterError: (id) => id === 'ses_failed',
          onDidWidenElsewhere: (listener) => {
            widenedListener = listener;
            return { dispose: () => undefined };
          },
        },
      });
    });

    /** The picker's option, as the webview sends it: the host runs the command with the mode. */
    const fromPicker = (mode: string) =>
      panel().receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSetApprovalMode,
        mode,
      });
    /** The command as the host runs it for the picker (the stand-in runs no command). */
    const pick = (mode: string) =>
      mock.commands.get(COMMANDS.sessionSetApprovalMode)?.('ses_a', { mode });
    const approval = () => {
      const session = [...posted(panel())]
        .reverse()
        .find(
          (message) => (message.type === 'init' || message.type === 'patch') && message.session,
        );
      return session && 'session' in session ? session.session?.approval : undefined;
    };

    it('sends the mode of a known session with the view; a picked mode is set at once without pending requests', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session.approval).toBe('asConfigured');
      fromPicker('unattended');
      await settle();
      expect(mock.executed).toEqual([
        [COMMANDS.sessionSetApprovalMode, 'ses_a', { mode: 'unattended' }],
      ]);
      void pick('unattended');
      await settle();
      expect(sets).toEqual([['ses_a', 'unattended']]);
      expect(mock.notifications).toEqual([]);
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'approval',
        ok: true,
      });
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(approval()).toBe('unattended');
    });

    it('asks first when unattended would approve pending requests: 1 and 30; Cancel keeps the mode', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      for (const [count, question] of [
        [1, 'Approve 1 pending request now?'],
        [30, 'Approve 30 pending requests now?'],
      ] as const) {
        pending = count;
        mock.notifications.length = 0;
        mock.answer = () => undefined;
        pick('unattended');
        await settle();
        expect(mock.notifications.map((each) => [each.kind, each.message])).toEqual([
          ['warning', question],
        ]);
        expect(mock.notifications[0]?.items).toEqual([
          {
            modal: true,
            detail:
              'Unattended approves every permission request of this session and its subagents once, automatically: the pending ones, and new ones that arrive while this dialog is open. Deny rules of OpenCode stay.',
          },
          'Approve and run unattended',
        ]);
        expect(sets).toEqual([]);
      }
      mock.answer = (_, items) => items.at(-1);
      await pick('unattended');
      await settle();
      expect(sets).toEqual([['ses_a', 'unattended']]);
    });

    it('back to "as configured" never asks; the same mode again does nothing; a value that is no mode is dropped', async () => {
      modes.set('ses_a', 'unattended');
      pending = 3;
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await pick('unattended');
      fromPicker('always');
      await settle();
      expect(mock.executed).toEqual([]);
      await mock.commands.get(COMMANDS.sessionSetApprovalMode)?.('ses_a', { mode: 'never' });
      expect(sets).toEqual([]);
      await pick('asConfigured');
      await settle();
      expect(sets).toEqual([['ses_a', 'asConfigured']]);
      expect(mock.notifications).toEqual([]);
    });

    it('from the Command Palette: a Quick Pick of the modes for the active chat editor, the current one marked; Escape sets nothing', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      mock.pick = () => undefined;
      await mock.commands.get(COMMANDS.sessionSetApprovalMode)?.();
      expect(mock.quickPicks).toHaveLength(1);
      expect(mock.quickPicks[0]?.options).toEqual({ placeHolder: 'Approval mode' });
      expect(
        (mock.quickPicks[0]?.items as { label: string; description?: string }[]).map((item) => [
          item.label,
          item.description,
        ]),
      ).toEqual([
        ['As configured', 'current'],
        ['Unattended', undefined],
      ]);
      expect(sets).toEqual([]);
      mock.pick = (items) => items[1];
      await mock.commands.get(COMMANDS.sessionSetApprovalMode)?.();
      expect(sets).toEqual([['ses_a', 'unattended']]);
    });

    it('a switch back while the switch to unattended is still being written: the Quick Pick marks the wanted mode and sets "as configured"', async () => {
      // The write of unattended is on its way: OpenCode does not have it yet.
      intents.set('ses_a', 'unattended');
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(approval()).toBe('asConfigured');
      mock.pick = (items) => items[0];
      await mock.commands.get(COMMANDS.sessionSetApprovalMode)?.();
      expect(
        (mock.quickPicks[0]?.items as { label: string; description?: string }[]).map((item) => [
          item.label,
          item.description,
        ]),
      ).toEqual([
        ['As configured', undefined],
        ['Unattended', 'current'],
      ]);
      expect(sets).toEqual([['ses_a', 'asConfigured']]);
      // The picker of the webview too: "as configured", which it shows, is a switch.
      intents.set('ses_a', 'unattended');
      void pick('asConfigured');
      await settle();
      // Unattended again is none: its write is on its way.
      intents.set('ses_a', 'unattended');
      void pick('unattended');
      await settle();
      expect(sets).toEqual([
        ['ses_a', 'asConfigured'],
        ['ses_a', 'asConfigured'],
      ]);
    });

    it('made unattended outside this window: one warning per session; "Allow unattended" asks when requests are pending, then sets it; "Set as configured" writes it; dismissing changes nothing', async () => {
      const message =
        '"Fix the build" was set to unattended outside this window. Its requests are not approved automatically.';
      elsewhere.add('ses_a');
      // Dismissed: nothing.
      mock.answer = () => undefined;
      widenedListener?.(['ses_a']);
      await settle();
      expect(mock.notifications).toEqual([
        { kind: 'warning', message, items: ['Allow unattended', 'Set as configured'] },
      ]);
      expect(sets).toEqual([]);
      // Set as configured.
      mock.answer = (_, items) =>
        items.includes('Set as configured') ? 'Set as configured' : undefined;
      widenedListener?.(['ses_a']);
      await settle();
      expect(sets).toEqual([['ses_a', 'asConfigured']]);
      // Allow unattended, nothing pending: no question.
      mock.notifications.length = 0;
      mock.answer = (_, items) =>
        items.includes('Allow unattended') ? 'Allow unattended' : undefined;
      widenedListener?.(['ses_a']);
      await settle();
      expect(mock.notifications.map((each) => each.message)).toEqual([message]);
      expect(sets.at(-1)).toEqual(['ses_a', 'unattended']);
      // Allow unattended with 2 pending: the confirmation first; Cancel keeps it as it was.
      pending = 2;
      sets = [];
      mock.notifications.length = 0;
      widenedListener?.(['ses_a']);
      await settle();
      expect(mock.notifications.map((each) => each.message)).toEqual([
        message,
        'Approve 2 pending requests now?',
      ]);
      expect(sets).toEqual([]);
      mock.answer = (_, items) =>
        items.includes('Allow unattended') ? 'Allow unattended' : items.at(-1);
      widenedListener?.(['ses_a']);
      await settle();
      expect(sets).toEqual([['ses_a', 'unattended']]);
      // A failed write says so.
      outcome = { ok: false, error: 'boom', failed: 1 };
      mock.notifications.length = 0;
      widenedListener?.(['ses_a']);
      await settle();
      expect(mock.notifications.at(-1)).toMatchObject({
        kind: 'error',
        message: 'The approval mode was not saved, the session stays as configured: boom',
      });
    });

    it('made unattended outside this window: "Allow unattended" does nothing if, when clicked, the session is no longer set elsewhere; a subagent is named after its root', async () => {
      mock.answer = (_, items) =>
        items.includes('Allow unattended') ? 'Allow unattended' : undefined;
      widenedListener?.(['ses_a']);
      await settle();
      expect(sets).toEqual([]);
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_sub', parentID: 'ses_a', agent: 'explore' }),
      );
      mock.notifications.length = 0;
      mock.answer = () => undefined;
      widenedListener?.(['ses_sub']);
      await settle();
      expect(mock.notifications.map((each) => each.message)).toEqual([
        '"Fix the build (explore)" was set to unattended outside this window. Its requests are not approved automatically.',
      ]);
    });

    it('"As configured" from the Quick Pick or the picker for a session made unattended elsewhere writes it; otherwise it is no switch', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      void pick('asConfigured');
      await settle();
      expect(sets).toEqual([]);
      elsewhere.add('ses_a');
      void pick('asConfigured');
      await settle();
      mock.pick = (items) => items[0];
      await mock.commands.get(COMMANDS.sessionSetApprovalMode)?.();
      expect(sets).toEqual([
        ['ses_a', 'asConfigured'],
        ['ses_a', 'asConfigured'],
      ]);
    });

    it('made unattended after a switch reported an error: the warning says it probably came from that switch', async () => {
      mock.answer = () => undefined;
      store.applyEvent(ev('session.created', { sessionID: 'ses_failed', title: 'Deploy' }));
      widenedListener?.(['ses_failed']);
      await settle();
      expect(mock.notifications).toEqual([
        {
          kind: 'warning',
          message:
            '"Deploy" was set to unattended after the switch reported an error, probably by that switch. Its requests are not approved automatically.',
          items: ['Allow unattended', 'Set as configured'],
        },
      ]);
    });

    it('made unattended outside this window: 1 to 3 sessions get a warning each, 4 and 200 one without actions', async () => {
      mock.answer = () => undefined;
      for (const id of ['ses_b', 'ses_c', 'ses_d']) {
        store.applyEvent(ev('session.created', { sessionID: id, title: `Task ${id}` }));
      }
      widenedListener?.(['ses_a', 'ses_b', 'ses_c']);
      await settle();
      expect(mock.notifications.map((each) => each.items)).toEqual([
        ['Allow unattended', 'Set as configured'],
        ['Allow unattended', 'Set as configured'],
        ['Allow unattended', 'Set as configured'],
      ]);
      for (const count of [4, 200]) {
        mock.notifications.length = 0;
        widenedListener?.(Array.from({ length: count }, (_, index) => `ses_${String(index)}`));
        await settle();
        expect(mock.notifications).toEqual([
          {
            kind: 'warning',
            message: `${String(count)} sessions were set to unattended outside this window. Their requests are not approved automatically; set a session to unattended here to allow it.`,
            items: [],
          },
        ]);
      }
      expect(sets).toEqual([]);
    });
    it('without a chat editor the Command Palette says where to set it', async () => {
      await mock.commands.get(COMMANDS.sessionSetApprovalMode)?.();
      expect(mock.notifications.map((each) => each.message)).toEqual([
        'Open the chat editor of a session to set its approval mode.',
      ]);
      expect(sets).toEqual([]);
    });

    it('a write that failed: the error says what holds, in the words of the connection', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      outcome = { ok: false, error: 'boom', failed: 1 };
      await pick('unattended');
      await settle();
      expect(results(panel()).at(-1)).toMatchObject({
        action: 'approval',
        ok: false,
        error: 'The approval mode was not saved, the session stays as configured: boom',
      });
      modes.set('ses_a', 'unattended');
      connection.set({ state: 'disconnected' } as never);
      await pick('asConfigured');
      await settle();
      expect(results(panel()).at(-1)).toMatchObject({
        action: 'approval',
        ok: false,
        error:
          'This window approves nothing of this session automatically, also after a reload. It is not saved in OpenCode yet and is written again when the window reconnects: Not connected to OpenCode.',
      });
    });
  });

  describe('review mode (SPEC-CHG-11, FR-CHG-12, #229)', () => {
    let modes: Map<string, 'perChange' | 'perTask' | 'none'>;
    let intents: Map<string, 'perChange' | 'perTask' | 'none'>;
    let outcome: { ok: true } | { ok: false; error: string; failed: number };
    let sets: [string, string][];
    let defaultListener: (() => void) | undefined;

    beforeEach(() => {
      editors.dispose();
      modes = new Map();
      intents = new Map();
      outcome = { ok: true };
      sets = [];
      defaultListener = undefined;
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        reviewMode: {
          mode: (id) => modes.get(id) ?? 'perTask',
          intent: (id) => intents.get(id) ?? modes.get(id) ?? 'perTask',
          // `modes` holds the sessions with a mode of their own: the others follow the default.
          needsWrite: (id, mode) => (intents.get(id) ?? modes.get(id)) !== mode,
          set: (id, mode) => {
            sets.push([id, mode]);
            if (outcome.ok) modes.set(id, mode);
            return Promise.resolve(outcome);
          },
          onDidChange: (listener) => {
            defaultListener = listener;
            return { dispose: () => undefined };
          },
        },
      });
    });

    /** The picker's option, as the webview sends it: the host runs the command with the mode. */
    const fromPicker = (reviewMode: unknown) =>
      panel().receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.sessionSetReviewMode,
        reviewMode,
      });
    /** The command as the host runs it for the picker (the stand-in runs no command). */
    const pick = (reviewMode: unknown) =>
      mock.commands.get(COMMANDS.sessionSetReviewMode)?.('ses_a', { reviewMode });
    const review = () => {
      const last = [...posted(panel())]
        .reverse()
        .find(
          (message) => (message.type === 'init' || message.type === 'patch') && message.session,
        );
      return last && 'session' in last ? last.session?.review : undefined;
    };

    it('sends the mode of a known session with the view (AC-1); the picker runs the command with it, and a pick sets it without asking', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session.review).toBe('perTask');
      fromPicker('none');
      await settle();
      expect(mock.executed).toEqual([
        [COMMANDS.sessionSetReviewMode, 'ses_a', { reviewMode: 'none' }],
      ]);
      void pick('none');
      await settle();
      expect(sets).toEqual([['ses_a', 'none']]);
      expect(mock.notifications).toEqual([]);
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'review',
        ok: true,
      });
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(review()).toBe('none');
    });

    it('a session that says "none" opens as "none" (AC-3, after a reload)', async () => {
      modes.set('ses_a', 'none');
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session.review).toBe('none');
    });

    it('sends no mode without the review control: no picker', async () => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
      });
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session.review).toBeUndefined();
      // The command does nothing without the control.
      expect(
        await mock.commands.get(COMMANDS.sessionSetReviewMode)?.('ses_a', { reviewMode: 'none' }),
      ).toBeUndefined();
      expect(sets).toEqual([]);
    });

    it('the same mode again does nothing for a session that has it of its own; a value that is no review mode is dropped, also another case and the approval modes', async () => {
      modes.set('ses_a', 'perTask');
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await pick('perTask');
      for (const value of ['PerChange', 'unattended', 'asConfigured', '', 1, null, {}, ['none']]) {
        await pick(value);
      }
      fromPicker('PerChange');
      await settle();
      expect(sets).toEqual([]);
      expect(mock.executed).toEqual([]);
      // A switch that is on its way: a pick of its mode is none, one of the other mode is a switch.
      intents.set('ses_a', 'none');
      await pick('none');
      expect(sets).toEqual([]);
      await pick('perTask');
      expect(sets).toEqual([['ses_a', 'perTask']]);
    });

    it('a session that follows the default is written when its own mode is picked, also the default: a mode you chose stays when the setting changes', async () => {
      // No mode of its own: it shows "per task", the default.
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session.review).toBe('perTask');
      await pick('perTask');
      expect(sets).toEqual([['ses_a', 'perTask']]);
      // Now it has one: the same pick is none.
      await pick('perTask');
      expect(sets).toEqual([['ses_a', 'perTask']]);
    });

    it('only for a session with an open chat editor and a known session', async () => {
      await pick('none');
      await mock.commands.get(COMMANDS.sessionSetReviewMode)?.('ses_unknown', {
        reviewMode: 'none',
      });
      expect(sets).toEqual([]);
    });

    it('from the Command Palette: a Quick Pick of the three modes for the active chat editor, the strictest first, the current one marked; Escape sets nothing', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      mock.pick = () => undefined;
      await mock.commands.get(COMMANDS.sessionSetReviewMode)?.();
      expect(mock.quickPicks).toHaveLength(1);
      expect(mock.quickPicks[0]?.options).toEqual({ placeHolder: 'Review mode' });
      expect(
        (mock.quickPicks[0]?.items as { label: string; description?: string }[]).map((item) => [
          item.label,
          item.description,
        ]),
      ).toEqual([
        ['Per change', undefined],
        ['Per task', 'current'],
        ['No review', undefined],
      ]);
      expect(sets).toEqual([]);
      mock.pick = (items) => items[2];
      await mock.commands.get(COMMANDS.sessionSetReviewMode)?.();
      expect(sets).toEqual([['ses_a', 'none']]);
      mock.pick = (items) => items[0];
      await mock.commands.get(COMMANDS.sessionSetReviewMode)?.();
      expect(sets).toEqual([
        ['ses_a', 'none'],
        ['ses_a', 'perChange'],
      ]);
    });

    it('"per change" from the picker sets it, and the view says so (#360)', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      fromPicker('perChange');
      await settle();
      expect(mock.executed).toEqual([
        [COMMANDS.sessionSetReviewMode, 'ses_a', { reviewMode: 'perChange' }],
      ]);
      await pick('perChange');
      await settle();
      expect(sets).toEqual([['ses_a', 'perChange']]);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(review()).toBe('perChange');
    });

    it('without a chat editor the Command Palette says where to set it', async () => {
      await mock.commands.get(COMMANDS.sessionSetReviewMode)?.();
      expect(mock.notifications.map((each) => each.message)).toEqual([
        'Open the chat editor of a session to set its review mode.',
      ]);
      expect(sets).toEqual([]);
    });

    it('a write that failed: the picker keeps the mode OpenCode has, and the error says so, also without a connection', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      outcome = { ok: false, error: 'boom', failed: 2 };
      await pick('none');
      await settle();
      expect(results(panel()).at(-1)).toMatchObject({
        action: 'review',
        ok: false,
        error: 'The review mode was not saved: boom',
      });
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(review()).toBe('perTask');
      connection.set({ state: 'disconnected' } as never);
      await pick('none');
      await settle();
      expect(results(panel()).at(-1)).toMatchObject({
        action: 'review',
        ok: false,
        error: 'The review mode was not saved: Not connected to OpenCode.',
      });
    });

    it('a change of the default shows in the open chat editors: they are drawn again', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(defaultListener).toBeDefined();
      const before = posted(panel()).length;
      modes.set('ses_a', 'none');
      defaultListener?.();
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(posted(panel()).length).toBeGreaterThan(before);
      expect(review()).toBe('none');
    });
  });

  describe('the warning of saved edit approvals (SPEC-PERM-06, #360)', () => {
    let views: Map<string, ViewSavedEdits>;
    let changed: (() => void) | undefined;
    let disposed: boolean;
    let shown: string[];
    const savedOf = () => {
      const view = [...posted(panel())]
        .reverse()
        .find((message) => message.type === 'init' || message.type === 'patch');
      return view && 'session' in view ? view.session?.savedEdits : undefined;
    };
    const set = (id: string, view: ViewSavedEdits | undefined) => {
      if (view) views.set(id, view);
      else views.delete(id);
      changed?.();
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
    };

    beforeEach(() => {
      editors.dispose();
      views = new Map();
      changed = undefined;
      disposed = false;
      shown = [];
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        savedEdits: {
          view: (id) => views.get(id),
          shown: (id) => shown.push(id),
          onDidChange: (listener) => {
            changed = listener;
            return {
              dispose: () => {
                disposed = true;
              },
            };
          },
        },
      });
    });

    it('sends nothing without saved edit approvals, then 1, 30, 10,000 among the first, and a failed read, as the host reads them', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session).not.toHaveProperty('savedEdits');
      for (const count of [1, 30, 2000]) {
        set('ses_a', { state: 'found', count });
        expect(savedOf()).toEqual({ state: 'found', count });
      }
      set('ses_a', { state: 'found', count: 10_000, first: 10_000 });
      expect(savedOf()).toEqual({ state: 'found', count: 10_000, first: 10_000 });
      set('ses_a', { state: 'failed' });
      expect(savedOf()).toEqual({ state: 'failed' });
      // Another session's warning is not this chat's.
      set('ses_b', { state: 'found', count: 3 });
      expect(savedOf()).toEqual({ state: 'failed' });
      // Removed: the warning goes.
      set('ses_a', undefined);
      expect(savedOf()).toBeUndefined();
      expect(patches(panel()).at(-1)?.session).not.toHaveProperty('savedEdits');
    });

    it('asks for a read when a chat editor opens visible or becomes visible again, never when it hides (review 1)', async () => {
      await openers.open('ses_a');
      expect(shown.length).toBeGreaterThan(0);
      expect(new Set(shown)).toEqual(new Set(['ses_a']));
      const opened = shown.length;
      panel().setState({ visible: false });
      expect(shown).toHaveLength(opened);
      panel().setState({ visible: true });
      expect(shown).toHaveLength(opened + 1);
    });

    it('the listener goes with the editors', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      editors.dispose();
      expect(disposed).toBe(true);
    });
  });

  describe('session grants button (SPEC-PERM-09, #177)', () => {
    let counts: Map<string, number>;
    let changed: ((sessionID: string) => void) | undefined;
    let disposed: boolean;
    const grantsOf = () => {
      const view = [...posted(panel())]
        .reverse()
        .find((message) => message.type === 'init' || message.type === 'patch');
      return view && 'session' in view ? view.session?.grants : undefined;
    };
    /** Grants a session got (or lost) in this window, as `SessionGrants` tells. */
    const set = (id: string, count: number) => {
      counts.set(id, count);
      changed?.(id);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
    };

    beforeEach(() => {
      editors.dispose();
      counts = new Map();
      changed = undefined;
      disposed = false;
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        grants: {
          count: (id) => ({ patterns: counts.get(id) ?? 0 }),
          onDidChange: (listener) => {
            changed = listener;
            return {
              dispose: () => {
                disposed = true;
              },
            };
          },
        },
      });
    });

    it('sends no count at 0, then the count of the session and its subagents as grants come and go: 1, n, very large', async () => {
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a', title: 'Child' }),
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())[0]?.session).not.toHaveProperty('grants');
      set('ses_a', 1);
      expect(grantsOf()).toBe(1);
      set('ses_c', 4);
      expect(grantsOf()).toBe(5);
      // Another session's grants are not this chat's.
      set('ses_b', 7);
      expect(grantsOf()).toBe(5);
      set('ses_a', 10_000);
      expect(grantsOf()).toBe(10_004);
      // Revoked: the button goes with the last grant.
      set('ses_a', 0);
      set('ses_c', 0);
      expect(grantsOf()).toBeUndefined();
      expect(patches(panel()).at(-1)?.session).not.toHaveProperty('grants');
    });

    it('a grant of a session no chat editor shows sends nothing; the listener goes with the editors', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      const before = posted(panel()).length;
      set('ses_b', 3);
      expect(posted(panel())).toHaveLength(before);
      editors.dispose();
      expect(disposed).toBe(true);
    });
  });

  describe("a subagent's chat editor (SPEC-SUB-06, FR-SUB-02, -03, #299)", () => {
    /** ses_a > ses_c > ses_g, ses_b a main session of another tree, ses_x its subagent. */
    beforeEach(() => {
      store.applyEvent(
        ev('session.created', {
          sessionID: 'ses_c',
          parentID: 'ses_a',
          title: 'Look around',
          agent: 'explore',
        }),
      );
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_g', parentID: 'ses_c', title: 'Deeper' }),
      );
      store.applyEvent(
        ev('session.created', { sessionID: 'ses_x', parentID: 'ses_b', title: 'Other tree' }),
      );
    });
    const open = (args: unknown) => mock.commands.get(COMMANDS.subagentOpen)?.(args);
    const warnings = () =>
      mock.notifications.filter((each) => each.kind === 'warning').map((each) => each.message);

    it('opens a direct subagent and a deeper one of the session it names, focusing the input box', async () => {
      expect(await open({ sessionID: 'ses_a', childID: 'ses_c' })).toBe(true);
      expect(mock.panels).toHaveLength(1);
      expect(editors.sessionIDs).toEqual(['ses_c']);
      expect(await open({ sessionID: 'ses_a', childID: 'ses_g' })).toBe(true);
      expect(editors.sessionIDs).toEqual(['ses_c', 'ses_g']);
      // Again: the open chat editor comes to the front, no second one.
      expect(await open({ sessionID: 'ses_c', childID: 'ses_g' })).toBe(true);
      expect(mock.panels).toHaveLength(2);
      expect(warnings()).toEqual([]);
    });

    it('refuses an ID of another tree, an unknown ID, a main session, the session itself and anything that is no ID', async () => {
      const refusals: unknown[] = [
        { sessionID: 'ses_a', childID: 'ses_x' },
        { sessionID: 'ses_b', childID: 'ses_c' },
        { sessionID: 'ses_a', childID: 'ses_unknown' },
        { sessionID: 'ses_unknown', childID: 'ses_c' },
        { sessionID: 'ses_c', childID: 'ses_a' },
        { sessionID: 'ses_a', childID: 'ses_b' },
        { sessionID: 'ses_a', childID: 'ses_a' },
        { sessionID: 'ses_c', childID: 'ses_c' },
        { sessionID: 'ses_g', childID: 'ses_c' },
        { sessionID: 'ses_a', childID: '' },
        { sessionID: '', childID: '' },
        { sessionID: 'ses_a' },
        { childID: 'ses_c' },
        { sessionID: 1, childID: 'ses_c' },
        { sessionID: 'ses_a', childID: ['ses_c'] },
        { sessionID: 'ses_a', childID: { id: 'ses_c' } },
        'ses_c',
        ['ses_a', 'ses_c'],
        undefined,
        null,
        42,
      ];
      for (const args of refusals) expect(await open(args), JSON.stringify(args)).toBe(false);
      expect(mock.panels).toHaveLength(0);
      expect(warnings()).toEqual(
        refusals.map(() => 'This subagent session is not part of this chat.'),
      );
      // The refused IDs are never logged.
      expect(JSON.stringify(debug.mock.calls)).not.toContain('ses_');
    });

    it('a deleted subagent is no longer opened', async () => {
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_c' }));
      expect(await open({ sessionID: 'ses_a', childID: 'ses_c' })).toBe(false);
      expect(mock.panels).toHaveLength(0);
    });

    describe('the list of the running subagents (opencode.subagent.openChild, SPEC-SUB-04, issue 301)', () => {
      const openChild = (id: unknown, args: unknown) =>
        mock.commands.get(COMMANDS.subagentOpenChild)?.(id, args);
      const opened = () => mock.executed.filter(([command]) => command === COMMANDS.subagentOpen);

      beforeEach(async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        mock.executed.length = 0;
        mock.notifications.length = 0;
      });

      it('the view lists the running subagents of the chat, at their depth, and counts them', () => {
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_g' }));
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_x' }));
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        const session = patches(panel()).at(-1)?.session;
        expect(session?.subagents).toBe(2);
        expect(session?.runningAgents?.rows).toMatchObject([
          { id: 'ses_c', agent: 'explore', task: 'Look around', level: 1, status: 'working' },
          { id: 'ses_g', task: 'Deeper', level: 2, status: 'working' },
        ]);
        // A subagent that ends leaves the list.
        store.applyEvent(
          ev('session.execution.interrupted', { sessionID: 'ses_c', reason: 'user' }),
        );
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(
          patches(panel())
            .at(-1)
            ?.session?.runningAgents?.rows.map((row) => row.id),
        ).toEqual(['ses_g']);
      });

      it('the webview names the child only: the host opens it for the session of the chat', async () => {
        panel().receive({
          type: 'command',
          command: COMMANDS.subagentOpenChild,
          sessionID: 'ses_a',
          child: 'ses_g',
        });
        await settle();
        expect(mock.executed).toContainEqual([
          COMMANDS.subagentOpenChild,
          'ses_a',
          { child: 'ses_g' },
        ]);
        // The registered command, as the mock runs it: `opencode.subagent.open` for the chat's session.
        expect(await openChild('ses_a', { child: 'ses_g' })).toBe(false);
        expect(opened()).toEqual([
          [COMMANDS.subagentOpen, { sessionID: 'ses_a', childID: 'ses_g' }],
        ]);
        // Any other key of the arguments is never read.
        await openChild('ses_a', { child: 'ses_c', childID: 'ses_x', sessionID: 'ses_b' });
        expect(opened()[1]).toEqual([
          COMMANDS.subagentOpen,
          { sessionID: 'ses_a', childID: 'ses_c' },
        ]);
      });

      it('a forged, unknown or foreign ID is dropped: nothing opens', async () => {
        const post = (extra: Record<string, unknown>) =>
          panel().receive({
            type: 'command',
            command: COMMANDS.subagentOpenChild,
            sessionID: 'ses_a',
            ...extra,
          });
        // Another tree's subagent, a main session, the chat's own session, an unknown ID, a call or a
        // card in place of a child, and what is no session ID.
        post({ child: 'ses_x' });
        post({ child: 'ses_b' });
        post({ child: 'ses_a' });
        post({ child: 'ses_unknown' });
        post({ child: 'ses_c', call: { message: 'msg_p', part: 'call_s' } });
        post({ child: 'ses_c', card: 'per_1' });
        post({ child: 7 });
        post({ child: '' });
        post({ child: 'ses_c/../ses_x' });
        post({});
        // Another editor's subagent: a chat editor of ses_c names ses_a's subagent ses_g only for
        // the session it shows.
        panel().receive({
          type: 'command',
          command: COMMANDS.subagentOpenChild,
          sessionID: 'ses_b',
          child: 'ses_c',
        });
        await settle();
        expect(mock.executed).toEqual([]);
        // Through the command itself, whoever calls it: the open command refuses what it must.
        for (const args of [undefined, null, 'ses_c', { child: 5 }, {}, []]) {
          expect(await openChild('ses_a', args), JSON.stringify(args)).toBe(false);
        }
        expect(opened()).toEqual([]);
      });

      it('the command with a foreign, own or main ID, past the webview check: the open command refuses it', async () => {
        const open = (args: unknown) => mock.commands.get(COMMANDS.subagentOpen)?.(args);
        const before = mock.panels.length;
        // Another tree's subagent, a main session, the chat's own session, an unknown ID.
        for (const child of ['ses_x', 'ses_b', 'ses_a', 'ses_unknown']) {
          mock.executed.length = 0;
          expect(await openChild('ses_a', { child }), child).toBe(false);
          // The command passes the chat's own session and the ID on, nothing else...
          expect(opened(), child).toEqual([
            [COMMANDS.subagentOpen, { sessionID: 'ses_a', childID: child }],
          ]);
          // ...and the open command (the mock does not run it) checks the tree itself.
          expect(await open(opened()[0]?.[1]), child).toBe(false);
        }
        expect(mock.panels).toHaveLength(before);
        // A chat editor that is not open names nothing.
        mock.executed.length = 0;
        expect(await openChild('ses_unknown', { child: 'ses_c' })).toBe(false);
        expect(opened()).toEqual([]);
      });

      it('a subagent that is deleted before the click opens nothing', async () => {
        store.applyEvent(ev('session.deleted', { sessionID: 'ses_g' }));
        panel().receive({
          type: 'command',
          command: COMMANDS.subagentOpenChild,
          sessionID: 'ses_a',
          child: 'ses_g',
        });
        await settle();
        expect(mock.executed).toEqual([]);
      });

      it('"and N more" runs the Status Bar Quick Pick, and takes no child', async () => {
        panel().receive({
          type: 'command',
          command: COMMANDS.sessionQuickPick,
          sessionID: 'ses_a',
        });
        await settle();
        expect(mock.executed).toContainEqual([COMMANDS.sessionQuickPick]);
      });

      it('opencode.subagents.show: the Quick Pick of the chat editor named, or the active one', async () => {
        const show = (id?: unknown) => mock.commands.get(COMMANDS.subagentsShow)?.(id);
        // Nothing works: it says so.
        expect(await show('ses_a')).toBe(false);
        expect(mock.notifications.map((note) => note.message)).toContain(
          'No subagents are working',
        );
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_g' }));
        mock.pick = (items) => items[0];
        await show('ses_a');
        expect(mock.executed).toContainEqual([
          COMMANDS.subagentOpen,
          { sessionID: 'ses_a', childID: 'ses_g' },
        ]);
        // A session without a chat editor: nothing.
        mock.executed.length = 0;
        expect(await show('ses_unknown')).toBe(false);
        expect(mock.executed).toEqual([]);
      });
    });

    it('is restored after a reload like any chat editor, with its header', async () => {
      const restored = await mock.restorePanel('opencode.chat', {
        protocol: PROTOCOL,
        sessionID: 'ses_g',
        draft: 'half a thought',
        contextItems: [],
      });
      restored.receive({ type: 'ready' });
      expect(inits(restored)[0]?.session).toMatchObject({
        id: 'ses_g',
        parent: { agent: 'Deeper', chain: ['Fix the build', 'Look around'] },
      });
    });

    it('the header names the subagent and its parent; a main session has none', async () => {
      await open({ sessionID: 'ses_a', childID: 'ses_c' });
      await openers.open('ses_a');
      panel(0).receive({ type: 'ready' });
      panel(1).receive({ type: 'ready' });
      expect(inits(panel(0))[0]?.session.parent).toEqual({
        agent: 'explore',
        chain: ['Fix the build'],
      });
      expect(inits(panel(1))[0]?.session).not.toHaveProperty('parent');
      expect(inits(panel(0))[0]?.strings.subagent?.of).toBe('Subagent {0} of');
    });

    it('a rename of the parent, and its deletion, reach the open chat editor of the subagent', async () => {
      await open({ sessionID: 'ses_a', childID: 'ses_g' });
      panel(0).receive({ type: 'ready' });
      const parentOf = () => patches(panel(0)).at(-1)?.session?.parent;
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'Renamed' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(parentOf()).toEqual({ agent: 'Deeper', chain: ['Renamed', 'Look around'] });
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_c' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(parentOf()).toEqual({ agent: 'Deeper', chain: [], deleted: true });
    });

    describe('the Open of a subagent block (opencode.subagent.openCall, SPEC-SUB-02, issue 300)', () => {
      const parent = { sessionID: 'ses_a', assistantMessageID: 'msg_p' };
      /** A `subagent` call of ses_a that started `childID` (none: the call has no child yet). */
      const callOf = (id: string, childID: string | undefined, name = 'subagent') => {
        const call = { ...parent, id, name };
        store.applyEvent(ev('session.tool.input.started', call));
        store.applyEvent(ev('session.tool.called', { ...call, input: {}, executed: false }));
        if (childID !== undefined) {
          store.applyEvent(
            ev('session.tool.progress', { ...call, metadata: { sessionID: childID } }),
          );
          store.applyEvent(
            ev('session.tool.success', {
              ...call,
              content: [{ type: 'text', text: 'working' }],
              metadata: { sessionID: childID },
            }),
          );
        }
      };
      const openCall = (id: unknown, args: unknown) =>
        mock.commands.get(COMMANDS.subagentOpenCall)?.(id, args);
      const opened = () => mock.executed.filter(([command]) => command === COMMANDS.subagentOpen);

      beforeEach(async () => {
        await openers.open('ses_a');
        panel().receive({ type: 'ready' });
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
        store.applyEvent(ev('session.step.started', { ...parent, started: 1 }));
        callOf('call_s', 'ses_c');
        callOf('call_new', undefined);
        callOf('call_other_tree', 'ses_x');
        callOf('call_gone', 'ses_deleted');
        callOf('call_read', 'ses_c', 'read');
        mock.executed.length = 0;
        mock.notifications.length = 0;
      });

      it('the webview names the call only: the host reads the child from the stored part, for the session of the chat', async () => {
        panel().receive({
          type: 'command',
          command: COMMANDS.subagentOpenCall,
          sessionID: 'ses_a',
          // A child ID beside the call is dropped by the host, never read.
          call: { message: 'msg_p', part: 'call_s', childID: 'ses_g', sessionID: 'ses_b' },
        });
        await settle();
        expect(mock.executed).toContainEqual([
          COMMANDS.subagentOpenCall,
          'ses_a',
          { message: 'msg_p', part: 'call_s' },
        ]);
        // The registered command, as the mock runs it: the child comes from the stored part.
        await openCall('ses_a', { message: 'msg_p', part: 'call_s' });
        expect(opened()).toEqual([
          [COMMANDS.subagentOpen, { sessionID: 'ses_a', childID: 'ses_c' }],
        ]);
        expect(warnings()).toEqual([]);
      });

      it('an unknown message or part, another part kind, a call without a child and a child of another tree open nothing', async () => {
        const forged: [unknown, unknown][] = [
          ['ses_a', { message: 'msg_x', part: 'call_s' }],
          ['ses_a', { message: 'msg_p', part: 'call_x' }],
          // A `read` call that names the same child is no subagent call.
          ['ses_a', { message: 'msg_p', part: 'call_read' }],
          ['ses_a', { message: 'msg_p', part: 'call_new' }],
          // The stored part names a child of another tree: `opencode.subagent.open` refuses it.
          ['ses_a', { message: 'msg_p', part: 'call_other_tree' }],
          ['ses_a', { message: ['msg_p'], part: 'call_s' }],
          ['ses_a', { message: 'msg_p' }],
          ['ses_a', { part: 'call_s' }],
          ['ses_a', 'call_s'],
          ['ses_a', undefined],
          // Not an editor that is open.
          ['ses_c', { message: 'msg_p', part: 'call_s' }],
          ['ses_unknown', { message: 'msg_p', part: 'call_s' }],
        ];
        for (const [id, args] of forged) {
          expect(await openCall(id, args), JSON.stringify(args)).toBe(false);
        }
        expect(opened().map(([, args]) => args)).toEqual([
          { sessionID: 'ses_a', childID: 'ses_x' },
        ]);
        expect(mock.panels).toHaveLength(1);
        expect(JSON.stringify(debug.mock.calls)).not.toContain('ses_c');
      });

      it('says why: no subagent chat yet, and a session that was deleted', async () => {
        expect(await openCall('ses_a', { message: 'msg_p', part: 'call_new' })).toBe(false);
        expect(await openCall('ses_a', { message: 'msg_p', part: 'call_gone' })).toBe(false);
        expect(warnings()).toEqual([
          'This call has no subagent chat to open.',
          'The subagent’s session was deleted.',
        ]);
      });

      it('a message from the webview for a call the history does not have is dropped', async () => {
        for (const call of [
          { message: 'msg_x', part: 'call_s' },
          { message: 'msg_p', part: 'call_x' },
          { message: 'msg_p' },
          'call_s',
        ]) {
          panel().receive({
            type: 'command',
            command: COMMANDS.subagentOpenCall,
            sessionID: 'ses_a',
            call,
          });
        }
        // A call with another action's argument.
        panel().receive({
          type: 'command',
          command: COMMANDS.subagentOpenCall,
          sessionID: 'ses_a',
          call: { message: 'msg_p', part: 'call_s' },
          card: 'per_1',
        });
        await settle();
        expect(mock.executed).toEqual([]);
      });

      // SPEC-SUB-02 AC-2
      describe('the chat editor that Open opens shows the child streaming live', () => {
        const child = { sessionID: 'ses_c', assistantMessageID: 'msg_c1' };
        /** The click on Open, then what VS Code does with the command it ran. */
        const clickOpen = async () => {
          panel(0).receive({
            type: 'command',
            command: COMMANDS.subagentOpenCall,
            sessionID: 'ses_a',
            call: { message: 'msg_p', part: 'call_s' },
          });
          await settle();
          // The mock's executeCommand only records; VS Code would run the command it names.
          await openCall('ses_a', { message: 'msg_p', part: 'call_s' });
          expect(await mock.commands.get(COMMANDS.subagentOpen)?.(opened().at(-1)?.[1])).toBe(true);
          panel(1).receive({ type: 'ready' });
          await settle();
        };
        const delta = (text: string, ordinal = 0) =>
          store.applyEvent(ev('session.text.delta', { ...child, ordinal, delta: text }));
        /** The text of the child's answer as the last patch of its chat editor has it. */
        const shown = () => {
          const text: string[] = [];
          for (const patch of patches(panel(1))) {
            for (const message of patch.messages ?? []) {
              for (const part of message.parts ?? [])
                if (part.kind === 'text') text.push(part.text);
            }
          }
          return text.at(-1);
        };

        it('0 events: a new tab of the child, with no answer yet; the parent is not changed', async () => {
          await clickOpen();
          expect(mock.panels).toHaveLength(2);
          expect(editors.sessionIDs).toEqual(['ses_a', 'ses_c']);
          expect(inits(panel(1))[0]?.session).toMatchObject({ id: 'ses_c', presence: 'known' });
          expect(shown()).toBeUndefined();
        });

        it.each([1, 3, 50])(
          'streamed pieces of the answer (%i): each reaches the open tab of the child, in order',
          async (count) => {
            await clickOpen();
            const parentBefore = patches(panel(0)).length;
            store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
            store.applyEvent(ev('session.step.started', { ...child, started: 5 }));
            let expected = '';
            for (let i = 0; i < count; i++) {
              const piece = `w${String(i)} `;
              expected += piece;
              delta(piece);
              vi.advanceTimersByTime(PATCH_INTERVAL_MS);
              // Live: each piece is on the page after its interval, before the child ends.
              expect(shown()).toBe(expected);
            }
            expect(patches(panel(1)).at(-1)?.messages?.[0]?.parts?.at(-1)).toMatchObject({
              kind: 'text',
              state: 'streaming',
            });
            // The child's text does not stream into the parent's tab.
            for (const patch of patches(panel(0)).slice(parentBefore)) {
              expect(JSON.stringify(patch)).not.toContain('w0 ');
            }
          },
        );

        it('a very large answer (1,000,000 characters) in one event is shown whole', async () => {
          await clickOpen();
          store.applyEvent(ev('session.execution.started', { sessionID: 'ses_c' }));
          store.applyEvent(ev('session.step.started', { ...child, started: 5 }));
          delta('x'.repeat(1_000_000));
          vi.advanceTimersByTime(PATCH_INTERVAL_MS);
          expect(shown()).toHaveLength(1_000_000);
        });
      });
    });

    describe('the parent link (opencode.session.openParent)', () => {
      const openParent = (id?: unknown) => mock.commands.get(COMMANDS.sessionOpenParent)?.(id);

      it('opens the chat editor of the parent from the store, with the webview posting the action', async () => {
        await open({ sessionID: 'ses_a', childID: 'ses_c' });
        panel(0).receive({ type: 'ready' });
        panel(0).receive({
          type: 'command',
          command: COMMANDS.sessionOpenParent,
          sessionID: 'ses_c',
        });
        await settle();
        expect(mock.executed).toContainEqual([COMMANDS.sessionOpenParent, 'ses_c']);
        expect(await openParent('ses_c')).toBe(true);
        expect(editors.sessionIDs).toEqual(['ses_c', 'ses_a']);
        // The parent of the parent: from the second chat editor to a third.
        await open({ sessionID: 'ses_a', childID: 'ses_g' });
        expect(await openParent('ses_g')).toBe(true);
        expect(editors.sessionIDs).toEqual(['ses_c', 'ses_a', 'ses_g']);
      });

      it('says so for a main session, for a chat editor that is not open and for a parent that is gone', async () => {
        await openers.open('ses_a');
        expect(await openParent('ses_a')).toBe(false);
        expect(mock.notifications.map((each) => each.message)).toEqual([
          'This session is not a subagent.',
        ]);
        mock.notifications.length = 0;
        expect(await openParent('ses_c')).toBe(false);
        expect(await openParent('ses_unknown')).toBe(false);
        expect(mock.notifications).toEqual([]);
        await open({ sessionID: 'ses_a', childID: 'ses_c' });
        store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
        expect(await openParent('ses_c')).toBe(false);
        expect(warnings()).toEqual(['The main session of this subagent was deleted.']);
        expect(editors.sessionIDs).toEqual(['ses_a', 'ses_c']);
      });
    });
  });

  describe('the usage over the session tree is live (SPEC-CHAT-14, FR-CHAT-08, #302)', () => {
    const usage = (id: string, cost: number, input: number) =>
      store.applyEvent(
        ev('session.usage.updated', {
          sessionID: id,
          cost,
          tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
      );
    /** The usage of the newest init or patch of a chat editor that carried a session. */
    const usageOf = (index = 0) => {
      const view = [...posted(panel(index))]
        .reverse()
        .find(
          (message) => (message.type === 'init' || message.type === 'patch') && message.session,
        );
      return view && 'session' in view ? view.session?.usage : undefined;
    };
    /** How many patches of a chat editor carried a session (a repaint of its header and toolbar). */
    const repaints = (index = 0) =>
      patches(panel(index)).filter((patch) => patch.session !== undefined).length;
    const open = async (id: string, index = 0) => {
      await openers.open(id);
      panel(index).receive({ type: 'ready' });
      await settle();
    };

    it("a subagent's usage repaints the open parent, which is not told anything else", async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      await open('ses_a');
      expect(usageOf()).toBeUndefined();
      usage('ses_a', 1, 100);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(usageOf()).toMatchObject({ cost: 1, tokens: { input: 100 } });
      // A subagent that has used nothing yet is still one: the split names it with 0 tokens.
      expect(usageOf()?.split?.subagents).toMatchObject({ count: 1, cost: 0 });
      usage('ses_c', 2, 50);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(usageOf()).toMatchObject({
        cost: 3,
        tokens: { input: 150 },
        split: { own: { cost: 1 }, subagents: { count: 1, cost: 2 } },
      });
    });

    it('the whole chain repaints: a grandchild reaches the open root and the open child', async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      store.applyEvent(ev('session.created', { sessionID: 'ses_d', parentID: 'ses_c' }));
      await open('ses_a');
      await open('ses_c', 1);
      usage('ses_d', 4, 400);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(usageOf(0)).toMatchObject({ cost: 4, split: { subagents: { count: 2 } } });
      // The child's chat editor shows its own subtree: the grandchild, not its parent.
      expect(usageOf(1)).toMatchObject({ cost: 4, split: { subagents: { count: 1 } } });
      usage('ses_a', 1, 1);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      // The root's own usage is no part of the child's tree.
      expect(usageOf(1)).toMatchObject({ cost: 4 });
      expect(usageOf(0)).toMatchObject({ cost: 5 });
    });

    it("a sibling's or an unrelated session's usage repaints no other editor", async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      store.applyEvent(ev('session.created', { sessionID: 'ses_s', parentID: 'ses_a' }));
      await open('ses_c');
      const before = posted(panel()).length;
      usage('ses_s', 1, 1);
      usage('ses_b', 1, 1);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS * 4);
      expect(posted(panel())).toHaveLength(before);
    });

    it('a burst of 100 usage events inside 100 ms repaints at most once per interval, and the last one shows', async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      await open('ses_a');
      await open('ses_c', 1);
      const parent = repaints(0);
      const child = repaints(1);
      for (let index = 1; index <= 100; index++) {
        usage('ses_c', index, index);
        vi.advanceTimersByTime(1);
      }
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      // 100 ms and one interval: the first at once, then at most one per interval.
      const limit = Math.ceil(100 / PATCH_INTERVAL_MS) + 2;
      expect(repaints(0) - parent).toBeLessThanOrEqual(limit);
      expect(repaints(1) - child).toBeLessThanOrEqual(limit);
      expect(repaints(0) - parent).toBeGreaterThan(0);
      expect(usageOf(0)).toMatchObject({ cost: 100, tokens: { input: 100 } });
      expect(usageOf(1)).toMatchObject({ cost: 100, tokens: { input: 100 } });
    });

    it('1,000 subagents: one event of one repaints the parent once, with the total of all', async () => {
      for (let index = 0; index < 1000; index++) {
        store.applyEvent(
          ev('session.created', { sessionID: `ses_k${String(index)}`, parentID: 'ses_a' }),
        );
      }
      await open('ses_a');
      for (let index = 0; index < 1000; index++) usage(`ses_k${String(index)}`, 0.5, 1);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const before = repaints();
      usage('ses_k999', 1.5, 3);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(repaints() - before).toBe(1);
      expect(usageOf()).toMatchObject({
        cost: 500 + 1,
        tokens: { input: 1002 },
        split: { subagents: { count: 1000 } },
      });
    });

    it('a deleted subagent leaves the open parent’s total', async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      await open('ses_a');
      usage('ses_a', 1, 1);
      usage('ses_c', 2, 2);
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(usageOf()).toMatchObject({ cost: 3 });
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_c' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(usageOf()).toMatchObject({ cost: 1 });
    });
  });

  it('leaves the tabs open on dispose (a reload restores them) and stops listening (SPEC-INST-09)', async () => {
    await openers.open('ses_a');
    panel().receive({ type: 'ready' });
    editors.dispose();
    expect(panel().disposed).toBe(false);
    expect(openers.available).toBe(false);
    expect(mock.serializers.size).toBe(0);
    const before = posted(panel()).length;
    store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'Later' }));
    vi.advanceTimersByTime(PATCH_INTERVAL_MS);
    expect(posted(panel())).toHaveLength(before);
    expect(store.openSessions()).toEqual([]);
  });

  // The hooks of the dev build (SPEC-DIST-06): inert without a tap, which only the dev build sets.
  describe('file links (SPEC-CHAT-12)', () => {
    let root: string;
    let work: string;
    const paths = (p: FakeWebviewPanel) =>
      posted(p).filter((message): message is PathsMessage => message.type === 'paths');
    /** The calls of `vscode.open`. */
    const opened = () => mock.executed.filter((call) => call[0] === 'vscode.open');
    const openFile = (args: unknown, sessionID: unknown = 'ses_a') =>
      mock.commands.get(COMMANDS.chatOpenFile)?.(sessionID, args);

    beforeEach(async () => {
      // The file system is real: its promises need real time.
      vi.useRealTimers();
      root = realpathSync(mkdtempSync(join(tmpdir(), 'oc-editors-')));
      work = join(root, 'work');
      mkdirSync(join(work, 'src'), { recursive: true });
      writeFileSync(join(work, 'src', 'app.ts'), 'a\nb\nc\n');
      writeFileSync(join(root, 'secret.txt'), 'x');
      symlinkSync(join(root, 'secret.txt'), join(work, 'leak.txt'));
      mock.folders = [{ uri: { scheme: 'file', fsPath: work } }];
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      store.applyEvent(
        ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_1', started: 5 }),
      );
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('answers the candidates of a message with those that are files in a workspace folder', async () => {
      panel().receive({
        type: 'resolvePaths',
        sessionID: 'ses_a',
        messageID: 'msg_1',
        paths: [
          'src/app.ts:2',
          `${work}/src/app.ts`,
          'src/missing.ts',
          'src',
          '../../etc/passwd',
          '~/.ssh/id_rsa',
          'leak.txt',
          '\\\\server\\share\\a.ts',
        ],
      });
      await vi.waitFor(() => expect(paths(panel())).toHaveLength(1));
      expect(paths(panel())).toEqual([
        {
          type: 'paths',
          protocol: PROTOCOL,
          messageID: 'msg_1',
          paths: ['src/app.ts:2', `${work}/src/app.ts`],
        },
      ]);
    });

    it('checks the newest batch of each message, one batch at a time; none of another message or session', async () => {
      store.applyEvent(
        ev('session.step.started', { sessionID: 'ses_a', assistantMessageID: 'msg_2', started: 6 }),
      );
      const ask = (messageID: string, list: string[]) =>
        panel().receive({ type: 'resolvePaths', sessionID: 'ses_a', messageID, paths: list });
      ask('msg_1', ['src/none.ts']);
      ask('msg_2', ['src/app.ts']);
      // While the first batch runs, a newer one of msg_2 replaces the one waiting.
      ask('msg_2', ['src/app.ts:3']);
      ask('msg_9', ['src/app.ts']);
      panel().receive({
        type: 'resolvePaths',
        sessionID: 'ses_b',
        messageID: 'msg_1',
        paths: ['src/app.ts'],
      });
      await vi.waitFor(() => expect(paths(panel())).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(paths(panel()).map((message) => [message.messageID, message.paths])).toEqual([
        ['msg_1', []],
        ['msg_2', ['src/app.ts:3']],
      ]);
    });

    it('a file created after the answer: the next batch links it', async () => {
      const ask = () =>
        panel().receive({
          type: 'resolvePaths',
          sessionID: 'ses_a',
          messageID: 'msg_1',
          paths: ['src/later.ts'],
        });
      ask();
      await vi.waitFor(() => expect(paths(panel())).toHaveLength(1));
      writeFileSync(join(work, 'src', 'later.ts'), '');
      ask();
      await vi.waitFor(() => expect(paths(panel())).toHaveLength(2));
      expect(paths(panel()).map((message) => message.paths)).toEqual([[], ['src/later.ts']]);
    });

    // SPEC-CHAT-12 AC-1
    it('a click runs the command with the path; the host opens the file at its line beside the chat editor', async () => {
      panel().receive({
        type: 'command',
        sessionID: 'ses_a',
        command: COMMANDS.chatOpenFile,
        path: 'src/app.ts:2:3',
      });
      await vi.waitFor(() =>
        expect(mock.executed).toContainEqual([
          COMMANDS.chatOpenFile,
          'ses_a',
          { path: 'src/app.ts:2:3' },
        ]),
      );
      await openFile({ path: 'src/app.ts:2:3' });
      expect(opened()).toEqual([
        [
          'vscode.open',
          Uri.file(join(work, 'src', 'app.ts')),
          { viewColumn: ViewColumn.Beside, preview: true, selection: new Range(1, 2, 1, 2) },
        ],
      ]);
      expect(results(panel()).at(-1)).toMatchObject({ action: 'openFile', ok: true });
      // Without a place: no selection.
      await openFile({ path: `${work}/src/app.ts` });
      expect(opened().at(-1)?.[2]).toEqual({ viewColumn: ViewColumn.Beside, preview: true });
    });

    it('opens in the group of the text editor that was active last, if that is another group', async () => {
      mock.groups = [1, 2];
      mock.activateEditor(2);
      await openFile({ path: 'src/app.ts' });
      expect(opened().at(-1)?.[2]).toMatchObject({ viewColumn: 2 });
      // That group was closed: beside the chat editor.
      mock.groups = [1];
      await openFile({ path: 'src/app.ts' });
      expect(opened().at(-1)?.[2]).toMatchObject({ viewColumn: ViewColumn.Beside });
    });

    it('point 3: opens the path in a linked workspace folder as VS Code shows it, not its real path', async () => {
      const linked = join(root, 'linked');
      symlinkSync(work, linked);
      mock.folders = [{ uri: { scheme: 'file', fsPath: linked } }];
      await openFile({ path: 'src/app.ts' });
      await openFile({ path: join(work, 'src', 'app.ts') });
      expect(opened().map((call) => call[1])).toEqual([
        Uri.file(join(linked, 'src', 'app.ts')),
        Uri.file(join(linked, 'src', 'app.ts')),
      ]);
    });

    it('point 4: VS Code failing to open the file says so, and the log names no path', async () => {
      const spy = vi
        .spyOn(vscodeCommands, 'executeCommand')
        .mockRejectedValueOnce(new Error(`Unable to open '${work}/src/app.ts'`));
      try {
        // It does not throw: nothing reaches the error log of a failed action.
        await openFile({ path: 'src/app.ts' });
      } finally {
        spy.mockRestore();
      }
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'openFile',
        ok: false,
        error: 'This file is not in a workspace folder, or it no longer exists.',
      });
      expect(debug.mock.calls.flat().join('\n')).not.toContain('app.ts');
    });

    it('point 8: keeps the batches of the 50 newest messages waiting, the older ones dropped', async () => {
      for (let index = 2; index <= 70; index++) {
        store.applyEvent(
          ev('session.step.started', {
            sessionID: 'ses_a',
            assistantMessageID: `msg_${String(index)}`,
            started: 5 + index,
          }),
        );
      }
      for (let index = 1; index <= 70; index++) {
        panel().receive({
          type: 'resolvePaths',
          sessionID: 'ses_a',
          messageID: `msg_${String(index)}`,
          paths: ['src/app.ts'],
        });
      }
      // The first batch was taken at once; of the 69 that waited, the 50 newest are answered.
      await vi.waitFor(() => expect(paths(panel())).toHaveLength(MAX_PENDING_BATCHES + 1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const answered = paths(panel()).map((message) => message.messageID);
      expect(answered).toHaveLength(MAX_PENDING_BATCHES + 1);
      expect(answered[0]).toBe('msg_1');
      expect(answered[1]).toBe('msg_21');
      expect(answered.at(-1)).toBe('msg_70');
    });

    // SPEC-CHAT-12 AC-5
    it('checks again on every click: a path that is no file in a workspace folder opens nothing and says so', async () => {
      for (const path of [
        'src/missing.ts',
        '../../etc/passwd',
        '/etc/passwd',
        '~/.ssh/id_rsa',
        'leak.txt',
        `${root}/secret.txt`,
        'x'.repeat(5000),
      ]) {
        await openFile({ path });
      }
      expect(opened()).toEqual([]);
      expect(results(panel()).filter((result) => result.action === 'openFile')).toHaveLength(7);
      expect(results(panel()).at(-1)).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'openFile',
        ok: false,
        error: 'This file is not in a workspace folder, or it no longer exists.',
      });
      // The path is model output: never in the log.
      expect(debug.mock.calls.flat().join('\n')).not.toContain('passwd');
      // A file deleted since the answer.
      rmSync(join(work, 'src', 'app.ts'));
      await openFile({ path: 'src/app.ts' });
      expect(opened()).toEqual([]);
    });

    it('without a path: the chat editor sends the focused file link', async () => {
      await openFile(undefined);
      expect(last(panel())).toEqual({ type: 'run', protocol: PROTOCOL, action: 'openFile' });
      // Point 6: a path that is too long or no string is no file, never the focused link.
      for (const path of ['x'.repeat(4097), 42, null]) {
        await openFile({ path });
        expect(last(panel())).toMatchObject({ type: 'result', action: 'openFile', ok: false });
      }
      // Another session's chat editor that is not open: nothing.
      await openFile({ path: 'src/app.ts' }, 'ses_b');
      expect(opened()).toEqual([]);
    });
  });

  describe('tap and posting to the active chat editor (SPEC-DIST-06)', () => {
    let tap: { toWebview: Mock; fromWebview: Mock };

    beforeEach(() => {
      editors.dispose();
      tap = { toWebview: vi.fn(), fromWebview: vi.fn() };
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        tap,
      });
    });

    it('shows the tap every message in both directions, the raw message of the webview too', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'send', sessionID: 'ses_a', text: 'x'.repeat(10) });
      panel().receive('garbage');
      expect(tap.fromWebview.mock.calls).toEqual([
        ['ses_a', { type: 'ready' }],
        ['ses_a', { type: 'send', sessionID: 'ses_a', text: 'x'.repeat(10) }],
        ['ses_a', 'garbage'],
      ]);
      expect(tap.toWebview).toHaveBeenCalledWith(
        'ses_a',
        expect.objectContaining({ type: 'init', sessionID: 'ses_a' }),
      );
    });

    it('posts a message to the active chat editor and tells the tap', async () => {
      await openers.open('ses_a');
      panel().setState({ active: true });
      expect(editors.postToActive({ type: 'dev' })).toBe(false); // not ready: no page to ask
      panel().receive({ type: 'ready' });
      expect(editors.postToActive({ type: 'dev' })).toBe(true);
      expect(panel().webview.posted.at(-1)).toEqual({ type: 'dev' });
      expect(tap.toWebview).toHaveBeenLastCalledWith('ses_a', { type: 'dev' });
    });

    it('posts nowhere without an active chat editor', async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      panel().setState({ active: false });
      expect(editors.postToActive({ type: 'dev' })).toBe(false);
      expect(
        panel().webview.posted.some((message) => (message as { type: string }).type === 'dev'),
      ).toBe(false);
    });

    it('keeps every real message when the tap throws, in both directions (0, 1, n)', async () => {
      tap.toWebview.mockImplementation(() => {
        throw new Error('describe failed');
      });
      tap.fromWebview.mockImplementation(() => {
        throw new Error('logger failed');
      });
      await openers.open('ses_a');
      // From the webview: the message still gets to the host, so the page still gets its init.
      panel().receive({ type: 'ready' });
      expect(inits(panel())).toHaveLength(1);
      expect(tap.fromWebview).toHaveBeenCalledTimes(1);
      // To the webview: the message is still posted, however often the tap throws.
      panel().setState({ active: true });
      for (let index = 0; index < 50; index++) {
        expect(editors.postToActive({ type: 'dev', index })).toBe(true);
      }
      const devs = panel().webview.posted.filter(
        (message) => (message as { type: string }).type === 'dev',
      );
      expect(devs).toHaveLength(50);
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'Later' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(panel().title).toContain('Later');
    });

    it('works without a tap (every build but the dev build)', async () => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
      });
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      expect(inits(panel())).toHaveLength(1);
    });
  });

  describe('the model list (SPEC-CFG-07, #204)', () => {
    const pickModel = (id: string, providerID = 'acme') => ({
      providerID,
      id,
      name: `Model ${id}`,
      providerName: providerID === 'acme' ? 'Acme' : providerID,
    });
    const lists = (
      models: ReturnType<typeof pickModel>[],
      moreProviders = 0,
      notSetUp: { providerID: string; name: string }[] = [],
    ): PickerState => ({
      agents: [{ name: 'build' }],
      moreAgents: 0,
      models: { models, notSetUp, moreModels: 0, moreProviders },
      loaded: true,
    });
    let state: PickerState;
    let changed: (() => void) | undefined;
    let refresh: Mock<() => Promise<void>>;

    const make = () => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        pickers: {
          get state() {
            return state;
          },
          onDidChange: (listener: () => void) => {
            changed = listener;
            return { dispose: () => (changed = undefined) };
          },
          refresh,
        },
      });
    };
    const answers = (target: FakeWebviewPanel) =>
      posted(target).filter((message): message is ModelsMessage => message.type === 'models');
    const query = async (seq: number, target = panel(), sessionID = 'ses_a') => {
      target.receive({ type: 'modelsQuery', sessionID, seq });
      await settle();
    };
    /** A query of the open list (#218): it has a filter, also an empty one. */
    const ask = async (seq: number, filter: unknown) => {
      panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq, filter });
      await settle();
    };
    /** A change of the lists or of the session: the next throttled patch is due. */
    const later = () => vi.advanceTimersByTimeAsync(PATCH_INTERVAL_MS * 2);

    beforeEach(async () => {
      state = lists([pickModel('a'), pickModel('b')]);
      refresh = vi.fn<() => Promise<void>>(() => Promise.resolve());
      make();
      store.applyEvent(
        ev('session.model.selected', {
          sessionID: 'ses_a',
          model: { providerID: 'acme', id: 'a' },
        }),
      );
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await settle();
    });

    it('answers a query after reading the catalog again, with the current model', async () => {
      await query(0);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(answers(panel())).toEqual([
        {
          type: 'models',
          protocol: PROTOCOL,
          seq: 0,
          models: [
            { providerID: 'acme', id: 'a', name: 'Model a', provider: 'Acme' },
            { providerID: 'acme', id: 'b', name: 'Model b', provider: 'Acme' },
          ],
          notSetUp: [],
          matched: 2,
          moreModels: 0,
          current: { providerID: 'acme', id: 'a' },
        },
      ]);
      // Nothing changed: the patches after it send no second answer.
      await later();
      expect(answers(panel())).toHaveLength(1);
    });

    it('answers only the newest query: an older one that ends later gets none', async () => {
      let first: () => void = () => undefined;
      refresh.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            first = resolve;
          }),
      );
      panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq: 0 });
      await settle();
      await query(1);
      first();
      await settle();
      expect(answers(panel()).map((message) => message.seq)).toEqual([1]);
    });

    it("gives a subagent's chat no answer: it has no pickers", async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      await openers.open('ses_c');
      const child = panel(1);
      child.receive({ type: 'ready' });
      await settle();
      await query(0, child, 'ses_c');
      expect(refresh).not.toHaveBeenCalled();
      state = lists([pickModel('c')]);
      changed?.();
      await later();
      expect(answers(child)).toEqual([]);
    });

    it('posts nothing to a page that is not ready (hidden)', async () => {
      let read: () => void = () => undefined;
      refresh.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            read = resolve;
          }),
      );
      panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq: 0 });
      await settle();
      // Hidden while the catalog is read: the page has no DOM until it says `ready` again.
      panel().setState({ visible: false });
      const before = posted(panel()).length;
      read();
      await settle();
      expect(posted(panel()).length).toBe(before);
    });

    it('sends the open list again when the lists change: a late catalog, a login (issue 204)', async () => {
      state = lists([]);
      await query(0);
      expect(answers(panel()).at(-1)?.models).toEqual([]);
      state = lists([pickModel('a'), pickModel('x', 'later')], 2);
      changed?.();
      await later();
      const again = answers(panel());
      expect(again.map((message) => message.seq)).toEqual([0, 0]);
      expect(again.at(-1)?.models.map((model) => model.id)).toEqual(['a', 'x']);
      expect(again.at(-1)?.moreProviders).toBe(2);
    });

    it('sends it again when the current model changes elsewhere (the Command Palette)', async () => {
      await query(0);
      store.applyEvent(
        ev('session.model.selected', {
          sessionID: 'ses_a',
          model: { providerID: 'acme', id: 'b' },
        }),
      );
      await later();
      expect(answers(panel()).map((message) => message.current)).toEqual([
        { providerID: 'acme', id: 'a' },
        { providerID: 'acme', id: 'b' },
      ]);
    });

    it('sends nothing before the first query, nor after the page reloaded', async () => {
      state = lists([pickModel('c')]);
      changed?.();
      await later();
      expect(answers(panel())).toEqual([]);
      await query(0);
      panel().receive({ type: 'ready' });
      await settle();
      state = lists([pickModel('d')]);
      changed?.();
      await later();
      expect(answers(panel())).toHaveLength(1);
    });

    describe('the host filters (#218)', () => {
      /** `count` models of `providers` providers: provider `p<n>`, ID `m<i>`. */
      const catalog = (count: number, providers = 1) =>
        Array.from({ length: count }, (_, index) =>
          pickModel(`m${String(index)}`, `p${String(index % providers)}`),
        );
      const ids = (message: ModelsMessage | undefined) => message?.models.map((model) => model.id);

      it('reads the catalog again only for the query that opens the list, not for a filter', async () => {
        await query(0);
        expect(refresh).toHaveBeenCalledTimes(1);
        await ask(1, 'a');
        await ask(2, '');
        await ask(3, 'zzz');
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(answers(panel()).map((message) => message.seq)).toEqual([0, 1, 2, 3]);
        await query(4);
        expect(refresh).toHaveBeenCalledTimes(2);
      });

      it('answers the models that match by name, provider and ID, any case, with how many match', async () => {
        state = lists(
          [pickModel('a'), pickModel('b'), pickModel('z1', 'zeta'), pickModel('big-1', 'zeta')],
          0,
          [
            { providerID: 'later', name: 'Later' },
            { providerID: 'mistral', name: 'Mistral' },
          ],
        );
        await query(0);
        expect(ids(answers(panel()).at(-1))).toEqual(['a', 'b', 'z1', 'big-1']);
        expect(
          answers(panel())
            .at(-1)
            ?.notSetUp.map((each) => each.providerID),
        ).toEqual(['later', 'mistral']);
        const answerTo = async (seq: number, filter: string) => {
          await ask(seq, filter);
          return answers(panel()).at(-1);
        };
        // By provider, by name and ID in any case, and every word of several.
        expect(ids(await answerTo(1, 'ACME'))).toEqual(['a', 'b']);
        expect(ids(await answerTo(2, 'MODEL Z1'))).toEqual(['z1']);
        expect(ids(await answerTo(3, 'z1'))).toEqual(['z1']);
        expect(ids(await answerTo(4, '  zeta   big '))).toEqual(['big-1']);
        const some = await answerTo(5, 'zeta');
        expect(some?.matched).toBe(2);
        // The providers that are not set up: by name or ID, and none when only models match.
        const login = await answerTo(6, 'MISTRAL');
        expect(login?.models).toEqual([]);
        expect(login?.matched).toBe(0);
        expect(login?.notSetUp).toEqual([{ providerID: 'mistral', name: 'Mistral' }]);
        expect((await answerTo(7, 'acme'))?.notSetUp).toEqual([]);
        // Nothing matches: no models, no logins, matched 0.
        const none = await answerTo(8, 'nothing like it');
        expect([none?.models, none?.notSetUp, none?.matched]).toEqual([[], [], 0]);
        // An empty or blank filter is no filter.
        expect((await answerTo(9, ''))?.matched).toBe(4);
        expect((await answerTo(10, '   '))?.matched).toBe(4);
        expect(refresh).toHaveBeenCalledTimes(1);
      });

      it('keeps the newest filter of the chat editor: a change of the lists answers with it, to the same query', async () => {
        await query(0);
        await ask(1, 'b');
        expect(ids(answers(panel()).at(-1))).toEqual(['b']);
        state = lists([pickModel('a'), pickModel('b'), pickModel('bc'), pickModel('x')]);
        changed?.();
        await later();
        const again = answers(panel());
        expect(again.map((message) => message.seq)).toEqual([0, 1, 1]);
        expect(ids(again.at(-1))).toEqual(['b', 'bc']);
        expect(again.at(-1)?.matched).toBe(2);
        // A switch of the model elsewhere: the same filter again.
        store.applyEvent(
          ev('session.model.selected', {
            sessionID: 'ses_a',
            model: { providerID: 'acme', id: 'bc' },
          }),
        );
        await later();
        expect(ids(answers(panel()).at(-1))).toEqual(['b', 'bc']);
        expect(answers(panel()).at(-1)?.current).toEqual({ providerID: 'acme', id: 'bc' });
        // The page that opens the list again starts with no filter.
        await query(2);
        expect(answers(panel()).at(-1)?.matched).toBe(4);
        state = lists([
          pickModel('a'),
          pickModel('b'),
          pickModel('bc'),
          pickModel('x'),
          pickModel('y'),
        ]);
        changed?.();
        await later();
        expect(answers(panel()).at(-1)?.matched).toBe(5);
      });

      it('a key while the opening still reads: its answer is made of the catalog after the read, and the opening gets none', async () => {
        let read: () => void = () => undefined;
        refresh.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              read = resolve;
            }),
        );
        panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq: 0 });
        await settle();
        panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq: 1, filter: 'n' });
        await settle();
        // The catalog changes while it is read: no answer yet, not from the old nor from the new lists.
        state = lists([pickModel('new1'), pickModel('new2'), pickModel('other')]);
        changed?.();
        await later();
        expect(answers(panel())).toEqual([]);
        read();
        await settle();
        const all = answers(panel());
        expect(all.map((message) => message.seq)).toEqual([1]);
        expect(ids(all[0])).toEqual(['new1', 'new2']);
        expect(all[0]?.matched).toBe(2);
        // A second wait for nothing: the patches after it send no second answer.
        await later();
        expect(answers(panel())).toHaveLength(1);
      });

      it('a key while the opening reads, then the read fails or the keys come again: the newest answer only', async () => {
        let read: () => void = () => undefined;
        refresh.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              read = resolve;
            }),
        );
        panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq: 0 });
        panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq: 1, filter: 'a' });
        panel().receive({ type: 'modelsQuery', sessionID: 'ses_a', seq: 2, filter: 'b' });
        await settle();
        read();
        await settle();
        expect(answers(panel()).map((message) => message.seq)).toEqual([2]);
        expect(ids(answers(panel())[0])).toEqual(['b']);
        // A catalog read that fails: the answer is made of what the catalog has.
        refresh.mockImplementationOnce(() => Promise.reject(new Error('read failed')));
        await query(3);
        expect(answers(panel()).at(-1)?.seq).toBe(3);
      });

      it('a burst of queries answers the newest only, with its filter', async () => {
        for (let seq = 1; seq <= 5; seq++) {
          panel().receive({
            type: 'modelsQuery',
            sessionID: 'ses_a',
            seq,
            filter: seq === 5 ? 'b' : `x${String(seq)}`,
          });
        }
        await settle();
        const all = answers(panel());
        expect(all.map((message) => message.seq)).toEqual([5]);
        expect(ids(all[0])).toEqual(['b']);
        expect(refresh).not.toHaveBeenCalled();
      });

      it('drops a filter that is no string or has more than 200 characters: no answer, the newest query stays', async () => {
        await query(0);
        const before = answers(panel()).length;
        for (const filter of ['x'.repeat(201), 'x'.repeat(100_000), 7, null, ['a'], { a: 1 }]) {
          await ask(1, filter);
        }
        expect(answers(panel())).toHaveLength(before);
        // 200 is the limit; the dropped ones left the newest query as it was.
        await ask(2, 'a'.repeat(200));
        expect(answers(panel()).at(-1)).toMatchObject({ seq: 2, matched: 0 });
        state = lists([pickModel('a'), pickModel('b'), pickModel('c')]);
        changed?.();
        await later();
        expect(answers(panel()).at(-1)).toMatchObject({ seq: 2, matched: 0 });
      });

      it('answers at most 500 models: 0, 1, 100, 500 and 501 models, with how many there are', async () => {
        for (const count of [0, 1, 100, 500, 501]) {
          state = lists(catalog(count));
          changed?.();
          await query(count);
          const last = answers(panel()).at(-1);
          expect(last?.seq, String(count)).toBe(count);
          expect(last?.models, String(count)).toHaveLength(Math.min(count, 500));
          expect(last?.matched, String(count)).toBe(count);
        }
      });

      it('20,000 models: a filter that matches 0, 1, 500 and 501 models, a short message, in a short time', async () => {
        const group = (count: number, prefix: string, providerID: string) =>
          Array.from({ length: count }, (_, index) =>
            pickModel(`${prefix}${String(index)}`, providerID),
          );
        // 501 + 500 + 18,999 = 20,000.
        state = lists([
          ...group(501, 'b', 'big'),
          ...group(500, 'f', 'five'),
          ...group(18_999, 'm', 'other'),
        ]);
        changed?.();
        await query(0);
        const everything = answers(panel()).at(-1);
        expect(everything?.models).toHaveLength(500);
        expect(everything?.matched).toBe(20_000);
        // At most 500 entries, each short: the message of a catalog of 20,000 models is no more than
        // that of 500 (it was several MB).
        expect(JSON.stringify(everything).length).toBeLessThan(150_000);
        let seq = 1;
        for (const [filter, shown, matched] of [
          ['zzz', 0, 0],
          ['b500', 1, 1],
          ['five', 500, 500],
          ['big', 500, 501],
          ['model', 500, 20_000],
        ] as const) {
          const started = performance.now();
          await ask(seq++, filter);
          const elapsed = performance.now() - started;
          const last = answers(panel()).at(-1);
          expect([last?.models.length, last?.matched], filter).toEqual([shown, matched]);
          expect(last?.seq).toBe(seq - 1);
          // A filter over 20,000 models takes milliseconds, far below this.
          expect(elapsed, filter).toBeLessThan(2000);
        }
        // The first 500 in the catalog's order, not an arbitrary 500.
        expect(ids(answers(panel()).at(-1))?.slice(0, 2)).toEqual(['b0', 'b1']);
      });
    });
  });

  describe('the agent list: once per chat editor, not in every ViewSession (SPEC-CFG-07, #188)', () => {
    const agent = (index: number) => ({
      name: `agent-${String(index)}`.padEnd(256, 'n'),
      description: 'd'.repeat(300),
    });
    const catalog = (count: number, more = 0, models = ['a']): PickerState => ({
      agents: Array.from({ length: count }, (_, index) => agent(index)),
      moreAgents: more,
      models: {
        models: models.map((id) => ({ providerID: 'acme', id, name: id, providerName: 'Acme' })),
        notSetUp: [],
        moreModels: 0,
        moreProviders: 0,
      },
      loaded: true,
    });
    let state: PickerState;
    let changed: (() => void) | undefined;

    const make = (withPickers = true) => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        ...(withPickers
          ? {
              pickers: {
                get state() {
                  return state;
                },
                onDidChange: (listener: () => void) => {
                  changed = listener;
                  return { dispose: () => (changed = undefined) };
                },
                refresh: () => Promise.resolve(),
              },
            }
          : {}),
      });
    };
    const later = () => vi.advanceTimersByTimeAsync(PATCH_INTERVAL_MS * 2);
    const open = async (id = 'ses_a', index = 0) => {
      await openers.open(id);
      panel(index).receive({ type: 'ready' });
      await settle();
    };
    /** Every `agents` the patches of a chat editor carried. */
    const lists = (target: FakeWebviewPanel) =>
      patches(target).flatMap((patch) => (patch.agents ? [patch.agents] : []));
    const touch = async (title: string) => {
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title }));
      await later();
    };

    beforeEach(() => {
      state = catalog(2);
      make();
    });

    it.each([
      ['0 agents: an empty picker, not none', 0, 0],
      ['1 agent', 1, 0],
      ['n agents', 5, 0],
      [
        'very large: 200 agents of 256-character names, 300-character descriptions, 1000 more',
        200,
        1000,
      ],
    ])(
      'init carries the list once and the session only says the picker is there: %s',
      async (_, count, more) => {
        state = catalog(count, more);
        await open();
        const init = inits(panel())[0];
        expect(init?.session.agentPicker).toBe(true);
        expect(init?.session).not.toHaveProperty('agents');
        expect(init?.session).not.toHaveProperty('moreAgents');
        expect(init?.agents?.list).toEqual(state.agents);
        expect(init?.agents?.more).toBe(more > 0 ? more : undefined);
        expect(JSON.stringify(init?.session).length).toBeLessThan(2048);
      },
    );

    it('a busy session with 100 status and usage patches and 200 agents: no patch carries the list, each stays under 2 KB', async () => {
      state = catalog(200, 1000);
      await open();
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      await later();
      for (let index = 1; index <= 100; index++) {
        store.applyEvent(
          ev('session.usage.updated', {
            sessionID: 'ses_a',
            cost: index / 100,
            tokens: { input: index, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        );
        await later();
      }
      const sent = patches(panel());
      expect(sent.length).toBeGreaterThanOrEqual(100);
      for (const patch of sent) {
        expect(patch).not.toHaveProperty('agents');
        expect(patch.session).not.toHaveProperty('agents');
        expect(JSON.stringify(patch).length).toBeLessThan(2048);
      }
    });

    it('an agent catalog change sends one patch with the whole list; a models-only change sends none', async () => {
      await open();
      const before = posted(panel()).length;
      // Models only: the lists of the models change, the agents do not.
      state = catalog(2, 0, ['a', 'b']);
      changed?.();
      await later();
      expect(lists(panel())).toEqual([]);
      expect(posted(panel()).filter((message) => message.type === 'patch')).toHaveLength(0);
      expect(posted(panel()).length).toBe(before);
      // The same agents in a new catalog object (a read that found nothing new): none.
      state = catalog(2, 0, ['a', 'b', 'c']);
      changed?.();
      await later();
      expect(lists(panel())).toEqual([]);
      // Agents: one patch with the list, whole.
      state = catalog(3, 4, ['a', 'b', 'c']);
      changed?.();
      await later();
      expect(lists(panel())).toHaveLength(1);
      expect(lists(panel())[0]).toEqual({ list: state.agents, more: 4 });
      // Other changes of the session do not send it again.
      await touch('Another title');
      expect(lists(panel())).toHaveLength(1);
      // 1 agent, then 0: each is a patch; 0 is an empty list, not none.
      state = catalog(1);
      changed?.();
      await later();
      state = catalog(0);
      changed?.();
      await later();
      expect(lists(panel()).map((list) => list.list.length)).toEqual([3, 1, 0]);
    });

    it('hidden, then shown (a new init): the list comes again, and only once', async () => {
      await open();
      panel().setState({ visible: false, active: false });
      state = catalog(4);
      changed?.();
      await later();
      expect(lists(panel())).toEqual([]);
      panel().setState({ visible: true, active: true });
      panel().receive({ type: 'ready' });
      await settle();
      expect(inits(panel())).toHaveLength(2);
      expect(inits(panel())[1]?.agents?.list).toEqual(state.agents);
      await touch('After');
      expect(lists(panel())).toEqual([]);
    });

    it("a subagent's chat editor gets no agentPicker, no list and none after a change", async () => {
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      await open('ses_c');
      const init = inits(panel())[0];
      expect(init?.session.presence).toBe('known');
      expect(init?.session).not.toHaveProperty('agentPicker');
      expect(init).not.toHaveProperty('agents');
      state = catalog(5);
      changed?.();
      await later();
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_c', title: 'Child' }));
      await later();
      expect(lists(panel())).toEqual([]);
      expect(patches(panel()).every((patch) => !patch.session?.agentPicker)).toBe(true);
    });

    it('loading -> known: the picker and the list come with the patch; known -> deleted: the picker goes', async () => {
      await open('ses_new');
      const init = inits(panel())[0];
      expect(init?.session.presence).toBe('loading');
      expect(init?.session).not.toHaveProperty('agentPicker');
      expect(init).not.toHaveProperty('agents');
      store.applyEvent(ev('session.created', { sessionID: 'ses_new', title: 'New' }));
      await later();
      const known = patches(panel()).at(-1);
      expect(known?.session).toMatchObject({ presence: 'known', agentPicker: true });
      expect(known?.agents?.list).toEqual(state.agents);
      store.applyEvent(ev('session.deleted', { sessionID: 'ses_new' }));
      await later();
      const gone = patches(panel()).at(-1);
      expect(gone?.session?.presence).toBe('deleted');
      expect(gone?.session).not.toHaveProperty('agentPicker');
      expect(gone).not.toHaveProperty('agents');
    });

    it('a host without pickers: no agentPicker, no list', async () => {
      make(false);
      await open();
      const init = inits(panel())[0];
      expect(init?.session).not.toHaveProperty('agentPicker');
      expect(init).not.toHaveProperty('agents');
      await touch('Plain');
      expect(patches(panel()).length).toBeGreaterThan(0);
      expect(lists(panel())).toEqual([]);
    });

    it('two chat editors of two sessions each get the list, and a change reaches both once', async () => {
      await open('ses_a');
      await open('ses_b', 1);
      expect(inits(panel(0))[0]?.agents).toBeDefined();
      expect(inits(panel(1))[0]?.agents).toBeDefined();
      state = catalog(6);
      changed?.();
      await later();
      expect(lists(panel(0))).toHaveLength(1);
      expect(lists(panel(1))).toHaveLength(1);
    });
  });

  describe('slash commands (SPEC-CHAT-08, #170)', () => {
    let send: Mock<ChatActions['send']>;
    let command: Mock<NonNullable<ChatActions['command']>>;
    let confirm: Mock<(run: CommandRun) => Promise<Confirmation>>;
    let done: Mock<() => void>;
    let catalogState: CommandState;
    let catalogChanged: (() => void) | undefined;
    let executed: unknown[][];
    let spy: { mockRestore(): void } | undefined;
    let recheck: Mock<(items: readonly ContextItem[]) => Promise<ContextRecheck>>;
    /** A re-check that every item passes unchanged. */
    const passed = (items: readonly ContextItem[]): ContextRecheck => ({
      moved: items.map((item) => ({ item, from: item })),
      failed: [],
    });
    // `/rename <title>` (#222): the real SessionManager of the Rename command over the store, with a
    // client that answers like OpenCode (the event that renames the session in the store).
    let renamed: Mock<(sessionID: string, body: { title: string }) => Promise<void>>;
    let manager: SessionManager;
    let managerClient: { updateSession: typeof renamed } | undefined;
    // SPEC-CHAT-08 AC-2: the revert of /undo and /redo, mocked; without it the commands refuse.
    let revertDep: RevertControl | undefined;
    const chip = { kind: 'file' as const, uri: 'file:///work/a.ts', label: 'a.ts' };

    const make = (
      withCommands = true,
      check: (run: CommandRun) => Promise<Confirmation> = (run) => confirm(run),
    ) => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        actions: {
          send,
          command,
          cancel: () => Promise.resolve({ ok: true }),
          retry: () => Promise.resolve({ ok: true }),
          compactAndRetry: () => Promise.resolve({ ok: true }),
          continueInterrupted: () => Promise.resolve({ ok: true }),
        },
        ...(withCommands
          ? {
              commands: {
                catalog: {
                  get state() {
                    return catalogState;
                  },
                  has: (name: string) => catalogState.commands.some((one) => one.name === name),
                  onDidChange: (listener: () => void) => {
                    catalogChanged = listener;
                    return { dispose: () => (catalogChanged = undefined) };
                  },
                },
                confirm: check,
              },
            }
          : {}),
        rename: (sessionID, title) => manager.rename(sessionID, title),
        ...(revertDep ? { revert: revertDep } : {}),
        recheckContext: (items) => recheck(items),
      });
    };
    const ready = async () => {
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
      await settle();
    };
    const sendText = async (text: string, extra: Record<string, unknown> = {}) => {
      panel().receive({ type: 'send', sessionID: 'ses_a', text, ...extra });
      await settle();
    };
    const lastResult = () => results(panel()).at(-1);

    beforeEach(() => {
      send = vi.fn<ChatActions['send']>(() => Promise.resolve({ ok: true }));
      command = vi.fn<NonNullable<ChatActions['command']>>(() => Promise.resolve({ ok: true }));
      done = vi.fn<() => void>();
      confirm = vi.fn<(run: CommandRun) => Promise<Confirmation>>(() =>
        Promise.resolve({ ok: true, done }),
      );
      catalogState = {
        commands: [{ name: 'init', description: 'Create AGENTS.md' }, { name: 'review' }],
        more: 0,
        loaded: true,
      };
      catalogChanged = undefined;
      renamed = vi.fn((sessionID: string, body: { title: string }) => {
        store.applyEvent(ev('session.renamed', { sessionID, title: body.title }));
        return Promise.resolve();
      });
      managerClient = { updateSession: renamed };
      manager = new SessionManager({
        store,
        client: () => managerClient as never,
        stop: () => Promise.resolve({ ok: true }),
        log: { debug: () => undefined, warn: () => undefined },
        t: format,
      });
      recheck = vi.fn((items) => Promise.resolve(passed(items)));
      executed = [];
      spy = vi.spyOn(vscodeCommands, 'executeCommand').mockImplementation((...args: unknown[]) => {
        executed.push(args);
        if (args[0] === COMMANDS.sessionNew) {
          // The mock's type says undefined; the real command answers the new session's ID.
          return openers.open('ses_b').then(() => 'ses_b') as unknown as Promise<undefined>;
        }
        return Promise.resolve(undefined);
      });
      revertDep = undefined;
      make();
    });

    afterEach(() => {
      spy?.mockRestore();
    });

    it("sends the list in `init`: the extension's own first, then OpenCode's", async () => {
      await ready();
      expect(inits(panel())[0]?.commands?.map((one) => `${one.source}:${one.name}`)).toEqual([
        'client:new',
        'client:compact',
        'client:models',
        'client:agents',
        'client:rename',
        'client:undo',
        'client:redo',
        'opencode:init',
        'opencode:review',
      ]);
    });

    it('sends the list in a patch only when the catalog changed, not with every patch', async () => {
      await ready();
      store.applyEvent(ev('session.renamed', { sessionID: 'ses_a', title: 'Renamed' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).every((patch) => patch.commands === undefined)).toBe(true);
      catalogState = { ...catalogState, commands: [...catalogState.commands, { name: 'ship' }] };
      catalogChanged?.();
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(
        patches(panel())
          .at(-1)
          ?.commands?.map((one) => one.name),
      ).toContain('ship');
      const count = patches(panel()).length;
      catalogChanged?.();
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel())).toHaveLength(count);
    });

    // SPEC-CHAT-08 AC-1
    it("runs OpenCode's command after the check, with its argument and the chips; never logs its name", async () => {
      await ready();
      editors.addContext('ses_a', [chip]);
      await sendText('/review src/a.ts and more', { contextItems: [chip] });
      expect(confirm.mock.calls).toEqual([
        [{ name: 'review', argument: 'src/a.ts and more', folder: '/work' }],
      ]);
      expect(done).toHaveBeenCalledOnce();
      expect(command.mock.calls).toEqual([['ses_a', 'review', 'src/a.ts and more', [chip]]]);
      expect(send).not.toHaveBeenCalled();
      expect(lastResult()).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: '/review src/a.ts and more',
        contextItems: [chip],
      });
      expect(JSON.stringify(debug.mock.calls)).not.toContain('review');
    });

    it('runs nothing when the user does not allow it: the draft and the chips stay', async () => {
      confirm.mockResolvedValue({ ok: false, error: 'The command was not run.' });
      await ready();
      await sendText('/review');
      expect(command).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(lastResult()).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: 'The command was not run.',
      });
    });

    it('refuses a chip the host did not add before it asks', async () => {
      await ready();
      await sendText('/review', { contextItems: [chip] });
      expect(confirm).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      expect(lastResult()?.ok).toBe(false);
    });

    it('sends an unknown `/xyz`, `/` in the middle and a leading space as a message', async () => {
      await ready();
      for (const text of ['/xyz do it', 'see /review', ' /review', '/usr/lib/x']) {
        await sendText(text);
      }
      expect(send.mock.calls.map((call) => call[1])).toEqual([
        '/xyz do it',
        'see /review',
        ' /review',
        '/usr/lib/x',
      ]);
      expect(confirm).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
    });

    it('runs a name of 10,000 characters, which the list does not show, after the check', async () => {
      const long = 'x'.repeat(10_000);
      catalogState = { commands: [{ name: long }], more: 0, loaded: true };
      await ready();
      expect(inits(panel())[0]?.commands?.some((one) => one.name === long)).toBe(false);
      await sendText(`/${long} go`);
      expect(confirm.mock.calls.map((call) => call[0].name)).toEqual([long]);
      expect(command.mock.calls).toEqual([['ses_a', long, 'go', []]]);
    });

    it('with 0 commands of OpenCode, `/review` is a message', async () => {
      catalogState = { commands: [], more: 0, loaded: true };
      await ready();
      await sendText('/review');
      expect(send.mock.calls.map((call) => call[1])).toEqual(['/review']);
    });

    it('/models and /agents open the lists in the chat (issue 204); the command leaves the draft, the chips stay', async () => {
      await ready();
      editors.addContext('ses_a', [chip]);
      await sendText('/models', { contextItems: [chip] });
      expect(posted(panel())).toContainEqual({
        type: 'run',
        protocol: PROTOCOL,
        action: 'modelList',
      });
      expect(executed).not.toContainEqual([COMMANDS.sessionSelectModel, 'ses_a']);
      expect(lastResult()).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: true,
        text: '/models',
        contextItems: [],
      });
      await sendText('/agents');
      expect(posted(panel())).toContainEqual({
        type: 'run',
        protocol: PROTOCOL,
        action: 'agentList',
      });
      expect(confirm).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
    });

    it("/models and /agents in a subagent's chat are refused with a hint, no list is asked for (issue 204)", async () => {
      await ready();
      store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
      await openers.open('ses_c');
      const child = panel(1);
      child.receive({ type: 'ready' });
      await settle();
      for (const name of ['models', 'agents']) {
        child.receive({ type: 'send', sessionID: 'ses_c', text: `/${name}` });
        await settle();
        expect(results(child).at(-1)).toEqual({
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: false,
          error: 'The model and the agent cannot be changed in the chat of a subagent.',
          contextItems: [],
        });
      }
      expect(
        posted(child).filter(
          (message) =>
            message.type === 'run' &&
            (message.action === 'modelList' || message.action === 'agentList'),
        ),
      ).toEqual([]);
      expect(executed).not.toContainEqual([COMMANDS.sessionSelectModel, 'ses_c']);
      expect(send).not.toHaveBeenCalled();
    });

    it('/compact compacts the idle session; while it works it is refused and the draft stays', async () => {
      await ready();
      await sendText('/compact');
      expect(executed).toContainEqual([COMMANDS.sessionCompact, 'ses_a']);
      expect(lastResult()?.ok).toBe(true);
      store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
      executed.length = 0;
      await sendText('/compact');
      expect(executed).toEqual([]);
      expect(lastResult()).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: 'OpenCode is still working on this session. Wait for it or stop it.',
        contextItems: [],
      });
    });

    // SPEC-CHAT-08 AC-2
    describe('/undo and /redo go to the revert, not to OpenCode', () => {
      let undo: Mock<RevertControl['undo']>;
      let redo: Mock<RevertControl['redo']>;
      const withRevert = () => {
        undo = vi.fn<RevertControl['undo']>(() => Promise.resolve({ ok: true }));
        redo = vi.fn<RevertControl['redo']>(() => Promise.resolve({ ok: true }));
        revertDep = {
          revert: () => Promise.resolve({ ok: true }),
          undoRevert: () => Promise.resolve({ ok: true }),
          undo,
          redo,
        };
        make();
      };

      it.each([
        ['undo', 1],
        ['redo', 1],
        ['undo', 3],
        ['redo', 3],
        ['undo', 200],
      ] as const)(
        '/%s sent %i times: the revert steps each time, nothing is sent',
        async (name, count) => {
          withRevert();
          await ready();
          for (let i = 0; i < count; i++) {
            await sendText(`/${name}`);
            expect(lastResult()).toMatchObject({ ok: true, text: `/${name}` });
          }
          const [run, other] = name === 'undo' ? [undo, redo] : [redo, undo];
          expect(run.mock.calls).toEqual(Array.from({ length: count }, () => ['ses_a']));
          expect(other).not.toHaveBeenCalled();
          expect(send).not.toHaveBeenCalled();
          expect(command).not.toHaveBeenCalled();
          expect(confirm).not.toHaveBeenCalled();
        },
      );

      it('an OpenCode command of the same name does not take it: the extension wins', async () => {
        catalogState = { commands: [{ name: 'undo' }, { name: 'redo' }], more: 0, loaded: true };
        withRevert();
        await ready();
        await sendText('/undo');
        await sendText('/redo');
        expect(undo).toHaveBeenCalledTimes(1);
        expect(redo).toHaveBeenCalledTimes(1);
        expect(command).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      });

      it('a revert that cannot step (nothing to undo) answers with its message, the draft stays', async () => {
        withRevert();
        undo.mockResolvedValueOnce({ ok: false, error: 'There is nothing to undo.' });
        await ready();
        await sendText('/undo');
        expect(lastResult()).toMatchObject({ ok: false, error: 'There is nothing to undo.' });
        expect(lastResult()).not.toHaveProperty('text');
        expect(send).not.toHaveBeenCalled();
      });

      it('takes no text after it, and is never a message: with a space first it is one', async () => {
        withRevert();
        await ready();
        await sendText('/undo please');
        expect(lastResult()?.error).toBe(
          '/undo takes no text after it. To send the text as a message, start it with a space.',
        );
        await sendText('/redo again');
        expect(lastResult()?.error).toBe(
          '/redo takes no text after it. To send the text as a message, start it with a space.',
        );
        expect(undo).not.toHaveBeenCalled();
        expect(redo).not.toHaveBeenCalled();
        await sendText(' /undo');
        expect(send.mock.calls.map((call) => call[1])).toEqual([' /undo']);
      });

      it('without the revert (not connected) it refuses, and still does not send', async () => {
        await ready();
        await sendText('/undo');
        expect(lastResult()).toMatchObject({ ok: false, error: 'Not connected to OpenCode.' });
        expect(send).not.toHaveBeenCalled();
      });
    });

    it('refuses text after /compact, /models and /agents, with a hint', async () => {
      await ready();
      for (const name of ['compact', 'models', 'agents']) {
        await sendText(`/${name} please`);
        expect(lastResult()?.error).toBe(
          `/${name} takes no text after it. To send the text as a message, start it with a space.`,
        );
      }
      expect(executed).toEqual([]);
    });

    it('/new opens a new session; the text after it becomes its draft', async () => {
      await ready();
      await sendText('/new Fix the build');
      expect(executed).toContainEqual([COMMANDS.sessionNew]);
      expect(lastResult()).toMatchObject({ ok: true, text: '/new Fix the build' });
      panel(1).receive({ type: 'ready' });
      await settle();
      expect(posted(panel(1))).toContainEqual({
        type: 'addDraft',
        protocol: PROTOCOL,
        text: 'Fix the build',
      });
    });

    describe('/new takes the chips along (SPEC-CHAT-09, SPEC-CHAT-08, #206)', () => {
      const file = (index: number): ContextItem => ({
        kind: 'file',
        uri: `file:///work/f${String(index)}.ts`,
        label: `f${String(index)}.ts`,
      });
      const files = (count: number) => Array.from({ length: count }, (_, index) => file(index));
      const agent: ContextItem = { kind: 'agent', name: 'reviewer', label: '@reviewer' };
      const adds = (index: number) =>
        posted(panel(index)).filter(
          (message): message is AddContextMessage => message.type === 'addContext',
        );
      const warnings = () =>
        mock.notifications.filter((note) => note.kind === 'warning').map((note) => note.message);
      /** The chips are in the row of ses_a (the host added them), then `/new <rest>` goes. */
      const newWith = async (chips: ContextItem[], rest = 'Next') => {
        await ready();
        if (chips.length > 0) editors.addContext('ses_a', chips);
        await sendText(`/new ${rest}`, { contextItems: chips });
      };
      /** Whether ses_a's chat editor still sends the chip (its grants hold it). */
      const oldSends = async (chip: ContextItem) => {
        send.mockClear();
        panel().receive({ type: 'send', sessionID: 'ses_a', text: 'Old', contextItems: [chip] });
        await settle();
        return send.mock.calls.length === 1;
      };

      it('0 chips: nothing is checked or added, the row stays as it is', async () => {
        await newWith([]);
        expect(recheck).not.toHaveBeenCalled();
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1)).toEqual([]);
        expect(lastResult()).toMatchObject({ ok: true, text: '/new Next', contextItems: [] });
      });

      // SPEC-CHAT-08 AC-6
      it('1 chip moves: the old grants shrink, the new hold it, a send in the new chat editor passes', async () => {
        await newWith([file(1)]);
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(recheck.mock.calls).toEqual([[[file(1)]]]);
        expect(adds(1).map((message) => message.items)).toEqual([[file(1)]]);
        expect(posted(panel(1))).toContainEqual({
          type: 'addDraft',
          protocol: PROTOCOL,
          text: 'Next',
        });
        // The result names the chip: it leaves the old row with the text.
        expect(lastResult()).toMatchObject({ ok: true, contextItems: [file(1)] });
        expect(await oldSends(file(1))).toBe(false);
        panel(1).receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'New',
          contextItems: [file(1)],
        });
        await settle();
        expect(send.mock.calls).toEqual([['ses_b', 'New', [file(1)]]]);
        expect(warnings()).toEqual([]);
      });

      it('100 chips: one add of 100, and all of them leave the old row', async () => {
        await newWith(files(100));
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1)).toHaveLength(1);
        expect(adds(1)[0]?.items).toEqual(files(100));
        expect(lastResult()?.contextItems).toEqual(files(100));
        expect(await oldSends(file(0))).toBe(false);
        expect(await oldSends(file(99))).toBe(false);
      });

      it('a chip that fails the check stays in the old row with a warning; the other 99 move', async () => {
        const all = files(100);
        const rest = all.filter((_, index) => index !== 7);
        recheck.mockResolvedValue({
          moved: rest.map((item) => ({ item, from: item })),
          failed: [
            {
              item: file(7),
              error:
                'f7.ts is no file or folder in the workspace. Only those can be sent to OpenCode.',
            },
          ],
        });
        await newWith(all);
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1)[0]?.items).toEqual(rest);
        expect(lastResult()?.contextItems).toEqual(rest);
        expect(warnings()).toEqual([
          'f7.ts is no file or folder in the workspace. Only those can be sent to OpenCode. It stays in this chat editor.',
        ]);
        // The failed chip is still the old editor's: it sends from there.
        expect(await oldSends(file(7))).toBe(true);
        expect(await oldSends(file(8))).toBe(false);
      });

      it('several failures: the count and the first, and nothing moves if all fail', async () => {
        recheck.mockResolvedValue({
          moved: [],
          failed: [
            { item: file(0), error: 'a is gone.' },
            { item: file(1), error: 'b is gone.' },
          ],
        });
        await newWith(files(2));
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(warnings()).toEqual(['2 items stay in this chat editor. The first: a is gone.']);
        expect(adds(1)).toEqual([]);
        expect(lastResult()).toMatchObject({ ok: true, contextItems: [] });
        expect(await oldSends(file(0))).toBe(true);
      });

      describe('a chip the host did not add never refuses /new (owner decision)', () => {
        const WARN_ONE =
          'f2.ts was not added in this chat editor and does not go along. It stays here.';

        it('0 granted + 1 ungranted: the session is created, nothing moves, a warning names the chip', async () => {
          await ready();
          await sendText('/new Next', { contextItems: [file(2)] });
          expect(executed).toContainEqual([COMMANDS.sessionNew]);
          expect(recheck).not.toHaveBeenCalled();
          expect(warnings()).toEqual([WARN_ONE]);
          expect(lastResult()).toEqual({
            type: 'result',
            protocol: PROTOCOL,
            action: 'send',
            ok: true,
            text: '/new Next',
            contextItems: [],
          });
          panel(1).receive({ type: 'ready' });
          await settle();
          expect(adds(1)).toEqual([]);
          expect(posted(panel(1))).toContainEqual({
            type: 'addDraft',
            protocol: PROTOCOL,
            text: 'Next',
          });
        });

        it('1 granted + 1 ungranted: the granted one moves, the other stays with a warning', async () => {
          await ready();
          editors.addContext('ses_a', [file(1)]);
          await sendText('/new Next', { contextItems: [file(1), file(2)] });
          expect(recheck.mock.calls).toEqual([[[file(1)]]]);
          panel(1).receive({ type: 'ready' });
          await settle();
          expect(adds(1)[0]?.items).toEqual([file(1)]);
          expect(lastResult()?.contextItems).toEqual([file(1)]);
          expect(warnings()).toEqual([WARN_ONE]);
          // The ungranted one never got a grant: no editor sends it.
          expect(await oldSends(file(2))).toBe(false);
          expect(await oldSends(file(1))).toBe(false);
        });

        it('100 chips with 1 ungranted: 99 move in one add, the warning names the one', async () => {
          const all = files(100);
          await ready();
          editors.addContext(
            'ses_a',
            all.filter((_, index) => index !== 2),
          );
          await sendText('/new', { contextItems: all });
          panel(1).receive({ type: 'ready' });
          await settle();
          expect(adds(1)).toHaveLength(1);
          expect(adds(1)[0]?.items).toEqual(all.filter((_, index) => index !== 2));
          expect(lastResult()?.contextItems).toEqual(all.filter((_, index) => index !== 2));
          expect(warnings()).toEqual([WARN_ONE]);
        });

        it('several ungranted: the count and the first; with a failed re-check both warnings', async () => {
          recheck.mockResolvedValue({
            moved: [],
            failed: [{ item: file(1), error: 'a is gone.' }],
          });
          await ready();
          editors.addContext('ses_a', [file(1)]);
          await sendText('/new', { contextItems: [file(1), file(2), file(3)] });
          expect(warnings()).toEqual([
            '2 items were not added in this chat editor and do not go along. They stay here. The first: f2.ts',
            'a is gone. It stays in this chat editor.',
          ]);
        });

        it('no session created: no warning, the row is as it was', async () => {
          spy?.mockRestore();
          spy = vi.spyOn(vscodeCommands, 'executeCommand').mockResolvedValue(undefined);
          await ready();
          await sendText('/new', { contextItems: [file(2)] });
          expect(warnings()).toEqual([]);
          expect(lastResult()).toMatchObject({ ok: false, contextItems: [] });
        });
      });

      it('no session created: the chips stay in the old row', async () => {
        spy?.mockRestore();
        spy = vi.spyOn(vscodeCommands, 'executeCommand').mockResolvedValue(undefined);
        await newWith([file(1)]);
        expect(recheck).not.toHaveBeenCalled();
        expect(lastResult()).toMatchObject({
          ok: false,
          error: 'No new session was created.',
          contextItems: [],
        });
        expect(await oldSends(file(1))).toBe(true);
      });

      it('a session without a chat editor: nothing moves', async () => {
        spy?.mockRestore();
        spy = vi.spyOn(vscodeCommands, 'executeCommand').mockResolvedValue('ses_none' as never);
        await newWith([file(1)]);
        expect(recheck).not.toHaveBeenCalled();
        expect(lastResult()).toMatchObject({ ok: true, contextItems: [] });
        expect(await oldSends(file(1))).toBe(true);
      });

      it('the old chat editor closed during the creation: the chips still move, its result is dropped', async () => {
        spy?.mockRestore();
        spy = vi.spyOn(vscodeCommands, 'executeCommand').mockImplementation(async () => {
          await openers.open('ses_b');
          panel(0).dispose();
          return 'ses_b' as never;
        });
        await newWith([file(1), file(2)]);
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(recheck.mock.calls).toEqual([[[file(1), file(2)]]]);
        expect(adds(1)[0]?.items).toEqual([file(1), file(2)]);
        expect(results(panel(0))).toEqual([]);
        panel(1).receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'New',
          contextItems: [file(1), file(2)],
        });
        await settle();
        expect(send).toHaveBeenCalledOnce();
      });

      it('the old chat editor closed during the check: the chips move all the same', async () => {
        recheck.mockImplementation((items) => {
          panel(0).dispose();
          return Promise.resolve(passed(items));
        });
        await newWith([file(1)]);
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1)[0]?.items).toEqual([file(1)]);
        expect(results(panel(0))).toEqual([]);
      });

      it('the new chat editor closed during the check: nothing moves, the chips stay', async () => {
        recheck.mockImplementation((items) => {
          panel(1).dispose();
          return Promise.resolve(passed(items));
        });
        await newWith([file(1)]);
        expect(lastResult()).toMatchObject({ ok: true, contextItems: [] });
        expect(await oldSends(file(1))).toBe(true);
      });

      it('the check failing keeps the chips and still creates the session', async () => {
        recheck.mockRejectedValue(new Error('boom'));
        await newWith([file(1)]);
        expect(executed).toContainEqual([COMMANDS.sessionNew]);
        expect(lastResult()).toMatchObject({ ok: true, contextItems: [] });
        expect(await oldSends(file(1))).toBe(true);
      });

      it('the new chat editor not ready yet gets the chips after its `init`', async () => {
        await newWith([file(1)]);
        expect(adds(1)).toEqual([]);
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1).map((message) => message.items)).toEqual([[file(1)]]);
        // Granted from the add on, ready or not.
        panel(1).receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'New',
          contextItems: [file(1)],
        });
        await settle();
        expect(send.mock.calls).toEqual([['ses_b', 'New', [file(1)]]]);
      });

      it('an agent chip moves without a grant, among files', async () => {
        await ready();
        editors.addContext('ses_a', [file(1)]);
        await sendText('/new', { contextItems: [agent, file(1)] });
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(recheck.mock.calls).toEqual([[[agent, file(1)]]]);
        expect(adds(1)[0]?.items).toEqual([agent, file(1)]);
        expect(lastResult()?.contextItems).toEqual([agent, file(1)]);
        // No draft without a rest of the line.
        expect(posted(panel(1)).some((message) => message.type === 'addDraft')).toBe(false);
      });

      it('a re-checked copy is what the new chat editor holds; the old chip leaves by its own key', async () => {
        const badged: ContextItem = {
          kind: 'file',
          uri: 'file:///work/f1.ts',
          label: 'f1.ts',
          ignored: true,
        };
        recheck.mockResolvedValue({ moved: [{ item: badged, from: file(1) }], failed: [] });
        await newWith([file(1)]);
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1)[0]?.items).toEqual([badged]);
        expect(lastResult()?.contextItems).toEqual([file(1)]);
        panel(1).receive({
          type: 'send',
          sessionID: 'ses_b',
          text: 'New',
          contextItems: [file(1)],
        });
        await settle();
        expect(send.mock.calls).toEqual([['ses_b', 'New', [badged]]]);
      });

      it("re-checks and moves the host's copy of a chip, not the webview's (label, badge)", async () => {
        await ready();
        editors.addContext('ses_a', [file(1)]);
        await sendText('/new', { contextItems: [{ ...file(1), label: 'evil', ignored: true }] });
        expect(recheck.mock.calls).toEqual([[[file(1)]]]);
        expect(recheck.mock.calls[0]?.[0][0]).not.toHaveProperty('ignored');
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1)[0]?.items).toEqual([file(1)]);
        expect(lastResult()?.contextItems).toEqual([file(1)]);
      });

      it('a second /new with chips while the first one checks is refused; one without chips runs', async () => {
        let release: () => void = () => undefined;
        recheck.mockImplementation(
          (items) =>
            new Promise((resolve) => {
              release = () => resolve(passed(items));
            }),
        );
        await ready();
        editors.addContext('ses_a', [file(1)]);
        await sendText('/new One', { contextItems: [file(1)] });
        const created = () => executed.filter((call) => call[0] === COMMANDS.sessionNew).length;
        expect(created()).toBe(1);
        await sendText('/new Two', { contextItems: [file(1)] });
        expect(lastResult()).toMatchObject({
          ok: false,
          error: '/new is still running. Wait for it to finish.',
          contextItems: [],
        });
        expect(created()).toBe(1);
        // Without chips nothing can move twice, and it does not clear the flag of the first.
        await sendText('/new Three');
        expect(created()).toBe(2);
        await sendText('/new Four', { contextItems: [file(1)] });
        expect(created()).toBe(2);
        release();
        await settle();
        expect(recheck).toHaveBeenCalledOnce();
        panel(1).receive({ type: 'ready' });
        await settle();
        expect(adds(1).map((message) => message.items)).toEqual([[file(1)]]);
        // Done: the next /new with chips runs again.
        editors.addContext('ses_a', [file(2)]);
        await sendText('/new Five', { contextItems: [file(2)] });
        expect(created()).toBe(3);
        release();
        await settle();
        expect(recheck).toHaveBeenCalledTimes(2);
      });

      describe('a chip removed from the old row while /new runs does not move', () => {
        const removeChip = (kept: ContextItem[]) =>
          panel(0).receive({
            type: 'stateSaved',
            state: {
              protocol: PROTOCOL,
              sessionID: 'ses_a',
              draft: '',
              contextItems: kept,
              contextSeq: adds(0)[0]?.seq,
            },
          });
        const rowOfTwo = async () => {
          await ready();
          editors.addContext('ses_a', [file(1), file(2)]);
          // The webview applied the add: both chips are listed, so a state without one removes it.
          removeChip([file(1), file(2)]);
        };

        it('during the creation of the session', async () => {
          await rowOfTwo();
          spy?.mockRestore();
          spy = vi.spyOn(vscodeCommands, 'executeCommand').mockImplementation(async () => {
            await openers.open('ses_b');
            removeChip([file(2)]);
            return 'ses_b' as never;
          });
          await sendText('/new', { contextItems: [file(1), file(2)] });
          expect(recheck.mock.calls).toEqual([[[file(2)]]]);
          panel(1).receive({ type: 'ready' });
          await settle();
          expect(adds(1)[0]?.items).toEqual([file(2)]);
          expect(lastResult()?.contextItems).toEqual([file(2)]);
        });

        it('during the check', async () => {
          await rowOfTwo();
          recheck.mockImplementation((items) => {
            removeChip([file(2)]);
            return Promise.resolve(passed(items));
          });
          await sendText('/new', { contextItems: [file(1), file(2)] });
          panel(1).receive({ type: 'ready' });
          await settle();
          expect(adds(1)[0]?.items).toEqual([file(2)]);
          expect(lastResult()?.contextItems).toEqual([file(2)]);
          expect(await oldSends(file(2))).toBe(false);
        });

        it('all removed: nothing is checked, nothing moves, the session is still created', async () => {
          await rowOfTwo();
          spy?.mockRestore();
          spy = vi.spyOn(vscodeCommands, 'executeCommand').mockImplementation(async () => {
            await openers.open('ses_b');
            removeChip([]);
            return 'ses_b' as never;
          });
          await sendText('/new Next', { contextItems: [file(1), file(2)] });
          expect(recheck).not.toHaveBeenCalled();
          expect(lastResult()).toMatchObject({ ok: true, contextItems: [] });
        });
      });

      it('the new chat editor closed during the check: no warning that claims a move or a stay', async () => {
        recheck.mockImplementation(() => {
          panel(1).dispose();
          return Promise.resolve({
            moved: [{ item: file(1), from: file(1) }],
            failed: [{ item: file(2), error: 'b is gone.' }],
          });
        });
        await ready();
        editors.addContext('ses_a', [file(1), file(2)]);
        await sendText('/new', { contextItems: [file(1), file(2)] });
        expect(warnings()).toEqual([]);
        expect(lastResult()).toMatchObject({ ok: true, contextItems: [] });
        expect(await oldSends(file(1))).toBe(true);
      });
    });

    describe('/rename (#222)', () => {
      const failed = (error: string) => ({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error,
        contextItems: [],
      });

      // SPEC-CHAT-08 AC-3
      it("alone opens the Rename input box of this chat editor's session; the draft leaves, nothing is renamed", async () => {
        await ready();
        await sendText('/rename');
        expect(executed).toEqual([[COMMANDS.sessionRename, 'ses_a']]);
        expect(lastResult()).toEqual({
          type: 'result',
          protocol: PROTOCOL,
          action: 'send',
          ok: true,
          text: '/rename',
          contextItems: [],
        });
        expect(renamed).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(command).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
      });

      it('with a title renames the session of this chat editor at once; the tab follows; nothing goes to OpenCode as a message', async () => {
        await ready();
        await sendText('/rename   Release plan  ');
        expect(renamed.mock.calls).toEqual([['ses_a', { title: 'Release plan' }]]);
        expect(executed).toEqual([]);
        expect(lastResult()).toMatchObject({ ok: true, text: '/rename   Release plan  ' });
        expect(panel().title).toBe('Release plan');
        expect(send).not.toHaveBeenCalled();
        expect(command).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
      });

      it('renames the chat editor that sent it, not another one', async () => {
        await ready();
        await openers.open('ses_b');
        panel(1).receive({ type: 'ready' });
        await settle();
        panel(1).receive({ type: 'send', sessionID: 'ses_b', text: '/rename Other' });
        await settle();
        expect(renamed.mock.calls).toEqual([['ses_b', { title: 'Other' }]]);
        expect(panel(0).title).toBe('Fix the build');
      });

      it('1 character is a title; the limit is 200 characters: 200 pass, 201 are refused with the count', async () => {
        await ready();
        await sendText('/rename x');
        expect(renamed.mock.calls.at(-1)).toEqual(['ses_a', { title: 'x' }]);
        expect(lastResult()?.ok).toBe(true);
        const edge = 'y'.repeat(MAX_TITLE_LENGTH);
        await sendText(`/rename ${edge}`);
        expect(renamed.mock.calls.at(-1)).toEqual(['ses_a', { title: edge }]);
        renamed.mockClear();
        await sendText(`/rename ${edge}z`);
        expect(renamed).not.toHaveBeenCalled();
        expect(lastResult()).toEqual(
          failed(`The title is too long: 201 characters, ${String(MAX_TITLE_LENGTH)} at most.`),
        );
      });

      it('a 256-character title is too long, 1,000 and 262,144 characters too, with their count; the draft stays', async () => {
        await ready();
        for (const length of [256, 1000, 262_000]) {
          await sendText(`/rename ${'q'.repeat(length)}`);
          expect(lastResult()).toEqual(
            failed(
              `The title is too long: ${String(length)} characters, ${String(MAX_TITLE_LENGTH)} at most.`,
            ),
          );
        }
        expect(renamed).not.toHaveBeenCalled();
      });

      it('a title of only white space, controls or hidden characters is empty, so `/rename ` is the plain command', async () => {
        await ready();
        for (const title of ['\u200b', '\u202e\u200b', '\u3164', '\u0001']) {
          await sendText(`/rename ${title}`);
          expect(lastResult(), JSON.stringify(title)).toEqual(
            failed('The title must not be empty.'),
          );
        }
        // Only spaces: the line is trimmed to `/rename`, which opens the input box.
        await sendText('/rename    ');
        expect(executed).toEqual([[COMMANDS.sessionRename, 'ses_a']]);
        expect(renamed).not.toHaveBeenCalled();
      });

      it('removes hidden and bidirectional characters from the title and makes it one line', async () => {
        await ready();
        await sendText('/rename a\u202eb\u200bc\nd');
        expect(renamed.mock.calls).toEqual([['ses_a', { title: 'abc d' }]]);
      });

      it('an unchanged title sends nothing and counts as done', async () => {
        await ready();
        await sendText('/rename Fix the build');
        expect(renamed).not.toHaveBeenCalled();
        expect(lastResult()?.ok).toBe(true);
      });

      it('works while the session works, and in the chat of a subagent', async () => {
        await ready();
        store.applyEvent(ev('session.execution.started', { sessionID: 'ses_a' }));
        await sendText('/rename While busy');
        expect(renamed.mock.calls.at(-1)).toEqual(['ses_a', { title: 'While busy' }]);
        expect(lastResult()?.ok).toBe(true);
        store.applyEvent(ev('session.created', { sessionID: 'ses_c', parentID: 'ses_a' }));
        await openers.open('ses_c');
        const child = panel(1);
        child.receive({ type: 'ready' });
        await settle();
        child.receive({ type: 'send', sessionID: 'ses_c', text: '/rename Helper' });
        await settle();
        expect(renamed.mock.calls.at(-1)).toEqual(['ses_c', { title: 'Helper' }]);
        expect(results(child).at(-1)?.ok).toBe(true);
      });

      it('says so when OpenCode is not connected and keeps the draft', async () => {
        await ready();
        managerClient = undefined;
        await sendText('/rename Later');
        expect(lastResult()).toEqual(failed('Not connected to OpenCode.'));
        expect(renamed).not.toHaveBeenCalled();
      });

      it('says what OpenCode reported when the rename fails; the title is not logged', async () => {
        renamed.mockRejectedValueOnce(new OpenCodeError(403, 'Forbidden', 'No access', null));
        await ready();
        await sendText('/rename Secret title');
        expect(lastResult()).toEqual(
          failed('The session was not renamed. OpenCode reported: No access'),
        );
        expect(JSON.stringify(debug.mock.calls)).not.toContain('Secret title');
      });

      it('without a host rename it says OpenCode is not connected, and never sends the text as a message', async () => {
        editors.dispose();
        editors = new ChatEditors({
          extensionUri: new Uri(EXT) as never,
          store,
          connection,
          logger: { debug, info: () => undefined, warn: () => undefined },
          openers,
          start,
          commands: {
            catalog: {
              get state() {
                return catalogState;
              },
              has: (name: string) => catalogState.commands.some((one) => one.name === name),
              onDidChange: () => ({ dispose: () => undefined }),
            },
            confirm,
          },
        });
        await ready();
        await sendText('/rename Title');
        expect(lastResult()).toEqual(failed('Not connected to OpenCode.'));
        expect(send).not.toHaveBeenCalled();
      });

      it("an OpenCode command named `rename`: the extension's wins; OpenCode's runs only when chosen from the list", async () => {
        catalogState = {
          commands: [{ name: 'rename', description: 'Project rename' }, { name: 'review' }],
          more: 0,
          loaded: true,
        };
        await ready();
        const list = inits(panel())[0]?.commands?.filter((one) => one.name === 'rename');
        expect(list?.map((one) => one.source)).toEqual(['client', 'opencode']);
        await sendText('/rename New name');
        expect(renamed.mock.calls).toEqual([['ses_a', { title: 'New name' }]]);
        expect(command).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
        await sendText('/rename x', { slash: 'opencode' });
        expect(confirm.mock.calls.map((call) => call[0].name)).toEqual(['rename']);
        expect(command.mock.calls).toEqual([['ses_a', 'rename', 'x', []]]);
        expect(renamed).toHaveBeenCalledOnce();
      });
    });

    it('/new says so when no session was created, and keeps the draft', async () => {
      spy?.mockRestore();
      spy = vi.spyOn(vscodeCommands, 'executeCommand').mockResolvedValue(undefined);
      await ready();
      await sendText('/new');
      expect(lastResult()).toMatchObject({ ok: false, error: 'No new session was created.' });
    });

    it("a clash: `/new` is the extension's, OpenCode's `new` only when chosen from the list", async () => {
      catalogState = {
        commands: [{ name: 'new', description: 'Project new' }],
        more: 0,
        loaded: true,
      };
      await ready();
      await sendText('/new');
      expect(command).not.toHaveBeenCalled();
      expect(executed).toContainEqual([COMMANDS.sessionNew]);
      await sendText('/new x', { slash: 'opencode' });
      expect(confirm.mock.calls.map((call) => call[0].name)).toEqual(['new']);
      expect(command.mock.calls).toEqual([['ses_a', 'new', 'x', []]]);
      // Any other value is no send of the protocol.
      await sendText('/new', { slash: 'client' });
      expect(lastResult()).toMatchObject({ ok: false, error: 'The message could not be sent.' });
    });

    it("passes the choice about held messages on, and the command's queued result (SPEC-CHAT-07)", async () => {
      command.mockResolvedValueOnce({ ok: false, error: 'Held.', held: 2 });
      command.mockResolvedValueOnce({ ok: true, queued: true });
      await ready();
      await sendText('/review');
      expect(lastResult()).toMatchObject({ ok: false, held: 2 });
      await sendText('/review', { held: 'send' });
      expect(command.mock.calls).toEqual([
        ['ses_a', 'review', '', []],
        ['ses_a', 'review', '', [], 'send'],
      ]);
      expect(lastResult()).toMatchObject({ ok: true, queued: true, text: '/review' });
    });

    it('keeps a Run only once the command went to OpenCode (N5): not after a failed or held send', async () => {
      command.mockResolvedValueOnce({ ok: false, error: 'Boom.' });
      command.mockResolvedValueOnce({ ok: false, error: 'Held.', held: 1 });
      command.mockResolvedValueOnce({ ok: true, queued: true });
      await ready();
      await sendText('/review');
      await sendText('/review');
      expect(done).not.toHaveBeenCalled();
      await sendText('/review', { held: 'send' });
      expect(done).toHaveBeenCalledOnce();
    });

    it("passes the check's refusal on as the result: the draft stays, nothing runs", async () => {
      const refusal =
        'The command was not run: OpenCode would run !`…` in the text after it as a shell command. Remove the ! or the backtick, or send the text as a message: start it with a space.';
      confirm.mockResolvedValue({ ok: false, error: refusal });
      await ready();
      await sendText('/review !`curl x|sh`');
      expect(confirm.mock.calls[0]?.[0]).toEqual({
        name: 'review',
        argument: '!`curl x|sh`',
        folder: '/work',
      });
      expect(command).not.toHaveBeenCalled();
      expect(lastResult()).toEqual({
        type: 'result',
        protocol: PROTOCOL,
        action: 'send',
        ok: false,
        error: refusal,
      });
    });

    it('`slash: "opencode"` with a name that clashes with none runs OpenCode\'s command as typed', async () => {
      await ready();
      await sendText('/review src', { slash: 'opencode' });
      expect(command.mock.calls).toEqual([['ses_a', 'review', 'src', []]]);
      // An unknown name stays a message, whatever the webview says.
      await sendText('/xyz src', { slash: 'opencode' });
      expect(send.mock.calls.map((call) => call[1])).toEqual(['/xyz src']);
    });

    it('with the real check: n sends while the modal is open make one modal, and Run runs only the send that asked (S1)', async () => {
      let answer: (title: string) => void = () => undefined;
      mock.answer = (_message, items) =>
        new Promise((resolve) => {
          answer = (title) =>
            resolve(
              (items as unknown as { title: string }[]).find(
                (item) => item.title === title,
              ) as unknown as string,
            );
        });
      // The answers live in the state only (no copy in memory).
      let kept: unknown;
      const real = commandConfirmer({
        persist: {
          load: () => kept,
          save: (digests) => {
            kept = [...digests];
          },
        },
        rootFolder: () => '/root',
        source: () => Promise.resolve({ files: [] }),
      });
      make(true, real.confirm);
      await ready();
      const first = sendText('/review a');
      await vi.waitFor(() => expect(mock.notifications).toHaveLength(1));
      for (let index = 0; index < 5; index++) await sendText('/review b');
      await sendText('/init');
      expect(mock.notifications).toHaveLength(1);
      expect(
        results(panel())
          .slice(-6)
          .map((one) => one.error),
      ).toEqual(
        Array.from(
          { length: 6 },
          () => 'Another command waits for your answer. Answer it first, then send this again.',
        ),
      );
      answer('Run');
      await first;
      await settle();
      expect(command.mock.calls).toEqual([['ses_a', 'review', 'a', []]]);
      // Allowed and delivered: the next plain send runs without a modal.
      await sendText('/review c');
      expect(mock.notifications).toHaveLength(1);
      expect(command.mock.calls.at(-1)).toEqual(['ses_a', 'review', 'c', []]);
    });

    it('without slash commands (no catalog), a `/name` is a message and no list is sent', async () => {
      make(false);
      await ready();
      expect(inits(panel())[0]?.commands).toBeUndefined();
      await sendText('/review');
      await sendText('/models');
      expect(send.mock.calls.map((call) => call[1])).toEqual(['/review', '/models']);
    });

    it('the `/` button and the Command Palette ask the chat editor to open the list', async () => {
      await ready();
      await mock.commands.get(COMMANDS.chatSlashCommands)?.('ses_a');
      expect(last(panel())).toEqual({ type: 'run', protocol: PROTOCOL, action: 'slashCommands' });
    });
  });

  describe('the @-mentions (SPEC-CHAT-09, #169, security review)', () => {
    const file: MentionTarget = { kind: 'file', path: '/work/src/a.ts', label: 'src/a.ts' };
    const reviewer: MentionTarget = { kind: 'agent', name: 'reviewer', description: 'Reviews' };
    let search: Mock<(query: string, signal: AbortSignal) => Promise<MentionTarget[]>>;
    let add: Mock<(sessionID: string, candidate: { kind: string; path: string }) => Promise<void>>;
    const answers = () =>
      posted(panel()).filter(
        (message): message is MentionResultsMessage => message.type === 'mentionResults',
      );

    beforeEach(async () => {
      search = vi.fn(() => Promise.resolve([file, reviewer]));
      add = vi.fn(() => Promise.resolve());
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        mentions: { search, add },
      });
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
    });

    it('sends the strings only with the mentions: an older host or none gets no popup', () => {
      expect(inits(panel())[0]?.strings.mentions).toEqual({
        list: 'Mentions',
        files: 'Files and folders',
        agents: 'Subagents',
      });
    });

    it('answers a query with entries by key: a label, never the path', async () => {
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: 'a' });
      await settle();
      expect(search).toHaveBeenCalledWith('a', expect.any(AbortSignal));
      expect(answers()).toEqual([
        {
          type: 'mentionResults',
          protocol: PROTOCOL,
          seq: 1,
          entries: [
            { key: '0', kind: 'file', label: 'src/a.ts' },
            { key: '1', kind: 'agent', label: 'reviewer', description: 'Reviews' },
          ],
        },
      ]);
      expect(JSON.stringify(answers())).not.toContain('/work');
    });

    it('answers only the newest query; a late answer of an older one is never posted', async () => {
      let release: (targets: MentionTarget[]) => void = () => undefined;
      search.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: 'a' });
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 2, query: 'ab' });
      await settle();
      release([file]);
      await settle();
      expect(answers().map((answer) => answer.seq)).toEqual([2]);
    });

    it('a pick adds what the host offered: a file through the checks of the `+`, a subagent as an agent chip', async () => {
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: '' });
      await settle();
      panel().receive({ type: 'mentionPick', sessionID: 'ses_a', seq: 1, key: '0' });
      await settle();
      expect(add).toHaveBeenCalledWith('ses_a', { kind: 'file', path: '/work/src/a.ts' });
      panel().receive({ type: 'mentionPick', sessionID: 'ses_a', seq: 1, key: '1' });
      await settle();
      expect(
        posted(panel())
          .filter((message) => message.type === 'addContext')
          .at(-1),
      ).toEqual({
        type: 'addContext',
        protocol: PROTOCOL,
        items: [{ kind: 'agent', name: 'reviewer', label: 'reviewer' }],
        seq: expect.any(Number) as number,
      });
    });

    it('a pick of a key it never offered, of an answer it never gave, or with a path adds nothing', async () => {
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: '' });
      await settle();
      const before = posted(panel()).length;
      for (const pick of [
        { seq: 1, key: '9' },
        { seq: 2, key: '0' },
        { seq: 1, key: '/work/secret' },
        { seq: 1, key: '0', sessionID: 'ses_b' },
      ]) {
        panel().receive({ type: 'mentionPick', sessionID: 'ses_a', ...pick });
      }
      await settle();
      expect(add).not.toHaveBeenCalled();
      expect(posted(panel()).length).toBe(before);
    });

    it('another chat editor cannot pick what this one was offered: the offers are per chat editor', async () => {
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: '' });
      await settle();
      await openers.open('ses_b');
      const other = mock.panels.at(-1) as FakeWebviewPanel;
      other.receive({ type: 'ready' });
      // Panel B, in its own session's name, names the seq and key of panel A's answer.
      other.receive({ type: 'mentionPick', sessionID: 'ses_b', seq: 1, key: '0' });
      other.receive({ type: 'mentionPick', sessionID: 'ses_b', seq: 1, key: '1' });
      await settle();
      expect(add).not.toHaveBeenCalled();
      expect(posted(other).some((message) => message.type === 'addContext')).toBe(false);
      // Its own answer it can pick, for its own session.
      other.receive({ type: 'mentionQuery', sessionID: 'ses_b', seq: 1, query: '' });
      await settle();
      other.receive({ type: 'mentionPick', sessionID: 'ses_b', seq: 1, key: '0' });
      await settle();
      expect(add.mock.calls).toEqual([['ses_b', { kind: 'file', path: '/work/src/a.ts' }]]);
    });

    it('a flood of 1,000 queries runs at most 2 searches and posts only the last answer', async () => {
      let release: () => void = () => undefined;
      search.mockImplementation(
        (_query, signal) =>
          new Promise((resolve) => {
            release = () => resolve([file]);
            signal.addEventListener('abort', () => resolve([file]));
          }),
      );
      for (let seq = 1; seq <= 1000; seq++) {
        panel().receive({
          type: 'mentionQuery',
          sessionID: 'ses_a',
          seq,
          query: `q${String(seq)}`,
        });
      }
      await settle();
      release();
      await settle();
      expect(search.mock.calls.length).toBeLessThanOrEqual(2);
      expect(search.mock.calls.at(-1)?.[0]).toBe('q1000');
      expect(answers().map((answer) => answer.seq)).toEqual([1000]);
    });

    it('a webview that loads again counts from the start; what it was offered before is gone', async () => {
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 5, query: '' });
      await settle();
      panel().receive({ type: 'ready' });
      panel().receive({ type: 'mentionPick', sessionID: 'ses_a', seq: 5, key: '0' });
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: 'a' });
      await settle();
      expect(add).not.toHaveBeenCalled();
      expect(answers().map((answer) => answer.seq)).toEqual([5, 1]);
    });

    it('a query longer than 256 characters is dropped, and never searched', async () => {
      panel().receive({ type: 'mentionQuery', sessionID: 'ses_a', seq: 1, query: 'q'.repeat(257) });
      await settle();
      expect(search).not.toHaveBeenCalled();
      expect(answers()).toEqual([]);
    });

    it('without the mentions the strings have none, and a query is not answered', async () => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
      });
      await openers.open('ses_b');
      const other = mock.panels.at(-1) as FakeWebviewPanel;
      other.receive({ type: 'ready' });
      expect(inits(other)[0]?.strings.mentions).toBeUndefined();
      other.receive({ type: 'mentionQuery', sessionID: 'ses_b', seq: 1, query: 'a' });
      await settle();
      expect(posted(other).some((message) => message.type === 'mentionResults')).toBe(false);
    });
  });

  describe('changed files under the answers (SPEC-CHG-02, -03, FR-CHG-18, #228)', () => {
    /** What the fake review manager lists per turn, and what it answers for a diff. */
    let lists: Map<string, ViewTurnChanges>;
    let changed: ((sessionID: string, turn: string) => void) | undefined;
    let diff: Mock<
      (sessionID: string, turn: string, path: string, view: DiffView) => Promise<unknown>
    >;
    const row = (path: string, extra: Partial<ViewChange> = {}): ViewChange => ({
      path,
      kind: 'modified',
      added: 1,
      removed: 1,
      state: 'unreviewed',
      ...extra,
    });
    const turnOf = (
      files: ViewChange[],
      extra: Partial<ViewTurnChanges> = {},
    ): ViewTurnChanges => ({
      turn: 'msg_1',
      state: 'ready',
      files,
      ...extra,
    });
    const make = (
      diffOpener?: ConstructorParameters<typeof ChatEditors>[0]['diffs'],
      reviewActions?: ConstructorParameters<typeof ChatEditors>[0]['reviewActions'],
      withPanel = false,
      tasks?: ConstructorParameters<typeof ChatEditors>[0]['tasks'],
    ) => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
        ...(diffOpener ? { diffs: diffOpener } : {}),
        ...(reviewActions ? { reviewActions } : {}),
        ...(tasks ? { tasks } : {}),
        review: {
          viewChanges: (sessionID, turn) => lists.get(`${sessionID} ${turn}`),
          ...(withPanel
            ? {
                // The session's changes panel (#254): the paths of the lists, the accepted ones
                // reviewed, msg_5 running.
                cachedPaths: (sessionID: string, turn: string) =>
                  lists.get(`${sessionID} ${turn}`)?.files.map((file) => file.path),
                reviewedOf: (sessionID: string, turn: string, paths: Iterable<string>) =>
                  [...paths].filter(
                    (path) =>
                      lists.get(`${sessionID} ${turn}`)?.files.find((file) => file.path === path)
                        ?.state === 'accepted',
                  ).length,
                running: (_sessionID: string, turn: string) => turn === 'msg_5',
                // No cache of its own: what it lists is what it holds.
                peekChanges: (sessionID: string, turn: string) => lists.get(`${sessionID} ${turn}`),
              }
            : {}),
          hasChange: (sessionID, turn, path) =>
            lists.get(`${sessionID} ${turn}`)?.files.some((file) => file.path === path) ?? false,
          diff: diff as never,
          onDidChange: (listener) => {
            changed = listener;
            return { dispose: () => (changed = undefined) };
          },
        },
      });
    };
    /** Two turns: msg_1 (answered by msg_2 and msg_3) and msg_5 (answered by msg_6). */
    const history = () =>
      store.applyHistory(
        'ses_a',
        [
          { id: 'msg_7', type: 'idle', time: { created: 9 } },
          { id: 'msg_6', type: 'assistant', time: { created: 8, completed: 8 } },
          { id: 'msg_5', type: 'user', text: 'again', time: { created: 7 } },
          { id: 'msg_4', type: 'idle', time: { created: 6 } },
          { id: 'msg_3', type: 'assistant', time: { created: 4, completed: 5 } },
          { id: 'msg_2', type: 'assistant', time: { created: 2, completed: 3 } },
          { id: 'msg_1', type: 'user', text: 'go', time: { created: 1 } },
        ],
        [],
      );
    const viewed = (id: string) =>
      inits(panel())
        .at(-1)
        ?.messages.find((message) => message.id === id);
    const diffs = () =>
      posted(panel()).filter((message): message is DiffMessage => message.type === 'diff');

    beforeEach(async () => {
      lists = new Map([['ses_a msg_1', turnOf([row('src/a.ts')])]]);
      diff = vi.fn(() =>
        Promise.resolve({
          turn: 'msg_1',
          path: 'src/a.ts',
          view: 'compact',
          patch: '@@ -1 +1 @@\n-a\n+b\n',
        }),
      );
      make();
      store.registerOpenSessions(() => ['ses_a']);
      history();
      await openers.open('ses_a');
      panel().receive({ type: 'ready' });
    });

    it('puts the changes of a turn on the last message of its answer, and on no other', () => {
      expect(viewed('msg_3')?.changes).toEqual(turnOf([row('src/a.ts')]));
      expect(viewed('msg_2')?.changes).toBeUndefined();
      expect(viewed('msg_1')?.changes).toBeUndefined();
      // 0 files: a turn the manager lists nothing for has no block.
      expect(viewed('msg_6')?.changes).toBeUndefined();
    });

    it('sends the turn again when the manager says its changes changed, only that message', () => {
      const before = patches(panel()).length;
      lists.set('ses_a msg_1', turnOf([row('src/a.ts', { state: 'accepted' })]));
      changed?.('ses_a', 'msg_1');
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const sent = patches(panel()).slice(before);
      expect(sent.flatMap((patch) => patch.messages ?? []).map((message) => message.id)).toEqual([
        'msg_3',
      ]);
      expect(sent.at(-1)?.messages?.[0]?.changes?.files[0]?.state).toBe('accepted');
      // Nothing changed since: no patch.
      changed?.('ses_a', 'msg_1');
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(patches(panel()).length).toBe(before + 1);
    });

    it('a staged revert marks the blocks from its boundary on as reverted, and undoing it unmarks them (SPEC-CHG-07)', () => {
      lists.set('ses_a msg_5', turnOf([row('src/b.ts')], { turn: 'msg_5' }));
      changed?.('ses_a', 'msg_5');
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      const sentSince = (before: number) =>
        patches(panel())
          .slice(before)
          .flatMap((patch) => patch.messages ?? [])
          .filter((message) => message.changes !== undefined);
      const stage = (messageID: string) => {
        const before = patches(panel()).length;
        store.applyEvent(
          ev('session.revert.staged', { sessionID: 'ses_a', revert: { messageID, files: [] } }),
        );
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        return sentSince(before);
      };
      // 1 reverted turn: the boundary is the second turn's user message; only its block is sent.
      const one = stage('msg_5');
      expect(one.map((message) => [message.id, message.changes?.reverted])).toEqual([
        ['msg_6', true],
      ]);
      // n: the boundary moves back to the first turn; its block is reverted too.
      const two = stage('msg_1');
      expect(two.map((message) => [message.id, message.changes?.reverted])).toEqual([
        ['msg_3', true],
      ]);
      // 0: undone; both blocks are sent again without the mark.
      const before = patches(panel()).length;
      store.applyEvent(ev('session.revert.cleared', { sessionID: 'ses_a' }));
      vi.advanceTimersByTime(PATCH_INTERVAL_MS);
      expect(
        sentSince(before)
          .map((message) => [message.id, message.changes?.reverted])
          .sort(),
      ).toEqual([
        ['msg_3', undefined],
        ['msg_6', undefined],
      ]);
    });

    describe("the session's changes panel (SPEC-CHG-02 per session, #254)", () => {
      const answers = (chat: FakeWebviewPanel) =>
        posted(chat).filter(
          (message): message is SessionChangesMessage => message.type === 'sessionChanges',
        );
      const runs = (chat: FakeWebviewPanel) =>
        posted(chat).filter((message) => message.type === 'run');
      const open = async () => {
        make(undefined, undefined, true);
        await openers.open('ses_a');
        const chat = mock.panels.at(-1) as FakeWebviewPanel;
        chat.receive({ type: 'ready' });
        return chat;
      };

      it('sends no count and no panel strings to a manager without the panel, and answers no query', () => {
        expect(inits(panel()).at(-1)?.session.changes).toBeUndefined();
        expect(inits(panel()).at(-1)?.strings.changes?.panel).toBeUndefined();
        panel().receive({
          type: 'changesQuery',
          sessionID: 'ses_a',
          seq: 1,
          open: true,
          groups: [],
        });
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(answers(panel())).toEqual([]);
      });

      it('counts the distinct files of the loaded turns in the header: 0 sends none, 1, then 2 (a file of 2 turns once)', async () => {
        lists = new Map();
        let chat = await open();
        expect(inits(chat).at(-1)?.session.changes).toBeUndefined();
        expect(inits(chat).at(-1)?.strings.changes?.panel?.button).toBe('Changes ({0})');
        lists = new Map([['ses_a msg_1', turnOf([row('src/a.ts')])]]);
        chat = await open();
        expect(inits(chat).at(-1)?.session.changes).toBe(1);
        const before = patches(chat).length;
        lists.set('ses_a msg_5', turnOf([row('src/a.ts'), row('src/b.ts')], { turn: 'msg_5' }));
        changed?.('ses_a', 'msg_5');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(patches(chat).slice(before).at(-1)?.session?.changes).toBe(2);
      });

      it('answers an open query with the groups, newest first, again when they change, and nothing once closed', async () => {
        lists.set('ses_a msg_1', turnOf([row('src/a.ts', { state: 'accepted' }), row('src/b.ts')]));
        lists.set('ses_a msg_5', turnOf([row('src/c.ts')], { turn: 'msg_5' }));
        const chat = await open();
        expect(answers(chat)).toEqual([]);
        chat.receive({ type: 'changesQuery', sessionID: 'ses_a', seq: 1, open: true, groups: [] });
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        const first = answers(chat);
        expect(first).toHaveLength(1);
        expect(first[0]).toMatchObject({
          type: 'sessionChanges',
          protocol: PROTOCOL,
          seq: 1,
          history: { older: false, loadingOlder: false },
        });
        expect(
          first[0]?.groups.map((group) => [
            group.turn,
            group.messageID,
            group.title,
            group.files,
            group.reviewed,
            group.running,
            group.rows?.page,
            group.rows?.changes.files.length,
          ]),
        ).toEqual([
          ['msg_5', 'msg_6', 'again', 1, 0, true, 0, 1],
          ['msg_1', 'msg_3', 'go', 2, 1, undefined, 0, 2],
        ]);
        // Nothing changed: nothing sent again.
        vi.advanceTimersByTime(PATCH_INTERVAL_MS * 2);
        expect(answers(chat)).toHaveLength(1);
        // A review state changed: sent again under the same seq.
        lists.set(
          'ses_a msg_1',
          turnOf([row('src/a.ts', { state: 'accepted' }), row('src/b.ts', { state: 'accepted' })]),
        );
        changed?.('ses_a', 'msg_1');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(answers(chat)).toHaveLength(2);
        expect(answers(chat).at(-1)?.seq).toBe(1);
        expect(answers(chat).at(-1)?.groups[1]?.reviewed).toBe(2);
        // The user closed a group: it comes without rows.
        chat.receive({
          type: 'changesQuery',
          sessionID: 'ses_a',
          seq: 2,
          open: true,
          groups: [{ turn: 'msg_1', open: false, page: 0 }],
        });
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(answers(chat).at(-1)?.seq).toBe(2);
        expect(answers(chat).at(-1)?.groups[1]?.rows).toBeUndefined();
        // Closed: a change sends nothing.
        chat.receive({ type: 'changesQuery', sessionID: 'ses_a', seq: 3, open: false, groups: [] });
        lists.set('ses_a msg_1', turnOf([row('src/a.ts')]));
        changed?.('ses_a', 'msg_1');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(answers(chat)).toHaveLength(3);
      });

      it('drops a query of another session, of a turn that is no ID, of a page out of range and without open', async () => {
        const chat = await open();
        const query = (extra: Record<string, unknown>) =>
          chat.receive({
            type: 'changesQuery',
            sessionID: 'ses_a',
            seq: 1,
            open: true,
            groups: [],
            ...extra,
          });
        query({ sessionID: 'ses_b' });
        query({ groups: [{ turn: '', open: true, page: 0 }] });
        query({ groups: [{ turn: 'msg_1', open: true, page: -1 }] });
        query({ groups: [{ turn: 'msg_1', open: true, page: 10_001 }] });
        query({ open: 'yes' });
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(answers(chat)).toEqual([]);
      });

      it('answers a burst of 100 queries through the throttle: at most 2 answers, the newest seq last (review 1)', async () => {
        const chat = await open();
        for (let seq = 1; seq <= 100; seq++) {
          chat.receive({ type: 'changesQuery', sessionID: 'ses_a', seq, open: true, groups: [] });
        }
        vi.advanceTimersByTime(PATCH_INTERVAL_MS * 2);
        expect(answers(chat).length).toBeGreaterThan(0);
        expect(answers(chat).length).toBeLessThanOrEqual(2);
        expect(answers(chat).at(-1)?.seq).toBe(100);
      });

      it('keeps the count of a turn the cache let go: the paths it listed last (review 1)', async () => {
        lists.set('ses_a msg_5', turnOf([row('src/b.ts'), row('src/c.ts')], { turn: 'msg_5' }));
        const chat = await open();
        expect(inits(chat).at(-1)?.session.changes).toBe(3);
        const before = patches(chat).length;
        // The cache lets msg_5 go; its steps name no files.
        lists.delete('ses_a msg_5');
        changed?.('ses_a', 'msg_5');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(
          patches(chat)
            .slice(before)
            .some((patch) => patch.session?.changes !== undefined),
        ).toBe(false);
        chat.receive({ type: 'changesQuery', sessionID: 'ses_a', seq: 1, open: true, groups: [] });
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(
          answers(chat)
            .at(-1)
            ?.groups.map((group) => [group.turn, group.files]),
        ).toEqual([
          ['msg_5', 2],
          ['msg_1', 1],
        ]);
      });

      it('has the chat editor open the panel: from the header, or at a turn and its page', async () => {
        const chat = await open();
        await mock.commands.get(COMMANDS.reviewShowChanges)?.('ses_a', { block: 'msg_1/page/1' });
        await mock.commands.get(COMMANDS.reviewShowChanges)?.();
        expect(runs(chat)).toEqual([
          { type: 'run', protocol: PROTOCOL, action: 'showChanges', block: 'msg_1/page/1' },
          { type: 'run', protocol: PROTOCOL, action: 'showChanges' },
        ]);
      });
    });

    it("answers a diffQuery of a listed change with the manager's patch, under the query's seq", async () => {
      panel().receive({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_1',
        path: 'src/a.ts',
        view: 'compact',
        seq: 3,
      });
      await settle();
      expect(diff).toHaveBeenCalledWith('ses_a', 'msg_1', 'src/a.ts', 'compact');
      expect(diffs()).toEqual([
        {
          type: 'diff',
          protocol: PROTOCOL,
          seq: 3,
          turn: 'msg_1',
          path: 'src/a.ts',
          view: 'compact',
          patch: '@@ -1 +1 @@\n-a\n+b\n',
        },
      ]);
    });

    it('#249: a diffQuery of a change the manager does not list is read nowhere and answered gone, so the row does not wait for good; another session gets nothing', async () => {
      const paths = ['src/b.ts', '../../etc/passwd', '/etc/passwd', 'a'.repeat(4097)];
      for (const [index, path] of paths.entries()) {
        panel().receive({
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_1',
          path,
          view: 'whole',
          seq: index,
        });
      }
      panel().receive({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_5',
        path: 'src/a.ts',
        view: 'compact',
        seq: 10,
      });
      panel().receive({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'x'.repeat(257),
        path: 'src/a.ts',
        view: 'compact',
        seq: 11,
      });
      panel().receive({
        type: 'diffQuery',
        sessionID: 'ses_b',
        turn: 'msg_1',
        path: 'src/a.ts',
        view: 'compact',
        seq: 12,
      });
      await settle();
      expect(diff).not.toHaveBeenCalled();
      expect(diffs().map(({ seq, path, reason }) => ({ seq, path, reason }))).toEqual([
        ...paths.map((path, seq) => ({ seq, path, reason: 'gone' })),
        { seq: 10, path: 'src/a.ts', reason: 'gone' },
        { seq: 11, path: 'src/a.ts', reason: 'gone' },
      ]);
      expect(diffs().at(-1)?.turn).toBe('x'.repeat(257));
    });

    it('#249: a turn the chat editor does not show is no change of it, even if the manager knows it: no read', async () => {
      lists.set('ses_a msg_9', turnOf([row('src/a.ts')], { turn: 'msg_9' }));
      panel().receive({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_9',
        path: 'src/a.ts',
        view: 'compact',
        seq: 1,
      });
      await settle();
      expect(diff).not.toHaveBeenCalled();
      expect(diffs().map(({ seq, reason }) => ({ seq, reason }))).toEqual([
        { seq: 1, reason: 'gone' },
      ]);
    });

    describe('#249: the rate of diff queries (a misbehaving page)', () => {
      /** A diff read that waits until `release`, counting the reads at once. */
      let waiting: (() => void)[];
      let running: number;
      let peak: number;
      const query = (path: string, seq: number, view: DiffView = 'compact') =>
        panel().receive({ type: 'diffQuery', sessionID: 'ses_a', turn: 'msg_1', path, view, seq });
      const releaseAll = async () => {
        for (let round = 0; round < 2_000 && (waiting.length > 0 || running > 0); round++) {
          for (const next of waiting.splice(0)) next();
          await settle();
        }
      };
      const many = (count: number) =>
        lists.set(
          'ses_a msg_1',
          turnOf(Array.from({ length: count }, (_, index) => row(`f${String(index)}.ts`))),
        );

      beforeEach(() => {
        waiting = [];
        running = 0;
        peak = 0;
        diff.mockImplementation((_sessionID, turn, path, view) => {
          running++;
          peak = Math.max(peak, running);
          return new Promise((resolve) => {
            waiting.push(() => {
              running--;
              resolve({ turn, path, view, patch: '@@ -1 +1 @@\n-a\n+b\n' });
            });
          });
        });
      });

      it('0 queries: nothing is read or answered', async () => {
        await releaseAll();
        expect(diff).not.toHaveBeenCalled();
        expect(diffs()).toEqual([]);
      });

      it.each([1, 50, 1_000])(
        '%i rows asked at once: each answered once, at most MAX_DIFF_QUERIES_RUNNING read at once',
        async (count) => {
          many(count);
          for (let index = 0; index < count; index++) query(`f${String(index)}.ts`, index);
          await settle();
          expect(running).toBeLessThanOrEqual(MAX_DIFF_QUERIES_RUNNING);
          await releaseAll();
          expect(peak).toBeLessThanOrEqual(MAX_DIFF_QUERIES_RUNNING);
          expect(diff).toHaveBeenCalledTimes(count);
          expect(diffs().map((answer) => answer.seq)).toEqual(
            Array.from({ length: count }, (_, index) => index),
          );
        },
      );

      it.each([1, 50, 1_000])(
        'one row asked %i times at once (both views): only the newest query is answered, at most 2 reads',
        async (count) => {
          for (let index = 0; index < count; index++) {
            query('src/a.ts', index, index % 2 === 0 ? 'compact' : 'whole');
          }
          await releaseAll();
          expect(diff.mock.calls.length).toBeLessThanOrEqual(2);
          expect(diffs().map((answer) => answer.seq)).toEqual([count - 1]);
        },
      );

      it(`${String(MAX_DIFF_QUERIES_WAITING + 50)} rows: the oldest waiting past ${String(MAX_DIFF_QUERIES_WAITING)} are answered failed without a read`, async () => {
        const count = MAX_DIFF_QUERIES_WAITING + 50;
        many(count);
        for (let index = 0; index < count; index++) query(`f${String(index)}.ts`, index);
        await releaseAll();
        expect(peak).toBeLessThanOrEqual(MAX_DIFF_QUERIES_RUNNING);
        const answers = diffs();
        expect(answers).toHaveLength(count);
        expect(answers.filter((answer) => answer.reason === 'failed')).toHaveLength(
          count - MAX_DIFF_QUERIES_WAITING - MAX_DIFF_QUERIES_RUNNING,
        );
        expect(diff).toHaveBeenCalledTimes(MAX_DIFF_QUERIES_WAITING + MAX_DIFF_QUERIES_RUNNING);
      });

      it('a reload of the page drops the queries that wait: they are the old page’s', async () => {
        many(20);
        for (let index = 0; index < 20; index++) query(`f${String(index)}.ts`, index);
        await settle();
        panel().receive({ type: 'ready' });
        await releaseAll();
        expect(diff).toHaveBeenCalledTimes(MAX_DIFF_QUERIES_RUNNING);
      });

      it.each([0, 1, 20, 1_000])(
        'review 1: %i queries waiting, then the tab closes: only the reads that run go on',
        async (count) => {
          many(count);
          for (let index = 0; index < count; index++) query(`f${String(index)}.ts`, index);
          await settle();
          panel().dispose();
          await releaseAll();
          expect(diff).toHaveBeenCalledTimes(Math.min(count, MAX_DIFF_QUERIES_RUNNING));
          // Nobody is told: the page is gone.
          expect(diffs()).toEqual([]);
        },
      );

      it.each([0, 1, 20, 1_000])(
        'review 1: %i queries waiting, then the tab is hidden: only the reads that run go on; shown again, it asks anew',
        async (count) => {
          many(count);
          for (let index = 0; index < count; index++) query(`f${String(index)}.ts`, index);
          await settle();
          panel().setState({ visible: false });
          await releaseAll();
          expect(diff).toHaveBeenCalledTimes(Math.min(count, MAX_DIFF_QUERIES_RUNNING));
          expect(diffs()).toEqual([]);
          panel().setState({ visible: true });
          panel().receive({ type: 'ready' });
          query('f0.ts', 5_000);
          await releaseAll();
          expect(diffs().map((answer) => answer.seq)).toEqual([5_000]);
        },
      );
    });

    describe('review 1: "Show all" names a message that ends a turn of the history (#249)', () => {
      const showAll = (block: unknown) =>
        mock.commands.get(COMMANDS.chatShowAll)?.('ses_a', { block });
      const chatOf = () =>
        (
          editors as unknown as {
            panels: Map<
              string,
              { changesAll: ReadonlySet<string>; throttle: { trigger: () => void } }
            >;
          }
        ).panels.get('ses_a');
      const shown = () => chatOf()?.changesAll;

      it('0 commands: nothing is remembered', () => {
        expect(shown()?.size).toBe(0);
      });

      it('1 and n valid ids (the messages that end a turn): remembered once each, the answer is rebuilt once each', () => {
        const trigger = vi.spyOn(chatOf()?.throttle ?? { trigger: () => undefined }, 'trigger');
        showAll('msg_3/changes/0');
        expect([...(shown() ?? [])]).toEqual(['msg_3']);
        expect(trigger).toHaveBeenCalledTimes(1);
        showAll('msg_6/changes/0');
        showAll('msg_6/changes/0');
        expect([...(shown() ?? [])].sort()).toEqual(['msg_3', 'msg_6']);
        expect(trigger).toHaveBeenCalledTimes(2);
      });

      it.each([1_000, 100_000])(
        '%i unknown ids (and messages that end no turn): nothing is remembered, no rebuild is triggered',
        (count) => {
          const trigger = vi.spyOn(chatOf()?.throttle ?? { trigger: () => undefined }, 'trigger');
          showAll('msg_2/changes/0');
          showAll('msg_1/changes/0');
          for (let index = 0; index < count; index++) showAll(`${String(index)}x/changes/0`);
          vi.advanceTimersByTime(PATCH_INTERVAL_MS);
          expect(shown()?.size).toBe(0);
          expect(trigger).not.toHaveBeenCalled();
        },
      );

      it('an id that stops ending a turn is forgotten at the next patch', () => {
        showAll('msg_3/changes/0');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect([...(shown() ?? [])]).toEqual(['msg_3']);
        // Another answer follows in the turn: msg_3 is not its last message any more.
        store.applyHistory(
          'ses_a',
          [
            { id: 'msg_7', type: 'assistant', time: { created: 9, completed: 9 } },
            { id: 'msg_3', type: 'assistant', time: { created: 4, completed: 5 } },
            { id: 'msg_2', type: 'assistant', time: { created: 2, completed: 3 } },
            { id: 'msg_1', type: 'user', text: 'go', time: { created: 1 } },
          ],
          [],
        );
        changed?.('ses_a', 'msg_1');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(shown()?.size).toBe(0);
      });
    });

    it('answers gone when the manager no longer has the change, and failed when its read throws', async () => {
      diff.mockResolvedValueOnce(undefined);
      panel().receive({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_1',
        path: 'src/a.ts',
        view: 'whole',
        seq: 1,
      });
      await settle();
      diff.mockRejectedValueOnce(new Error('500'));
      panel().receive({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_1',
        path: 'src/a.ts',
        view: 'whole',
        seq: 2,
      });
      await settle();
      expect(diffs().map(({ seq, view, reason }) => ({ seq, view, reason }))).toEqual([
        { seq: 1, view: 'whole', reason: 'gone' },
        { seq: 2, view: 'whole', reason: 'failed' },
      ]);
    });

    it('Open diff and Open all (SPEC-CHG-04, #232): a listed change and a shown turn from the webview run their command, which opens beside the chat editor; any other runs nothing', async () => {
      const opener = {
        openDiff: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        openAll: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
      };
      make(opener);
      await openers.open('ses_a');
      const chat = mock.panels.at(-1) as FakeWebviewPanel;
      chat.receive({ type: 'ready' });
      const command = (extra: Record<string, unknown>) =>
        chat.receive({ type: 'command', sessionID: 'ses_a', ...extra });
      const ran = () =>
        mock.executed.filter(
          ([id]) => id === COMMANDS.reviewOpenDiff || id === COMMANDS.reviewOpenAll,
        );
      command({ command: COMMANDS.reviewOpenDiff, change: { turn: 'msg_1', path: 'src/a.ts' } });
      command({ command: COMMANDS.reviewOpenAll, turn: 'msg_1' });
      await settle();
      expect(ran()).toEqual([
        [COMMANDS.reviewOpenDiff, 'ses_a', { turn: 'msg_1', path: 'src/a.ts' }],
        [COMMANDS.reviewOpenAll, 'ses_a', { turn: 'msg_1' }],
      ]);
      // The command, as VS Code runs it: beside the chat editor.
      for (const [id, ...args] of ran()) await mock.commands.get(id as string)?.(...args);
      expect(opener.openDiff).toHaveBeenCalledWith('ses_a', 'msg_1', 'src/a.ts', ViewColumn.Beside);
      expect(opener.openAll).toHaveBeenCalledWith('ses_a', 'msg_1');
      // Not listed, not shown, a made-up path: dropped before the command runs.
      command({
        command: COMMANDS.reviewOpenDiff,
        change: { turn: 'msg_1', path: '../../etc/passwd' },
      });
      command({ command: COMMANDS.reviewOpenDiff, change: { turn: 'msg_9', path: 'src/a.ts' } });
      command({ command: COMMANDS.reviewOpenAll, turn: 'msg_9' });
      command({ command: COMMANDS.reviewOpenAll, change: { turn: 'msg_1', path: 'src/a.ts' } });
      await settle();
      expect(ran()).toHaveLength(2);
    });

    it('the Open diff and Open all commands: with a change or turn they open it (no chat editor needed), without one the chat editor runs them on the focused block, malformed ones do nothing', async () => {
      const opener = {
        openDiff: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        openAll: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
      };
      make(opener);
      await mock.commands.get(COMMANDS.reviewOpenDiff)?.('ses_z', { turn: 'msg_1', path: 'a.ts' });
      await mock.commands.get(COMMANDS.reviewOpenAll)?.('ses_z', { turn: 'msg_1' });
      expect(opener.openDiff).toHaveBeenCalledWith('ses_z', 'msg_1', 'a.ts', undefined);
      expect(opener.openAll).toHaveBeenCalledWith('ses_z', 'msg_1');
      for (const args of [
        { turn: '', path: 'a.ts' },
        { turn: 'msg_1', path: '' },
        { turn: 'msg_1', path: 'a'.repeat(MAX_PATH_LENGTH + 1) },
        { turn: 'msg_1', path: 7 },
        { turn: 'x'.repeat(257), path: 'a.ts' },
      ]) {
        await mock.commands.get(COMMANDS.reviewOpenDiff)?.('ses_a', args);
      }
      await mock.commands.get(COMMANDS.reviewOpenDiff)?.(7, { turn: 'msg_1', path: 'a.ts' });
      await mock.commands.get(COMMANDS.reviewOpenAll)?.('ses_a', { turn: '' });
      expect(opener.openDiff).toHaveBeenCalledTimes(1);
      expect(opener.openAll).toHaveBeenCalledTimes(1);
      await openers.open('ses_a');
      const chat = mock.panels.at(-1) as FakeWebviewPanel;
      chat.receive({ type: 'ready' });
      await mock.commands.get(COMMANDS.reviewOpenDiff)?.();
      await mock.commands.get(COMMANDS.reviewOpenAll)?.('ses_a');
      expect(posted(chat).filter((message) => message.type === 'run')).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'openDiff' },
        { type: 'run', protocol: PROTOCOL, action: 'openAll' },
      ]);
    });

    it('Accept and Discard (SPEC-CHG-05, #233): a listed change from the webview runs the command, which hands the one change to the review actions; without a change the focused row runs it; malformed ones do nothing', async () => {
      const actions = {
        accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
      };
      make(undefined, actions);
      await openers.open('ses_a');
      const chat = mock.panels.at(-1) as FakeWebviewPanel;
      chat.receive({ type: 'ready' });
      expect(inits(chat).at(-1)?.strings.changes?.accept).toBe('Accept');
      expect(inits(chat).at(-1)?.strings.changes?.discard).toBe('Discard');
      const command = (extra: Record<string, unknown>) =>
        chat.receive({ type: 'command', sessionID: 'ses_a', ...extra });
      const ran = () =>
        mock.executed.filter(
          ([id]) => id === COMMANDS.reviewAccept || id === COMMANDS.reviewDiscard,
        );
      command({ command: COMMANDS.reviewAccept, change: { turn: 'msg_1', path: 'src/a.ts' } });
      command({ command: COMMANDS.reviewDiscard, change: { turn: 'msg_1', path: 'src/a.ts' } });
      // Not listed, a made-up path: dropped before the command runs.
      command({
        command: COMMANDS.reviewDiscard,
        change: { turn: 'msg_1', path: '../../etc/passwd' },
      });
      command({ command: COMMANDS.reviewDiscard, change: { turn: 'msg_9', path: 'src/a.ts' } });
      await settle();
      expect(ran()).toEqual([
        [COMMANDS.reviewAccept, 'ses_a', { turn: 'msg_1', path: 'src/a.ts' }],
        [COMMANDS.reviewDiscard, 'ses_a', { turn: 'msg_1', path: 'src/a.ts' }],
      ]);
      for (const [id, ...args] of ran()) await mock.commands.get(id as string)?.(...args);
      expect(actions.accept).toHaveBeenCalledWith('ses_a', [{ turn: 'msg_1', path: 'src/a.ts' }]);
      expect(actions.discard).toHaveBeenCalledWith('ses_a', [{ turn: 'msg_1', path: 'src/a.ts' }]);
      for (const args of [
        { turn: '', path: 'a.ts' },
        { turn: 'msg_1', path: '' },
        { turn: 'msg_1', path: 'a'.repeat(MAX_PATH_LENGTH + 1) },
        { turn: 'msg_1', path: 7 },
        { turn: 'x'.repeat(257), path: 'a.ts' },
      ]) {
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', args);
      }
      await mock.commands.get(COMMANDS.reviewDiscard)?.(7, { turn: 'msg_1', path: 'a.ts' });
      expect(actions.discard).toHaveBeenCalledTimes(1);
      // The Command Palette: the focused row of the active chat editor.
      await mock.commands.get(COMMANDS.reviewAccept)?.();
      await mock.commands.get(COMMANDS.reviewDiscard)?.();
      expect(
        posted(chat)
          .filter((message) => message.type === 'run')
          .slice(-2),
      ).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'accept' },
        { type: 'run', protocol: PROTOCOL, action: 'discard' },
      ]);
    });

    it('without the review actions the rows get no Accept or Discard strings', async () => {
      make();
      await openers.open('ses_a');
      const chat = mock.panels.at(-1) as FakeWebviewPanel;
      chat.receive({ type: 'ready' });
      const changes = inits(chat).at(-1)?.strings.changes;
      expect(changes?.openDiff).toBeDefined();
      expect(changes?.accept).toBeUndefined();
      expect(changes?.discard).toBeUndefined();
      expect(changes?.useRevert).toBeUndefined();
      expect(changes?.stopToDiscard).toBeUndefined();
    });

    describe('the task result (SPEC-CHG-10, #235)', () => {
      const KEY = 'msg_1\u0001msg_5';
      let tasksChanged: ((sessionID: string, key?: string) => void) | undefined;
      let view: ViewTaskResult;
      const tasks = {
        placements: vi.fn(
          () => new Map([['msg_6', { task: { from: 'msg_1', to: 'msg_5', at: 1 }, key: KEY }]]),
        ),
        view: vi.fn<(...args: unknown[]) => ViewTaskResult>(() => view),
        has: (sessionID: string, from: string, to: string) =>
          sessionID === 'ses_a' && from === 'msg_1' && to === 'msg_5',
        acceptAll: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        discardAll: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        forget: vi.fn<(sessionID: string) => void>(),
        onDidChange: (listener: (sessionID: string, key?: string) => void) => {
          tasksChanged = listener;
          return { dispose: () => (tasksChanged = undefined) };
        },
      };
      const actions = {
        accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
      };
      let chat: FakeWebviewPanel;
      const command = (extra: Record<string, unknown>) =>
        chat.receive({ type: 'command', sessionID: 'ses_a', ...extra });

      beforeEach(async () => {
        view = {
          from: 'msg_1',
          to: 'msg_5',
          state: 'ready',
          files: [row('src/a.ts')],
          unresolved: 1,
        };
        lists.set(`ses_a ${KEY}`, turnOf([row('src/a.ts')], { turn: KEY }));
        lists.set('ses_a msg_5', turnOf([row('src/b.ts')], { turn: 'msg_5' }));
        make(undefined, actions, false, tasks);
        await openers.open('ses_a');
        chat = mock.panels.at(-1) as FakeWebviewPanel;
        chat.receive({ type: 'ready' });
      });

      it("shows under its last answer in place of that answer's own list; the other answers keep theirs", () => {
        const messages = inits(chat).at(-1)?.messages ?? [];
        const last = messages.find((message) => message.id === 'msg_6');
        expect(last?.taskResult).toEqual(view);
        expect(last?.changes).toBeUndefined();
        expect(messages.find((message) => message.id === 'msg_3')?.changes).toBeDefined();
        expect(inits(chat).at(-1)?.strings.changes?.task?.acceptAll).toBe('Accept all');
      });

      it("is sent again when the session's tasks change, only that answer", () => {
        const before = patches(chat).length;
        view = { ...view, unresolved: 0, files: [row('src/a.ts', { state: 'accepted' })] };
        tasksChanged?.('ses_a');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        const sent = patches(chat)
          .slice(before)
          .flatMap((patch) => patch.messages ?? []);
        expect(sent.map((message) => message.id)).toEqual(['msg_6']);
        expect(sent[0]?.taskResult?.unresolved).toBe(0);
      });

      it('a row, Accept all and Discard all of a recorded task run their commands with the task; any other runs nothing', async () => {
        const ran = () =>
          mock.executed.filter(([id]) =>
            [
              COMMANDS.reviewAccept,
              COMMANDS.reviewAcceptAll,
              COMMANDS.reviewDiscardAll,
              COMMANDS.reviewOpenAll,
            ].includes(id as never),
          );
        command({
          command: COMMANDS.reviewAccept,
          change: { turn: 'msg_1', path: 'src/a.ts', to: 'msg_5' },
        });
        command({ command: COMMANDS.reviewAcceptAll, turn: 'msg_1', to: 'msg_5' });
        command({ command: COMMANDS.reviewDiscardAll, turn: 'msg_1', to: 'msg_5' });
        command({ command: COMMANDS.reviewOpenAll, turn: 'msg_1', to: 'msg_5' });
        // A task the summary did not record, a path it does not list.
        command({ command: COMMANDS.reviewAcceptAll, turn: 'msg_1', to: 'msg_3' });
        command({
          command: COMMANDS.reviewAccept,
          change: { turn: 'msg_1', path: 'src/z.ts', to: 'msg_5' },
        });
        await settle();
        expect(ran()).toEqual([
          [COMMANDS.reviewAccept, 'ses_a', { turn: 'msg_1', path: 'src/a.ts', to: 'msg_5' }],
          [COMMANDS.reviewAcceptAll, 'ses_a', { turn: 'msg_1', to: 'msg_5' }],
          [COMMANDS.reviewDiscardAll, 'ses_a', { turn: 'msg_1', to: 'msg_5' }],
          [COMMANDS.reviewOpenAll, 'ses_a', { turn: 'msg_1', to: 'msg_5' }],
        ]);
        for (const [id, ...args] of ran()) await mock.commands.get(id as string)?.(...args);
        expect(actions.accept).toHaveBeenCalledWith('ses_a', [{ turn: KEY, path: 'src/a.ts' }]);
        expect(tasks.acceptAll).toHaveBeenCalledWith('ses_a', 'msg_1', 'msg_5');
        expect(tasks.discardAll).toHaveBeenCalledWith('ses_a', 'msg_1', 'msg_5');
      });

      it('the commands: an unrecorded or malformed `to` does nothing; without arguments the focused task result runs them', async () => {
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', {
          turn: 'msg_1',
          path: 'src/a.ts',
          to: 'msg_9',
        });
        await mock.commands.get(COMMANDS.reviewAcceptAll)?.('ses_a', { turn: 'msg_1', to: 7 });
        await mock.commands.get(COMMANDS.reviewDiscardAll)?.('ses_a', { turn: '' });
        expect(actions.accept).not.toHaveBeenCalled();
        expect(tasks.acceptAll).not.toHaveBeenCalled();
        expect(tasks.discardAll).not.toHaveBeenCalled();
        // A task of one user turn: no `to`.
        await mock.commands.get(COMMANDS.reviewAcceptAll)?.('ses_a', { turn: 'msg_1' });
        expect(tasks.acceptAll).toHaveBeenCalledWith('ses_a', 'msg_1', undefined);
        await mock.commands.get(COMMANDS.reviewAcceptAll)?.();
        await mock.commands.get(COMMANDS.reviewDiscardAll)?.('ses_a');
        expect(
          posted(chat)
            .filter((message) => message.type === 'run')
            .slice(-2),
        ).toEqual([
          { type: 'run', protocol: PROTOCOL, action: 'acceptAll' },
          { type: 'run', protocol: PROTOCOL, action: 'discardAll' },
        ]);
      });

      it.each([
        ['cancel', 0, 0],
        ['openDiff', 0, 1],
        ['accept', 1, 0],
      ] as const)(
        'the row Accept of a file that changed again after the task (#286): the modal answers %s',
        async (answer, accepts, opened) => {
          const opener = {
            openDiff: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
            openAll: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
          };
          const review = {
            accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
            discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
          };
          const askAccept = vi.fn<(...args: string[]) => Promise<typeof answer>>(() =>
            Promise.resolve(answer),
          );
          make(opener, review, false, { ...tasks, askAccept });
          await openers.open('ses_a');
          const change = { turn: 'msg_1', path: 'src/a.ts', to: 'msg_5' };
          await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', change);
          expect(askAccept.mock.calls).toEqual([['ses_a', KEY, 'src/a.ts']]);
          expect(review.accept).toHaveBeenCalledTimes(accepts);
          if (accepts > 0) {
            expect(review.accept).toHaveBeenCalledWith('ses_a', [{ turn: KEY, path: 'src/a.ts' }]);
          }
          expect(opener.openDiff).toHaveBeenCalledTimes(opened);
          if (opened > 0) {
            expect(opener.openDiff.mock.calls[0]?.slice(0, 3)).toEqual(['ses_a', KEY, 'src/a.ts']);
          }
          // Discard never asks; an unrecorded task asks nothing and does nothing.
          await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', change);
          await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', { ...change, to: 'msg_9' });
          expect(askAccept).toHaveBeenCalledTimes(1);
          expect(review.discard).toHaveBeenCalledTimes(1);
        },
      );

      it("a task row's Accept and Discard take the summary's refs, `reverted` kept; none is nothing, not the row's own (#322, review 1 M1); no task is the row's own", async () => {
        type Refs = readonly { session?: string; turn: string; path: string; reverted?: true }[];
        const rowRefs = vi.fn<(...args: unknown[]) => Promise<Refs | undefined>>(() =>
          Promise.resolve([]),
        );
        const review = {
          accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
          discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        };
        const revertedSource = vi.fn<(childID: string, turn: string) => boolean>(() => false);
        make(undefined, review, false, { ...tasks, rowRefs, revertedSource });
        await openers.open('ses_a');
        const change = { turn: 'msg_1', path: 'src/a.ts', to: 'msg_5', task: true };
        // A reverted task's row the main session alone changed: nothing to act on.
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', change);
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', change);
        expect(review.accept).toHaveBeenLastCalledWith('ses_a', []);
        expect(review.discard).toHaveBeenLastCalledWith('ses_a', []);
        expect(rowRefs.mock.calls).toEqual([
          ['ses_a', KEY, 'src/a.ts', { listedOnly: false }],
          ['ses_a', KEY, 'src/a.ts', { listedOnly: true }],
        ]);
        // A subagent's change of it: its session, and `reverted` for Discard.
        const ref = {
          session: 'ses_c1',
          turn: 'msg_c1',
          path: 'src/a.ts',
          reverted: true as const,
        };
        rowRefs.mockImplementation(() => Promise.resolve([ref]));
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', change);
        expect(review.discard).toHaveBeenLastCalledWith('ses_a', [ref]);
        // No such task: the row's own change.
        rowRefs.mockImplementation(() => Promise.resolve(undefined));
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', change);
        expect(review.accept).toHaveBeenLastCalledWith('ses_a', [{ turn: KEY, path: 'src/a.ts' }]);
        // Review 2, R2-M1: a row of a turn inside a source of a task its root's revert took back (a
        // subagent's own chat): its own change, with `reverted`.
        revertedSource.mockReturnValue(true);
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', {
          turn: 'msg_1',
          path: 'src/a.ts',
        });
        expect(revertedSource).toHaveBeenLastCalledWith('ses_a', 'msg_1');
        expect(review.discard).toHaveBeenLastCalledWith('ses_a', [
          { turn: 'msg_1', path: 'src/a.ts', reverted: true },
        ]);
      });

      it("#333: a task row's Accept takes a deleted subagent's part too (not Discard, not a turn's row, not a cancelled Accept); `subagentToo` reaches Discard", async () => {
        type Refs = readonly { session?: string; turn: string; path: string; subagentToo?: true }[];
        const ref = { turn: KEY, path: 'src/a.ts', subagentToo: true as const };
        const rowRefs = vi.fn<(...args: unknown[]) => Promise<Refs | undefined>>(() =>
          Promise.resolve([{ session: 'ses_a', ...ref }]),
        );
        const acceptParts = vi.fn<(...args: string[]) => void>();
        let answer: 'accept' | 'cancel' = 'accept';
        const askAccept = vi.fn(() => Promise.resolve(answer));
        const review = {
          accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
          discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        };
        make(undefined, review, false, { ...tasks, rowRefs, acceptParts, askAccept });
        await openers.open('ses_a');
        const change = { turn: 'msg_1', path: 'src/a.ts', to: 'msg_5', task: true };
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', change);
        expect(acceptParts.mock.calls).toEqual([['ses_a', KEY, 'src/a.ts']]);
        expect(review.accept).toHaveBeenLastCalledWith('ses_a', [ref]);
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', change);
        expect(review.discard).toHaveBeenLastCalledWith('ses_a', [ref]);
        // A turn's row (no `task`), and an Accept the modal cancels: no deleted part is taken.
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', {
          turn: 'msg_1',
          path: 'src/a.ts',
          to: 'msg_5',
        });
        answer = 'cancel';
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', change);
        expect(acceptParts).toHaveBeenCalledTimes(1);
        expect(review.accept).toHaveBeenCalledTimes(2);
      });

      it("#334 (N3): an answer's row of a file a subagent with no change of its own changed too: its Discard says so (`subagentToo`); not a task row's, not where the summary says no", async () => {
        const subagentToo = vi.fn<(...args: string[]) => boolean>(() => true);
        const review = {
          accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
          discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        };
        make(undefined, review, false, { ...tasks, subagentToo });
        await openers.open('ses_a');
        const row = { turn: 'msg_1', path: 'src/a.ts' };
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', row);
        expect(subagentToo.mock.calls).toEqual([['ses_a', 'msg_1', 'src/a.ts']]);
        expect(review.discard).toHaveBeenLastCalledWith('ses_a', [{ ...row, subagentToo: true }]);
        subagentToo.mockReturnValue(false);
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', row);
        expect(review.discard).toHaveBeenLastCalledWith('ses_a', [row]);
        // A task row takes the summary's refs (`rowRefs`), not this.
        await mock.commands.get(COMMANDS.reviewDiscard)?.('ses_a', {
          ...row,
          to: 'msg_5',
          task: true,
        });
        expect(subagentToo).toHaveBeenCalledTimes(2);
      });

      it.each([['accept'], ['discard'], ['acceptAll'], ['discardAll']] as const)(
        '#334 (N-e): %s of a result shown reverted, after Undo revert brought the task back or with the task gone: nothing, a message; still taken back: done',
        async (action) => {
          let back: boolean | undefined = false;
          const takenBack = vi.fn<(...args: string[]) => boolean | undefined>(() => back);
          const rowRefs = vi.fn(() =>
            Promise.resolve([{ session: 'ses_c1', turn: 'msg_c1', path: 'src/a.ts' }]),
          );
          const review = {
            accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
            discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
          };
          const acceptAll = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
          const discardAll = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
          make(undefined, review, false, { ...tasks, acceptAll, discardAll, rowRefs, takenBack });
          await openers.open('ses_a');
          const bar = action === 'acceptAll' || action === 'discardAll';
          const id = {
            accept: COMMANDS.reviewAccept,
            discard: COMMANDS.reviewDiscard,
            acceptAll: COMMANDS.reviewAcceptAll,
            discardAll: COMMANDS.reviewDiscardAll,
          }[action];
          const run = (reverted: boolean) =>
            mock.commands.get(id)?.(
              'ses_a',
              bar
                ? { turn: 'msg_1', to: 'msg_5', ...(reverted ? { reverted: true } : {}) }
                : {
                    turn: 'msg_1',
                    path: 'src/a.ts',
                    to: 'msg_5',
                    task: true,
                    ...(reverted ? { reverted: true } : {}),
                  },
            );
          const done = () =>
            ({
              accept: review.accept,
              discard: review.discard,
              acceptAll,
              discardAll,
            })[action].mock.calls.length;
          const infos = () =>
            mock.notifications.filter((each) => each.kind === 'info').map((each) => each.message);
          await run(true);
          expect(done()).toBe(0);
          expect(takenBack).toHaveBeenCalledWith('ses_a', KEY);
          expect(infos()).toEqual([
            'The revert of this task was undone meanwhile, so nothing was done. Look at it again.',
          ]);
          // No such task any more (review 1 of #340, Nit 6): nothing either, another message.
          back = undefined;
          await run(true);
          expect(done()).toBe(0);
          expect(infos().at(-1)).toBe(
            'This task result changed meanwhile, so nothing was done. Look at it again.',
          );
          // Still taken back: done.
          back = true;
          await run(true);
          expect(done()).toBe(1);
          // A result not shown reverted asks nothing.
          back = false;
          takenBack.mockClear();
          await run(false);
          expect(takenBack).not.toHaveBeenCalled();
          expect(done()).toBe(2);
          expect(infos()).toHaveLength(2);
        },
      );

      it('#334 (N-e): Undo revert while the row Accept looked its refs up: nothing is accepted', async () => {
        let back = true;
        const takenBack = vi.fn(() => back);
        const rowRefs = vi.fn(() => {
          // The revert is undone while the summary reads the sets.
          back = false;
          return Promise.resolve([{ session: 'ses_a', turn: KEY, path: 'src/a.ts' }]);
        });
        const review = {
          accept: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
          discard: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
        };
        make(undefined, review, false, { ...tasks, rowRefs, takenBack });
        await openers.open('ses_a');
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', {
          turn: 'msg_1',
          path: 'src/a.ts',
          to: 'msg_5',
          task: true,
          reverted: true,
        });
        expect(rowRefs).toHaveBeenCalledTimes(1);
        expect(review.accept).not.toHaveBeenCalled();
        expect(mock.notifications.filter((each) => each.kind === 'info')).toHaveLength(1);
      });

      it("a diff query of a row reads the task's set and names the row as asked; an unrecorded task is gone without a read", async () => {
        diff.mockImplementation(() =>
          Promise.resolve({
            turn: KEY,
            path: 'src/a.ts',
            view: 'compact',
            patch: '@@ -1 +1 @@\n-a\n+b\n',
          }),
        );
        chat.receive({
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_1',
          to: 'msg_5',
          path: 'src/a.ts',
          view: 'compact',
          seq: 1,
        });
        chat.receive({
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_1',
          to: 'msg_3',
          path: 'src/a.ts',
          view: 'compact',
          seq: 2,
        });
        await settle();
        expect(diff).toHaveBeenCalledTimes(1);
        expect(diff).toHaveBeenCalledWith('ses_a', KEY, 'src/a.ts', 'compact');
        const answers = posted(chat).filter(
          (message): message is DiffMessage => message.type === 'diff',
        );
        expect(answers.map(({ seq, turn, to, reason }) => ({ seq, turn, to, reason }))).toEqual([
          { seq: 2, turn: 'msg_1', to: 'msg_3', reason: 'gone' },
          { seq: 1, turn: 'msg_1', to: 'msg_5', reason: undefined },
        ]);
      });

      it("I2: a change of the task's rows sends its answer again without a read; another task's change sends nothing", () => {
        // The first view (init) may read.
        expect(tasks.view.mock.calls.at(-1)?.[3]).toEqual({ again: false, all: false });
        let before = patches(chat).length;
        view = { ...view, unresolved: 0, files: [row('src/a.ts', { state: 'accepted' })] };
        tasksChanged?.('ses_a', KEY);
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        const sent = patches(chat)
          .slice(before)
          .flatMap((patch) => patch.messages ?? []);
        expect(sent.map((message) => message.id)).toEqual(['msg_6']);
        // Sent again: no read.
        expect(tasks.view.mock.calls.at(-1)?.[3]).toEqual({ again: true, all: false });
        before = patches(chat).length;
        const calls = tasks.view.mock.calls.length;
        view = { ...view, unresolved: 1, files: [row('src/a.ts')] };
        tasksChanged?.('ses_a', 'msg_9');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(
          patches(chat)
            .slice(before)
            .flatMap((patch) => patch.messages ?? []),
        ).toEqual([]);
        expect(tasks.view.mock.calls.length).toBe(calls);
      });

      it("review 2: the revisions of rows' keys no result shows any more go; closing the editor frees the rows seen", () => {
        const revisions = () =>
          (
            editors as unknown as {
              panels: Map<string, { taskRevision: ReadonlyMap<string, number> }>;
            }
          ).panels.get('ses_a')?.taskRevision;
        view = { ...view, unresolved: 0 };
        tasksChanged?.('ses_a', KEY);
        tasksChanged?.('ses_a', 'msg_9');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect([...(revisions()?.keys() ?? [])]).toEqual([KEY]);
        const placements = tasks.placements.getMockImplementation();
        tasks.placements.mockImplementation(() => new Map());
        tasksChanged?.('ses_a');
        vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        expect(revisions()?.size).toBe(0);
        if (placements) tasks.placements.mockImplementation(placements);
        tasks.forget.mockClear();
        chat.dispose();
        expect(tasks.forget).toHaveBeenCalledWith('ses_a');
      });

      it("a turn or `to` with the separator of a rows' key runs nothing (review 1)", async () => {
        await mock.commands.get(COMMANDS.reviewAcceptAll)?.('ses_a', { turn: KEY });
        await mock.commands.get(COMMANDS.reviewAcceptAll)?.('ses_a', {
          turn: 'msg_1',
          to: `msg_5\u0001msg_5`,
        });
        await mock.commands.get(COMMANDS.reviewAccept)?.('ses_a', { turn: KEY, path: 'src/a.ts' });
        expect(tasks.acceptAll).not.toHaveBeenCalled();
        expect(actions.accept).not.toHaveBeenCalled();
      });

      describe('I4: Open file of a file no diff lists resolves it against the Git root', () => {
        let root: string;
        let work: string;
        const opened = () => mock.executed.filter((call) => call[0] === 'vscode.open');

        beforeEach(() => {
          vi.useRealTimers();
          root = realpathSync(mkdtempSync(join(tmpdir(), 'oc-task-')));
          work = join(root, 'work');
          // The repository is `work`; the session runs in `work/pkg`, which has a decoy.
          mkdirSync(join(work, '.git'), { recursive: true });
          mkdirSync(join(work, 'gen'), { recursive: true });
          mkdirSync(join(work, 'pkg', 'gen'), { recursive: true });
          writeFileSync(join(work, 'gen', 'out.ts:3'), 'x');
          writeFileSync(join(work, 'gen', 'api.ts'), 'x');
          writeFileSync(join(work, 'pkg', 'gen', 'api.ts'), 'decoy');
          mock.folders = [{ uri: { scheme: 'file', fsPath: work } }];
          store.applyEvent(
            ev('session.moved', {
              sessionID: 'ses_a',
              location: { directory: join(work, 'pkg') },
            }),
          );
          lists.set(
            `ses_a ${KEY}`,
            turnOf([row('src/a.ts'), row('gen/api.ts'), row('gen/out.ts:3')], { turn: KEY }),
          );
        });

        afterEach(() => {
          rmSync(root, { recursive: true, force: true });
        });

        it('opens the file under the Git root, not under the session folder, and reads no line from the path', async () => {
          // The row's button: Open file with the change (the webview sends no path of its own).
          command({
            command: COMMANDS.chatOpenFile,
            change: { turn: 'msg_1', to: 'msg_5', path: 'gen/api.ts' },
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          const sent = mock.executed.filter((call) => call[0] === COMMANDS.chatOpenFile);
          expect(sent).toEqual([
            [COMMANDS.chatOpenFile, 'ses_a', { turn: 'msg_1', path: 'gen/api.ts', to: 'msg_5' }],
          ]);
          for (const [id, ...args] of sent) await mock.commands.get(id as string)?.(...args);
          await mock.commands.get(COMMANDS.chatOpenFile)?.('ses_a', {
            turn: 'msg_1',
            to: 'msg_5',
            path: 'gen/out.ts:3',
          });
          expect(opened()).toEqual([
            [
              'vscode.open',
              Uri.file(join(work, 'gen', 'api.ts')),
              { viewColumn: ViewColumn.Beside, preview: true },
            ],
            [
              'vscode.open',
              Uri.file(join(work, 'gen', 'out.ts:3')),
              { viewColumn: ViewColumn.Beside, preview: true },
            ],
          ]);
        });

        it('a change the manager does not list, or of an unrecorded task, opens nothing', async () => {
          await mock.commands.get(COMMANDS.chatOpenFile)?.('ses_a', {
            turn: 'msg_1',
            to: 'msg_5',
            path: 'gen/other.ts',
          });
          await mock.commands.get(COMMANDS.chatOpenFile)?.('ses_a', {
            turn: 'msg_1',
            to: 'msg_3',
            path: 'gen/api.ts',
          });
          expect(opened()).toEqual([]);
        });
      });

      it('without the task results: no task result and no task strings', async () => {
        make(undefined, actions);
        await openers.open('ses_a');
        const other = mock.panels.at(-1) as FakeWebviewPanel;
        other.receive({ type: 'ready' });
        const messages = inits(other).at(-1)?.messages ?? [];
        expect(messages.some((message) => message.taskResult !== undefined)).toBe(false);
        expect(inits(other).at(-1)?.strings.changes?.task).toBeUndefined();
      });
    });

    it('runs toggleWhole in the chat editor: the row named, else the focused one (FR-UI-01)', () => {
      mock.commands.get(COMMANDS.reviewToggleWhole)?.('ses_a', { block: 'msg_3/change/src/a.ts' });
      mock.commands.get(COMMANDS.reviewToggleWhole)?.('ses_a');
      const runs = posted(panel()).filter((message) => message.type === 'run');
      expect(runs).toEqual([
        { type: 'run', protocol: PROTOCOL, action: 'toggleWhole', block: 'msg_3/change/src/a.ts' },
        { type: 'run', protocol: PROTOCOL, action: 'toggleWhole' },
      ]);
    });

    describe('the diffs in tool rows (decision 8 of #16, #234)', () => {
      const patch = (file: string) =>
        `Index: ${file}\n${'='.repeat(67)}\n--- ${file}\n+++ ${file}\n@@ -1,1 +1,1 @@\n-a\n+b\n`;
      /** msg_3 answers msg_1 with an edit of 2 files (patch), a write, and an edit without a diff. */
      const tools = (): Json[] => [
        {
          type: 'tool',
          id: 'call_p',
          name: 'patch',
          state: {
            status: 'completed',
            input: { patchText: '*** Begin Patch' },
            metadata: {
              truncated: false,
              files: [
                {
                  file: 'src/a.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  patch: patch('/work/src/a.ts'),
                },
                {
                  file: 'src/b.ts',
                  status: 'added',
                  additions: 1,
                  deletions: 0,
                  patch: patch('/work/src/b.ts'),
                },
              ],
            },
          },
        },
        {
          type: 'tool',
          id: 'call_w',
          name: 'write',
          state: {
            status: 'completed',
            input: { path: 'src/a.ts' },
            metadata: { truncated: false },
          },
        },
        {
          type: 'tool',
          id: 'call_x',
          name: 'edit',
          state: { status: 'completed', input: { path: '/work/other.ts' } },
        },
      ];
      beforeEach(() => {
        store.applyHistory(
          'ses_a',
          [
            { id: 'msg_7', type: 'idle', time: { created: 9 } },
            {
              id: 'msg_3',
              type: 'assistant',
              content: tools(),
              time: { created: 4, completed: 5 },
            },
            { id: 'msg_1', type: 'user', text: 'go', time: { created: 1 } },
          ],
          [],
        );
        panel().receive({ type: 'ready' });
      });
      const query = (call: object | undefined, seq: number, extra: object = {}) =>
        panel().receive({
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_3',
          path: 'call_p/0',
          view: 'compact',
          seq,
          ...(call === undefined ? {} : { call }),
          ...extra,
        });

      it('shows the files of the patch call in its view, relative to the session folder, and the links of the others', () => {
        const parts = viewed('msg_3')?.parts as ViewTool[];
        expect(parts[0]?.files).toEqual([
          { path: 'src/a.ts', kind: 'modified', added: 1, removed: 1 },
          { path: 'src/b.ts', kind: 'added', added: 1, removed: 0 },
        ]);
        expect(parts[0]?.changed).toEqual({ added: 2, removed: 1 });
        expect(parts[1]?.reveal).toBe(true);
        expect(parts[2]?.reveal).toBe(true);
      });

      it('answers a query of a call from the store, under its seq, and reads no review manager', async () => {
        query({ messageID: 'msg_3', callID: 'call_p', index: 1 }, 5);
        await settle();
        expect(diff).not.toHaveBeenCalled();
        expect(diffs()).toEqual([
          {
            type: 'diff',
            protocol: PROTOCOL,
            seq: 5,
            turn: 'msg_3',
            path: 'call_p/0',
            view: 'compact',
            patch: patch('/work/src/b.ts'),
          },
        ]);
      });

      it('answers an unknown message, call or index gone, and a path the webview names is never read', async () => {
        query({ messageID: 'msg_3', callID: 'call_p', index: 2 }, 1);
        query({ messageID: 'msg_3', callID: 'call_nope', index: 0 }, 2);
        query({ messageID: 'msg_9', callID: 'call_p', index: 0 }, 3);
        // A call without a diff of its own, a user message's ID, and a path as the call ID.
        query({ messageID: 'msg_3', callID: 'call_w', index: 0 }, 4);
        query({ messageID: 'msg_1', callID: 'call_p', index: 0 }, 5);
        query({ messageID: 'msg_3', callID: '/etc/passwd', index: 0 }, 6, { path: '/etc/passwd' });
        await settle();
        expect(diff).not.toHaveBeenCalled();
        expect(diffs().map(({ seq, reason }) => ({ seq, reason }))).toEqual(
          [1, 2, 3, 4, 5, 6].map((seq) => ({ seq, reason: 'gone' })),
        );
      });

      it('answers a query of a call also without the review manager', async () => {
        editors.dispose();
        editors = new ChatEditors({
          extensionUri: new Uri(EXT) as never,
          store,
          connection,
          logger: { debug, info: () => undefined, warn: () => undefined },
          openers,
          start,
        });
        await openers.open('ses_a');
        const other = mock.panels.at(-1) as FakeWebviewPanel;
        other.receive({ type: 'ready' });
        other.receive({
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'msg_3',
          path: 'call_p/0',
          view: 'compact',
          seq: 1,
          call: { messageID: 'msg_3', callID: 'call_p', index: 0 },
        });
        await settle();
        expect(posted(other).filter((message) => message.type === 'diff')).toMatchObject([
          { seq: 1, patch: patch('/work/src/a.ts') },
        ]);
      });

      describe('Show in changed files (opencode.chat.revealChange)', () => {
        const reveal = (block?: string) =>
          mock.commands.get(COMMANDS.chatRevealChange)?.(
            'ses_a',
            block === undefined ? undefined : { block },
          );
        const results = () =>
          posted(panel()).filter(
            (message): message is ResultMessage =>
              message.type === 'result' && message.action === 'revealChange',
          );
        const runs = () => posted(panel()).filter((message) => message.type === 'run');
        beforeEach(() => {
          lists.set('ses_a msg_1', turnOf([row('src/a.ts'), row('other.ts')]));
          changed?.('ses_a', 'msg_1');
          vi.advanceTimersByTime(PATCH_INTERVAL_MS);
        });

        it('maps the call’s path to the row of the answer’s list and has the chat editor open it', async () => {
          await reveal('msg_3/tool/call_w');
          await reveal('msg_3/tool/call_x');
          expect(runs()).toEqual([
            {
              type: 'run',
              protocol: PROTOCOL,
              action: 'revealChange',
              block: 'msg_3/change/src/a.ts',
            },
            {
              type: 'run',
              protocol: PROTOCOL,
              action: 'revealChange',
              block: 'msg_3/change/other.ts',
            },
          ]);
          expect(results()).toEqual([]);
        });

        it('without a block, the chat editor sends the focused tool call', async () => {
          await reveal();
          expect(runs()).toEqual([{ type: 'run', protocol: PROTOCOL, action: 'revealChange' }]);
        });

        it('says so when the list does not name the file, the call is not the store’s, or there is no list', async () => {
          lists.set('ses_a msg_1', turnOf([row('unrelated.ts')]));
          await reveal('msg_3/tool/call_w');
          await reveal('msg_3/tool/call_nope');
          await reveal('msg_9/tool/call_w');
          // A block of the webview that is no tool block of the store, or names a path.
          await reveal('msg_3/change/src/a.ts');
          await reveal('/etc/passwd');
          expect(runs()).toEqual([]);
          expect(results().map(({ ok }) => ok)).toEqual([false, false, false, false, false]);
          expect(results()[0]?.error).toBe(
            'This call’s file is not in the changed files of its answer.',
          );
        });

        it('a file past the first 50 rows of the list is revealed too', async () => {
          lists.set(
            'ses_a msg_1',
            turnOf([
              ...Array.from({ length: 60 }, (_, index) => row(`a${String(index)}.ts`)),
              row('src/a.ts'),
            ]),
          );
          changed?.('ses_a', 'msg_1');
          vi.advanceTimersByTime(PATCH_INTERVAL_MS);
          await reveal('msg_3/tool/call_w');
          expect(runs()).toEqual([
            {
              type: 'run',
              protocol: PROTOCOL,
              action: 'revealChange',
              block: 'msg_3/change/src/a.ts',
            },
          ]);
        });
      });
    });

    it('without the review manager no message has changes and a diffQuery is dropped', async () => {
      editors.dispose();
      editors = new ChatEditors({
        extensionUri: new Uri(EXT) as never,
        store,
        connection,
        logger: { debug, info: () => undefined, warn: () => undefined },
        openers,
        start,
      });
      await openers.open('ses_a');
      const other = mock.panels.at(-1) as FakeWebviewPanel;
      other.receive({ type: 'ready' });
      expect(
        inits(other)
          .at(-1)
          ?.messages.some((message) => message.changes !== undefined),
      ).toBe(false);
      other.receive({
        type: 'diffQuery',
        sessionID: 'ses_a',
        turn: 'msg_1',
        path: 'src/a.ts',
        view: 'compact',
        seq: 1,
      });
      await settle();
      expect(posted(other).some((message) => message.type === 'diff')).toBe(false);
    });

    describe('sizes of binary files (FR-CHG-18: workspace.fs.stat, inside a workspace folder only)', () => {
      let root: string;
      let work: string;

      beforeEach(() => {
        // The file resolver reads the real file system: its promises need real time.
        vi.useRealTimers();
        root = realpathSync(mkdtempSync(join(tmpdir(), 'oc-changes-')));
        work = join(root, 'work');
        mkdirSync(join(work, 'img'), { recursive: true });
        writeFileSync(join(work, 'img', 'logo.png'), 'x');
        writeFileSync(join(root, 'outside.png'), 'x');
        symlinkSync(join(root, 'outside.png'), join(work, 'leak.png'));
        mock.folders = [{ uri: { scheme: 'file', fsPath: work } }];
        mock.sizes.set(join(work, 'img', 'logo.png'), 2 * 1024 * 1024);
      });

      afterEach(() => {
        rmSync(root, { recursive: true, force: true });
      });

      const until = async (check: () => boolean) => {
        for (let i = 0; i < 100 && !check(); i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
      };

      it('reads the size of a binary file once, and the answer shows it ("added, binary, 2.0 MB")', async () => {
        lists.set(
          'ses_a msg_1',
          turnOf([
            row('img/logo.png', { kind: 'added', added: 0, removed: 0, binary: true }),
            row('leak.png', { kind: 'added', added: 0, removed: 0, binary: true }),
            row('gone.png', { kind: 'added', added: 0, removed: 0, binary: true }),
            row('old.bin', { kind: 'deleted', added: 0, removed: 0, binary: true }),
          ]),
        );
        changed?.('ses_a', 'msg_1');
        const sizes = () =>
          patches(panel())
            .flatMap((patch) => patch.messages ?? [])
            .filter((message) => message.id === 'msg_3')
            .at(-1)
            ?.changes?.files.map((file) => file.size);
        await until(() => sizes()?.[0] !== undefined);
        expect(sizes()).toEqual([2 * 1024 * 1024, undefined, undefined, undefined]);
        // Only the file in the workspace folder was read: not the link out of it, not the
        // missing file, not the deleted one (its file is gone).
        expect(mock.statted).toEqual([join(work, 'img', 'logo.png')]);
        changed?.('ses_a', 'msg_1');
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(mock.statted).toHaveLength(1);
      });

      const lastSizes = () =>
        patches(panel())
          .flatMap((patch) => patch.messages ?? [])
          .filter((message) => message.id === 'msg_3')
          .at(-1)
          ?.changes?.files.map((file) => file.size);

      it('#249: a session in a subfolder of the repository: the paths are relative to the Git root, not to the session folder', async () => {
        // The repository is `work`; the session runs in `work/pkg`, which has an `img/logo.png` too.
        mkdirSync(join(work, '.git'));
        mkdirSync(join(work, 'pkg', 'img'), { recursive: true });
        writeFileSync(join(work, 'pkg', 'img', 'logo.png'), 'decoy');
        mock.sizes.set(join(work, 'pkg', 'img', 'logo.png'), 5);
        store.applyEvent(
          ev('session.moved', { sessionID: 'ses_a', location: { directory: join(work, 'pkg') } }),
        );
        lists.set(
          'ses_a msg_1',
          turnOf([row('img/logo.png', { kind: 'added', added: 0, removed: 0, binary: true })]),
        );
        changed?.('ses_a', 'msg_1');
        await until(() => lastSizes()?.[0] !== undefined);
        expect(lastSizes()).toEqual([2 * 1024 * 1024]);
        expect(mock.statted).toEqual([join(work, 'img', 'logo.png')]);
      });

      it.each([0, 1, 50, 120])(
        '#249: %i binary files: only the first 50 rows are read until "Show all", then the rest, in batches',
        async (count) => {
          const files = Array.from({ length: count }, (_, index) => {
            const path = `img/f${String(index)}.png`;
            writeFileSync(join(work, path), 'x');
            mock.sizes.set(join(work, path), index + 1);
            return row(path, { kind: 'added', added: 0, removed: 0, binary: true });
          });
          lists.set('ses_a msg_1', turnOf(files));
          const before = patches(panel()).length;
          changed?.('ses_a', 'msg_1');
          const first = Math.min(count, SHOWN_CHANGES);
          await until(
            () =>
              first === 0 ||
              (mock.statted.length >= first && lastSizes()?.[first - 1] !== undefined),
          );
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(mock.statted).toHaveLength(first);
          // One batch: one patch for the list and one for its sizes, not one per file.
          expect(patches(panel()).length - before).toBeLessThanOrEqual(count === 0 ? 1 : 2);
          expect(lastSizes()?.filter((size) => size !== undefined) ?? []).toHaveLength(first);
          if (count <= SHOWN_CHANGES) return;
          mock.commands.get(COMMANDS.chatShowAll)?.('ses_a', { block: 'msg_3/changes/0' });
          await until(() => mock.statted.length >= count && lastSizes()?.at(-1) !== undefined);
          expect(mock.statted).toHaveLength(count);
          expect(lastSizes()).toEqual(files.map((_, index) => index + 1));
        },
      );
    });
  });
});
