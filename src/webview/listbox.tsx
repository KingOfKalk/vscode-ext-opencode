// The list of the input box's pickers and popups (SPEC-CHAT-02): a `listbox` of `option`s, in
// groups or not, one of them active (its state `active`, the target of
// `aria-activedescendant`). The approval mode picker (approval.tsx) and the completion popup
// (input/popup.tsx) show their entries with it; the pickers of v0.4.0 do too.
//
// The focus is never on an option: either the list has it (a select-only picker: the list is
// focusable and names its active option), or the combobox that controls it keeps it (the input box:
// its text area names the active option). A click on an option chooses it; with `keepFocus` the
// press does not take the focus from that combobox. The list scrolls its active option into view,
// itself only: nothing around it moves.
import {
  type ComponentChildren,
  Fragment,
  type Ref,
  type TargetedFocusEvent,
  type TargetedKeyboardEvent,
} from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { type ElementId, elementProps } from './elements';

/**
 * A part of a DOM `id` made from any key: letters, digits and `-` stay, every other character
 * becomes `_` and its code point in hex and `_`, so two keys never give one `id` (a key with a
 * space or a slash breaks no `aria-labelledby` or `aria-activedescendant`).
 */
export function idPart(key: string): string {
  let part = '';
  for (const char of key) {
    part += /[A-Za-z0-9-]/.test(char) ? char : `_${(char.codePointAt(0) ?? 0).toString(16)}_`;
  }
  return part;
}

/** Options under a heading; without a label the options stand in the list itself. */
export interface ListboxGroup<T> {
  key: string;
  label?: string;
  options: readonly T[];
}

/** The element IDs of an option: each has the state `active`. */
export type ListboxOptionId =
  | 'chat.approval-option'
  | 'chat.review-option'
  | 'chat.completion-option'
  | 'chat.agent-option'
  | 'chat.model-option'
  | 'chat.model-login-option'
  | 'chat.agents-option'
  | 'chat.agents-empty'
  | 'chat.agents-more';

/** The IDs of the list's elements (docs/ui-elements.md); the option's has the state `active`. */
export interface ListboxIds {
  list: ElementId;
  option: ListboxOptionId;
  group?: ElementId;
  groupLabel?: ElementId;
  groupOptions?: ElementId;
}

interface ListboxProps<T> {
  ids: ListboxIds;
  /** The DOM `id` of the list, for `aria-controls`. */
  id: string;
  /** The accessible name of the list. */
  label: string;
  /** The style sheet's classes of the list and of an option. */
  listClass: string;
  optionClass: string;
  groups: readonly ListboxGroup<T>[];
  /** The index of the active option, counted over all groups. */
  active: number;
  /** The DOM `id` of an option, for `aria-activedescendant`. */
  optionId: (option: T) => string;
  keyOf: (option: T) => string;
  /** The element ID of an option where it is not `ids.option` (the model list's logins, issue 204). */
  optionElement?: (option: T) => ListboxOptionId;
  /** The DOM `id` of what describes an option (an element it renders), if anything does. */
  optionDescribedBy?: (option: T) => string | undefined;
  /** An option that is no choice ("No subagents are working"): `aria-disabled`, and a click on it does nothing. */
  optionDisabled?: (option: T) => boolean;
  /** `aria-selected`: the current mode of a picker, the active entry of a popup. */
  selected: (option: T, index: number) => boolean;
  /** What an option shows. */
  render: (option: T, index: number) => ComponentChildren;
  /**
   * The pointer moved over an option: it becomes active. Only a real move counts: a list that
   * opens or scrolls under a resting pointer leaves the active option where it is.
   */
  onHover: (index: number) => void;
  /** An option was clicked. */
  onChoose: (index: number) => void;
  /** The list takes the focus (a select-only picker): its ref and handlers. */
  focus?: {
    ref: Ref<HTMLUListElement>;
    onKeyDown: (event: TargetedKeyboardEvent<HTMLUListElement>) => void;
    onBlur: (event: TargetedFocusEvent<HTMLUListElement>) => void;
  };
  /** A press on an option leaves the focus where it is (in the combobox that controls the list). */
  keepFocus?: boolean;
  /** A note after the last option, not an option itself (the agent picker's "N more not shown"); the list is `aria-describedby` it. */
  footer?: { id: ElementId; children: ComponentChildren };
}

