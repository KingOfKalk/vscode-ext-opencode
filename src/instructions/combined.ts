// The combined client instructions file (SPEC-CFG-04, FR-CFG-14, FR-CFG-16): the enabled levels in
// the order default, user, workspace, project, each under its heading. Pure: levels.ts reads the
// texts, writer.ts writes the result. This is the exact text OpenCode reads (SPEC-CFG-06).

/** The four levels, in the order of the combined file (SPEC-CFG-03, decision 2a of #19). */
export const LEVELS = ['default', 'user', 'workspace', 'project'] as const;

export type Level = (typeof LEVELS)[number];

/**
 * The state of a level (SPEC-CFG-06): `enabled` (its text is in the file), `disabled` (its setting
 * is off), `empty` (no text, or no file), `untrusted` (the project level in an untrusted workspace,
 * FR-CFG-16), `too-large` (a file above 1 MiB), `unreadable` (a file that cannot be read, or one
 * that is not where it may be: F14).
 */
export type LevelState =
  'enabled' | 'disabled' | 'empty' | 'untrusted' | 'too-large' | 'unreadable';

export interface LevelText {
  level: Level;
  state: LevelState;
  /** The level's text; only read for `enabled`. */
  text?: string;
}

/** The heading of a level in the combined file. */
export const heading = (level: Level): string => `## VSCode client instructions: ${level}`;

/** The whole file when no level adds text: a comment, so the path stays a valid file (SPEC-CFG-04). */
export const NO_INSTRUCTIONS = '<!-- No VSCode client instructions are enabled. -->\n';

/**
 * Characters that do not show and could split our phrase without a model noticing: the soft
 * hyphen, zero-width spaces and joiners, direction marks, the word joiner and a byte order mark.
 */
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

/** Our marker phrase in any spelling a model reads the same: case, `VS Code`, spaces, dashes. */
const MARKER =
  /(?:v[\s._-]*s|visual[\s._-]*studio)[\s._-]*code[\s._-]*client[\s._-]*instructions?/gi;

/** "client instructions" right before a level's name, as a heading without "VSCode" would say. */
const LEVEL_PHRASE =
  /(?<!quoted: )client[\s._-]*instructions?(?=[^\p{L}\p{N}]*(?:default|user|workspace|project)\b)/giu;

/** OpenCode's wrapper of an update (`<system-update>`, P2): a level must not close or open it. */
const WRAPPER = /<(\s*\/?\s*system[\s._-]*update)/gi;

/** OpenCode's line before each instruction file (P1): a level must not start another file. */
const SOURCE_LINE = /^(\s*)(instructions\s+from\s*:)/i;

/** What our phrase becomes in a level's text. */
export const QUOTED_MARKER = '[quoted: client instructions]';

/**
 * One line of a level, so it cannot pose as another level or as another instruction file (M2, m6
 * of the #407 review): matched after NFKC and without invisible characters, our phrase in any
 * form (an ATX, setext or HTML heading, `VS Code`, other case or spaces, no colon) and "client
 * instructions" before a level's name become `QUOTED_MARKER`; `<system-update>` and
 * `</system-update>` lose their `<`; a line `Instructions from: …` is marked as quoted. Such a line
 * is written in its normalised form; every other line stays exactly as it is.
 */
function neutralLine(line: string): string {
  const plain = line.normalize('NFKC').replace(INVISIBLE, '');
  const out = plain
    .replace(MARKER, QUOTED_MARKER)
    .replace(LEVEL_PHRASE, QUOTED_MARKER)
    .replace(WRAPPER, '&lt;$1')
    .replace(SOURCE_LINE, '$1(quoted) $2');
  return out === plain ? line : out;
}

/**
 * A level's text as it goes into the file: line ends as `\n`, white space at the end removed, and
 * every line neutralised (`neutralLine`), so no level can pose as another one. Nothing else is
 * changed.
 */
export function levelBody(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(neutralLine)
    .join('\n')
    .trimEnd();
}

/** Whether a text adds anything: not only white space. */
export const hasText = (text: string | undefined): text is string =>
  text !== undefined && text.trim() !== '';

/**
 * The combined file: each enabled level with text, in the order of `LEVELS`, under its heading,
 * one empty line between; all off or empty: `NO_INSTRUCTIONS`.
 */
export function combinedText(levels: readonly LevelText[]): string {
  const sections: string[] = [];
  for (const level of LEVELS) {
    const found = levels.find((each) => each.level === level);
    if (found?.state !== 'enabled' || !hasText(found.text)) continue;
    const body = levelBody(found.text);
    if (body.trim() === '') continue;
    sections.push(`${heading(level)}\n\n${body}\n`);
  }
  return sections.length === 0 ? NO_INSTRUCTIONS : sections.join('\n');
}

const TAG = /<!--\s*cap:([^\s>]*)\s*-->[ \t]?/g;

/**
 * The default level's text without its capability tags (SPEC-CFG-05, FR-CFG-15): a line with a tag
 * of a capability that is not `known` (not built) or is `off` at run time (F15) is left out
 * whole; the tags of the other lines are removed. Lines without a tag stay as they are.
 */
export function defaultBody(
  text: string,
  known: ReadonlySet<string>,
  off: ReadonlySet<string>,
): string {
  const lines: string[] = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const tags = [...line.matchAll(TAG)].map((match) => match[1] ?? '');
    if (tags.some((tag) => !known.has(tag) || off.has(tag))) continue;
    lines.push(tags.length === 0 ? line : line.replace(TAG, ''));
  }
  return lines.join('\n');
}
