// Balanced E2E shards (issue #397). Playwright's `--shard` cuts the ordered test list into equal
// counts, and the slow tests of chat.spec.ts sit together, so one shard took five times as long as
// the others. Instead every shard job lists all tests (`playwright test --list --reporter=json`),
// sorts them, deals them round-robin (test i to shard i mod n) and runs only its own list with
// `playwright test --test-list <file>`. Each shard records the SHA-256 of the sorted listing, and
// the `E2E` job fails unless all shards listed the same tests.
//
// The `--test-list` file (Playwright 1.65) addresses a test by `[project] › file › describe … ›
// title`, split at `›` and with every part trimmed, and selects every test whose title path starts
// with the given one. A title that this cannot address exactly (one with `›`, a line break, leading
// or trailing spaces, or an empty one) is addressed by its nearest ancestor that can be (its
// describe, or the file), and that whole group goes to one shard, so no test is lost or run twice.
// Every shard then checks that it ran exactly as many tests as its list holds, and the `E2E` job
// that the shard counts add up to the number of tests listed. Not handled: a `test()` called in a
// helper module (Playwright matches the list against the file of the call, the listing names the
// spec file); its shard's count check fails.
//
// Usage:
//   node scripts/e2e-shard.mjs plan --list <list.json> --shards <n> --shard <i> --out <file>
//     writes the test list of shard i and `expected=<count>`, `total=<count>` and
//     `listing=<sha256>` to $GITHUB_OUTPUT (stdout without it); fails if no test is listed or the
//     listing had errors.
//   node scripts/e2e-shard.mjs check --expected <n> --total <n> --listing <sha256> --shard <i>
//       --shards <n> [--report <report.json>] --out <result.json>
//     fails unless the report counts exactly <expected> tests (no report: 0); writes the counts
//     and the listing hash to <result.json> for the `E2E` job.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DELIMITER = '›';

/**
 * @typedef {{ project: string, file: string, path: string[] }} ListedTest
 * @typedef {{ title: string, file?: string, specs?: Spec[], suites?: Suite[] }} Suite
 * @typedef {{ title: string, file: string, tests: { projectName: string }[] }} Spec
 * @typedef {{ suites?: Suite[], errors?: unknown[] }} ListReport
 * @typedef {{ project: string, file: string, path: string[], count: number }} Unit
 * @typedef {{ entries: string[], expected: number }} ShardPlan
 */

/**
 * Every test of a JSON report of `playwright test --list`, in list order.
 * @param {ListReport} report
 * @returns {ListedTest[]}
 */
export function listedTests(report) {
  /** @type {ListedTest[]} */
  const tests = [];
  /**
   * @param {Suite} suite
   * @param {string} file
   * @param {string[]} path describe titles below the file
   */
  const walk = (suite, file, path) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        tests.push({ project: test.projectName, file, path: [...path, spec.title] });
      }
    }
    for (const child of suite.suites ?? []) walk(child, file, [...path, child.title]);
  };
  for (const fileSuite of report.suites ?? [])
    walk(fileSuite, fileSuite.file ?? fileSuite.title, []);
  return tests;
}

/**
 * Whether a part survives the test list file as it is: split at `›`, trimmed, one line.
 * @param {string} part
 */
export function addressable(part) {
  return !part.includes(DELIMITER) && !/[\r\n]/.test(part) && part === part.trim();
}

/**
 * The line of the test list file for a title path (empty path: the whole file).
 * @param {string} project
 * @param {string} file
 * @param {readonly string[]} path
 */
export function entryLine(project, file, path) {
  return [`[${project}]`, file, ...path].join(` ${DELIMITER} `);
}

/**
 * The units to deal: each test on its own where its title path can be addressed, otherwise the
 * group of its nearest addressable ancestor. An empty title counts as not addressable: Playwright
 * leaves an untitled describe out of the title path it matches. No unit's path is a prefix of
 * another's (in the same file and project), so every test is in exactly one unit. In list order of
 * each unit's first test.
 * @param {readonly ListedTest[]} tests
 * @returns {Unit[]}
 */
export function units(tests) {
  const keys = tests.map((test) => {
    if (!addressable(test.file) || /:\d+(:\d+)?$/.test(test.file)) {
      throw new Error(
        `a test file name the test list cannot address: ${JSON.stringify(test.file)}`,
      );
    }
    if (!addressable(test.project) || test.project.includes(']') || test.project === '') {
      throw new Error(
        `a project name the test list cannot address: ${JSON.stringify(test.project)}`,
      );
    }
    const bad = test.path.findIndex((part) => part === '' || !addressable(part));
    const path = bad === -1 ? test.path : test.path.slice(0, bad);
    return { project: test.project, file: test.file, path };
  });
  // Shortest paths first: a longer path below a chosen one joins it.
  const order = keys.map((key, index) => ({ key, index }));
  order.sort((a, b) => a.key.path.length - b.key.path.length || a.index - b.index);
  /** @type {Map<string, Unit>} the units chosen so far, by project, file and path */
  const chosen = new Map();
  /** @type {Unit[]} the unit of each test, by its index */
  const unitOf = [];
  for (const { key, index } of order) {
    const id = (/** @type {number} */ length) =>
      JSON.stringify([key.project, key.file, ...key.path.slice(0, length)]);
    let unit;
    for (let length = 0; length <= key.path.length && unit === undefined; length += 1) {
      unit = chosen.get(id(length));
    }
    if (unit === undefined) {
      unit = { project: key.project, file: key.file, path: key.path, count: 0 };
      chosen.set(id(key.path.length), unit);
    }
    unit.count += 1;
    unitOf[index] = unit;
  }
  return [...new Set(unitOf)];
}

