// SPEC-PERM-09, FR-PERM-13 (#173): which saved approvals count, what an entry of the list shows,
// what a removal covers, and the removal of saved approvals one `DELETE` each, at most 4 at a time,
// with a failure halfway, Cancel and an entry another client removed meanwhile.
import { describe, expect, it } from 'vitest';
import { OpenCodeError } from '../../src/api/errors';
import {
  allowsEdits,
  DISPLAY_LENGTH,
  entryText,
  grantEntries,
  type Listed,
  MAX_SAVED,
  outcomeText,
  parseSaved,
  pickText,
  removalOf,
  removalPhrase,
  removeSaved,
  savedEntries,
} from '../../src/permissions/approvals';
import { format } from './l10n-format';

const PROJECT = 'prj_a';

const raw = (i: number, extra: Record<string, unknown> = {}) => ({
  id: `psv_${String(i).padStart(5, '0')}`,
  projectID: PROJECT,
  action: 'shell',
  resource: `cmd${String(i)} *`,
  time: { created: 1_000 + i, updated: 1_000 + i },
  ...extra,
});

const many = (count: number) => Array.from({ length: count }, (_, i) => raw(i));

describe('parseSaved', () => {
  it.each([0, 1, 30, 500, 2000])('lists %i saved approvals of the project, newest first', (n) => {
    const { approvals, ignored, unread } = parseSaved(many(n), PROJECT);
    expect({ count: approvals.length, ignored, unread }).toEqual({
      count: n,
      ignored: 0,
      unread: 0,
    });
    if (n > 0) {
      expect(approvals[0]).toEqual({
        id: raw(n - 1).id,
        action: 'shell',
        resource: `cmd${String(n - 1)} *`,
        created: 1_000 + n - 1,
      });
      expect(approvals.at(-1)?.id).toBe(raw(0).id);
    }
  });

  it('reads only the first MAX_SAVED and counts the rest', () => {
    const { approvals, unread } = parseSaved(many(MAX_SAVED + 5), PROJECT);
    expect(approvals).toHaveLength(MAX_SAVED);
    expect(unread).toBe(5);
  });

  it('ignores entries of another project, without a plain ID, action or resource, and a second entry of an ID', () => {
    const { approvals, ignored } = parseSaved(
      [
        raw(1),
        raw(2, { projectID: 'prj_b' }),
        raw(3, { projectID: undefined }),
        raw(4, { id: 'psv/../x' }),
        raw(5, { id: 42 }),
        raw(6, { id: 'x'.repeat(129) }),
        raw(7, { action: 'sh ell' }),
        raw(8, { action: undefined }),
        raw(9, { resource: '' }),
        raw(10, { resource: ['a'] }),
        raw(1, { resource: 'duplicate' }),
      ],
      PROJECT,
    );
    expect(approvals.map((approval) => approval.id)).toEqual([raw(1).id]);
    expect(ignored).toBe(10);
  });

  it('keeps an approval without a time, after those with one', () => {
    const { approvals } = parseSaved([raw(1, { time: undefined }), raw(2)], PROJECT);
    expect(approvals.map((approval) => approval.created)).toEqual([1_002, undefined]);
  });

  it('keeps no time that is not a valid date (1e300, -Infinity): it shows none, not "Invalid Date"', () => {
    const { approvals } = parseSaved(
      [raw(1, { time: { created: 1e300 } }), raw(2, { time: { created: -8.65e15 } })],
      PROJECT,
    );
    expect(approvals.map((approval) => approval.created)).toEqual([undefined, undefined]);
    const [entry] = savedEntries(approvals);
    expect(entryText(entry as Listed, format, () => 'T').detail).toBeUndefined();
  });
});

