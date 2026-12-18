// Review mode "per change" in the review states (SPEC-CHG-06, SPEC-CHG-09, SPEC-CHG-10; FR-CHG-16,
// FR-CHG-11, FR-CHG-21; #359, decision 1 of #18, M5 of review 1 of #365, review 1 of #373): which
// held edits accepted on their cards count as reviewed, the content proof, the marks of the rows,
// the record kept across a reload and in the review record for other windows, and the overlay read
// at the task end. Over-mark, never under-mark.
import * as nodePath from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Json } from '../../src/api/json';
import { REVIEW_LIST_LENGTH, REVIEW_PATH_LENGTH } from '../../src/permissions/held';
import type {
  AssistantMessage,
  FileDiff,
  Message,
  PermissionRequest,
  ServerStatus,
  SessionRecord,
  ToolPart,
} from '../../src/store/model';
import type { IndexedTurn, SavedFiles, StoreChange } from '../../src/store/state';
import {
  type AcceptedCall,
  judgeTurn,
  MAX_ACCEPTED_CALLS,
  MAX_CALL_AGE_MS,
  MAX_CALL_CHARS,
  MAX_CALL_FILES,
  MAX_HISTORY_PAGES,
  MAX_KNOWN_CALLS,
  MAX_MARKED_PATHS,
  MAX_MARK_CHARS,
  MAX_MARKED_TURNS,
  MAX_RECORDED_CHARS,
  MAX_RECORDED_FILES,
  MAX_TURN_MARK_PATHS,
  OVERLAY_TTL_MS,
  PerChangeReview,
  type PerChangeReviewStore,
  proves,
} from '../../src/review/perChangeReview';
import {
  MAX_MARKED_RECORD_TURNS,
  REVIEW_KEY,
  type ReviewState,
  reviewOf,
  type StoredMark,
  stateOf,
  withAccepted,
  withStates,
} from '../../src/review/states';
import { displayStatus } from '../../src/store/status';

const DIR = '/work';

/** A jsdiff patch of a one-line file, as OpenCode's request and result carry it. */
const patchOf = (path: string, line = 'y', old = 'x') =>
  `Index: ${path}\n===================================================================\n--- ${path}\n+++ ${path}\n@@ -1,1 +1,1 @@\n-${old}\n+${line}\n`;

const fileDiff = (path: string, line = 'y', old = 'x'): Json => ({
  file: path,
  patch: patchOf(path, line, old),
  status: 'modified',
  additions: 1,
  deletions: 1,
});

/** A completed edit tool call whose result names these files (`line`: what the result wrote). */
function editCall(
  id: string,
  paths: readonly string[],
  options: {
    name?: string;
    line?: string;
    old?: string;
    status?: ToolPart['status'];
    error?: string;
  } = {},
): ToolPart {
  const name = options.name ?? (paths.length > 1 ? 'patch' : 'edit');
  const part: ToolPart = {
    kind: 'tool',
    id,
    name,
    status: options.status ?? 'completed',
    state: 'done',
    input: { filePath: paths[0] },
    time: {},
  };
  if (name !== 'write')
    part.metadata = { files: paths.map((path) => fileDiff(path, options.line, options.old)) };
  else part.metadata = { truncated: false };
  if (options.error !== undefined) part.error = { type: options.error, message: options.error };
  return part;
}

const tool = (id: string, name: string): ToolPart => ({
  kind: 'tool',
  id,
  name,
  status: 'completed',
  state: 'done',
  input: {},
  time: {},
});

const step = (
  id: string,
  parts: ToolPart[],
  files?: string[],
  complete = true,
  at = 101,
): AssistantMessage => {
  const message: AssistantMessage = {
    kind: 'assistant',
    id,
    parts,
    time: { created: at, completed: at + 1 },
    complete,
    incomplete: false,
  };
  if (files !== undefined) message.files = files;
  return message;
};

/** The record of a card accepted here for `call` of step `msg_<call>` (its request showed `line`). */
const accepted = (
  sessionID: string,
  callID: string,
  paths: readonly string[],
  line = 'y',
  old = 'x',
): AcceptedCall => ({
  sessionID,
  requestID: `per_${callID}`,
  messageID: `msg_${callID}`,
  callID,
  at: 1,
  files: paths.map((path) => ({ path, hash: hashOfPatch(path, line, old) })),
});

/** The hash the record keeps, through the class itself (no second copy of the rule). */
function hashOfPatch(path: string, line: string, old = 'x'): string {
  const review = new PerChangeReview({
    store: fake().store,
    client: () => undefined,
    states: { setStates: () => Promise.resolve(), stateOf: () => 'unreviewed' },
    perChange: () => true,
    log: { debug() {}, info() {}, warn() {} },
  });
  review.accepted(request('ses_x', 'c', [path], line, old));
  const hash = review.acceptedCalls()[0]?.files[0]?.hash ?? '';
  review.dispose();
  return hash;
}

function request(
  sessionID: string,
  callID: string,
  paths: readonly string[],
  line = 'y',
  old = 'x',
  messageID = `msg_${callID}`,
): PermissionRequest {
  return {
    id: `per_${callID}_${messageID}`,
    sessionID,
    action: 'edit',
    resources: [...paths],
    save: ['*'],
    source: { messageID, toolID: callID },
    raw: { metadata: { files: paths.map((path) => fileDiff(path, line, old)) } },
  };
}

const base = {
  reviewed: () => false,
  withdrawn: () => false,
  directory: DIR,
  others: new Set<string>() as ReadonlySet<string>,
  saved: new Set<string>() as ReadonlySet<string>,
  perChange: true,
};

const byCall = (...calls: AcceptedCall[]) =>
  new Map(calls.map((call) => [`${call.messageID}\u0000${call.callID}`, call]));

