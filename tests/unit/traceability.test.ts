// The "Test" column of the traceability (SPEC-DIST-05, scripts/check-traceability.mjs): the script
// on fixtures (an AC with 0, 1 and 5 tests, one only on the release checklist, a renamed test file,
// a Should AC without a test, a very large set), and on the real specs: every Must AC has a test or
// a checklist line or is an accepted gap with a reason, and the committed table is current.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ACCEPTED_GAPS,
  buildRows,
  CHECKLIST_FILE,
  collect,
  findGaps,
  findReferences,
  main,
  parsePriorities,
  parseSpecs,
  renderTable,
  renderTraceability,
  scanChecklist,
  scanTests,
  summarize,
  TRACE_FILE,
} from '../../scripts/check-traceability.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const SPEC = [
  '# Spec',
  '',
  '## SPEC-AAA-01 Item one',
  '',
  '- Some bullet that is no criterion.',
  '',
  '**Acceptance criteria**',
  '',
  '- AC-1 Given a thing, then it works.',
  '- **AC-2:** a second one.',
  '  - AC-3 an indented one',
  '- AC-3a a lettered one.',
  '- AC-1 the same ID again, ignored.',
  '',
  '## SPEC-AAA-02 Item two',
  '',
  '- AC-1 One criterion.',
  '',
  '## Not a spec item',
  '',
  '- AC-1 belongs to no item.',
  '',
  '## SPEC-AAA-03 Item three',
  '',
  'No criteria.',
].join('\n');

const MATRIX = [
  '| PRD ID | Prio | Spec items | Status |',
  '| --- | --- | --- | --- |',
  '| FR-AAA-01 | Must | SPEC-AAA-01, SPEC-AAA-03 (FR-AAA-01.1) | specified |',
  '| FR-AAA-02 | Should | SPEC-AAA-01, SPEC-AAA-02 | specified |',
  '| FR-AAA-03 | Could | SPEC-AAA-04 | specified |',
  '| FR-AAA-04 | Rejected | SPEC-AAA-05 | rejected |',
].join('\n');

/** The rows of the fixture spec: tests and checklist as given. */
function rowsOf(options: {
  tests?: Record<string, string[]>;
  checklist?: Record<string, string[]>;
  accepted?: { ac: string; reason: string }[];
  matrix?: string;
}) {
  const toMap = (input: Record<string, string[]> = {}) =>
    new Map(Object.entries(input).map(([key, values]) => [key, new Set(values)]));
  return buildRows({
    items: parseSpecs([{ path: 'docs/specs/a.md', text: SPEC }]),
    priorities: parsePriorities(options.matrix ?? MATRIX),
    tests: toMap(options.tests),
    checklist: toMap(options.checklist),
    accepted: options.accepted ?? [],
  });
}

describe('parseSpecs', () => {
  it('lists the ACs of each item in its section, once each, in both bullet styles', () => {
    const items = parseSpecs([{ path: 'docs/specs/a.md', text: SPEC }]);
    expect(items.map((item) => [item.id, item.acs.map((ac) => ac.id)])).toEqual([
      ['SPEC-AAA-01', ['AC-1', 'AC-2', 'AC-3', 'AC-3a']],
      ['SPEC-AAA-02', ['AC-1']],
      ['SPEC-AAA-03', []],
    ]);
    expect(items[0]?.file).toBe('docs/specs/a.md');
  });

  it('reads no files: no items; a spec without items: none', () => {
    expect(parseSpecs([])).toEqual([]);
    expect(parseSpecs([{ path: 'x.md', text: '# Title\n\n- AC-1 stray\n' }])).toEqual([]);
  });

  it('reads 1,000 items of 30 criteria each', () => {
    const text = Array.from({ length: 1_000 }, (_, i) =>
      [
        `## SPEC-BIG-${String(i)} Item`,
        ...Array.from({ length: 30 }, (_, n) => `- AC-${String(n + 1)} text`),
      ].join('\n'),
    ).join('\n\n');
    const items = parseSpecs([{ path: 'big.md', text }]);
    expect(items).toHaveLength(1_000);
    expect(items.every((item) => item.acs.length === 30)).toBe(true);
  });
});

describe('parsePriorities', () => {
  it('takes the highest priority of the rows that list an item; Rejected rows count for nothing', () => {
    const map = parsePriorities(MATRIX);
    expect(map.get('SPEC-AAA-01')).toBe('Must');
    expect(map.get('SPEC-AAA-02')).toBe('Should');
    expect(map.get('SPEC-AAA-03')).toBe('Must');
    expect(map.get('SPEC-AAA-04')).toBe('Could');
    expect(map.has('SPEC-AAA-05')).toBe(false);
  });

  it('is empty for a text without a matrix', () => {
    expect(parsePriorities('')).toEqual(new Map());
  });
});

