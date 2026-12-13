// SPEC-CHG-09 (FR-CHG-21, FR-PERM-09; #358): what a review card shows of a held edit, and the
// broker's Accept and Reject of it. The host answers only a held request pending in the chat
// editor's session tree, only what the card showed: Accept of a card that does not show the change
// in full needs its confirmation, a file that changed since needs the overwrite confirmation, an
// undecided request (its agent's deny rules not checked yet) waits; every other allow of a held
// request is refused. Reject without feedback sends "The user rejected this change.". Each list is
// tried with 0, 1, n and a very large one.
import { beforeEach, describe, expect, it } from 'vitest';
import type { PermissionReplyBody } from '../../src/api/client';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { MAX_DIFF_CHARS, MAX_DIFF_LINES, MAX_FEEDBACK_LENGTH } from '../../src/chat/protocol';
import { PermissionBroker } from '../../src/permissions/broker';
import {
  fitsDiffBox,
  heldFilesOf,
  heldToolOf,
  REJECTED_DEFAULT,
  REVIEW_LIST_LENGTH,
  REVIEW_PATH_LENGTH,
  reviewListingOf,
} from '../../src/permissions/held';
import { HeldFiles, heldPathOf } from '../../src/review/heldFiles';
import { forwardApply, invertPatch, parsePatch } from '../../src/review/patch';
import type { PermissionRequest } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

const patchOf = (path: string, lines = 1) =>
  [
    `Index: ${path}`,
    '===================================================================',
    `--- ${path}`,
    `+++ ${path}`,
    `@@ -1,${String(lines)} +1,${String(lines)} @@`,
    ...Array.from({ length: lines }, (_, index) => `-old ${String(index)}`),
    ...Array.from({ length: lines }, (_, index) => `+new ${String(index)}`),
    '',
  ].join('\n');

const fileDiff = (path: string, extra: Record<string, unknown> = {}): Json => ({
  file: path,
  patch: patchOf(path),
  status: 'modified',
  additions: 1,
  deletions: 1,
  ...extra,
});

const rawRequest = (
  id: string,
  sessionID: string,
  files?: unknown[],
  extra: Record<string, unknown> = {},
): Json => ({
  id,
  sessionID,
  action: 'edit',
  // OpenCode names every file of the call in `resources` (P1).
  resources:
    files === undefined
      ? ['a.ts']
      : files.flatMap((file) =>
          typeof file === 'object' && file !== null && 'file' in file ? [String(file.file)] : [],
        ),
  save: ['*'],
  source: { type: 'tool', messageID: `msg_${id}`, id: `call_${id}` },
  ...(files === undefined ? {} : { metadata: { files } }),
  ...extra,
});

const asRequest = (raw: Json): PermissionRequest => ({
  id: 'per_x',
  sessionID: 'ses_a',
  action: 'edit',
  resources: [],
  save: [],
  raw,
});

