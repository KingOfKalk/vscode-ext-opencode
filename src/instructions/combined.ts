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

/** A line of a level that reads like one of our headings. */
const OUR_HEADING = /^( {0,3})(#{1,6}[ \t]+VSCode client instructions:)/gim;

/**
 * A level's text as it goes into the file: line ends as `\n`, white space at the end removed, and a
 * line that reads like one of our headings (`## VSCode client instructions: user` in a project
 * file) escaped with a backslash, so no level can pose as another one. Nothing else is changed.
 */
export function levelBody(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(OUR_HEADING, '$1\\$2')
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
