// A review card in the pending area (review mode "per change", SPEC-CHG-09, FR-CHG-21, FR-PERM-09;
// issue 358): one held edit request, never grouped (one decision per call, decision 2 of #18). The tool,
// its files with +N −M, each file's compact diff (the diff box, from the host's own request:
// `diffQuery` with `held`), Open diff per file (the proposed content against the workspace file,
// `opencode.review.openHeldDiff`), the hold note of a file with unsaved changes (FR-CHG-07) and the
// data-loss guard of a file that changed since the agent proposed the edit or cannot be checked,
// the path a moved file leaves, and a file that is not UTF-8. "Accept", the only primary button,
// replies `once`; where the card does not show the change in full (files after the first 50, a cut
// diff, a path no file names, a change that cannot be shown), or a file changed or cannot be
// checked, it asks in the card first, and the host refuses Accept without that confirmation (of
// exactly the files the card showed as changed or not to be checked). "Reject..." opens a step like
// Deny (issue 135): the feedback field takes the focus, its button replies `reject` with the feedback,
// or "The user rejected this change." without (the host sends it), so the agent goes on. Cancel
// and Escape send nothing; a step's button and Accept wait 0.75 s after what they answer changed;
// a held key never answers. Every text of the card is untrusted (paths, diffs, input): hidden
// characters show as escapes, never as markup. The buttons run the `opencode.pending.*` and
// `opencode.review.*` commands through the host (FR-UI-01).
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type ChatStrings,
  MAX_FEEDBACK_LENGTH,
  MAX_STEP,
  type ReviewCardStrings,
  type ViewPending,
  type ViewReviewFile,
  WEBVIEW_ACTIONS,
} from '../chat/protocol';
import { blockKey, domId } from './blocks';
import { splitPath } from './changes';
import { Codicon } from './codicon';
import { DiffPanel } from './diff';
import { elementProps } from './elements';
import { heldKeys } from './held-keys';
import * as fmt from './format';
import type { PartsContext } from './parts';
import {
  cardKey,
  focusCard,
  OPENS_STEP_ATTRIBUTE,
  REQUEST_ATTRIBUTE,
  Requester,
  REVIEW_ATTRIBUTE,
  STEP_ATTRIBUTE,
  useSettling,
  Visible,
  visibleText,
} from './permission';
import { format, type WebviewApi } from './state';
import { lineCounts } from './toolDiffs';

const ANSWER = 'data-answer';

/** A card of at most this many files shows their diffs open at first; the user's choice wins. */
export const REVIEW_OPEN_FILES = 3;

/** The step open in a review card: the reject step, or the confirmation of Accept. */
type ReviewStep = 'reject' | 'confirm';

/**
 * What a confirmation of Accept confirmed: the host gets the flag of what it did not show and the
 * files it showed as changed or not to be checked, by index.
 */
interface Confirmed {
  unshown: number;
  changed: number;
  unknown: number;
  missing: boolean;
  overwrite: readonly number[];
}

const confirmKey = (confirmed: Confirmed) =>
  [
    confirmed.unshown,
    confirmed.changed,
    confirmed.unknown,
    confirmed.missing,
    confirmed.overwrite.join(','),
  ].join('\n');

interface ReviewCardProps {
  item: ViewPending;
  strings: ChatStrings;
  texts: ReviewCardStrings;
  language: string;
  sessionID: string;
  connected: boolean;
  api: WebviewApi;
  /** The diff boxes and the disclosure of the file rows (`PartsContext` of the history). */
  context: PartsContext | undefined;
  /** The feedback the user typed on this card before the chat editor was hidden, if any. */
  draft?: string;
  onDraft?: (key: string, feedback: string) => void;
  focusLost: (requestID: string) => void;
  showError: (text: string) => void;
}

/** The key of the diff of file `index` of a held request (`diffKey` of the webview state). */
export const heldTurn = (requestID: string) => `held:${requestID}`;

/**
 * "Review needed: edit src/a.ts, from subagent general": the name of a review card and its
 * announcement (SPEC-PLAT-03). Hidden characters are escapes (`visibleText`), as on the card.
 */
export function reviewName(item: ViewPending, strings: ChatStrings): string {
  const texts = strings.reviewCard;
  const what = item.text;
  const base = texts ? format(texts.name, what) : what;
  const from =
    item.subagent === undefined ? '' : format(strings.permission.fromSubagent, item.subagent);
  return visibleText([base, from].filter((part) => part !== '').join(', '));
}

