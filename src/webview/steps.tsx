// The parts of a step of an answer that its kinds share (SPEC-CHAT-04): the dot on the timeline and
// the disclosure button of a block. Used by the history's parts (parts.tsx) and the subagent block
// (subagent.tsx).
import type { ComponentChildren } from 'preact';
import { WEBVIEW_ACTIONS, type WebviewAction } from '../chat/protocol';
import { domId } from './blocks';
import { Codicon } from './codicon';
import { type ElementState, elementProps } from './elements';

export type DotState = ElementState<'chat.step-dot'> | undefined;

/**
 * The dot of a step on the timeline of an answer: its state as colour and shape. Hidden from
 * screen readers where the step says its state in words (the tool status, "Thinking", the notes
 * and the error block); `label` says it where nothing else does (an answer text being written).
 * No state: a step without one, an answer text that ended.
 */
export function StepDot({ state, label }: { state: DotState; label?: string }) {
  return label === undefined ? (
    <span {...elementProps('chat.step-dot', state)} class="oc-dot" aria-hidden="true" />
  ) : (
    <span {...elementProps('chat.step-dot', state)} class="oc-dot" role="img" aria-label={label} />
  );
}

/** What a disclosure needs of the app: the command of a button (FR-UI-01). */
export interface DisclosureContext {
  command: (action: WebviewAction, args?: { block?: string }) => void;
}

/** The button of a block: chevron, then what it shows; `aria-expanded` and the key. */
export function Disclosure({
  id,
  open,
  block,
  context,
  children,
  label,
}: {
  id:
    | 'chat.reasoning-toggle'
    | 'chat.tool-toggle'
    | 'chat.unknown-toggle'
    | 'chat.subagent-prompt-toggle'
    | 'chat.subagent-earlier';
  open: boolean;
  block: string;
  context: DisclosureContext;
  children: ComponentChildren;
  /** The accessible name, when the visible text is made of several pieces. */
  label?: string;
}) {
  return (
    <button
      {...elementProps(id, open ? 'expanded' : undefined)}
      class="oc-disclosure"
      type="button"
      aria-label={label}
      aria-expanded={open ? 'true' : 'false'}
      // The region exists only while expanded: no reference to a missing element.
      aria-controls={open ? domId(block) : undefined}
      data-block={block}
      onClick={() => context.command(WEBVIEW_ACTIONS.toggleBlock, { block })}
    >
      <Codicon id="chat.disclosure-icon" name={open ? 'chevron-down' : 'chevron-right'} />
      {children}
    </button>
  );
}
