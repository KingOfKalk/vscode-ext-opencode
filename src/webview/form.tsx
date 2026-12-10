// A form card in the pending area (SPEC-PERM-05, SPEC-SUB-03): the questions of the `question`
// tool, or a form an MCP server asks for, with a control per field. A text is multi-line; a number
// is typed and checked; a boolean is a checkbox; a choice is a radio group (one answer) or a list
// of checkboxes (several), with an own answer where the form takes one; an `external` field is its
// description and a link. A field with `when` shows only while its conditions hold, as the user
// answers. Submit, the only primary button, sends the answers. "Dismiss..." opens a step of its own
// in the card in place of the buttons (issue 135): the fields stay, greyed and not editable, and the
// reason field takes the focus; without a reason the step's button stops the turn ("Dismiss and
// stop"), with one the agent gets the reason and goes on ("Dismiss"). Cancel or Escape closes the
// step, the answers kept, the focus back on "Dismiss..."; Escape elsewhere in the card never
// dismisses. Enter submits from a single-line field (a number, an own answer); in a text and in the
// reason it is a new line. The answers and the reason stay until the card goes, also while the chat
// editor is hidden (the draft, `onDraft`). The answers are checked
// here before they go, by the host again (chat/checks.ts), and by OpenCode, whose refusal of a
// field shows at the field. The buttons run the `opencode.pending.*` commands through the host
// (FR-UI-01); an answer is never logged (SPEC-PLAT-04).
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  MAX_ANSWER_LENGTH,
  MAX_FEEDBACK_LENGTH,
  type ViewFormField,
  type ViewFormOption,
  type ViewPending,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { Codicon } from './codicon';
import { elementProps } from './elements';
import {
  buildAnswer,
  type FieldState,
  draftStates,
  initialState,
  type FormDraft,
  savedField,
  OWN,
  singleChoice,
  visibleFields,
} from './formModel';
import { heldKeys } from './held-keys';
import {
  OPENS_STEP_ATTRIBUTE,
  REQUEST_ATTRIBUTE,
  Requester,
  requesterText,
  STEP_ATTRIBUTE,
  useSettling,
} from './permission';
import { format, type FormError, type WebviewApi } from './state';

interface FormCardProps {
  item: ViewPending;
  strings: ChatStrings;
  sessionID: string;
  connected: boolean;
  api: WebviewApi;
  language: string;
  /** OpenCode's refusal of a field of this card, if any. */
  refusal?: FormError;
  /** What the user did on this card before the chat editor was hidden, if anything. */
  draft?: FormDraft;
  /** Called with what the user did, after each change. */
  onDraft?: (formID: string, draft: FormDraft) => void;
  focusLost: (requestID: string) => void;
  showError: (text: string) => void;
}

/** "Question waiting: Pick?", ", from subagent explore": the name of a card and its announcement. */
export function formName(item: ViewPending, strings: ChatStrings): string {
  const name = format(strings.pendingQuestion, item.text);
  return item.subagent === undefined ? name : `${name}, ${requesterText(item, strings.permission)}`;
}

interface FieldProps {
  field: ViewFormField;
  state: FieldState;
  /** The `id` prefix of its elements: the card's and the field's place, never its key. */
  prefix: string;
  error?: string;
  strings: ChatStrings;
  inert: boolean;
  /** The dismiss step is open (issue 135): a link of the field does not open either. */
  disabled?: boolean;
  change: (state: FieldState) => void;
  submit: () => void;
}

/** Enter in a single-line field submits; Shift+Enter and a composition do nothing. */
const enterSubmits = (submit: () => void) => (event: KeyboardEvent) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  submit();
};

/** `aria-describedby` of a control: its description and its error, those it has. */
const describedBy = (prefix: string, field: ViewFormField, error: string | undefined) =>
  [field.description ? `${prefix}-description` : '', error !== undefined ? `${prefix}-error` : '']
    .filter((id) => id !== '')
    .join(' ') || undefined;

/** The name of a field: its title, or its key if it has none. */
const fieldName = (field: ViewFormField) =>
  field.title === undefined || field.title === '' ? field.key : field.title;

function Label({
  field,
  prefix,
  strings,
  legend,
}: {
  field: ViewFormField;
  prefix: string;
  strings: ChatStrings;
  legend?: boolean;
}) {
  const required = field.type !== 'external' && field.required === true;
  const content = (
    <>
      {fieldName(field)}
      {required && ' '}
      {required && (
        <span {...elementProps('chat.form-required')} class="oc-form-required">
          {strings.form.required}
        </span>
      )}
    </>
  );
  return legend ? (
    <legend {...elementProps('chat.form-label')} class="oc-form-label" id={`${prefix}-label`}>
      {content}
    </legend>
  ) : (
    <label
      {...elementProps('chat.form-label')}
      class="oc-form-label"
      id={`${prefix}-label`}
      for={`${prefix}-input`}
    >
      {content}
    </label>
  );
}

