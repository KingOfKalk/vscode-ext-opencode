// The VS Code side of the instance manager: settings, storage, Workspace Trust, log channels,
// Notifications with their fix actions, and the guided login (OS-5). The logic lives in the
// modules next to this one; this file only connects them to the VS Code API.
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { CatalogReader } from '../api/catalogReader';
import { CommandCatalog } from '../api/commands';
import { Connection } from '../api/connection';
import { PickerCatalog } from '../api/pickers';
import { ProviderCheck } from '../api/providers';
import {
  BUILTIN_COMMANDS,
  COMMANDS,
  GUIDE_SECTIONS,
  SETTINGS,
  STATE,
  USER_GUIDE,
  WORKSPACE_STATE,
} from '../ids';
import { Logger, serverLineLevel } from '../log/logger';
import { plural } from '../plural';
import { SessionOpeners } from '../sessions/actions';
import { modelLimits } from '../store/model';
import { SessionStore } from '../store/store';
import { canLogInTo, McpReader, mcpLoginArgs } from '../status/mcp';
import { ProviderReader } from '../status/providers';
import { StatusBar } from '../ui/statusBar';
import {
  type CheckedBinary,
  type CheckOutcome,
  checkBinary,
  type TerminalLaunch,
  terminalLaunch,
} from './binary';
import { ClientInstructions } from '../instructions/client';
import {
  type BuiltContent,
  describeTodo,
  effectiveConfig,
  type StartLayer,
  startLayer,
  userConfigFiles,
  userContentOf,
} from './configContent';
import { readUserConfig } from './configFiles';
import { deleteDataCommand } from './dataCommand';
import { InstanceManager, type InstanceFailure } from './manager';
import {
  actionLabel,
  type FixAction,
  failureActions,
  failureMessage,
  manageTrustLabel,
  newerVersionMessage,
  untrustedMessage,
} from './messages';
import { TESTED_RANGE } from './opencodeVersion';
import { newPassword, type RunningInstance, spawnInstance } from './process';
import { SessionRecovery } from './recovery';
import { firstWarning } from './warnings';
import { databasePath, opencodeLogLevel, sessionRoot } from './workspace';

const t = vscode.l10n.t;

/** How long the check of `GET /api/config` after a start waits (SPEC-CFG-01). */
const CONFIG_CHECK_MS = 5_000;

