// The "Test" column of the traceability (SPEC-DIST-05, issue #434): lists every acceptance
// criterion (AC) of the specs in docs/specs/*.md, finds what covers it, writes the table into the
// section "## Tests" of docs/specs/traceability.md, and fails on a Must AC that nothing covers.
//
// An AC is covered by
// - an automated test: any file below tests/ that names it as `SPEC-X-N AC-M` (also `AC-1, AC-2`,
//   `AC-1 and AC-2`, `AC-1–3`), in a test name, a comment or a string; and
// - a line of the release checklist (docs/release-checklist.md) that starts with its ID
//   (`RC-<AREA>-<n>`, with or without a checkbox) and names the AC the same way.
//
// A Must AC is one of a spec item that a Must row of the matrix in traceability.md lists. An AC
// with neither a test nor a checklist line fails the check, unless it is in ACCEPTED_GAPS below
// with its reason. An entry there that is covered after all, or names no AC, fails too, so the list
// cannot rot. The table in traceability.md must equal what this script writes (a renamed test file
// makes it stale).
//
// Usage:
//   node scripts/check-traceability.mjs            check: fails on a gap or a stale table
//   node scripts/check-traceability.mjs --write    write the table, then check the gaps
//   node scripts/check-traceability.mjs --report   print the numbers and the gaps, always exit 0
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SPEC_DIR = 'docs/specs';
export const TRACE_FILE = 'docs/specs/traceability.md';
export const CHECKLIST_FILE = 'docs/release-checklist.md';
export const TESTS_DIR = 'tests';
/** This script's own test writes fixtures with references; it is no evidence for the real ACs. */
export const OWN_TEST = 'tests/unit/traceability.test.ts';
export const TESTS_HEADING = '## Tests';

/**
 * Must ACs that no test and no checklist line covers, accepted for now. Each entry names the AC
 * (`SPEC-X-N AC-M`) and why it is accepted. Remove an entry when the gap is closed: an entry for a
 * covered AC fails the check.
 * @type {{ ac: string, reason: string }[]}
 */
export const ACCEPTED_GAPS = [
  // Nothing covers these, and they can be automated.
  {
    ac: 'SPEC-CHAT-02 AC-1',
    reason:
      'TODO(#434 report): no test scrolls a long history and checks that the header and the input box stay in view; propose an E2E test in chat.spec.ts (200 messages).',
  },
  {
    ac: 'SPEC-CFG-07 AC-1',
    reason:
      'TODO(#434 report): no test sets a model on an agent in the config and checks the header for a session of that agent; propose a contract test in pickers.test.ts.',
  },
  // A test covers part of the criterion.
  {
    ac: 'SPEC-API-05 AC-1',
    reason:
      'TODO(#434 report): partial; no test of a text typed while connected surviving a disconnect and the resync; propose a webview test in app.test.tsx.',
  },
  {
    ac: 'SPEC-CHG-06 AC-1',
    reason:
      'TODO(#434 report): partial; no test accepts or discards 3 files one by one and checks that the status ends as done or idle; propose a unit test in review-summary.test.ts.',
  },
  {
    ac: 'SPEC-CHAT-08 AC-2',
    reason:
      'TODO(#434 report): partial; no test sends /undo or /redo through the chat editor; propose a unit test in chat-editors.test.ts with the revert mocked.',
  },
  {
    ac: 'SPEC-CFG-06 AC-3',
    reason:
      'TODO(#434 report): partial; no test changes the workspace trust while the combined-instructions view is open; propose a view test.',
  },
  {
    ac: 'SPEC-PERM-05 AC-2',
    reason:
      'TODO(#434 report): partial; no form test unchecks a boolean trigger to hide a field and clicks a checkbox to show one; propose one case in form.test.tsx.',
  },
  {
    ac: 'SPEC-SUB-02 AC-2',
    reason:
      'TODO(#434 report): partial; no test feeds child events into the chat editor that Open opens; propose a unit test in chat-editors.test.ts or a checklist line.',
  },
  {
    ac: 'SPEC-PLAT-01 AC-2',
    reason:
      'TODO(#434 report): partial; only the language-to-text mapping for French is tested, not the whole UI; propose a checklist line (VS Code in French shows English).',
  },
  {
    ac: 'SPEC-INST-11 AC-1',
    reason:
      'TODO(#434 report): partial; the setting text is tested, not that binaryPath is the first setting of the Settings page; propose a manifest test.',
  },
  {
    ac: 'SPEC-SES-06 AC-1',
    reason:
      'TODO(#434 report): partial; the manifest and the command list are tested, but the spec names 14 IDs that were renamed; propose updating the spec list.',
  },
  // Covered, but only in a file this change does not touch.
  {
    ac: 'SPEC-INST-14 AC-2',
    reason:
      'TODO(#434 report): covered by tests/integration/uninstall.mjs (EXPECTED storage kept after an uninstall), which is not changed here; add the reference there.',
  },
];

