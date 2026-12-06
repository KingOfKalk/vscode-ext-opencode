// Fake completion sources of the input box (SPEC-CHAT-02), for the tests of the input bar
// foundation (#164): the webview tests and the E2E bundle (completion-entry.ts) give them to
// `start`. No release has a source yet; the slash commands and @-mentions bring the real ones.
//
// What the query asks for:
// - a number `n` (`/10`, `@500`): n entries, in one group for `/`, in two groups for `@`;
// - `loading`: the source has not answered;
// - anything else: the fixed entries whose label starts with it (`/com` finds `/compact`); none
//   gives "No matches".
import type {
  CompletionEntry,
  CompletionGroup,
  CompletionResults,
  CompletionSource,
  Token,
} from '../../../src/webview/input/completion';

/** The fixed commands: short and long labels and descriptions. */
const COMMANDS: CompletionEntry[] = [
  { key: 'new', label: '/new', description: 'Start a new session', icon: 'add', insert: '/new ' },
  {
    key: 'compact',
    label: '/compact',
    description: 'Compact the session',
    icon: 'fold',
    insert: '/compact ',
  },
  {
    key: 'models',
    label: '/models',
    description: 'Pick a model',
    icon: 'sparkle',
    insert: '/models ',
  },
  {
    key: 'agents',
    label: '/agents',
    description: 'Pick an agent',
    icon: 'hubot',
    insert: '/agents ',
  },
  {
    key: 'review',
    label: '/review',
    description: `Review the changes of the working tree ${'and explain every finding '.repeat(20)}`,
    icon: 'checklist',
    insert: '/review ',
  },
];

/** The fixed mentions: files, a folder, subagents. */
const FILES: CompletionEntry[] = [
  { key: 'src/a.ts', label: 'a.ts', description: 'src', icon: 'file', insert: '@src/a.ts ' },
  { key: 'src/b.ts', label: 'b.ts', description: 'src', icon: 'file', insert: '@src/b.ts ' },
  { key: 'src/', label: 'src', description: 'folder', icon: 'folder', insert: '@src/' },
];
const AGENTS: CompletionEntry[] = [
  {
    key: 'reviewer',
    label: 'reviewer',
    description: 'Reviews code',
    icon: 'hubot',
    insert: '@reviewer ',
  },
  {
    key: 'explore',
    label: 'explore',
    description: 'Explores the code base',
    icon: 'hubot',
    insert: '@explore ',
  },
];

const numbered = (count: number, make: (index: number) => CompletionEntry) =>
  Array.from({ length: count }, (_, index) => make(index + 1));

/** The entries of `/`. */
export function commandResults(query: string): CompletionResults {
  if (query === 'loading') return { status: 'loading' };
  if (/^\d+$/.test(query)) {
    const entries = numbered(Number(query), (index) => ({
      key: `command-${String(index)}`,
      label: `/command-${String(index)}`,
      description: `Fake command ${String(index)}`,
      icon: 'symbol-event',
      insert: `/command-${String(index)} `,
    }));
    return { status: 'ready', groups: [{ key: 'commands', entries }] };
  }
  const entries = COMMANDS.filter((entry) => entry.label.slice(1).startsWith(query));
  return { status: 'ready', groups: entries.length > 0 ? [{ key: 'commands', entries }] : [] };
}

/** The entries of `@`: files and folders, then subagents. */
export function mentionResults(query: string): CompletionResults {
  if (query === 'loading') return { status: 'loading' };
  const groups = (files: readonly CompletionEntry[], agents: readonly CompletionEntry[]) =>
    [
      { key: 'files', label: 'Files and folders', entries: files },
      { key: 'agents', label: 'Subagents', entries: agents },
    ] satisfies CompletionGroup[];
  if (/^\d+$/.test(query)) {
    const count = Number(query);
    const files = numbered(Math.ceil(count / 2), (index) => ({
      key: `file-${String(index)}`,
      label: `file-${String(index)}.ts`,
      description: 'src/fake',
      icon: 'file',
      insert: `@src/fake/file-${String(index)}.ts `,
    }));
    const agents = numbered(Math.floor(count / 2), (index) => ({
      key: `agent-${String(index)}`,
      label: `agent-${String(index)}`,
      icon: 'hubot',
      insert: `@agent-${String(index)} `,
    }));
    return { status: 'ready', groups: groups(files, agents) };
  }
  const match = (entry: CompletionEntry) => entry.label.startsWith(query);
  return { status: 'ready', groups: groups(FILES.filter(match), AGENTS.filter(match)) };
}

/** What was accepted, in order: the entry's key and the token's query. */
export interface Accepted {
  key: string;
  query: string;
}

/** The fake sources of `/` and `@`; `accepted` hears of every accepted entry. */
export function fakeSources(accepted?: (entry: Accepted) => void): CompletionSource[] {
  const tell = (entry: CompletionEntry, token: Token) =>
    accepted?.({ key: entry.key, query: token.query });
  return [
    { trigger: '/', label: 'Commands', results: commandResults, accepted: tell },
    { trigger: '@', label: 'Mentions', results: mentionResults, accepted: tell },
  ];
}