export class InstanceHost implements vscode.Disposable {
  readonly logger: Logger;
  readonly manager: InstanceManager;
  /** The one session store every view renders (SPEC-API). */
  readonly store: SessionStore;
  /** The API client, event stream and connection state of the running instance (SPEC-API). */
  readonly connection: Connection;
  /**
   * Whether a provider is set up (SPEC-CFG-09). A hint only, nothing is blocked: the chat editor
   * shows the same "No model provider is set up" hint as the Sessions view when `providers.state`
   * is `none`, and subscribes with `onDidChange`.
   */
  readonly providers: ProviderCheck;
  /**
   * The models and agents the pickers offer (SPEC-CFG-07), read from the instance and kept up to
   * date from its catalog events; the chat editors show and switch from it.
   */
  readonly pickers: PickerCatalog;
  /** The commands of OpenCode the slash commands offer (SPEC-CHAT-08), kept up to date. */
  readonly commands: CommandCatalog;
  /** The seam to the chat editor: it registers how a session opens (SPEC-SES-02 "Open"). */
  readonly openers = new SessionOpeners();
  /** The Status Bar item (SPEC-SES-03): connection and session counts, from the start of the window. */
  readonly statusBar: StatusBar;
  /** The running set and the interrupted sessions (SPEC-INST-07), and the sessions of a Stop (SPEC-INST-08). */
  readonly recovery: SessionRecovery;
  /** The client instructions and their combined file (SPEC-CFG-03, SPEC-CFG-04). */
  readonly instructions: ClientInstructions;
  /**
   * The MCP servers and the providers of the Status view (SPEC-CFG-08). Both read only while the
   * view is shown (`setActive`): reading starts OpenCode's MCP servers.
   */
  readonly mcp: McpReader;
  readonly providerList: ProviderReader;
  /** The problem with a user's `OPENCODE_CONFIG_CONTENT` was shown (F1): once per window. */
  private warnedContent = false;
  private readonly channel: vscode.LogOutputChannel;
  private server: vscode.LogOutputChannel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.channel = vscode.window.createOutputChannel('OpenCode', { log: true });
    this.logger = new Logger(this.channel);
    this.manager = new InstanceManager({
      isTrusted: () => vscode.workspace.isTrusted,
      check: (signal) => this.check(signal),
      spawn: (binary, signal) => this.spawn(binary, signal),
      // SPEC-INST-08: the working sessions are cancelled, children first, before the process ends.
      // A process that ends by itself meanwhile ends the wait.
      beforeStop: async (instance) => {
        await this.recovery.prepareStop(async (sessionID) => {
          const client = this.connection.client;
          if (!client) throw new Error('not connected');
          await client.interrupt(sessionID);
        }, instance.exited);
      },
      log: this.logger,
    });
    this.store = new SessionStore(this.logger);
    this.connection = new Connection({
      source: this.manager,
      store: this.store,
      log: this.logger,
      // SPEC-INST-07: the first resync with a new instance marks the interrupted sessions.
      afterSnapshot: (newInstance) => this.recovery.afterSnapshot(newInstance),
    });
    const { workspaceState } = context;
    this.recovery = new SessionRecovery({
      store: this.store,
      source: this.manager,
      running: {
        load: () => workspaceState.get(WORKSPACE_STATE.runningSessions),
        save: (ids) => workspaceState.update(WORKSPACE_STATE.runningSessions, ids),
      },
      stopped: {
        load: () => workspaceState.get(WORKSPACE_STATE.stoppedSessions),
        save: (stopped) => workspaceState.update(WORKSPACE_STATE.stoppedSessions, stopped),
      },
      interrupted: {
        load: () => workspaceState.get(WORKSPACE_STATE.interruptedSessions),
        save: (marked) => workspaceState.update(WORKSPACE_STATE.interruptedSessions, marked),
      },
      // An empty window shares its database (`no-workspace.db`) with every other empty window:
      // another window's working session would look interrupted here (OS-5). Nothing is detected.
      detect: context.storageUri !== undefined,
      log: this.logger,
    });
    // One read of the catalog for the provider check and the pickers (#189).
    const catalogReader = new CatalogReader({ connection: this.connection, store: this.store });
    this.providers = new ProviderCheck({
      connection: this.connection,
      store: this.store,
      reader: catalogReader,
      directory: () => this.rootFolder(),
      log: this.logger,
      // The usage indicator of the chat editor needs the context window of a model (SPEC-CHAT-14).
      onCatalog: (catalog) => this.store.setModelLimits(modelLimits(catalog.models)),
    });
    this.pickers = new PickerCatalog({
      connection: this.connection,
      store: this.store,
      reader: catalogReader,
      directory: () => this.rootFolder(),
      log: this.logger,
    });
    this.commands = new CommandCatalog({
      connection: this.connection,
      store: this.store,
      directory: () => this.rootFolder(),
      log: this.logger,
    });
    this.mcp = new McpReader({
      connection: this.connection,
      store: this.store,
      directory: () => this.rootFolder(),
      log: this.logger,
    });
    this.providerList = new ProviderReader({
      connection: this.connection,
      store: this.store,
      directory: () => this.rootFolder(),
      log: this.logger,
      catalogs: catalogReader,
    });
    this.statusBar = new StatusBar({
      connection: this.connection,
      store: this.store,
      rootFolder: () => this.rootFolder(),
    });
    this.instructions = new ClientInstructions({
      context,
      // The project level needs a folder: a window without one has none (SPEC-CFG-03).
      root: () => {
        const first = vscode.workspace.workspaceFolders?.[0]?.uri;
        return first?.scheme === 'file' ? first.fsPath : undefined;
      },
      logger: this.logger,
    });
    this.disposables.push(
      this.channel,
      this.instructions,
      this.connection,
      catalogReader,
      this.providers,
      this.pickers,
      this.commands,
      this.mcp,
      this.providerList,
      this.statusBar,
      this.manager.onDidChangeState(({ state, failure }) => {
        this.logger.info(`Instance state: ${state}`);
        if (failure) void this.showFailure(failure);
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.manager.trustGranted()),
      vscode.commands.registerCommand(COMMANDS.showLog, () => this.channel.show()),
      vscode.commands.registerCommand(COMMANDS.showServerLog, () => this.serverChannel().show()),
      vscode.commands.registerCommand(COMMANDS.retry, () => this.retry()),
      vscode.commands.registerCommand(COMMANDS.instanceStop, () => this.stopServer(false)),
      vscode.commands.registerCommand(COMMANDS.instanceRestart, () => this.stopServer(true)),
      vscode.commands.registerCommand(COMMANDS.login, () => this.login()),
      // SPEC-INST-14 (#430): the instance stops first; the delete runs while it stays stopped.
      vscode.commands.registerCommand(COMMANDS.dataDelete, () =>
        deleteDataCommand({
          storage: context.storageUri,
          globalStorage: context.globalStorageUri,
          folders: () =>
            (vscode.workspace.workspaceFolders ?? [])
              .filter((folder) => folder.uri.scheme === 'file')
              .map((folder) => folder.uri.fsPath),
          // Never in a target, also through a storage folder that is a link: the home folder and
          // OpenCode's config folder (the folder of its global `opencode.json`).
          keep: () => [
            homedir(),
            dirname(userConfigFiles(process.env, homedir(), homedir())[0] ?? homedir()),
          ],
          manager: this.manager,
          workingSessions: () => this.store.workingSessions().length,
          logger: this.logger,
          showLog: () => this.channel.show(),
          language: () => vscode.env.language,
        }),
      ),
    );
  }