/**
 * @typedef {{ id: string, text: string }} Ac
 * @typedef {{ id: string, file: string, acs: Ac[] }} Item
 * @typedef {{ key: string, item: string, ac: string, prio: string, tests: string[], lines: string[], accepted: string | undefined }} Row
 */

/**
 * Every spec item (`## SPEC-X-N Title`) of the given files with its ACs (`- AC-N text` or
 * `- **AC-N:** text`). An AC listed twice in one item counts once.
 * @param {{ path: string, text: string }[]} files
 * @returns {Item[]}
 */
export function parseSpecs(files) {
  /** @type {Item[]} */
  const items = [];
  for (const file of files) {
    /** @type {Item | undefined} */
    let current;
    for (const line of file.text.split(/\r?\n/)) {
      const heading = /^##\s+(SPEC-[A-Z]+-\d+)\b/.exec(line);
      if (heading) {
        current = { id: heading[1] ?? '', file: file.path, acs: [] };
        items.push(current);
        continue;
      }
      if (/^#{1,2}\s/.test(line)) {
        current = undefined;
        continue;
      }
      const ac = /^\s*[-*]\s+(?:\*\*)?(AC-\d+[a-z]?)\b/.exec(line);
      if (current && ac && !current.acs.some((known) => known.id === ac[1])) {
        current.acs.push({ id: ac[1] ?? '', text: line.replace(/^\s*[-*]\s+/, '').trim() });
      }
    }
  }
  return items;
}

const PRIORITY_ORDER = ['Must', 'Should', 'Could'];

/**
 * The priority of each spec item: the highest of the matrix rows that list it (`| FR-X-1 | Must |
 * SPEC-A, SPEC-B (…) | … |`). Rows that are rejected or have another priority do not count.
 * @param {string} traceText
 * @returns {Map<string, string>}
 */
export function parsePriorities(traceText) {
  /** @type {Map<string, string>} */
  const result = new Map();
  for (const line of traceText.split(/\r?\n/)) {
    const row = /^\|\s*((?:FR|NFR)-[A-Z]+-\d+)\s*\|\s*([A-Za-z]+)\s*\|([^|]*)\|/.exec(line);
    if (!row) continue;
    const prio = row[2] ?? '';
    const rank = PRIORITY_ORDER.indexOf(prio);
    if (rank < 0) continue;
    for (const spec of (row[3] ?? '').matchAll(/SPEC-[A-Z]+-\d+/g)) {
      const known = result.get(spec[0]);
      if (known === undefined || PRIORITY_ORDER.indexOf(known) > rank) result.set(spec[0], prio);
    }
  }
  return result;
}

