// The commands of OpenCode that the slash commands of the input box offer and run (SPEC-CHAT-08,
// FR-CHAT-07.1): read from `GET /api/command` and kept up to date from `command.updated`.
//
// What OpenCode 2.4.1–2.4.3 does (`probes-session` "SPEC-CHAT-08 (P4): commands"): the list gives
// `{name, description?}` and nothing else, so neither where a command comes from (built in, a
// project's `.opencode/commands`, the config, a plugin) nor its template; a project command of a
// built-in's name replaces it under the same name. The list is empty until the catalog of the
// location has loaded (the first call starts that), and `command.updated` comes once it has, so
// the list is read again on that event and, while it is empty, a few times after the start.
//
// Names and descriptions are text from outside (a project's files): a name that cannot be typed as
// one word (white space, a hidden character, more than `MAX_COMMAND_NAME_LENGTH`) is left out; a
// description shows its hidden characters as escapes and is cut. No VS Code API here: the unit
// tests drive it with fakes and fake timers.
import type { StoreChange } from '../store/store';
import { capText, escapeHidden } from '../ui/safeText';
import type { ApiClient } from './client';
import type { ConnectionStatus } from './connection';
import { OpenCodeError } from './errors';
import type { Json } from './json';
import { str } from './json';
import { abortableSleep, RETRY_DELAYS_MS } from './providers';

/** The catalog keeps at most this many commands, in OpenCode's order; more are counted. */
export const MAX_COMMANDS = 1_000;
/** A longer name (UTF-16 code units) is no command anyone types: it is left out. */
export const MAX_COMMAND_NAME_LENGTH = 10_000;
/** A description is cut after this many characters of its shown (escaped) text, with "…". */
export const COMMAND_DESCRIPTION_LENGTH = 300;

/** A command of OpenCode. */
export interface CatalogCommand {
  /** As OpenCode names it, without the slash: one word, no hidden character. */
  name: string;
  /** Its description, hidden characters escaped, cut; none if it has none. */
  description?: string;
}

