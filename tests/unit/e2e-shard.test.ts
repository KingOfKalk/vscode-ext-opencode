// The balanced E2E shards (scripts/e2e-shard.mjs, issue #397): every test in exactly one shard,
// also for titles the `--test-list` file cannot address exactly.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addressable,
  entryLine,
  listedTests,
  listingHash,
  main,
  planShards,
  ranCount,
  units,
} from '../../scripts/e2e-shard.mjs';

interface Suite {
  title: string;
  file?: string;
  specs?: { title: string; file: string; tests: { projectName: string }[] }[];
  suites?: Suite[];
}

/** A JSON list report of one project; `tree` maps describe titles to subtrees, tests to null. */
function report(files: Record<string, Record<string, unknown>>, errors: unknown[] = []) {
  const build = (title: string, file: string, tree: Record<string, unknown>): Suite => {
    const suite: Suite = { title, specs: [], suites: [] };
    for (const [name, child] of Object.entries(tree)) {
      if (child === null)
        suite.specs?.push({ title: name, file, tests: [{ projectName: 'chromium' }] });
      else suite.suites?.push(build(name, file, child as Record<string, unknown>));
    }
    return suite;
  };
  return {
    errors,
    suites: Object.entries(files).map(([file, tree]) => ({ ...build(file, file, tree), file })),
  };
}

const HASH = 'a'.repeat(64);