describe('findReferences', () => {
  it('finds one AC, in a test title or a comment', () => {
    expect([...findReferences("it('x (SPEC-AAA-01 AC-1)', () => {})")]).toEqual([
      'SPEC-AAA-01 AC-1',
    ]);
    expect([...findReferences('// SPEC-AAA-01 AC-2: the second')]).toEqual(['SPEC-AAA-01 AC-2']);
  });

  it('finds lists, "and" and ranges of one item, and lettered ACs', () => {
    expect([...findReferences('SPEC-AAA-01 AC-1, AC-2')].sort()).toEqual([
      'SPEC-AAA-01 AC-1',
      'SPEC-AAA-01 AC-2',
    ]);
    expect([...findReferences('SPEC-AAA-01 AC-1 and AC-3')].sort()).toEqual([
      'SPEC-AAA-01 AC-1',
      'SPEC-AAA-01 AC-3',
    ]);
    expect([...findReferences('SPEC-AAA-01 AC-2–4')].sort()).toEqual([
      'SPEC-AAA-01 AC-2',
      'SPEC-AAA-01 AC-3',
      'SPEC-AAA-01 AC-4',
    ]);
    expect([...findReferences('SPEC-AAA-01 AC-3a')]).toEqual(['SPEC-AAA-01 AC-3a']);
  });

  it('finds two items in one line, and ignores a bare AC, an item without an AC and "AC-1, 2 files"', () => {
    expect([...findReferences('SPEC-AAA-01 AC-1; SPEC-BBB-02 AC-4')].sort()).toEqual([
      'SPEC-AAA-01 AC-1',
      'SPEC-BBB-02 AC-4',
    ]);
    expect([...findReferences('AC-1 only, SPEC-AAA-01 alone, (AC-2)')]).toEqual([]);
    expect([...findReferences('SPEC-AAA-01 AC-1, 2 files')]).toEqual(['SPEC-AAA-01 AC-1']);
  });

  it('does not expand a huge range', () => {
    expect([...findReferences('SPEC-AAA-01 AC-1–99999')]).toEqual(['SPEC-AAA-01 AC-1']);
  });

  it('reads a text of 1,000,000 characters', () => {
    const text = `${'x'.repeat(1_000_000)} SPEC-AAA-01 AC-1`;
    expect([...findReferences(text)]).toEqual(['SPEC-AAA-01 AC-1']);
  });
});

describe('scanTests and scanChecklist', () => {
  it('collects the files per AC, never counting the own test', () => {
    const found = scanTests([
      { path: 'tests/unit/a.test.ts', text: '// SPEC-AAA-01 AC-1' },
      { path: 'tests/unit/b.test.ts', text: "it('SPEC-AAA-01 AC-1, AC-2', () => {})" },
      { path: 'tests/unit/traceability.test.ts', text: 'SPEC-AAA-01 AC-9' },
    ]);
    expect([...(found.get('SPEC-AAA-01 AC-1') ?? [])].sort()).toEqual([
      'tests/unit/a.test.ts',
      'tests/unit/b.test.ts',
    ]);
    expect([...(found.get('SPEC-AAA-01 AC-2') ?? [])]).toEqual(['tests/unit/b.test.ts']);
    expect(found.has('SPEC-AAA-01 AC-9')).toBe(false);
  });

  it('reads the lines of the checklist that start with an ID, with or without a checkbox', () => {
    const found = scanChecklist(
      [
        '- [ ] RC-ENV-1: macOS. SPEC-AAA-01 AC-1.',
        '- [x] RC-ENV-2: done. SPEC-AAA-01 AC-1, AC-2.',
        '- RC-CORE-1: a step. SPEC-AAA-02 AC-1.',
        '1. RC-X-1: numbered. SPEC-AAA-02 AC-2.',
        'A paragraph that names SPEC-AAA-01 AC-3.',
        '- [ ] A line without an ID names SPEC-AAA-01 AC-4.',
      ].join('\n'),
    );
    expect([...(found.get('SPEC-AAA-01 AC-1') ?? [])].sort()).toEqual(['RC-ENV-1', 'RC-ENV-2']);
    expect([...(found.get('SPEC-AAA-01 AC-2') ?? [])]).toEqual(['RC-ENV-2']);
    expect([...(found.get('SPEC-AAA-02 AC-1') ?? [])]).toEqual(['RC-CORE-1']);
    expect([...(found.get('SPEC-AAA-02 AC-2') ?? [])]).toEqual(['RC-X-1']);
    expect(found.has('SPEC-AAA-01 AC-3')).toBe(false);
    expect(found.has('SPEC-AAA-01 AC-4')).toBe(false);
  });
});

