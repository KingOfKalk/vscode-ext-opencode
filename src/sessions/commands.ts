// The session commands (SPEC-SES-02, -04, SPEC-SES-06): `opencode.session.new`,
// `opencode.session.open` and `opencode.session.quickPick` (the click on the Status Bar item), plus
// the command the welcome content uses to open the user guide. What they do is in actions.ts and
// ui/sessionOverview.ts; this file connects it to the VS Code API.
import * as vscode from 'vscode';
import type { Connection } from '../api/connection';
import { isRecord } from '../api/json';
import { BUILTIN_COMMANDS, COMMANDS, GUIDE_SECTIONS } from '../ids';
import type { Logger } from '../log/logger';
import type { RunningInstance } from '../instance/process';
import type { ReviewMode } from '../permissions/modes';
import { notifyText, safeType } from '../ui/safeText';
import type { PickEntry } from '../ui/sessionOverview';
import type { SessionRow } from '../ui/sessionRows';
import { type CreateOutcome, createSession, type OpenTarget, type SessionOpeners } from './actions';

const t = vscode.l10n.t;

export interface SessionCommandDeps {
  connection: Connection;
  openers: SessionOpeners;
  logger: Logger;
  /** The session root folder (SPEC-INST-12). */
  rootFolder(): string;
  /** Starts the instance if needed (SPEC-INST-02, with the Workspace Trust gate). */
  ensureInstance(): Promise<RunningInstance | undefined>;
  /** The rows of the Sessions view, in its order. */
  rows(): readonly SessionRow[];
  /** The sessions of the Quick Pick in its order (SPEC-SES-04). */
  pickEntries(): readonly PickEntry[];
  /** Selects the row of a session in the Sessions view (SPEC-SES-01), without focus. */
  reveal(sessionID: string): void;
  /** The selected row of the Sessions view; Enter opens the row with the keyboard focus. */
  selectedSessionID(): string | undefined;
  /** `TreeView.onDidChangeSelection` of the Sessions view (`focusedRow`). */
  onDidChangeSelection?(listener: () => void): { dispose(): void };
  /** The clock for the double click (default `Date.now`). */
  now?(): number;
  openGuide(section: string): Promise<void>;
  /** The review mode a new session starts with (`opencode.reviewMode.default`, SPEC-CHG-11). */
  reviewDefault?(): ReviewMode;
  /**
   * Switches a new session to review mode "per change" (`ReviewModes.set`: its rules and the mode
   * in one `PATCH`, #375), before its chat editor opens; tells the user if that failed (#360).
   */
  enterPerChange?(sessionID: string): Promise<void>;
}

/** The selection of the Sessions view, as `focusedRow` reads it. */
export interface SelectionSource {
  /** The selected row. */
  selected(): string | undefined;
  /** Called when the selection changes (`TreeView.onDidChangeSelection`). */
  onDidChangeSelection(listener: () => void): { dispose(): void };
}

/** The `SelectionSource` of command deps; without `onDidChangeSelection` no change is told. */
export function selectionOf(deps: {
  selectedSessionID(): string | undefined;
  onDidChangeSelection?(listener: () => void): { dispose(): void };
}): SelectionSource {
  return {
    selected: () => deps.selectedSessionID(),
    onDidChangeSelection: (listener) =>
      deps.onDidChangeSelection?.(listener) ?? { dispose: () => undefined },
  };
}

/** How long `focusedRow` waits for VS Code to report the row (`SELECTION_WAIT_MS`, see there). */
export const SELECTION_WAIT_MS = 500;

/**
 * A key of the Sessions view that runs `list.select` now: the row command VS Code runs meanwhile is
 * no click and names the focused row (`rowCommand`). The window stays open `SELECTION_WAIT_MS`
 * after `list.select` returned, as the row command may come after it; any number of row commands in
 * it (0, 1, 2) are no clicks.
 */
interface KeyboardSelect {
  /** Told the ID of each row command in the window. */
  row?: (id: string) => void;
  /** The opens (`keep`) of the row commands in the window: the key acts once they are done. */
  readonly opens: Promise<unknown>[];
  timer?: ReturnType<typeof setTimeout>;
}
let keyboardSelect: KeyboardSelect | undefined;

function closeKeyboardSelect(): void {
  clearTimeout(keyboardSelect?.timer);
  keyboardSelect = undefined;
}

/**
 * A row command (`{id, click: true}`) in the window of a key: the window if it is no click (the row
 * command then hands its open to `opens`), else undefined.
 */
function rowCommand(id: string): KeyboardSelect | undefined {
  const own = keyboardSelect;
  own?.row?.(id);
  return own;
}

