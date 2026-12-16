// The combined client instructions file (SPEC-CFG-04, FR-CFG-14, FR-CFG-16): the enabled levels in
// the order default, user, workspace, project, each under its heading. Pure: levels.ts reads the
// texts, writer.ts writes the result. This is the exact text OpenCode reads (SPEC-CFG-06).

/** The four levels, in the order of the combined file (SPEC-CFG-03, decision 2a of #19). */
export const LEVELS = ['default', 'user', 'workspace', 'project'] as const;

export type Level = (typeof LEVELS)[number];

/**
 * The state of a level (SPEC-CFG-06): `enabled` (its text is in the file), `disabled` (its setting
 * is off), `empty` (no text, or no file), `untrusted` (the project level in an untrusted workspace,
 * FR-CFG-16), `too-large` (a level above 128 KiB, F14), `unreadable` (a file that cannot be read,
 * or one that is not where it may be: F14), `over-limit` (left out so the combined file stays
 * within `OPENCODE_MAX_BYTES`: `fitLevels`).
 */
export type LevelState =
  'enabled' | 'disabled' | 'empty' | 'untrusted' | 'too-large' | 'unreadable' | 'over-limit';

export interface LevelText {
  level: Level;
  state: LevelState;
  /** The level's text; read for `enabled`, kept for `over-limit`. */
  text?: string;
  /** The size of a `too-large` level in UTF-8 bytes. */
  bytes?: number;
}

/**
 * The largest instruction file OpenCode reads: from 2.4.4 on a larger one is skipped without a
 * word (`SessionInstructions.MAX_BYTES`, `packages/core/src/session/instructions.ts`, v2.4.4 to
 * v2.5.1; 2.4.1 to 2.4.3 read any size). The combined file never goes above it (#427).
 */
export const OPENCODE_MAX_BYTES = 512 * 1024;

/**
 * The combined file within `max` bytes (#427). With the per-level limit of 128 KiB the three
 * levels at the limit and the shipped default fit; a default override at the limit with the three
 * others, or a text that neutralising makes longer, may not. Then the levels are taken in the
 * order of the file (default, user, workspace, project), each only if the file with it still
 * fits; one that does not is set to `over-limit` (its text kept for the views). So the last
 * levels go first, and a later small level still comes in after a large one was left out. Pure.
 */
export function fitLevels(
  levels: readonly LevelText[],
  max: number = OPENCODE_MAX_BYTES,
): { levels: LevelText[]; text: string } {
  const fitted = levels.map((each) => ({ ...each }));
  const text = combinedText(fitted);
  if (Buffer.byteLength(text, 'utf8') <= max) return { levels: fitted, text };
  const taken: LevelText[] = [];
  for (const level of LEVELS) {
    for (const found of fitted.filter((each) => each.level === level)) {
      if (found.state !== 'enabled') continue;
      if (Buffer.byteLength(combinedText([...taken, found]), 'utf8') <= max) taken.push(found);
      else found.state = 'over-limit';
    }
  }
  return { levels: fitted, text: combinedText(taken) };
}

/** The heading of a level in the combined file. */
export const heading = (level: Level): string => `## VSCode client instructions: ${level}`;

/** The whole file when no level adds text: a comment, so the path stays a valid file (SPEC-CFG-04). */
export const NO_INSTRUCTIONS = '<!-- No VSCode client instructions are enabled. -->\n';

/**
 * Characters that do not show and could split our phrase without a model noticing: every format
 * character and every default-ignorable code point (zero-width spaces and joiners, direction marks
 * and isolates, the soft hyphen, variation selectors, tag characters, Hangul fillers, ...).
 */
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Tag characters that spell printable ASCII: a model may read them, a person does not see them
 * ("ASCII smuggling"); for matching they become the letters they spell.
 */
const TAG_TEXT = /[\u{E0020}-\u{E007E}]/gu;

/** An HTML comment on one line: no text for a model, but it can split our phrase. */
const COMMENT = /<!--.*?-->/g;

/** An HTML entity (`&nbsp;`, `&#160;`, `&#xA0;`, `&lt;`): decoded for matching. */
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,31}));/gi;

/** Named entities that keep their character for matching; any other one counts as a space. */
const NAMED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&' };