describe('what a review card shows of a held edit', () => {
  it('lists 0, 1, 50 and 1000 files: the first 50, the rest not shown', () => {
    for (const n of [0, 1, 50, 1000]) {
      const files = Array.from({ length: n }, (_, index) => fileDiff(`src/f${String(index)}.ts`));
      const listing = reviewListingOf(asRequest(rawRequest('per_x', 'ses_a', files)));
      expect(listing.files?.length, String(n)).toBe(n);
      expect(listing.listed, String(n)).toBe(Math.min(n, REVIEW_LIST_LENGTH));
      expect(listing.missing, String(n)).toBe(n === 0);
      expect(listing.unshown, String(n)).toBe(n === 0 ? 1 : Math.max(0, n - REVIEW_LIST_LENGTH));
      expect(listing.cut.size, String(n)).toBe(0);
    }
  });

  it('says a request without metadata cannot be shown', () => {
    const listing = reviewListingOf(asRequest(rawRequest('per_x', 'ses_a')));
    expect(listing).toEqual({
      files: undefined,
      listed: 0,
      cut: new Set(),
      lossy: new Set(),
      uncovered: 0,
      unshown: 1,
      missing: true,
    });
  });

  it('does not show in full an empty patch, no path, a long path, 10,000 lines or 1 MB', () => {
    const files = [
      fileDiff('ok.ts'),
      fileDiff('empty.ts', { patch: '' }),
      fileDiff('', { patch: patchOf('x.ts') }),
      fileDiff('a'.repeat(REVIEW_PATH_LENGTH + 1)),
      fileDiff('lines.ts', { patch: patchOf('lines.ts', 5000) }),
      fileDiff('big.ts', { patch: `${'x'.repeat(MAX_DIFF_CHARS + 1)}\n` }),
      fileDiff('a'.repeat(260)),
    ];
    const listing = reviewListingOf(asRequest(rawRequest('per_x', 'ses_a', files)));
    expect([...listing.cut].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(listing.unshown).toBe(5);
  });

  it('reads kind and counts, and defaults what is not usable', () => {
    const files = heldFilesOf(
      asRequest(
        rawRequest('per_x', 'ses_a', [
          fileDiff('a.ts', { status: 'added', additions: 3, deletions: 0 }),
          fileDiff('b.ts', { status: 'renamed', additions: -1, deletions: 1.5 }),
          'not a record',
        ]),
      ),
    );
    expect(files?.map(({ path, kind, added, removed }) => [path, kind, added, removed])).toEqual([
      ['a.ts', 'added', 3, 0],
      ['b.ts', 'modified', 0, 0],
    ]);
  });

  it('names the path a move leaves; a path of resources no file names is not shown', () => {
    const move = (from: string) => fileDiff('moved.txt', { patch: patchOf(from) });
    const request = (files: Json[], resources: string[]): PermissionRequest => ({
      ...asRequest(rawRequest('per_x', 'ses_a', files)),
      resources,
    });
    // A move of `patch` (P1): headed by the old absolute path, named by both in `resources`.
    const moved = request([fileDiff('p.txt'), move('/w/mv.txt')], ['p.txt', 'mv.txt', 'moved.txt']);
    expect(heldFilesOf(moved, '/w')?.map((file) => file.from)).toEqual([undefined, '/w/mv.txt']);
    expect(reviewListingOf(moved, '/w')).toMatchObject({ uncovered: 0, unshown: 0 });
    // Without the session's folder an absolute header still matches its relative path.
    expect(
      heldFilesOf(request([fileDiff('a.ts', { patch: patchOf('/w/a.ts') })], []))?.[0]?.from,
    ).toBeUndefined();
    // A path of resources that no file names: 1 and 50; and an entry that is not a file.
    for (const n of [1, 50]) {
      const extra = Array.from({ length: n }, (_, index) => `gone${String(index)}.txt`);
      const listing = reviewListingOf(request([fileDiff('p.txt')], ['p.txt', ...extra]), '/w');
      expect(listing.uncovered, String(n)).toBe(n);
      expect(listing.unshown, String(n)).toBe(n);
    }
    const junk = reviewListingOf(
      request(
        [fileDiff('p.txt'), 'not a file' as never, 7 as never],
        ['p.txt', '/w/p.txt', './p.txt'],
      ),
      '/w',
    );
    expect(junk).toMatchObject({ uncovered: 2, unshown: 2 });
    // A delete and an add are files of their own, with their kinds.
    const both = reviewListingOf(
      request(
        [fileDiff('del.txt', { status: 'deleted' }), fileDiff('add.txt', { status: 'added' })],
        ['del.txt', 'add.txt'],
      ),
      '/w',
    );
    expect(both.files?.map((file) => file.kind)).toEqual(['deleted', 'added']);
    expect(both.unshown).toBe(0);
    // A moved-from path over 4096 characters is cut.
    const long = reviewListingOf(request([move(`/w/${'a'.repeat(REVIEW_PATH_LENGTH)}`)], []), '/w');
    expect([...long.cut]).toEqual([0]);
  });

  it('a session in a subfolder of a Git repository: paths are relative to the session folder, a file above it is `../x` with an absolute header (#367)', () => {
    // `probes-per-change` P1: `resources` and `file` are relative to the session's folder at any
    // depth, a file above it (inside the repository) is `../x`, one outside the repository is
    // absolute; the patch headers of `patch` are absolute.
    const request = (files: Json[], resources: string[]): PermissionRequest => ({
      ...asRequest(rawRequest('per_x', 'ses_a', files)),
      resources,
    });
    for (const directory of ['/repo/pkg', '/repo/a/b/pkg', '/plain']) {
      const parent = directory.slice(0, directory.lastIndexOf('/')) || '/';
      const above = `${parent === '/' ? '' : parent}/pu.txt`;
      const files = [
        fileDiff('pf.txt', { patch: patchOf(`${directory}/pf.txt`) }),
        // A file above the folder: its path as OpenCode names it, and the header's absolute path.
        fileDiff('../pu.txt', { patch: patchOf(above) }),
        // A file outside the repository: absolute in both.
        fileDiff('/elsewhere/o.txt', { patch: patchOf('/elsewhere/o.txt') }),
        fileDiff('moved.txt', { patch: patchOf(`${directory}/pm.txt`) }),
      ];
      const asked = request(files, [
        'pf.txt',
        '../pu.txt',
        '/elsewhere/o.txt',
        'pm.txt',
        'moved.txt',
      ]);
      expect(
        heldFilesOf(asked, directory)?.map((file) => file.from),
        directory,
      ).toEqual([undefined, undefined, undefined, `${directory}/pm.txt`]);
      expect(reviewListingOf(asked, directory), directory).toMatchObject({
        uncovered: 0,
        unshown: 0,
      });
      // The path the guard reads is the one the call writes.
      expect(heldPathOf('../pu.txt', directory, 'linux')).toBe(above);
      expect(heldPathOf('pf.txt', directory, 'linux')).toBe(`${directory}/pf.txt`);
    }
    // A path of `resources` that names a file above the folder and no file: not shown.
    const orphan = request([fileDiff('p.txt')], ['p.txt', '../gone.txt']);
    expect(reviewListingOf(orphan, '/repo/pkg')).toMatchObject({ uncovered: 1, unshown: 1 });
    // `..` that comes back into the folder is the file inside it.
    expect(
      heldFilesOf(
        request([fileDiff('../pkg/p.txt', { patch: patchOf('/repo/pkg/p.txt') })], []),
        '/repo/pkg',
      )?.[0]?.from,
    ).toBeUndefined();
    // 0, 1 and 50 files above the folder, a name with spaces and non-ASCII characters, and a
    // 260-character relative path.
    const names = (n: number) =>
      Array.from({ length: n }, (_, index) => `../up ${String(index)} ä日.txt`);
    for (const n of [0, 1, 50]) {
      const above = names(n).map((name) =>
        fileDiff(name, { patch: patchOf(`/repo/${name.slice(3)}`) }),
      );
      const listing = reviewListingOf(request(above, names(n)), '/repo/pkg');
      expect(listing.files?.length, String(n)).toBe(n);
      expect(listing.uncovered, String(n)).toBe(0);
      expect(
        listing.files?.every((file) => file.from === undefined),
        String(n),
      ).toBe(true);
    }
    const long = `${'d'.repeat(100)}/${'e'.repeat(100)}/${'f'.repeat(54)}.txt`;
    expect(long).toHaveLength(260);
    const deep = request([fileDiff(long, { patch: patchOf(`/repo/pkg/${long}`) })], [long]);
    expect(heldFilesOf(deep, '/repo/pkg')?.[0]?.from).toBeUndefined();
    expect(reviewListingOf(deep, '/repo/pkg')).toMatchObject({ unshown: 0, uncovered: 0 });
    expect(heldPathOf(long, '/repo/pkg', 'linux')).toBe(`/repo/pkg/${long}`);
  });

  it('does not show in full a file that is not UTF-8 (U+FFFD in its removed lines)', () => {
    const lossy = patchOf('l.txt').replace('-old 0', '-caf\uFFFD');
    const added = patchOf('n.txt').replace('+new 0', '+\uFFFD');
    const listing = reviewListingOf(
      asRequest(
        rawRequest('per_x', 'ses_a', [
          fileDiff('l.txt', { patch: lossy }),
          fileDiff('n.txt', { patch: added }),
        ]),
      ),
    );
    expect([...listing.lossy]).toEqual([0]);
    expect(listing.unshown).toBe(1);
  });

  it('fits the diff box up to its bounds', () => {
    expect(fitsDiffBox('')).toBe(true);
    expect(fitsDiffBox('a\n'.repeat(MAX_DIFF_LINES))).toBe(true);
    expect(fitsDiffBox('a\n'.repeat(MAX_DIFF_LINES + 1))).toBe(false);
  });

  it('names the tool: the call where the store has it, else patch for a diff, else the action', () => {
    const plain = asRequest(rawRequest('per_x', 'ses_a', []));
    expect(heldToolOf(plain, undefined)).toBe('edit');
    expect(heldToolOf(asRequest({ metadata: { diff: 'x', files: [] } }), undefined)).toBe('patch');
    expect(heldToolOf(plain, { name: 'write' } as never)).toBe('write');
    expect(heldToolOf(plain, { name: 'shell' } as never)).toBe('edit');
  });
});

describe('the proposed content of a held file (forwardApply)', () => {
  const parsed = (text: string) => {
    const result = parsePatch(text);
    if (!result.ok || result.value[0] === undefined) throw new Error('no patch');
    return result.value[0];
  };

  it('applies the patch to the file it was made for, and inverts back', () => {
    const file = parsed(patchOf('a.ts', 2));
    expect(forwardApply('old 0\nold 1\n', file)).toMatchObject({
      status: 'applied',
      text: 'new 0\nnew 1\n',
    });
    const back = invertPatch(invertPatch(file));
    expect(back).toEqual(file);
  });

  it('does not apply to a file that changed', () => {
    const file = parsed(patchOf('a.ts', 1));
    expect(forwardApply('something else\n', file).status).not.toBe('applied');
  });

  it('creates a new file from nothing', () => {
    const file = parsed(
      ['--- /dev/null', '+++ b.ts', '@@ -0,0 +1,2 @@', '+one', '+two', ''].join('\n'),
    );
    expect(forwardApply('', file)).toMatchObject({ status: 'applied', text: 'one\ntwo\n' });
  });
});

describe('Accept and Reject of a held edit (PermissionBroker)', () => {
  let store: SessionStore;
  let sent: { requestID: string; body: PermissionReplyBody }[];
  let lines: string[];
  let held: Set<string>;
  let risky: number[];
  let changedFiles: number[];
  let lossyFiles: number[];
  let allowable: boolean;
  const log = {
    debug: (m: string) => lines.push(m),
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
  };

  beforeEach(() => {
    sent = [];
    lines = [];
    held = new Set(['per_1', 'per_cut', 'per_none', 'per_child']);
    risky = [];
    changedFiles = [];
    lossyFiles = [];
    allowable = true;
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.applySnapshot({
      sessions: [
        { id: 'ses_a', time: { created: 1, updated: 1 } },
        { id: 'ses_c', parentID: 'ses_a', time: { created: 1, updated: 1 } },
        { id: 'ses_b', time: { created: 1, updated: 1 } },
      ],
      active: {},
      permissions: [
        rawRequest('per_1', 'ses_a', [fileDiff('a.ts'), fileDiff('b.ts'), fileDiff('c.ts')]),
        rawRequest('per_cut', 'ses_a', [fileDiff('big.ts', { patch: '' })]),
        rawRequest('per_none', 'ses_a'),
        rawRequest('per_child', 'ses_c', [fileDiff('d.ts')]),
        rawRequest('per_free', 'ses_a', [fileDiff('e.ts')]),
        rawRequest('per_other', 'ses_b', [fileDiff('f.ts')]),
      ],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  });

  const broker = () =>
    new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_sessionID: string, requestID: string, body: PermissionReplyBody) => {
          sent.push({ requestID, body });
          return Promise.resolve();
        },
      }),
      log,
      t: format,
      held: (request) => held.has(request.id),
      guard: () =>
        Promise.resolve({ risky, changed: changedFiles, lossy: lossyFiles, untracked: 0 }),
      allowable: () => allowable,
    });

  it('accepts a held edit the card shows in full: once, the note, the log names the ID only', async () => {
    const permissions = broker();
    expect(await permissions.accept('ses_a', 'per_1')).toEqual({ ok: true });
    expect(sent).toEqual([{ requestID: 'per_1', body: { decision: 'once' } }]);
    expect(store.permissionNote('msg_per_1', 'call_per_1')).toBe('accepted');
    expect(lines.some((line) => line.includes('per_1'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/a\.ts|old 0|new 0/);
    permissions.dispose();
  });

  it("accepts a subagent's held edit from the root's chat editor, never from another tree", async () => {
    const permissions = broker();
    expect(await permissions.accept('ses_b', 'per_child')).toEqual({ ok: true });
    expect(sent).toEqual([]);
    expect(await permissions.accept('ses_a', 'per_child')).toEqual({ ok: true });
    expect(sent).toEqual([{ requestID: 'per_child', body: { decision: 'once' } }]);
    permissions.dispose();
  });

  it('refuses Accept of a request that is not held, and any other allow of a held one', async () => {
    const permissions = broker();
    expect((await permissions.accept('ses_a', 'per_free')).ok).toBe(false);
    for (const decision of ['once', 'always'] as const) {
      expect((await permissions.reply('ses_a', 'per_1', decision)).ok, decision).toBe(false);
    }
    expect(sent).toEqual([]);
    permissions.dispose();
  });

  it('refuses Allow all, a session grant, unattended mode and a grant of a held edit', async () => {
    const permissions = new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_s: string, requestID: string, body: PermissionReplyBody) => {
          sent.push({ requestID, body });
          return Promise.resolve();
        },
      }),
      log,
      t: format,
      held: (request) => held.has(request.id),
      grants: { offers: () => true, fits: () => true, grant: () => undefined } as never,
    });
    expect((await permissions.replyAll('ses_a', ['per_1'], 'once')).ok).toBe(false);
    expect((await permissions.replyAll('ses_a', ['per_1', 'per_free'], 'once')).ok).toBe(false);
    expect((await permissions.allowForSession('ses_a', ['per_1'])).ok).toBe(false);
    expect(await permissions.approveUnattended('per_1')).toBe('settled');
    expect(await permissions.approveByGrant('per_1')).toBe('settled');
    expect(sent).toEqual([]);
    permissions.dispose();
  });

  it('refuses Accept when the rule check stops passing while the guard reads the files', async () => {
    let release: (() => void) | undefined;
    const permissions = new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_s: string, requestID: string, body: PermissionReplyBody) => {
          sent.push({ requestID, body });
          return Promise.resolve();
        },
      }),
      log,
      t: format,
      held: (request) => held.has(request.id),
      guard: () =>
        new Promise((resolve) => {
          release = () => resolve({ risky: [], changed: [], lossy: [], untracked: 0 });
        }),
      allowable: () => allowable,
    });
    const accepted = permissions.accept('ses_a', 'per_1');
    await Promise.resolve();
    allowable = false;
    release?.();
    expect((await accepted).ok).toBe(false);
    expect(sent).toEqual([]);
    permissions.dispose();
  });

  it("notes a held edit its agent's rules reject apart from the user's reject", async () => {
    const permissions = broker();
    expect(await permissions.rejectByRule('per_1', 'Denied by the rules.')).toBe('approved');
    expect(store.permissionNote('msg_per_1', 'call_per_1')).toBe('rejected-by-rules');
    permissions.dispose();
  });

  it('notes a held edit of the same step that only went down with it as rejected, not by the rules', async () => {
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1, updated: 1 } }],
      active: {},
      permissions: [
        rawRequest('per_1', 'ses_a', [fileDiff('a.ts')]),
        rawRequest('per_sib', 'ses_a', [fileDiff('g.ts')], {
          source: { type: 'tool', messageID: 'msg_per_1', id: 'call_per_sib' },
        }),
      ],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    held.add('per_sib');
    const permissions = broker();
    expect(await permissions.rejectByRule('per_1', 'Denied by the rules.')).toBe('approved');
    expect(sent).toEqual([
      { requestID: 'per_1', body: { decision: 'reject', message: 'Denied by the rules.' } },
    ]);
    expect(store.permissionNote('msg_per_1', 'call_per_1')).toBe('rejected-by-rules');
    expect(store.permissionNote('msg_per_1', 'call_per_sib')).toBe('rejected');
    permissions.dispose();
  });

  it('asks for the confirmation of a change the card does not show in full, or cannot show', async () => {
    const permissions = broker();
    for (const id of ['per_cut', 'per_none']) {
      expect((await permissions.accept('ses_a', id)).ok, id).toBe(false);
      expect(
        sent.filter((one) => one.requestID === id),
        id,
      ).toEqual([]);
      expect(await permissions.accept('ses_a', id, { unlisted: true }), id).toEqual({ ok: true });
    }
    expect(sent.map((one) => one.requestID)).toEqual(['per_cut', 'per_none']);
    permissions.dispose();
  });

  it('asks for the overwrite confirmation of exactly the files that changed or cannot be checked', async () => {
    const permissions = broker();
    for (const n of [1, 3, 1000]) {
      risky = Array.from({ length: n }, (_, index) => index);
      expect((await permissions.accept('ses_a', 'per_1')).ok, String(n)).toBe(false);
    }
    expect(sent).toEqual([]);
    // The card confirmed file 0; file 1 changed since: refused, the card shows it and asks again.
    risky = [0, 1];
    changedFiles = [1];
    expect(await permissions.accept('ses_a', 'per_1', { overwrite: [0] })).toEqual({
      ok: false,
      error:
        'A file of this change changed since the agent proposed it. Accept on the card and confirm there.',
    });
    // The same count, another set: file 0 restored, file 2 cannot be checked now: its own refusal.
    risky = [2];
    changedFiles = [];
    expect(await permissions.accept('ses_a', 'per_1', { overwrite: [0] })).toEqual({
      ok: false,
      error:
        'A file of this change cannot be checked for changes of yours. Accept on the card and confirm there.',
    });
    // File 2 is not UTF-8 (lossy) and nothing else is missing: the refusal says so.
    lossyFiles = [2];
    expect(await permissions.accept('ses_a', 'per_1', { overwrite: [0] })).toEqual({
      ok: false,
      error:
        'A file of this change is not UTF-8: accepting replaces bytes the card cannot show. Accept on the card and confirm there.',
    });
    // A lossy file and one that cannot be checked: the general refusal.
    risky = [2, 3];
    expect(await permissions.accept('ses_a', 'per_1', { overwrite: [0] })).toEqual({
      ok: false,
      error:
        'A file of this change cannot be checked for changes of yours. Accept on the card and confirm there.',
    });
    risky = [2];
    expect(sent).toEqual([]);
    expect(await permissions.accept('ses_a', 'per_1', { overwrite: [0, 2] })).toEqual({ ok: true });
    expect(sent).toEqual([{ requestID: 'per_1', body: { decision: 'once' } }]);
    permissions.dispose();
  });

  it('refuses Accept when the guard fails: not known, never under-warn', async () => {
    const permissions = new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_s: string, requestID: string, body: PermissionReplyBody) => {
          sent.push({ requestID, body });
          return Promise.resolve();
        },
      }),
      log,
      t: format,
      held: (request) => held.has(request.id),
      guard: () => Promise.reject(new Error('unreadable')),
    });
    expect((await permissions.accept('ses_a', 'per_1')).ok).toBe(false);
    expect(await permissions.accept('ses_a', 'per_1', { overwrite: [0, 1, 2] })).toEqual({
      ok: false,
      error: 'The files of this change could not be checked. Accept it again.',
    });
    expect(sent).toEqual([]);
    permissions.dispose();
  });

  it('waits with Accept until the rule check of the request has passed; Reject goes', async () => {
    const permissions = broker();
    allowable = false;
    expect(
      (await permissions.accept('ses_a', 'per_1', { unlisted: true, overwrite: [0] })).ok,
    ).toBe(false);
    expect(sent).toEqual([]);
    expect(await permissions.reply('ses_a', 'per_1', 'reject')).toEqual({ ok: true });
    expect(sent).toEqual([
      { requestID: 'per_1', body: { decision: 'reject', message: REJECTED_DEFAULT } },
    ]);
    permissions.dispose();
  });

  it('says only Reject goes when the rule check keeps failing', async () => {
    const permissions = new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_sessionID: string, requestID: string, body: PermissionReplyBody) => {
          sent.push({ requestID, body });
          return Promise.resolve();
        },
      }),
      log,
      t: format,
      held: (request) => held.has(request.id),
      guard: () => Promise.resolve({ risky: [], changed: [], lossy: [], untracked: 0 }),
      allowable: () => false,
      checkFailing: () => true,
    });
    expect(await permissions.accept('ses_a', 'per_1', { unlisted: true, overwrite: [0] })).toEqual({
      ok: false,
      error: 'This edit could not be checked against the agent’s rules: only Reject is possible.',
    });
    expect(sent).toEqual([]);
    permissions.dispose();
  });

  it('ignores Accept of a request that went or is not pending', async () => {
    const permissions = broker();
    expect(await permissions.accept('ses_a', 'per_gone')).toEqual({ ok: true });
    expect(sent).toEqual([]);
    permissions.dispose();
  });

  it('rejects with the feedback of 1 and 10,000 characters, or the default without', async () => {
    for (const feedback of ['', 'x', 'y'.repeat(MAX_FEEDBACK_LENGTH)]) {
      sent = [];
      store.applySnapshot({
        sessions: [{ id: 'ses_a', time: { created: 1, updated: 1 } }],
        active: {},
        permissions: [rawRequest('per_1', 'ses_a', [fileDiff('a.ts')])],
        forms: [],
        messages: new Map(),
        inbox: new Map(),
      });
      const permissions = broker();
      expect(
        await permissions.reply('ses_a', 'per_1', 'reject', { message: feedback }),
        feedback.slice(0, 5),
      ).toEqual({
        ok: true,
      });
      expect(sent).toEqual([
        {
          requestID: 'per_1',
          body: { decision: 'reject', message: feedback === '' ? REJECTED_DEFAULT : feedback },
        },
      ]);
      expect(store.permissionNote('msg_per_1', 'call_per_1')).toBe('rejected');
      permissions.dispose();
    }
  });

  it('refuses feedback of 10,001 characters', async () => {
    const permissions = broker();
    const outcome = await permissions.reply('ses_a', 'per_1', 'reject', {
      message: 'z'.repeat(MAX_FEEDBACK_LENGTH + 1),
    });
    expect(outcome.ok).toBe(false);
    expect(sent).toEqual([]);
    permissions.dispose();
  });

  it('marks a held request as waiting for review, once', async () => {
    const permissions = broker();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.permissionNote('msg_per_1', 'call_per_1')).toBe('review-waiting');
    expect(store.permissionNote('msg_per_free', 'call_per_free')).toBeUndefined();
    permissions.dispose();
  });
});

