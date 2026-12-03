// Markdown of model output (SPEC-CHAT-03, ADR-3, NFR-SEC-06): CommonMark plus GFM tables, task
// lists and strikethrough, parsed by markdown-it with `html: false`, so raw HTML stays text.
// Nothing here is set as HTML: markdown-it's token stream is turned into Preact elements, every
// text a text node. Links: only http(s) URLs become links (a click goes to the host, which opens
// it after VS Code's confirmation, SPEC-CHAT-11); any other URL is plain text. Images become
// links to their URL for the same reason (the CSP loads no remote image).
import { tasklist } from '@mdit/plugin-tasklist';
import MarkdownIt, { type Token } from 'markdown-it';
import { type ComponentChildren, Component, Fragment, h } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { Codicon } from './codicon';
import { type ElementId, elementProps } from './elements';
import { type CodeNode, highlight } from './highlight';

const markdown = new MarkdownIt('default', {
  html: false,
  linkify: false,
  typographer: false,
}).use(tasklist, { disabled: true, label: false });

/** What rendering needs from the app: the texts, and how to copy a code block. */
export interface MarkdownContext {
  /** The accessible name of a task list checkbox. */
  task: string;
  /** The label of a code block without a language. */
  plainText: string;
  /** The Copy button's accessible name ("Copy code"), and what it shows after a click ("Copied"). */
  copy: string;
  copied: string;
  copyCode: (code: string) => void;
}

/** SPEC-CHAT-03: Copy shows "Copied" with a check mark this long after a click. */
export const COPIED_MS = 2000;

/** An http or https URL; nothing else is a link in the chat editor. */
export function isWebUrl(url: string): boolean {
  return /^https?:\/\/[^\s]/i.test(url);
}

/** The tokens of a Markdown text. */
export function parse(source: string): Token[] {
  return markdown.parse(source, {});
}

/** Model headings go below the message heading (level 2): `#` is level 3, `####` and on level 6. */
function headingTag(tag: string): 'h3' | 'h4' | 'h5' | 'h6' {
  const level = Math.min(6, Number(tag.slice(1)) + 2);
  return `h${String(level)}` as 'h3' | 'h4' | 'h5' | 'h6';
}

/** The CSS class of a table cell's alignment. */
function alignClass(token: Token): string | undefined {
  const style = String(token.attrGet('style') ?? '');
  const match = /text-align:\s*(left|center|right)/.exec(style);
  return match ? `oc-align-${match[1] ?? 'left'}` : undefined;
}

function Tokens({ tokens, context }: { tokens: readonly Token[]; context: MarkdownContext }) {
  return <>{renderTokens(tokens, context)}</>;
}

/** The elements of a run of tokens: an opening token with its content up to its closing one. */
function renderTokens(tokens: readonly Token[], context: MarkdownContext): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) break;
    if (token.nesting === 1) {
      let depth = 1;
      let end = index + 1;
      while (end < tokens.length && depth > 0) {
        depth += tokens[end]?.nesting ?? 0;
        end++;
      }
      const inner = renderTokens(tokens.slice(index + 1, depth === 0 ? end - 1 : end), context);
      out.push(block(token, inner, index));
      index = end;
    } else if (token.nesting === 0) {
      out.push(leaf(token, context, index));
      index++;
    } else {
      // A closing token without an opening one: nothing to show.
      index++;
    }
  }
  return out;
}

function block(token: Token, children: ComponentChildren, key: number): ComponentChildren {
  const tag = (id: ElementId, name: string, extra: Record<string, unknown> = {}) =>
    h(name, { key, ...elementProps(id), ...extra }, children);
  switch (token.type) {
    case 'paragraph_open':
      // The paragraphs of a tight list are only their text.
      return token.hidden ? <>{children}</> : tag('chat.md-paragraph', 'p');
    case 'heading_open':
      return tag('chat.md-heading', headingTag(token.tag));
    case 'bullet_list_open':
      return tag('chat.md-bullet-list', 'ul');
    case 'ordered_list_open': {
      const start = Number(token.attrGet('start') ?? 1);
      return tag(
        'chat.md-ordered-list',
        'ol',
        Number.isFinite(start) && start !== 1 ? { start } : {},
      );
    }
    case 'list_item_open':
      return tag('chat.md-list-item', 'li');
    case 'blockquote_open':
      return tag('chat.md-blockquote', 'blockquote');
    case 'table_open':
      return tag('chat.md-table', 'table', { class: 'oc-table' });
    case 'thead_open':
      return tag('chat.md-table-head', 'thead');
    case 'tbody_open':
      return tag('chat.md-table-body', 'tbody');
    case 'tr_open':
      return tag('chat.md-table-row', 'tr');
    case 'th_open':
      return tag('chat.md-table-header', 'th', { class: alignClass(token) });
    case 'td_open':
      return tag('chat.md-table-cell', 'td', { class: alignClass(token) });
    case 'strong_open':
      return tag('chat.md-strong', 'strong');
    case 'em_open':
      return tag('chat.md-emphasis', 'em');
    case 's_open':
      return tag('chat.md-strikethrough', 's');
    case 'link_open': {
      const href = String(token.attrGet('href') ?? '');
      // Any other scheme (javascript:, data:, command:, file paths) is inert text.
      if (!isWebUrl(href)) return <>{children}</>;
      const title = token.attrGet('title');
      return tag('chat.md-link', 'a', title ? { href, title: String(title) } : { href });
    }
    default:
      return <>{children}</>;
  }
}

