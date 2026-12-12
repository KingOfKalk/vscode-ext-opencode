// SPEC-CHG-04, SPEC-CHG-09 (#358): the diffs of held edits. The diff box and Open diff come from
// the host's own pending request, only for a held request in the chat editor's tree; Open diff
// opens only a file inside a workspace folder whose patch still applies and that the data-loss
// guard counts as unchanged (the proposed side is then what `once` writes). A crafted
// `opencode-after:` URI gets nothing it should not.
import { beforeEach, describe, expect, it } from 'vitest';
import type { FileNow } from '../../src/review/files';
import { afterParts, HeldDiffs, parseAfter } from '../../src/review/heldDiffs';
import type { PermissionRequest } from '../../src/store/model';
import { mock, Uri } from './vscode-mock';

const patchOf = (path: string, before: string, after: string) =>
  [
    `Index: ${path}`,
    '='.repeat(67),
    `--- ${path}`,
    `+++ ${path}`,
    '@@ -1,1 +1,1 @@',
    `-${before}`,
    `+${after}`,
    '',
  ].join('\n');

const request = (id: string, files: unknown[]): PermissionRequest => ({
  id,
  sessionID: 'ses_a',
  action: 'edit',
  resources: [],
  save: [],
  raw: { metadata: { files } },
});

const entry = (file: string, patch: string, status = 'modified') => ({
  file,
  patch,
  status,
  additions: 1,
  deletions: 1,
});

const NEW_FILE = ['--- /dev/null', '+++ n.ts', '@@ -0,0 +1,1 @@', '+born', ''].join('\n');

function setup(
  requests: PermissionRequest[],
  risky: Set<number> = new Set(),
  vouch?: (requestID: string, index: number, now: FileNow) => Promise<boolean>,
) {
  const files = new Map<string, FileNow>();
  const opened: unknown[][] = [];
  const pending = new Map(requests.map((one) => [one.id, one]));
  const diffs = new HeldDiffs({
    store: {
      permission: (id) => pending.get(id),
      session: () => ({ directory: '/ws' }),
    },
    pendingIn: (rootID, requestID) => (rootID === 'ses_a' ? pending.get(requestID) : undefined),
    held: (one) => one.id !== 'per_free',
    read: (file) => Promise.resolve(files.get(file) ?? { state: 'unreadable' }),
    risky: (_id, index) => risky.has(index),
    ...(vouch ? { vouch } : {}),
    log: { debug: () => undefined },
    execute: (...args: unknown[]) => {
      opened.push(args);
      return Promise.resolve();
    },
  });
  return { diffs, files, opened, pending };
}