// #368: the real store, the real guard and the broker together. A request the store first listed in
// a snapshot has no baseline, so Accept needs the overwrite confirmation of its files; one it heard
// of live and that is unchanged goes through.
describe('Accept of a request the store first listed in a resync (#368)', () => {
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const asked = (id: string): ApiEvent => {
    const raw = rawRequest(id, 'ses_a', [fileDiff('a.ts')]);
    return { type: 'permission.asked', id: `evt_${id}`, created: 1, data: raw, raw: { data: raw } };
  };

  it('refuses without the confirmation of its files and accepts with it; a live request that did not change goes through', async () => {
    const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    const sent: { requestID: string; body: PermissionReplyBody }[] = [];
    const heldFiles = new HeldFiles({
      store,
      held: () => true,
      read: () => Promise.resolve({ state: 'text', text: 'old 0\n', dirty: false }),
      log: { debug: () => undefined },
    });
    const permissions = new PermissionBroker({
      store,
      client: () => ({
        replyPermission: (_sessionID: string, requestID: string, body: PermissionReplyBody) => {
          sent.push({ requestID, body });
          return Promise.resolve();
        },
      }),
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      t: format,
      held: () => true,
      guard: (request) => heldFiles.check(request),
      allowable: () => true,
    });
    // The resync lists per_late: the file is as the agent saw it, but nobody can tell.
    store.applySnapshot({
      sessions: [{ id: 'ses_a', time: { created: 1, updated: 1 }, location: { directory: '/ws' } }],
      active: {},
      permissions: [rawRequest('per_late', 'ses_a', [fileDiff('a.ts')])],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    store.applyEvent(asked('per_live'));
    await flush();
    expect(heldFiles.state('per_late')).toMatchObject({ unknown: [0], changed: [] });
    expect(heldFiles.state('per_live')).toMatchObject({ unknown: [], changed: [] });

    expect((await permissions.accept('ses_a', 'per_late')).ok).toBe(false);
    expect((await permissions.accept('ses_a', 'per_late', { overwrite: [] })).ok).toBe(false);
    expect(sent).toEqual([]);
    expect(await permissions.accept('ses_a', 'per_late', { overwrite: [0] })).toEqual({ ok: true });
    expect(await permissions.accept('ses_a', 'per_live')).toEqual({ ok: true });
    expect(sent.map((one) => one.requestID)).toEqual(['per_late', 'per_live']);
    permissions.dispose();
    heldFiles.dispose();
  });
});