describe('allowsEdits and parseSaved with `edits` (SPEC-PERM-06, #360)', () => {
  it('counts an action that matches `edit` as a wildcard, under either case reading (over-mark)', () => {
    for (const action of [
      'edit',
      '*',
      'e*',
      'ed?t',
      '*t',
      'Edit',
      'EDIT',
      'E*',
      '**',
      // A trailing ` *` is optional (`ruleMatches`), and an action of any length counts: review 1.
      'edit *',
      '* *',
      'e* *',
      'E* *',
      '*'.repeat(65),
      `e${'*'.repeat(64)}`,
      `${'*'.repeat(10_000)}edit`,
    ]) {
      expect(allowsEdits(action), JSON.stringify(action.slice(0, 20))).toBe(true);
    }
    // `ed it` does not match `edit` (no wildcard, no trailing ` *`), so it allows no edit call.
    for (const action of [
      'write',
      'patch',
      'shell',
      'read',
      'edits',
      'x*',
      '',
      'ed it',
      'edit\n',
      'edit x',
      `${'x'.repeat(64)}*`,
      'e'.repeat(10_000),
    ]) {
      expect(allowsEdits(action), JSON.stringify(action.slice(0, 20))).toBe(false);
    }
  });

  it('lists every saved approval that allows edits, whatever its action looks like (review 1)', () => {
    const long = `e${'*'.repeat(64)}`;
    const { approvals, ignored } = parseSaved(
      [
        raw(1, { action: 'edit *' }),
        raw(2, { action: '* *' }),
        raw(3, { action: 'e* *' }),
        raw(4, { action: long }),
        raw(5, { action: 'ed it' }),
      ],
      PROJECT,
      { edits: true },
    );
    expect(approvals.map((approval) => approval.action).sort()).toEqual(
      ['* *', 'e* *', 'edit *', long].sort(),
    );
    expect(ignored).toBe(1);
  });

  it.each([0, 1, 30, 2000])(
    'among 2,000 saved approvals of other tools, lists %i that allow edits, the others ignored',
    (n) => {
      const list = [
        ...many(2000),
        ...Array.from({ length: n }, (_, i) =>
          raw(10_000 + i, { action: i % 3 === 0 ? 'edit' : i % 3 === 1 ? '*' : 'E*' }),
        ),
      ];
      const { approvals, ignored, unread } = parseSaved(list, PROJECT, { edits: true });
      expect({ count: approvals.length, ignored, unread }).toEqual({
        count: n,
        ignored: 2000,
        unread: 0,
      });
    },
  );

  it('reads only the first 10,000 (MAX_SAVED): edit approvals after them are counted as not read', () => {
    const list = [
      ...Array.from({ length: MAX_SAVED }, (_, i) => raw(i, { action: 'edit' })),
      ...Array.from({ length: 7 }, (_, i) => raw(MAX_SAVED + i, { action: 'edit' })),
    ];
    const { approvals, unread } = parseSaved(list, PROJECT, { edits: true });
    expect(approvals).toHaveLength(MAX_SAVED);
    expect(unread).toBe(7);
  });

  it('ignores an edit approval of another project, without a plain ID, a string action or a resource', () => {
    const { approvals, ignored } = parseSaved(
      [
        raw(1, { action: 'edit' }),
        raw(2, { action: 'edit', projectID: 'prj_b' }),
        raw(3, { action: 'edit', id: 'psv/../x' }),
        raw(4, { action: ['edit'] }),
        raw(5, { action: 'edit', resource: '' }),
        raw(1, { action: 'edit', resource: 'duplicate' }),
      ],
      PROJECT,
      { edits: true },
    );
    expect(approvals.map((approval) => approval.id)).toEqual([raw(1).id]);
    expect(ignored).toBe(5);
  });
});

describe('pickText', () => {
  it('shows a short text as it is', () => {
    expect(pickText('npm test *')).toEqual({ text: 'npm test *', cut: 0 });
    expect(pickText('')).toEqual({ text: '', cut: 0 });
  });

  it('escapes the codicon syntax, also one already escaped, and leaves other $( alone', () => {
    expect(pickText('$(x) and $(sync~spin)').text).toBe('\\$(x) and \\$(sync~spin)');
    expect(pickText('\\$(x)').text).toBe('\\\\$(x)');
    expect(pickText('echo $(rm -rf ~)').text).toBe('echo $(rm -rf ~)');
  });

  it('shows control, format and bidi characters as escapes', () => {
    expect(pickText('a\nb\tc‮d​e\u0000').text).toBe('a\\nb\\tc\\u{202E}d\\u{200B}e\\u{0000}');
    // An escape never forms an icon.
    expect(pickText('‮$(x)').text).toBe('\\u{202E}\\$(x)');
  });

  it('cuts a 10,000-character pattern and says how much is not shown', () => {
    const { text, cut } = pickText('a'.repeat(10_000));
    expect(text).toBe(`${'a'.repeat(DISPLAY_LENGTH)}…`);
    expect(cut).toBe(10_000 - DISPLAY_LENGTH);
  });

  it('never cuts a surrogate pair', () => {
    const text = `${'a'.repeat(DISPLAY_LENGTH - 1)}😀b`;
    expect(pickText(text)).toEqual({ text: `${'a'.repeat(DISPLAY_LENGTH - 1)}…`, cut: 2 });
  });

  it('shows lone surrogates, C1 controls, U+2028 and tag characters as escapes', () => {
    expect(pickText('a\uD800b\uDC00c').text).toBe('a\\u{D800}b\\u{DC00}c');
    expect(pickText('a\u0085b\u009Bc\u0080').text).toBe('a\\u{0085}b\\u{009B}c\\u{0080}');
    expect(pickText('a\u2028b\u2029c').text).toBe('a\\u{2028}b\\u{2029}c');
    expect(pickText('ok\u{E0001}\u{E0041}\u{E007F}').text).toBe('ok\\u{E0001}\\u{E0041}\\u{E007F}');
  });

  it('caps the escaped text: 500 hidden characters stay within the length, counted in code points', () => {
    const { text, cut } = pickText('\u202E'.repeat(DISPLAY_LENGTH));
    // Each shows as 8 characters: 62 fit into 500.
    expect(text).toBe(`${'\\u{202E}'.repeat(62)}…`);
    expect(text.length).toBeLessThanOrEqual(DISPLAY_LENGTH + 1);
    expect(cut).toBe(DISPLAY_LENGTH - 62);
    const tags = pickText('\u{E0041}'.repeat(1000));
    expect(tags.text.length).toBeLessThanOrEqual(DISPLAY_LENGTH + 1);
    // Each shows as 9 characters: 55 fit.
    expect(tags.cut).toBe(1000 - 55);
  });
});