  /**
   * "Stop Server" and "Restart Server" (SPEC-INST-08). While sessions work (server status `busy`
   * or `retry`, subagents included), a modal names how many and asks first; none: no question. A
   * Stop under way is joined without a second question.
   */
  async stopServer(restart: boolean): Promise<void> {
    const working = this.manager.isStopping ? 0 : this.store.workingSessions().length;
    if (working > 0) {
      const confirm = restart ? t('Restart') : t('Stop');
      const message = plural(
        working,
        {
          one: t('{0} session is working. Stop and cancel its work?', working),
          other: t('{0} sessions are working. Stop and cancel their work?', working),
        },
        vscode.env.language,
      );
      const picked = await vscode.window.showWarningMessage(message, { modal: true }, confirm);
      if (picked !== confirm) return;
    }
    if (!restart) {
      await this.manager.stop();
      return;
    }
    await this.manager.restart();
    if (this.manager.state === 'untrusted') void this.showUntrusted();
  }

  /**
   * For features that need the instance (SPEC-INST-02): starts it on first use. Undefined in an
   * untrusted workspace (with the SPEC-INST-10 Notification) or after a failure.
   */
  async ensureInstance(): Promise<RunningInstance | undefined> {
    // A failure from before is shown again with its fix actions; a new one shows by itself.
    const earlier = this.manager.state === 'failed' ? this.manager.failure : undefined;
    const instance = await this.manager.start();
    if (this.manager.state === 'untrusted') void this.showUntrusted();
    if (earlier) void this.showFailure(earlier);
    return instance;
  }

  /**
   * The Sessions view became visible (SPEC-INST-02 AC-2): starts the instance unless it runs. No
   * Notification in an untrusted workspace and none for an earlier failure: the view's welcome
   * content says why (SPEC-INST-10 AC-1); a new failure shows its Notification by itself.
   */
  startForView(): void {
    void this.manager.start();
  }

  /** The session root folder (SPEC-INST-12): where the instance runs and new sessions go. */
  rootFolder(): string {
    return sessionRoot(
      vscode.workspace.workspaceFolders?.map((folder) => folder.uri),
      homedir(),
    );
  }

  /** "Retry" and "Restart" (SPEC-INST-06); in an untrusted workspace the SPEC-INST-10 notice. */
  async retry(): Promise<RunningInstance | undefined> {
    // A running instance with a lost connection: the attempt now (SPEC-API-04 AC-2).
    this.connection.retry();
    const instance = await this.manager.retry();
    if (this.manager.state === 'untrusted') void this.showUntrusted();
    return instance;
  }

  async dispose(): Promise<void> {
    // First the running set as it is now: the kill wait of the manager can outlast the window, and
    // the next window marks those sessions.
    await this.recovery.dispose();
    await this.manager.dispose();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.server?.dispose();
  }

