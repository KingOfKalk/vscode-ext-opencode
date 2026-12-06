// What the input box holds besides the text (SPEC-CHAT-02): the toolbar's controls, in the order
// `[+] [/] Agent Model Approval` (decision B.2), the status before Send (usage, running subagents),
// the chips row above the text, and the completion sources of the text. Each feature of v0.4.0
// fills its own slot here, not the input box: an empty slot renders nothing.
import type { ComponentChildren } from 'preact';
import type { ChatStrings, ViewSession } from '../../chat/protocol';
import { ApprovalPicker } from '../approval';
import type { ChatState, WebviewApi } from '../state';
import type { CompletionSource } from './completion';

/** What the input box offers its slots. */
export interface InputHandle {
  /** Focuses the text area. */
  focus(): void;
  /**
   * Puts `text` in place of `start` to `end` of the text as typing would (undo brings the text
   * back), the caret after it, and opens the popup for a token it makes (`/` at the start).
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
export const TOOLBAR_SLOTS = ['context', 'commands', 'agent', 'model', 'approval'] as const;

export type ToolbarSlot = (typeof TOOLBAR_SLOTS)[number];

export interface InputSlots {
  /** The toolbar's controls: `+` context, `/` commands, the agent, the model, the approval mode. */
  toolbar: Partial<Record<ToolbarSlot, ComponentChildren>>;
  /** Before Send or Stop: the usage (SPEC-CHAT-14), the running subagents (v0.6.0). */
  status?: ComponentChildren;
  /** Above the text: the context chips (SPEC-CHAT-09). */
  chips?: ComponentChildren;
}

/** The slots of the input box as this version fills them: the approval mode picker only. */
export function inputSlots({ session, strings, api }: SlotContext): InputSlots {
  return {
    toolbar: {
      // SPEC-PERM-01: the approval mode of a known session.
      approval: session?.presence === 'known' && (
        <ApprovalPicker session={session} strings={strings} api={api} />
      ),
    },
  };
}

/** Makes the completion sources of a chat editor; `start` takes another for the tests. */
export type SourcesFactory = (state: ChatState, api: WebviewApi) => readonly CompletionSource[];

/**
 * The completion sources of this version: none. The slash commands (SPEC-CHAT-08) and the
 * @-mentions (SPEC-CHAT-09) add theirs here.
 */
export const completionSources: SourcesFactory = () => [];
