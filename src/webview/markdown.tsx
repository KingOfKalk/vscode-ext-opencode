// Markdown of model output (SPEC-CHAT-03, ADR-3, NFR-SEC-06): CommonMark plus GFM tables, task
// lists and strikethrough, parsed by markdown-it with `html: false`, so raw HTML stays text.
// Nothing here is set as HTML: markdown-it's token stream is turned into Preact elements, every
// text a text node. Links: only http(s) URLs become links (a click goes to the host, which opens
// it after VS Code's confirmation, SPEC-CHAT-11); any other URL is plain text. Images become
// links to their URL for the same reason (the CSP loads no remote image).
// File links (SPEC-CHAT-12): paths in running text and inline code, and Markdown links to a path,
// are candidates (`pathCandidates`, chat/paths.ts); not in code blocks and not inside a link. Only
// those the host said are files in a workspace folder (`links`) become links; a click asks the
// host, which checks the path again before it opens anything.
import { tasklist } from '@mdit/plugin-tasklist';
import MarkdownIt, { type Token } from 'markdown-it';
import { type ComponentChildren, Component, Fragment, h } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { codePath, findPaths, linkPath, MAX_PATH_CANDIDATES } from '../chat/paths';
import { Codicon } from './codicon';
import { Diagram, type DiagramContext } from './diagram';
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
  /**
   * The Mermaid diagrams (SPEC-CHAT-10): their texts and Show source. Without them (an older
   * host) a `mermaid` block is a code block.
   */
  diagram?: DiagramContext | undefined;
}

/**
 * Whether the fence of a token is closed (SPEC-CHAT-10): its last line is a closing fence of its
 * own kind, at least as long as the opening one. markdown-it ends an open fence with the text, so
 * a fence that runs to the end is closed only if its last line closes it, whether or not the part
 * still streams.
 */
export function fenceClosed(token: Token, lines: readonly string[]): boolean {
  const map = token.map;
  if (!map || map[1] - map[0] < 2) return false;
  const last = lines[map[1] - 1];
  if (last === undefined) return false;
  // Inside a quote or a list the line keeps its `>` and its indent.
  const match = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/.exec(last);
  const fence = match?.[1];
  return fence !== undefined && fence[0] === token.markup[0] && fence.length >= token.markup.length;
}

/** The language of a fence: the first word of its info string. */
function fenceLanguage(token: Token): string {
  return token.type === 'fence' ? (token.info.trim().split(/\s+/)[0] ?? '') : '';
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

/** What rendering a run of tokens needs: the app's context, the file links, whether in a link. */
interface Render {
  context: MarkdownContext;
  /** The candidates the host said are files in a workspace folder (SPEC-CHAT-12). */
  links: ReadonlySet<string> | undefined;
  /** Inside a link: no file link in it (a link holds no other). */
  inLink: boolean;
  /** The lines of the source, for whether a fence is closed (`fenceClosed`). */
  lines: readonly string[];
}

/** The paths of the file links: what a click or `opencode.chat.openFile` sends (SPEC-CHAT-12). */
export const FILE_OF = new WeakMap<Element, string>();

/**
 * A file link (SPEC-CHAT-12): a real link, so it is focusable and named by its text, but it never
 * navigates (app.tsx intercepts every click); its path is kept apart from the DOM (`FILE_OF`).
 */
export function FileLink({ path, children }: { path: string; children: ComponentChildren }) {
  return (
    <a
      {...elementProps('chat.file-link')}
      class="oc-file-link"
      href="#"
      ref={(element) => {
        if (element) FILE_OF.set(element, path);
      }}
    >
      {children}
    </a>
  );
}

/** A text with its file links: the candidates found in it that are files (SPEC-CHAT-12). */
function linkedText(text: string, links: ReadonlySet<string>, key: number): ComponentChildren {
  const pieces: ComponentChildren[] = [];
  let at = 0;
  for (const match of findPaths(text)) {
    if (!links.has(match.candidate)) continue;
    pieces.push(
      text.slice(at, match.start),
      <FileLink key={match.start} path={match.candidate}>
        {match.candidate}
      </FileLink>,
    );
    at = match.end;
  }
  if (at === 0) return text;
  pieces.push(text.slice(at));
  return <Fragment key={key}>{pieces}</Fragment>;
}

/**
 * The candidates of file links of a Markdown text, in reading order (SPEC-CHAT-12): paths in
 * running text and inline code, and the target of a Markdown link that is a path; none in code
 * blocks or inside a link, nor in an image's text. Rendering links exactly these. It stops
 * once it has `MAX_PATH_CANDIDATES` different ones: a message asks for no more.
 */
export function pathCandidates(source: string): string[] {
  const found: string[] = [];
  const distinct = new Set<string>();
  const add = (candidate: string) => {
    found.push(candidate);
    distinct.add(candidate);
  };
  const full = () => distinct.size >= MAX_PATH_CANDIDATES;
  const walk = (children: readonly Token[]) => {
    let depth = 0;
    for (const token of children) {
      if (full()) return;
      if (token.type === 'link_open') {
        const href = String(token.attrGet('href') ?? '');
        const path = depth === 0 && !isWebUrl(href) ? linkPath(href) : undefined;
        if (path !== undefined) add(path);
        depth++;
      } else if (token.type === 'link_close') {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && token.type === 'text') {
        for (const match of findPaths(token.content, MAX_PATH_CANDIDATES - distinct.size)) {
          add(match.candidate);
        }
      } else if (depth === 0 && token.type === 'code_inline') {
        const path = codePath(token.content);
        if (path !== undefined) add(path);
      }
    }
  };
  for (const token of parse(source)) {
    if (full()) break;
    if (token.type === 'inline') walk(token.children ?? []);
  }
  return found;
}

function Tokens({ tokens, render }: { tokens: readonly Token[]; render: Render }) {
  return <>{renderTokens(tokens, render)}</>;
}

/** The elements of a run of tokens: an opening token with its content up to its closing one. */
function renderTokens(tokens: readonly Token[], render: Render): ComponentChildren[] {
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
      const inner = renderTokens(
        tokens.slice(index + 1, depth === 0 ? end - 1 : end),
        token.type === 'link_open' ? { ...render, inLink: true } : render,
      );
      out.push(block(token, inner, index, render));
      index = end;
    } else if (token.nesting === 0) {
      out.push(leaf(token, render, index));
      index++;
    } else {
      // A closing token without an opening one: nothing to show.
      index++;
    }
  }
  return out;
}