function Description({ field, prefix }: { field: ViewFormField; prefix: string }) {
  if (!field.description) return null;
  return (
    <p
      {...elementProps('chat.form-description')}
      class="oc-form-description"
      id={`${prefix}-description`}
    >
      {field.description}
    </p>
  );
}

function FieldError({ prefix, error }: { prefix: string; error: string | undefined }) {
  if (error === undefined) return null;
  return (
    <p {...elementProps('chat.form-field-error')} class="oc-form-problem" id={`${prefix}-error`}>
      {error}
    </p>
  );
}

/** An option of a choice: its radio or checkbox, its label and its description. */
function Option({
  option,
  name,
  type,
  checked,
  invalid,
  described,
  inert,
  onChange,
}: {
  option: ViewFormOption;
  name: string;
  type: 'radio' | 'checkbox';
  checked: boolean;
  invalid: boolean;
  /** `aria-describedby` of the field (its description and error), for a checkbox. */
  described?: string;
  inert: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label {...elementProps('chat.form-option')} class="oc-form-option">
      <input
        {...elementProps('chat.form-option-input')}
        class="oc-form-check"
        type={type}
        name={name}
        checked={checked}
        aria-invalid={type === 'checkbox' && invalid ? 'true' : undefined}
        aria-describedby={type === 'checkbox' ? described : undefined}
        aria-disabled={inert ? 'true' : undefined}
        onClick={(event) => {
          // Not connected or sending: the choice stays as it is, the focus stays on it.
          if (inert) event.preventDefault();
        }}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span {...elementProps('chat.form-option-text')} class="oc-form-option-text">
        <span {...elementProps('chat.form-option-label')}>{option.label}</span>
        {option.description && (
          <span {...elementProps('chat.form-option-description')} class="oc-form-description">
            {option.description}
          </span>
        )}
      </span>
    </label>
  );
}

/** A choice: a radio group (one answer) or checkboxes (several), and an own answer if it takes one. */
function Choices({ field, state, prefix, error, strings, inert, change, submit }: FieldProps) {
  if (field.type !== 'string' && field.type !== 'multiselect') return null;
  const single = singleChoice(field);
  const invalid = error !== undefined;
  const options = field.options ?? [];
  const name = `${prefix}-choice`;
  const ownSingle = single && field.custom === true;
  const described = describedBy(prefix, field, error);
  const more =
    field.moreOptions !== undefined && field.moreOptions > 0
      ? format(strings.permission.more, String(field.moreOptions))
      : undefined;
  return (
    <fieldset
      {...elementProps('chat.form-choices')}
      class="oc-form-choices"
      role={single ? 'radiogroup' : undefined}
      aria-invalid={single && invalid ? 'true' : undefined}
      aria-required={single && field.required === true ? 'true' : undefined}
      aria-describedby={described}
    >
      <Label field={field} prefix={prefix} strings={strings} legend />
      <Description field={field} prefix={prefix} />
      {options.map((option, index) => (
        <Option
          key={index}
          option={option}
          name={name}
          type={single ? 'radio' : 'checkbox'}
          checked={single ? state.choice === option.value : state.chosen.includes(option.value)}
          described={described}
          invalid={invalid}
          inert={inert}
          onChange={(checked) => {
            if (single) change({ ...state, choice: option.value });
            else {
              const chosen = state.chosen.filter((value) => value !== option.value);
              change({ ...state, chosen: checked ? [...chosen, option.value] : chosen });
            }
          }}
        />
      ))}
      {more !== undefined && (
        <p {...elementProps('chat.form-more')} class="oc-card-label">
          {more}
        </p>
      )}
      {ownSingle && (
        <Option
          option={{ value: '', label: strings.form.ownAnswer }}
          name={name}
          type="radio"
          checked={state.choice === OWN}
          invalid={invalid}
          inert={inert}
          onChange={() => change({ ...state, choice: OWN })}
        />
      )}
      {field.custom && (
        <input
          {...elementProps('chat.form-own-text')}
          class="oc-form-input"
          type="text"
          aria-label={strings.form.ownAnswer}
          placeholder={strings.form.ownAnswer}
          maxLength={MAX_ANSWER_LENGTH}
          value={state.text}
          aria-invalid={!single && invalid ? 'true' : undefined}
          aria-describedby={described}
          readOnly={inert}
          onInput={(event) => {
            const text = event.currentTarget.value;
            // Typing an own answer of a single choice chooses it.
            change({ ...state, text, ...(ownSingle && text !== '' ? { choice: OWN } : {}) });
          }}
          onKeyDown={enterSubmits(submit)}
        />
      )}
    </fieldset>
  );
}

