// The bug report (NFR-REL-06, SPEC-PLAT-04): one Markdown text with the versions, the environment,
// the settings that differ from their defaults, the state of the instance, the connection and the
// sessions, and the tails of the two log channels. Pure: the facts come in as values.
//
// What it never holds: a prompt, an answer, a tool's input or output, a file's content, a title, a
// credential, a header, or MCP or provider config. The facts are names, states, counts, versions
// and the log lines, which are redacted when they are written (SPEC-PLAT-04). Before the text is
// returned, every part is shortened (home `~`, workspace `<workspace>`, storage `<storage>`) and
// redacted once more, and the whole text stays under `REPORT_MAX_BYTES`.
//
// The body is English, like the log: the maintainers read it. Only the review line at the top is
// in the display language (`reviewLine`).
import type { RingLine } from '../log/ring';
import { cutLine } from '../log/ring';

/** The report stays under 1 MB (UTF-8). */
export const REPORT_MAX_BYTES = 1_000_000;
/** A section of `ReportFacts.sections` keeps at most this many lines and bytes. */
export const SECTION_MAX_LINES = 1_000;
export const SECTION_MAX_BYTES = 100_000;
/** A fact or a section line is cut at this many characters. */
export const FACT_MAX_CHARS = 500;
/** The bytes kept for the end of the text and the notes of the cut, never filled by log lines. */
const RESERVE_BYTES = 2_000;

/** The remote kinds the report names; any other remote is `other`. */
export type RemoteKind = 'local' | 'dev-container' | 'ssh-remote' | 'wsl' | 'codespaces' | 'other';

/** `vscode.env.remoteName` as one of the kinds; the raw name of an unknown remote is not shown. */
export function remoteKind(remoteName: string | undefined): RemoteKind {
  switch (remoteName) {
    case undefined:
    case '':
      return 'local';
    case 'dev-container':
    case 'attached-container':
      return 'dev-container';
    case 'ssh-remote':
    case 'wsl':
    case 'codespaces':
      return remoteName;
    default:
      return 'other';
  }
}

/** `vscode.env.uiKind`: Desktop 1, Web 2. */
export function uiKindName(uiKind: number | undefined): string {
  return uiKind === 1 ? 'desktop' : uiKind === 2 ? 'web' : 'unknown';
}

/** `vscode.LogLevel` by name: Off 0, Trace 1, Debug 2, Info 3, Warning 4, Error 5. */
export function logLevelName(level: number | undefined): string {
  return (
    ['off', 'trace', 'debug', 'info', 'warning', 'error'][level ?? -1] ??
    `unknown (${String(level)})`
  );
}

/**
 * A name of VS Code's (`appHost`, `appName`, the OS release, the display language): letters, digits,
 * spaces, `.`, `-`, `(` and `)` stay, any other character becomes `?`; at most 60 characters.
 */
export function productName(value: string | undefined): string {
  if (value === undefined || value === '') return 'unknown';
  const cleaned = value.replace(/[^\p{L}\p{N} .()-]/gu, '?').slice(0, 60);
  return cleaned;
}

/** Only a version `X.Y.Z` (with a pre-release or build part) passes: no free text of a server. */
export function versionOnly(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return /^\d+\.\d+\.\d+(?:[-+][\w.-]{1,40})?$/.test(value) ? value : undefined;
}

export interface ReportFacts {
  readonly extension: {
    readonly version: string;
    /** The full SHA of a CI build, none for a release or a local build. */
    readonly commit: string | undefined;
    readonly dev: boolean;
  };
  readonly opencode: {
    /** What the running instance reports in `GET /api/info`. */
    readonly info: string | undefined;
    /** `opencode --version` of the last passed check, with the version verdict. */
    readonly binary: { readonly version: string; readonly verdict: string } | undefined;
    readonly testedRange: string;
  };
  readonly vscode: { readonly version: string; readonly appName: string | undefined };
  readonly environment: {
    readonly remoteName: string | undefined;
    readonly uiKind: number | undefined;
    readonly appHost: string | undefined;
    readonly platform: string;
    readonly release: string;
    readonly arch: string;
    readonly folders: number;
    readonly trusted: boolean;
    readonly language: string;
    /** `vscode.LogLevel` of "OpenCode" and of "OpenCode Server" (undefined: not created yet). */
    readonly logLevel: number;
    readonly serverLogLevel: number | undefined;
  };
  /** `settingLines` of settings.ts. */
  readonly settings: readonly string[];
  readonly state: {
    readonly instance: string;
    /** The kind of the last failure and its numbers; never its detail, output or stderr. */
    readonly failure: string | undefined;
    /** The last exit of a process of this window. */
    readonly lastExit: { readonly code: number | null; readonly signal: string | null } | undefined;
    readonly connection: string;
    readonly providers: string;
    readonly sessions: {
      readonly main: number;
      readonly subagents: number;
      readonly running: number;
      readonly waiting: number;
      readonly heldChanges: number;
    };
  };
  /**
   * More sections, each a title and lines; the MCP servers come here with the Status view (#428).
   * Each is cut at `SECTION_MAX_LINES` and `SECTION_MAX_BYTES`, shortened and redacted.
   */
  readonly sections?: readonly ReportSection[];
  readonly logs: {
    readonly extension: { readonly lines: readonly RingLine[]; readonly dropped: number };
    readonly server: { readonly lines: readonly RingLine[]; readonly dropped: number };
  };
}

