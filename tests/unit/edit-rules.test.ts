// SPEC-PERM-06 (FR-CHG-21, FR-PERM-09; #357): the session rules of review mode "per change". A
// deny stays a deny across the agent's and the session's rules, every other edit asks, and only
// edit rules are touched; the rules this extension wrote come out again only while they are the
// last ones (F6). Each list is tried with 0, 1, n and a very large one.
import { describe, expect, it } from 'vitest';
import type { Json } from '../../src/api/json';
import {
  asksLikeOurs,
  deniesEdit,
  editEffect,
  editRulesFor,
  effectiveRules,
  endsWith,
  keepsResidue,
  MARKER_KEY,
  markerFits,
  markerOf,
  matchesEdit,
  MAX_MARKER_CHARS,
  parseRules,
  type Rule,
  ruleMatches,
  sameRules,
  withMarker,
  withOurRules,
  withoutOurRules,
  withoutLastBlock,
  strictOwn,
  atLeastAsStrict,
} from '../../src/permissions/editRules';
import { catalogAgrees } from '../../src/permissions/perChange';

const rule = (action: string, resource: string, effect: Rule['effect']): Rule => ({
  action,
  resource,
  effect,
});
const ALLOW_ALL = rule('*', '*', 'allow');
const ASK_EDITS = rule('edit', '*', 'ask');
/** A rule list of `n` shell rules (no edit rule among them). */
const filler = (n: number) =>
  Array.from({ length: n }, (_, i) => rule('shell', `cmd${String(i)} *`, 'deny'));

