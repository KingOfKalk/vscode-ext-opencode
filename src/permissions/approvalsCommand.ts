// `opencode.approvals.show` (SPEC-PERM-09, FR-PERM-13; #173, #137): a Quick Pick of the saved
// approvals of the project and the session grants, grouped, where the user removes one entry (its
// trash button), the selected ones (Enter) or all of them (the title button), after a modal that
// names the count. Saved approvals go one `DELETE` each, at most 4 at a time, with progress and
// Cancel; the user is told "N removed, M failed". Session grants are this window's own and go at
// once. What can be decided without VS Code is in approvals.ts.
//
// The project is the one of the session the list is for (its `projectID`), else the one OpenCode
// files the workspace folder under (`GET /api/location`). The list is for the session of the chat
// editor that runs it (its link, or the active one): its grants and those of its subagents' sessions;
// without one, the grants of every session that has some. It is loaded when it opens, after a
// removal, and while open after an `always` reply (OpenCode has no events for saved approvals) and
// when the grants change. Logs name IDs and counts, never a pattern.
import * as vscode from 'vscode';
import { COMMANDS } from '../ids';
import type { SessionRecord } from '../store/model';
import type { StoreChange } from '../store/state';
import {
  entryText,
  grantEntries,
  type Listed,
  outcomeText,
  parseSaved,
  pickText,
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
  entry?: Listed;
}