/** One field of the form, by its type. */
function Field(props: FieldProps) {
  const { field, state, prefix, error, strings, change, submit } = props;
  const invalid = error !== undefined;
  const input = `${prefix}-input`;
  const common = {
    id: input,
    'aria-invalid': invalid ? ('true' as const) : undefined,
    'aria-describedby': describedBy(prefix, field, error),
  };
  const required = field.type !== 'external' && field.required === true;
  let body: ComponentChildren;
  switch (field.type) {
    case 'external':
      body = (
        <div {...elementProps('chat.form-external')} class="oc-form-external">
          <p {...elementProps('chat.form-label')} class="oc-form-label">
            {fieldName(field)}
          </p>
          <Description field={field} prefix={prefix} />
          <p {...elementProps('chat.form-external-note')} class="oc-note">
            {strings.form.external}
          </p>
          {field.url !== undefined && (
            // While the dismiss step is open the link is text: the fieldset disables controls, not
            // links, and nothing of the greyed card may act (issue 135).
            <a
              {...elementProps('chat.form-link')}
              class="oc-form-link"
              href={props.disabled === true ? undefined : field.url}
            >
              {field.url}
            </a>
          )}
        </div>
      );
      break;
    case 'boolean':
      body = (
        <>
          <div {...elementProps('chat.form-option')} class="oc-form-option">
            <input
              {...elementProps('chat.form-checkbox')}
              class="oc-form-check"
              {...common}
              type="checkbox"
              checked={state.checked}
              aria-disabled={props.inert ? 'true' : undefined}
              onClick={(event) => {
                if (props.inert) event.preventDefault();
              }}
              onChange={(event) => change({ ...state, checked: event.currentTarget.checked })}
            />
            <Label field={field} prefix={prefix} strings={strings} legend={false} />
          </div>
          <Description field={field} prefix={prefix} />
        </>
      );
      break;
    case 'number':
    case 'integer':
      body = (
        <>
          <Label field={field} prefix={prefix} strings={strings} />
          <Description field={field} prefix={prefix} />
          <input
            {...elementProps('chat.form-number')}
            {...common}
            class="oc-form-input"
            type="text"
            inputMode={field.type === 'integer' ? 'numeric' : 'decimal'}
            aria-required={required ? 'true' : undefined}
            value={state.text}
            readOnly={props.inert}
            onInput={(event) => change({ ...state, text: event.currentTarget.value })}
            onKeyDown={enterSubmits(submit)}
          />
        </>
      );
      break;
    case 'string':
    case 'multiselect':
      if (field.type === 'multiselect' || (field.options?.length ?? 0) > 0) {
        body = <Choices {...props} />;
        break;
      }
      body = (
        <>
          <Label field={field} prefix={prefix} strings={strings} />
          <Description field={field} prefix={prefix} />
          <textarea
            {...elementProps('chat.form-text')}
            {...common}
            class="oc-form-input oc-form-textarea"
            rows={2}
            placeholder={field.placeholder}
            aria-required={required ? 'true' : undefined}
            maxLength={MAX_ANSWER_LENGTH}
            value={state.text}
            readOnly={props.inert}
            onInput={(event) => change({ ...state, text: event.currentTarget.value })}
          />
        </>
      );
      break;
  }
  return (
    <div
      {...elementProps('chat.form-field', invalid ? 'invalid' : undefined)}
      class="oc-form-field"
      data-field={prefix}
    >
      {body}
      <FieldError prefix={prefix} error={error} />
    </div>
  );
}