// `SPEC-X-N AC-M`, then more of the same item: `, AC-K`, ` and AC-K`, ` & AC-K`, `–K`.
const REFERENCE =
  /SPEC-([A-Z]+-\d+)[\s:,(]+AC-(\d+[a-z]?)((?:\s*(?:,|and|&)\s*AC-\d+[a-z]?|\s*[–-]\s*\d+)*)/g;
const MAX_RANGE = 50;

/**
 * The ACs a text names, as `SPEC-X-N AC-M` keys.
 * @param {string} text
 * @returns {Set<string>}
 */
export function findReferences(text) {
  /** @type {Set<string>} */
  const keys = new Set();
  for (const match of text.matchAll(REFERENCE)) {
    const spec = `SPEC-${match[1] ?? ''}`;
    const first = match[2] ?? '';
    keys.add(`${spec} AC-${first}`);
    let previous = Number.parseInt(first, 10);
    for (const more of (match[3] ?? '').matchAll(/(,|and|&|[–-])\s*(?:AC-)?(\d+[a-z]?)/g)) {
      const number = Number.parseInt(more[2] ?? '', 10);
      if (more[1] === '–' || more[1] === '-') {
        if (number > previous && number - previous <= MAX_RANGE) {
          for (let n = previous + 1; n <= number; n++) keys.add(`${spec} AC-${String(n)}`);
        }
      } else keys.add(`${spec} AC-${more[2] ?? ''}`);
      previous = number;
    }
  }
  return keys;
}

/**
 * Which files name which AC.
 * @param {{ path: string, text: string }[]} files
 * @returns {Map<string, Set<string>>}
 */
export function scanTests(files) {
  /** @type {Map<string, Set<string>>} */
  const found = new Map();
  for (const file of files) {
    if (file.path === OWN_TEST) continue;
    for (const key of findReferences(file.text)) {
      const paths = found.get(key) ?? new Set();
      paths.add(file.path);
      found.set(key, paths);
    }
  }
  return found;
}

/**
 * Which checklist lines (`- [ ] RC-AREA-1 …`, `- RC-AREA-1 …`) name which AC.
 * @param {string} text
 * @returns {Map<string, Set<string>>}
 */
export function scanChecklist(text) {
  /** @type {Map<string, Set<string>>} */
  const found = new Map();
  for (const line of text.split(/\r?\n/)) {
    const start =
      /^\s*(?:[-*]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)(?:\*\*)?(RC-[A-Z0-9]+-\d+)\b(.*)$/.exec(line);
    if (!start) continue;
    for (const key of findReferences(start[2] ?? '')) {
      const ids = found.get(key) ?? new Set();
      ids.add(start[1] ?? '');
      found.set(key, ids);
    }
  }
  return found;
}

/**
 * One row per AC, in the order of the specs.
 * @param {{
 *   items: Item[],
 *   priorities: Map<string, string>,
 *   tests: Map<string, Set<string>>,
 *   checklist: Map<string, Set<string>>,
 *   accepted?: { ac: string, reason: string }[],
 * }} input
 * @returns {Row[]}
 */
export function buildRows({ items, priorities, tests, checklist, accepted = ACCEPTED_GAPS }) {
  /** @type {Row[]} */
  const rows = [];
  for (const item of items) {
    for (const ac of item.acs) {
      const key = `${item.id} ${ac.id}`;
      rows.push({
        key,
        item: item.id,
        ac: ac.id,
        prio: priorities.get(item.id) ?? '-',
        tests: [...(tests.get(key) ?? [])].sort(),
        lines: [...(checklist.get(key) ?? [])].sort(),
        accepted: accepted.find((gap) => gap.ac === key)?.reason,
      });
    }
  }
  return rows;
}

/**
 * The numbers of a run.
 * @param {Row[]} rows
 */
export function summarize(rows) {
  const covered = (/** @type {Row} */ row) => row.tests.length > 0 || row.lines.length > 0;
  return {
    total: rows.length,
    must: rows.filter((row) => row.prio === 'Must').length,
    byTests: rows.filter((row) => row.tests.length > 0).length,
    byChecklist: rows.filter((row) => row.lines.length > 0).length,
    onlyChecklist: rows.filter((row) => row.tests.length === 0 && row.lines.length > 0).length,
    covered: rows.filter(covered).length,
    uncovered: rows.filter((row) => !covered(row)).length,
    gaps: rows.filter((row) => row.prio === 'Must' && !covered(row) && row.accepted === undefined)
      .length,
    accepted: rows.filter(
      (row) => row.prio === 'Must' && !covered(row) && row.accepted !== undefined,
    ).length,
  };
}

/**
 * The Must ACs that nothing covers and that are not accepted; the accepted entries that are no gap
 * (a covered AC, a Should AC, an AC that does not exist) or have no reason.
 * @param {Row[]} rows
 * @param {{ ac: string, reason: string }[]} [accepted]
 */
export function findGaps(rows, accepted = ACCEPTED_GAPS) {
  const covered = (/** @type {Row} */ row) => row.tests.length > 0 || row.lines.length > 0;
  const missing = rows
    .filter((row) => row.prio === 'Must' && !covered(row) && row.accepted === undefined)
    .map((row) => row.key);
  const stale = accepted
    .filter((gap) => {
      const row = rows.find((candidate) => candidate.key === gap.ac);
      return row === undefined || covered(row) || row.prio !== 'Must';
    })
    .map((gap) => gap.ac);
  const unexplained = accepted.filter((gap) => gap.reason.trim() === '').map((gap) => gap.ac);
  return { missing, stale, unexplained };
}

/**
 * The cell of the column "Test": the files of the tests, then the checklist lines.
 * @param {Row} row
 */
export function renderCell(row) {
  const parts = [...row.tests.map((path) => `\`${path}\``), ...row.lines.map((id) => `\`${id}\``)];
  if (parts.length > 0) return parts.join(', ');
  return row.accepted === undefined
    ? '-'
    : 'none (accepted gap, see `scripts/check-traceability.mjs`)';
}

/**
 * The table of the section "## Tests".
 * @param {Row[]} rows
 */
export function renderTable(rows) {
  return [
    '| AC | Prio | Test |',
    '| --- | --- | --- |',
    ...rows.map((row) => `| ${row.key} | ${row.prio} | ${renderCell(row)} |`),
  ].join('\n');
}

/** The text above the table of the section. */
export const TESTS_INTRO = [
  'The column "Test" (SPEC-DIST-05) is written by `npm run traceability` (`scripts/check-traceability.mjs`): every acceptance criterion (AC) of the specs, with the files of the automated tests that name it as `SPEC-X-N AC-M` (anywhere below `tests/`) and the lines of the [release checklist](../release-checklist.md) (`RC-…`) that name it. Do not edit the table by hand: add the reference to the test or the checklist line, then run the script. "Prio" is the highest priority of the PRD rows that list the spec item (`-`: none does). `tests/unit/traceability.test.ts` fails on a Must AC with neither a test nor a checklist line, unless the script lists it as an accepted gap with its reason, and on a table that differs from what the script writes (a renamed test file, a new reference).',
].join('\n');

/**
 * The text of traceability.md with the section "## Tests" (to the next `## ` heading or the end)
 * replaced by the intro and the table.
 * @param {string} traceText
 * @param {Row[]} rows
 */
export function renderTraceability(traceText, rows) {
  const lines = traceText.split(/\r?\n/);
  const start = lines.findIndex((line) => line === TESTS_HEADING);
  if (start < 0) throw new Error(`${TRACE_FILE} has no section "${TESTS_HEADING}"`);
  let end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  if (end < 0) end = lines.length;
  const section = [TESTS_HEADING, '', TESTS_INTRO, '', renderTable(rows), ''];
  return [...lines.slice(0, start), ...section, ...lines.slice(end)]
    .join('\n')
    .replace(/\n*$/, '\n');
}

/**
 * Every file below a folder (a path with `/`), sorted.
 * @param {string} root
 * @param {string} folder
 * @returns {string[]}
 */
function filesBelow(root, folder) {
  const base = join(root, folder);
  return readdirSync(base, { recursive: true, encoding: 'utf8' })
    .map((name) => join(base, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => relative(root, path).split(sep).join('/'))
    .sort();
}

/**
 * Reads the specs, the tests and the checklist below `root` and builds the rows.
 * @param {string} [root]
 * @param {{ ac: string, reason: string }[]} [accepted]
 */
export function collect(root = process.cwd(), accepted = ACCEPTED_GAPS) {
  const read = (/** @type {string} */ path) => readFileSync(join(root, path), 'utf8');
  const specs = filesBelow(root, SPEC_DIR)
    .filter((path) => /^[^/]+\.md$/.test(path.slice(SPEC_DIR.length + 1)))
    .map((path) => ({ path, text: read(path) }));
  const testFiles = filesBelow(root, TESTS_DIR)
    .filter((path) => /\.(ts|tsx|mjs|js|cjs)$/.test(path))
    .map((path) => ({ path, text: read(path) }));
  const traceText = read(TRACE_FILE);
  const rows = buildRows({
    items: parseSpecs(specs.filter((spec) => spec.path !== TRACE_FILE)),
    priorities: parsePriorities(traceText),
    tests: scanTests(testFiles),
    checklist: scanChecklist(read(CHECKLIST_FILE)),
    accepted,
  });
  return { rows, traceText };
}

/**
 * @param {string[]} argv
 * @param {{ root?: string, accepted?: { ac: string, reason: string }[], out?: (line: string) => void }} [options]
 * @returns {number} the exit code
 */
export function main(
  argv,
  { root = process.cwd(), accepted = ACCEPTED_GAPS, out = console.log } = {},
) {
  const mode = argv.includes('--write') ? 'write' : argv.includes('--report') ? 'report' : 'check';
  const { rows, traceText } = collect(root, accepted);
  const wanted = renderTraceability(traceText, rows);
  if (mode === 'write') writeFileSync(join(root, TRACE_FILE), wanted);
  const numbers = summarize(rows);
  const { missing, stale, unexplained } = findGaps(rows, accepted);
  out(
    `${String(numbers.total)} ACs (${String(numbers.must)} Must): ` +
      `${String(numbers.byTests)} with a test, ${String(numbers.byChecklist)} on the checklist ` +
      `(${String(numbers.onlyChecklist)} only there), ${String(numbers.accepted)} accepted gaps, ` +
      `${String(numbers.gaps)} gaps.`,
  );
  for (const key of missing) out(`gap (Must, no test, no checklist line): ${key}`);
  for (const key of stale)
    out(`accepted gap that is none (covered, not Must, or no such AC): ${key}`);
  for (const key of unexplained) out(`accepted gap without a reason: ${key}`);
  const outdated = mode === 'check' && wanted !== traceText;
  if (outdated) out(`${TRACE_FILE} is out of date: run \`npm run traceability\`.`);
  if (mode === 'report') return 0;
  return missing.length + stale.length + unexplained.length > 0 || outdated ? 1 : 0;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2), {
      root: join(dirname(fileURLToPath(import.meta.url)), '..'),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
