// The slash commands of the input box (SPEC-CHAT-08, FR-CHAT-07): which command a text that is sent
// names, the list the chat editors offer, and the custom commands the user allowed to run. Pure, no
// VS Code API: the unit tests drive it directly.
//
// A text names a command only when it starts with `/` (not after a space or a line, and not in the
// middle: `see /usr/lib` is text), and the word after it is one of the extension's own commands or
// one of OpenCode's; the rest of the text after the first white space is its argument. Any other
// `/xyz` is sent as it is, as a message.
import type { CatalogCommand } from '../api/commands';
import type { Translate } from '../instance/messages';
import { MAX_LISTED_COMMAND_NAME, type ViewSlashCommand } from './protocol';
import { splitSlash } from './slashText';

/**
 * The extension's own commands (FR-CHAT-07.2): OpenCode does not run them. `/undo` and `/redo` step
 * a revert back and forth (SPEC-CHG-07, decision 3 of #16).
 */
export const CLIENT_COMMANDS = [
  'new',
  'compact',
  'models',
  'agents',
  'rename',
  'undo',
  'redo',
] as const;

export type ClientCommand = (typeof CLIENT_COMMANDS)[number];

const isClientCommand = (name: string): name is ClientCommand =>
  (CLIENT_COMMANDS as readonly string[]).includes(name);

/** What a text that is sent asks for: one of the extension's commands, or one of OpenCode's. */
export type SlashCall =
  | { kind: 'client'; name: ClientCommand; text: string }
  | { kind: 'opencode'; name: string; text: string };

/**
 * The command a text that is sent names, if any: the extension's own of that name (it wins a clash),
 * unless `pick` says the user chose OpenCode's of the same name from the list and OpenCode still has
 * it; else OpenCode's (`has`). Undefined: the text is a message.
 */
export function slashCall(
  text: string,
  has: (name: string) => boolean,
  pick?: 'opencode',
): SlashCall | undefined {
  const split = splitSlash(text);
  if (!split) return undefined;
  const { name } = split;
  const opencode = has(name);
  if (isClientCommand(name) && !(pick === 'opencode' && opencode)) {
    return { kind: 'client', name, text: split.text };
  }
  return opencode ? { kind: 'opencode', name, text: split.text } : undefined;
}

/**
 * The list of the chat editors: the extension's own commands first, with what they do, then
 * OpenCode's in its order, those of a clashing name too (chosen from the list, they run OpenCode's).
 * A name longer than `MAX_LISTED_COMMAND_NAME` is not listed: it can only be typed whole.
 */
export function viewCommands(catalog: readonly CatalogCommand[], t: Translate): ViewSlashCommand[] {
  const client: Record<ClientCommand, string> = {
    new: t('Start a new session in a new chat editor'),
    compact: t('Compact this session to free up its context'),
    models: t('Select the model of this session'),
    agents: t('Select the agent of this session'),
    rename: t('Rename this session'),
    undo: t('Revert to before the last message, one more each time'),
    redo: t('Restore the next reverted message, at the end the whole revert'),
  };
  const list: ViewSlashCommand[] = CLIENT_COMMANDS.map((name) => ({
    name,
    description: client[name],
    source: 'client',
  }));
  for (const command of catalog) {
    if (command.name.length > MAX_LISTED_COMMAND_NAME) continue;
    list.push(
      command.description === undefined
        ? { name: command.name, source: 'opencode' }
        : { name: command.name, description: command.description, source: 'opencode' },
    );
  }
  return list;
}

/** How many allowed commands the workspace keeps; the oldest go first. */
export const MAX_ALLOWED_COMMANDS = 500;

/** A SHA-256 of a text, in hex: names are kept so, whatever their length. */
export type Digest = (text: string) => string;

/** Where the allowed commands are kept: the workspace state. */
export interface AllowedPersistence {
  load(): unknown;
  save(digests: readonly string[]): void;
}

const DIGEST = /^[0-9a-f]{64}$/;

/**
 * The commands the user allowed to run in this workspace (#170, decisions of 2026-12-06):
 * OpenCode runs the shell commands of a command's template (`` !`cmd` ``) without a permission
 * request, and the list does not tell a built-in command from a project's of the same name. So
 * before one of OpenCode's commands runs, the user is asked, and a yes is kept per key: the command
 * name, or for a project command the name, the folder and its files (`allowanceKey` of
 * `slashCommands.ts`), as a SHA-256, at most `MAX_ALLOWED_COMMANDS`. A no is not kept: the next run
 * asks again.
 *
 * No copy in memory: every check, count and Run reads the workspace state again, so nothing here
 * can write back an answer the state no longer has (security review of PR #198). This is not
 * shared between windows: VS Code passes only profile-wide storage changes to the extension host,
 * and it opens a workspace in one window only.
 */
export class AllowedCommands {
  constructor(
    private readonly persist: AllowedPersistence,
    private readonly digest: Digest,
  ) {}

  /** The digests kept now: only valid ones, at most `MAX_ALLOWED_COMMANDS`, the newest last. */
  private load(): string[] {
    const loaded = this.persist.load();
    return Array.isArray(loaded)
      ? loaded
          .filter((value): value is string => typeof value === 'string' && DIGEST.test(value))
          .slice(-MAX_ALLOWED_COMMANDS)
      : [];
  }

  /** How many answers are kept. */
  get size(): number {
    return this.load().length;
  }

  /** Whether the user allowed the command of `key` in this workspace. */
  allowed(key: string): boolean {
    return this.load().includes(this.digest(key));
  }

  /** Keeps the user's yes for `key`; the newest last, the oldest dropped past the limit. */
  allow(key: string): void {
    const digest = this.digest(key);
    const digests = this.load().filter((kept) => kept !== digest);
    digests.push(digest);
    this.persist.save(digests.slice(-MAX_ALLOWED_COMMANDS));
  }

  /** Forgets every answer ("OpenCode: Reset Allowed Slash Commands"). */
  clear(): void {
    this.persist.save([]);
  }
}
