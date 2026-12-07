// The @-mentions of the input box in the webview (SPEC-CHAT-09, FR-CTX-02, FR-SUB-06; issue 169): the
// completion source of `@`. The host knows the files and the subagents; this asks it and shows its
// answer, in two groups, "Files and folders" and "Subagents" (each with its own icon).
//
// - A query goes to the host 50 ms after the text after `@` last changed (`mentionQuery`), with a
//   rising number; only the answer to the newest one applies (`mentionResults` of the same `seq`),
//   so a late answer to an older query never shows. Meanwhile the popup shows "Loading
//   suggestions..." or the entries of the last answer, and Enter does nothing (keys.ts).
// - Accepting an entry puts `@path ` or `@name ` in place of the token and asks the host to add
//   what it offered under the entry's key (`mentionPick`): a file or folder becomes a chip through
//   the host's checks, a subagent an agent chip. The webview never names a path. Deleting the `@text`
//   afterwards keeps the chip (decision 4.2 a): the chips row is what goes with the message.
// - No popup without the host's strings for it (an older host, which would never answer), for a
//   session that is not known, or for a query longer than `MAX_MENTION_QUERY_LENGTH`.
import { MAX_MENTION_QUERY_LENGTH, type ViewMention } from '../../chat/protocol';
import type { ChatState, WebviewApi } from '../state';
import type {
  CompletionEntry,
  CompletionGroup,
  CompletionResults,
  CompletionSource,
} from './completion';

/** The host is asked this long after the last keystroke. */
export const MENTION_DEBOUNCE_MS = 50;

/** The codicon of each kind of entry: a subagent's is the agent icon, apart from files (FR-SUB-06). */
const ICONS: Record<ViewMention['kind'], string> = {
  file: 'file',
  folder: 'folder',
  agent: 'hubot',
};

/** What an entry of the popup came from: the answer and the host's key. */
interface Offered {
  seq: number;
  key: string;
}

export class MentionSource implements CompletionSource {
  readonly trigger = '@' as const;
  /** The number of the last query. */
  private seq = 0;
  /** The query asked last, and its number. */
  private asked: { seq: number; query: string } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The groups of the last answer shown, while newer ones load. */
  private shown: readonly CompletionGroup[] | undefined;
  /** What each entry shown came from, by the entry's key. */
  private readonly offered = new Map<string, Offered>();

  constructor(
    private readonly state: ChatState,
    private readonly api: WebviewApi,
    private readonly debounceMs = MENTION_DEBOUNCE_MS,
  ) {}

  get label(): string {
    return this.state.strings.peek()?.mentions?.list ?? '';
  }

  results(query: string): CompletionResults {
    const strings = this.state.strings.value?.mentions;
    if (!strings || this.state.session.value?.presence !== 'known') return { status: 'none' };
    if (query.length > MAX_MENTION_QUERY_LENGTH) return { status: 'none' };
    const answer = this.state.mentionResults.value;
    const asked = this.asked;
    if (asked?.query === query && answer?.seq === asked.seq) {
      const groups = this.groups(answer.seq, answer.entries, strings);
      this.shown = groups;
      return { status: 'ready', groups };
    }
    if (asked?.query !== query) this.ask(query);
    return this.shown
      ? { status: 'ready', groups: this.shown, pending: true }
      : { status: 'loading' };
  }

  accepted(entry: CompletionEntry): void {
    const offered = this.offered.get(entry.key);
    const sessionID = this.state.sessionID.peek();
    if (!offered || sessionID === undefined) return;
    this.api.postMessage({ type: 'mentionPick', sessionID, seq: offered.seq, key: offered.key });
  }

  closed(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.asked = undefined;
    this.shown = undefined;
    this.offered.clear();
  }

  /** Asks the host for `query` once the typing pauses; an answer to an older query no longer applies. */
  private ask(query: string): void {
    const seq = ++this.seq;
    this.asked = { seq, query };
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const sessionID = this.state.sessionID.peek();
      if (sessionID === undefined || this.asked?.seq !== seq) return;
      this.api.postMessage({ type: 'mentionQuery', sessionID, seq, query });
    }, this.debounceMs);
  }

  /** The answer's entries in their groups, files and folders first; an empty group shows no heading. */
  private groups(
    seq: number,
    entries: readonly ViewMention[],
    strings: { files: string; agents: string },
  ): CompletionGroup[] {
    const files: CompletionEntry[] = [];
    const agents: CompletionEntry[] = [];
    const seen = new Set<string>();
    for (const mention of entries) {
      // The same entry keeps its key from answer to answer, so the active one stays named.
      const key = `${mention.kind}:${mention.label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.offered.set(key, { seq, key: mention.key });
      const entry: CompletionEntry = {
        key,
        label: mention.kind === 'agent' ? `@${mention.label}` : mention.label,
        icon: ICONS[mention.kind],
        // The label has no hidden character (state.ts `viewMentionOf` drops such entries), so the
        // text inserted is the text shown.
        insert: `@${mention.label} `,
        ...(mention.description === undefined ? {} : { description: mention.description }),
      };
      (mention.kind === 'agent' ? agents : files).push(entry);
    }
    return [
      { key: 'files', label: strings.files, entries: files },
      { key: 'agents', label: strings.agents, entries: agents },
    ].filter((group) => group.entries.length > 0);
  }
}

/** The mention source of a chat editor. */
export const mentionSource = (state: ChatState, api: WebviewApi): CompletionSource =>
  new MentionSource(state, api);