function leaf(token: Token, context: MarkdownContext, key: number): ComponentChildren {
  switch (token.type) {
    case 'inline':
      return (
        <Fragment key={key}>
          {LEADS.get(token)}
          <Tokens tokens={token.children ?? []} context={context} />
        </Fragment>
      );
    case 'text':
      return token.content;
    case 'softbreak':
      return '\n';
    case 'hardbreak':
      return <br key={key} {...elementProps('chat.md-line-break')} />;
    case 'code_inline':
      return (
        <code key={key} {...elementProps('chat.md-inline-code')} class="oc-inline-code">
          {token.content}
        </code>
      );
    case 'fence':
    case 'code_block':
      return (
        <CodeBlock
          key={key}
          code={token.content.replace(/\n$/, '')}
          language={token.type === 'fence' ? (token.info.trim().split(/\s+/)[0] ?? '') : ''}
          context={context}
          highlighted={!OPEN.has(token)}
        />
      );
    case 'hr':
      return <hr key={key} {...elementProps('chat.md-rule')} class="oc-rule" />;
    case 'image': {
      const src = String(token.attrGet('src') ?? '');
      const alt = token.content || src;
      return isWebUrl(src) ? (
        <a key={key} {...elementProps('chat.md-link')} href={src}>
          {alt}
        </a>
      ) : (
        alt
      );
    }
    case 'checkbox_input':
      return (
        <input
          key={key}
          {...elementProps('chat.md-task-checkbox')}
          class="oc-task"
          type="checkbox"
          checked={token.attrGet('checked') !== null}
          disabled
          aria-label={context.task}
        />
      );
    default:
      // html_inline and html_block cannot occur with `html: false`; whatever comes, its text.
      return token.children ? (
        <Tokens key={key} tokens={token.children} context={context} />
      ) : (
        token.content
      );
  }
}

/** The tree of highlight.js as elements: token spans with their `hljs-*` classes. */
function CodeNodes({ nodes }: { nodes: readonly CodeNode[] }) {
  return (
    <>
      {nodes.map((node, index) =>
        typeof node === 'string' ? (
          node
        ) : node.classes.length === 0 ? (
          <CodeNodes key={index} nodes={node.children} />
        ) : (
          <span key={index} {...elementProps('chat.code-token')} class={node.classes.join(' ')}>
            <CodeNodes nodes={node.children} />
          </span>
        ),
      )}
    </>
  );
}

/** Code of the code blocks, for Copy without a button (a command on the focused block). */
export const CODE_OF = new WeakMap<Element, string>();

/**
 * Copy of a code block (SPEC-CHAT-03, issue #44): an icon button named "Copy code", shown while
 * the pointer is over the block or the button has the focus (the style sheet; it stays in the tab
 * order). After a click it shows a check mark and "Copied" for 2 s; the text is in a polite live
 * region, so a screen reader says it.
 */
function CopyButton({ code, context }: { code: string; context: MarkdownContext }) {
  // A count, not a flag: another click starts the 2 s again.
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (copied === 0) return undefined;
    const timer = setTimeout(() => setCopied(0), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <span {...elementProps('chat.copy-status')} class="oc-copy-status" role="status">
        {copied > 0 ? context.copied : ''}
      </span>
      <button
        {...elementProps('chat.copy-code', copied > 0 ? 'copied' : undefined)}
        class="oc-icon-button oc-copy-button"
        type="button"
        aria-label={context.copy}
        title={context.copy}
        onClick={() => {
          context.copyCode(code);
          setCopied((count) => count + 1);
        }}
      >
        <Codicon id="chat.copy-icon" name={copied > 0 ? 'check' : 'copy'} />
      </button>
    </>
  );
}

/**
 * How many lines of code a block shows: its line breaks plus one, where a final line break ends
 * the last line instead of starting another (a browser draws no empty line for it); no code has
 * no line.
 */
export function lineCount(code: string): number {
  if (code === '') return 0;
  return code.split('\n').length - (code.endsWith('\n') ? 1 : 0);
}

/** The text of the gutter: the numbers 1 to the line count, one per line. */
function gutterText(code: string): string {
  return Array.from({ length: lineCount(code) }, (_, index) => String(index + 1)).join('\n');
}