describe('entryText', () => {
  const time = (ms: number) => `T${String(ms)}`;
  const saved = (pattern: string): Listed => ({
    kind: 'saved',
    key: 'saved psv_1',
    id: 'psv_1',
    action: 'read',
    pattern,
    created: 5,
  });

  it('shows the pattern, the action and the time it was saved', () => {
    expect(entryText(saved('src/*'), format, time)).toEqual({
      label: 'src/*',
      description: 'read',
      detail: 'Saved T5',
    });
  });

  it('warns of a pattern that allows every request of its action', () => {
    expect(entryText(saved('*'), format, time)).toEqual({
      label: '$(warning) *',
      description: 'read',
      detail: 'Saved T5 · Allows every read request',
    });
  });

  it('names how much of a long pattern is not shown; a grant has no time', () => {
    const [entry] = grantEntries([
      { sessionID: 'ses_a', action: 'shell', patterns: [`${'x'.repeat(9_999)}$`] },
    ]);
    expect(entryText(entry as Listed, format, time)).toEqual({
      label: `${'x'.repeat(DISPLAY_LENGTH)}…`,
      description: 'shell',
      detail: `${String(10_000 - DISPLAY_LENGTH)} more characters are not shown`,
    });
  });

  it('never draws an icon or a hidden character of a pattern', () => {
    const { label } = entryText(saved('$(check) ‮txt.exe'), format, time);
    expect(label).toBe('\\$(check) \\u{202E}txt.exe');
  });

  it('shows at most 64 characters of an action, no icon or hidden character (review 1)', () => {
    const entry = (action: string): Listed => ({ ...saved('*'), action });
    const long = entryText(entry(`e${'*'.repeat(99)}`), format, time);
    expect(long.description).toBe(`e${'*'.repeat(63)}…`);
    expect(long.detail).toBe(`Saved T5 · Allows every e${'*'.repeat(63)}… request`);
    const hidden = entryText(entry('$(check) ‮*'), format, time);
    expect(hidden.description).toBe('\\$(check) \\u{202E}*');
  });
});

describe('removalOf and removalPhrase', () => {
  const grants = grantEntries([
    { sessionID: 'ses_a', action: 'shell', patterns: ['npm test *', 'git status *'] },
    { sessionID: 'ses_a', action: 'read', patterns: ['src/*'] },
    { sessionID: 'ses_b', action: 'shell', patterns: ['npm test *'] },
  ]);
  const saved = savedEntries(parseSaved(many(3), PROJECT).approvals);

  it('names nothing for no entries', () => {
    const removal = removalOf([]);
    expect(removal).toEqual({ saved: [], grants: new Map(), grantCount: 0 });
  });

  it('groups grant patterns per session and action, each once', () => {
    const removal = removalOf([...grants, ...grants, ...saved, ...saved]);
    expect(removal.saved).toHaveLength(3);
    expect(removal.grantCount).toBe(4);
    expect(removal.grants).toEqual(
      new Map([
        [
          'ses_a',
          [
            { action: 'shell', patterns: ['npm test *', 'git status *'] },
            { action: 'read', patterns: ['src/*'] },
          ],
        ],
        ['ses_b', [{ action: 'shell', patterns: ['npm test *'] }]],
      ]),
    );
    expect(removalPhrase(removal, format)).toBe('3 saved approvals and 4 session grants');
  });

  it('says one and many', () => {
    expect(removalPhrase(removalOf(saved.slice(0, 1)), format)).toBe('1 saved approval');
    expect(removalPhrase(removalOf(grants.slice(0, 1)), format)).toBe('1 session grant');
    expect(removalPhrase(removalOf(grants), format)).toBe('4 session grants');
    expect(
      removalPhrase(removalOf(savedEntries(parseSaved(many(2000), PROJECT).approvals)), format),
    ).toBe('2000 saved approvals');
  });

  it('lists a grant of 50 actions with 200 patterns each', () => {
    const entries = grantEntries(
      Array.from({ length: 50 }, (_, a) => ({
        sessionID: 'ses_a',
        action: `tool${String(a)}`,
        patterns: Array.from({ length: 200 }, (_, p) => `p${String(p)}`),
      })),
    );
    expect(entries).toHaveLength(10_000);
    expect(new Set(entries.map((entry) => entry.key)).size).toBe(10_000);
    expect(removalOf(entries).grantCount).toBe(10_000);
  });
});