/**
 * Plain string order (by UTF-16 code units), the same on every machine and locale.
 * @param {string} a
 * @param {string} b
 */
function byCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * SHA-256 of the listing as a set: every test as one JSON line, sorted. Equal in every shard if and
 * only if they listed the same tests.
 * @param {readonly ListedTest[]} tests
 */
export function listingHash(tests) {
  const lines = tests.map((test) => JSON.stringify([test.project, test.file, ...test.path]));
  return createHash('sha256').update(lines.sort(byCodeUnits).join('\n')).digest('hex');
}

/**
 * The plans of all shards: the units sorted by their line, unit i to shard i mod n. Sorted, not in
 * list order, so that two shards that list the same tests in another order still deal them alike.
 * @param {ListReport} report
 * @param {number} shards
 * @returns {{ total: number, listing: string, plans: ShardPlan[] }}
 */
export function planShards(report, shards) {
  if (!Number.isInteger(shards) || shards < 1) throw new Error(`bad shard count ${String(shards)}`);
  if ((report.errors ?? []).length > 0) {
    throw new Error(`listing the tests failed: ${JSON.stringify(report.errors).slice(0, 2000)}`);
  }
  const tests = listedTests(report);
  if (tests.length === 0) throw new Error('no tests listed');
  /** @type {ShardPlan[]} */
  const plans = Array.from({ length: shards }, () => ({ entries: [], expected: 0 }));
  const dealt = units(tests).map((unit) => ({
    line: entryLine(unit.project, unit.file, unit.path),
    count: unit.count,
  }));
  dealt.sort((a, b) => byCodeUnits(a.line, b.line));
  dealt.forEach((unit, index) => {
    const plan = /** @type {ShardPlan} */ (plans[index % shards]);
    plan.entries.push(unit.line);
    plan.expected += unit.count;
  });
  return { total: tests.length, listing: listingHash(tests), plans };
}

/**
 * The tests a Playwright JSON report ran (any status, skipped ones too).
 * @param {{ stats: { expected: number, unexpected: number, flaky: number, skipped: number } }} report
 */
export function ranCount(report) {
  const { expected, unexpected, flaky, skipped } = report.stats;
  const counts = [expected, unexpected, flaky, skipped].map(Number);
  if (counts.some((n) => !Number.isInteger(n) || n < 0))
    throw new Error('bad counts in the report');
  return counts.reduce((a, b) => a + b, 0);
}

/**
 * @param {readonly string[]} argv
 * @returns {Map<string, string>}
 */
function parseOptions(argv) {
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i] ?? '';
    const value = argv[i + 1];
    if (!name.startsWith('--') || value === undefined) throw new Error(`bad option ${name}`);
    options.set(name.slice(2), value);
  }
  return options;
}

/**
 * @param {Map<string, string>} options
 * @param {string} name
 */
function required(options, name) {
  const value = options.get(name);
  if (value === undefined) throw new Error(`missing --${name}`);
  return value;
}

/**
 * @param {Map<string, string>} options
 * @param {string} name
 */
function count(options, name) {
  const value = Number(required(options, name));
  if (!Number.isInteger(value) || value < 0) throw new Error(`bad --${name}`);
  return value;
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function main(argv, env = process.env) {
  const [command, ...rest] = argv;
  const options = parseOptions(rest);
  if (command === 'plan') {
    const shards = count(options, 'shards');
    const shard = count(options, 'shard');
    if (shard < 1 || shard > shards) throw new Error(`bad --shard ${String(shard)}`);
    const report = /** @type {ListReport} */ (
      JSON.parse(readFileSync(required(options, 'list'), 'utf8'))
    );
    const { total, listing, plans } = planShards(report, shards);
    const plan = /** @type {ShardPlan} */ (plans[shard - 1]);
    writeFileSync(required(options, 'out'), plan.entries.map((line) => `${line}\n`).join(''));
    const output = `expected=${String(plan.expected)}\ntotal=${String(total)}\nlisting=${listing}\n`;
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, output);
    else process.stdout.write(output);
    console.error(
      `shard ${String(shard)}/${String(shards)}: ${String(plan.expected)} of ${String(total)} tests in ${String(plan.entries.length)} entries`,
    );
    return 0;
  }
  if (command === 'check') {
    const expected = count(options, 'expected');
    const listing = required(options, 'listing');
    if (!/^[0-9a-f]{64}$/.test(listing)) throw new Error('bad --listing');
    const reportPath = options.get('report');
    /** @type {{ expected: number, unexpected: number, flaky: number, skipped: number }} */
    let stats = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
    if (reportPath !== undefined && existsSync(reportPath)) {
      stats = JSON.parse(readFileSync(reportPath, 'utf8')).stats;
    } else if (expected > 0) {
      throw new Error(`no test report, but ${String(expected)} tests were planned`);
    }
    const ran = ranCount({ stats });
    const result = {
      shard: count(options, 'shard'),
      shards: count(options, 'shards'),
      total: count(options, 'total'),
      listing,
      expected,
      ran,
      passed: Number(stats.expected),
      failed: Number(stats.unexpected),
      flaky: Number(stats.flaky),
      skipped: Number(stats.skipped),
    };
    writeFileSync(required(options, 'out'), `${JSON.stringify(result)}\n`);
    if (ran !== expected) {
      console.error(`the shard ran ${String(ran)} tests, its list holds ${String(expected)}`);
      return 1;
    }
    console.error(`the shard ran ${String(ran)} tests, as its list holds`);
    return 0;
  }
  throw new Error('usage: e2e-shard.mjs plan|check [options]');
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