/**
 * A code block (SPEC-CHAT-03): the language, a Copy button (exactly the code, through the
 * host: `opencode.chat.copyCode`, AC-1), and the code, highlighted, with line numbers (issue #69).
 *
 * The line numbers are never part of what is copied (a mouse or keyboard selection with Ctrl+C or
 * Cmd+C, the context menu, Copy): they are a gutter beside the code, not inside it. The gutter is
 * one element of its own with `user-select: none` (styles/code.css), and the webview engine
 * (Chromium) leaves such an element out of a copied selection that spans it. It is `aria-hidden`,
 * so a screen reader does not read the numbers. The `code` element holds exactly the code, as
 * before, so its text stays right for Copy and for "OpenCode: Copy Code". Why not CSS counters in
 * `::before` of per-line spans: that needs the highlighted tokens split at line breaks (a block
 * comment or template string spans lines and must keep its colour on every line), and the lines
 * would then be elements to join again; the gutter leaves the token tree as it is. The gutter sits
 * outside the scrolling `pre`, so it stays in place while long lines scroll sideways, and both
 * share the font and line height, so a number is always beside its line.
 */
export function CodeBlock({
  code,
  language,
  context,
  highlighted = true,
}: {
  code: string;
  language: string;
  context: MarkdownContext;
  /** False for a block that may still grow (the end of a streaming part): plain until it ends. */
  highlighted?: boolean;
}) {
  const nodes = useMemo(
    () => (highlighted ? highlight(code, language) : [code]),
    [code, language, highlighted],
  );
  const gutter = useMemo(() => gutterText(code), [code]);
  return (
    <div
      {...elementProps('chat.code-block')}
      class="oc-code-block"
      data-code-block=""
      ref={(element) => {
        if (element) CODE_OF.set(element, code);
      }}
    >
      <div {...elementProps('chat.code-header')} class="oc-code-header">
        <span {...elementProps('chat.code-language')} class="oc-code-language">
          {language || context.plainText}
        </span>
        <CopyButton code={code} context={context} />
      </div>
      <div {...elementProps('chat.code-body')} class="oc-code-body">
        <div {...elementProps('chat.code-gutter')} class="oc-code-gutter" aria-hidden="true">
          {gutter}
        </div>
        <pre {...elementProps('chat.code')} class="oc-code">
          <code {...elementProps('chat.code-text')}>
            <CodeNodes nodes={nodes} />
          </code>
        </pre>
      </div>
    </div>
  );
}

/** Code blocks at the end of a streaming part: they may still grow, so they are not highlighted. */
const OPEN = new WeakSet<Token>();

interface MarkdownProps {
  source: string;
  context: MarkdownContext;
  /** The part still streams: a code block at its end may be open. */
  streaming?: boolean;
  /** The part lacks its beginning: the accessible name of the leading "…" (SPEC-API-09). */
  gap?: string;
}

/** The "…" of a part whose beginning is missing (SPEC-API-09). */
export function Gap({ label }: { label: string }) {
  return (
    <span
      {...elementProps('chat.part-gap')}
      class="oc-gap"
      role="img"
      aria-label={label}
      title={label}
    >
      …
    </span>
  );
}

/** The leading "…" of the first line of a text, by its inline token. */
const LEADS = new WeakMap<Token, ComponentChildren>();

/**
 * A Markdown text as elements. Rendered again only when its source changes: while a message
 * streams, only the part that changed is parsed and rendered again (SPEC-CHAT-03).
 */
export class Markdown extends Component<MarkdownProps> {
  override shouldComponentUpdate(next: MarkdownProps): boolean {
    return (
      next.source !== this.props.source ||
      next.context !== this.props.context ||
      next.streaming !== this.props.streaming ||
      next.gap !== this.props.gap
    );
  }

  override render() {
    const tokens = parse(this.props.source);
    // SPEC-API-09: a text whose beginning is missing starts with "…", in its first line.
    const gap = this.props.gap === undefined ? undefined : <Gap label={this.props.gap} />;
    const first = tokens.find((token) => token.type === 'inline');
    if (gap && first) LEADS.set(first, gap);
    // The code block a stream is writing is highlighted once it is followed by more, or the
    // part ended: not again on every delta (SPEC-CHAT-03, highlighting stays bounded).
    const last = tokens.at(-1);
    if (this.props.streaming && (last?.type === 'fence' || last?.type === 'code_block')) {
      OPEN.add(last);
    }
    return (
      <>
        {gap && !first && gap}
        <Tokens tokens={tokens} context={this.props.context} />
      </>
    );
  }
}

/** A Markdown text as plain text, for an announcement: what a screen reader would read. */
export function plainText(source: string): string {
  const parts: string[] = [];
  const walk = (tokens: readonly Token[]) => {
    for (const token of tokens) {
      if (token.children) walk(token.children);
      else if (token.type === 'text' || token.type === 'code_inline') parts.push(token.content);
      else if (token.type === 'fence' || token.type === 'code_block') parts.push(token.content);
      else if (token.type === 'softbreak' || token.type === 'hardbreak') parts.push(' ');
      else if (token.nesting === -1 && token.block) parts.push('\n');
    }
  };
  walk(parse(source));
  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}