/**
 * The row of the Sessions view that Enter, F2 and Delete act on (`{selected: true}`): the one with
 * the keyboard focus (NFR-UX-01, #429). In a tree view of an extension the arrow keys, Home and End
 * move only the focus, and VS Code tells the extension the selection, never the focus, so the
 * selection may still be a row the user has left. `list.select`, VS Code's own Enter in a list,
 * selects the focused row and runs the row's command (it opens like a click, without taking the
 * focus). Both reach the extension host as messages that may come after `list.select` returned:
 * VS Code promises no order here, so nothing assumes one (the Integration test walks it on the
 * stable VS Code). The row is whichever comes first: the ID of that row command (the focused row
 * itself, also when it was selected already and no selection change comes) or the selection once
 * it changed. If neither comes within `SELECTION_WAIT_MS` (no row has the focus, e.g. an empty
 * view), the key waits that long and acts on nothing, never on an old selection. The keys run only
 * with the focus in the view. The row command is no click: Enter and then F2 on a row are not a
 * double click, which would move the focus to the input box and close the rename box.
 * The key acts only after the row command's own open (`keep`, it shows the chat editor) is done,
 * also when the selection change came first (it waits for the row command within the same
 * `SELECTION_WAIT_MS`): no reveal lands after the key's open, the rename box or the Delete prompt.
 */
export async function focusedRow(
  source: SelectionSource,
  waitMs = SELECTION_WAIT_MS,
): Promise<string | undefined> {
  closeKeyboardSelect();
  const own: KeyboardSelect = { opens: [] };
  keyboardSelect = own;
  let done: (id: string | undefined) => void = () => undefined;
  const reported = new Promise<string | undefined>((resolve) => {
    done = resolve;
  });
  let rowCame: () => void = () => undefined;
  const rowCommandCame = new Promise<void>((resolve) => {
    rowCame = resolve;
  });
  own.row = (id) => {
    done(id);
    rowCame();
  };
  const changed = source.onDidChangeSelection(() => done(source.selected()));
  // Nothing told which row has the focus: act on none, not on a selection that may be old.
  let late: () => void = () => undefined;
  const deadline = new Promise<void>((resolve) => {
    late = resolve;
  });
  const timeout = setTimeout(() => {
    done(undefined);
    late();
  }, waitMs);
  try {
    await vscode.commands.executeCommand(BUILTIN_COMMANDS.listSelect);
    const id = await reported;
    if (id !== undefined) {
      // The row command hands its open to `opens` in the same task as it names the row.
      await Promise.race([rowCommandCame, deadline]);
      await Promise.allSettled(own.opens);
    }
    return id;
  } finally {
    clearTimeout(timeout);
    changed.dispose();
    own.row = undefined;
    // A row command after the answer is no click either, for a moment.
    if (keyboardSelect === own) {
      own.timer = setTimeout(() => {
        if (keyboardSelect === own) keyboardSelect = undefined;
      }, waitMs);
    }
  }
}

/** Two clicks on one row within this time are a double click (the usual double-click time). */
export const DOUBLE_CLICK_MS = 500;