const paths = (count: number, prefix = 'src/p') =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i)}.ts`);

describe('judgeTurn (decision 1, F8)', () => {
  it.each([0, 1, 5, 50])('accepts %i edits accepted on their cards', (count) => {
    const calls: AcceptedCall[] = [];
    const steps: AssistantMessage[] = [];
    for (let i = 0; i < count; i++) {
      const path = `src/f${String(i)}.ts`;
      calls.push(accepted('ses_a', `c${String(i)}`, [path]));
      steps.push(step(`msg_c${String(i)}`, [editCall(`c${String(i)}`, [path])], [path]));
    }
    steps.push(step('msg_end', [], []));
    const judgement = judgeTurn({ ...base, steps, accepted: byCall(...calls) });
    expect(judgement.accepted.size).toBe(count);
    expect(judgement.writes.size).toBe(count);
    expect(judgement.marks.size).toBe(0);
  });

  it('a patch of 50 files shown in full on one card: all 50 may count', () => {
    const list = paths(REVIEW_LIST_LENGTH);
    const call = acceptedThroughCard('c', list);
    expect(call.partial).toBeUndefined();
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c', [editCall('c', list, { name: 'patch' })], list)],
      accepted: byCall(call),
    });
    expect(judgement.accepted.size).toBe(REVIEW_LIST_LENGTH);
  });

  it('B2: a patch of 1,000 files (950 not listed on the card): none counts, the unlisted ones are written without review', () => {
    const list = paths(1000);
    const call = acceptedThroughCard('c', list);
    expect(call.partial).toBe(true);
    expect(call.files.filter((file) => file.unshown === true)).toHaveLength(950);
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c', [editCall('c', list, { name: 'patch' })], list)],
      accepted: byCall(call),
    });
    expect(judgement.accepted.size).toBe(0);
    expect(judgement.marks.size).toBe(950);
    expect([...(judgement.marks.get('src/p0.ts') ?? [])]).toEqual([]);
    expect([...(judgement.marks.get('src/p999.ts') ?? [])]).toEqual(['withoutReview']);
  });

  it('B2: a cut path or a file that is not UTF-8 on the card: none of the call counts', () => {
    const long = `${'d/'.repeat(REVIEW_PATH_LENGTH)}a.ts`;
    const cut = acceptedThroughCard('c1', ['a.ts', long]);
    expect(cut.partial).toBe(true);
    // The cut path is not kept (the call's result names it).
    expect(cut.files.map((file) => file.path)).toEqual(['a.ts']);
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts', long], { name: 'patch' })], ['a.ts'])],
      accepted: byCall(cut),
    });
    expect(judgement.accepted.size).toBe(0);
    expect([...(judgement.marks.get('a.ts') ?? [])]).toEqual([]);

    const lossy = acceptedThroughCard('c2', ['b.ts'], '�');
    expect(lossy.partial).toBe(true);
    expect(
      judgeTurn({
        ...base,
        steps: [step('msg_c2', [editCall('c2', ['b.ts'], { old: '�' })], ['b.ts'])],
        accepted: byCall(lossy),
      }).accepted.size,
    ).toBe(0);
  });

  it('a file of 2 accepted edits, then a shell call that wrote it: unreviewed, changed after you accepted it', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_c2', [editCall('c2', ['a.ts'], { line: 'z', old: 'y' })], ['a.ts']),
        step('msg_sh', [tool('sh', 'bash')], ['a.ts']),
      ],
      accepted: byCall(
        accepted('ses_a', 'c1', ['a.ts']),
        accepted('ses_a', 'c2', ['a.ts'], 'z', 'y'),
      ),
    });
    expect([...judgement.accepted]).toEqual([]);
    expect([...(judgement.marks.get('a.ts') ?? [])]).toEqual(['afterAccept']);
  });

  it('2 accepted edits of one file: both patches, in order, for the content proof', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_c2', [editCall('c2', ['a.ts'], { line: 'z', old: 'y' })], ['a.ts']),
      ],
      accepted: byCall(
        accepted('ses_a', 'c1', ['a.ts']),
        accepted('ses_a', 'c2', ['a.ts'], 'z', 'y'),
      ),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
    expect(judgement.writes.get('a.ts')).toEqual([patchOf('a.ts'), patchOf('a.ts', 'z', 'y')]);
  });

  it('a shell call whose step names other files leaves the accepted file accepted', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_sh', [tool('sh', 'bash')], ['b.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
  });

  it('m4: a shell call in the step of the accepted edit: not known, unreviewed, no mark', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts']), tool('sh', 'bash')], ['a.ts'])],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
    expect(judgement.marks.size).toBe(0);
  });

  it('m4: another writer before the Accept: unreviewed, not "changed after you accepted it"', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_sh', [tool('sh', 'bash')], ['a.ts']),
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
    expect(judgement.marks.size).toBe(0);
  });

  it('a step with a tool of unknown files and no snapshot: nothing counts', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_x', [tool('m', 'mcp_tool')]),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it('a subagent call in a step that names the file: unreviewed', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_sub', [tool('s', 'subagent')], ['a.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it('a formatter: the result differs from the card, changed by formatter', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'], { line: 'Y' })], ['a.ts'])],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'], 'y')),
    });
    expect(judgement.accepted.size).toBe(0);
    expect([...(judgement.marks.get('a.ts') ?? [])]).toEqual(['formatter']);
  });

  it('a result that names a file the card did not show: unreviewed, changed by formatter', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts', 'b.ts'], { name: 'patch' })], ['a.ts', 'b.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
    expect([...(judgement.marks.get('b.ts') ?? [])]).toEqual(['formatter']);
  });

  it('a write accepted on its card: no result to compare, unreviewed (decision 1)', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'], { name: 'write' })], ['a.ts'])],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it('a call the record keeps in part (past its file cap): unreviewed', () => {
    const call = { ...accepted('ses_a', 'c1', ['a.ts']), partial: true as const };
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])],
      accepted: byCall(call),
    });
    expect(judgement.accepted.size).toBe(0);
  });

  it.each([0, 1, 5, 50])('marks %i bypassed calls written without review', (count) => {
    const steps = Array.from({ length: count }, (_, i) =>
      step(
        `msg_b${String(i)}`,
        [editCall(`b${String(i)}`, [`b${String(i)}.ts`])],
        [`b${String(i)}.ts`],
      ),
    );
    const judgement = judgeTurn({ ...base, steps, accepted: new Map() });
    expect(judgement.accepted.size).toBe(0);
    expect(judgement.marks.size).toBe(count);
    for (const marks of judgement.marks.values()) expect([...marks]).toEqual(['withoutReview']);
  });

  it('M4.1: a call answered once without a card here (another window, unattended, a session grant, Allow once) is marked; a card accepted here is not', () => {
    const steps = [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])];
    const marked = judgeTurn({ ...base, steps, accepted: new Map() });
    expect([...(marked.marks.get('a.ts') ?? [])]).toEqual(['withoutReview']);
    const reviewed = judgeTurn({
      ...base,
      reviewed: (messageID, callID) => messageID === 'msg_c1' && callID === 'c1',
      steps,
      accepted: new Map(),
    });
    expect(reviewed.accepted.size).toBe(0);
    expect(reviewed.marks.size).toBe(0);
  });

  it('m3: a call ID used again in another step is another call', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_x', [editCall('c1', ['b.ts'])], ['b.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
    expect([...(judgement.marks.get('b.ts') ?? [])]).toEqual(['withoutReview']);
  });

  it('m5: an edit without a card that failed `aborted` counts as a writer unless its held request was withdrawn', () => {
    const steps = [
      step(
        'msg_c1',
        [editCall('c1', ['a.ts']), editCall('c2', ['b.ts'], { status: 'error', error: 'aborted' })],
        ['a.ts'],
      ),
    ];
    const accept = byCall(accepted('ses_a', 'c1', ['a.ts']));
    expect(judgeTurn({ ...base, steps, accepted: accept }).accepted.size).toBe(0);
    expect([
      ...judgeTurn({
        ...base,
        withdrawn: (_, callID) => callID === 'c2',
        steps,
        accepted: accept,
      }).accepted,
    ]).toEqual(['a.ts']);
  });

  it('outside "per change" an edit without a card is not marked', () => {
    const judgement = judgeTurn({
      ...base,
      perChange: false,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])],
      accepted: new Map(),
    });
    expect(judgement.marks.size).toBe(0);
  });

  it('a later step whose files name a path no accepted call of it wrote: unreviewed', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_r', [tool('r', 'read')], ['a.ts']),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.accepted.size).toBe(0);
    expect([...(judgement.marks.get('a.ts') ?? [])]).toEqual(['afterAccept']);
  });

  it('a rejected edit in the step (the cascade) wrote nothing: the accepted one counts', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [
        step(
          'msg_c1',
          [
            editCall('c1', ['a.ts']),
            editCall('c2', ['b.ts'], { status: 'error', error: 'permission.rejected' }),
          ],
          ['a.ts'],
        ),
      ],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
  });

  it('another session of the tree wrote the file, or the user saved it: unreviewed, no mark', () => {
    const steps = [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])];
    const accept = byCall(accepted('ses_a', 'c1', ['a.ts']));
    for (const input of [
      { others: new Set(['a.ts']) },
      { others: 'all' as const },
      { saved: new Set(['a.ts']) },
      { saved: 'all' as const },
    ]) {
      const judgement = judgeTurn({ ...base, ...input, steps, accepted: accept });
      expect(judgement.accepted.size).toBe(0);
      expect(judgement.marks.size).toBe(0);
    }
  });

  it('a step that did not end: nothing counts', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'], false)],
      accepted: byCall(accepted('ses_a', 'c1', ['a.ts'])),
    });
    expect(judgement.complete).toBe(false);
    expect(judgement.accepted.size).toBe(0);
  });

  it('absolute paths of the session folder compare with the steps’ relative files', () => {
    const judgement = judgeTurn({
      ...base,
      steps: [step('msg_c1', [editCall('c1', [`${DIR}/a.ts`])], ['a.ts'])],
      accepted: byCall({
        ...accepted('ses_a', 'c1', []),
        files: [{ path: 'a.ts', hash: hashOfPatch(`${DIR}/a.ts`, 'y') }],
      }),
    });
    expect([...judgement.accepted]).toEqual(['a.ts']);
  });
});

describe('proves (M1: the content proof)', () => {
  const whole = (line: string, old = 'x'): FileDiff => fileDiff('a.ts', line, old) as never;

  it('the turn’s diff is what the accepted patches give: proven', () => {
    expect(proves(whole('y'), [patchOf('a.ts')])).toBe(true);
    // Two accepted edits in order.
    expect(proves(whole('z'), [patchOf('a.ts'), patchOf('a.ts', 'z', 'y')])).toBe(true);
  });

  it('a writer outside the tree (another chat, a terminal, git) changed it too: not proven', () => {
    expect(proves(whole('w'), [patchOf('a.ts')])).toBe(false);
    expect(proves(whole('y', 'q'), [patchOf('a.ts')])).toBe(false);
  });

  const hunk = (path: string, header: string, lines: string) =>
    `Index: ${path}\n===================================================================\n--- ${path}\n+++ ${path}\n${header}\n${lines}`;

  it('m8: a file created in the turn: proven from an empty start', () => {
    const created: FileDiff = {
      file: 'n.ts',
      patch: hunk('n.ts', '@@ -0,0 +1,2 @@', '+one\n+two\n'),
      status: 'added',
      additions: 2,
      deletions: 0,
    };
    expect(proves(created, [hunk('n.ts', '@@ -0,0 +1,2 @@', '+one\n+two\n')])).toBe(true);
    expect(proves(created, [hunk('n.ts', '@@ -0,0 +1,1 @@', '+one\n')])).toBe(false);
  });

  it('m8: CRLF counts as part of each line: the same CRLF edit is proven, an EOL-only change is not', () => {
    const crlf: FileDiff = {
      file: 'a.ts',
      patch: hunk('a.ts', '@@ -1,1 +1,1 @@', '-x\r\n+y\r\n'),
      status: 'modified',
      additions: 1,
      deletions: 1,
    };
    expect(proves(crlf, [hunk('a.ts', '@@ -1,1 +1,1 @@', '-x\r\n+y\r\n')])).toBe(true);
    // The card wrote `y` with LF; something turned it into CRLF.
    const eol: FileDiff = { ...crlf, patch: hunk('a.ts', '@@ -1,1 +1,1 @@', '-x\n+y\r\n') };
    expect(proves(eol, [patchOf('a.ts')])).toBe(false);
  });

  it('m8: a hunk at an offset is proven when the whole text matches; patches in the wrong order are not', () => {
    const whole: FileDiff = {
      file: 'a.ts',
      patch: hunk('a.ts', '@@ -1,6 +1,6 @@', ' a\n b\n c\n d\n-x\n+z\n e\n'),
      status: 'modified',
      additions: 1,
      deletions: 1,
    };
    // The calls' hunks name line 3; their lines are at 4 to 6.
    const first = hunk('a.ts', '@@ -3,3 +3,3 @@', ' d\n-x\n+y\n e\n');
    const second = hunk('a.ts', '@@ -3,3 +3,3 @@', ' d\n-y\n+z\n e\n');
    expect(proves(whole, [first, second])).toBe(true);
    expect(proves(whole, [second, first])).toBe(false);
    expect(proves(whole, [first])).toBe(false);
    // A hunk without context at the start of the file is pinned there (no fuzz): not proven.
    expect(proves(whole, [hunk('a.ts', '@@ -1,1 +1,1 @@', '-x\n+z\n')])).toBe(false);
  });

  it('known limit: a foreign write undone inside the turn is not seen (the row shows what the cards showed)', () => {
    // The file went x -> y (the card) -> w (a terminal) -> y (undone): the turn's diff is x -> y.
    expect(proves(whole('y'), [patchOf('a.ts')])).toBe(true);
  });

  it('no diff, no patch, a binary file, a deleted file: not proven', () => {
    expect(proves(undefined, [patchOf('a.ts')])).toBe(false);
    expect(proves(whole('y'), [])).toBe(false);
    expect(
      proves({ file: 'a.ts', patch: '', status: 'modified', additions: 0, deletions: 0 }, [
        patchOf('a.ts'),
      ]),
    ).toBe(false);
    expect(
      proves(
        {
          file: 'a.ts',
          patch: 'Index: a.ts\n===\n--- a.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x\n',
          status: 'deleted',
          additions: 0,
          deletions: 1,
        },
        [patchOf('a.ts')],
      ),
    ).toBe(false);
  });
});

describe('withAccepted (the overlay)', () => {
  it('adds accepted where the record has no entry, never over a discarded one', () => {
    const review = reviewOf({
      'vscodeExt.review': { turns: { msg_t: { at: 1, files: { 'b.ts': 'discarded' } } } },
    });
    const out = withAccepted(
      review,
      new Map([['msg_t', { at: 1, paths: new Set(['a.ts', 'b.ts']) }]]),
    );
    expect(out.turns.msg_t?.files['a.ts']).toBe('accepted');
    expect(out.turns.msg_t?.files['b.ts']).toBe('discarded');
    expect(review.turns.msg_t?.files['a.ts']).toBeUndefined();
    expect(withAccepted(review, undefined)).toBe(review);
    expect(withAccepted(review, new Map())).toBe(review);
  });
});

describe('the review record (m2, M4: `ifAbsent` and the marks of a turn)', () => {
  const marksOfTurn = (metadata: Json | undefined, turn: string) =>
    reviewOf(metadata).turns[turn]?.marks;

  it('an `accepted` set if absent never replaces a state, a plain one does', () => {
    const metadata = {
      [REVIEW_KEY]: { turns: { msg_t: { at: 1, files: { 'a.ts': 'discarded' } } } },
    };
    const next = withStates(
      metadata,
      new Map([
        [
          'msg_t',
          {
            at: 1,
            files: new Map<string, ReviewState>([
              ['a.ts', 'accepted'],
              ['b.ts', 'accepted'],
            ]),
            ifAbsent: new Set(['a.ts', 'b.ts']),
          },
        ],
      ]),
      1_000,
    );
    expect(reviewOf(next).turns.msg_t?.files).toEqual({ 'a.ts': 'discarded', 'b.ts': 'accepted' });
  });

  it('marks are only added, read back, and kept on a turn without states', () => {
    const one = withStates(
      {},
      new Map([['msg_t', { at: 1, files: new Map(), marks: new Set<StoredMark>(['formatter']) }]]),
      1_000,
    );
    expect(marksOfTurn(one, 'msg_t')).toEqual(['formatter']);
    const two = withStates(
      one ?? {},
      new Map([
        ['msg_t', { at: 1, files: new Map(), marks: new Set<StoredMark>(['withoutReview']) }],
      ]),
      1_000,
    );
    expect(marksOfTurn(two, 'msg_t')).toEqual(['withoutReview', 'formatter']);
    // Nothing new: no write.
    expect(
      withStates(
        two ?? {},
        new Map([
          ['msg_t', { at: 1, files: new Map(), marks: new Set<StoredMark>(['formatter']) }],
        ]),
        1_000,
      ),
    ).toBeUndefined();
    // A value this version cannot read goes back as it came.
    const odd = { [REVIEW_KEY]: { turns: { msg_t: { at: 1, files: {}, marks: ['later'] } } } };
    expect(reviewOf(odd).turns.msg_t?.marks).toBeUndefined();
  });

  it(`at most ${String(MAX_MARKED_RECORD_TURNS)} turns keep marks; the oldest lose theirs`, () => {
    let metadata: Json = {};
    for (let i = 0; i <= MAX_MARKED_RECORD_TURNS; i++) {
      metadata =
        withStates(
          metadata,
          new Map([
            [
              `msg_${String(i).padStart(4, '0')}`,
              { at: i, files: new Map(), marks: new Set<StoredMark>(['withoutReview']) },
            ],
          ]),
          10_000,
        ) ?? metadata;
    }
    const turns = reviewOf(metadata).turns;
    expect(Object.values(turns).filter((turn) => turn.marks !== undefined)).toHaveLength(
      MAX_MARKED_RECORD_TURNS,
    );
    expect(turns.msg_0000).toBeUndefined();
  });
});

describe('displayStatus (F10)', () => {
  const flags = new Set<'review'>();
  it('a held edit waits for review; a shell request of the same session still asks first', () => {
    const input = { server: 'busy' as const, outcome: undefined, pendingForms: 0, flags };
    expect(displayStatus({ ...input, pendingPermissions: 0, heldEdits: 1 })).toBe('waiting-review');
    expect(displayStatus({ ...input, pendingPermissions: 1, heldEdits: 1 })).toBe(
      'waiting-permission',
    );
    expect(displayStatus({ ...input, pendingPermissions: 0, heldEdits: 0 })).toBe('working');
    expect(displayStatus({ ...input, pendingPermissions: 0, pendingForms: 1, heldEdits: 1 })).toBe(
      'waiting-answer',
    );
  });
});

// The class, with a fake store and a fake history.

interface Fake {
  store: PerChangeReviewStore;
  sessions: Map<string, SessionRecord>;
  status: Map<string, ServerStatus>;
  messages: Map<string, Message[]>;
  open: Set<string>;
  turns: Map<string, IndexedTurn[]>;
  resync: Map<string, SavedFiles>;
  fire(change: Partial<StoreChange>): void;
}

function fake(): Fake {
  const sessions = new Map<string, SessionRecord>();
  const status = new Map<string, ServerStatus>();
  const messages = new Map<string, Message[]>();
  const open = new Set<string>();
  const turns = new Map<string, IndexedTurn[]>();
  const resync = new Map<string, SavedFiles>();
  const listeners = new Set<(change: StoreChange) => void>();
  const children = (id: string) => [...sessions.values()].filter((one) => one.parentID === id);
  const store: PerChangeReviewStore = {
    session: (id) => sessions.get(id),
    sessions: () => [...sessions.values()],
    serverStatus: (id) => status.get(id) ?? 'idle',
    messages: (id) => messages.get(id) ?? [],
    isOpen: (id) => open.has(id),
    reviewTurns: (id) => turns.get(id) ?? [],
    resyncSaves: (id) => resync.get(id),
    ancestry: (id) => {
      const chain: string[] = [];
      let current: string | undefined = id;
      while (current !== undefined && !chain.includes(current)) {
        chain.push(current);
        current = sessions.get(current)?.parentID;
      }
      return chain;
    },
    descendants: (id) => {
      const found: { id: string; depth: number }[] = [];
      const walk = (parent: string, depth: number) => {
        for (const child of children(parent)) {
          found.push({ id: child.id, depth });
          walk(child.id, depth + 1);
        }
      };
      walk(id, 1);
      return found;
    },
    onDidChange: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
  const fire = (change: Partial<StoreChange>) => {
    const full: StoreChange = {
      kinds: new Set(),
      sessionIDs: new Set(),
      reset: false,
      withdrawn: { permissions: [], forms: [] },
      settled: [],
      settledForms: [],
      filesystem: [],
      committed: [],
      stepped: [],
      ...change,
    };
    for (const listener of [...listeners]) listener(full);
  };
  return { store, sessions, status, messages, open, turns, resync, fire };
}

const session = (id: string, parentID?: string): SessionRecord => ({
  id,
  ...(parentID === undefined ? {} : { parentID }),
  directory: DIR,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  archived: false,
  metadata: {},
  time: { created: 1, updated: 1_000 },
});

const userMessage = (id: string, at = 100): Message => ({
  kind: 'user',
  id,
  text: 'go',
  time: { created: at },
});

const indexed = (id: string, list: string[], at = 100): IndexedTurn => ({
  id,
  at,
  open: false,
  paths: new Set(list),
  more: 0,
  steps: new Set(),
});

/** The durable record of a turn: its user message, its steps (each one edit call), the idle record. */
function durable(
  turn: string,
  calls: { id: string; paths: string[]; line?: string; name?: string }[],
  at = 100,
): Json[] {
  const out: Json[] = [{ id: turn, type: 'user', text: 'go', time: { created: at } }];
  calls.forEach((call, index) => {
    out.push({
      id: `msg_${call.id}`,
      type: 'assistant',
      time: { created: at + index + 1, completed: at + index + 2 },
      snapshot: { files: call.paths },
      content: [
        {
          type: 'tool',
          id: call.id,
          name: call.name ?? 'edit',
          state: {
            status: 'completed',
            input: { filePath: call.paths[0] },
            metadata: { files: call.paths.map((path) => fileDiff(path, call.line)) },
          },
        },
      ],
    });
  });
  out.push({ id: `idle_${turn}`, type: 'idle', time: { created: at + 100 } });
  // Newest first, as OpenCode lists a page.
  return out.reverse();
}

/** The record of a card accepted through the class (`reviewListingOf` decides what it showed). */
function acceptedThroughCard(callID: string, list: readonly string[], old = 'x'): AcceptedCall {
  const review = new PerChangeReview({
    store: fake().store,
    client: () => undefined,
    states: { setStates: () => Promise.resolve(), stateOf: () => 'unreviewed' },
    perChange: () => true,
    log: { debug() {}, info() {}, warn() {} },
  });
  review.accepted(request('ses_a', callID, list, 'y', old));
  const [call] = review.acceptedCalls();
  review.dispose();
  if (!call) throw new Error('not recorded');
  return call;
}

interface Harness {
  f: Fake;
  review: PerChangeReview;
  writes: { sessionID: string; turn: string; files: Map<string, ReviewState> }[];
  /** Every turn whose marks went into the record (`setMarks`), in order. */
  marked: string[];
  /** The history pages read. */
  reads: { count: number };
  saved: { value: Json | undefined };
  pages: Map<string, Json[]>;
  fail: { next: boolean };
  /** The whole diff of a path in a turn; default: `x` to `y`. */
  whole: Map<string, Json | undefined>;
  flush(): Promise<void>;
  idle(id: string): void;
}

function harness(
  options: {
    persisted?: Json;
    perChange?: (id: string) => boolean;
    now?: () => number;
    /** A store shared with another window (the server's state). */
    f?: Fake;
    /** The whole diffs are in the manager's cache (default), or only read. */
    cached?: boolean;
    /** No workspace state (the cap tests that save thousands of times). */
    persist?: false;
  } = {},
): Harness {
  const f = options.f ?? fake();
  const writes: Harness['writes'] = [];
  const saved: Harness['saved'] = { value: options.persisted };
  const pages = new Map<string, Json[]>();
  const fail = { next: false };
  const marked: string[] = [];
  const reads = { count: 0 };
  const whole = new Map<string, Json | undefined>();
  const now = options.now ?? (() => 50);
  const write = (
    sessionID: string,
    turn: string,
    files: ReadonlyMap<string, ReviewState>,
    extra: { ifAbsent?: ReadonlySet<string>; marks?: ReadonlySet<StoredMark> },
  ) => {
    const record = f.sessions.get(sessionID);
    if (!record) return;
    const next = withStates(
      record.metadata ?? {},
      new Map([[turn, { at: 100, files, ...extra }]]),
      now(),
    );
    if (next !== undefined) f.sessions.set(sessionID, { ...record, metadata: next });
  };
  // Only `get` is read (`proves`).
  const wholeOf = (turn: string): ReadonlyMap<string, FileDiff> =>
    ({
      get: (path: string) =>
        (whole.has(`${turn}\u0000${path}`) ? whole.get(`${turn}\u0000${path}`) : fileDiff(path)) as
          FileDiff | undefined,
    }) as unknown as ReadonlyMap<string, FileDiff>;
  const review = new PerChangeReview({
    store: f.store,
    client: () => ({
      messagePage: (sessionID: string, page?: { cursor?: string }) => {
        reads.count++;
        const all = pages.get(sessionID) ?? [];
        const from = page?.cursor === undefined ? 0 : Number(page.cursor);
        const messages = all.slice(from, from + 50);
        return Promise.resolve(
          from + 50 < all.length ? { messages, older: String(from + 50) } : { messages },
        );
      },
    }),
    states: {
      setStates: (sessionID, turn, files, opts) => {
        if (fail.next) {
          fail.next = false;
          return Promise.reject(new Error('offline'));
        }
        writes.push({ sessionID, turn, files: new Map(files) });
        write(sessionID, turn, files, opts?.ifAbsent ? { ifAbsent: new Set(files.keys()) } : {});
        return Promise.resolve();
      },
      setMarks: (sessionID, turn, marks) => {
        marked.push(`${sessionID}\u0000${turn}`);
        write(sessionID, turn, new Map(), { marks: new Set(marks) });
        return Promise.resolve();
      },
      stateOf: (sessionID, turn, path) =>
        stateOf(reviewOf(f.sessions.get(sessionID)?.metadata), turn, path, undefined),
      cachedWhole: (_, turn) => (options.cached === false ? undefined : wholeOf(turn)),
      wholeFiles: (_, turn) => Promise.resolve(wholeOf(turn)),
    },
    perChange: options.perChange ?? (() => true),
    ...(options.persist === false
      ? {}
      : {
          persist: {
            load: () => saved.value,
            save: (value: Json) => {
              saved.value = value;
            },
          },
        }),
    log: { debug() {}, info() {}, warn() {} },
    defer: (run) => run(),
    now,
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const idle = (id: string) => f.fire({ kinds: new Set(['status']), sessionIDs: new Set([id]) });
  return { f, review, writes, saved, pages, fail, whole, flush, idle, marked, reads };
}

/** This window's own marks of a turn, as the workspace state keeps them (no turn flags). */
function localMarks(h: Harness, turn: string): Record<string, string[]> | undefined {
  const value = h.saved.value as { marks?: { t: string; m: Record<string, string[]> }[] };
  return value.marks?.find((one) => one.t === turn)?.m;
}

/** A root session with an open chat whose turn `msg_t` has these steps. */
function rootTurn(h: Harness, steps: AssistantMessage[], list: string[]): void {
  h.f.sessions.set('ses_a', session('ses_a'));
  h.f.open.add('ses_a');
  h.f.turns.set('ses_a', [indexed('msg_t', list)]);
  h.f.messages.set('ses_a', [userMessage('msg_t'), ...steps]);
}

describe('PerChangeReview', () => {
  it('records an Accept before the reply and takes it back when the reply did not go', () => {
    const { review, saved } = harness();
    review.accepted(request('ses_a', 'c1', ['a.ts']));
    expect(review.acceptedCalls()).toHaveLength(1);
    expect(JSON.stringify(saved.value)).not.toContain('@@');
    review.forget(request('ses_a', 'c1', ['a.ts']));
    expect(review.acceptedCalls()).toHaveLength(0);
  });

  it(`keeps at most ${String(MAX_ACCEPTED_CALLS)} accepted calls, the oldest go first`, () => {
    const { review } = harness({ persist: false });
    for (let i = 0; i <= MAX_ACCEPTED_CALLS; i++)
      review.accepted(request('ses_a', `c${String(i)}`, ['a.ts']));
    const calls = review.acceptedCalls();
    expect(calls).toHaveLength(MAX_ACCEPTED_CALLS);
    expect(calls[0]?.callID).toBe('c1');
  });

  it(`keeps at most ${String(MAX_CALL_FILES)} files of one call; such a call counts in part only`, () => {
    const { review } = harness();
    review.accepted(request('ses_a', 'c1', paths(MAX_CALL_FILES + 5, 'f')));
    const [call] = review.acceptedCalls();
    expect(call?.files).toHaveLength(MAX_CALL_FILES);
    expect(call?.partial).toBe(true);
  });

  it(`m1: at most ${String(MAX_RECORDED_FILES)} files of all calls, and none older than a week after a reload`, () => {
    const { review, saved } = harness();
    for (let i = 0; i < MAX_RECORDED_FILES / MAX_CALL_FILES + 1; i++)
      review.accepted(request('ses_a', `c${String(i)}`, paths(MAX_CALL_FILES, `d${String(i)}/`)));
    const calls = review.acceptedCalls();
    expect(calls.reduce((n, call) => n + call.files.length, 0)).toBeLessThanOrEqual(
      MAX_RECORDED_FILES,
    );
    expect(calls[0]?.callID).toBe('c1');
    const later = harness({ persisted: saved.value, now: () => 50 + MAX_CALL_AGE_MS + 1 });
    expect(later.review.acceptedCalls()).toEqual([]);
  });

  it(`m1: at most ${String(MAX_CALL_CHARS)} characters of one call (it then counts in part) and ${String(MAX_RECORDED_CHARS)} of all calls`, () => {
    const charsOf = (call: AcceptedCall) =>
      call.files.reduce((sum, file) => sum + file.path.length + file.hash.length, 0);
    const { review } = harness({ persist: false });
    review.accepted(request('ses_a', 'big', paths(600, `${'d/'.repeat(1000)}`)));
    const [big] = review.acceptedCalls();
    expect(big?.partial).toBe(true);
    expect(big?.files.length).toBeLessThan(600);
    expect(charsOf(big!)).toBeLessThanOrEqual(MAX_CALL_CHARS);
    // 5 calls of about 0.9 MiB each: the oldest go.
    for (let i = 0; i < 5; i++)
      review.accepted(
        request('ses_a', `c${String(i)}`, paths(450, `${String(i)}/${'d/'.repeat(1000)}`)),
      );
    const calls = review.acceptedCalls();
    expect(calls.reduce((sum, call) => sum + charsOf(call), 0)).toBeLessThanOrEqual(
      MAX_RECORDED_CHARS,
    );
    expect(calls.map((call) => call.callID)).toEqual(['c1', 'c2', 'c3', 'c4']);
  });

  it('judges a turn at its end from the store and writes its accepted states (one write, if absent)', async () => {
    const h = harness();
    rootTurn(
      h,
      [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_b1', [editCall('b1', ['b.ts'])], ['b.ts']),
      ],
      ['a.ts', 'b.ts'],
    );
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([
      { sessionID: 'ses_a', turn: 'msg_t', files: new Map([['a.ts', 'accepted']]) },
    ]);
    expect(h.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
    // This window's own marks name only the bypass; it goes by them, not by the turn flag below.
    expect(h.review.marksOf('ses_a', 'msg_t')('a.ts')).toBeUndefined();
    expect(localMarks(h, 'msg_t')).toEqual({ 'b.ts': ['withoutReview'] });
    // The marks of the turn are in the review record too, for other windows.
    expect(reviewOf(h.f.sessions.get('ses_a')?.metadata).turns.msg_t?.marks).toEqual([
      'withoutReview',
    ]);
    // The record of the turn goes once its states are written.
    expect(h.review.acceptedCalls()).toHaveLength(0);
  });

  it('M1: a writer outside the tree changed the accepted file in the turn: not accepted, no mark', async () => {
    const h = harness();
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.whole.set('msg_t\u0000a.ts', fileDiff('a.ts', 'terminal'));
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(h.review.marksOf('ses_a', 'msg_t')('a.ts')).toBeUndefined();
  });

  it('m2: a Discard set while the judgement ran is kept', async () => {
    const h = harness();
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.f.sessions.set('ses_a', {
      ...session('ses_a'),
      metadata: { [REVIEW_KEY]: { turns: { msg_t: { at: 100, files: { 'a.ts': 'discarded' } } } } },
    });
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(reviewOf(h.f.sessions.get('ses_a')?.metadata).turns.msg_t?.files['a.ts']).toBe(
      'discarded',
    );
  });

  it('a rejected edit gives no row and no state', async () => {
    const h = harness();
    rootTurn(
      h,
      [
        step(
          'msg_c1',
          [editCall('c1', ['a.ts'], { status: 'error', error: 'permission.rejected' })],
          [],
        ),
      ],
      [],
    );
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(h.review.marksOf('ses_a', 'msg_t')('a.ts')).toBeUndefined();
  });

  it('settle at the task end: the overlay reads accepted at once, until the record shows it', () => {
    const h = harness();
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.fail.next = true;
    h.review.settle('ses_a');
    const empty = reviewOf({});
    expect([...(h.review.overlay('ses_a', empty)?.get('msg_t')?.paths ?? [])]).toEqual(['a.ts']);
    expect(h.review.overlaid(['ses_a'])).toBe(true);
    // A write about to send it counts as written (its `done` goes or fails with it).
    const sent = reviewOf({
      [REVIEW_KEY]: { turns: { msg_t: { at: 100, files: { 'a.ts': 'accepted' } } } },
    });
    expect(h.review.overlaid(['ses_a'], { ses_a: sent })).toBe(false);
    expect(h.review.overlaid(['ses_a'])).toBe(true);
  });

  it('settle waits for the whole diff when the manager does not hold it yet; the scan judges it right after', async () => {
    const h = harness({ cached: false });
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.review.settle('ses_a');
    expect(h.review.overlaid(['ses_a'])).toBe(false);
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toHaveLength(1);
  });

  it(`a written overlay that the record never shows goes after ${String(OVERLAY_TTL_MS)} ms`, async () => {
    let now = 50;
    const h = harness({ now: () => now });
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.review.settle('ses_a');
    await h.flush();
    const empty = reviewOf({});
    expect(h.review.overlay('ses_a', empty)).toBeDefined();
    now += OVERLAY_TTL_MS + 1;
    expect(h.review.overlay('ses_a', empty)).toBeUndefined();
  });

  it('a write that fails drops the overlay and keeps the records for the next try', async () => {
    const h = harness();
    const changed = vi.fn();
    h.review.onDidChange(changed);
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.fail.next = true;
    h.review.settle('ses_a');
    await h.flush();
    expect(h.review.overlaid(['ses_a'])).toBe(false);
    expect(h.review.acceptedCalls()).toHaveLength(1);
    expect(changed).toHaveBeenCalledWith('ses_a');
    // The next change of the session tries again.
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toHaveLength(1);
    expect(h.review.acceptedCalls()).toHaveLength(0);
  });

  it('M2: a reload between Accept and the turn’s end: the records come back, but the saves of the turn are not known, so nothing is accepted; bypasses are marked', async () => {
    const first = harness({ now: () => 50 });
    first.review.accepted(request('ses_a', 'c1', ['a.ts']));
    first.review.dispose();
    // The window starts again at 500, after the turn started (100).
    const h = harness({ persisted: first.saved.value, now: () => 500 });
    expect(h.review.acceptedCalls()).toHaveLength(1);
    h.f.sessions.set('ses_a', session('ses_a'));
    h.pages.set(
      'ses_a',
      durable('msg_t', [
        { id: 'c1', paths: ['a.ts'] },
        { id: 'b1', paths: ['b.ts'] },
      ]),
    );
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(h.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
    // Accepted on its card before the reload: no mark (this window goes by its own marks).
    expect(h.review.marksOf('ses_a', 'msg_t')('a.ts')).toBeUndefined();
    expect(localMarks(h, 'msg_t')).toEqual({ 'b.ts': ['withoutReview'] });
    // The marks are kept for the next reload too.
    const again = harness({ persisted: h.saved.value });
    expect(again.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
  });

  it('M2: a resync or a gap at the turn, or a save a resync moved, keeps the file unreviewed', async () => {
    const cases: ((h: Harness) => void)[] = [
      (h) => h.f.turns.set('ses_a', [{ ...indexed('msg_t', ['a.ts']), resynced: true }]),
      (h) => h.f.turns.set('ses_a', [{ ...indexed('msg_t', ['a.ts']), gapAfter: true }]),
      (h) => h.f.resync.set('ses_a', { saved: new Set(['a.ts']) }),
      (h) => h.f.resync.set('ses_a', { savedMore: 1 }),
      (h) => h.f.turns.set('ses_a', [{ ...indexed('msg_t', ['a.ts']), saved: new Set(['a.ts']) }]),
      // A save the turn took as it opened, before data showed it outside every turn (#266):
      // absolute, so which file of the diff it is cannot be told here.
      (h) =>
        h.f.turns.set('ses_a', [
          { ...indexed('msg_t', ['a.ts']), saved: new Set([nodePath.resolve('/work/b.ts')]) },
        ]),
      // No index turn: its saves are not known.
      (h) => h.f.turns.set('ses_a', []),
    ];
    for (const prepare of cases) {
      const h = harness();
      rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
      prepare(h);
      h.review.accepted(request('ses_a', 'c1', ['a.ts']));
      h.idle('ses_a');
      await h.flush();
      expect(h.writes).toEqual([]);
    }
    // A save of another file a resync moved: the accepted one counts.
    const h = harness();
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.f.resync.set('ses_a', { saved: new Set(['b.ts']) });
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toHaveLength(1);
  });

  it('a turn of many steps is read back across history pages', async () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.turns.set('ses_a', [indexed('msg_t', [])]);
    const calls = Array.from({ length: 80 }, (_, i) => ({
      id: `c${String(i)}`,
      paths: [`f${String(i)}.ts`],
    }));
    for (const call of calls) h.review.accepted(request('ses_a', call.id, call.paths));
    h.pages.set('ses_a', durable('msg_t', calls));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes[0]?.files.size).toBe(80);
  });

  it(`a turn past ${String(MAX_HISTORY_PAGES)} history pages: its records go, nothing is accepted`, async () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_a', session('ses_a'));
    const calls = Array.from({ length: MAX_HISTORY_PAGES * 50 + 10 }, (_, i) => ({
      id: `c${String(i)}`,
      paths: [`f${String(i)}.ts`],
    }));
    h.review.accepted(request('ses_a', 'c0', ['f0.ts']));
    h.pages.set('ses_a', durable('msg_t', calls));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(h.review.acceptedCalls()).toEqual([]);
  });

  it.each([1, 2, 10])(
    'B1: a subagent at depth %i is judged only once the whole tree is idle; its accepted edit then counts in its own session',
    async (depth) => {
      const h = harness({ now: () => 50 });
      h.f.sessions.set('ses_root', session('ses_root'));
      let parent = 'ses_root';
      for (let i = 1; i <= depth; i++) {
        const id = `ses_d${String(i)}`;
        h.f.sessions.set(id, session(id, parent));
        parent = id;
      }
      h.f.turns.set('ses_root', [{ ...indexed('msg_root', [], 90), open: true }]);
      h.f.turns.set(parent, [indexed('msg_child', ['a.ts', 'b.ts'])]);
      h.f.status.set('ses_root', 'busy');
      h.review.accepted(request(parent, 'c1', ['a.ts']));
      h.pages.set(
        parent,
        durable('msg_child', [
          { id: 'c1', paths: ['a.ts'] },
          { id: 'b1', paths: ['b.ts'] },
        ]),
      );
      h.idle(parent);
      await h.flush();
      // The root still runs: nothing judged.
      expect(h.writes).toEqual([]);
      expect(h.review.marksOf(parent, 'msg_child')('b.ts')).toBeUndefined();
      h.f.status.set('ses_root', 'idle');
      h.f.turns.set('ses_root', [indexed('msg_root', [], 90)]);
      h.idle('ses_root');
      await h.flush();
      expect(h.writes).toEqual([
        { sessionID: parent, turn: 'msg_child', files: new Map([['a.ts', 'accepted']]) },
      ]);
      expect(h.review.marksOf(parent, 'msg_child')('b.ts')).toEqual(['withoutReview']);
    },
  );

  it('B1: a sibling’s step that still runs and writes the same file: not judged until it ended, then not accepted', async () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_root', session('ses_root'));
    h.f.sessions.set('ses_a', session('ses_a', 'ses_root'));
    h.f.sessions.set('ses_b', session('ses_b', 'ses_root'));
    h.f.turns.set('ses_root', [indexed('msg_root', [], 90)]);
    h.f.turns.set('ses_a', [indexed('msg_child', ['a.ts'])]);
    // B's step runs: its files are not in the index yet.
    h.f.turns.set('ses_b', [{ ...indexed('msg_b', [], 110), open: true }]);
    h.f.status.set('ses_b', 'busy');
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.pages.set('ses_a', durable('msg_child', [{ id: 'c1', paths: ['a.ts'] }]));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([]);
    // B's step ended and wrote a.ts.
    h.f.turns.set('ses_b', [indexed('msg_b', ['a.ts'], 110)]);
    h.f.status.set('ses_b', 'idle');
    h.idle('ses_b');
    await h.flush();
    expect(h.writes).toEqual([]);
    expect(h.review.acceptedCalls()).toEqual([]);
  });

  it('a subagent that wrote the root’s accepted file keeps the root’s row open', () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_root', session('ses_root'));
    h.f.sessions.set('ses_child', session('ses_child', 'ses_root'));
    h.f.open.add('ses_root');
    h.f.turns.set('ses_root', [indexed('msg_t', ['a.ts'], 100)]);
    h.f.turns.set('ses_child', [indexed('msg_ct', ['a.ts'], 120)]);
    h.f.messages.set('ses_root', [
      userMessage('msg_t'),
      step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
    ]);
    h.review.accepted(request('ses_root', 'c1', ['a.ts']));
    h.review.settle('ses_root');
    expect(h.review.overlaid(['ses_root'])).toBe(false);
  });

  it('M4.2: a switch from "per change" to "per task" before the judgement: the turn is still judged and its bypasses marked', async () => {
    let perChange = true;
    let clock = 50;
    const h = harness({ now: () => clock, perChange: () => perChange });
    rootTurn(
      h,
      [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_b1', [editCall('b1', ['b.ts'])], ['b.ts']),
      ],
      ['a.ts', 'b.ts'],
    );
    // Seen in "per change" while the turn still runs, then switched before it was judged.
    h.f.status.set('ses_a', 'busy');
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    await h.flush();
    clock = 200;
    perChange = false;
    h.f.fire({ kinds: new Set(['sessions']), sessionIDs: new Set(['ses_a']) });
    h.f.status.set('ses_a', 'idle');
    h.idle('ses_a');
    await h.flush();
    expect(localMarks(h, 'msg_t')).toEqual({
      'a.ts': ['withoutReview'],
      'b.ts': ['withoutReview'],
    });
  });

  it('M4.2: a session never seen in "per change" is not marked', async () => {
    const h = harness({ now: () => 50, perChange: () => false });
    rootTurn(h, [step('msg_b1', [editCall('b1', ['b.ts'])], ['b.ts'])], ['b.ts']);
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    h.idle('ses_a');
    await h.flush();
    expect(h.review.marksOf('ses_a', 'msg_t')('b.ts')).toBeUndefined();
  });

  it('a switch from "per change" to "per task" in the middle of a task: what is unresolved stays', () => {
    let perChange = true;
    const h = harness({ now: () => 50, perChange: () => perChange });
    rootTurn(
      h,
      [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        // After the switch: no request, no card.
        step('msg_b1', [editCall('b1', ['b.ts'])], ['b.ts']),
      ],
      ['a.ts', 'b.ts'],
    );
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    perChange = false;
    h.fail.next = true;
    h.review.settle('ses_a');
    const overlay = h.review.overlay('ses_a', reviewOf({}));
    expect([...(overlay?.get('msg_t')?.paths ?? [])]).toEqual(['a.ts']);
    expect(h.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
  });

  it(`M4.3: a bypassed patch of ${String(MAX_TURN_MARK_PATHS)} files and more: every row of the turn is marked`, async () => {
    const h = harness();
    const list = paths(MAX_TURN_MARK_PATHS + 1);
    rootTurn(h, [step('msg_b1', [editCall('b1', list, { name: 'patch' })], list)], list);
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    await h.flush();
    const marks = h.review.marksOf('ses_a', 'msg_t');
    expect(marks('src/p0.ts')).toEqual(['withoutReview']);
    expect(marks(`src/p${String(MAX_TURN_MARK_PATHS)}.ts`)).toEqual(['withoutReview']);
    // After a reload too.
    const again = harness({ persisted: h.saved.value });
    expect(again.review.marksOf('ses_a', 'msg_t')('any.ts')).toEqual(['withoutReview']);
  });

  it(`at most ${String(MAX_MARKED_TURNS)} turns keep marks in this window; the oldest go`, async () => {
    const h = harness();
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    const turns: IndexedTurn[] = [];
    const messages: Message[] = [];
    for (let i = 0; i <= MAX_MARKED_TURNS; i++) {
      const id = `msg_t${String(i).padStart(4, '0')}`;
      const file = `f${String(i)}.ts`;
      turns.push(indexed(id, [file], 100 + i * 10));
      messages.push(
        userMessage(id, 100 + i * 10),
        step(`msg_b${String(i)}`, [editCall(`b${String(i)}`, [file])], [file], true, 101 + i * 10),
      );
    }
    h.f.turns.set('ses_a', turns);
    h.f.messages.set('ses_a', messages);
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    await h.flush();
    // A window without the record's turn flags: only its own marks.
    const local = harness({ persisted: h.saved.value });
    expect(local.review.marksOf('ses_a', 'msg_t0000')('f0.ts')).toBeUndefined();
    expect(local.review.marksOf('ses_a', 'msg_t0001')('f1.ts')).toEqual(['withoutReview']);
    expect(
      local.review.marksOf(
        'ses_a',
        `msg_t${String(MAX_MARKED_TURNS).padStart(4, '0')}`,
      )(`f${String(MAX_MARKED_TURNS)}.ts`),
    ).toEqual(['withoutReview']);
  });

  it(`at most ${String(MAX_MARKED_PATHS)} marked paths in all are kept; the oldest turns go`, () => {
    const per = MAX_TURN_MARK_PATHS;
    const count = MAX_MARKED_PATHS / per + 1;
    const marks = Array.from({ length: count }, (_, t) => ({
      s: 'ses_a',
      t: `msg_t${String(t).padStart(4, '0')}`,
      at: t,
      m: Object.fromEntries(paths(per, `t${String(t)}/`).map((path) => [path, ['withoutReview']])),
    }));
    const { review } = harness({ persisted: { calls: [], reviewed: [], withdrawn: [], marks } });
    expect(review.marksOf('ses_a', 'msg_t0000')('t0/0.ts')).toBeUndefined();
    expect(review.marksOf('ses_a', 'msg_t0001')('t1/0.ts')).toEqual(['withoutReview']);
  });

  it(`at most ${String(MAX_KNOWN_CALLS)} calls accepted here are kept for the marks`, () => {
    const keys = Array.from(
      { length: MAX_KNOWN_CALLS + 1 },
      (_, i) => `ses_a\u0000msg_c${String(i)}\u0000c${String(i)}`,
    );
    const { review, saved } = harness({
      persisted: { calls: [], reviewed: keys, withdrawn: keys, marks: [] },
    });
    review.accepted(request('ses_a', 'new', ['a.ts']));
    const value = saved.value as { reviewed: string[]; withdrawn: string[] };
    expect(value.reviewed).toHaveLength(MAX_KNOWN_CALLS);
    expect(value.reviewed[0]).toBe(keys[2]);
    expect(value.reviewed.at(-1)).toBe('ses_a\u0000msg_new\u0000new');
    expect(value.withdrawn).toHaveLength(MAX_KNOWN_CALLS);
    expect(value.withdrawn[0]).toBe(keys[1]);
  });

  it('M5: a second window (its own instance and workspace state) over-marks: no accepted state of its own, the turn’s marks from the record', async () => {
    const shared = fake();
    const first = harness({ f: shared });
    rootTurn(
      first,
      [
        step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
        step('msg_b1', [editCall('b1', ['b.ts'])], ['b.ts']),
      ],
      ['a.ts', 'b.ts'],
    );
    const second = harness({ f: shared });
    first.review.accepted(request('ses_a', 'c1', ['a.ts']));
    first.idle('ses_a');
    await first.flush();
    expect(first.writes).toHaveLength(1);
    // The second window judged the same turn without the card: a.ts is marked there, not accepted
    // by it (the first window's state stays).
    expect(second.writes).toEqual([]);
    expect(second.review.marksOf('ses_a', 'msg_t')('a.ts')).toEqual(['withoutReview']);
    expect(reviewOf(shared.sessions.get('ses_a')?.metadata).turns.msg_t?.files['a.ts']).toBe(
      'accepted',
    );
    // A third window that never judged it marks every row of the turn from the record.
    const third = harness({ f: shared });
    third.review.dispose();
    expect(third.review.marksOf('ses_a', 'msg_t')('c.ts')).toEqual(['withoutReview']);
    // m3 (review 2): the first window goes by its own marks of the turn, not the second's flag.
    expect(first.review.marksOf('ses_a', 'msg_t')('a.ts')).toBeUndefined();
    expect(first.review.marksOf('ses_a', 'msg_t')('b.ts')).toEqual(['withoutReview']);
  });

  it('MJ2 (review 2 of #373): more than 4,000 turns to judge: each is judged once, no flag twice, then nothing more is read', async () => {
    const h = harness();
    const sessions = 14;
    // 900 messages a session: 18 history pages, within `MAX_HISTORY_PAGES`.
    const perSession = 300;
    for (let s = 0; s < sessions; s++) {
      const id = `ses_${String(s)}`;
      h.f.sessions.set(id, session(id));
      const turns: IndexedTurn[] = [];
      const pages: Json[] = [];
      for (let i = 0; i < perSession; i++) {
        const turn = `msg_t${String(i).padStart(4, '0')}`;
        const at = 100 + i * 1000;
        turns.push(indexed(turn, [`f${String(i)}.ts`], at));
        pages.unshift(
          ...durable(turn, [{ id: `b${String(s)}_${String(i)}`, paths: [`f${String(i)}.ts`] }], at),
        );
      }
      h.f.turns.set(id, turns);
      h.pages.set(id, pages);
    }
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    for (let i = 0; i < 20; i++) await h.flush();
    expect(h.marked).toHaveLength(sessions * perSession);
    expect(new Set(h.marked).size).toBe(sessions * perSession);
    const reads = h.reads.count;
    // More store changes: nothing is judged again, no history is read again.
    for (let s = 0; s < sessions; s++) h.idle(`ses_${String(s)}`);
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    for (let i = 0; i < 5; i++) await h.flush();
    expect(h.marked).toHaveLength(sessions * perSession);
    expect(h.reads.count).toBe(reads);
  }, 120_000);

  it('m2 (review 2 of #373): a save a resync moved keeps the turns judged with it unreviewed, not every later turn', async () => {
    const h = harness();
    rootTurn(h, [step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts'])], ['a.ts']);
    h.f.resync.set('ses_a', { saved: new Set(['a.ts']) });
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([]);
    // A later turn of the session writes a.ts through an accepted card.
    h.f.turns.set('ses_a', [indexed('msg_t', ['a.ts']), indexed('msg_t2', ['a.ts'], 200)]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t'),
      step('msg_c1', [editCall('c1', ['a.ts'])], ['a.ts']),
      userMessage('msg_t2', 200),
      step('msg_c2', [editCall('c2', ['a.ts'])], ['a.ts'], true, 201),
    ]);
    h.review.accepted(request('ses_a', 'c2', ['a.ts']));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toEqual([
      { sessionID: 'ses_a', turn: 'msg_t2', files: new Map([['a.ts', 'accepted']]) },
    ]);
    // A save a later resync moves counts again.
    h.f.resync.set('ses_a', { saved: new Set(['a.ts']), savedMore: 1 });
    h.f.turns.set('ses_a', [
      indexed('msg_t', ['a.ts']),
      indexed('msg_t2', ['a.ts'], 200),
      indexed('msg_t3', ['a.ts'], 300),
    ]);
    h.f.messages.set('ses_a', [
      ...h.f.messages.get('ses_a')!,
      userMessage('msg_t3', 300),
      step('msg_c3', [editCall('c3', ['a.ts'])], ['a.ts'], true, 301),
    ]);
    h.review.accepted(request('ses_a', 'c3', ['a.ts']));
    h.idle('ses_a');
    await h.flush();
    expect(h.writes).toHaveLength(1);
  });

  it(`m6 (review 2 of #373): at most ${String(MAX_MARK_CHARS)} characters of marked paths are kept; the oldest turns go`, () => {
    const long = 'p/'.repeat(500);
    const marks = Array.from({ length: 3 }, (_, t) => ({
      s: 'ses_a',
      t: `msg_t${String(t)}`,
      at: t,
      m: Object.fromEntries(
        paths(1000, `${long}${String(t)}/`).map((path) => [path, ['withoutReview']]),
      ),
    }));
    const { review } = harness({ persisted: { calls: [], reviewed: [], withdrawn: [], marks } });
    expect(review.marksOf('ses_a', 'msg_t0')(`${long}0/0.ts`)).toBeUndefined();
    expect(review.marksOf('ses_a', 'msg_t2')(`${long}2/0.ts`)).toEqual(['withoutReview']);
  });

  it('m9 (review 2 of #373): with "per change" off, a withdrawn request writes nothing to the workspace state', () => {
    const h = harness({ perChange: () => false });
    const withdrawn = (action: string) => ({
      request: { ...request('ses_a', 'c1', ['a.ts']), action },
      how: 'withdrawn' as const,
    });
    h.f.fire({ settled: [withdrawn('edit'), withdrawn('bash')] as never });
    expect(h.saved.value).toBeUndefined();
  });

  it('a range key reads the marks of every judged turn of the task', async () => {
    const h = harness({ now: () => 50 });
    h.f.sessions.set('ses_a', session('ses_a'));
    h.f.open.add('ses_a');
    h.f.turns.set('ses_a', [indexed('msg_t1', ['a.ts'], 100), indexed('msg_t3', ['b.ts'], 300)]);
    h.f.messages.set('ses_a', [
      userMessage('msg_t1', 100),
      step('msg_b1', [editCall('b1', ['a.ts'])], ['a.ts']),
      userMessage('msg_t3', 300),
      step('msg_b2', [editCall('b2', ['b.ts'])], ['b.ts']),
    ]);
    h.f.fire({ reset: true, kinds: new Set(['sessions']) });
    await h.flush();
    const marks = h.review.marksOf('ses_a', 'msg_t1\u0001msg_t3');
    expect(marks('a.ts')).toEqual(['withoutReview']);
    expect(marks('b.ts')).toEqual(['withoutReview']);
    expect(h.review.marksOf('ses_a', 'msg_t4\u0001msg_t5')('a.ts')).toBeUndefined();
  });

  it('a deleted session takes its records and marks along', () => {
    const h = harness();
    h.review.accepted(request('ses_a', 'c1', ['a.ts']));
    h.f.fire({ kinds: new Set(['sessions']), sessionIDs: new Set(['ses_a']) });
    expect(h.review.acceptedCalls()).toHaveLength(0);
  });

  it('an unreadable workspace state is ignored', () => {
    for (const persisted of [
      null,
      'x',
      { calls: 'x' },
      { calls: [{ s: 1 }], reviewed: [1], withdrawn: ['x'], marks: [{ s: 'a' }] },
    ]) {
      const h = harness({ persisted: persisted as Json });
      expect(h.review.acceptedCalls()).toEqual([]);
    }
  });
});
