// The form broker (SPEC-PERM-05, -08, SPEC-SUB-03): sends the user's answer to a form (the
// questions of the `question` tool, or a form of another source) or dismisses it, and tells the
// forms this window settled from those settled elsewhere, so that the `question` call keeps a note
// in the history ("Answered in another client", "Withdrawn").
//
// The webview is untrusted (overview §3.4): the broker answers only a form the store has as pending
// in the session tree of the chat editor that asks, on the route of the session that asked (a
// subagent's own route, SPEC-SUB-03), with an answer whose keys are the form's fields and whose
// values have their fields' types (chat/forms.ts). OpenCode checks the values again: a 400
// `FormInvalidAnswerError` names the field, which the card shows. A form OpenCode no longer has
// (409 `FormAlreadySettledError`, 404 `FormNotFoundError`) was answered elsewhere: the card goes,
// with the note, and no error.
//
// Answers and reasons are user content (SPEC-PLAT-04): log lines name the form ID, whether a
// reason was given, and OpenCode's error type; never an answer, a reason or OpenCode's message,
// which may repeat a value.
// No VS Code API here: the unit tests drive it with a real store and a fake client.
import type { ApiClient } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { answerProblem } from '../chat/forms';
import {
  type FormValue,
  MAX_ANSWER_LENGTH,
  MAX_FEEDBACK_LENGTH,
  MAX_FORM_FIELDS,
} from '../chat/protocol';
import type { Translate } from '../instance/messages';
import type { FormRequest, FormSettlement, PermissionNote, SettledForm } from '../store/model';
import type { Asker, StoreChange } from '../store/store';

/** How many settled forms the broker remembers it answered. */
const REMEMBERED = 1000;

/**
 * The messages of a 400 `FormInvalidAnswerError` of 2.4.1–2.4.3: a type and a field key, no value
 * ("Expected string array for form field: q1", "Unknown form field: other").
 */
const SAFE_INVALID = /^(?:Expected [A-Za-z ]+ for form field|Unknown form field): [\w.-]{1,256}$/;
/** An error type OpenCode names (`_tag`): a name, nothing of the request. */
const SAFE_TYPE = /^[A-Za-z][\w.]{0,63}$/;

/** How an answer or a dismiss went; `field`: the field OpenCode named as invalid. */
export type FormOutcome = { ok: true } | { ok: false; error: string; field?: string };

/** What the broker needs of the session store (`SessionStore` has all of it). */
export interface FormBrokerStore {
  form(id: string): FormRequest | undefined;
  descendants(id: string): { id: string }[];
  onDidChange(listener: (change: StoreChange) => void): { dispose(): void };
  permissionNote(messageID: string, toolID: string): PermissionNote | undefined;
  setPermissionNote(asker: Asker, note: PermissionNote): void;
  withdrawForms(ids: readonly string[]): void;
}

export interface FormBrokerDeps {
  store: FormBrokerStore;
  /** The client of the running instance, if it is connected. */
  client(): Pick<ApiClient, 'replyForm' | 'cancelForm'> | undefined;
  log: { debug(message: string): void; warn(message: string): void };
  t: Translate;
}

/** The length of the texts of an answer, all together (UTF-16 units). */
export function answerLength(answer: Record<string, FormValue>): number {
  let length = 0;
  for (const value of Object.values(answer)) {
    if (typeof value === 'string') length += value.length;
    else if (Array.isArray(value)) for (const item of value) length += item.length;
  }
  return length;
}

/**
 * The field a 400 `FormInvalidAnswerError` names: "Expected string for form field: q0", "Unknown
 * form field: other" (2.4.1–2.4.3); undefined if it names none of the form's fields.
 */
export function invalidField(message: string, form: FormRequest): string | undefined {
  const key = /form field: (.+)$/.exec(message)?.[1];
  if (key === undefined) return undefined;
  return form.fields.some(
    (field) =>
      typeof field === 'object' && field !== null && (field as { key?: unknown }).key === key,
  )
    ? key
    : undefined;
}

