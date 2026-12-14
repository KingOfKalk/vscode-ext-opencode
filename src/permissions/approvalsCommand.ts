// `opencode.approvals.show` (SPEC-PERM-09, FR-PERM-13; #173, #137): a Quick Pick of the saved
// approvals of the project and the session grants, grouped, where the user removes one entry (its
// trash button), the selected ones (Enter), all grants of a session (its "Revoke all" item) or all
// of them (the title button), after a modal that names the count. Saved approvals go one `DELETE`
// each, at most 4 at a time, with progress and Cancel; the user is told "N removed, M failed".
// Session grants are this window's own and go at once. What can be decided without VS Code is in
// approvals.ts.
//
// The project is the one of the session the list is for (its `projectID`), else the one OpenCode
// files its folder under (`GET /api/location`; the workspace folder for a list without a session);
// either is used only if it is a plain ID. A session with neither a `projectID` nor a folder has
// no project (#387).
// The list is for the session of the chat editor that runs it (its link, or the active one): its
// grants and those of its subagents' sessions; without one, the grants of every session that has
// some. It is loaded when it opens, after a removal, and while open after an `always` reply
// (OpenCode has no events for saved approvals) and when the grants change. Only one removal runs at
// a time, from its modal on. Logs name IDs and counts, never a pattern; a text of the server in a
// notification goes through `notifyText` (no link, no icon, at most 200 characters).
//
// Review mode "per change" (SPEC-PERM-06, #360): saved approvals that allow edits let edits past
// the review cards, so the header of a chat editor in that mode warns of them. Its Show runs
// `opencode.session.showSavedEditApprovals`: the same list with only those saved approvals (an
// action that matches `edit` as a wildcard too, `allowsEdits`) and no session grants. Its Remove
// runs `opencode.session.removeSavedEditApprovals`: the list is read again, a modal names its
// count, and they go as a removal of the list does. The project is the session's, from the store;
// the IDs are OpenCode's, never the caller's. After a removal of saved approvals the warning reads
// its project again (`savedChanged`).
import * as vscode from 'vscode';
import { COMMANDS } from '../ids';
import { plural } from '../plural';
import type { SessionRecord } from '../store/model';
import type { StoreChange } from '../store/state';
import { notifyText } from '../ui/safeText';
import {
  entryText,
  errorTypeOf,
  grantEntries,
  type Listed,
  MAX_SAVED,
  outcomeText,
  parseSaved,
  pickText,
  PLAIN_ID,
  removalOf,
  removalPhrase,
  type RemoveOutcome,
  removeSaved,
  savedEntries,
} from './approvals';
import type { SessionGrant } from './grants';

const t = vscode.l10n.t;

/** The calls of the API client the list makes. */
export interface ApprovalsClient {
  savedApprovals(projectID: string): Promise<Record<string, unknown>[]>;
  removeSavedApproval(id: string): Promise<void>;
  projectOf(directory: string): Promise<string | undefined>;
}

export interface ApprovalsDeps {
  store: {
    session(id: string): SessionRecord | undefined;
    descendants(id: string): { id: string; depth: number }[];
    onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  };
  grants: {
    readonly sessionIDs: string[];
    list(sessionID: string): SessionGrant[];
    revoke(
      sessionID: string,
      removals: readonly { action: string; patterns: readonly string[] }[],
    ): number;
    onDidChange(listener: (sessionID: string) => void): { dispose(): void };
  };
  /** The client while connected. */
  client(): ApprovalsClient | undefined;
  /** The session of the active chat editor. */
  activeSessionID(): string | undefined;
  /** The workspace folder OpenCode runs in (`InstanceHost.rootFolder`). */
  rootFolder(): string;
  log: { debug(message: string): void; info(message: string): void; warn(message: string): void };
  /** The VS Code display language, for the times. */
  language(): string;
  /**
   * Saved approvals of the project were removed (or a removal of them ended): the warning of saved
   * edit approvals reads it again (#360).
   */
  savedChanged?(projectID: string): void;
}

/** A saved approval list reloads at most this often while open, after `always` replies. */
const RELOAD_DELAY_MS = 1000;

/** What the list shows of the saved approvals. */
interface Saved {
  projectID?: string;
  entries: Listed[];
  /** Saved approvals after the first `MAX_SAVED`, not listed. */
  unread: number;
  /** Why they are not listed, if they are not. */
  problem?: string;
}