/** A small deterministic generator, so a failure names its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('reading a rule list', () => {
  it('reads 0, 1, 30 and 1,000 rules whole, in order', () => {
    for (const n of [0, 1, 30, 1000]) {
      const list = filler(n);
      expect(parseRules(structuredClone(list))).toEqual(list);
    }
  });

  it('reads nothing of a list with one entry that is no rule: it is never written back or used to decide', () => {
    for (const bad of [
      null,
      undefined,
      {},
      'edit',
      [rule('edit', '*', 'ask'), { action: 'edit', resource: '*', effect: 'maybe' }],
      [{ action: 'edit', resource: '*' }],
      [{ action: 1, resource: '*', effect: 'ask' }],
      [{ action: 'edit', resource: null, effect: 'deny' }],
      [{ ...ASK_EDITS, extra: true }],
      [null],
      [['edit', '*', 'ask']],
    ]) {
      expect(parseRules(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe("OpenCode's wildcard for rules", () => {
  it('matches the whole text, `*` across `/` and spaces, `?` one character, case-sensitively', () => {
    expect(ruleMatches('src/*', 'src/deep/a.ts')).toBe(true);
    expect(ruleMatches('src/*', 'other/src/a.ts')).toBe(false);
    expect(ruleMatches('src/?.ts', 'src/a.ts')).toBe(true);
    expect(ruleMatches('src/?.ts', 'src/ab.ts')).toBe(false);
    expect(ruleMatches('S*', 'src')).toBe(false);
    expect(ruleMatches('*', '')).toBe(true);
  });

  it('reads `\\` as `/` on both sides, and a trailing ` *` may match nothing', () => {
    expect(ruleMatches('src\\*', 'src/a.ts')).toBe(true);
    expect(ruleMatches('src/*', 'src\\a.ts')).toBe(true);
    expect(ruleMatches('echo hi *', 'echo hi')).toBe(true);
    expect(ruleMatches('echo hi *', 'echo high')).toBe(false);
  });

  it('ignores case only where OpenCode does (Windows)', () => {
    expect(ruleMatches('SRC/*', 'src/a.ts')).toBe(false);
    expect(ruleMatches('SRC/*', 'src/a.ts', { ignoreCase: true })).toBe(true);
    expect(matchesEdit(rule('E*', '*', 'deny'))).toBe(false);
    expect(matchesEdit(rule('E*', '*', 'deny'), { ignoreCase: true })).toBe(true);
  });

  it('matches a 4,000-character pattern and resource in linear time', () => {
    const long = 'a'.repeat(4000);
    expect(ruleMatches(long, long)).toBe(true);
    expect(ruleMatches(`${'a*'.repeat(2000)}`, `${'a'.repeat(4000)}`)).toBe(true);
    expect(ruleMatches(long, `${long}b`)).toBe(false);
  });
});

describe('editRulesFor (SPEC-PERM-06 rule construction)', () => {
  it('starts with `edit * ask`, then copies every rule whose action matches `edit` (`edit`, `*`, `e*`), `allow` as `ask`, `ask` and `deny` kept', () => {
    expect(
      editRulesFor([
        ALLOW_ALL,
        rule('edit', 'a/*', 'allow'),
        rule('edit', 'b/*', 'ask'),
        rule('edit', 'c/*', 'deny'),
        rule('e*', 'd/*', 'deny'),
        rule('*', 'f/*', 'allow'),
      ]),
    ).toEqual([
      ASK_EDITS,
      rule('edit', '*', 'ask'),
      rule('edit', 'a/*', 'ask'),
      rule('edit', 'b/*', 'ask'),
      rule('edit', 'c/*', 'deny'),
      rule('edit', 'd/*', 'deny'),
      rule('edit', 'f/*', 'ask'),
    ]);
  });

  it('leaves out rules of other actions, also `write` and `patch` (they match no edit call, P3); of `E*` (it matches only without case, m2) only a deny', () => {
    expect(
      editRulesFor([
        rule('shell', '*', 'allow'),
        rule('read', '*', 'deny'),
        rule('write', '*', 'deny'),
        rule('patch', '*', 'deny'),
        rule('E*', '*', 'deny'),
        rule('E*', 'x', 'deny'),
        rule('EDIT', 'y', 'allow'),
        rule('E*', 'z', 'ask'),
        rule('external_directory', '*', 'ask'),
      ]),
    ).toEqual([ASK_EDITS, rule('edit', '*', 'deny'), rule('edit', 'x', 'deny')]);
  });

  it('for 0 rules is `edit * ask` alone; for 1, 30 and 1,000 rules one rule more than the edit rules among them', () => {
    expect(editRulesFor([])).toEqual([ASK_EDITS]);
    expect(editRulesFor([rule('edit', 'x', 'deny')])).toEqual([
      ASK_EDITS,
      rule('edit', 'x', 'deny'),
    ]);
    const thirty = [
      ...filler(20),
      ...Array.from({ length: 10 }, (_, i) => rule('edit', `p${String(i)}`, 'allow')),
    ];
    expect(editRulesFor(thirty)).toHaveLength(11);
    const thousand = Array.from({ length: 1000 }, (_, i) =>
      rule(i % 2 === 0 ? 'edit' : 'shell', `p${String(i)}`, i % 3 === 0 ? 'deny' : 'allow'),
    );
    const ours = editRulesFor(thousand);
    expect(ours).toHaveLength(501);
    expect(ours.every((r) => r.action === 'edit' && r.effect !== 'allow')).toBe(true);
  });

  it('keeps a 4,000-character pattern whole', () => {
    const long = 'x'.repeat(4000);
    expect(editRulesFor([rule('edit', long, 'deny')])).toEqual([
      ASK_EDITS,
      rule('edit', long, 'deny'),
    ]);
  });

  it('AC-1: a plan-like agent (edits denied but for its folder) stays denied, its folder asks', () => {
    const plan = [
      ALLOW_ALL,
      rule('edit', '*', 'deny'),
      rule('edit', '/home/u/.opencode/plan/*', 'allow'),
      rule('edit', 'cfg/*', 'deny'),
    ];
    const rules = [...plan, ...editRulesFor(plan)];
    expect(editEffect(rules, 'free.txt')).toBe('deny');
    expect(editEffect(rules, 'cfg/a.txt')).toBe('deny');
    expect(editEffect(rules, '/home/u/.opencode/plan/p.md')).toBe('ask');
    // The list does not end in `edit * deny`: the model keeps the edit tool (P3).
    expect(editRulesFor(plan).at(-1)).not.toEqual(rule('edit', '*', 'deny'));
  });

  it('AC-2: a build-like agent (edits allowed) asks for every edit; its config denies stay denies', () => {
    const build = [ALLOW_ALL, rule('edit', 'cfg/*', 'deny'), rule('edit', 'agt/*', 'allow')];
    const rules = [...build, ...editRulesFor(build)];
    expect(['cfg/a.txt', 'agt/a.txt', 'free.txt'].map((r) => editEffect(rules, r))).toEqual([
      'deny',
      'ask',
      'ask',
    ]);
  });

  it('a deny stays a deny and nothing is allowed, under either case rule of the server, across agent and session rules, for 2,000 random rule lists', () => {
    const actions = ['edit', '*', 'e*', 'E*', 'EDIT', 'edit *', 'write', 'patch', 'shell', 'ed?t'];
    const patterns = ['*', 'a/*', 'A/*', 'a/b/*', 'b/*', '*.ts', 'a/?.ts', 'c.txt', 'a\\*', 'x *'];
    const resources = ['a/b/c.ts', 'a/x.ts', 'A/1.ts', 'b/y.js', 'c.txt', 'd.ts', 'x', 'x y'];
    const effects: Rule['effect'][] = ['allow', 'ask', 'deny'];
    for (let seed = 1; seed <= 2000; seed++) {
      const next = random(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      const list = (n: number) =>
        Array.from({ length: n }, () => rule(pick(actions), pick(patterns), pick(effects)));
      const agent = [ALLOW_ALL, ...list(Math.floor(next() * 6))];
      const session = list(Math.floor(next() * 4));
      const before = effectiveRules(agent, session);
      const after = [...before, ...editRulesFor(before)];
      for (const ignoreCase of [false, true]) {
        for (const resource of resources) {
          const was = editEffect(before, resource, { ignoreCase });
          const is = editEffect(after, resource, { ignoreCase });
          const at = `seed ${String(seed)} ${resource} ignoreCase ${String(ignoreCase)}`;
          if (was === 'deny') expect(is, at).toBe('deny');
          else expect(['ask', 'deny'], at).toContain(is);
          // A deny under either rule is seen by the race check.
          if (was === 'deny') expect(deniesEdit(before, [resource]), at).toBe(true);
        }
      }
      // With the case-sensitive rule (Linux, macOS), what was not denied asks unless an `E*`-like
      // deny was copied.
      const caseOnlyDeny = before.some(
        (r) => r.effect === 'deny' && !matchesEdit(r) && matchesEdit(r, { ignoreCase: true }),
      );
      if (!caseOnlyDeny) {
        for (const resource of resources) {
          const was = editEffect(before, resource);
          expect(editEffect(after, resource), `seed ${String(seed)} ${resource}`).toBe(
            was === 'deny' ? 'deny' : 'ask',
          );
        }
      }
      // Rules of other actions decide as before (FR-PERM-05).
      for (const resource of resources) {
        const shell = (rules: readonly Rule[]) =>
          [...rules]
            .reverse()
            .find((r) => ruleMatches(r.action, 'shell') && ruleMatches(r.resource, resource))
            ?.effect;
        expect(shell(after), `seed ${String(seed)} shell ${resource}`).toBe(shell(before));
      }
    }
  });
});

describe('strictOwn and atLeastAsStrict: properties (N12)', () => {
  const actions = ['edit', '*', 'e*', 'E*', 'EDIT', 'edit *', 'write', 'shell'];
  const patterns = ['*', 'a/*', 'A/*', 'a/b/*', 'b/*', '*.ts', 'c.txt', 'x *'];
  const resources = ['a/b/c.ts', 'a/x.ts', 'A/1.ts', 'b/y.js', 'c.txt', 'd.ts', 'x', 'x y'];
  const effects: Rule['effect'][] = ['allow', 'ask', 'deny'];
  const rank = { allow: 0, ask: 1, deny: 2 } as const;

  it('an agent deny and a deny of the session stay denies after ours, also with an old or altered block of ours in the session rules, for 2,000 random lists', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const next = random(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      const list = (n: number) =>
        Array.from({ length: n }, () => rule(pick(actions), pick(patterns), pick(effects)));
      const agent = [ALLOW_ALL, ...list(Math.floor(next() * 5))];
      // The session's own rules: some of its own, an old block of ours for another agent (one
      // rule maybe altered), some more.
      const old = editRulesFor([ALLOW_ALL, ...list(Math.floor(next() * 4))]);
      if (old.length > 1 && next() < 0.5)
        old[Math.floor(next() * old.length)] = rule('edit', pick(patterns), pick(effects));
      const own = [...list(Math.floor(next() * 3)), ...old, ...list(Math.floor(next() * 3))];
      const ours = editRulesFor(effectiveRules(agent, strictOwn(own)));
      const real = [...agent, ...own, ...ours];
      for (const ignoreCase of [false, true]) {
        for (const resource of resources) {
          const at = `seed ${String(seed)} ${resource} ignoreCase ${String(ignoreCase)}`;
          const is = editEffect(real, resource, { ignoreCase });
          if (editEffect(agent, resource, { ignoreCase }) === 'deny') expect(is, at).toBe('deny');
          if (editEffect([...agent, ...strictOwn(own)], resource, { ignoreCase }) === 'deny') {
            expect(is, at).toBe('deny');
          }
          // Nothing is allowed.
          expect(['ask', 'deny'], at).toContain(is);
        }
      }
    }
  });

  it('rules another window wrote that pass atLeastAsStrict decide at least as strictly as ours, for 2,000 random lists', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const next = random(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      const list = (n: number) =>
        Array.from({ length: n }, () => rule(pick(actions), pick(patterns), pick(effects)));
      const ours = editRulesFor([ALLOW_ALL, ...list(Math.floor(next() * 6))]);
      const asks = Array.from({ length: Math.floor(next() * 3) }, () =>
        rule('edit', pick(patterns), 'ask'),
      );
      const denies = [
        ...ours.filter((r) => r.effect === 'deny'),
        ...Array.from({ length: Math.floor(next() * 3) }, () =>
          rule('edit', pick(patterns), 'deny'),
        ),
      ].sort(() => next() - 0.5);
      const theirs = [rule('edit', '*', 'ask'), ...asks, ...denies];
      const at = `seed ${String(seed)}`;
      expect(atLeastAsStrict(theirs, ours), at).toBe(true);
      const base = [ALLOW_ALL, ...list(Math.floor(next() * 4))];
      for (const ignoreCase of [false, true]) {
        for (const resource of resources) {
          const mine = editEffect([...base, ...ours], resource, { ignoreCase }) ?? 'allow';
          const other = editEffect([...base, ...theirs], resource, { ignoreCase }) ?? 'allow';
          expect(rank[other], `${at} ${resource} ${String(ignoreCase)}`).toBeGreaterThanOrEqual(
            rank[mine],
          );
        }
      }
      // One deny of ours missing, or an allow, or an ask after a deny: not accepted.
      if (denies.length > 0 && ours.some((r) => r.effect === 'deny')) {
        const missing = ours.find((r) => r.effect === 'deny')!;
        const without = theirs.filter((r) => JSON.stringify(r) !== JSON.stringify(missing));
        expect(atLeastAsStrict(without, ours), at).toBe(false);
      }
      expect(atLeastAsStrict([...theirs, rule('edit', 'q', 'allow')], ours), at).toBe(false);
      if (denies.length > 0) {
        expect(atLeastAsStrict([...theirs, rule('edit', 'q', 'ask')], ours), at).toBe(false);
      }
    }
  });
});
describe('effectiveRules', () => {
  it("puts the agent's rules first, then the session's own: no config rules are added (they are in the agent's entry, P3)", () => {
    const agent = [ALLOW_ALL, rule('edit', 'cfg/*', 'deny')];
    const own = [rule('edit', 'own/*', 'deny')];
    expect(effectiveRules(agent, own)).toEqual([...agent, ...own]);
    expect(effectiveRules([], [])).toEqual([]);
  });

  it("a session's own deny stays a deny under ours", () => {
    const agent = [ALLOW_ALL];
    const own = [rule('edit', 'secret/*', 'deny')];
    const session = withOurRules(own, editRulesFor(effectiveRules(agent, own)));
    expect(editEffect([...agent, ...session], 'secret/k')).toBe('deny');
    expect(editEffect([...agent, ...session], 'open/k')).toBe('ask');
  });
});

describe('withOurRules and withoutOurRules (AC-3, F6)', () => {
  const ours = editRulesFor([ALLOW_ALL, rule('edit', 'cfg/*', 'deny')]);
  const marker = { agent: 'build', rules: ours };

  it('appends ours and takes exactly them out again: 0, 1, 30 and 1,000 own rules come back the same', () => {
    for (const n of [0, 1, 30, 1000]) {
      const own = filler(n);
      const written = withOurRules(own, ours);
      expect(written).toHaveLength(n + ours.length);
      expect(endsWith(written, ours)).toBe(true);
      expect(withoutOurRules(written, marker)).toEqual(own);
    }
  });

  it('leaves them while they are not the last rules: another client appended or changed one (F6)', () => {
    const written = withOurRules(filler(3), ours);
    expect(withoutOurRules([...written, rule('edit', 'x', 'allow')], marker)).toBeUndefined();
    const changed = structuredClone(written);
    changed[changed.length - 1] = rule('edit', 'cfg/*', 'ask');
    expect(withoutOurRules(changed, marker)).toBeUndefined();
    expect(withoutOurRules([], marker)).toBeUndefined();
    expect(withoutOurRules(ours.slice(1), marker)).toBeUndefined();
  });

  it('compares rule by rule', () => {
    expect(sameRules([], [])).toBe(true);
    expect(sameRules(ours, structuredClone(ours))).toBe(true);
    expect(sameRules(ours, ours.slice(1))).toBe(false);
    expect(endsWith([], [])).toBe(true);
  });
});

describe('withoutLastBlock, strictOwn, atLeastAsStrict (B1, M6)', () => {
  const ours = [ASK_EDITS, rule('edit', 'cfg/*', 'deny')];

  it('cuts ours out where they are: at the end, in the middle (a rule appended after them), the last run of several', () => {
    const own = [rule('shell', 'rm *', 'deny')];
    const other = rule('edit', 'x', 'allow');
    expect(withoutLastBlock([...own, ...ours], ours)).toEqual(own);
    expect(withoutLastBlock([...own, ...ours, other], ours)).toEqual([...own, other]);
    expect(withoutLastBlock([...ours, other, ...ours], ours)).toEqual([...ours, other]);
    expect(withoutLastBlock([...own, ASK_EDITS, other], ours)).toBeUndefined();
    expect(withoutLastBlock([], ours)).toBeUndefined();
    expect(withoutLastBlock(own, [])).toBeUndefined();
  });

  it('cuts a block of 1,000 rules out of 0, 1, 30 and 1,000 own rules', () => {
    const block = [
      ASK_EDITS,
      ...Array.from({ length: 999 }, (_, i) => rule('edit', `d${String(i)}`, 'deny')),
    ];
    for (const n of [0, 1, 30, 1000]) {
      const own = filler(n);
      expect(withoutLastBlock([...own, ...block], block)).toEqual(own);
    }
  });

  it('B1: an old copy of ours left in the own rules never turns a later agent deny into an ask', () => {
    const oldOurs = editRulesFor([ALLOW_ALL]);
    const own = [rule('shell', 'rm *', 'deny'), ...oldOurs, rule('edit', 'x', 'allow')];
    const reviewer = [ALLOW_ALL, rule('edit', '*', 'deny')];
    // Taken as own, the old `edit * ask` comes after the agent's deny.
    expect(deniesEdit(effectiveRules(reviewer, own), ['a.ts'])).toBe(false);
    const strict = strictOwn(own);
    expect(strict).toEqual([rule('shell', 'rm *', 'deny')]);
    expect(deniesEdit(effectiveRules(reviewer, strict), ['a.ts'])).toBe(true);
    const fresh = editRulesFor(effectiveRules(reviewer, strict));
    expect(editEffect([...reviewer, ...own, ...fresh], 'a.ts')).toBe('deny');
  });

  it('takes rules of another window as at least as strict only with `edit * ask` first, no allow, no ask after a deny, and every deny of ours', () => {
    expect(atLeastAsStrict(ours, ours)).toBe(true);
    expect(atLeastAsStrict([...ours, rule('edit', 'more', 'deny')], ours)).toBe(true);
    expect(atLeastAsStrict([ASK_EDITS], ours)).toBe(false);
    expect(atLeastAsStrict([rule('edit', 'cfg/*', 'deny'), ASK_EDITS], ours)).toBe(false);
    expect(atLeastAsStrict([...ours, rule('edit', 'y', 'ask')], ours)).toBe(false);
    expect(atLeastAsStrict([ASK_EDITS, rule('edit', 'y', 'allow'), ours[1]!], ours)).toBe(false);
    expect(atLeastAsStrict([], ours)).toBe(false);
  });

  it('deniesEdit counts a deny under either case rule (m2)', () => {
    expect(deniesEdit([ALLOW_ALL, rule('E*', 'x', 'deny')], ['x'])).toBe(true);
    expect(deniesEdit([ALLOW_ALL, rule('edit', 'SRC/*', 'deny')], ['src/a.ts'])).toBe(true);
    expect(deniesEdit([ALLOW_ALL, rule('edit', 'src/*', 'deny')], ['lib/a.ts'])).toBe(false);
  });
});

describe('deniesEdit (the race, F5)', () => {
  const agent = [ALLOW_ALL, rule('edit', '*', 'deny'), rule('edit', 'notes/*', 'allow')];

  it("denies where the agent's last matching rule denies, for any resource of the request", () => {
    expect(deniesEdit(agent, ['src/a.ts'])).toBe(true);
    expect(deniesEdit(agent, ['notes/a.md'])).toBe(false);
    expect(deniesEdit(agent, ['notes/a.md', 'src/a.ts'])).toBe(true);
    expect(deniesEdit(agent, [])).toBe(false);
  });

  it('1,000 resources and 1,000 rules', () => {
    const many = [
      ALLOW_ALL,
      ...Array.from({ length: 999 }, (_, i) => rule('edit', `d${String(i)}/*`, 'deny')),
    ];
    const resources = Array.from({ length: 1000 }, (_, i) => `ok${String(i)}/f`);
    expect(deniesEdit(many, resources)).toBe(false);
    expect(deniesEdit(many, [...resources, 'd998/f'])).toBe(true);
  });
});

describe('keepsResidue: a marker without rules after a switch away, or for ours without the marker (N1, R1, R3, R8, R9, R11)', () => {
  it('0 rules: nothing can be a copy of ours that asks, the residue goes, also with `changed`', () => {
    expect(keepsResidue([], false)).toBe(false);
    expect(keepsResidue([], true)).toBe(false);
  });

  it('1 rule: any `edit … ask` (the shape of every rule of ours that is not a deny) keeps it; a deny, an allow or another action does not', () => {
    expect(keepsResidue([ASK_EDITS], false)).toBe(true);
    // R9: a copy without its first rule still asks where the agent denies.
    expect(keepsResidue([rule('edit', 'notes/*', 'ask')], false)).toBe(true);
    expect(keepsResidue([rule('edit', '*', 'deny')], true)).toBe(false);
    expect(keepsResidue([rule('shell', '*', 'ask')], true)).toBe(false);
    // Rules for `write` or `patch` never match an edit (P1).
    expect(keepsResidue([rule('write', '*', 'ask')], true)).toBe(false);
    // R11: our blocks hold no `allow`, so an allow is never ours, also with `changed`.
    expect(keepsResidue([rule('edit', 'notes/*', 'allow')], false)).toBe(false);
    expect(keepsResidue([rule('edit', 'notes/*', 'allow')], true)).toBe(false);
    expect(keepsResidue([ALLOW_ALL], true)).toBe(false);
    // An ask whose action matches `edit` only as a wildcard or without case (m2): an altered copy
    // of ours only counts with `changed`.
    for (const action of ['E*', 'Edit', '*', 'e*']) {
      expect(keepsResidue([rule(action, 'x', 'ask')], false), action).toBe(false);
      expect(keepsResidue([rule(action, 'x', 'ask')], true), action).toBe(true);
    }
  });

  it('n rules: a second copy of ours (R1) keeps it; only denies, allows and other actions drop it', () => {
    const block = editRulesFor([ALLOW_ALL, rule('edit', 'cfg/*', 'deny')]);
    expect(keepsResidue([...filler(30), ...block], false)).toBe(true);
    expect(keepsResidue([...filler(30), rule('edit', 'cfg/*', 'deny')], true)).toBe(false);
    expect(keepsResidue([...filler(29), rule('edit', 'x', 'allow')], true)).toBe(false);
  });

  it('1,000 rules and a 4,000-character pattern', () => {
    const denies = Array.from({ length: 1000 }, (_, i) => rule('edit', `d${String(i)}/*`, 'deny'));
    expect(keepsResidue(denies, true)).toBe(false);
    expect(keepsResidue([...denies.slice(1), ASK_EDITS], false)).toBe(true);
    const long = 'x'.repeat(4000);
    expect(keepsResidue([...filler(999), rule('edit', long, 'ask')], false)).toBe(true);
    expect(keepsResidue([...filler(999), rule('edit', long, 'allow')], true)).toBe(false);
    // A 4,000-character action is matched in linear time (wildcard.ts).
    expect(keepsResidue([rule(`${'*'.repeat(3999)}t`, '*', 'ask')], true)).toBe(true);
    expect(keepsResidue([rule(`${'*'.repeat(3999)}x`, '*', 'ask')], true)).toBe(false);
  });
});

describe('asksLikeOurs: a rule that may be a copy of ours that asks (R8, R9)', () => {
  it('every rule of a block of ours that is not a deny, and no rule of another shape', () => {
    const ours = editRulesFor([ALLOW_ALL, rule('edit', 'cfg/*', 'deny'), rule('e*', 'n/*', 'ask')]);
    expect(ours.filter((each) => each.effect !== 'deny').every((each) => asksLikeOurs(each))).toBe(
      true,
    );
    expect(asksLikeOurs(rule('edit', '*', 'deny'))).toBe(false);
    expect(asksLikeOurs(rule('edit', '*', 'allow'), true)).toBe(false);
    expect(asksLikeOurs(rule('write', '*', 'ask'), true)).toBe(false);
  });
});

describe('the marker `vscodeExt.perChange`', () => {
  const marker = { agent: 'build', rules: [ASK_EDITS, rule('edit', 'cfg/*', 'deny')] };

  it('is written with every other key kept, and taken out the same way', () => {
    const metadata: Json = { other: 1, 'vscodeExt.modes': { review: 'perChange' } };
    const written = withMarker(metadata, marker);
    expect(written).toEqual({ ...metadata, [MARKER_KEY]: marker });
    expect(markerOf(written)).toEqual(marker);
    expect(withMarker(written, undefined)).toEqual(metadata);
    expect(withMarker(undefined, undefined)).toEqual({});
  });

  it('keeps `changed` (F6) only as `true`', () => {
    const changed = { ...marker, changed: true as const };
    expect(markerOf(withMarker({}, changed))).toEqual(changed);
    expect(markerOf({ [MARKER_KEY]: { ...marker, changed: 'yes' } })).toEqual(marker);
    expect(markerOf({ [MARKER_KEY]: { ...marker, changed: false } })).toEqual(marker);
  });

  it('a marker that is not `{agent, rules}` is none', () => {
    for (const raw of [
      undefined,
      null,
      'x',
      {},
      { agent: 1, rules: [] },
      { agent: 'b' },
      { agent: 'b', rules: [{ action: 'edit' }] },
    ]) {
      expect(markerOf({ [MARKER_KEY]: raw }), JSON.stringify(raw)).toBeUndefined();
    }
    expect(markerOf(undefined)).toBeUndefined();
  });

  it('fits up to 1 MiB of JSON: 1,000 rules of 100 characters do, 1,000 of 4,000 do not', () => {
    const of = (n: number, length: number) => ({
      agent: 'build',
      rules: Array.from({ length: n }, () => rule('edit', 'p'.repeat(length), 'deny')),
    });
    expect(markerFits(of(0, 1))).toBe(true);
    expect(markerFits(of(1000, 100))).toBe(true);
    expect(markerFits(of(1, 4000))).toBe(true);
    expect(markerFits(of(1000, 4000))).toBe(false);
    expect(JSON.stringify(of(1000, 4000)).length).toBeGreaterThan(MAX_MARKER_CHARS);
  });
});

describe('catalogAgrees: an agent list read after the catalog loaded', () => {
  const doc = (info: Json): Json => ({ type: 'document', path: '/c/opencode.json', info });
  const agents = [
    { id: 'build', permissions: [ALLOW_ALL, rule('edit', 'cfg/*', 'deny')] },
    {
      id: 'reviewer',
      permissions: [ALLOW_ALL, rule('edit', 'cfg/*', 'deny'), rule('edit', '*', 'deny')],
    },
  ];

  it('agrees with 0 config documents, and with 1 and 5 whose agents are listed and whose rules every agent has', () => {
    expect(catalogAgrees(agents, [])).toBe(true);
    expect(catalogAgrees(agents, [{ type: 'directory', path: '/c' }])).toBe(true);
    expect(
      catalogAgrees(agents, [
        doc({ permissions: [rule('edit', 'cfg/*', 'deny')], agents: { reviewer: {} } }),
      ]),
    ).toBe(true);
    const five = Array.from({ length: 5 }, () =>
      doc({ permissions: [rule('edit', 'cfg/*', 'deny')] }),
    );
    expect(catalogAgrees(agents, five)).toBe(true);
  });

  it('does not agree before the catalog loaded: a config agent is missing, or an agent lacks a config rule', () => {
    const early = [{ id: 'build', permissions: [ALLOW_ALL] }];
    expect(catalogAgrees(early, [doc({ permissions: [rule('edit', 'cfg/*', 'deny')] })])).toBe(
      false,
    );
    expect(catalogAgrees(early, [doc({ agents: { reviewer: { mode: 'subagent' } } })])).toBe(false);
    // A disabled agent is not listed.
    expect(catalogAgrees(early, [doc({ agents: { reviewer: { disabled: true } } })])).toBe(true);
    // Rules it cannot read never agree.
    expect(catalogAgrees(agents, [doc({ permissions: [{ action: 'edit' }] })])).toBe(false);
  });
});