describe('rows, gaps and the table', () => {
  it('an AC with 0, 1 and 5 tests: the table lists none, one file and five files', () => {
    const five = Array.from({ length: 5 }, (_, i) => `tests/unit/t${String(i)}.test.ts`);
    const rows = rowsOf({
      tests: { 'SPEC-AAA-01 AC-2': ['tests/unit/one.test.ts'], 'SPEC-AAA-01 AC-3': five },
    });
    const table = renderTable(rows).split('\n');
    expect(table).toContain('| SPEC-AAA-01 AC-1 | Must | - |');
    expect(table).toContain('| SPEC-AAA-01 AC-2 | Must | `tests/unit/one.test.ts` |');
    expect(table).toContain(
      `| SPEC-AAA-01 AC-3 | Must | ${five.map((p) => `\`${p}\``).join(', ')} |`,
    );
    expect(findGaps(rows).missing).toEqual(['SPEC-AAA-01 AC-1', 'SPEC-AAA-01 AC-3a']);
  });

  it('an AC only on the checklist is covered, and the table names the line', () => {
    const rows = rowsOf({
      tests: { 'SPEC-AAA-01 AC-2': ['tests/unit/one.test.ts'], 'SPEC-AAA-01 AC-3': ['t.ts'] },
      checklist: { 'SPEC-AAA-01 AC-1': ['RC-ENV-1', 'RC-ENV-2'], 'SPEC-AAA-01 AC-3a': ['RC-A-1'] },
    });
    expect(findGaps(rows).missing).toEqual([]);
    expect(renderTable(rows)).toContain('| SPEC-AAA-01 AC-1 | Must | `RC-ENV-1`, `RC-ENV-2` |');
    expect(summarize(rows)).toMatchObject({ onlyChecklist: 2, byTests: 2, byChecklist: 2 });
  });

  it('a Should row without a test is allowed; so is an item no PRD row lists', () => {
    const rows = rowsOf({ tests: {} });
    const should = rows.find((row) => row.key === 'SPEC-AAA-02 AC-1');
    expect(should?.prio).toBe('Should');
    expect(findGaps(rows).missing).not.toContain('SPEC-AAA-02 AC-1');
    const unlisted = rowsOf({ matrix: '' });
    expect(unlisted.every((row) => row.prio === '-')).toBe(true);
    expect(findGaps(unlisted).missing).toEqual([]);
  });

  it('an accepted gap passes with its reason in the table; a covered, a Should or an unknown one fails', () => {
    const accepted = [{ ac: 'SPEC-AAA-01 AC-1', reason: 'because' }];
    const rows = rowsOf({ accepted });
    expect(findGaps(rows, accepted).missing).not.toContain('SPEC-AAA-01 AC-1');
    expect(renderTable(rows)).toContain('none (accepted gap');
    const covered = rowsOf({ accepted, tests: { 'SPEC-AAA-01 AC-1': ['t.ts'] } });
    expect(findGaps(covered, accepted).stale).toEqual(['SPEC-AAA-01 AC-1']);
    const should = [{ ac: 'SPEC-AAA-02 AC-1', reason: 'because' }];
    expect(findGaps(rowsOf({ accepted: should }), should).stale).toEqual(['SPEC-AAA-02 AC-1']);
    const unknown = [{ ac: 'SPEC-AAA-09 AC-1', reason: 'because' }];
    expect(findGaps(rowsOf({ accepted: unknown }), unknown).stale).toEqual(['SPEC-AAA-09 AC-1']);
    const unexplained = [{ ac: 'SPEC-AAA-01 AC-1', reason: ' ' }];
    expect(findGaps(rowsOf({ accepted: unexplained }), unexplained).unexplained).toEqual([
      'SPEC-AAA-01 AC-1',
    ]);
  });

  it('writes the section "## Tests" and nothing else of traceability.md', () => {
    const rows = rowsOf({});
    const source = '# Title\n\n## Matrix\n\ntext\n\n## Tests\n\nold text\n\n## After\n\nkept\n';
    const written = renderTraceability(source, rows);
    expect(written).toContain('## Matrix\n\ntext\n');
    expect(written).toContain('| SPEC-AAA-01 AC-1 | Must | - |');
    expect(written).not.toContain('old text');
    expect(written).toContain('## After\n\nkept\n');
    expect(renderTraceability(written, rows)).toBe(written);
    expect(() => renderTraceability('# No section\n', rows)).toThrow('## Tests');
  });
});

describe('a project on disk', () => {
  let root: string;
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const run = (...args: string[]) => {
    const lines: string[] = [];
    const code = main(args, { root, accepted: [], out: (line) => lines.push(line) });
    return { code, lines };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'traceability-'));
    put('docs/specs/a.md', SPEC);
    put(TRACE_FILE, `${MATRIX}\n\n## Tests\n\nold\n`);
    put(CHECKLIST_FILE, '- [ ] RC-ENV-1: one. SPEC-AAA-01 AC-1.\n');
    put(
      'tests/unit/a.test.ts',
      "it('SPEC-AAA-01 AC-2', () => {});\n// SPEC-AAA-01 AC-3\n// SPEC-AAA-01 AC-3a\n",
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('--report prints the numbers and always succeeds; the check fails on the stale table first', () => {
    const report = run('--report');
    expect(report.code).toBe(0);
    expect(report.lines[0]).toContain('0 gaps');
    expect(run().code).toBe(1);
    expect(run().lines.join('\n')).toContain('out of date');
  });

  it('--write makes the check pass', () => {
    expect(run('--write').code).toBe(0);
    expect(run().code).toBe(0);
    expect(readFileSync(join(root, TRACE_FILE), 'utf8')).toContain('`tests/unit/a.test.ts`');
  });

  it('a renamed test file makes the column stale, and the check says so', () => {
    run('--write');
    renameSync(join(root, 'tests/unit/a.test.ts'), join(root, 'tests/unit/b.test.ts'));
    const stale = run();
    expect(stale.code).toBe(1);
    expect(stale.lines.join('\n')).toContain('out of date');
    expect(run('--write').code).toBe(0);
    expect(readFileSync(join(root, TRACE_FILE), 'utf8')).toContain('`tests/unit/b.test.ts`');
    expect(run().code).toBe(0);
  });

  it('a Must AC that loses its only reference is a gap', () => {
    run('--write');
    writeFileSync(join(root, CHECKLIST_FILE), '- [ ] RC-ENV-1: one.\n');
    const result = run();
    expect(result.code).toBe(1);
    expect(result.lines).toContain('gap (Must, no test, no checklist line): SPEC-AAA-01 AC-1');
  });

  it('with 3,000 test files the scan still finds the references', () => {
    for (let i = 0; i < 3_000; i++)
      put(`tests/unit/many${String(i)}.test.ts`, `// x ${String(i)}\n`);
    expect(run('--write').code).toBe(0);
  });
});

describe('the real specs', () => {
  const { rows, traceText } = collect(ROOT);

  it('lists many ACs (a very large set), each once, every spec item with a priority or "-"', () => {
    expect(rows.length).toBeGreaterThan(200);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    expect(rows.every((row) => /^SPEC-[A-Z]+-\d+ AC-\d+[a-z]?$/.test(row.key))).toBe(true);
    expect(summarize(rows).must).toBeGreaterThan(100);
  });

  it('every Must AC has a test or a checklist line, or is an accepted gap with its reason', () => {
    const { missing, stale, unexplained } = findGaps(rows, ACCEPTED_GAPS);
    expect(missing).toEqual([]);
    expect(stale).toEqual([]);
    expect(unexplained).toEqual([]);
  });

  it('the accepted gaps are listed once each', () => {
    const keys = ACCEPTED_GAPS.map((gap) => gap.ac);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('the committed table of traceability.md is what the script writes', () => {
    expect(readFileSync(join(ROOT, TRACE_FILE), 'utf8')).toBe(renderTraceability(traceText, rows));
  });

  it('every checklist line has an ID of its own, and the table cites only IDs that exist', () => {
    const text = readFileSync(join(ROOT, CHECKLIST_FILE), 'utf8');
    const ids = [...text.matchAll(/^\s*(?:[-*]\s+(?:\[[ xX]\]\s+)?)(RC-[A-Z0-9]+-\d+)\b/gm)].map(
      (match) => match[1] ?? '',
    );
    expect(ids.length).toBeGreaterThan(20);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of rows) for (const id of row.lines) expect(ids).toContain(id);
  });

  it('the requirement of #434: the checklist covers its four ACs', () => {
    const covered = (key: string) => rows.find((row) => row.key === key)?.lines ?? [];
    expect(covered('SPEC-INST-15 AC-1').length).toBeGreaterThanOrEqual(7);
    expect(covered('SPEC-DIST-03 AC-1')).not.toEqual([]);
    expect(covered('SPEC-PLAT-03 AC-2')).not.toEqual([]);
  });
});