export interface ReportSection {
  readonly title: string;
  /** Shown when `lines` is empty. */
  readonly empty: string;
  readonly lines: readonly string[];
}

export interface ReportOptions {
  /** The localized line at the top: "Review this before you share it. …". */
  readonly reviewLine: string;
  /** Shortens the paths of a text (`pathShortener` of paths.ts). */
  readonly shorten: (text: string) => string;
  /** The redaction of the log, with the instance passwords (`Logger.redact`). */
  readonly redact: (text: string) => string;
  readonly maxBytes?: number;
}

export interface Report {
  readonly text: string;
  readonly bytes: number;
}

const bytesOf = (text: string) => Buffer.byteLength(text, 'utf8');

const count = (n: number, one: string, other: string) => `${String(n)} ${n === 1 ? one : other}`;

/** A fence longer than any run of backticks in `text`, so no line can end the block. */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

function exitText(exit: { code: number | null; signal: string | null }): string {
  return `code ${exit.code === null ? 'none' : String(exit.code)}, signal ${exit.signal ?? 'none'}`;
}

function logLine(line: RingLine): string {
  return `${new Date(line.at).toISOString()} [${line.level}] ${line.text}`;
}

/**
 * The newest lines of a tail that fit `budget` bytes, oldest first, and how many earlier lines were
 * left out (with those the ring dropped).
 */
export function fitTail(
  lines: readonly string[],
  dropped: number,
  budget: number,
): { kept: string[]; leftOut: number } {
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index] ?? '';
    const size = bytesOf(line) + 1;
    if (used + size > budget) break;
    used += size;
    kept.push(line);
  }
  kept.reverse();
  return { kept, leftOut: dropped + lines.length - kept.length };
}

/** A section's lines, cut to its limits. */
function sectionLines(section: ReportSection, clean: (text: string) => string): string[] {
  if (section.lines.length === 0) return [cutLine(clean(section.empty), FACT_MAX_CHARS)];
  const out: string[] = [];
  let used = 0;
  for (const line of section.lines.slice(0, SECTION_MAX_LINES)) {
    const shown = `- ${cutLine(clean(line), FACT_MAX_CHARS)}`;
    const size = bytesOf(shown) + 1;
    if (used + size > SECTION_MAX_BYTES) break;
    used += size;
    out.push(shown);
  }
  const left = section.lines.length - out.length;
  if (left > 0) out.push(count(left, 'more line left out', 'more lines left out'));
  return out;
}

/** The Markdown of one log tail: a heading with its count, the note of what was left out, a fence. */
function tailBlock(name: string, tail: { kept: string[]; leftOut: number }): string {
  const body = tail.kept.join('\n');
  const fence = fenceFor(body);
  return [
    `## Log: ${name} (${count(tail.kept.length, 'line', 'lines')})`,
    '',
    ...(tail.leftOut > 0
      ? [count(tail.leftOut, 'earlier line left out.', 'earlier lines left out.'), '']
      : []),
    ...(tail.kept.length === 0 ? ['No lines.'] : [`${fence}text`, body, fence]),
    '',
  ].join('\n');
}

