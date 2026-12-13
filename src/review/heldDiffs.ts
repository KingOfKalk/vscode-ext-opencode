// The diffs of held edits (review mode "per change", SPEC-CHG-04, SPEC-CHG-09; #358).
//
// - The diff box of a review card: the patch of file `index` of a held request, cut like any diff
//   (`cutPatch`). Answered only for a held request pending in the chat editor's session tree, from
//   the request itself: no path of the webview is read.
// - Open diff: the workspace file (its current content, an editor's unsaved text included) against
//   the content the agent proposes, a document of the scheme `opencode-after`
//   (`opencode-after:/<name>?request=<id>&index=<n>`): the request's patch applied to the current
//   file (`forwardApply`, F9 of #18); for a move of `patch`, the old file the patch applies to.
//   Both sides are built here from the stored request and the workspace file; the path must
//   resolve inside a workspace folder (`read`, files.ts). That is what `once` writes only while
//   the file is as the agent saw it: the side is built only from a text the data-loss guard vouches
//   for (`vouch`: the text first seen, no unsaved changes, a move's new path unchanged, read again
//   here). For a file the guard counts as changed, cannot check or has not read yet (`risky`, then
//   `vouch`), and when the patch no longer applies, "Open diff not available" and nothing opens;
//   a document already open reads that too, or "This change is no longer available.".
// - The proposed side is served for any held request this window has, by its ID, not only in a
//   chat editor's tree: its file passed the workspace check, and the content is the agent's own.
// Logs name request IDs only, never a path or a diff.
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { isId } from '../chat/checks';
import type { DiffMessage } from '../chat/protocol';
import { heldFilesOf } from '../permissions/held';
import type { PermissionRequest } from '../store/model';
import type { FileNow } from './files';
import { heldPathOf } from './heldFiles';
import { cutPatch } from './manager';
import { forwardApply, parsePatch } from './patch';

const t = vscode.l10n.t;

/** The scheme of the proposed side of a held edit (SPEC-CHG-04). */
export const AFTER_SCHEME = 'opencode-after';

/** What an `opencode-after:` URI names. */
export interface AfterRef {
  request: string;
  index: number;
  /** `empty`: the empty left side of a file that does not exist yet. */
  side: 'after' | 'empty';
}

/** The parts of the URI of a held file's side: its path ends in the file's name (language mode). */
export function afterParts(
  ref: AfterRef,
  name: string,
): { scheme: string; path: string; query: string } {
  const query = new URLSearchParams({
    request: ref.request,
    index: String(ref.index),
    side: ref.side,
  });
  return { scheme: AFTER_SCHEME, path: `/${name}`, query: query.toString() };
}

/** What an `opencode-after:` URI names, if it is one this extension could have made. */
export function parseAfter(uri: { scheme: string; query: string }): AfterRef | undefined {
  if (uri.scheme !== AFTER_SCHEME) return undefined;
  const query = new URLSearchParams(uri.query);
  const request = query.get('request');
  const index = Number(query.get('index'));
  const side = query.get('side');
  if (!isId(request) || !Number.isSafeInteger(index) || index < 0) return undefined;
  if (side !== 'after' && side !== 'empty') return undefined;
  return { request, index, side };
}

export interface HeldDiffsDeps {
  store: {
    permission(id: string): PermissionRequest | undefined;
    session(id: string): { directory?: string } | undefined;
  };
  /** The request if it is pending in the session tree of `rootID` (`PermissionBroker.pendingIn`). */
  pendingIn(rootID: string, requestID: string): PermissionRequest | undefined;
  held(request: PermissionRequest): boolean;
  /**
   * Whether the data-loss guard counts file `index` of the request as changed or cannot check it
   * (or has not read it yet): the proposed side would not be what Accept writes.
   */
  risky?(requestID: string, index: number): boolean;
  /**
   * Whether the guard vouches for file `index` as just read (`HeldFiles.vouch`): the proposed side
   * built from it is what Accept writes. Without it, `risky` alone decides.
   */
  vouch?(requestID: string, index: number, now: FileNow): Promise<boolean>;
  /** An absolute path in the workspace's spelling (`HeldFiles` too); default: as is. */
  place?(file: string): string;
  /** A file by its absolute path, only in a workspace folder (`workspaceFiles().read`). */
  read(file: string): Promise<FileNow>;
  log: { debug(message: string): void };
  /** `vscode.commands.executeCommand`, for the tests. */
  execute?: (command: string, ...args: unknown[]) => Thenable<unknown>;
}

type DiffAnswer = Omit<DiffMessage, 'type' | 'protocol' | 'seq' | 'turn' | 'path'>;

/** The proposed content of a held file, or why there is none. */
type After =
  | { ok: true; text: string; file: string; name: string; exists: boolean }
  | { ok: false; why: 'gone' | 'outside' | 'conflict' | 'risky' };