export class FormBroker {
  /** Answers and dismisses on their way, by form. */
  private readonly inFlight = new Map<string, Exclude<FormSettlement, 'withdrawn'>>();
  /** How a form this window answered is expected to settle (from the 204 until the event). */
  private readonly expected = new Map<string, FormSettlement>();
  /** Forms this window answered whose event has not come yet: their cards wait. */
  private readonly waiting = new Set<string>();
  /** Settlements that came while the answer to the form was on its way: judged when it ends. */
  private readonly early = new Map<string, SettledForm>();
  private readonly listeners = new Set<(formID: string) => void>();
  private readonly subscription: { dispose(): void };

  constructor(private readonly deps: FormBrokerDeps) {
    this.subscription = deps.store.onDidChange((change) => {
      for (const settled of change.settledForms) this.settled(settled);
    });
  }

  dispose(): void {
    this.subscription.dispose();
    this.listeners.clear();
  }

  /**
   * The pending form `formID` if it belongs to the session tree of `rootID` (the session of a chat
   * editor and its subagents, SPEC-SUB-03); undefined for any other ID.
   */
  pendingIn(rootID: string, formID: string): FormRequest | undefined {
    const form = this.deps.store.form(formID);
    if (!form) return undefined;
    if (form.sessionID === rootID) return form;
    return this.deps.store.descendants(rootID).some((d) => d.id === form.sessionID)
      ? form
      : undefined;
  }

  /** An answer or dismiss of the form is on its way, or went and its event has not come yet. */
  replying(formID: string): boolean {
    return this.inFlight.has(formID) || this.waiting.has(formID);
  }