describe('removeSaved', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `psv_${String(i)}`);

  /** A server whose DELETEs end when the test lets them; `fail` names the IDs that fail. */
  function server(fail: (id: string) => Error | undefined = () => undefined) {
    const calls: string[] = [];
    let running = 0;
    let most = 0;
    return {
      calls,
      get most() {
        return most;
      },
      remove: async (id: string) => {
        calls.push(id);
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running--;
        const error = fail(id);
        if (error !== undefined) throw error;
      },
    };
  }

  it('removes nothing for no IDs', async () => {
    const fake = server();
    const outcome = await removeSaved([], { remove: fake.remove, cancelled: () => false });
    expect(outcome).toEqual({ removed: [], failed: [], cancelled: [] });
    expect(fake.calls).toEqual([]);
  });

  it.each([1, 30, 500])('removes %i, one DELETE each, at most 4 at a time, in order', async (n) => {
    const fake = server();
    const done: number[] = [];
    const outcome = await removeSaved(ids(n), {
      remove: fake.remove,
      cancelled: () => false,
      progress: (count) => done.push(count),
    });
    expect(outcome.removed.sort()).toEqual(ids(n).sort());
    expect(fake.calls).toEqual(ids(n));
    expect(fake.most).toBe(Math.min(4, n));
    expect(done).toEqual(Array.from({ length: n }, (_, i) => i + 1));
  });

  it('goes on after a failure halfway and names the failed ones; a 404 is a failure too', async () => {
    const fake = server((id) => {
      const i = Number(id.slice(4));
      if (i >= 15 && i < 18) return new OpenCodeError(500, 'UnknownError', 'boom', undefined);
      if (i === 20) return new OpenCodeError(0, 'NetworkError', 'gone', undefined);
      if (i === 21) return new OpenCodeError(404, 'PermissionSavedNotFoundError', 'x', undefined);
      return undefined;
    });
    const outcome = await removeSaved(ids(30), { remove: fake.remove, cancelled: () => false });
    expect(outcome.removed).toHaveLength(25);
    expect(outcome.removed).not.toContain('psv_21');
    expect(outcome.failed.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'psv_15', type: 'UnknownError' },
      { id: 'psv_16', type: 'UnknownError' },
      { id: 'psv_17', type: 'UnknownError' },
      { id: 'psv_20', type: 'NetworkError' },
      { id: 'psv_21', type: 'PermissionSavedNotFoundError' },
    ]);
    expect(outcomeText(outcome, 0, format)).toBe('25 removed, 5 failed.');
  });

  it('starts no further DELETE after Cancel; those on their way end', async () => {
    const fake = server();
    let cancelled = false;
    const outcome = await removeSaved(ids(2000), {
      remove: fake.remove,
      cancelled: () => cancelled,
      progress: (done) => {
        if (done === 10) cancelled = true;
      },
    });
    // The 10th ended while 3 others were on their way: they end, nothing else starts.
    expect(outcome.removed.length).toBeGreaterThanOrEqual(10);
    expect(outcome.removed.length).toBeLessThanOrEqual(13);
    expect(fake.calls).toHaveLength(outcome.removed.length);
    expect(outcome.cancelled).toEqual(ids(2000).slice(fake.calls.length));
    expect(outcomeText(outcome, 2, format)).toBe(
      `${String(outcome.removed.length + 2)} removed, 0 failed, ${String(outcome.cancelled.length)} not removed (cancelled).`,
    );
  });

  it('names a failure only by a plain type: what the server sends as a type goes into logs', async () => {
    const fake = server((id) =>
      id === 'psv_0'
        ? new OpenCodeError(500, '[x](command:y)\nnpm test *', 'boom', undefined)
        : new OpenCodeError(500, 'x'.repeat(200), 'boom', undefined),
    );
    const outcome = await removeSaved(ids(2), { remove: fake.remove, cancelled: () => false });
    expect(outcome.failed.map((failure) => failure.type)).toEqual(['Error', 'Error']);
  });

  it('says what went', () => {
    expect(outcomeText({ removed: ['a'], failed: [], cancelled: [] }, 3, format)).toBe(
      '4 removed.',
    );
    expect(outcomeText({ removed: [], failed: [], cancelled: [] }, 0, format)).toBe('0 removed.');
  });
});
