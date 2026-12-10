// What the input box holds besides the text (SPEC-CHAT-02): the toolbar's controls, in the order
// `[+] [/] Agent Model Approval Review Grants` (decision B.2; the grants button is issue 177, the
// review mode SPEC-CHG-11), the status before
// Send (the running subagents' pill, the usage), the chips row above the text, and the completion sources of the
// text. Each feature of v0.4.0 fills its own slot here, not the input box: an empty slot renders
// nothing.
import type { ComponentChildren } from 'preact';
import type { ChatStrings, ViewSession } from '../../chat/protocol';
import { AgentsPill } from '../agents';
import { elementProps } from '../elements';
import { ApprovalPicker } from '../approval';
import { ReviewPicker } from '../reviewMode';
import { AgentPicker, ModelPicker } from '../pickers';
import { UsageIndicator } from '../metrics';
import { AddContextButton, ContextChips } from './chips';
import { GrantsButton } from '../grants';
import { type ChatState, subagentLocked, type WebviewApi } from '../state';
import type { CompletionSource } from './completion';
import { mentionSource } from './mentions';
import { SlashButton, slashSource } from './slash';

/** What the input box offers its slots. */
export interface InputHandle {
  /** Focuses the text area. */
  focus(): void;
  /**
   * Puts `text` in place of `start` to `end` of the text as typing would (undo brings the text
   * back), the caret after it, and opens the popup for a token it makes (`/` at the start). It
   * focuses the text area first: the browser keeps the change for undo only in a focused field,
   * and the popup it opens is the text area's.
   */
  replace(start: number, end: number, text: string): void;
}

/** What a slot sees. */
export interface SlotContext {
  state: ChatState;
  api: WebviewApi;
  session: ViewSession | undefined;
  strings: ChatStrings;
  connected: boolean;
  input: InputHandle;
}

/** The controls of the toolbar, left to right. */
export const TOOLBAR_SLOTS = [
  'context',
  'commands',
  'agent',
  'model',
  'approval',
  'review',
  'grants',
] as const;

export type ToolbarSlot = (typeof TOOLBAR_SLOTS)[number];

export interface InputSlots {
  /** The toolbar's controls: `+` context, `/` commands, the agent, the model, the approval mode. */
  toolbar: Partial<Record<ToolbarSlot, ComponentChildren>>;
  /** Before Send or Stop: the usage (SPEC-CHAT-14), the running subagents' pill (issue 301, v0.6.0). */
  status?: ComponentChildren;
  /** Above the text: the context chips (SPEC-CHAT-09). */
  chips?: ComponentChildren;
}

/** Fills the slots of the input box; `start` takes another for the tests. */
export type SlotsFactory = (context: SlotContext) => InputSlots;

/**
 * The slots of the input box as this version fills them: the `+` and the chips of the context
 * (SPEC-CHAT-09), when the host sends their strings, the agent, model and approval pickers, the
 * session grants button, and the usage indicator (SPEC-CHAT-14) before Send.
 */
export const inputSlots: SlotsFactory = ({ state, session, strings, api, input }) => ({
  status: (
    <>
      {/* The "N agents" pill and the list of the running subagents (issue 301), before the usage. */}
      <AgentsPill state={state} api={api} session={session} strings={strings} input={input} />
      {session?.usage && strings.metrics && (
        <span {...elementProps('chat.usage-slot')} class="oc-usage-slot">
          <UsageIndicator usage={session.usage} strings={strings} language={state.language.value} />
        </span>
      )}
    </>
  ),
  toolbar: {
    // SPEC-CHAT-09: the Quick Pick of what to add, for a known session.
    context: session?.presence === 'known' && strings.context && (
      <AddContextButton
        state={state}
        api={api}
        strings={strings.context}
        locked={subagentLocked(session)}
      />
    ),
    // SPEC-CHAT-08: the `/` of the slash commands, for a known session of a host that has them.
    commands: session?.presence === 'known' &&
      strings.slash &&
      state.commands.value !== undefined && (
        <SlashButton
          state={state}
          api={api}
          input={input}
          strings={strings.slash}
          locked={subagentLocked(session)}
        />
      ),
    // SPEC-CFG-07: the agent and the model of a known session (each only with the host's strings).
    agent: session?.presence === 'known' && (
      <AgentPicker state={state} session={session} strings={strings} api={api} />
    ),
    model: session?.presence === 'known' && (
      <ModelPicker state={state} session={session} strings={strings} api={api} />
    ),
    // SPEC-PERM-01: the approval mode of a known session.
    approval: session?.presence === 'known' && (
      <ApprovalPicker session={session} strings={strings} api={api} />
    ),
    // SPEC-CHG-11: the review mode, next to the approval mode; nothing for a host that sends none.
    review: session?.presence === 'known' && (
      <ReviewPicker session={session} strings={strings} api={api} />
    ),
    // SPEC-PERM-09 (issue 177): "N session grants", next to the review mode; nothing at 0.
    grants: session?.presence === 'known' && (
      <GrantsButton session={session} strings={strings} language={state.language.value} api={api} />
    ),
  },
  chips: strings.context && <ContextChips state={state} api={api} strings={strings.context} />,
});

/** Makes the completion sources of a chat editor; `start` takes another for the tests. */
export type SourcesFactory = (state: ChatState, api: WebviewApi) => readonly CompletionSource[];

/**
 * The completion sources of this version: the slash commands (SPEC-CHAT-08) and the @-mentions
 * (SPEC-CHAT-09, issue 169).
 */
export const completionSources: SourcesFactory = (state, api) => [
  slashSource(state),
  mentionSource(state, api),
];
