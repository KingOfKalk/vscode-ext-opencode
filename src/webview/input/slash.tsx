// The slash commands of the input box (SPEC-CHAT-08, FR-CHAT-07): the completion source of `/` at
// the start of the text, and the `/` button of the toolbar.
//
// The list is the host's (`InitMessage.commands`): the extension's own commands under "Chat", then
// OpenCode's under "OpenCode". Typing filters it by name, case-insensitive: names that start with
// the typed text first, then those that contain it, each in the host's order. An accepted entry
// puts `/name ` in place of the token; the host reads the command from the text that is sent. An
// OpenCode command whose name is also one of the extension's is listed under "OpenCode" too:
// chosen from the list, the send says so (`SendMessage.slash`), else the extension's runs. A path
// typed as text (`/usr/lib`) opens no list.
import { useSignalEffect } from '@preact/signals';
import { type SlashStrings, type ViewSlashCommand, WEBVIEW_ACTIONS } from '../../chat/protocol';
import { postCommand } from '../commands';
import { elementProps } from '../elements';
import type { ChatState, WebviewApi } from '../state';
import type { CompletionEntry, CompletionResults, CompletionSource } from './completion';
import type { InputHandle } from './slots';

/** The key of an entry: its source and its name, unique in the list. */
const keyOf = (command: ViewSlashCommand) => `${command.source}:${command.name}`;

function entryOf(command: ViewSlashCommand): CompletionEntry {
  const entry: CompletionEntry = {
    key: keyOf(command),
    label: `/${command.name}`,
    icon: command.source === 'client' ? 'comment-discussion' : 'terminal',
    insert: `/${command.name} `,
  };
  if (command.description !== undefined) entry.description = command.description;
  return entry;
}

/**
 * The commands that match `query`: those whose name starts with it first, then those that contain
 * it, case-insensitive, each in the list's order.
 */
export function matchingCommands(
  commands: readonly ViewSlashCommand[],
  query: string,
): ViewSlashCommand[] {
  const typed = query.toLowerCase();
  const first: ViewSlashCommand[] = [];
  const then: ViewSlashCommand[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    if (name.startsWith(typed)) first.push(command);
    else if (name.includes(typed)) then.push(command);
  }
  return [...first, ...then];
}

/** The completion source of `/` (SPEC-CHAT-08): the host's list, filtered as it is typed. */
export function slashSource(state: ChatState): CompletionSource {
  return {
    trigger: '/',
    get label() {
      return state.strings.peek()?.slash?.list ?? '';
    },
    results(query): CompletionResults {
      const commands = state.commands.value;
      const strings = state.strings.value?.slash;
      if (!commands || !strings) return { status: 'none' };
      // `/usr/lib` is a path typed as text, unless a command's name has a `/` too.
      if (query.includes('/') && !commands.some((command) => command.name.includes('/'))) {
        return { status: 'none' };
      }
      const matching = matchingCommands(commands, query);
      const group = (source: ViewSlashCommand['source'], label: string) => ({
        key: source,
        label,
        entries: matching.filter((command) => command.source === source).map(entryOf),
      });
      return {
        status: 'ready',
        groups: [group('client', strings.client), group('opencode', strings.opencode)],
      };
    },
    accepted(entry) {
      // OpenCode's command of a name the extension has too: the send names OpenCode's (a clash).
      const name = entry.insert.slice(1).trimEnd();
      const clash =
        entry.key.startsWith('opencode:') &&
        (state.commands.peek() ?? []).some(
          (command) => command.source === 'client' && command.name === name,
        );
      state.slashPick = clash ? name : undefined;
    },
  };
}

/**
 * `/` at the start of the text, the caret after the command name there, and the list open
 * (`opencode.chat.slashCommands`). A draft that has a `/name` already keeps it, and the list shows
 * what it matches; any other draft gets `/ ` before it.
 */
export function openSlashList(state: ChatState, input: InputHandle): void {
  const draft = state.draft.peek();
  if (draft.startsWith('/')) {
    const space = draft.search(/\s/);
    const end = space < 0 ? draft.length : space;
    input.replace(0, end, draft.slice(0, end));
    return;
  }
  input.replace(0, 0, draft === '' ? '/' : '/ ');
}

/**
 * The `/` of the input toolbar (SPEC-CHAT-08): runs `opencode.chat.slashCommands` through the host
 * (FR-UI-01), which hands it back as a `run`; that, from here or the Command Palette, opens the list.
 */
export function SlashButton({
  state,
  api,
  input,
  strings,
  locked = false,
}: {
  state: ChatState;
  api: WebviewApi;
  input: InputHandle;
  strings: SlashStrings;
  /** A subagent that works takes no message (SPEC-SUB-06): the button and its list do nothing. */
  locked?: boolean;
}) {
  useSignalEffect(() => {
    const request = state.slashRequest.value;
    if (request <= state.slashHandled) return;
    state.slashHandled = request;
    if (locked) return;
    openSlashList(state, input);
  });
  return (
    <button
      {...elementProps('chat.commands-button')}
      class="oc-picker-button oc-toolbar-icon-button"
      type="button"
      aria-label={strings.button}
      title={strings.button}
      aria-disabled={locked ? 'true' : undefined}
      onClick={() => {
        const sessionID = state.sessionID.peek();
        if (!locked && sessionID !== undefined)
          postCommand(api, sessionID, WEBVIEW_ACTIONS.slashCommands);
      }}
    >
      <span {...elementProps('chat.commands-button-label')}>/</span>
    </button>
  );
}