export function FormCard({
  item,
  strings,
  sessionID,
  connected,
  api,
  language,
  refusal,
  draft,
  onDraft,
  focusLost,
  showError,
}: FormCardProps) {
  const texts = strings.form;
  const fields = item.fields ?? [];
  const [states, setStates] = useState(() => draftStates(fields, draft));
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [reason, setReason] = useState(() => draft?.reason ?? '');
  /** The dismiss step is open in place of the buttons (issue 135). */
  const [dismissing, setDismissing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const stepRef = useRef<HTMLDivElement>(null);
  /** The step closed with the focus in it: "Dismiss..." takes it back. */
  const returnFocus = useRef(false);
  // What the user changed is kept with the draft of the input box (not what the card starts with).
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current || onDraft === undefined) return;
    onDraft(item.id, {
      fields: Object.fromEntries([...states].map(([key, state]) => [key, savedField(state)])),
      reason,
    });
  }, [states, reason]);
  /** After a Submit with errors, or OpenCode's refusal: the first invalid field takes the focus. */
  const [focusInvalid, setFocusInvalid] = useState(0);
  const card = useRef<HTMLElement>(null);
  const sending = item.sending === true;
  const inert = sending || !connected;
  const withReason = reason.trim() !== '';
  // The step's button waits a moment after the step opened: a double click on "Dismiss..." or a
  // held keybinding does not dismiss at once (issue 135).
  const settling = useSettling(dismissing, '');
  // The form IDs are OpenCode's (letters, digits, `_`): safe in an `id`.
  const base = `oc-form-${item.id}`;
  const hintID = `${base}-hint`;
  const headingID = `${base}-dismiss-heading`;
  const reasonID = `${base}-reason`;
  const shown = visibleFields(fields, states, language);

  // The step takes the focus in its reason field; when it closes with the focus in it (Cancel,
  // Escape), "Dismiss..." gets it back.
  useEffect(() => {
    if (dismissing) reasonField.current?.focus();
    else if (returnFocus.current) opener.current?.focus();
    returnFocus.current = false;
  }, [dismissing]);
  const openStep = () => {
    if (inert) return;
    heldKeys.arm();
    setDismissing(true);
  };
  const closeStep = () => {
    if (stepRef.current?.contains(document.activeElement)) returnFocus.current = true;
    setDismissing(false);
  };

  // The focus was in the card when it went (answered here or elsewhere): what comes next takes it.
  useLayoutEffect(() => {
    const element = card.current;
    return () => {
      if (element !== null && element.contains(document.activeElement)) focusLost(item.id);
    };
  }, [focusLost]);
  // OpenCode refused a field: its error shows there, and it takes the focus.
  useEffect(() => {
    if (refusal === undefined || refusal.form !== item.id) return;
    // Only a field the card shows: one that is hidden or hidden by a condition cannot show it.
    const field = shown.has(refusal.field ?? '')
      ? fields.find((candidate) => candidate.key === refusal.field)
      : undefined;
    if (!field) {
      showError(refusal.text);
      return;
    }
    setErrors(new Map([[field.key, refusal.text]]));
    setFocusInvalid((count) => count + 1);
  }, [refusal]);
  useEffect(() => {
    if (focusInvalid === 0) return;
    const first = card.current?.querySelector<HTMLElement>(
      'input[aria-invalid="true"], textarea[aria-invalid="true"], [aria-invalid="true"] input',
    );
    first?.focus();
  }, [focusInvalid]);

  const change = (key: string) => (state: FieldState) => {
    touched.current = true;
    setStates((before) => new Map(before).set(key, state));
    if (errors.has(key)) {
      setErrors((before) => {
        const after = new Map(before);
        after.delete(key);
        return after;
      });
    }
  };
  const submit = () => {
    if (inert || dismissing) return;
    const built = buildAnswer(fields, states, texts, language);
    if (built.errors.size > 0) {
      setErrors(built.errors);
      setFocusInvalid((count) => count + 1);
      return;
    }
    if (built.tooLong) {
      showError(format(texts.tooLong, MAX_ANSWER_LENGTH.toLocaleString(language)));
      return;
    }
    setErrors(new Map());
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS.submitForm.command,
      sessionID,
      form: item.id,
      answer: built.answer,
    });
  };
  const dismiss = () => {
    if (inert || !dismissing || settling) return;
    api.postMessage({
      type: 'command',
      command: WEBVIEW_ACTIONS.dismissForm.command,
      sessionID,
      form: item.id,
      ...(withReason ? { reason } : {}),
    });
  };
  const button = {
    type: 'button' as const,
    'aria-disabled': inert ? ('true' as const) : undefined,
  };
  const title = item.questions ? texts.questions : item.text;
  const more =
    item.moreFields !== undefined && item.moreFields > 0
      ? format(strings.permission.more, String(item.moreFields))
      : undefined;

  const subagent = item.subagent !== undefined;
  const hint = withReason
    ? subagent
      ? texts.dismissHintGoOnSubagent
      : texts.dismissHintGoOn
    : subagent
      ? texts.dismissHintStopSubagent
      : texts.dismissHintStop;

  return (
    <section
      {...elementProps(
        'chat.form-card',
        sending ? 'sending' : dismissing ? 'dismissing' : undefined,
      )}
      ref={card}
      class="oc-card oc-form-card"
      role="group"
      tabIndex={-1}
      aria-label={formName(item, strings)}
      aria-busy={sending ? 'true' : undefined}
      {...{ [REQUEST_ATTRIBUTE]: item.id }}
      onKeyDown={(event) => {
        // Escape anywhere in the card cancels the step; it never dismisses.
        if (!dismissing || event.key !== 'Escape' || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        closeStep();
      }}
    >
      <p {...elementProps('chat.form-heading')} class="oc-card-heading">
        <Codicon id="chat.form-icon" name="comment-discussion" />
        <span {...elementProps('chat.form-title')} class="oc-card-action oc-form-title">
          {title}
        </span>
        {item.subagent !== undefined && (
          <span {...elementProps('chat.form-subagent')} class="oc-card-meta">
            <Requester
              id="chat.form-subagent-link"
              item={item}
              strings={strings}
              sessionID={sessionID}
              api={api}
            />
          </span>
        )}
      </p>
      {/* In the dismiss step the fields stay, greyed and not editable (`disabled`, issue 135). */}
      <fieldset {...elementProps('chat.form-fields')} class="oc-form-fields" disabled={dismissing}>
        {fields.map((field, index) =>
          shown.has(field.key) ? (
            <Field
              key={field.key}
              field={field}
              state={states.get(field.key) ?? initialState(field)}
              prefix={`${base}-${String(index)}`}
              error={errors.get(field.key)}
              strings={strings}
              inert={sending}
              disabled={dismissing}
              change={change(field.key)}
              submit={submit}
            />
          ) : null,
        )}
        {more !== undefined && (
          <p {...elementProps('chat.form-more')} class="oc-card-label">
            {more}
          </p>
        )}
      </fieldset>
      {dismissing ? (
        <div
          {...elementProps('chat.form-dismiss-step')}
          ref={stepRef}
          class="oc-card-step oc-card-step-deny"
          role="group"
          aria-labelledby={headingID}
          {...{ [STEP_ATTRIBUTE]: 'dismiss' }}
        >
          <p
            {...elementProps('chat.form-dismiss-heading')}
            class="oc-card-step-heading"
            id={headingID}
          >
            {item.questions ? texts.dismissHeading : texts.dismissHeadingForm}
          </p>
          <label {...elementProps('chat.form-reason-label')} class="oc-form-label" for={reasonID}>
            {texts.reason}
          </label>
          <textarea
            {...elementProps('chat.form-reason')}
            ref={reasonField}
            class="oc-form-input oc-form-textarea"
            id={reasonID}
            rows={2}
            aria-describedby={hintID}
            maxLength={MAX_FEEDBACK_LENGTH}
            value={reason}
            readOnly={sending}
            onInput={(event) => {
              touched.current = true;
              setReason(event.currentTarget.value);
            }}
          />
          <p {...elementProps('chat.form-dismiss-hint')} class="oc-note" id={hintID}>
            {hint}
          </p>
          <div {...elementProps('chat.form-dismiss-actions')} class="oc-card-actions">
            <button
              {...elementProps('chat.form-dismiss-send', settling ? 'settling' : undefined)}
              {...button}
              aria-disabled={inert || settling ? 'true' : undefined}
              class="oc-button"
              aria-describedby={hintID}
              data-answer="dismissForm"
              onClick={dismiss}
            >
              {withReason ? texts.dismiss : texts.dismissAndStop}
            </button>
            <button
              {...elementProps('chat.form-dismiss-cancel')}
              type="button"
              class="oc-button oc-secondary-button"
              onClick={closeStep}
            >
              {strings.permission.cancel}
            </button>
          </div>
        </div>
      ) : (
        <div {...elementProps('chat.form-actions')} class="oc-card-actions">
          <button
            {...elementProps('chat.form-submit')}
            {...button}
            class="oc-button"
            data-answer="submitForm"
            onClick={submit}
          >
            {texts.submit}
          </button>
          <button
            {...elementProps('chat.form-dismiss')}
            {...button}
            ref={opener}
            class="oc-button oc-secondary-button oc-card-last"
            data-answer="dismissForm"
            {...{ [OPENS_STEP_ATTRIBUTE]: '' }}
            onClick={openStep}
          >
            {texts.dismissOpen}
          </button>
        </div>
      )}
      {/* No live region: `aria-busy` says it, and the polite announcer says how it ended. */}
      {sending && (
        <p {...elementProps('chat.form-sending')} class="oc-note">
          {strings.permission.sending}
        </p>
      )}
    </section>
  );
}