function FileRow({
  file,
  index,
  item,
  texts,
  strings,
  language,
  sessionID,
  api,
  context,
  greyed,
  several,
}: {
  file: ViewReviewFile;
  index: number;
  item: ViewPending;
  texts: ReviewCardStrings;
  strings: ChatStrings;
  language: string;
  sessionID: string;
  api: WebviewApi;
  context: PartsContext | undefined;
  greyed: boolean;
  several: boolean;
}) {
  const changes = strings.changes;
  const block = blockKey(heldTurn(item.id), 'heldfile', String(index));
  const open = context?.expanded.get(block) ?? !several;
  const { folder, name } = splitPath(file.path);
  const counts = changes ? lineCounts(file.added, file.removed, changes, language) : undefined;
  const label = [visibleText(file.path), changes?.kinds[file.kind] ?? '', counts?.spoken ?? '']
    .filter((part) => part !== '')
    .join(', ');
  const canDiff = context?.askDiff !== undefined && file.cut !== true;
  const spoken = (
    <span {...elementProps('chat.review-file-spoken')} class="oc-visually-hidden">
      {label}
    </span>
  );
  const content = (
    <>
      <span
        {...elementProps('chat.review-path')}
        class="oc-change-path"
        dir="ltr"
        title={visibleText(file.path)}
        aria-hidden="true"
      >
        {folder !== '' && (
          <span {...elementProps('chat.review-folder')} class="oc-change-folder">
            <Visible text={folder} />
          </span>
        )}
        <span {...elementProps('chat.review-name')} class="oc-change-name">
          <Visible text={name} />
        </span>
      </span>
      {changes && counts && (
        <span {...elementProps('chat.review-counts')} class="oc-change-meta" aria-hidden="true">
          <span {...elementProps('chat.review-kind', file.kind)} class="oc-change-kind">
            {changes.kinds[file.kind]}
          </span>
          <span {...elementProps('chat.review-lines')} class="oc-change-lines">
            {counts.shown[0]} {counts.shown[1]}
          </span>
        </span>
      )}
    </>
  );
  return (
    <li
      {...elementProps('chat.review-file', file.kind)}
      class="oc-change oc-review-file"
      data-block={block}
    >
      <div {...elementProps('chat.review-file-line')} class="oc-change-line">
        {canDiff ? (
          <button
            {...elementProps('chat.review-file-toggle', open ? 'expanded' : undefined)}
            class="oc-disclosure oc-change-row"
            type="button"
            aria-expanded={open ? 'true' : 'false'}
            aria-controls={open ? domId(block) : undefined}
            data-block={block}
            onClick={() => context?.command(WEBVIEW_ACTIONS.toggleBlock, { block })}
          >
            <Codicon id="chat.disclosure-icon" name={open ? 'chevron-down' : 'chevron-right'} />
            {spoken}
            <span {...elementProps('chat.review-file-shown')} class="oc-change-shown">
              {content}
            </span>
          </button>
        ) : (
          // No diff box (cut): the same row, read as its text, with room where the chevron would be.
          <div {...elementProps('chat.review-file-row')} class="oc-change-row oc-change-static">
            {spoken}
            <span
              {...elementProps('chat.review-file-shown')}
              class="oc-change-shown"
              aria-hidden="true"
            >
              {content}
            </span>
          </div>
        )}
        <button
          {...elementProps('chat.review-open-diff')}
          class="oc-icon-button oc-change-open-diff"
          type="button"
          aria-label={format(texts.openDiffOf, visibleText(file.path))}
          title={texts.openDiff}
          aria-disabled={greyed ? 'true' : undefined}
          onClick={() => {
            if (greyed) return;
            api.postMessage({
              type: 'command',
              command: WEBVIEW_ACTIONS.openHeldDiff.command,
              sessionID,
              held: { request: item.id, index },
            });
          }}
        >
          <Codicon id="chat.review-open-diff-icon" name="diff-single" />
        </button>
      </div>
      {file.from !== undefined && (
        <p {...elementProps('chat.review-from')} class="oc-note" dir="ltr">
          <Visible text={format(texts.movedFrom, file.from)} />
        </p>
      )}
      {file.lossy === true && (
        <p {...elementProps('chat.review-lossy')} class="oc-card-warning">
          <Codicon id="chat.review-lossy-icon" name="warning" />
          <span {...elementProps('chat.review-lossy-text')} class="oc-card-warning-text">
            {texts.lossy}
          </span>
        </p>
      )}
      {file.cut === true && (
        <p {...elementProps('chat.review-cut')} class="oc-note">
          {texts.cut}
        </p>
      )}
      {file.unsaved === true && (
        <p {...elementProps('chat.review-unsaved')} class="oc-note">
          {texts.unsaved}
        </p>
      )}
      {file.changed === true && file.unsaved !== true && (
        <p {...elementProps('chat.review-changed')} class="oc-card-warning">
          <Codicon id="chat.review-changed-icon" name="warning" />
          <span {...elementProps('chat.review-changed-text')} class="oc-card-warning-text">
            {texts.changedFile}
          </span>
        </p>
      )}
      {file.unknown === true && file.unsaved !== true && (
        <p {...elementProps('chat.review-unknown-file')} class="oc-card-warning">
          <Codicon id="chat.review-unknown-file-icon" name="warning" />
          <span {...elementProps('chat.review-unknown-file-text')} class="oc-card-warning-text">
            {texts.unknownFile}
          </span>
        </p>
      )}
      {open && context && canDiff && (
        <div {...elementProps('chat.review-diff')} class="oc-review-diff">
          <DiffPanel
            turn={heldTurn(item.id)}
            path={String(index)}
            print={`${file.kind}:${String(file.added)}:${String(file.removed)}`}
            block={block}
            context={context}
            held={{ request: item.id, index }}
            shown={file.path}
          />
        </div>
      )}
    </li>
  );
}