/** A session ID as the grants and OpenCode make them. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class ApprovalsList implements vscode.Disposable {
  private shown: { pick: vscode.QuickPick<Item>; dispose(): void } | undefined;
  /** A removal of saved approvals is under way: no second one starts. */
  private removing = false;

  constructor(private readonly deps: ApprovalsDeps) {}

  dispose(): void {
    this.shown?.dispose();
    this.shown = undefined;
  }

  /**
   * The command: the list for a session (a chat editor's link passes its ID), else for the active
   * chat editor's, else for the workspace. Anything but a known session ID is ignored.
   */
  async show(sessionID?: unknown, options: { quietIfEmpty?: boolean } = {}): Promise<void> {
    if (this.removing) {
      void vscode.window.showInformationMessage(
        t('Saved approvals are being removed. Open the list again when that is done.'),
      );
      return;
    }
    const target = this.target(sessionID);
    const saved = await this.loadSaved(target);
    const groups = this.grantGroups(target);
    if (saved.problem !== undefined) void vscode.window.showWarningMessage(saved.problem);
    if (saved.entries.length === 0 && groups.every((group) => group.entries.length === 0)) {
      if (saved.problem === undefined && options.quietIfEmpty !== true) {
        void vscode.window.showInformationMessage(
          t('There are no saved approvals for this project and no session grants.'),
        );
      }
      return;
    }
    this.present(target, saved, groups);
  }

  private target(sessionID: unknown): string | undefined {
    if (typeof sessionID === 'string' && SESSION_ID.test(sessionID)) {
      if (this.deps.store.session(sessionID)) return sessionID;
    }
    const active = this.deps.activeSessionID();
    return active !== undefined && this.deps.store.session(active) ? active : undefined;
  }

  private async loadSaved(target: string | undefined): Promise<Saved> {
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
      const projectID =
        session?.projectID ??
        (await client.projectOf(session?.directory ?? this.deps.rootFolder()));
      if (projectID === undefined) {
        return {
          entries: [],
          unread: 0,
          problem: t(
            'The project of this workspace is not known: its saved approvals are not listed.',
          ),
        };
      }
      const { approvals, ignored, unread } = parseSaved(
        await client.savedApprovals(projectID),
        projectID,
      );
      log.debug(
        `Listed ${String(approvals.length)} saved approvals of project ${projectID} (${String(ignored)} ignored, ${String(unread)} not read)`,
      );
      return { projectID, entries: savedEntries(approvals), unread };
    } catch (error) {
      log.warn(`Could not list the saved approvals: ${errorName(error)}`);
      return {
        entries: [],
        unread: 0,
        problem: t(
          'The saved approvals of the project could not be loaded: {0} ({1})',
          error instanceof Error ? error.message : String(error),
          errorName(error),
        ),
      };
    }
  }

  /** The sessions whose grants are listed, each with its separator, the target first. */
  private grantGroups(target: string | undefined): { label: string; entries: Listed[] }[] {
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
      return [{ label, entries }];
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

  private items(saved: Saved, groups: { label: string; entries: Listed[] }[]): Item[] {
    const remove = { iconPath: new vscode.ThemeIcon('trash'), tooltip: t('Remove') };
    const entry = (listed: Listed): Item => ({
      ...entryText(listed, t, (ms) => this.time(ms)),
      entry: listed,
      buttons: [remove],
    });
    const items: Item[] = [];
    if (saved.entries.length > 0) {
      const count = saved.entries.length;
      items.push({
        kind: vscode.QuickPickItemKind.Separator,
        label:
          saved.unread > 0
            ? t('Saved for this project (first {0} of {1})', count, count + saved.unread)
            : t('Saved for this project ({0})', count),
      });
      items.push(...saved.entries.map(entry));
    }
    for (const group of groups) {
      items.push({ kind: vscode.QuickPickItemKind.Separator, label: group.label });
      items.push(...group.entries.map(entry));
    }
    return items;
  }

  private present(
    target: string | undefined,
    first: Saved,
    firstGroups: { label: string; entries: Listed[] }[],
  ): void {
    this.shown?.dispose();
    const pick = vscode.window.createQuickPick<Item>();
    const removeAll = { iconPath: new vscode.ThemeIcon('clear-all'), tooltip: t('Remove all') };
    pick.title = t('Saved approvals and session grants');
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
      const selected = new Set(pick.selectedItems.map((item) => item.entry?.key));
      const items = this.items(saved, groups);
      pick.items = items;
      pick.selectedItems = items.filter(
        (item) => item.entry !== undefined && selected.has(item.entry.key),
      );
    };
    render();
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reloadSaved = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const mine = ++generation;
        void this.loadSaved(target).then((next) => {
          if (mine !== generation || this.shown?.pick !== pick) return;
          // A failed reload keeps what is listed: nothing listed is removed unseen.
          if (next.problem === undefined) {
            saved = next;
            render();
          }
        });
      }, RELOAD_DELAY_MS);
    };
    const run = (listed: readonly Listed[]) => {
      if (listed.length === 0) return;
      pick.hide();
      void this.remove(target, saved.projectID, listed);
    };
    const subscriptions = [
      pick.onDidTriggerItemButton((event) => {
        if (event.item.entry) run([event.item.entry]);
      }),
      pick.onDidTriggerButton((button) => {
        if (button === removeAll) run(entries());
      }),
      pick.onDidAccept(() => {
        run(pick.selectedItems.flatMap((item) => (item.entry ? [item.entry] : [])));
      }),
      this.deps.grants.onDidChange(() => {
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
   * with progress and Cancel. Then the outcome, and the list again.
   */
  private async remove(
    target: string | undefined,
    projectID: string | undefined,
    listed: readonly Listed[],
  ): Promise<void> {
    const { log, grants } = this.deps;
    const removal = removalOf(listed);
    const total = removal.saved.length + removal.grantCount;
    const confirm = t('Remove');
    const answer = await vscode.window.showWarningMessage(
      t('Remove {0}?', removalPhrase(removal, t)),
      {
        modal: true,
        detail: t(
          'The requests they allow ask again. Saved approvals are removed in OpenCode, for every session of the project.',
        ),
      },
      confirm,
    );
    if (answer !== confirm) {
      await this.show(target, { quietIfEmpty: true });
      return;
    }
    let revoked = 0;
    for (const [sessionID, removals] of removal.grants) {
      revoked += grants.revoke(sessionID, removals);
    }
    let outcome: RemoveOutcome = { removed: [], failed: [], cancelled: [] };
    if (removal.saved.length > 0) {
      this.removing = true;
      try {
        outcome = await this.removeSaved(removal.saved);
      } finally {
        this.removing = false;
      }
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
    await this.show(target, { quietIfEmpty: true });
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

function errorName(error: unknown): string {
  if (error instanceof Error) return (error as Error & { type?: string }).type ?? error.name;
  return 'Error';
}

/** Registers `opencode.approvals.show`. */
export function registerApprovalsCommand(deps: ApprovalsDeps): vscode.Disposable[] {
  const list = new ApprovalsList(deps);
  return [
    list,
    vscode.commands.registerCommand(COMMANDS.approvalsShow, (sessionID?: unknown) =>
      list.show(sessionID),
    ),
  ];
}