function flat(n: number, prefix = 't'): Record<string, null> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${String(i)}`, null]));
}

/**
 * What Playwright 1.65 does with a `--test-list` file (loadTestList in its runner): the tests each
 * line selects.
 */
function select(lines: readonly string[], tests: ReturnType<typeof listedTests>) {
  const descriptions = lines
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const delimiter = line.includes('›') ? '›' : '>';
      const tokens = line.split(delimiter).map((token) => token.trim());
      let project: string | undefined;
      if (tokens[0]?.startsWith('[') && tokens[0].endsWith(']')) {
        project = tokens[0].slice(1, -1);
        tokens.shift();
      }
      return { project, file: tokens[0], titlePath: tokens.slice(1) };
    });
  return tests.filter((test) =>
    descriptions.some(
      (d) =>
        (d.project === undefined || d.project === test.project) &&
        d.file === test.file &&
        d.titlePath.length <= test.path.length &&
        d.titlePath.every((part, i) => test.path[i] === part),
    ),
  );
}

/** Every test is selected by exactly one shard, and each shard's count is what it selects. */
function expectPartition(listReport: ReturnType<typeof report>, shards: number) {
  const tests = listedTests(listReport);
  const { total, plans } = planShards(listReport, shards);
  expect(total).toBe(tests.length);
  const seen = new Map<(typeof tests)[number], number>();
  for (const plan of plans) {
    const selected = select(plan.entries, tests);
    expect(selected.length).toBe(plan.expected);
    for (const test of selected) seen.set(test, (seen.get(test) ?? 0) + 1);
  }
  expect(seen.size).toBe(tests.length);
  expect([...seen.values()].every((n) => n === 1)).toBe(true);
  return plans;
}

describe('listedTests', () => {
  it('walks files, nested describes and tests in list order', () => {
    const tests = listedTests(report({ 'a.spec.ts': { top: null, d: { e: { x: null } } } }));
    expect(tests).toEqual([
      { project: 'chromium', file: 'a.spec.ts', path: ['top'] },
      { project: 'chromium', file: 'a.spec.ts', path: ['d', 'e', 'x'] },
    ]);
  });

  it('is empty for a report without suites', () => {
    expect(listedTests({})).toEqual([]);
  });
});

describe('addressable and entryLine', () => {
  it('takes `>`, quotes and non-ASCII; not `›`, line breaks or outer spaces', () => {
    expect(addressable('a > b "c" \'d\' äöü 日本 😀')).toBe(true);
    expect(addressable('a › b')).toBe(false);
    expect(addressable('a\nb')).toBe(false);
    expect(addressable(' a')).toBe(false);
    expect(addressable('a ')).toBe(false);
  });

  it('joins project, file and path with `›`', () => {
    expect(entryLine('chromium', 'a.spec.ts', ['d', 't'])).toBe('[chromium] › a.spec.ts › d › t');
    expect(entryLine('chromium', 'a.spec.ts', [])).toBe('[chromium] › a.spec.ts');
  });
});

describe('planShards', () => {
  it('0 tests listed fails loudly', () => {
    expect(() => planShards(report({}), 3)).toThrow('no tests listed');
    expect(() => planShards(report({ 'a.spec.ts': {} }), 3)).toThrow('no tests listed');
  });

  it('a listing with errors fails', () => {
    expect(() => planShards(report({ 'a.spec.ts': flat(3) }, [{ message: 'x' }]), 3)).toThrow(
      /listing the tests failed/,
    );
  });

  it('rejects a bad shard count', () => {
    expect(() => planShards(report({ 'a.spec.ts': flat(1) }), 0)).toThrow();
  });

  it('1 test: one shard has it, the other two are empty with 0 expected', () => {
    const plans = expectPartition(report({ 'a.spec.ts': flat(1) }), 3);
    expect(plans.map((p) => p.expected)).toEqual([1, 0, 0]);
    expect(plans[1]?.entries).toEqual([]);
  });

  it('2 tests: 1, 1 and 0', () => {
    const plans = expectPartition(report({ 'a.spec.ts': flat(2) }), 3);
    expect(plans.map((p) => p.expected)).toEqual([1, 1, 0]);
  });

  it('deals round-robin: test i to shard i mod 3', () => {
    const plans = expectPartition(report({ 'a.spec.ts': flat(7) }), 3);
    expect(plans[0]?.entries).toEqual([
      '[chromium] › a.spec.ts › t0',
      '[chromium] › a.spec.ts › t3',
      '[chromium] › a.spec.ts › t6',
    ]);
    expect(plans.map((p) => p.expected)).toEqual([3, 2, 2]);
  });

  it('1149 tests in 14 files: 383 each, disjoint, together all of them', () => {
    const files: Record<string, Record<string, unknown>> = {};
    for (let f = 0; f < 14; f += 1) {
      files[`f${String(f)}.spec.ts`] = { group: flat(f === 0 ? 83 : 82) };
    }
    const listReport = report(files);
    expect(listedTests(listReport)).toHaveLength(1149);
    const plans = expectPartition(listReport, 3);
    expect(plans.map((p) => p.expected)).toEqual([383, 383, 383]);
  });

  it('titles with `>`, quotes and non-ASCII get an entry of their own', () => {
    const titles = {
      'a > b': null,
      'say "hi" and \'bye\'': null,
      'Größe 日本 😀': null,
      '#1': null,
    };
    const plans = expectPartition(report({ 'a.spec.ts': { d: titles } }), 4);
    expect(plans.map((p) => p.expected)).toEqual([1, 1, 1, 1]);
    expect(plans[0]?.entries).toEqual(['[chromium] › a.spec.ts › d › #1']);
    expect(plans[2]?.entries).toEqual(['[chromium] › a.spec.ts › d › a > b']);
  });

  it('a title with `›` goes with its describe, as one unit', () => {
    const plans = expectPartition(
      report({ 'a.spec.ts': { x: null, d: { 'a › b': null, ok: null, more: null }, y: null } }),
      3,
    );
    expect(plans.flatMap((p) => p.entries)).toContain('[chromium] › a.spec.ts › d');
    expect(plans.map((p) => p.expected).sort()).toEqual([1, 1, 3]);
  });

  it('a top-level title with a line break or outer spaces takes the whole file', () => {
    const plans = expectPartition(
      report({ 'a.spec.ts': { 'x\ny': null, d: { t: null } }, 'b.spec.ts': flat(2) }),
      3,
    );
    expect(plans.flatMap((p) => p.entries)).toContain('[chromium] › a.spec.ts');
    expectPartition(report({ 'a.spec.ts': { ' padded': null, z: null } }), 2);
  });

  it('a describe with the title of a test beside it is one unit (the prefix selects both)', () => {
    const plans = expectPartition(report({ 'a.spec.ts': { x: null, d: { x: { y: null } } } }), 3);
    expect(plans.map((p) => p.expected)).toEqual([1, 1, 0]);
    expectPartition(report({ 'a.spec.ts': { x: null } }), 3);
    const same = report({ 'a.spec.ts': {} });
    same.suites[0]?.specs?.push({
      title: 'x',
      file: 'a.spec.ts',
      tests: [{ projectName: 'chromium' }],
    });
    same.suites[0]?.suites?.push({
      title: 'x',
      specs: [{ title: 'y', file: 'a.spec.ts', tests: [{ projectName: 'chromium' }] }],
    });
    expect(expectPartition(same, 3).map((p) => p.expected)).toEqual([2, 0, 0]);
  });

  it('a file name the list cannot address fails', () => {
    expect(() => planShards(report({ 'a.spec.ts:12': flat(1) }), 3)).toThrow(/test file name/);
  });

  it('an untitled describe goes with its parent (Playwright leaves it out of the title path)', () => {
    const plans = expectPartition(
      report({ 'a.spec.ts': { d: { '': { x: null, y: null } }, z: null } }),
      3,
    );
    expect(plans.flatMap((p) => p.entries)).toContain('[chromium] › a.spec.ts › d');
    expect(plans.map((p) => p.expected).sort()).toEqual([0, 1, 2]);
  });

  it('the same tests listed in another order give the same plans and the same hash', () => {
    const forward = report({ 'a.spec.ts': flat(5), 'b.spec.ts': { d: flat(4, 'u') } });
    const backward = report({ 'b.spec.ts': { d: flat(4, 'u') }, 'a.spec.ts': flat(5) });
    backward.suites.forEach((suite) => suite.suites?.forEach((d) => d.specs?.reverse()));
    backward.suites.forEach((suite) => suite.specs?.reverse());
    expect(listedTests(backward)).not.toEqual(listedTests(forward));
    const a = planShards(forward, 3);
    const b = planShards(backward, 3);
    expect(b.plans).toEqual(a.plans);
    expect(b.listing).toBe(a.listing);
    expect(a.listing).toMatch(/^[0-9a-f]{64}$/);
  });

  it('another set of tests gives another hash', () => {
    const one = listingHash(listedTests(report({ 'a.spec.ts': flat(5) })));
    expect(listingHash(listedTests(report({ 'a.spec.ts': flat(4) })))).not.toBe(one);
    expect(listingHash(listedTests(report({ 'b.spec.ts': flat(5) })))).not.toBe(one);
    expect(listingHash(listedTests(report({ 'a.spec.ts': { d: flat(5) } })))).not.toBe(one);
  });
});

describe('units', () => {
  it('keeps list order', () => {
    const tests = listedTests(report({ 'a.spec.ts': { b: null, a: null } }));
    expect(units(tests).map((u) => u.path)).toEqual([['b'], ['a']]);
  });
});

describe('ranCount', () => {
  it('adds every status', () => {
    expect(ranCount({ stats: { expected: 380, unexpected: 1, flaky: 1, skipped: 1 } })).toBe(383);
    expect(() =>
      ranCount({ stats: { expected: -1, unexpected: 0, flaky: 0, skipped: 0 } }),
    ).toThrow();
  });
});

describe('main', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'e2e-shard-'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('plan writes the list of one shard and its counts', () => {
    writeFileSync(join(dir, 'list.json'), JSON.stringify(report({ 'a.spec.ts': flat(4) })));
    const env = { GITHUB_OUTPUT: join(dir, 'out') };
    const args = ['--list', join(dir, 'list.json'), '--shards', '3', '--shard', '1'];
    expect(main(['plan', ...args, '--out', join(dir, 'tests.txt')], env)).toBe(0);
    expect(readFileSync(join(dir, 'tests.txt'), 'utf8')).toBe(
      '[chromium] › a.spec.ts › t0\n[chromium] › a.spec.ts › t3\n',
    );
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toMatch(
      /^expected=2\ntotal=4\nlisting=[0-9a-f]{64}\n$/,
    );
  });

  it('plan fails on a shard out of range', () => {
    writeFileSync(join(dir, 'list.json'), JSON.stringify(report({ 'a.spec.ts': flat(4) })));
    expect(() =>
      main([
        'plan',
        '--list',
        join(dir, 'list.json'),
        '--shards',
        '3',
        '--shard',
        '4',
        '--out',
        'x',
      ]),
    ).toThrow(/--shard/);
  });

  function check(expected: number, stats?: Record<string, number>, listing = HASH) {
    const args = ['check', '--expected', String(expected), '--total', '9', '--shard', '2'];
    args.push('--listing', listing);
    args.push('--shards', '3', '--out', join(dir, 'result.json'));
    if (stats) {
      writeFileSync(join(dir, 'report.json'), JSON.stringify({ stats }));
      args.push('--report', join(dir, 'report.json'));
    }
    return main(args, {});
  }

  it('check passes when the shard ran its list and writes the result', () => {
    expect(check(3, { expected: 2, unexpected: 0, flaky: 1, skipped: 0 })).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'))).toEqual({
      shard: 2,
      shards: 3,
      total: 9,
      listing: HASH,
      expected: 3,
      ran: 3,
      passed: 2,
      failed: 0,
      flaky: 1,
      skipped: 0,
    });
  });

  it('check fails when the count differs', () => {
    expect(check(3, { expected: 2, unexpected: 0, flaky: 0, skipped: 0 })).toBe(1);
    expect(check(3, { expected: 4, unexpected: 0, flaky: 0, skipped: 0 })).toBe(1);
  });

  it('an empty shard passes with 0 and no report; a missing report with tests planned fails', () => {
    expect(check(0)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'))).toMatchObject({ ran: 0 });
    expect(() => check(2)).toThrow(/no test report/);
  });

  it('check rejects a listing hash that is not one', () => {
    const stats = { expected: 3, unexpected: 0, flaky: 0, skipped: 0 };
    expect(() => check(3, stats, '')).toThrow(/--listing/);
    expect(() => check(3, stats, 'A'.repeat(64))).toThrow(/--listing/);
    expect(() => check(3, stats, `${HASH}\n`)).toThrow(/--listing/);
  });

  it('rejects an unknown command', () => {
    expect(() => main(['x'])).toThrow(/usage/);
  });
});
