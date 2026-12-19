import { realpath } from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { ChatActionRunner } from './chat/actions';
import {
  addMentioned,
  prepareSend,
  recheckContext,
  registerContextCommands,
} from './chat/contextCommands';
import { workspacePersistence } from './chat/contextGrants';
import { ChatEditors } from './chat/editors';
import { MentionService } from './chat/mentionHost';
import { ModelAgentCommands } from './chat/pickerCommands';
import { slashCommandSetup } from './chat/slashCommands';
import { createProtocolLog, registerDevCommands } from './dev/commands';
import { COMMANDS, GUIDE_SECTIONS, SETTINGS, WORKSPACE_STATE } from './ids';
import { InstanceHost } from './instance/host';
import { registerCombinedView } from './instructions/combinedView';
import { registerInstructionCommands, vscodeSettings } from './instructions/commands';
import type { Logger } from './log/logger';
import { registerApprovalsCommand } from './permissions/approvalsCommand';
import { PermissionBroker } from './permissions/broker';
import { CallLoader } from './permissions/calls';
import { FormBroker } from './permissions/forms';
import { SessionGrants } from './permissions/grants';
import { ApprovalModes, MetadataWriter, reviewDefault } from './permissions/modes';
import { PerChangeRules, type RulesFailure } from './permissions/perChange';
import { PerChangeReview } from './review/perChangeReview';
import { ReviewModes } from './permissions/reviewModes';
import { SavedEdits } from './permissions/savedEdits';
import { UnattendedResponder } from './permissions/unattended';
import { Notifier } from './notify/notifier';
import { signalLabel } from './notify/signals';
import { plural } from './plural';
import type { PermissionRequest } from './store/model';
import { BEFORE_SCHEME, BeforeDocuments, DiffOpener } from './review/documents';
import { ReviewActions } from './review/discard';
import { discardFiles, discardUi } from './review/discardHost';
import { maxTextBytes, ReviewManager } from './review/manager';
import { RevertPlanner } from './review/revert';
import { workspaceFiles } from './review/files';
import { AFTER_SCHEME, HeldDiffs } from './review/heldDiffs';
import { HeldFiles, MAX_TRACKED_FILES, placeHeld, type HeldFolder } from './review/heldFiles';
import { RevertActions } from './review/revertCommands';
import { RevertGate } from './review/revertGate';
import { SaveRecorder } from './review/saves';
import { OpenEditorGuard } from './review/openEditors';
import { vscodeOpenEditorsHost, watchWorkspaceFiles } from './review/openEditorsHost';
import { ReviewStates } from './review/states';
import { historyDeps, TaskResults } from './review/summary';
import {
  registerSessionCommands,
  type SessionCommandDeps,
  sessionCreator,
} from './sessions/commands';
import { SessionManager } from './sessions/manage';
import { registerManageCommands } from './sessions/manageCommands';
import { perChangeDefault } from './sessions/perChangeDefault';
import type { StatusRow } from './status/rows';
import { pickEntries, WaitClock } from './ui/sessionOverview';
import { SessionsView } from './ui/sessionsView';
import { StatusView } from './ui/statusView';
import { Throttle } from './ui/throttle';
import { buildCommit, extensionVersionLabel, serverVersion, versionMessage } from './version';

const t = vscode.l10n.t;

/** More session trees than this whose review rules failed at once become one warning. */
const MAX_RULE_NOTICES = 3;

let host: InstanceHost | undefined;

/**
 * Registers the contributions only: no I/O, no binary check, no process (SPEC-INST-02). The
 * instance starts on first use.
 */