/** Text from outside in a label that VS Code reads for `$(icon)`: `\$(` stays text. */
export function escapeCodicons(text: string): string {
  return text.replace(/\$\(/g, '\\$(');
}

/**
 * SPEC-SES-02 "New session" as a function: resolves to the ID of the session once its chat editor is
 * open, undefined when none was created. A call while one is on its way (a double click on `+`, or
 * Send to OpenCode twice without a chat editor, SPEC-CHAT-09) gets that one: it would create a second
 * session.
 */
export function sessionCreator(deps: SessionCommandDeps): () => Promise<string | undefined> {
  let creating: Promise<string | undefined> | undefined;
  return () => {
    creating ??= newSession(deps).finally(() => {
      creating = undefined;
    });
    return creating;
  };
}

export function registerSessionCommands(
  deps: SessionCommandDeps,
  create: () => Promise<string | undefined> = sessionCreator(deps),
): vscode.Disposable[] {
  const clicks = new ClickTracker(() => deps.now?.() ?? Date.now());
  closeKeyboardSelect();
  return [
    vscode.commands.registerCommand(COMMANDS.sessionNew, () => create()),
    vscode.commands.registerCommand(COMMANDS.sessionOpen, (target?: unknown) =>
      openSession(deps, clicks, target),
    ),
    vscode.commands.registerCommand(COMMANDS.sessionQuickPick, () => quickPick(deps)),
    vscode.commands.registerCommand(COMMANDS.guideOpen, (section?: unknown) => {
      // Only the anchors we know: a command link in a Markdown text must not open anything else.
      const known = Object.values<string>(GUIDE_SECTIONS);
      return deps.openGuide(typeof section === 'string' && known.includes(section) ? section : '');
    }),
  ];
}

/**
 * SPEC-SES-02 "New session": `POST /api/session` in the session root folder, then the chat editor
 * opens (through the `SessionOpeners` seam). An error from OpenCode is shown as a Notification
 * with its type and message (overview §6), never only logged. `sessionCreator` joins a second
 * call to the first. A default of "per change" is not written at creation: the mode holds edits
 * only with its session rules, so the session is created without a mode and then switched (the
 * rules with the mode), before its chat editor opens (#360).
 */
async function newSession(deps: SessionCommandDeps): Promise<string | undefined> {
  const instance = await deps.ensureInstance();
  const client = deps.connection.client;
  if (!instance || !client) return undefined;
  const review = deps.reviewDefault?.();
  const created: CreateOutcome = await createSession(
    client,
    deps.rootFolder(),
    review === 'perChange' ? undefined : review,
  );
  if (!created.ok) {
    const type = safeType(created.type);
    deps.logger.warn(`Creating a session failed: ${type}`);
    // The server's text: no link, no icon, at most 200 characters (SPEC-API-01, #173).
    void vscode.window.showErrorMessage(
      t('The session could not be created: {0} ({1})', notifyText(created.message), type),
    );
    return undefined;
  }
  deps.logger.info('Created a session');
  if (review === 'perChange') await deps.enterPerChange?.(created.id);
  return (await deps.openers.open(created.id)) ? created.id : undefined;
}

/**
 * Tells a double click from a click: VS Code runs the row's command on every click and gives no
 * double click event, so a second click on the same row within `DOUBLE_CLICK_MS` is one. After it the
 * count starts over, so a triple click is a double click and a click.
 */
class ClickTracker {
  private last: { id: string; at: number } | undefined;

  constructor(private readonly now: () => number) {}

  /** Records a click; true if it is the second of a double click. */
  isDouble(id: string): boolean {
    const at = this.now();
    const since = this.last?.id === id ? at - this.last.at : undefined;
    const double = since !== undefined && since >= 0 && since <= DOUBLE_CLICK_MS;
    this.last = double ? undefined : { id, at };
    return double;
  }
}

/**
 * SPEC-SES-02 "Open", by what it is given:
 * - `{id, click: true}`: a click on a row (the tree item's command). It shows the chat editor and
 *   keeps the focus in the list (`keep`), so arrow keys, F2 and Delete go on working; a double click
 *   (a second click on the row within `DOUBLE_CLICK_MS`) focuses the input box;
 * - `{selected: true, focus: true}`: Enter in the view (a keybinding): the row with the keyboard
 *   focus (`focusedRow`) opens with the focus in the input box; no row opens nothing;
 * - a session ID: opens it with the focus in the input box;
 * - nothing (the Command Palette): a Quick Pick of the sessions in the order of the view.
 * Anything else is nothing, so a TreeItem passed by a menu falls through to the Quick Pick.
 */
async function openSession(
  deps: SessionCommandDeps,
  clicks: ClickTracker,
  target: unknown,
): Promise<void> {
  if (typeof target === 'string') {
    await openAndReveal(deps, target);
    return;
  }
  if (isRecord(target)) {
    const id =
      typeof target.id === 'string' && target.id !== ''
        ? target.id
        : target.selected === true
          ? await focusedRow(selectionOf(deps))
          : undefined;
    if (id !== undefined) {
      // The row command `list.select` runs for a key (`focusedRow`) is no click; the key waits for
      // its open.
      const byKeyboard = target.click === true ? rowCommand(id) : undefined;
      const keep =
        target.click === true &&
        target.focus !== true &&
        (byKeyboard !== undefined || !clicks.isDouble(id));
      const opening = openAndReveal(deps, id, keep ? 'keep' : undefined);
      byKeyboard?.opens.push(opening);
      await opening;
      return;
    }
    // `{selected: true}` without a selection: nothing to open.
    if (target.selected === true) return;
  }
  const rows = deps.rows();
  if (rows.length === 0) {
    void vscode.window.showInformationMessage(t('There are no sessions yet.'));
    return;
  }
  const picked = await vscode.window.showQuickPick(
    rows.map((row) => ({
      // A title like "$(rocket) x" would draw an icon: escape the codicon syntax.
      label: `$(${row.icon}) ${escapeCodicons(row.label)}`,
      description: row.description,
      detail: row.statusText,
      id: row.id,
    })),
    { placeHolder: t('Select a session to open') },
  );
  if (picked) await openAndReveal(deps, picked.id);
}

/**
 * Opens the chat editor, then selects the row in the Sessions view (SPEC-SES-01). The view follows
 * the active chat editor, but opening the one that is active already changes nothing, so the
 * selection a user made elsewhere would stay. Nothing opened (no chat editor): nothing to select.
 */
async function openAndReveal(
  deps: SessionCommandDeps,
  sessionID: string,
  target?: OpenTarget,
): Promise<void> {
  if (await deps.openers.open(sessionID, target)) deps.reveal(sessionID);
}

/**
 * SPEC-SES-04: the click on the Status Bar item. All sessions, those waiting for the user first;
 * choosing one opens its chat editor, and for a waiting one it focuses what waits.
 */
async function quickPick(deps: SessionCommandDeps): Promise<void> {
  const entries = deps.pickEntries();
  if (entries.length === 0) {
    void vscode.window.showInformationMessage(t('There are no sessions yet.'));
    return;
  }
  const picked = await vscode.window.showQuickPick(
    entries.map((entry) => ({
      // A title like "$(rocket) x" would draw an icon: escape the codicon syntax.
      label: `$(${entry.icon}) ${escapeCodicons(entry.label)}`,
      description: escapeCodicons(entry.description),
      detail: entry.detail,
      id: entry.id,
      waiting: entry.waiting,
    })),
    { placeHolder: t('Select a session to open'), matchOnDescription: true },
  );
  if (picked) await openAndReveal(deps, picked.id, picked.waiting ? 'pending' : undefined);
}
