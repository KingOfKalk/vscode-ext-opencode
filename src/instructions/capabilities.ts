// The capability registry of the default client instructions (SPEC-CFG-05, FR-CFG-15): every
// statement of `default.md` starts with the tag of the capability it describes,
// `<!-- cap:<id> -->`, and a capability is listed here only once the extension has built it. A
// tag that is not listed fails `tests/unit/instructions-default.test.ts` (SPEC-CFG-05 AC-1), and a
// statement with such a tag is left out of the combined file. The tags themselves never reach the
// model (combined.ts strips them).
//
// Mermaid diagrams came with #390 and the todo list with #392, each with its capability and its
// statement (F15 of the plan on #19).

/** The capabilities the extension has built. */
export const CAPABILITIES = [
  /** It runs inside VS Code, in a chat editor (FR-CFG-06.1). */
  'client',
  /** Answers are rendered as Markdown (SPEC-CHAT-04). */
  'markdown',
  /** Paths in answers become file links (SPEC-CHAT-12). */
  'file-links',
  /** Tool calls are shown with their input and output (SPEC-CHAT-05). */
  'tool-calls',
  /** Changes are shown as diffs and reviewed by the session's review mode (SPEC-CHG). */
  'review',
  /**
   * The todo list shows under the header and updates live (SPEC-CHAT-13, #392); off at run time
   * while the todo tool is off (`TODO_CAPABILITY`).
   */
  'todo',
  /** Fenced `mermaid` blocks are drawn as diagrams (SPEC-CHAT-10, #390). */
  'mermaid',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** The capabilities as a set, for lookups. */
export const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set<string>(CAPABILITIES);

/**
 * The capability that can be off at run time: the todo tool is off
 * when the user's configuration sets `experimental.todo: false` (SPEC-CFG-01, FR-CHAT-16.2), so a
 * statement about the todo list must not reach the model then (F15).
 */
export const TODO_CAPABILITY = 'todo';

/** Every tag `<!-- cap:<id> -->` of a text, in order; one per statement in `default.md`. */
export function tagsOf(text: string): string[] {
  return [...text.matchAll(/<!--\s*cap:([^\s>]*)\s*-->/g)].map((match) => match[1] ?? '');
}

/**
 * What is wrong with the tags of a default text (SPEC-CFG-05 AC-1): a tag of a capability that is
 * not registered, and a statement (a line with text) without a tag. Empty for a good text.
 */
export function tagProblems(
  text: string,
  known: ReadonlySet<string> = KNOWN_CAPABILITIES,
): string[] {
  const problems: string[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === '') continue;
    const tags = tagsOf(line);
    if (tags.length === 0) problems.push(`line ${String(index + 1)}: no capability tag`);
    for (const tag of tags) {
      if (!known.has(tag)) problems.push(`line ${String(index + 1)}: unknown capability "${tag}"`);
    }
  }
  return problems;
}