/** White space, which ends a command name in the text, and hidden characters (`safeText.ts`). */
const NOT_A_NAME = /[\s\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Whether OpenCode's `name` can be a slash command: one word that shows as it is. */
export function isCommandName(name: string): boolean {
  return name !== '' && name.length <= MAX_COMMAND_NAME_LENGTH && !NOT_A_NAME.test(name);
}

/** One code point: the parts a description is cut into. */
const CODE_POINT = /[\s\S]/gu;

/** The commands of `GET /api/command` the slash commands offer, in OpenCode's order. */
export function commandsOf(listed: readonly Json[]): { commands: CatalogCommand[]; more: number } {
  const commands: CatalogCommand[] = [];
  // At most `MAX_COMMANDS` names: past the cap every entry counts as one more, a name twice too.
  const seen = new Set<string>();
  let more = 0;
  for (const entry of listed) {
    const name = str(entry.name);
    if (name === undefined || !isCommandName(name)) continue;
    if (commands.length >= MAX_COMMANDS) {
      more++;
      continue;
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const command: CatalogCommand = { name };
    const description = str(entry.description)?.trim();
    if (description) {
      command.description = capText(
        description,
        COMMAND_DESCRIPTION_LENGTH,
        CODE_POINT,
        escapeHidden,
      ).text;
    }
    commands.push(command);
  }
  return { commands, more };
}

/** What `CommandCatalog` has: one object, so a change is one comparison. */
export interface CommandState {
  commands: readonly CatalogCommand[];
  /** Entries left out because of `MAX_COMMANDS` (a name twice past the cap counts too). */
  more: number;
  /** At least one read ended: the list is what OpenCode answered (it may be empty). */
  loaded: boolean;
}

export interface CommandCatalogOptions {
  connection: {
    readonly status: ConnectionStatus;
    readonly client: ApiClient | undefined;
    onDidChangeState(listener: (status: ConnectionStatus) => void): { dispose(): void };
  };
  store: { onDidChange(listener: (change: StoreChange) => void): { dispose(): void } };
  /** The session root folder: the location whose commands are read (SPEC-INST-12). */
  directory(): string;
  log: { debug(message: string): void; warn(message: string): void };
  /** Overrides for the tests. */
  retryDelaysMs?: readonly number[];
  debounceMs?: number;
  maxWaitMs?: number;
}

/** `command.updated` may come in bursts (a folder of commands changed): one read after this. */
export const COMMAND_DEBOUNCE_MS = 300;
/** A burst that goes on is read at the latest this long after its first event. */
export const COMMAND_MAX_WAIT_MS = 2_000;

const EMPTY: CommandState = { commands: [], more: 0, loaded: false };

/**
 * The commands of OpenCode. It reads on connect and, once per burst, on every `command.updated`; an
 * empty answer (the catalog has not loaded yet) is read again after 1, 2 and 4 s. A failed read
 * keeps what was there. The state is replaced only when it changed: the chat editors compare it by
 * identity.
 */
export class CommandCatalog {
  private current: CommandState = EMPTY;
  private json = JSON.stringify(EMPTY);
  private byName = new Set<string>();
  private run = 0;
  private abort = new AbortController();
  private debounce: ReturnType<typeof setTimeout> | undefined;
  /** When the first `command.updated` of the burst not read yet came. */
  private burst: number | undefined;
  /** A request of the current read is on its way to OpenCode. */
  private requesting = false;
  /** A burst ended while a request was on its way: read again once it is back. */
  private again = false;
  private readonly listeners = new Set<() => void>();
  private readonly subscriptions: { dispose(): void }[];
  private disposed = false;

  constructor(private readonly options: CommandCatalogOptions) {
    this.subscriptions = [
      options.connection.onDidChangeState((status) => this.follow(status)),
      options.store.onDidChange((change) => {
        if (change.kinds.has('commands') && options.connection.status.state === 'connected') {
          this.schedule();
        }
      }),
    ];
    this.follow(options.connection.status);
  }

  get state(): CommandState {
    return this.current;
  }

  /** Whether OpenCode has a command of this name (without the slash). */
  has(name: string): boolean {
    return this.byName.has(name);
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.listeners.clear();
  }

  private follow(status: ConnectionStatus): void {
    if (this.disposed) return;
    this.cancel();
    if (status.state === 'connected') {
      void this.read(this.run, this.abort.signal);
    } else if (this.current.loaded) {
      // Not connected: what was read stays until the next connection reads it again.
      this.set({ ...this.current, loaded: false });
    }
  }

  private cancel(): void {
    this.run++;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.burst = undefined;
    this.requesting = false;
    this.again = false;
    this.abort.abort();
    this.abort = new AbortController();
  }

  /** Starts a new read; one still on its way is dropped. */
  private restart(): void {
    this.cancel();
    void this.read(this.run, this.abort.signal);
  }

  /**
   * One read per burst of `command.updated`: after `debounceMs` without an event, and at the latest
   * `maxWaitMs` after the first event of the burst, so a stream of events never holds it off. A
   * request on its way is not dropped for it (under a steady stream a slow OpenCode would never
   * answer one): the read runs again once it is back.
   */
  private schedule(): void {
    const now = Date.now();
    this.burst ??= now;
    const wait = this.options.debounceMs ?? COMMAND_DEBOUNCE_MS;
    const latest = this.burst + (this.options.maxWaitMs ?? COMMAND_MAX_WAIT_MS);
    clearTimeout(this.debounce);
    this.debounce = setTimeout(
      () => {
        this.debounce = undefined;
        if (this.requesting) {
          this.again = true;
          this.burst = undefined;
          return;
        }
        this.restart();
      },
      Math.max(0, Math.min(wait, latest - now)),
    );
  }

  private async read(run: number, signal: AbortSignal): Promise<void> {
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      const client = this.options.connection.client;
      if (!client) return;
      let listed: readonly Json[];
      this.requesting = true;
      try {
        listed = await client.commands(this.options.directory(), signal);
      } catch (error) {
        if (run !== this.run) return;
        this.requesting = false;
        this.options.log.warn(
          `Reading the commands failed: ${error instanceof OpenCodeError ? `${error.type} (${String(error.status)})` : String(error)}`,
        );
        if (this.again) this.restart();
        return;
      }
      if (run !== this.run) return;
      this.requesting = false;
      const { commands, more } = commandsOf(listed);
      this.set({ commands, more, loaded: true });
      if (more > 0) this.options.log.debug(`${String(more)} commands are not offered`);
      // Events came while it was on its way: what it read may be old.
      if (this.again) {
        this.restart();
        return;
      }
      // OpenCode always has built-in commands: an empty list is a catalog still loading.
      if (commands.length > 0) return;
      const delay = delays[attempt];
      if (delay === undefined) return;
      await abortableSleep(delay, signal);
      if (run !== this.run) return;
    }
  }

  private set(state: CommandState): void {
    const json = JSON.stringify(state);
    if (json === this.json) return;
    this.json = json;
    this.current = state;
    this.byName = new Set(state.commands.map((command) => command.name));
    for (const listener of [...this.listeners]) listener();
  }
}