function block(
  token: Token,
  children: ComponentChildren,
  key: number,
  render: Render,
): ComponentChildren {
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
      if (!isWebUrl(href)) {
        // A path the host said is a file is a file link (SPEC-CHAT-12); any other scheme
        // (javascript:, data:, command:, file:) and any other path is inert text.
        const path = render.inLink ? undefined : linkPath(href);
        return path !== undefined && render.links?.has(path) === true ? (
          <FileLink key={key} path={path}>
            {children}
          </FileLink>
        ) : (
          <>{children}</>
        );
      }
      const title = token.attrGet('title');
      return tag('chat.md-link', 'a', title ? { href, title: String(title) } : { href });
    }
    default:
      return <>{children}</>;
  }
}

function leaf(token: Token, render: Render, key: number): ComponentChildren {
  const { context, links } = render;
  // No file link inside a link, and none to look for while the host named no file.
  const linking = links !== undefined && links.size > 0 && !render.inLink;
  switch (token.type) {
    case 'inline':
      return (
        <Fragment key={key}>
          {LEADS.get(token)}
          <Tokens tokens={token.children ?? []} render={render} />
        </Fragment>
      );
    case 'text':
      return linking && links ? linkedText(token.content, links, key) : token.content;
    case 'softbreak':
      return '\n';
    case 'hardbreak':
      return <br key={key} {...elementProps('chat.md-line-break')} />;
    case 'code_inline': {
      const path = linking ? codePath(token.content) : undefined;
      const code = (
        <code
          key={path === undefined ? key : undefined}
          {...elementProps('chat.md-inline-code')}
          class="oc-inline-code"
        >
          {token.content}
        </code>
      );
      return path !== undefined && links?.has(path) === true ? (
        <FileLink key={key} path={path}>
          {code}
        </FileLink>
      ) : (
        code
      );
    }
    case 'fence':
    case 'code_block': {
      const code = token.content.replace(/\n$/, '');
      const language = fenceLanguage(token);
      // SPEC-CHAT-10: a `mermaid` fence is a diagram, drawn once its fence is closed.
      if (context.diagram && language.toLowerCase() === 'mermaid') {
        return (
          <Diagram
            key={key}
            source={code}
            closed={fenceClosed(token, render.lines)}
            context={context.diagram}
            codes={CODE_OF}
          />
        );
      }
      return (
        <CodeBlock
          key={key}
          code={code}
          language={language}
          context={context}
          highlighted={!OPEN.has(token)}
        />
      );
    }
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
        <Tokens key={key} tokens={token.children} render={render} />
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
  /** The candidates of its message that the host said are files: its file links (SPEC-CHAT-12). */
  links?: ReadonlySet<string> | undefined;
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
      next.gap !== this.props.gap ||
      next.links !== this.props.links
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
        <Tokens
          tokens={tokens}
          render={{
            context: this.props.context,
            links: this.props.links,
            inLink: false,
            lines: this.props.source.split('\n'),
          }}
        />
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