  /** "OpenCode Server" exists only once the extension uses its own instance (SPEC-INST-13). */
  private serverChannel(): vscode.LogOutputChannel {
    this.server ??= vscode.window.createOutputChannel('OpenCode Server', { log: true });
    return this.server;
  }

  private async check(signal: AbortSignal): Promise<CheckOutcome> {
    const configured = vscode.workspace.getConfiguration().get<string>(SETTINGS.binaryPath, '');
    const outcome = await checkBinary({
      configured,
      envPath: process.env.PATH,
      env: process.env,
      signal,
    });
    if (outcome.ok) {
      this.logger.info(`OpenCode ${outcome.version} found at ${outcome.path}`);
      if (outcome.verdict === 'newer') this.warnNewer(outcome.version);
    }
    return outcome;
  }

  /** Once per version (SPEC-INST-01 AC-3); logged every time. */
  private warnNewer(version: string): void {
    const message = newerVersionMessage(version, TESTED_RANGE, t);
    this.logger.warn(message);
    if (firstWarning(this.context.globalState, STATE.warnedVersions, version)) {
      void vscode.window.showWarningMessage(message);
    }
  }

  private async spawn(binary: CheckedBinary, signal: AbortSignal): Promise<RunningInstance> {
    const cwd = sessionRoot(
      vscode.workspace.workspaceFolders?.map((folder) => folder.uri),
      homedir(),
    );
    const db = databasePath(this.context.storageUri?.fsPath, this.context.globalStorageUri.fsPath);
    mkdirSync(dirname(db), { recursive: true });
    const password = newPassword();
    // Kept for the life of the extension host: crash tails, late stderr lines and Notifications of
    // this instance are redacted after it has ended too. The passwords are random, so the set
    // stays small and hides nothing else.
    this.logger.addSecret(password);
    const server = this.serverChannel();
    // The combined instructions file is written before the spawn: OpenCode watches only files
    // that exist at its start (SPEC-CFG-04, P2/P3 of #389).
    const config = await this.instanceConfig(cwd, signal);
    this.logger.info(`Starting OpenCode in ${cwd}, database ${db}`);
    const instance = await spawnInstance({
      binary,
      cwd,
      db,
      env: process.env,
      password,
      logLevel: opencodeLogLevel(this.channel.logLevel),
      configContent: config.built.value,
      signal,
      onLine: (line) => server[serverLineLevel(line)](this.logger.redact(line)),
      log: this.logger,
    });
    void this.checkConfig(instance, cwd, config);
    return instance;
  }

  /**
   * The extension's config layer of this start (SPEC-CFG-01): the decision of `startLayer` (the
   * todo tool on only when no layer of the user sets `experimental.todo`, P5 of #389; left to
   * OpenCode when a config file could not be read), the combined instructions file written with the
   * todo statements only while the tool runs (F15), both merged into a user's own
   * `OPENCODE_CONFIG_CONTENT`. Neither read can hold the start: each file read gives up after 2 s,
   * the write after `PREPARE_MS`, and an aborted start stops waiting. Logs the decisions, never a
   * config value but the todo key's.
   */
  private async instanceConfig(cwd: string, signal: AbortSignal): Promise<StartLayer> {
    const user = userContentOf(process.env.OPENCODE_CONFIG_CONTENT);
    const read = await readUserConfig(process.env, cwd, homedir());
    const path = user.kind === 'invalid' ? undefined : this.instructions.path;
    let layer = startLayer(user, read, path);
    if (layer.built.instructions) {
      const written = await this.instructions.prepare(layer.todoOn, signal);
      if (written === undefined) layer = startLayer(user, read, undefined);
    }
    for (const each of read.unknown) {
      this.logger.warn(`OpenCode config file not read: ${each.file} (${each.reason})`);
    }
    this.logger.info(
      `Instance configuration: ${String(read.parsed)} of ${String(read.files)} OpenCode config files read; ` +
        `todo tool ${describeTodo(layer)}; ` +
        `client instructions ${layer.built.instructions ? 'on' : 'off'}`,
    );
    if (layer.built.problem) this.warnContent(layer.built);
    return layer;
  }