export function activate(context: vscode.ExtensionContext): void {
  const { version } = context.extension.packageJSON as { version: string };
  const commit = buildCommit(context.extension.packageJSON);
  host = new InstanceHost(context);
  host.logger.info(
    `OpenCode extension ${extensionVersionLabel(version, commit, __DEV__)} activated; the server starts on first use`,
  );
  const sessions = new SessionsView({
    store: host.store,
    connection: host.connection,
    manager: host.manager,
    providers: host.providers,
    rootFolder: () => host?.rootFolder() ?? '',
    start: () => host?.startForView(),
  });
  // The Status view (SPEC-CFG-08): MCP servers and providers, read-only; its readers read only
  // while the view is shown.
  const status = new StatusView({
    mcp: host.mcp,
    providers: host.providerList,
    connection: host.connection,
    manager: host.manager,
    start: () => host?.startForView(),
    login: (name) => host?.mcpLogin(name),
    acceptsLogin: (name) => host?.mcpLoginAccepts(name) ?? false,
    log: host.logger,
  });
  const instance = host;
  // A send and a revert call of one session never overlap (SPEC-CHG-07, #354); the store's revert
  // events end the hold of a revert call whose outcome is not known.
  const revertGate = new RevertGate({ store: instance.store, log: instance.logger });
  context.subscriptions.push({ dispose: () => revertGate.dispose() });
  // Send, Stop and Retry (SPEC-CHAT-05, -07, -16); the text of a message is never logged.
  const actions = new ChatActionRunner({
    store: instance.store,
    client: () =>
      instance.connection.status.state === 'connected' ? instance.connection.client : undefined,
    log: instance.logger,
    t: vscode.l10n.t,
    language: vscode.env.language,
    // The chips of a message, checked again before it is sent (SPEC-CHAT-09, #168).
    context: prepareSend,
    // Edit of a queued message checks its files and subagents again before it removes it (#194).
    restore: (items) => recheckContext(items),
    // A send waits for a revert call of its session that still runs, and holds off a new one
    // until OpenCode has answered it (SPEC-CHG-07, #354).
    revertGate,
  });
  const connectedClient = () =>
    instance.connection.status.state === 'connected' ? instance.connection.client : undefined;
  // Every write of the extension to a session's metadata (the approval modes): read, modify, write
  // of the whole object, one write per session at a time (SPEC-CHG-11).
  const metadataWriter = new MetadataWriter(connectedClient);
  // What the agent changed per session and turn (SPEC-CHG-01, -02; F5), from OpenCode's turn
  // diffs, with the review states in each session's metadata (decision 5 of #16); logs name
  // session IDs and counts, never a path or a patch. #352: task records not known to be written
  // are kept in the workspace state, tried again, and replayed after a reload.
  const reviewStates = new ReviewStates(metadataWriter, {
    persist: {
      load: () => context.workspaceState.get(WORKSPACE_STATE.reviewRecords),
      save: (value) => context.workspaceState.update(WORKSPACE_STATE.reviewRecords, value),
    },
    log: instance.logger,
  });
  // #352: once connected (again), the owed records go at once.
  if (instance.connection.status.state === 'connected') reviewStates.retryNow();
  context.subscriptions.push(
    instance.connection.onDidChangeState((status) => {
      if (status.state === 'connected') reviewStates.retryNow();
    }),
  );
  const review = new ReviewManager({
    store: instance.store,
    client: connectedClient,
    log: instance.logger,
    maxTextBytes: () =>
      maxTextBytes(vscode.workspace.getConfiguration().get<unknown>(SETTINGS.diffMaxTextSizeKB)),
    states: reviewStates,
  });
  // Revert to before a message, Undo revert, `/undo` and `/redo` (SPEC-CHG-07): the pre-checks
  // compare the files of the turns at stake with the turn diffs (FR-CHG-19); logs name session IDs
  // and counts, never a path.
  const revertFiles = workspaceFiles();
  // The files the user saves while a turn runs: a step's snapshot takes them in as the agent's
  // (C1b), so the pre-check names them from this record.
  const saves = new SaveRecorder({
    store: instance.store,
    root: (directory) => revertFiles.root(directory),
    inWorkspace: (path) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path)) !== undefined,
    log: instance.logger,
  });
  const onSave = (uri: vscode.Uri) => {
    if (uri.scheme === 'file') void saves.saved(uri.fsPath);
  };
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => onSave(document.uri)),
    vscode.workspace.onDidSaveNotebookDocument((notebook) => onSave(notebook.uri)),
  );
  // Open diff and Open all (SPEC-CHG-04): the "before" side of a change is a document of
  // `opencode-before:`, served from OpenCode's patches of a change the review manager lists; the
  // file side only in a workspace folder (files.ts). Logs name session IDs and counts.
  const beforeDocuments = new BeforeDocuments(review);
  context.subscriptions.push(
    beforeDocuments,
    vscode.workspace.registerTextDocumentContentProvider(BEFORE_SCHEME, beforeDocuments),
  );
  const diffs = new DiffOpener({
    source: review,
    directory: (sessionID) => instance.store.session(sessionID)?.directory,
    files: revertFiles,
    log: instance.logger,
  });
  // Accept and Discard per file (SPEC-CHG-05, #233): the state in the session's metadata; Discard
  // takes the agent's change back out of the file (from OpenCode's whole-file patch, only for a
  // change the review manager lists, only while the session is idle) and tells the agent. Logs
  // name session IDs and counts, never a path.
  const reviewActions = new ReviewActions({
    source: review,
    store: instance.store,
    client: connectedClient,
    files: discardFiles(revertFiles),
    ui: discardUi,
    log: instance.logger,
    t: vscode.l10n.t,
    language: vscode.env.language,
  });
  const revert = new RevertActions(
    new RevertPlanner({
      store: instance.store,
      client: connectedClient,
      files: revertFiles,
      log: instance.logger,
      maxTextSizeKB: () => {
        const kb = vscode.workspace.getConfiguration().get<unknown>(SETTINGS.diffMaxTextSizeKB);
        return typeof kb === 'number' ? kb : undefined;
      },
      gate: revertGate,
    }),
    instance.logger,
  );
  // Files the agent changes while they have unsaved changes in an editor (SPEC-CHG-08): a warning
  // with Compare, Keep my version and Use agent's version; logs name counts, never a path.
  const editorsHost = vscodeOpenEditorsHost();
  const openEditors = new OpenEditorGuard({
    store: instance.store,
    client: connectedClient,
    rootFolder: () => instance.rootFolder(),
    host: editorsHost,
    log: instance.logger,
    t,
    language: vscode.env.language,
  });
  // Rename and Delete (SPEC-SES-02); a title is never logged.
  const sessionManager = new SessionManager({
    store: instance.store,
    client: connectedClient,
    stop: (sessionID) => actions.cancel(sessionID),
    log: instance.logger,
    t,
  });
  const { workspaceState } = context;
  // The edit requests held for review in "per change" (SPEC-PERM-06, #357): grants, unattended mode
  // and the broker's automatic replies never answer them.
  const perChange: { rules?: PerChangeRules; modes?: ReviewModes; review?: PerChangeReview } = {};
  const held = (request: PermissionRequest) => perChange.rules?.held(request) === true;
  // #359: a held edit makes its session wait for review, not for permission (SPEC-CHG-06, F10).
  instance.store.held = held;
  /** Held files are read again this long after the last save, edit or file event (#358). */
  const HELD_REFRESH_MS = 300;
  // The files of held edits (review mode "per change", #358): the hold note and the data-loss guard
  // of the review cards; only files in a workspace folder are read. Logs name request IDs and counts.
  const readHeld = (file: string) =>
    revertFiles.read(nodePath.dirname(file), nodePath.basename(file));
  // OpenCode names files by the real path of its folder; a workspace folder opened through a link
  // names them under the link. A held file under a linked folder's real path is named under the
  // folder, so events match it and it is read as a workspace file (the read checks real paths).
  let linkedFolders: HeldFolder[] = [];
  const learnFolders = async () => {
    const named = (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => nodePath.resolve(folder.uri.fsPath));
    const found = await Promise.all(
      named.map(async (one) => {
        try {
          return { named: one, real: await realpath(one) };
        } catch {
          return undefined;
        }
      }),
    );
    linkedFolders = found.filter(
      (one): one is HeldFolder =>
        one !== undefined && nodePath.relative(one.real, one.named) !== '',
    );
  };
  void learnFolders();
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => void learnFolders()),
  );
  const placeFile = (file: string): string => placeHeld(linkedFolders, file);
  const heldFiles = new HeldFiles({
    store: instance.store,
    held,
    read: readHeld,
    place: placeFile,
    log: instance.logger,
  });
  // Read again on a save, an unsaved state that changes, or a file that changes on disk: only the
  // tracked files an event names, gathered for `HELD_REFRESH_MS` after the first, one refresh at a
  // time (`HeldFiles.refresh`). The file watcher and the rule-check poll run only while a held
  // edit is pending.
  let heldTimer: ReturnType<typeof setTimeout> | undefined;
  const heldTouched = new Set<string>();
  const heldChanged = (uri: vscode.Uri) => {
    if (uri.scheme !== 'file' || !heldFiles.watches(uri.fsPath)) return;
    // At once, not with the refresh: whether it came before a first read finished is what counts.
    heldFiles.notice(uri.fsPath);
    heldTouched.add(uri.fsPath);
    if (heldTimer !== undefined) return;
    heldTimer = setTimeout(() => {
      heldTimer = undefined;
      const files = [...heldTouched];
      heldTouched.clear();
      void heldFiles.refresh(files);
    }, HELD_REFRESH_MS);
  };
  // The rule check of a held edit (#357, M3) passes or fails without a change of the store: while
  // one runs, its card is looked at again each `HELD_REFRESH_MS`, and the review cards refresh once
  // it passed or its state changed (checking, failing).
  const checksPassed = new vscode.EventEmitter<void>();
  let checking = new Map<string, boolean>();
  const checkTick = () => {
    const now = new Map<string, boolean>();
    for (const request of instance.store.permissions()) {
      if (held(request) && perChange.rules?.allowable(request) === false) {
        now.set(request.id, perChange.rules.checkFailing(request));
      }
    }
    const changed =
      [...checking].some(([id, failing]) => now.get(id) !== failing) ||
      [...now.keys()].some((id) => !checking.has(id));
    checking = now;
    if (changed) checksPassed.fire();
  };
  let heldWatch: { dispose(): void } | undefined;
  const watchHeld = () => {
    const pending = instance.store.permissions().some((request) => held(request));
    if (pending && heldWatch === undefined) {
      const watcher = vscode.workspace.createFileSystemWatcher('**/*');
      const timer = setInterval(checkTick, HELD_REFRESH_MS);
      const parts = [
        watcher,
        watcher.onDidChange(heldChanged),
        watcher.onDidCreate(heldChanged),
        watcher.onDidDelete(heldChanged),
        vscode.workspace.onDidChangeTextDocument((event) => heldChanged(event.document.uri)),
        vscode.workspace.onDidSaveTextDocument((document) => heldChanged(document.uri)),
        vscode.workspace.onDidCloseTextDocument((document) => heldChanged(document.uri)),
      ];
      heldWatch = {
        dispose: () => {
          clearInterval(timer);
          for (const part of parts) part.dispose();
        },
      };
    } else if (!pending && heldWatch !== undefined) {
      heldWatch.dispose();
      heldWatch = undefined;
      checking = new Map();
    }
  };
  context.subscriptions.push(heldFiles, checksPassed, instance.store.onDidChange(watchHeld), {
    dispose: () => {
      clearTimeout(heldTimer);
      heldWatch?.dispose();
    },
  });
  // "Allow for this session" (SPEC-PERM-02, #86): only the grants this VS Code made count, kept in
  // the workspace state; logs name IDs and counts only.
  const grants = new SessionGrants({
    store: instance.store,
    log: instance.logger,
    held,
    persist: {
      load: () => workspaceState.get(WORKSPACE_STATE.sessionGrants),
      save: (all) => {
        void workspaceState.update(WORKSPACE_STATE.sessionGrants, all);
      },
    },
  });
  // Loads the tool call of a pending shell request whose chat editor is not open (a subagent's),
  // so its card shows the whole command (SPEC-PERM-02, #145); never logs a command.
  const calls = new CallLoader({
    store: instance.store,
    client: connectedClient,
    log: instance.logger,
    grants,
  });
  // Answers permission requests from the chat editors (SPEC-PERM-02, -08); never logs a target or
  // feedback text.
  const permissions = new PermissionBroker({
    store: instance.store,
    client: connectedClient,
    log: instance.logger,
    t: vscode.l10n.t,
    language: vscode.env.language,
    grants,
    held,
    // #358: the data-loss guard reads the held files again right before Accept sends `once`.
    guard: (request) => heldFiles.check(request),
    allowable: (request) => perChange.rules?.allowable(request) !== false,
    checkFailing: (request) => perChange.rules?.checkFailing(request) === true,
    // #359: the held edits accepted on their cards, for the review states of the task result.
    acceptedEdits: {
      accepted: (request) => perChange.review?.accepted(request),
      forget: (request) => perChange.review?.forget(request),
    },
  });
  // The diffs of held edits (#358): the diff box from the pending request, and Open diff against the
  // proposed content (`opencode-after:`), built from the stored request and the workspace file.
  const heldDiffs = new HeldDiffs({
    store: instance.store,
    pendingIn: (rootID, requestID) => permissions.pendingIn(rootID, requestID),
    held,
    read: readHeld,
    risky: (requestID, index) => {
      const state = heldFiles.state(requestID);
      return (
        state === undefined ||
        index >= MAX_TRACKED_FILES ||
        state.changed.includes(index) ||
        state.unknown.includes(index) ||
        state.lossy.includes(index)
      );
    },
    // Decided on the text Open diff just read, not only on what the guard last knew.
    vouch: (requestID, index, now) => heldFiles.vouch(requestID, index, now),
    place: placeFile,
    log: instance.logger,
  });
  context.subscriptions.push(
    heldDiffs,
    vscode.workspace.registerTextDocumentContentProvider(AFTER_SCHEME, heldDiffs),
    heldFiles.onDidChange(() => heldDiffs.refresh()),
  );
  // Answers and dismisses forms and questions from the chat editors (SPEC-PERM-05); never logs an
  // answer or a reason.
  const forms = new FormBroker({
    store: instance.store,
    client: () =>
      instance.connection.status.state === 'connected' ? instance.connection.client : undefined,
    log: instance.logger,
    t: vscode.l10n.t,
  });
  // The dev build only (SPEC-DIST-06): the protocol log sees every chat editor message. The release
  // bundle drops it with the dev commands below.
  const protocolLog = __DEV__ ? createProtocolLog(host.logger) : undefined;
  // The approval mode of each session, kept in its metadata (SPEC-PERM-04, SPEC-CHG-11), and the
  // automatic `once` replies of unattended sessions and session grants; logs name the tool and the
  // request ID only.
  const approval = new ApprovalModes({
    store: instance.store,
    writer: metadataWriter,
    log: instance.logger,
    held,
    // A switch back that OpenCode does not have yet stays "as configured" after a reload too.
    persist: {
      load: () => {
        const ids: unknown = workspaceState.get(WORKSPACE_STATE.narrowedSessions);
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
      },
      save: (ids) =>
        workspaceState.update(
          WORKSPACE_STATE.narrowedSessions,
          ids.length > 0 ? [...ids] : undefined,
        ),
    },
    // Unattended counts only for the sessions the user made so in this workspace, with the time.
    optIns: {
      load: () => {
        const optIns: unknown = workspaceState.get(WORKSPACE_STATE.optedInSessions);
        if (!optIns || typeof optIns !== 'object' || Array.isArray(optIns)) return {};
        return Object.fromEntries(
          Object.entries(optIns).filter(
            (entry): entry is [string, number] => typeof entry[1] === 'number',
          ),
        );
      },
      save: (optIns) => {
        void workspaceState.update(
          WORKSPACE_STATE.optedInSessions,
          Object.keys(optIns).length > 0 ? { ...optIns } : undefined,
        );
      },
    },
  });
  const unattended = new UnattendedResponder({
    store: instance.store,
    modes: approval,
    broker: permissions,
    grants,
    held,
    // SPEC-INST-08: nothing is approved while the server stops.
    paused: () => instance.manager.isStopping,
  });
  // The session rules of review mode "per change" and its held edits (SPEC-PERM-06, #357): written
  // with a marker through the metadata writer, checked against each agent's rules; logs name IDs
  // and counts, never a path or a rule.
  const rules: PerChangeRules = new PerChangeRules({
    store: instance.store,
    client: connectedClient,
    writer: metadataWriter,
    broker: permissions,
    // The review modes come below, through the box (n2): asked only once events arrive.
    holds: (sessionID): boolean => perChange.modes?.perChange(sessionID) === true,
    wanted: (sessionID) => perChange.modes?.wantedMode(sessionID),
    rootFolder: () => instance.rootFolder(),
    log: instance.logger,
  });
  perChange.rules = rules;
  // The review mode of each session, kept in its metadata beside the approval mode (SPEC-CHG-11,
  // FR-CHG-12); new sessions start with `opencode.reviewMode.default` (FR-CHG-17.1). Logs name
  // session IDs and modes only.
  const readReviewDefault = () =>
    reviewDefault(vscode.workspace.getConfiguration().get<unknown>(SETTINGS.reviewModeDefault));
  const reviewModes: ReviewModes = new ReviewModes({
    store: instance.store,
    writer: metadataWriter,
    log: instance.logger,
    defaultMode: readReviewDefault,
    rules,
  });
  perChange.modes = reviewModes;
  // The saved approvals that let edits past "per change" (SPEC-PERM-06, #360): read per project of
  // the sessions in the mode, for the warning of their chat editors; logs name IDs and counts.
  const savedEdits = new SavedEdits({
    store: instance.store,
    client: connectedClient,
    perChange: (sessionID) => reviewModes.mode(sessionID) === 'perChange',
    log: instance.logger,
  });
  // Sessions in "per change" whose rules this window could not write, and rules left after a
  // switch away (F6): one warning per session tree, Retry for the first; more trees, one warning.
  const tellRules = (sessionIDs: readonly string[], reason: RulesFailure) => {
    const { store } = instance;
    const rootOf = (id: string) => store.ancestry(id).at(-1) ?? id;
    const roots = [...new Set(sessionIDs.map(rootOf))];
    const retry = t('Retry');
    // Rules another client changed are left as they are: nothing to retry.
    const offer = (message: string, ids: readonly string[]) => {
      if (reason === 'changed') {
        void vscode.window.showWarningMessage(message);
        return;
      }
      void Promise.resolve(vscode.window.showWarningMessage(message, retry)).then((answer) => {
        if (answer === retry) rules.retry(ids);
      });
    };
    if (roots.length > MAX_RULE_NOTICES) {
      // Not set: the edits are not held. Changed, not removed, contested: they still ask (n4).
      const forms =
        reason === 'unset'
          ? {
              one: t(
                'Edits of {0} session are not held as they should be: its review rules could not be set or were changed elsewhere.',
                roots.length,
              ),
              other: t(
                'Edits of {0} sessions are not held as they should be: their review rules could not be set or were changed elsewhere.',
                roots.length,
              ),
            }
          : {
              one: t(
                'The review rules of {0} session are not as this window wrote them: its edits still ask for approval.',
                roots.length,
              ),
              other: t(
                'The review rules of {0} sessions are not as this window wrote them: their edits still ask for approval.',
                roots.length,
              ),
            };
      offer(plural(roots.length, forms, vscode.env.language), sessionIDs);
      return;
    }
    for (const rootID of roots) {
      const label = signalLabel(store, { kind: 'review', sessionID: rootID, rootID }, t);
      const ids = sessionIDs.filter((id) => rootOf(id) === rootID);
      const message =
        reason === 'changed'
          ? t(
              'The review rules of "{0}" were changed outside this window, so they were left in place: its edits still ask for approval.',
              label,
            )
          : reason === 'left'
            ? t(
                'The review rules of "{0}" could not be removed: its edits still ask for approval.',
                label,
              )
            : reason === 'contested'
              ? t(
                  'Another window keeps writing other review rules for "{0}", so this window stopped writing them: its edits are still held.',
                  label,
                )
              : t('Edits of "{0}" are not held: the review rules could not be set.', label);
      offer(message, ids);
    }
  };
  // The task result at each task end and the wait for review (SPEC-CHG-06, -10; #235): records in
  // the session's metadata beside the review states, the flag rebuilt from them; logs name session
  // IDs and counts, never a path.
  const taskResults = new TaskResults({
    store: instance.store,
    review,
    states: reviewStates,
    mode: (sessionID) => reviewModes.mode(sessionID),
    actions: reviewActions,
    confirm: (message, detail, action) => discardUi.confirm(message, detail, action),
    // The row Accept of a file that changed again after its task (#286): closing it is Cancel.
    choose: (message, detail, choices) =>
      Promise.resolve(
        vscode.window.showWarningMessage(message, { modal: true, detail }, ...choices),
      ),
    treeBusy: (sessionID) => instance.store.treeBusy(sessionID),
    // #339: while a check of a staged revert holds changes, a write by any tool to a file of the
    // workspace folders (where VS Code watches anyway) is heard, also of a file no editor has open.
    watchFiles: watchWorkspaceFiles,
    // #341: the backstop of a task end that may have missed a subagent reads the calls of the tree
    // from OpenCode where the store does not hold them, and looks at a child past the session list.
    ...historyDeps(connectedClient),
    info: (message) => void discardUi.info(message),
    log: instance.logger,
    t: vscode.l10n.t,
    language: vscode.env.language,
  });
  review.tasks = taskResults;
  reviewStates.finish = (sessionID, metadata) => taskResults.finish(sessionID, metadata);
  // Review mode "per change" in the review states (SPEC-CHG-06, -09, -10; #359): a held edit
  // accepted on its card counts as reviewed once its turn ended, if nothing else wrote the file
  // (decision 1 of #18); the marks of the rows. Kept in the workspace state until written; logs
  // name session, request and call IDs and counts, never a path.
  const perChangeReview = new PerChangeReview({
    store: instance.store,
    client: connectedClient,
    states: review,
    perChange: (sessionID) =>
      instance.store.ancestry(sessionID).some((id) => reviewModes.perChange(id)),
    persist: {
      load: () => workspaceState.get(WORKSPACE_STATE.perChangeReview),
      save: (value) => workspaceState.update(WORKSPACE_STATE.perChangeReview, value),
    },
    log: instance.logger,
  });
  perChange.review = perChangeReview;
  review.perChange = perChangeReview;
  taskResults.perChange = perChangeReview;
  // #332: a saved file of a staged revert's task result is checked again (`filesystem.changed`
  // comes through the store).
  const onResultSave = (uri: vscode.Uri) => {
    if (uri.scheme === 'file') taskResults.fileChanged(uri.fsPath);
  };
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => onResultSave(document.uri)),
    vscode.workspace.onDidSaveNotebookDocument((notebook) => onResultSave(notebook.uri)),
  );
  // The slash commands of the chat editors and the reset of their answers (SPEC-CHAT-08, #170).
  const slash = slashCommandSetup({
    catalog: instance.commands,
    state: workspaceState,
    rootFolder: () => instance.rootFolder(),
  });
  // The @-mentions of the input box (SPEC-CHAT-09, #169): the index of the workspace's files, the
  // finder of OpenCode past its cap and the subagents of the catalog; logs name counts only.
  const mentions = new MentionService({
    client: connectedClient,
    directory: () => instance.rootFolder(),
    subagents: () => instance.pickers.state.subagents ?? [],
    log: instance.logger,
  });
  // Registers the session opener and the serializer of restored chat editors (SPEC-CHAT-01).
  const chats: ChatEditors = new ChatEditors({
    extensionUri: context.extensionUri,
    store: host.store,
    connection: host.connection,
    logger: host.logger,
    openers: host.openers,
    start: () => host?.startForView(),
    actions,
    providers: host.providers,
    permissions,
    forms,
    // The review cards of held edits (#358): which requests are held, the guard's state, the diffs.
    held: {
      held,
      files: (requestID) => heldFiles.state(requestID),
      directory: (sessionID) => instance.store.session(sessionID)?.directory,
      allowable: (request) => perChange.rules?.allowable(request) !== false,
      checkFailing: (request) => perChange.rules?.checkFailing(request) === true,
      onDidChange: (listener) => {
        const files = heldFiles.onDidChange(listener);
        const checks = checksPassed.event(listener);
        return {
          dispose: () => {
            files.dispose();
            checks.dispose();
          },
        };
      },
      diff: (rootID, requestID, index) => heldDiffs.diff(rootID, requestID, index),
      openDiff: (rootID, requestID, index) => heldDiffs.openDiff(rootID, requestID, index),
    },
    approval,
    reviewMode: reviewModes,
    savedEdits,
    pickers: instance.pickers,
    grants,
    tap: protocolLog,
    contextGrants: workspacePersistence(workspaceState, WORKSPACE_STATE.contextGrants, host.logger),
    // `/new` takes the chips along (SPEC-CHAT-09, #206): each is checked again like an add.
    recheckContext: (items) => recheckContext(items),
    // The slash commands (SPEC-CHAT-08): OpenCode's commands, each asked for before it runs (#170)
    // and the answer kept per command and template as a digest; with the reset command.
    commands: slash.commands,
    // `/rename <title>` (SPEC-CHAT-08, #222): the manager of the Rename command, without its input box.
    rename: async (sessionID, title) => {
      const outcome = await sessionManager.rename(sessionID, title);
      if (outcome.ok) instance.logger.info('Renamed a session');
      return outcome;
    },
    revert,
    mentions: {
      search: (query, signal) => mentions.search(query, signal),
      // A picked file or folder goes through the checks of `@` again (#242), then those of the `+`,
      // into this chat editor.
      add: (sessionID, candidate) =>
        addMentioned(
          { chats, newSession, logger: instance.logger },
          sessionID,
          candidate,
          (picked) => mentions.stillOffered(picked),
        ),
    },
    // The changed files under each answer and their diffs (SPEC-CHG-02, -03; #228).
    review,
    // Open diff and Open all (SPEC-CHG-04, #232).
    diffs,
    // Accept and Discard per file (SPEC-CHG-05, #233).
    reviewActions,
    // The task result and Accept all, Discard all (SPEC-CHG-10, #235).
    tasks: taskResults,
  });
  // The model and agent of a session: the model picker, the agent key and the agent switch
  // (SPEC-CFG-07); logs name session IDs only.
  const pickerCommands = new ModelAgentCommands({
    store: instance.store,
    catalog: instance.pickers,
    client: connectedClient,
    chats,
    log: instance.logger,
    language: () => vscode.env.language,
  });
  // Since when a session waits, for the Quick Pick's order (SPEC-SES-04): updated when a wait can start or end.
  const waits = new WaitClock();
  const watchWaits = () => waits.update(instance.store.waitingSessions(), Date.now());
  watchWaits();
  // Reading who waits walks every session: at most every 250 ms (SPEC-API-10); the Quick Pick reads it fresh.
  const waitsThrottle = new Throttle(watchWaits);
  const notifier = new Notifier({
    store: instance.store,
    rootFolder: () => instance.rootFolder(),
    chats,
    openers: instance.openers,
    logger: instance.logger,
    refused: unattended,
    // A task end makes its task result, and only a flag it set is news (#235).
    // #348: with when this window saw the task begin (both `Date.now()`), for the backstop.
    taskEnded: (rootID, taskStart, seenStart) => taskResults.ended(rootID, taskStart, seenStart),
    reviewNews: (sessionID) => taskResults.reviewNews(sessionID),
    held: (requestID) => {
      const request = instance.store.permission(requestID);
      return request !== undefined && held(request);
    },
  });
  const sessionDeps: SessionCommandDeps = {
    connection: host.connection,
    openers: host.openers,
    logger: host.logger,
    rootFolder: () => host?.rootFolder() ?? '',
    ensureInstance: () => host?.ensureInstance() ?? Promise.resolve(undefined),
    rows: () => sessions.rows,
    reveal: (sessionID) => sessions.reveal(sessionID),
    selectedSessionID: () => sessions.selectedID,
    onDidChangeSelection: (listener) => sessions.onDidChangeSelection(listener),
    pickEntries: () => {
      waitsThrottle.flush();
      return pickEntries(instance.store, {
        root: instance.rootFolder(),
        now: Date.now(),
        language: vscode.env.language,
        t,
        waits,
      });
    },
    openGuide: (section) => host?.openGuide(section) ?? Promise.resolve(),
    reviewDefault: readReviewDefault,
    // #360: a new session of a default "per change" gets the mode with its rules once the store
    // knows it (the switch needs its record); it is told if that failed (then "Per task" shows).
    enterPerChange: perChangeDefault({
      store: instance.store,
      set: (sessionID) => reviewModes.set(sessionID, 'perChange'),
      warn: (message) => void vscode.window.showWarningMessage(message),
      log: instance.logger,
      t,
    }),
  };
  // One session at a time: a second New Session or Send to OpenCode joins the first (SPEC-SES-02).
  const newSession = sessionCreator(sessionDeps);
  context.subscriptions.push(
    sessions,
    status,
    vscode.commands.registerCommand(COMMANDS.statusRefresh, () => status.refresh()),
    vscode.commands.registerCommand(COMMANDS.statusMcpLogin, (row?: StatusRow) =>
      status.logIn(row),
    ),
    vscode.commands.registerCommand(COMMANDS.statusGuide, () =>
      instance.openGuide(GUIDE_SECTIONS.status),
    ),
    mentions,
    chats,
    slash.disposable,
    notifier,
    waitsThrottle,
    instance.store.onDidChange((change) => {
      const waiting = ['status', 'permissions', 'forms', 'flags', 'sessions'] as const;
      if (change.reset || waiting.some((kind) => change.kinds.has(kind))) waitsThrottle.trigger();
    }),
    // The Status Bar counts the open chat editors (SPEC-SES-03).
    chats.onDidChangeOpenSessions(() => instance.statusBar.refresh()),
    // A chat editor that opens or closes, or a shell grant: other sessions are loaded (#145).
    chats.onDidChangeOpenSessions(() => calls.scan()),
    grants.onDidChange(() => calls.scan()),
    // The Sessions view selects the session of the active chat editor (SPEC-SES-01).
    sessions.follow(chats),
    { dispose: () => actions.dispose() },
    { dispose: () => review.dispose() },
    // #343: what is still waiting to be written is dropped, and its callers hear of it.
    { dispose: () => reviewStates.dispose() },
    { dispose: () => openEditors.dispose() },
    editorsHost,
    { dispose: () => pickerCommands.dispose() },
    { dispose: () => calls.dispose() },
    { dispose: () => permissions.dispose() },
    { dispose: () => forms.dispose() },
    { dispose: () => unattended.dispose() },
    { dispose: () => approval.dispose() },
    { dispose: () => reviewModes.dispose() },
    { dispose: () => savedEdits.dispose() },
    { dispose: () => rules.dispose() },
    rules.onDidFail(tellRules),
    { dispose: () => taskResults.dispose() },
    { dispose: () => perChangeReview.dispose() },
    // #359: an overlay that went (a failed write) or new marks: the wait and the rows again.
    perChangeReview.onDidChange(() => taskResults.refreshAll()),
    // A switch of the review mode sets or clears the wait for review (SPEC-CHG-06, #235).
    reviewModes.onDidChange(() => taskResults.refreshAll()),
    // Sessions without a review mode of their own follow the setting (SPEC-CHG-11).
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SETTINGS.reviewModeDefault)) reviewModes.defaultChanged();
    }),
    { dispose: () => grants.dispose() },
    ...registerSessionCommands(sessionDeps, newSession),
    // Send to OpenCode, Fix with OpenCode and the `+` of the input box (SPEC-CHAT-09, -19; #168).
    ...registerContextCommands({ chats, newSession, logger: instance.logger }),
    // Rename, Delete, Compact and the `...` menu of the chat editor (SPEC-SES-02, SPEC-SES-06).
    ...registerManageCommands({
      manager: sessionManager,
      compact: (sessionID) => actions.compact(sessionID),
      logger: instance.logger,
      rows: () => sessions.rows,
      activeSessionID: () => chats.activeSessionID,
      selectedSessionID: () => sessions.selectedID,
      onDidChangeSelection: (listener) => sessions.onDidChangeSelection(listener),
      closeChats: (sessionIDs) => chats.closeSessions(sessionIDs),
    }),
    // The saved approvals of the project and the session grants, listed and removed
    // (SPEC-PERM-09, #173); logs name IDs and counts, never a pattern.
    ...registerApprovalsCommand({
      store: instance.store,
      grants,
      client: connectedClient,
      activeSessionID: () => chats.activeSessionID,
      rootFolder: () => instance.rootFolder(),
      log: instance.logger,
      language: () => vscode.env.language,
      // #360: a removal of saved approvals reads the project's saved edit approvals again.
      savedChanged: (projectID) => savedEdits.reload(projectID),
    }),
    // The combined client instructions as a read-only document (SPEC-CFG-06, #394); logs name no text.
    ...registerCombinedView({
      source: instance.instructions,
      language: () => vscode.env.language,
      logger: instance.logger,
    }),
    // Edit, turn on and off and reset the client instruction levels (SPEC-CFG-03, #393).
    ...registerInstructionCommands({
      instructions: instance.instructions,
      storage: context.storageUri?.fsPath,
      settings: vscodeSettings(),
      logger: instance.logger,
      folders: () =>
        (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
          name: folder.name,
          fsPath: folder.uri.fsPath,
        })),
    }),
    vscode.commands.registerCommand(COMMANDS.showVersion, () => {
      const message = versionMessage(
        {
          extension: version,
          commit,
          dev: __DEV__,
          server: serverVersion(instance.manager),
          vscode: vscode.version,
        },
        t,
      );
      // Not awaited: the promise ends only when the user closes the message.
      void showVersion(message, instance.logger);
    }),
  );
  // The dev commands (SPEC-DIST-06): in the dev build only, never in a release.
  if (__DEV__ && protocolLog) {
    context.subscriptions.push(
      ...registerDevCommands({ store: instance.store, chats, protocolLog }),
    );
  }
}

/** The Show Version message; Copy puts its text on the clipboard, for a bug report. */
async function showVersion(message: string, logger: Logger): Promise<void> {
  const copy = t('Copy');
  if ((await vscode.window.showInformationMessage(message, copy)) !== copy) return;
  await vscode.env.clipboard
    .writeText(message)
    .then(undefined, (error: unknown) => logger.error('Could not copy the version', error));
}

/** Ends the own instance (SPEC-INST-05): stdin closed, SIGTERM after 2 s, SIGKILL after 2 s more. */
export async function deactivate(): Promise<void> {
  const ending = host;
  host = undefined;
  await ending?.dispose();
}
