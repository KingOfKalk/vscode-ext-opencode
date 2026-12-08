// The diffs in the rows of `edit` and `patch` calls (SPEC-CHAT-04, decision 8 of issue 16, probe
// P11; issue 234): a completed call's `metadata.files` holds one jsdiff patch per file it changed,
// which the row shows in the diff box of the changed files (diff.tsx). The webview gets only the
// path, kind and counts of each file (`ViewTool.files`) and asks for a patch lazily
// (`diffQuery` with a `call`); the host answers it from the call's part in the store, never from
// a path the webview names. A `write` call, a call without `metadata.files` and one with
// `truncated: true` have no diff of their own: their row links to the file's row in the answer's
// list (`opencode.chat.revealChange`). No VS Code API here.
import * as nodePath from 'node:path';
import { isRecord, num, records, str } from '../api/json';
import type { ToolPart } from '../store/model';
import { cutPatch } from '../review/manager';
import { type DiffMessage, MAX_VIEW_CHANGES, type ViewChangeKind } from './protocol';

/** One file of a call, as its result holds it. */
export interface ToolFile {
  /** As the call named it: relative to the session's folder, or absolute. */
  path: string;
  kind: ViewChangeKind;
  added: number;
  removed: number;
  patch: string;
}

const KINDS: ReadonlySet<string> = new Set<ViewChangeKind>(['added', 'deleted', 'modified']);

const count = (value: unknown): number => {
  const number = num(value);
  return number !== undefined && Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

/**
 * The files of a completed `edit` or `patch` call that have a patch of their own, in the order of
 * its result; the same list answers the webview's queries (`toolDiff`), so an index means the same
 * in both. Undefined for any other call, a call that did not complete, one whose result is cut
 * (`truncated: true`) and one without a usable `metadata.files`.
 */
export function toolFiles(part: ToolPart): ToolFile[] | undefined {
  if ((part.name !== 'edit' && part.name !== 'patch') || part.status !== 'completed') {
    return undefined;
  }
  const { metadata } = part;
  if (!isRecord(metadata) || metadata.truncated === true) return undefined;
  const files: ToolFile[] = [];
  for (const entry of records(metadata.files)) {
    const path = str(entry.file);
    const patch = str(entry.patch);
    if (path === undefined || path === '' || patch === undefined) continue;
    const status = str(entry.status);
    files.push({
      path,
      kind: status !== undefined && KINDS.has(status) ? (status as ViewChangeKind) : 'modified',
      added: count(entry.additions),
      removed: count(entry.deletions),
      patch,
    });
  }
  return files.length > 0 ? files : undefined;
}

/**
 * A path as the row shows it: relative to the session's folder, with `/` between segments; a
 * path outside the folder, or one when the folder is unknown, stays as it is.
 */
export function shownPath(
  directory: string | undefined,
  path: string,
  api: Pick<typeof nodePath, 'isAbsolute' | 'relative' | 'resolve' | 'sep'> = nodePath,
): string {
  if (directory === undefined || directory === '') return path;
  const absolute = api.isAbsolute(path) ? api.resolve(path) : api.resolve(directory, path);
  const relative = api.relative(api.resolve(directory), absolute);
  if (relative === '' || relative === '..' || relative.startsWith(`..${api.sep}`)) return path;
  if (api.isAbsolute(relative)) return path;
  return relative.split(api.sep).join('/');
}

/**
 * The answer to a `diffQuery` for the file `index` of a call (`DiffMessage` without the envelope):
 * its patch cut at `MAX_DIFF_LINES` lines and `MAX_DIFF_CHARS` characters like any diff. A call
 * the store does not have, one without a diff of its own, or an index past its files is `gone`.
 */
export function toolDiff(
  part: ToolPart | undefined,
  index: number,
): Omit<DiffMessage, 'type' | 'protocol' | 'seq' | 'turn' | 'path'> {
  const file = part === undefined ? undefined : toolFiles(part)?.[index];
  if (file === undefined || index >= MAX_VIEW_CHANGES) return { view: 'compact', reason: 'gone' };
  return { view: 'compact', ...cutPatch(file.patch) };
}