  /** Called when {@link replying} of a form changed. */
  onDidChangeReplying(listener: (formID: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Submit (SPEC-PERM-05): replies `answer` to a pending form of the chat editor of `rootID`. A form
   * that is not pending there is ignored (it went meanwhile, or the ID is not one of the tree).
   */
  async submit(
    rootID: string,
    formID: string,
    answer: Record<string, FormValue>,
  ): Promise<FormOutcome> {
    const { t } = this.deps;
    const form = this.pendingIn(rootID, formID);
    if (!form) {
      this.deps.log.debug('Ignored an answer to a form that is not pending in this chat editor');
      return { ok: true };
    }
    if (this.replying(form.id)) return { ok: true };
    if (Object.keys(answer).length > MAX_FORM_FIELDS || answerProblem(form, answer) !== undefined) {
      return {
        ok: false,
        error: t('The answers do not fit this form. Check them and submit again.'),
      };
    }
    if (answerLength(answer) > MAX_ANSWER_LENGTH) {
      return {
        ok: false,
        error: t('The answers are too long: {0} characters at most.', MAX_ANSWER_LENGTH),
      };
    }
    return this.send(form, 'replied', (client) =>
      client.replyForm(form.sessionID, form.id, answer),
    );
  }

  /**
   * Dismiss (SPEC-PERM-05, decision 19): without a reason OpenCode declines the call and the turn
   * ends ("Dismiss and stop"); with one the model gets it and goes on.
   */
  async dismiss(rootID: string, formID: string, reason?: string): Promise<FormOutcome> {
    const { t } = this.deps;
    const form = this.pendingIn(rootID, formID);
    if (!form) {
      this.deps.log.debug('Ignored a dismiss of a form that is not pending in this chat editor');
      return { ok: true };
    }
    if (this.replying(form.id)) return { ok: true };
    const message = reason?.trim() ?? '';
    if (message.length > MAX_FEEDBACK_LENGTH) {
      return {
        ok: false,
        error: t('The reason is too long: {0} characters at most.', MAX_FEEDBACK_LENGTH),
      };
    }
    return this.send(
      form,
      'cancelled',
      (client) => client.cancelForm(form.sessionID, form.id, message === '' ? undefined : message),
      message !== '',
    );
  }

  private async send(
    form: FormRequest,
    how: Exclude<FormSettlement, 'withdrawn'>,
    call: (client: Pick<ApiClient, 'replyForm' | 'cancelForm'>) => Promise<void>,
    reason = false,
  ): Promise<FormOutcome> {
    const { t, store, log } = this.deps;
    const client = this.deps.client();
    if (!client) {
      return {
        ok: false,
        error: t('Not connected to OpenCode. Answer again once it is connected.'),
      };
    }
    const what =
      how === 'replied'
        ? 'Answered'
        : reason
          ? 'Dismissed (with a reason)'
          : 'Dismissed (without a reason)';
    this.inFlight.set(form.id, how);
    this.changed(form.id);
    try {
      await call(client);
      log.debug(`${what} form ${form.id}`);
      this.remember(form.id, how);
      this.inFlight.delete(form.id);
      // The card waits for the event (or the settlement that came meanwhile).
      if (store.form(form.id)) this.waiting.add(form.id);
      this.judgeEarly(form.id);
      return { ok: true };
    } catch (error) {
      this.inFlight.delete(form.id);
      const type = error instanceof OpenCodeError ? error.type : 'Error';
      if (
        error instanceof OpenCodeError &&
        ((error.status === 409 && type === 'FormAlreadySettledError') ||
          (error.status === 404 && type === 'FormNotFoundError'))
      ) {
        log.debug(`Form ${form.id} was settled elsewhere`);
        const early = this.early.get(form.id);
        this.early.delete(form.id);
        if (early) this.settled(early);
        else if (store.form(form.id)) {
          // Its event may never come (it was missed): the card goes now, noted as answered
          // elsewhere.
          this.note(form, 'answered-elsewhere');
          store.withdrawForms([form.id]);
        }
        return { ok: true };
      }
      this.judgeEarly(form.id);
      log.warn(
        `${how === 'replied' ? 'Answering' : 'Dismissing'} a form failed: ${SAFE_TYPE.test(type) ? type : 'Error'}`,
      );
      const reported = error instanceof Error ? error.message : String(error);
      if (error instanceof OpenCodeError && error.status === 400) {
        // OpenCode's message is shown only where it names a field and a type, never a value: a
        // message of another shape (a decode error) may repeat the answer (SPEC-PLAT-04).
        const named = type === 'FormInvalidAnswerError' && SAFE_INVALID.test(reported);
        const outcome: FormOutcome = {
          ok: false,
          error: named
            ? t('OpenCode did not accept this answer: {0}', reported)
            : t('OpenCode did not accept this answer.'),
        };
        const field = type === 'FormInvalidAnswerError' ? invalidField(reported, form) : undefined;
        if (field !== undefined) outcome.field = field;
        return outcome;
      }
      // Never OpenCode's text: a failure may repeat the answer or the reason (SPEC-PLAT-04).
      const detail =
        error instanceof OpenCodeError
          ? `HTTP ${String(error.status)}${SAFE_TYPE.test(type) ? ` ${type}` : ''}`
          : t('OpenCode did not answer');
      return {
        ok: false,
        error:
          how === 'replied'
            ? t('The answers were not sent ({0}).', detail)
            : t('The question was not dismissed ({0}).', detail),
      };
    } finally {
      this.changed(form.id);
    }
  }

  private remember(formID: string, how: FormSettlement): void {
    this.expected.delete(formID);
    this.expected.set(formID, how);
    if (this.expected.size <= REMEMBERED) return;
    for (const oldest of this.expected.keys()) {
      if (this.replying(oldest)) continue;
      this.expected.delete(oldest);
      break;
    }
  }

  private changed(formID: string): void {
    for (const listener of [...this.listeners]) listener(formID);
  }

  /** A form stopped being pending: a note unless this window settled it. */
  private settled(settled: SettledForm): void {
    const { id } = settled.form;
    if (this.inFlight.has(id)) {
      this.early.set(id, settled);
      return;
    }
    const expected = this.expected.get(id);
    this.expected.delete(id);
    if (this.waiting.delete(id)) this.changed(id);
    // This window settled it: as expected, or withdrawn before its event came.
    if (expected !== undefined && (expected === settled.how || settled.how === 'withdrawn')) {
      return;
    }
    // A note this window already set (a 409) wins over the withdrawal that follows it.
    const { source } = settled.form;
    if (
      settled.how === 'withdrawn' &&
      source &&
      this.deps.store.permissionNote(source.messageID, source.toolID) !== undefined
    ) {
      return;
    }
    // Answered in another client; dismissed elsewhere (or by a Stop) or gone: withdrawn.
    this.note(settled.form, settled.how === 'replied' ? 'answered-elsewhere' : 'withdrawn');
  }

  /** The answer ended: a settlement that came meanwhile is judged now. */
  private judgeEarly(formID: string): void {
    const early = this.early.get(formID);
    if (!early) return;
    this.early.delete(formID);
    this.settled(early);
  }

  private note(form: FormRequest, note: PermissionNote): void {
    this.deps.store.setPermissionNote(form, note);
  }
}