/** Inline Markdown that can split our phrase: emphasis, strikethrough, code spans, link text. */
const LINK_TARGET = /\]\([^)]*\)/g;
const MARKUP = /[*`[\]]|~~/g;

/** A separator between the words of our phrase: spaces and line breaks, dots, dashes, `_`. */
const SEP = String.raw`[\s._-]*`;

/** Our marker phrase in any spelling a model reads the same: case, `VS Code`, spaces, dashes. */
const MARKER = new RegExp(
  String.raw`(?:v${SEP}s|visual${SEP}studio)${SEP}code${SEP}client${SEP}instructions?`,
  'gi',
);

/** "client instructions" right before a level's name, as a heading without "VSCode" would say. */
const LEVELS_AFTER = String.raw`[^\p{L}\p{N}]*(?:default|user|workspace|project)\b`;
const LEVEL_PHRASE = new RegExp(
  String.raw`(?<!quoted: )client${SEP}instructions?(?=${LEVELS_AFTER})`,
  'giu',
);
/** The same with the level's name, to find every line the phrase and the name are on. */
const LEVEL_PHRASE_SPAN = new RegExp(
  String.raw`(?<!quoted: )client${SEP}instructions?${LEVELS_AFTER}`,
  'giu',
);

/** OpenCode's wrapper of an update (`<system-update>`, P2): a level must not close or open it. */
const WRAPPER = /<(\s*\/?\s*system[\s._-]*update)/gi;

/**
 * OpenCode's line before each instruction file (P1): a level must not start another file, also
 * not in a quote, a list item or bold (`>`, `-`, `+`, `#`; `*` and `_` are gone for matching).
 */
const SOURCE_LINE = /^([ \t>+#-]*)(instructions\s+from\s*:)/gim;

/** What our phrase becomes in a level's text. */
export const QUOTED_MARKER = '[quoted: client instructions]';

/**
 * A line as it is matched: no comments, entities decoded, NFKC, tag text as letters, no invisible
 * characters, no inline markup.
 */
function plainOf(line: string): string {
  return line
    .replace(COMMENT, '')
    .replace(ENTITY, (_all: string, dec?: string, hex?: string, name?: string) => {
      const code = dec !== undefined ? Number(dec) : hex !== undefined ? parseInt(hex, 16) : NaN;
      if (!Number.isNaN(code)) return code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
      return NAMED[(name ?? '').toLowerCase()] ?? ' ';
    })
    .normalize('NFKC')
    .replace(TAG_TEXT, (char) => String.fromCodePoint((char.codePointAt(0) ?? 0) - 0xe0000))
    .replace(INVISIBLE, '')
    .replace(LINK_TARGET, '')
    .replace(MARKUP, '');
}

/** The lines of one run of touched lines, in their matched form, with every match neutralised. */
function neutralRun(text: string): string {
  return text
    .replace(MARKER, QUOTED_MARKER)
    .replace(LEVEL_PHRASE, QUOTED_MARKER)
    .replace(WRAPPER, '&lt;$1')
    .replace(SOURCE_LINE, '$1(quoted) $2');
}

/**
 * A level's lines, so it cannot pose as another level by our heading phrase or as another
 * instruction file by OpenCode's markers (M2 and m6 of the #407 review, r2-m1 of its second
 * round). The whole text is matched, so a phrase spread over lines (a setext heading) counts, on a
 * copy without HTML comments, with entities decoded, after NFKC, without invisible characters and
 * without inline markup (`*`, `~~`, code spans, link text). Our phrase in any form and "client
 * instructions" before a level's name become `QUOTED_MARKER`; `<system-update>` and
 * `</system-update>` lose their `<`; a line `Instructions from: …` is marked as quoted. Every line
 * a match touches is written in its matched form; every other line stays exactly as it is. Not
 * caught: homoglyphs that NFKC does not fold (a Cyrillic `\u0441`), and a level that describes itself
 * as another one in its own words.
 */
function neutralLines(lines: readonly string[]): string[] {
  const plains = lines.map(plainOf);
  const joined = plains.join('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const plain of plains) {
    starts.push(offset);
    offset += plain.length + 1;
  }
  const lineAt = (at: number) => {
    let index = 0;
    while (index + 1 < starts.length && (starts[index + 1] ?? Infinity) <= at) index++;
    return index;
  };
  const touched = new Set<number>();
  for (const pattern of [MARKER, LEVEL_PHRASE_SPAN, WRAPPER, SOURCE_LINE]) {
    for (const match of joined.matchAll(pattern)) {
      const last = lineAt(match.index + Math.max(match[0].length - 1, 0));
      for (let line = lineAt(match.index); line <= last; line++) touched.add(line);
    }
  }
  if (touched.size === 0) return [...lines];
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (!touched.has(index)) {
      out.push(lines[index] ?? '');
      continue;
    }
    const run: string[] = [];
    for (; touched.has(index); index++) run.push(plains[index] ?? '');
    index--;
    out.push(neutralRun(run.join('\n')));
  }
  return out;
}

/**
 * A level's text as it goes into the file: line ends as `\n`, white space at the end removed, and
 * its lines neutralised (`neutralLines`). Nothing else is changed.
 */
export function levelBody(text: string): string {
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  return neutralLines(lines).join('\n').trimEnd();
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