/** The report as Markdown, under `maxBytes`. */
export function buildReport(facts: ReportFacts, options: ReportOptions): Report {
  const maxBytes = options.maxBytes ?? REPORT_MAX_BYTES;
  const clean = (text: string) => options.redact(options.shorten(text));
  const fact = (label: string, value: string) =>
    `- ${label}: ${cutLine(clean(value), FACT_MAX_CHARS)}`;
  const { extension, opencode, environment, state } = facts;

  const head: string[] = [`> ${options.reviewLine}`, ''];
  const commit = extension.commit === undefined ? '' : ` (build ${extension.commit.slice(0, 12)})`;
  head.push(
    '## Versions',
    '',
    fact('Extension', `${extension.version}${commit}${extension.dev ? ' dev build' : ''}`),
    fact('OpenCode (`/api/info`)', versionOnly(opencode.info) ?? 'not running'),
    fact(
      'OpenCode (`--version`)',
      opencode.binary === undefined
        ? 'not checked yet'
        : `${versionOnly(opencode.binary.version) ?? 'unreadable'} (${opencode.binary.verdict})`,
    ),
    fact('Tested OpenCode versions', opencode.testedRange),
    fact('VS Code', `${facts.vscode.version} (${productName(facts.vscode.appName)})`),
    '',
    '## Environment',
    '',
    fact('Remote', remoteKind(environment.remoteName)),
    fact('UI', uiKindName(environment.uiKind)),
    fact('App host', productName(environment.appHost)),
    fact(
      'Extension host',
      `${environment.platform} ${productName(environment.release)} ${environment.arch}`,
    ),
    fact('Workspace folders', String(environment.folders)),
    fact('Workspace trusted', environment.trusted ? 'yes' : 'no'),
    fact('Display language', productName(environment.language)),
    fact(
      'Log level',
      `${logLevelName(environment.logLevel)} (OpenCode), ${
        environment.serverLogLevel === undefined
          ? 'no server log yet'
          : `${logLevelName(environment.serverLogLevel)} (OpenCode Server)`
      }`,
    ),
    '',
    '## Settings',
    '',
    ...(facts.settings.length === 0
      ? ['All OpenCode settings have their defaults.']
      : facts.settings.map((line) => `- ${cutLine(clean(line), FACT_MAX_CHARS)}`)),
    '',
    '## State',
    '',
    fact('Instance', state.instance),
    fact('Last failure', state.failure ?? 'none'),
    fact('Last exit', state.lastExit === undefined ? 'none' : exitText(state.lastExit)),
    fact('Connection', state.connection),
    fact('Model providers', state.providers),
    fact(
      'Sessions',
      [
        count(state.sessions.main, 'main session', 'main sessions'),
        count(state.sessions.subagents, 'subagent', 'subagents'),
        `${String(state.sessions.running)} running`,
        `${String(state.sessions.waiting)} waiting`,
        count(state.sessions.heldChanges, 'held change', 'held changes'),
      ].join(', '),
    ),
    '',
  );
  for (const section of facts.sections ?? []) {
    head.push(`## ${cutLine(clean(section.title), 100)}`, '', ...sectionLines(section, clean), '');
  }

  const headText = head.join('\n');
  // The two tails share what is left: half each, and what one does not need the other may use.
  const left = Math.max(0, maxBytes - bytesOf(headText) - RESERVE_BYTES);
  const cleaned = (tail: ReportFacts['logs']['server']) =>
    tail.lines.map((line) => clean(logLine(line)));
  const serverLines = cleaned(facts.logs.server);
  const extensionLines = cleaned(facts.logs.extension);
  const sizeOf = (lines: readonly string[]) =>
    lines.reduce((sum, line) => sum + bytesOf(line) + 1, 0);
  const server = fitTail(
    serverLines,
    facts.logs.server.dropped,
    Math.max(Math.floor(left / 2), left - sizeOf(extensionLines)),
  );
  const extensionTail = fitTail(
    extensionLines,
    facts.logs.extension.dropped,
    left - sizeOf(server.kept),
  );
  const tails = [tailBlock('OpenCode', extensionTail), tailBlock('OpenCode Server', server)];

  // The parts are clean already; the whole text is redacted once more, as the last step, for a
  // secret split across parts.
  let text = options.redact([headText, ...tails].join('\n'));
  if (bytesOf(text) > maxBytes) {
    const note = '\n\n[The report was cut here: it reached its size limit.]\n';
    text = Buffer.from(text, 'utf8')
      .subarray(0, maxBytes - bytesOf(note))
      .toString('utf8')
      .replace(/\uFFFD$/, '');
    text += note;
  }
  return { text, bytes: bytesOf(text) };
}