export function ReviewCard({
  item,
  strings,
  texts,
  language,
  sessionID,
  connected,
  api,
  context,
  draft,
  onDraft,
  focusLost,
  showError,
}: ReviewCardProps) {
  const review = item.review ?? { tool: item.action ?? '', files: [] };
  const [feedback, setFeedback] = useState(() => draft ?? '');
  const [step, setStep] = useState<ReviewStep | undefined>(undefined);
  const card = useRef<HTMLElement>(null);
  const stepRef = useRef<HTMLDivElement>(null);
  const feedbackField = useRef<HTMLTextAreaElement>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const acceptOpener = useRef<HTMLButtonElement>(null);
  const rejectOpener = useRef<HTMLButtonElement>(null);
  const closed = useRef<ReviewStep | 'card' | undefined>(undefined);
  const sending = item.sending === true;
  const inert = sending || !connected;
  const checking = review.checking === true;
  const outside = item.step ?? [];
  const count = 1 + outside.length;
  const shown: Confirmed = {
    unshown: review.unshown ?? 0,
    changed: review.changed ?? 0,
    unknown: review.unknown ?? 0,
    missing: review.missing === true,
    overwrite: review.overwrite ?? [],
  };
  const needsConfirm =
    shown.unshown > 0 ||
    shown.changed > 0 ||
    shown.unknown > 0 ||
    shown.missing ||
    shown.overwrite.length > 0;
  const [confirm, setConfirm] = useState<Confirmed | undefined>();
  // Accept waits a moment after the card appeared or what it shows changed (issue 135).
  const filesKey = review.files
    .map((file) => `${file.path}:${String(file.added)}:${String(file.removed)}`)
    .join('\n');
  const acceptSettling = useSettling(
    true,
    `${filesKey}\n${confirmKey(shown)}\n${String(checking)}`,
  );
  const rejectSettling = useSettling(step === 'reject', outside.map((one) => one.id).join(' '));
  const confirmSettling = useSettling(
    step === 'confirm',
    confirm === undefined ? '' : confirmKey(confirm),
  );
  const enterDown = useRef(false);
  const withFeedback = feedback.trim() !== '';
  const headingID = `oc-review-heading-${item.id}`;
  const hintID = `oc-review-hint-${item.id}`;
  const feedbackID = `oc-review-feedback-${item.id}`;
  const confirmID = `oc-review-confirm-${item.id}`;
  const filesID = `oc-review-files-${item.id}`;

  useEffect(() => {
    if (step === 'reject') feedbackField.current?.focus();
    else if (step === 'confirm') confirmCancel.current?.focus();
    else if (closed.current === 'reject') rejectOpener.current?.focus();
    else if (closed.current === 'confirm') acceptOpener.current?.focus();
    else if (closed.current === 'card' && card.current) focusCard(card.current);
    closed.current = undefined;
  }, [step]);
  const closeStep = (by: 'user' | 'itself' = 'user') => {
    if (stepRef.current?.contains(document.activeElement)) {
      closed.current = by === 'itself' ? 'card' : step;
    }
    setStep(undefined);
  };
  useEffect(() => {
    if (step !== 'confirm') return;
    // What it confirms changed: it shows it, and its button waits again; nothing left to confirm
    // closes it.
    if (!needsConfirm) closeStep('itself');
    else if (confirm === undefined || confirmKey(confirm) !== confirmKey(shown)) setConfirm(shown);
  }, [confirmKey(shown), step]);
  const firstID = useRef(item.id);
  firstID.current = item.id;
  useLayoutEffect(() => {
    const element = card.current;
    return () => {
      if (element !== null && element.contains(document.activeElement)) {
        focusLost(firstID.current);
      }
    };
  }, [focusLost]);

  const post = (args: Record<string, unknown>, command: string) => {
    if (inert) return;
    api.postMessage({ type: 'command', command, sessionID, ...args });
  };
  // Accept waits while the card settles; where it asks first, its confirmation waits instead.
  const acceptWaits = acceptSettling && !needsConfirm;
  const acceptOrConfirm = () => {
    if (inert || checking) return;
    if (needsConfirm) {
      heldKeys.arm();
      setConfirm(shown);
      setStep('confirm');
    } else if (!acceptWaits) post({ request: item.id }, WEBVIEW_ACTIONS.acceptChange.command);
  };
  const confirmed = () => {
    if (inert || checking || confirmSettling || confirm === undefined || step !== 'confirm') return;
    post(
      {
        request: item.id,
        ...(confirm.unshown > 0 || confirm.missing ? { unlisted: true } : {}),
        ...(confirm.overwrite.length > 0 ? { overwrite: [...confirm.overwrite] } : {}),
      },
      WEBVIEW_ACTIONS.acceptChange.command,
    );
  };
  const openReject = () => {
    if (inert) return;
    if (count > MAX_STEP) {
      showError(strings.permission.stepTooLarge);
      return;
    }
    heldKeys.arm();
    setStep('reject');
  };
  const rejectNow = () => {
    if (inert || step !== 'reject' || rejectSettling) return;
    post(
      {
        request: item.id,
        ...(withFeedback ? { feedback } : {}),
        ...(count > 1 ? { step: [item.id, ...outside.map((other) => other.id)] } : {}),
      },
      WEBVIEW_ACTIONS.rejectChange.command,
    );
  };
  const escape = (event: KeyboardEvent) => {
    if (step === undefined || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeStep();
  };
  const button = (disabled: boolean) => ({
    class: 'oc-button',
    type: 'button' as const,
    'aria-disabled': disabled ? ('true' as const) : undefined,
  });
  const total = review.files.length + (review.moreFiles ?? 0);
  const confirmation = confirm ?? shown;
  const confirmText = [
    confirmation.missing ? texts.missing : '',
    confirmation.unshown > 0 && !confirmation.missing
      ? fmt.counted(texts.unshown, confirmation.unshown, language)
      : '',
    confirmation.changed > 0 ? fmt.counted(texts.changed, confirmation.changed, language) : '',
    confirmation.unknown > 0 ? fmt.counted(texts.unknown, confirmation.unknown, language) : '',
    texts.acceptAnyway,
  ]
    .filter((sentence) => sentence !== '')
    .join(' ');
  const several = review.files.length > REVIEW_OPEN_FILES;

  return (
    <section
      {...elementProps(
        'chat.review-card',
        sending
          ? 'sending'
          : step === 'reject'
            ? 'rejecting'
            : step === 'confirm'
              ? 'confirming'
              : checking
                ? 'checking'
                : undefined,
      )}
      ref={card}
      class="oc-card"
      role="group"
      tabIndex={-1}
      aria-label={reviewName(item, strings)}
      aria-busy={sending ? 'true' : undefined}
      {...{ [REQUEST_ATTRIBUTE]: item.id, [REVIEW_ATTRIBUTE]: '' }}
      onKeyDown={escape}
    >
      <p {...elementProps('chat.review-heading')} class="oc-card-heading">
        <Codicon id="chat.review-card-icon" name="diff" />
        <span {...elementProps('chat.review-tool')} class="oc-card-action">
          <Visible text={review.tool} />
        </span>
        <span {...elementProps('chat.review-title')} class="oc-card-meta">
          {texts.heading}
          {total > 0 && ` · ${fmt.counted(texts.fileCount, total, language)}`}
        </span>
        {item.subagent !== undefined && (
          <span {...elementProps('chat.review-subagent')} class="oc-card-meta">
            <Requester
              id="chat.review-subagent-link"
              item={item}
              strings={strings}
              sessionID={sessionID}
              api={api}
            />
          </span>
        )}
      </p>
      <div
        {...elementProps('chat.review-content', step !== undefined ? 'greyed' : undefined)}
        class="oc-card-content"
      >
        {review.missing === true ? (
          <>
            <p {...elementProps('chat.review-missing')} class="oc-card-warning">
              <Codicon id="chat.review-missing-icon" name="warning" />
              <span {...elementProps('chat.review-missing-text')} class="oc-card-warning-text">
                {texts.missing}
              </span>
            </p>
            {review.input !== undefined && review.input.length > 0 ? (
              <>
                <p {...elementProps('chat.review-input-label')} class="oc-card-label">
                  {strings.toolInput}
                </p>
                <ul {...elementProps('chat.review-input')} class="oc-card-list">
                  {review.input.map((entry, index) => (
                    <li
                      key={index}
                      {...elementProps('chat.review-input-item')}
                      class="oc-card-code"
                    >
                      <Visible text={`${entry.key}: ${entry.value}`} />
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p {...elementProps('chat.review-input-missing')} class="oc-note">
                {texts.missingInput}
              </p>
            )}
          </>
        ) : (
          <>
            <p {...elementProps('chat.review-files-label')} class="oc-card-label" id={filesID}>
              {texts.files}
            </p>
            <ul
              {...elementProps('chat.review-files')}
              class="oc-review-files"
              aria-labelledby={filesID}
            >
              {review.files.map((file, index) => (
                <FileRow
                  key={index}
                  file={file}
                  index={index}
                  item={item}
                  texts={texts}
                  strings={strings}
                  language={language}
                  sessionID={sessionID}
                  api={api}
                  context={context}
                  greyed={inert}
                  several={several}
                />
              ))}
              {(review.moreFiles ?? 0) > 0 && (
                <li {...elementProps('chat.review-more')} class="oc-review-tail">
                  {format(texts.more, fmt.exact(review.moreFiles ?? 0, language))}
                </li>
              )}
            </ul>
          </>
        )}
        {(review.changed ?? 0) > 0 && (
          <p {...elementProps('chat.review-overwrite')} class="oc-card-warning">
            <Codicon id="chat.review-overwrite-icon" name="warning" />
            <span {...elementProps('chat.review-overwrite-text')} class="oc-card-warning-text">
              {fmt.counted(texts.changed, review.changed ?? 0, language)}
            </span>
          </p>
        )}
        {(review.unknown ?? 0) > 0 && (
          <p {...elementProps('chat.review-unknown')} class="oc-card-warning">
            <Codicon id="chat.review-unknown-icon" name="warning" />
            <span {...elementProps('chat.review-unknown-text')} class="oc-card-warning-text">
              {fmt.counted(texts.unknown, review.unknown ?? 0, language)}
            </span>
          </p>
        )}
        {checking && (
          <p {...elementProps('chat.review-checking')} class="oc-note" role="status">
            {review.checkFailed === true
              ? texts.checkFailed
              : review.reading === true
                ? texts.reading
                : texts.checking}
          </p>
        )}
      </div>
      {step === 'reject' ? (
        <div
          {...elementProps('chat.review-reject-step')}
          ref={stepRef}
          class="oc-card-step oc-card-step-deny"
          role="group"
          aria-labelledby={headingID}
          {...{ [STEP_ATTRIBUTE]: 'reject' }}
        >
          <p
            {...elementProps('chat.review-reject-heading')}
            class="oc-card-step-heading"
            id={headingID}
          >
            {outside.length > 0
              ? fmt.counted(texts.rejectHeadingStep, outside.length, language)
              : texts.rejectHeading}
          </p>
          {outside.length > 0 && (
            <ul
              {...elementProps('chat.review-step')}
              class="oc-card-list"
              aria-labelledby={headingID}
            >
              {outside.map((other) => (
                <li key={other.id} {...elementProps('chat.review-step-item')} class="oc-card-code">
                  <Visible text={other.text} />
                </li>
              ))}
            </ul>
          )}
          <label
            {...elementProps('chat.review-feedback-label')}
            class="oc-form-label"
            for={feedbackID}
          >
            {texts.feedback}
          </label>
          <textarea
            {...elementProps('chat.review-feedback')}
            ref={feedbackField}
            class="oc-form-input oc-form-textarea"
            id={feedbackID}
            rows={2}
            aria-describedby={hintID}
            maxLength={MAX_FEEDBACK_LENGTH}
            value={feedback}
            readOnly={sending}
            onInput={(event) => {
              const text = event.currentTarget.value;
              setFeedback(text);
              onDraft?.(cardKey(item), text);
            }}
            // Enter rejects with the feedback; Shift+Enter is a new line; only an Enter pressed here.
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
              event.preventDefault();
              if (!event.repeat) enterDown.current = true;
            }}
            onKeyUp={(event) => {
              if (event.key !== 'Enter') return;
              const pressed = enterDown.current;
              enterDown.current = false;
              if (pressed && !event.shiftKey) rejectNow();
            }}
            onBlur={() => {
              enterDown.current = false;
            }}
          />
          <p {...elementProps('chat.review-reject-hint')} class="oc-note" id={hintID}>
            {texts.rejectHint}
          </p>
          <div {...elementProps('chat.review-reject-actions')} class="oc-card-actions">
            <button
              {...elementProps('chat.review-reject-send', rejectSettling ? 'settling' : undefined)}
              {...button(inert || rejectSettling)}
              aria-describedby={hintID}
              {...{ [ANSWER]: 'rejectChange' }}
              onClick={rejectNow}
            >
              {texts.rejectSend}
            </button>
            <button
              {...elementProps('chat.review-reject-cancel')}
              class="oc-button oc-secondary-button"
              type="button"
              onClick={() => closeStep()}
            >
              {texts.cancel}
            </button>
          </div>
        </div>
      ) : step === 'confirm' ? (
        <div
          {...elementProps('chat.review-confirm')}
          ref={stepRef}
          class="oc-card-step oc-card-step-confirm"
          role="group"
          aria-labelledby={confirmID}
          {...{ [STEP_ATTRIBUTE]: 'confirm' }}
        >
          <p
            {...elementProps('chat.review-confirm-text')}
            class="oc-card-step-heading"
            id={confirmID}
          >
            {confirmText}
          </p>
          <div {...elementProps('chat.review-confirm-actions')} class="oc-card-actions">
            <button
              {...elementProps(
                'chat.review-confirm-accept',
                confirmSettling ? 'settling' : undefined,
              )}
              {...button(inert || checking || confirmSettling)}
              {...{ [ANSWER]: 'acceptChange' }}
              onClick={confirmed}
            >
              {texts.acceptConfirmed}
            </button>
            <button
              {...elementProps('chat.review-confirm-cancel')}
              ref={confirmCancel}
              class="oc-button oc-secondary-button"
              type="button"
              onClick={() => closeStep()}
            >
              {texts.cancel}
            </button>
          </div>
        </div>
      ) : (
        <div {...elementProps('chat.review-actions')} class="oc-card-actions">
          <button
            {...elementProps('chat.review-accept', acceptWaits ? 'settling' : undefined)}
            {...button(inert || checking || acceptWaits)}
            ref={acceptOpener}
            {...{ [ANSWER]: 'acceptChange', [OPENS_STEP_ATTRIBUTE]: needsConfirm ? '' : undefined }}
            onClick={acceptOrConfirm}
          >
            {texts.accept}
          </button>
          <button
            {...elementProps('chat.review-reject')}
            {...button(inert)}
            class="oc-button oc-secondary-button oc-card-last"
            ref={rejectOpener}
            {...{ [ANSWER]: 'rejectChange', [OPENS_STEP_ATTRIBUTE]: '' }}
            onClick={openReject}
          >
            {texts.reject}
          </button>
        </div>
      )}
      {sending && (
        <p {...elementProps('chat.review-sending')} class="oc-note">
          {strings.permission.sending}
        </p>
      )}
    </section>
  );
}