export class HeldDiffs implements vscode.TextDocumentContentProvider {
  private readonly execute: (command: string, ...args: unknown[]) => Thenable<unknown>;
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly deps: HeldDiffsDeps) {
    this.execute =
      deps.execute ?? ((command, ...args) => vscode.commands.executeCommand(command, ...args));
  }

  dispose(): void {
    this.emitter.dispose();
  }

  /** The held request `requestID` pending in the tree of `rootID`, if it is held. */
  private heldIn(rootID: string, requestID: string): PermissionRequest | undefined {
    const request = this.deps.pendingIn(rootID, requestID);
    return request && this.deps.held(request) ? request : undefined;
  }

  /** The diff box of file `index` of a held request (#358); `gone` for anything else. */
  diff(rootID: string, requestID: string, index: number): DiffAnswer {
    const request = this.heldIn(rootID, requestID);
    // The files as the card lists them (with the session's folder, like `after`).
    const directory = request && this.deps.store.session(request.sessionID)?.directory;
    const file = request ? heldFilesOf(request, directory)?.[index] : undefined;
    if (!file || file.patch === '') return { view: 'compact', reason: 'gone' };
    return { view: 'compact', ...cutPatch(file.patch) };
  }

  /** The proposed content of file `index` of a held request (`forwardApply` of its patch). */
  private async after(request: PermissionRequest, index: number): Promise<After> {
    // The files as the guard and the card see them: a move told with the session's folder.
    const directory = this.deps.store.session(request.sessionID)?.directory;
    const held = heldFilesOf(request, directory)?.[index];
    if (!held || held.path === '' || held.patch === '') return { ok: false, why: 'gone' };
    if (this.deps.risky?.(request.id, index) === true) return { ok: false, why: 'risky' };
    // A move: the patch applies to the old file (the left side); the new path names the document.
    const absolute = heldPathOf(held.from ?? held.path, directory);
    const file = absolute === undefined ? undefined : (this.deps.place?.(absolute) ?? absolute);
    if (file === undefined) return { ok: false, why: 'outside' };
    let now: FileNow;
    try {
      now = await this.deps.read(file);
    } catch {
      return { ok: false, why: 'outside' };
    }
    if (now.state === 'unreadable' || now.state === 'link') return { ok: false, why: 'outside' };
    const parsed = parsePatch(held.patch);
    const [patch] = parsed.ok ? parsed.value : [];
    if (!patch || (parsed.ok && parsed.value.length !== 1) || patch.binary) {
      return { ok: false, why: 'conflict' };
    }
    const applied = forwardApply(now.state === 'missing' ? '' : now.text, patch);
    if (applied.status !== 'applied') return { ok: false, why: 'conflict' };
    // Decided on the text just read, not on what the guard last knew.
    if (this.deps.vouch && !(await this.deps.vouch(request.id, index, now))) {
      return { ok: false, why: 'risky' };
    }
    const name = nodePath.basename(held.path.replace(/\\/g, '/'));
    return { ok: true, text: applied.text, file, name, exists: now.state !== 'missing' };
  }

  /**
   * Open diff of file `index` of a held request pending in the tree of `rootID` (SPEC-CHG-04):
   * the workspace file (a file that does not exist yet: an empty side) against the proposed
   * content. Refused with a message: a request that is not held there, a file outside every
   * workspace folder, a change that no longer applies ("Open diff not available").
   */
  async openDiff(rootID: string, requestID: string, index: number): Promise<void> {
    const request = this.heldIn(rootID, requestID);
    if (!request) {
      void vscode.window.showInformationMessage(t('This change is no longer available.'));
      return;
    }
    const after = await this.after(request, index);
    if (!after.ok) {
      this.deps.log.debug(`Open diff of held edit request ${request.id}: ${after.why}`);
      void (after.why === 'outside'
        ? vscode.window.showWarningMessage(
            t('This file is not in a workspace folder, so its diff does not open.'),
          )
        : vscode.window.showInformationMessage(
            after.why === 'gone'
              ? t('This change is no longer available.')
              : after.why === 'risky'
                ? t(
                    'Open diff not available: the file changed since the agent proposed this edit, or cannot be checked.',
                  )
                : t('Open diff not available: the change no longer applies to the file.'),
          ));
      return;
    }
    const name = after.name;
    const left = after.exists
      ? vscode.Uri.file(after.file)
      : vscode.Uri.from(afterParts({ request: request.id, index, side: 'empty' }, name));
    const right = vscode.Uri.from(afterParts({ request: request.id, index, side: 'after' }, name));
    await this.execute(
      'vscode.diff',
      left,
      right,
      t('{0} (current) ↔ proposed by the agent', name),
      {
        preview: true,
      },
    );
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const ref = parseAfter(uri);
    const request = ref ? this.deps.store.permission(ref.request) : undefined;
    if (ref && request && this.deps.held(request)) {
      if (ref.side === 'empty') return '';
      try {
        const after = await this.after(request, ref.index);
        if (after.ok) return after.text;
        if (after.why === 'risky') {
          return t(
            'Open diff not available: the file changed since the agent proposed this edit, or cannot be checked.',
          );
        }
      } catch {
        // The same note as for a change that is gone.
      }
    }
    return t('This change is no longer available.');
  }

  /** The held edits or their files changed: the open proposed sides are read again. */
  refresh(
    open: readonly vscode.Uri[] = vscode.workspace.textDocuments.map((doc) => doc.uri),
  ): void {
    for (const uri of open) if (uri.scheme === AFTER_SCHEME) this.emitter.fire(uri);
  }
}
