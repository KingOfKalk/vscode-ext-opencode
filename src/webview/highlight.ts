// Syntax highlighting of code blocks (SPEC-CHAT-03, ADR-3): highlight.js with its "common" set of
// languages. Its result is never set as HTML: its output, which is escaped text and `<span
// class="hljs-…">` only, is read into a tree of text and token spans here, and the app renders that
// tree as elements. Anything else in the output, or a tree whose text is not exactly the code,
// falls back to the plain code. The token classes are mapped to --vscode-* colours in
// styles/code.css.
import hljs from 'highlight.js/lib/common';

/** A highlighted token: its `hljs-*` classes and what it holds. */
export interface Token {
  classes: string[];
  children: CodeNode[];
}

export type CodeNode = string | Token;

/** The longest code that is highlighted; a longer block is shown plain, so a stream stays fast. */
export const MAX_HIGHLIGHT_LENGTH = 100_000;

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#x27': "'",
  '#39': "'",
};

/** A token class of highlight.js; anything else (`function_`, `language-xml`) is dropped. */
const TOKEN_CLASS = /^hljs-[a-z_]+(?:-[a-z_]+)*$/;

/** Whether highlight.js knows the language (or alias) of a fence's info string. */
export function knownLanguage(language: string): boolean {
  return language !== '' && hljs.getLanguage(language) !== undefined;
}

/**
 * The output of highlight.js as a tree; undefined if it holds anything but escaped text and
 * `<span class="...">` ... `</span>`, properly nested.
 */
export function parseHighlighted(html: string): CodeNode[] | undefined {
  const root: Token = { classes: [], children: [] };
  const stack: Token[] = [root];
  const pattern = /<span class="([^"<>&]*)">|<\/span>|&([a-z]+|#x?[0-9a-f]+);|[^<&]+/giy;
  let index = 0;
  while (index < html.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(html);
    if (!match) return undefined;
    index = pattern.lastIndex;
    const top = stack.at(-1) ?? root;
    const [all, classes, entity] = match;
    if (classes !== undefined) {
      const token: Token = {
        classes: classes.split(/\s+/).filter((name) => TOKEN_CLASS.test(name)),
        children: [],
      };
      top.children.push(token);
      stack.push(token);
    } else if (all === '</span>') {
      if (stack.length === 1) return undefined;
      stack.pop();
    } else if (entity !== undefined) {
      const text = ENTITIES[entity.toLowerCase()];
      if (text === undefined) return undefined;
      top.children.push(text);
    } else {
      top.children.push(all);
    }
  }
  return stack.length === 1 ? root.children : undefined;
}

/** The text of a tree. */
export function textOf(nodes: readonly CodeNode[]): string {
  return nodes.map((node) => (typeof node === 'string' ? node : textOf(node.children))).join('');
}

/**
 * The code as a tree of text and tokens: highlighted if the language is known, else (and if
 * anything goes wrong) the plain code as one text.
 */
export function highlight(code: string, language: string): CodeNode[] {
  if (!knownLanguage(language) || code.length > MAX_HIGHLIGHT_LENGTH) return [code];
  try {
    const result = hljs.highlight(code, { language, ignoreIllegals: true });
    const nodes = parseHighlighted(result.value);
    return nodes && textOf(nodes) === code ? nodes : [code];
  } catch {
    return [code];
  }
}