describe('the diffs of held edits (HeldDiffs)', () => {
  beforeEach(() => mock.reset());

  it('answers the diff box from the pending request only, in the tree of the chat editor', () => {
    const { diffs } = setup([
      request('per_1', [entry('a.ts', patchOf('a.ts', 'old', 'new')), entry('e.ts', '')]),
      request('per_free', [entry('b.ts', patchOf('b.ts', 'x', 'y'))]),
    ]);
    expect(diffs.diff('ses_a', 'per_1', 0)).toMatchObject({ view: 'compact' });
    expect(diffs.diff('ses_a', 'per_1', 0)).not.toHaveProperty('reason');
    for (const [root, id, index] of [
      ['ses_b', 'per_1', 0],
      ['ses_a', 'per_free', 0],
      ['ses_a', 'per_1', 1],
      ['ses_a', 'per_1', 2],
      ['ses_a', 'per_gone', 0],
    ] as const) {
      expect(diffs.diff(root, id, index), `${root} ${id} ${String(index)}`).toEqual({
        view: 'compact',
        reason: 'gone',
      });
    }
  });

  it('opens the workspace file against the proposed content; a new file against an empty side', async () => {
    const { diffs, files, opened } = setup([
      request('per_1', [
        entry('a.ts', patchOf('a.ts', 'old', 'new')),
        entry('n.ts', NEW_FILE, 'added'),
      ]),
    ]);
    files.set('/ws/a.ts', { state: 'text', text: 'old\n', dirty: false });
    files.set('/ws/n.ts', { state: 'missing' });
    await diffs.openDiff('ses_a', 'per_1', 0);
    await diffs.openDiff('ses_a', 'per_1', 1);
    expect(opened.map((args) => [(args[1] as Uri).scheme, (args[2] as Uri).scheme])).toEqual([
      ['file', 'opencode-after'],
      ['opencode-after', 'opencode-after'],
    ]);
    const right = opened[0]?.[2] as Uri;
    expect(await diffs.provideTextDocumentContent(right as never)).toBe('new\n');
    const empty = opened[1]?.[1] as Uri;
    expect(await diffs.provideTextDocumentContent(empty as never)).toBe('');
  });

  it('refuses Open diff outside the workspace, for a `..` path, a patch that no longer applies, a changed file', async () => {
    const { diffs, files, opened } = setup(
      [
        request('per_1', [
          entry('/elsewhere/o.ts', patchOf('/elsewhere/o.ts', 'old', 'new')),
          entry('../up.ts', patchOf('../up.ts', 'old', 'new')),
          entry('a.ts', patchOf('a.ts', 'old', 'new')),
          entry('c.ts', patchOf('c.ts', 'old', 'new')),
        ]),
      ],
      new Set([3]),
    );
    files.set('/ws/a.ts', { state: 'text', text: 'mine\n', dirty: false });
    files.set('/ws/c.ts', { state: 'text', text: 'old\n', dirty: false });
    for (const index of [0, 1, 2, 3]) await diffs.openDiff('ses_a', 'per_1', index);
    expect(opened).toEqual([]);
    expect(mock.notifications.map((one) => one.message)).toEqual([
      'This file is not in a workspace folder, so its diff does not open.',
      'This file is not in a workspace folder, so its diff does not open.',
      'Open diff not available: the change no longer applies to the file.',
      'Open diff not available: the file changed since the agent proposed this edit, or cannot be checked.',
    ]);
    // A request that is not pending in this tree, or not held.
    await diffs.openDiff('ses_b', 'per_1', 2);
    expect(mock.notifications.at(-1)?.message).toBe('This change is no longer available.');
  });

  it('serves nothing for a crafted URI, a request that went, or one that is not held', async () => {
    const { diffs, files, pending } = setup([
      request('per_1', [entry('a.ts', patchOf('a.ts', 'old', 'new'))]),
      request('per_free', [entry('a.ts', patchOf('a.ts', 'old', 'new'))]),
    ]);
    files.set('/ws/a.ts', { state: 'text', text: 'old\n', dirty: false });
    const gone = 'This change is no longer available.';
    const uri = (query: string) => Uri.from({ scheme: 'opencode-after', path: '/a.ts', query });
    for (const query of [
      'request=per_1&index=-1&side=after',
      'request=per_1&index=1.5&side=after',
      'request=../x&index=0&side=after',
      'request=per_1&index=0&side=before',
      'request=per_1&index=9&side=after',
      'request=per_free&index=0&side=after',
    ]) {
      expect(await diffs.provideTextDocumentContent(uri(query) as never), query).toBe(gone);
    }
    expect(
      parseAfter({ scheme: 'file', query: 'request=per_1&index=0&side=after' }),
    ).toBeUndefined();
    const parts = afterParts({ request: 'per_1', index: 0, side: 'after' }, 'a.ts');
    expect(await diffs.provideTextDocumentContent(uri(parts.query) as never)).toBe('new\n');
    pending.delete('per_1');
    expect(await diffs.provideTextDocumentContent(uri(parts.query) as never)).toBe(gone);
  });

  it('opens a move as the old file against the proposed content, named by the new path', async () => {
    const { diffs, files, opened } = setup([
      request('per_1', [entry('src/moved.ts', patchOf('/ws/src/mv.ts', 'old', 'new'))]),
    ]);
    files.set('/ws/src/mv.ts', { state: 'text', text: 'old\n', dirty: false });
    await diffs.openDiff('ses_a', 'per_1', 0);
    expect(opened).toHaveLength(1);
    const [, left, right, title] = opened[0] ?? [];
    expect((left as Uri).path).toBe('/ws/src/mv.ts');
    expect(String(title)).toContain('moved.ts');
    expect(await diffs.provideTextDocumentContent(right as never)).toBe('new\n');
  });

  it('decides on the text it just read: a file the guard does not vouch for opens nothing', async () => {
    const seen: string[] = [];
    let vouched = false;
    const { diffs, files, opened } = setup(
      [request('per_1', [entry('a.ts', patchOf('a.ts', 'old', 'new'))])],
      new Set(),
      (_id, _index, now) => {
        seen.push(now.state === 'text' ? now.text : now.state);
        return Promise.resolve(vouched);
      },
    );
    // Saved a moment ago: the guard's last state does not know it yet, the text just read does.
    files.set('/ws/a.ts', { state: 'text', text: 'old\n', dirty: false });
    await diffs.openDiff('ses_a', 'per_1', 0);
    expect(opened).toEqual([]);
    expect(seen).toEqual(['old\n']);
    expect(mock.notifications.at(-1)?.message).toBe(
      'Open diff not available: the file changed since the agent proposed this edit, or cannot be checked.',
    );
    const uri = Uri.from(afterParts({ request: 'per_1', index: 0, side: 'after' }, 'a.ts'));
    expect(await diffs.provideTextDocumentContent(uri as never)).toBe(
      'Open diff not available: the file changed since the agent proposed this edit, or cannot be checked.',
    );
    vouched = true;
    expect(await diffs.provideTextDocumentContent(uri as never)).toBe('new\n');
  });
});