interface Item extends vscode.QuickPickItem {
  /** What keeps the selection when the list shows again. */
  key?: string;
  /** The entry of the list the item shows. */
  entry?: Listed;
  /** What the item removes: its entry, or all grants of a session ("Revoke all"). */
  entries?: Listed[];
}

/** The grants of a session, with the separator of its group and its title. */
interface GrantGroup {
  sessionID: string;
  label: string;
  title: string;
  entries: Listed[];
}

/** A session ID as the grants and OpenCode make them. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class ApprovalsList implements vscode.Disposable {
  private shown: { pick: vscode.QuickPick<Item>; dispose(): void } | undefined;
  /** A removal is under way, from its modal on: no second one starts, and no list opens. */
  private removing = false;

  constructor(private readonly deps: ApprovalsDeps) {}

  dispose(): void {
    this.shown?.dispose();
    this.shown = undefined;
  }

  /**
   * The command: the list for a session (a chat editor's link passes its ID), else for the active
   * chat editor's, else for the workspace. Anything but a known session ID is ignored. `edits`: the
   * saved approvals that allow edits only, without session grants (#360).
   */
  async show(
    sessionID?: unknown,
    options: { quietIfEmpty?: boolean; edits?: boolean } = {},
  ): Promise<void> {
    if (this.busy()) return;
    const edits = options.edits === true;
    const target = this.target(sessionID);
    const saved = await this.loadSaved(target, edits);
    // A removal may have started while the list loaded.
    if (this.busy()) return;
    const groups = edits ? [] : this.grantGroups(target);
    if (saved.problem !== undefined) void vscode.window.showWarningMessage(saved.problem);
    if (saved.entries.length === 0 && groups.length === 0) {
      if (saved.problem === undefined && options.quietIfEmpty !== true) {
        void vscode.window.showInformationMessage(
          edits
            ? this.noEdits(saved)
            : t('There are no saved approvals for this project and no session grants.'),
        );
      }
      return;
    }
    this.present(target, saved, groups, edits);
  }

  /**
   * `opencode.session.removeSavedEditApprovals` (#360): the saved approvals of the session's
   * project that allow edits, read again from OpenCode (never IDs of the caller), removed after a
   * modal that names their count, as a removal of the list removes them.
   */
  async removeEdits(sessionID?: unknown): Promise<void> {
    if (this.busy()) return;
    const target = this.target(sessionID);
    if (target === undefined) {
      void vscode.window.showInformationMessage(
        t('Open the chat editor of a session to remove its saved edit approvals.'),
      );
      return;
    }
    // From the read on: no second removal, and no list opens meanwhile.
    this.removing = true;
    let projectID: string | undefined;
    try {
      this.shown?.dispose();
      const saved = await this.loadSaved(target, true);
      projectID = saved.projectID;
      if (saved.problem !== undefined) {
        void vscode.window.showWarningMessage(saved.problem);
        return;
      }
      if (saved.entries.length === 0) {
        void vscode.window.showInformationMessage(this.noEdits(saved));
        return;
      }
      // More than `MAX_SAVED`: the modal says that more may remain after the removal.
      await this.removeConfirmed(saved.projectID, saved.entries, false, true, saved.unread > 0);
    } finally {
      this.removing = false;
      if (projectID !== undefined) this.deps.savedChanged?.(projectID);
    }
  }

  /**
   * What Show and Remove say when no saved approval that allows edits was read. With more saved
   * approvals than were read (`unread`), none among the first `MAX_SAVED` is not none (#387):
   * the header says so too, and the text must not claim less.
   */
  private noEdits(saved: Saved): string {
    return saved.unread > 0
      ? t(
          'None of the saved approvals read for this project allows edits, but OpenCode has more that were not read: some of them may allow edits.',
        )
      : t('There are no saved approvals for this project that allow edits.');
  }

  /** Whether a removal runs; if so, the user is told. */
  private busy(): boolean {
    if (!this.removing) return false;
    void vscode.window.showInformationMessage(
      t('Saved approvals are being removed. Open the list again when that is done.'),
    );
    return true;
  }

  private target(sessionID: unknown): string | undefined {
    if (typeof sessionID === 'string' && SESSION_ID.test(sessionID)) {
      if (this.deps.store.session(sessionID)) return sessionID;
    }
    const active = this.deps.activeSessionID();
    return active !== undefined && this.deps.store.session(active) ? active : undefined;
  }

  private async loadSaved(target: string | undefined, edits = false): Promise<Saved> {
    const { log } = this.deps;
    const client = this.deps.client();
    if (!client) {
      return {
        entries: [],
        unread: 0,
        problem: t('OpenCode is not connected: the saved approvals of the project are not listed.'),
      };
    }
    const session = target === undefined ? undefined : this.deps.store.session(target);
    try {
      let projectID = session?.projectID;
      if (projectID === undefined) {
        // A session with neither a project nor a folder has none to name: no guess from the
        // workspace folder (#387). Without a session the list is the workspace's.
        // An empty folder is none (the same as the warning).
        const folder = session === undefined ? this.deps.rootFolder() : session.directory;
        projectID = !folder ? undefined : await client.projectOf(folder);
      }
      // Only a plain ID goes into the query and the log.
      if (projectID === undefined || !PLAIN_ID.test(projectID)) {
        return {
          entries: [],
          unread: 0,
          problem:
            session === undefined
              ? t('The project of this workspace is not known: its saved approvals are not listed.')
              : t('The project of this session is not known: its saved approvals are not listed.'),
        };
      }
      const { approvals, ignored, unread } = parseSaved(
        await client.savedApprovals(projectID),
        projectID,
        { edits },
      );
      log.debug(
        `Listed ${String(approvals.length)} saved${edits ? ' edit' : ''} approvals of project ${projectID} (${String(ignored)} ignored, ${String(unread)} not read)`,
      );
      return { projectID, entries: savedEntries(approvals), unread };
    } catch (error) {
      const type = errorTypeOf(error);
      log.warn(`Could not list the saved approvals: ${type}`);
      return {
        entries: [],
        unread: 0,
        problem: t(
          'The saved approvals of the project could not be loaded: {0} ({1})',
          notifyText(error instanceof Error ? error.message : String(error)),
          type,
        ),
      };
    }
  }

  /** The sessions with grants that are listed, each with its separator, the target first. */
  private grantGroups(target: string | undefined): GrantGroup[] {
    const { store, grants } = this.deps;
    const ids =
      target === undefined
        ? grants.sessionIDs
        : [
            target,
            ...store
              .descendants(target)
              .sort((a, b) => a.depth - b.depth)
              .map((descendant) => descendant.id),
          ];
    return ids.flatMap((id) => {
      const entries = grantEntries(grants.list(id));
      if (entries.length === 0) return [];
      const session = store.session(id);
      const title = pickText(session?.title?.trim() || t('Untitled session'), 100).text;
      const count = String(entries.length);
      const label =
        id === target
          ? t('Allowed for this session: {0} ({1})', title, count)
          : target !== undefined
            ? t(
                'Allowed for subagent {0}: {1} ({2})',
                pickText(session?.agent ?? '', 100).text,
                title,
                count,
              )
            : t('Allowed for session: {0} ({1})', title, count);
      return [{ sessionID: id, label, title, entries }];
    });
  }

  private time(ms: number): string {
    try {
      return new Date(ms).toLocaleString(this.deps.language(), {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
    } catch {
      return new Date(ms).toISOString();
    }
  }

  private items(saved: Saved, groups: GrantGroup[]): Item[] {
    const remove = { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Remove') };
    const entry = (listed: Listed): Item => ({
      ...entryText(listed, t, (ms) => this.time(ms), this.deps.language()),
      key: listed.key,
      entry: listed,
      entries: [listed],
      buttons: [remove],
    });
    const items: Item[] = [];
    if (saved.entries.length > 0) {
      const count = saved.entries.length;
      items.push({
        kind: vscode.QuickPickItemKind.Separator,
        label:
          saved.unread > 0
            ? // The count of what was read, as the warning says it (#387): the entries are the
              // ones listed among the first `MAX_SAVED`, not of the whole response.
              t(
                'Saved for this project ({0} among the first {1} saved approvals)',
                count,
                MAX_SAVED,
              )
            : t('Saved for this project ({0})', count),
      });
      items.push(...saved.entries.map(entry));
    }
    for (const group of groups) {
      items.push({ kind: vscode.QuickPickItemKind.Separator, label: group.label });
      // #137: all grants of the session at once, behind the same modal.
      items.push({
        label: `$(close-all) ${plural(
          group.entries.length,
          {
            one: t('Revoke the grant of {0}', group.title),
            other: t('Revoke all {0} grants of {1}', group.entries.length, group.title),
          },
          this.deps.language(),
        )}`,
        key: `all\u0000${group.sessionID}`,
        entries: group.entries,
        alwaysShow: true,
        buttons: [remove],
      });
      items.push(...group.entries.map(entry));
    }
    return items;
  }

  private present(
    target: string | undefined,
    first: Saved,
    firstGroups: GrantGroup[],
    edits: boolean,
  ): void {
    this.shown?.dispose();
    const pick = vscode.window.createQuickPick<Item>();
    const removeAll = { iconPath: new vscode.ThemeIcon('clear-all'), tooltip: t('Remove all') };
    pick.title = edits
      ? t('Saved approvals that allow edits')
      : t('Saved approvals and session grants');
    pick.placeholder = t('Select what to remove and press Enter, or filter');
    pick.canSelectMany = true;
    pick.matchOnDescription = true;
    pick.matchOnDetail = true;
    pick.buttons = [removeAll];
    let saved = first;
    let groups = firstGroups;
    const entries = () => [...saved.entries, ...groups.flatMap((group) => group.entries)];
    /** Shows the entries again, keeping the selection of those still listed. */
    const render = () => {
      const selected = new Set(pick.selectedItems.map((item) => item.key));
      const items = this.items(saved, groups);
      pick.items = items;
      pick.selectedItems = items.filter((item) => item.key !== undefined && selected.has(item.key));
    };
    render();
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reloadSaved = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const mine = ++generation;
        void this.loadSaved(target, edits).then((next) => {
          // A later reload, a closed list or a removal that started meanwhile: this one is stale.
          if (mine !== generation || this.shown?.pick !== pick || this.removing) return;
          // A failed reload keeps what is listed: nothing listed is removed unseen.
          if (next.problem === undefined) {
            saved = next;
            render();
          }
        });
      }, RELOAD_DELAY_MS);
    };
    const run = (listed: readonly Listed[], all = false) => {
      if (listed.length === 0) return;
      pick.hide();
      // #387: "more may remain" only where the removal takes every listed entry (the title
      // button, all selected, the only one listed), not for one entry of many.
      const bulk = all || listed.length >= saved.entries.length;
      void this.remove(
        target,
        saved.projectID,
        listed,
        all,
        edits,
        edits && saved.unread > 0 && bulk,
      );
    };
    const subscriptions = [
      pick.onDidTriggerItemButton((event) => {
        run(event.item.entries ?? []);
      }),
      pick.onDidTriggerButton((button) => {
        if (button === removeAll) run(entries(), true);
      }),
      pick.onDidAccept(() => {
        run(pick.selectedItems.flatMap((item) => item.entries ?? []));
      }),
      this.deps.grants.onDidChange(() => {
        if (edits) return;
        groups = this.grantGroups(target);
        render();
      }),
      this.deps.store.onDidChange((change) => {
        if (change.reset || change.settled.some((settled) => settled.how === 'always')) {
          reloadSaved();
        }
      }),
    ];
    const shown = {
      pick,
      dispose: () => {
        if (timer !== undefined) clearTimeout(timer);
        generation++;
        for (const subscription of subscriptions) subscription.dispose();
        pick.dispose();
        if (this.shown === shown) this.shown = undefined;
      },
    };
    subscriptions.push(pick.onDidHide(() => shown.dispose()));
    this.shown = shown;
    pick.show();
  }

  /**
   * Removes the entries after a modal naming the count: the grants at once, the saved approvals
   * with progress and Cancel. Then the outcome, and the list again. `all`: the title button, which
   * takes the entries the filter hides too; `edits`: the list of saved edit approvals (#360).
   */
  private async remove(
    target: string | undefined,
    projectID: string | undefined,
    listed: readonly Listed[],
    all: boolean,
    edits: boolean,
    /** OpenCode has more saved approvals than were read (`MAX_SAVED`). */
    more = false,
  ): Promise<void> {
    if (this.busy()) return;
    this.removing = true;
    try {
      await this.removeConfirmed(projectID, listed, all, edits, more);
    } finally {
      this.removing = false;
    }
    if (projectID !== undefined) this.deps.savedChanged?.(projectID);
    await this.show(target, { quietIfEmpty: true, edits });
  }

  private async removeConfirmed(
    projectID: string | undefined,
    listed: readonly Listed[],
    all: boolean,
    edits: boolean,
    /** OpenCode has more saved approvals than were read (`MAX_SAVED`): more may remain. */
    more = false,
  ): Promise<void> {
    const { log, grants } = this.deps;
    const removal = removalOf(listed);
    const total = removal.saved.length + removal.grantCount;
    const confirm = t('Remove');
    const language = this.deps.language();
    const phrase = removalPhrase(removal, t, language);
    const count = removal.saved.length;
    // #360: the list of saved edit approvals, and Remove of the header's warning, name them so.
    const question =
      edits && !all && removal.grantCount === 0
        ? plural(
            count,
            {
              one: t('Remove {0} saved edit approval?', count),
              other: t('Remove {0} saved edit approvals?', count),
            },
            language,
          )
        : all
          ? t('Remove all listed entries, also those the filter hides: {0}?', phrase)
          : t('Remove {0}?', phrase);
    const answer = await vscode.window.showWarningMessage(
      question,
      {
        modal: true,
        detail: [
          t(
            'The requests they allow ask again. Saved approvals are removed in OpenCode, for every session of the project.',
          ),
          ...(more
            ? [
                t(
                  'OpenCode has more saved approvals than were read: more that allow edits may remain. Remove them again afterwards.',
                ),
              ]
            : []),
        ].join(' '),
      },
      confirm,
    );
    if (answer !== confirm) return;
    let revoked = 0;
    for (const [sessionID, removals] of removal.grants) {
      revoked += grants.revoke(sessionID, removals);
    }
    let outcome: RemoveOutcome = { removed: [], failed: [], cancelled: [] };
    if (removal.saved.length > 0) {
      outcome = await this.removeSaved(removal.saved);
      const failed = outcome.failed.slice(0, 20).map((failure) => `${failure.id} ${failure.type}`);
      log.info(
        `Removed ${String(outcome.removed.length)} of ${String(removal.saved.length)} saved approvals of project ${projectID ?? '?'}; ${String(outcome.failed.length)} failed, ${String(outcome.cancelled.length)} cancelled${failed.length > 0 ? ` (${failed.join(', ')})` : ''}`,
      );
    }
    const text = outcomeText(outcome, revoked, t);
    log.debug(`Removal of ${String(total)} entries ended`);
    if (outcome.failed.length > 0 || outcome.cancelled.length > 0) {
      void vscode.window.showWarningMessage(text);
    } else {
      void vscode.window.showInformationMessage(text);
    }
  }

  private removeSaved(ids: readonly string[]): Promise<RemoveOutcome> {
    const total = ids.length;
    return Promise.resolve(
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Removing saved approvals'),
          cancellable: true,
        },
        (progress, token) =>
          removeSaved(ids, {
            remove: (id) => {
              const client = this.deps.client();
              if (!client) return Promise.reject(new Error('OpenCode is not connected.'));
              return client.removeSavedApproval(id);
            },
            cancelled: () => token.isCancellationRequested,
            progress: (done) =>
              progress.report({
                message: t('{0} of {1}', done, total),
                increment: 100 / total,
              }),
          }),
      ),
    );
  }
}

/**
 * Registers `opencode.approvals.show`, and the Show and Remove of the warning of saved edit
 * approvals (`opencode.session.showSavedEditApprovals`, `opencode.session.removeSavedEditApprovals`,
 * #360).
 */
export function registerApprovalsCommand(deps: ApprovalsDeps): vscode.Disposable[] {
  const list = new ApprovalsList(deps);
  return [
    list,
    vscode.commands.registerCommand(COMMANDS.approvalsShow, (sessionID?: unknown) =>
      list.show(sessionID),
    ),
    vscode.commands.registerCommand(COMMANDS.sessionShowSavedEditApprovals, (sessionID?: unknown) =>
      list.show(sessionID, { edits: true }),
    ),
    vscode.commands.registerCommand(
      COMMANDS.sessionRemoveSavedEditApprovals,
      (sessionID?: unknown) => list.removeEdits(sessionID),
    ),
  ];
}
