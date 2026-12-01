// The VS Code side of the instance manager: settings, storage, Workspace Trust, log channels,
// Notifications with their fix actions, and the guided login (OS-5). The logic lives in the
// modules next to this one; this file only connects them to the VS Code API.
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { BUILTIN_COMMANDS, COMMANDS, SETTINGS, STATE, USER_GUIDE } from '../ids';
import { Logger, serverLineLevel } from '../log/logger';
import { type CheckedBinary, type CheckOutcome, checkBinary } from './binary';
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
import { firstWarning } from './warnings';
import { databasePath, opencodeLogLevel, sessionRoot } from './workspace';

const t = vscode.l10n.t;

/** Sections of the user guide the fix actions open. */
const GUIDE_SECTIONS = { install: 'install', setUp: 'set-up-opencode' } as const;

export class InstanceHost implements vscode.Disposable {
  readonly logger: Logger;
  readonly manager: InstanceManager;
  private readonly channel: vscode.LogOutputChannel;
  private server: vscode.LogOutputChannel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.channel = vscode.window.createOutputChannel('OpenCode', { log: true });
    this.logger = new Logger(this.channel);
    this.manager = new InstanceManager({
      isTrusted: () => vscode.workspace.isTrusted,
      check: () => this.check(),
      spawn: (binary) => this.spawn(binary),
      log: this.logger,
    });
    this.disposables.push(
      this.channel,
      this.manager.onDidChangeState(({ state, failure }) => {
        this.logger.info(`Instance state: ${state}`);
        if (failure) void this.showFailure(failure);
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.manager.trustGranted()),
      vscode.commands.registerCommand(COMMANDS.showLog, () => this.channel.show()),
      vscode.commands.registerCommand(COMMANDS.showServerLog, () => this.serverChannel().show()),
      vscode.commands.registerCommand(COMMANDS.retry, () => this.retry()),
      vscode.commands.registerCommand(COMMANDS.login, () => this.login()),
    );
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

  /** "Retry" and "Restart" (SPEC-INST-06); in an untrusted workspace the SPEC-INST-10 notice. */
  async retry(): Promise<RunningInstance | undefined> {
    const instance = await this.manager.retry();
    if (this.manager.state === 'untrusted') void this.showUntrusted();
    return instance;
  }

  async dispose(): Promise<void> {
    await this.manager.dispose();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.server?.dispose();
  }

  /** "OpenCode Server" exists only once the extension uses its own instance (SPEC-INST-13). */
  private serverChannel(): vscode.LogOutputChannel {
    this.server ??= vscode.window.createOutputChannel('OpenCode Server', { log: true });
    return this.server;
  }

  private async check(): Promise<CheckOutcome> {
    const configured = vscode.workspace.getConfiguration().get<string>(SETTINGS.binaryPath, '');
    const outcome = await checkBinary({ configured, envPath: process.env.PATH, env: process.env });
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

  private async spawn(binary: CheckedBinary): Promise<RunningInstance> {
    const cwd = sessionRoot(
      vscode.workspace.workspaceFolders?.map((folder) => folder.uri),
      homedir(),
    );
    const db = databasePath(this.context.storageUri?.fsPath, this.context.globalStorageUri.fsPath);
    mkdirSync(dirname(db), { recursive: true });
    const password = newPassword();
    const forget = this.logger.addSecret(password);
    const server = this.serverChannel();
    this.logger.info(`Starting OpenCode in ${cwd}, database ${db}`);
    try {
      const instance = await spawnInstance({
        binary,
        cwd,
        db,
        env: process.env,
        password,
        logLevel: opencodeLogLevel(this.channel.logLevel),
        onLine: (line) => server[serverLineLevel(line)](this.logger.redact(line)),
      });
      void instance.exited.then(forget);
      return instance;
    } catch (error) {
      forget();
      throw error;
    }
  }

  private async showFailure(failure: InstanceFailure): Promise<void> {
    const actions = failureActions(failure);
    const labels = actions.map((action) => actionLabel(action, t));
    const message = this.logger.redact(failureMessage(failure, t));
    this.logger.error(message);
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
        (failure.kind === 'crashed' ? this.serverChannel() : this.channel).show();
        return;
    }
  }

  private async openGuide(section: string): Promise<void> {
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
   * command line or a shell history, and the terminal is not restored after a reload.
   */
  private async login(): Promise<void> {
    const instance = await this.ensureInstance();
    const binary = this.manager.checkedBinary;
    if (!instance || !binary) return;
    const terminal = vscode.window.createTerminal({
      name: t('OpenCode Login'),
      shellPath: binary.path,
      shellArgs: ['auth', 'login', '--server', instance.url],
      cwd: sessionRoot(
        vscode.workspace.workspaceFolders?.map((folder) => folder.uri),
        homedir(),
      ),
      env: { OPENCODE_PASSWORD: instance.password },
      isTransient: true,
    });
    terminal.show();
    this.logger.info('Opened the login terminal');
  }
}