  /** F1: a user's `OPENCODE_CONFIG_CONTENT` the extension cannot add to; shown once per window. */
  private warnContent(built: BuiltContent): void {
    const message =
      built.problem === 'userContentInvalid'
        ? t(
            'OPENCODE_CONFIG_CONTENT in your environment is not a JSON object. OpenCode ignores it, and the extension leaves it as it is: the client instructions and the todo tool are off.',
          )
        : t(
            '"instructions" in OPENCODE_CONFIG_CONTENT of your environment is not a list: the client instructions are off.',
          );
    this.logger.warn(message);
    if (this.warnedContent) return;
    this.warnedContent = true;
    void vscode.window.showWarningMessage(message);
  }

  /**
   * After the start (SPEC-CFG-01): `GET /api/config` once, logged at debug (the number of
   * documents and `instructions`, the todo key). A result that differs from the pre-spawn read
   * (a config file changed meanwhile) is logged; the next start reads the files again.
   */
  private async checkConfig(
    instance: RunningInstance,
    cwd: string,
    config: StartLayer,
  ): Promise<void> {
    try {
      const query = new URLSearchParams({ 'location[directory]': cwd });
      const response = await fetch(`${instance.url}/api/config?${query.toString()}`, {
        headers: { authorization: instance.authorization },
        signal: AbortSignal.timeout(CONFIG_CHECK_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
      const found = effectiveConfig(await response.json(), this.instructions.path);
      this.logger.debug(
        `OpenCode configuration: ${String(found.documents)} documents, ` +
          `${String(found.instructions)} instructions, todo ${JSON.stringify(found.todo) ?? 'not set'}`,
      );
      if (config.built.instructions && !found.ours) {
        this.logger.warn(
          'OpenCode does not list the client instructions file in its configuration; the next start sets it again',
        );
      }
      if (config.expected.check && found.todo !== config.expected.value) {
        this.logger.warn(
          `OpenCode's todo setting (${JSON.stringify(found.todo) ?? 'not set'}) differs from the config files read before the start (${JSON.stringify(config.expected.value) ?? 'not set'}); the next start reads them again`,
        );
      }
    } catch (error) {
      this.logger.debug(
        `GET /api/config failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async showFailure(failure: InstanceFailure): Promise<void> {
    const actions = failureActions(failure);
    const labels = actions.map((action) => actionLabel(action, t));
    // The Notification shows the last server lines (SPEC-INST-03 AC-4); the "OpenCode" log only
    // the reason, the server lines are in "OpenCode Server" (SPEC-PLAT-04).
    this.logger.error(failureMessage(failure, t, false));
    const message = this.logger.redact(failureMessage(failure, t));
    const picked = await vscode.window.showErrorMessage(message, ...labels);
    const action = actions[labels.indexOf(picked ?? '')];
    if (action) await this.run(action, failure);
  }

  private async run(action: FixAction, failure: InstanceFailure): Promise<void> {
    switch (action) {
      case 'installGuide':
        await this.openGuide(
          failure.kind === 'tooOld' ? GUIDE_SECTIONS.setUp : GUIDE_SECTIONS.install,
        );
        return;
      case 'setPath':
        await vscode.commands.executeCommand(BUILTIN_COMMANDS.openSettings, SETTINGS.binaryPath);
        return;
      case 'retry':
      case 'restart':
        await this.retry();
        return;
      case 'showLog':
        // Start failures and crashes are explained by the server log, if there is one.
        (this.server ?? this.channel).show();
        return;
    }
  }

  /** Opens a section of the user guide in the Markdown preview (an empty section: the top). */
  async openGuide(section: string): Promise<void> {
    const guide = vscode.Uri.joinPath(this.context.extensionUri, USER_GUIDE).with({
      fragment: section,
    });
    await vscode.commands.executeCommand(BUILTIN_COMMANDS.markdownPreview, guide);
  }

  private async showUntrusted(): Promise<void> {
    const manage = manageTrustLabel(t);
    if ((await vscode.window.showInformationMessage(untrustedMessage(t), manage)) === manage) {
      await vscode.commands.executeCommand(BUILTIN_COMMANDS.manageTrust);
    }
  }

  /**
   * OS-5: OpenCode keeps logins in its database, so the login targets this instance. The terminal
   * runs the binary itself, not a shell: the password is in its environment only, not in the
   * command line or a shell history, and the terminal is not restored after a reload. A Windows
   * `.cmd` shim is not the `shellPath` (SPEC-INST-01): `cmd.exe` is, with the quoted command line
   * as one string, like the start of the instance.
   */
  private async login(): Promise<void> {
    const instance = await this.ensureInstance();
    const binary = this.manager.checkedBinary;
    if (!instance || !binary) return;
    // The provider check reads the catalog again when the terminal closes: the login is done by
    // then. OpenCode's own `credential.updated` event does the same (debounced, SPEC-CFG-09); this
    // covers an instance that does not send it.
    this.openLoginTerminal(
      instance,
      binary,
      ['auth', 'login', '--server', instance.url],
      t('OpenCode Login'),
      () => this.providers.refresh(),
      'Opened the login terminal',
    );
  }

  /**
   * "Log In to MCP Server" of the Status view (SPEC-CFG-08, owner decision Q7(a)): the same terminal
   * for `opencode mcp auth --server <url> -- <name>`. The name is one argument of the binary, never
   * part of a shell string, and `--server` makes OpenCode store the credential in this instance's
   * database like `auth login` does (the command only calls the server's API). Unlike `login`, it
   * starts nothing: with no running instance there is nothing to log in to. Neither the log nor a
   * message names a server.
   */
  mcpLogin(name: string): void {
    const instance = this.manager.instance;
    const binary = this.manager.checkedBinary;
    if (!instance || !binary) {
      void vscode.window.showInformationMessage(t('OpenCode is not running.'));
      return;
    }
    // A name the binary cannot take as an argument at all: no action, nothing to say. A name only
    // a Windows shim cannot quote gets the message of `openLoginTerminal`, without the name.
    if (!canLogInTo(name)) return;
    this.openLoginTerminal(
      instance,
      binary,
      mcpLoginArgs(name, instance.url),
      t('OpenCode MCP Login'),
      // The terminal ends when the login is done or cancelled: read the servers again.
      () => this.mcp.refresh(),
      'Opened the MCP login terminal',
      true,
    );
  }

  /**
   * Whether the login terminal can start for this server name: it can be an argument, and the
   * command line can be built for this binary (a Windows `.cmd` shim cannot take every name, see
   * `cmdQuote`). The Status view shows the action only then.
   */
  mcpLoginAccepts(name: string): boolean {
    const instance = this.manager.instance;
    const binary = this.manager.checkedBinary;
    if (!instance || !binary || !canLogInTo(name)) return false;
    try {
      terminalLaunch(binary, mcpLoginArgs(name, instance.url));
      return true;
    } catch {
      return false;
    }
  }

  private openLoginTerminal(
    instance: RunningInstance,
    binary: CheckedBinary,
    args: readonly string[],
    title: string,
    onClosed: () => void,
    logLine: string,
    generic = false,
  ): void {
    let launch: TerminalLaunch;
    try {
      launch = terminalLaunch(binary, args);
    } catch (error) {
      // The text of the error quotes the word it could not quote: for a server that is its name,
      // which neither the log nor a message carries.
      const detail = generic
        ? t('The command line cannot be quoted for the Windows shell.')
        : error instanceof Error
          ? error.message
          : String(error);
      this.logger.error(
        generic ? 'The login terminal cannot start' : `The login terminal cannot start: ${detail}`,
      );
      void vscode.window.showErrorMessage(t('The login terminal cannot start: {0}', detail));
      return;
    }
    const terminal = vscode.window.createTerminal({
      name: title,
      shellPath: launch.shellPath,
      shellArgs: launch.shellArgs,
      cwd: sessionRoot(
        vscode.workspace.workspaceFolders?.map((folder) => folder.uri),
        homedir(),
      ),
      env: { OPENCODE_PASSWORD: instance.password },
      isTransient: true,
    });
    const closed = vscode.window.onDidCloseTerminal((closing) => {
      if (closing !== terminal) return;
      closed.dispose();
      // One listener per terminal: it goes when its terminal has closed.
      const index = this.disposables.indexOf(closed);
      if (index >= 0) this.disposables.splice(index, 1);
      onClosed();
    });
    this.disposables.push(closed);
    terminal.show();
    this.logger.info(logLine);
  }
}