/** The ID of the option at `index`, or undefined for an empty list. */
export function activeOptionId<T>(
  groups: readonly ListboxGroup<T>[],
  index: number,
  optionId: (option: T) => string,
): string | undefined {
  const option = groups.flatMap((group) => group.options)[index];
  return option === undefined ? undefined : optionId(option);
}

export function Listbox<T>(props: ListboxProps<T>) {
  const { ids, groups, active, optionId } = props;
  const own = useRef<HTMLUListElement | null>(null);
  const activeId = activeOptionId(groups, active, optionId);
  // The active option in view, scrolling the list only (`scrollIntoView` would move the page too).
  useLayoutEffect(() => {
    const list = own.current;
    if (!list || activeId === undefined || list.scrollHeight <= list.clientHeight) return;
    const option = [...list.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (each) => each.id === activeId,
    );
    if (!option) return;
    const frame = list.getBoundingClientRect();
    const box = option.getBoundingClientRect();
    const top = frame.top + list.clientTop;
    const bottom = top + list.clientHeight;
    if (box.top < top) list.scrollTop -= top - box.top;
    else if (box.bottom > bottom) list.scrollTop += box.bottom - bottom;
  }, [activeId]);
  let index = 0;
  const option = (each: T) => {
    const at = index++;
    return (
      <li
        key={`o:${props.keyOf(each)}`}
        {...elementProps(
          props.optionElement?.(each) ?? ids.option,
          at === active ? 'active' : undefined,
        )}
        id={optionId(each)}
        class={props.optionClass}
        role="option"
        aria-selected={props.selected(each, at) ? 'true' : 'false'}
        aria-describedby={props.optionDescribedBy?.(each)}
        aria-disabled={props.optionDisabled?.(each) === true ? 'true' : undefined}
        onMouseMove={(event) => {
          // A move the browser makes up after a scroll or a layout change has no distance.
          if (event.movementX === 0 && event.movementY === 0) return;
          if (at !== active) props.onHover(at);
        }}
        onMouseDown={props.keepFocus ? (event) => event.preventDefault() : undefined}
        onClick={() => props.onChoose(at)}
      >
        {props.render(each, at)}
      </li>
    );
  };
  const setRef = (element: HTMLUListElement | null) => {
    own.current = element;
    const ref = props.focus?.ref;
    if (typeof ref === 'function') ref(element);
    else if (ref) ref.current = element;
  };
  return (
    <ul
      {...elementProps(ids.list)}
      ref={setRef}
      id={props.id}
      class={props.listClass}
      role="listbox"
      // 0, not -1: a list that scrolls (the agent list) must be reachable by keyboard (axe). It is
      // mounted only while open, and takes the focus then.
      tabIndex={props.focus ? 0 : undefined}
      aria-label={props.label}
      aria-activedescendant={props.focus ? activeId : undefined}
      // A note inside the list is no option and not read as one: the list describes itself with it.
      aria-describedby={props.footer !== undefined ? `${props.id}-note` : undefined}
      onKeyDown={props.focus?.onKeyDown}
      onBlur={props.focus?.onBlur}
    >
      {groups.map((group) => {
        if (group.label === undefined || !ids.group || !ids.groupLabel || !ids.groupOptions) {
          return <Fragment key={`g:${group.key}`}>{group.options.map(option)}</Fragment>;
        }
        const labelId = `${props.id}-group-${idPart(group.key)}`;
        return (
          <li
            key={`g:${group.key}`}
            {...elementProps(ids.group)}
            class="oc-listbox-group"
            role="group"
            aria-labelledby={labelId}
          >
            <span {...elementProps(ids.groupLabel)} id={labelId} class="oc-listbox-group-label">
              {group.label}
            </span>
            <ul {...elementProps(ids.groupOptions)} class="oc-listbox-group-options" role="none">
              {group.options.map(option)}
            </ul>
          </li>
        );
      })}
      {props.footer !== undefined && (
        <li
          {...elementProps(props.footer.id)}
          id={`${props.id}-note`}
          role="presentation"
          class="oc-listbox-note"
        >
          {props.footer.children}
        </li>
      )}
    </ul>
  );
}
