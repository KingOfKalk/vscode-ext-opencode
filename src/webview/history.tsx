// The history of a chat editor (SPEC-CHAT-03, SPEC-API-10, FR-CHAT-22, SPEC-PLAT-02, -03): a
// `role="log"` region of one `article` per message, virtualized (virtual.ts): only the messages
// near the viewport are in the DOM, two spacers stand in for the others. While the view is within
// 40 px of the bottom it follows the newest content; scrolled up by the user (by input at all,
// else further than 40 px; never by its own scrolling) it stays where it is, also when content
// above it changes (scroll anchoring: the first visible message keeps its place), and "Jump to
// latest" appears below it. At the top, the next older page is asked for. Page Up and Page Down
// scroll it. Without layout (a hidden webview, jsdom) every message is rendered.
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { FooterMemo, type TurnMetrics } from '../chat/metrics';
import { type ScrollAnchor, type ViewMessage, WEBVIEW_ACTIONS } from '../chat/protocol';
import { domId } from './blocks';
import { elementProps } from './elements';
import { Codicon } from './codicon';
import { MessageView, type PartsContext } from './parts';
import type { ChatState, WebviewApi } from './state';
import {
  all,
  Heights,
  lastRange,
  keyAt,
  offsetOf,
  plan,
  type Range,
  sameRange,
  visibleRange,
} from './virtual';

/** FR-CHAT-22: within this distance of the bottom, new content keeps the history at the bottom. */
export const FOLLOW_PX = 40;
/** SPEC-API-10: this close to the top, the next older page is asked for. */
export const OLDER_PX = 200;
/** SPEC-API-10: an older page that got no answer this long is asked for again on a scroll. */
export const OLDER_RETRY_MS = 2000;
/**
 * FR-CHAT-22: a scroll by the user's input (wheel, keys, scroll bar, touch) is waited for this
 * long before the history pins the view again: it scrolled something else, or nothing.
 */
export const INTENT_MS = 500;
/** Rendered before the viewport is known: the newest messages, where the history opens. */
export const INITIAL_MESSAGES = 20;
/** Rendered above and below the viewport, at least: scrolling shows no empty space. */
const OVERSCAN_PX = 600;
/** The messages of the history. */
const MESSAGES = '[data-message-id]';
/** The keys that scroll the focused history up (FR-CHAT-22). */
const SCROLL_UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);

/** The footers of a history without the strings of the host: none. */
const NO_FOOTERS: ReadonlyMap<string, TurnMetrics> = new Map();

/** What the app can do with the history. */
export interface HistoryControls {
  /** Pins the history to the newest content again (FR-CHAT-22). */
  jump: () => void;
  /** The first visible message and how far it is scrolled, for the saved state (SPEC-CHAT-06). */
  anchor: () => ScrollAnchor | undefined;
  /**
   * The diff of the change row `block` switches between the compact diff and the whole file
   * (SPEC-CHG-03, issue 270): its button keeps its place on the screen until the new view is in,
   * following the bottom or not, as far as the end of the history allows.
   */
  hold: (block: string) => void;
}

/** A button held in its place (`HistoryControls.hold`). */
interface Held {
  block: string;
  /** Its distance from the top of the viewport. */
  top: number;
  /** The state of its diff when it was held: the new view's answer is another one, or `reading`. */
  from: string | undefined;
  /** The diff was `reading` since: the new view's answer is still to come. */
  reading: boolean;
  at: number;
}

/** A button is held this long at most: the host that never answers does not hold the view for good. */
const HOLD_MS = 5000;

interface Props {
  state: ChatState;
  api: WebviewApi;
  /** The scroll position changed: the view state is saved. */
  changed: () => void;
  controls: { current: HistoryControls };
  context: PartsContext;
}

interface Viewport {
  /** The scroll position in the coordinates of the list (below the notice of older messages). */
  top: number;
  height: number;
}

export function History({ state, api, changed, controls, context }: Props) {
  const ref = useRef<HTMLElement>(null);
  const before = useRef<HTMLDivElement>(null);
  const after = useRef<HTMLDivElement>(null);
  /** Following the newest content (FR-CHAT-22). */
  const follow = useRef(true);
  /**
   * The position the history scrolled itself to last, until its scroll event: that event is no
   * user's and does not end following, also when the page changed size in between.
   */
  const own = useRef<number | undefined>(undefined);
  /**
   * The position the history last set or saw: another one at a layout is a scroll whose event is
   * still to come (the user's, as a rule), and `moving` until that event or the frame's resize
   * observations: the view stays where that scroll put it, and the event decides on following.
   */
  const seen = useRef<number | undefined>(undefined);
  const moving = useRef(false);
  /**
   * The position when the user began to scroll by input (the wheel or a key up, the scroll bar, a
   * touch), until the scroll event of it: the history does not pin the view meanwhile, and a
   * scroll up from there ends following, also a step of less than 40 px.
   */
  const intent = useRef<{ top: number; at: number } | undefined>(undefined);
  /**
   * The toggle of a diff that is switching (issue 270): the layout keeps it where it is instead
   * of following the bottom, while the box below it changes size, until the new view's answer is
   * in; following is then decided from where the view ended up.
   */
  const holding = useRef<Held | undefined>(undefined);
  const [pinned, setPinnedState] = useState(true);
  /**
   * Whether the view follows the bottom. "Jump to latest" goes away when it does: a focus on it
   * goes to the history then, never to the page (SPEC-PLAT-02), however the history got there
   * (a click, the wheel, a key, the answer growing).
   */
  const setPinned = (value: boolean) => {
    if (value) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.dataset.ocId === 'chat.jump-to-latest') {
        ref.current?.focus({ preventScroll: true });
      }
    }
    setPinnedState(value);
  };
  const [heights] = useState(() => new Heights());
  const [viewport, setViewport] = useState<Viewport>({ top: 0, height: 0 });
  /**
   * The first visible message and its distance from the top of the viewport; `measured` when it
   * was rendered, else where the heights put it.
   */
  const first = useRef<{ id: string; top: number; measured: boolean } | undefined>(undefined);
  /**
   * The first message when an older page was asked for, when, and whether that request ended
   * without the page: one request per page, again only on a scroll.
   */
  const asked = useRef<{ oldest: string; at: number; failed: boolean } | undefined>(undefined);
  /** An older page was loading at the last layout. */
  const wasLoading = useRef(false);
  const rendered = useRef<Range>(all(0));
  /** The message that holds the focus: it stays rendered (SPEC-PLAT-02). */
  const focused = useRef<string | undefined>(undefined);

  const messages = state.messages.value;
  const history = state.history.value;
  // SPEC-CHAT-12: the file links of each message, as the host named them.
  const fileLinks = state.fileLinks.value;
  const { strings } = context;
  const keys = useMemo(() => messages.map((message) => message.id), [messages]);
  // The footer of an answer shows once the session is done with it (SPEC-CHAT-15).
  const settled = !context.busy;
  // Each answer's footer is kept by the identity of its messages: a patch computes the answers it changed.
  const [footerMemo] = useState(() => new FooterMemo());
  const footers = useMemo(
    () => (strings.metrics ? footerMemo.update(messages, settled) : NO_FOOTERS),
    [footerMemo, messages, settled, strings.metrics],
  );
  const range =
    viewport.height > 0
      ? visibleRange(
          keys,
          heights,
          viewport.top,
          viewport.height,
          Math.max(OVERSCAN_PX, viewport.height),
        )
      : lastRange(keys, heights, INITIAL_MESSAGES);
  rendered.current = range;
  const focusedIndex = focused.current === undefined ? -1 : keys.indexOf(focused.current);
  const drawn = plan(range, keys, heights, focusedIndex);

  /** How far the view is from the bottom of the content. */
  const fromBottom = (element: HTMLElement) =>
    element.scrollHeight - element.scrollTop - element.clientHeight;

  /** Where the list begins in the scrolled content. */
  const listTop = () => before.current?.offsetTop ?? 0;

  const articles = (): HTMLElement[] => [
    ...(ref.current?.querySelectorAll<HTMLElement>(MESSAGES) ?? []),
  ];

  /**
   * The first message in the viewport and its distance from the top of it; `measured` when it is
   * rendered, else where the heights put it (the viewport shows a spacer only: a fast scroll).
   */
  const firstVisible = (
    element: HTMLElement,
  ): { id: string; top: number; measured: boolean } | undefined => {
    const top = element.scrollTop;
    const bottom = top + element.clientHeight;
    const visible = articles().find(
      (article) =>
        article.offsetTop + article.offsetHeight > top &&
        (element.clientHeight === 0 || article.offsetTop < bottom),
    );
    if (visible) {
      return { id: visible.dataset.messageId ?? '', top: visible.offsetTop - top, measured: true };
    }
    const estimated = keyAt(keys, heights, top - listTop());
    return estimated
      ? { id: estimated.key, top: listTop() + estimated.start - top, measured: false }
      : undefined;
  };

  /** Notes the first visible message and where it is, to keep it there (scroll anchoring). */
  const remember = () => {
    const element = ref.current;
    if (element) first.current = firstVisible(element);
  };

  /**
   * Scrolls the history itself (not the user) to `top`, and notes where the browser put it, while
   * a scroll event is to come: the position changed now, or an earlier own scroll's event is due.
   */
  const scrollOwn = (element: HTMLElement, top: number) => {
    const from = element.scrollTop;
    element.scrollTop = top;
    if (own.current !== undefined || element.scrollTop !== from) own.current = element.scrollTop;
    seen.current = element.scrollTop;
  };

  /**
   * Renders the messages around the scroll position, if they are not the ones rendered or were
   * rendered for a viewport that is not this one (no stale range, whatever moved the view).
   */
  const reposition = () => {
    const element = ref.current;
    if (!element || element.clientHeight === 0) return;
    const next = { top: element.scrollTop - listTop(), height: element.clientHeight };
    const overscan = Math.max(OVERSCAN_PX, next.height);
    const candidate = visibleRange(keys, heights, next.top, next.height, overscan);
    const stale = viewport.height !== next.height || Math.abs(viewport.top - next.top) > overscan;
    if (stale || !sameRange(candidate, rendered.current)) setViewport(next);
  };

  /** SPEC-API-10: at the top, the next older page, once per page. */
  const loadOlder = (byScroll: boolean) => {
    const element = ref.current;
    const paging = state.history.peek();
    if (!element || element.clientHeight === 0) return;
    if (element.scrollTop > OLDER_PX) {
      asked.current = undefined;
      return;
    }
    if (!paging.older || paging.loadingOlder) return;
    const oldest = state.messages.peek()[0]?.id;
    const sessionID = state.sessionID.peek();
    if (oldest === undefined || sessionID === undefined) return;
    const last = asked.current;
    if (last?.oldest === oldest) {
      // The same page again only on a scroll of the user: after the request failed, or when it
      // got no answer for a while (dropped). Never in a loop of renders.
      const again = last.failed || Date.now() - last.at > OLDER_RETRY_MS;
      if (!byScroll || !again) return;
    }
    asked.current = { oldest, at: Date.now(), failed: false };
    api.postMessage({ type: 'loadOlder', sessionID });
  };

  /**
   * The user's scroll by input that has had no scroll event yet; none after `INTENT_MS` (the
   * input scrolled something else, a code block, or nothing).
   */
  const intending = () => {
    if (intent.current && Date.now() - intent.current.at > INTENT_MS) intent.current = undefined;
    return intent.current;
  };

  /** The user begins to scroll by input: notes where from, or that the scroll goes on. */
  const intend = () => {
    const element = ref.current;
    if (!element) return;
    const top = intending()?.top ?? element.scrollTop;
    intent.current = { top, at: Date.now() };
  };

  /** Scrolls to the bottom and follows from now on. */
  const jump = () => {
    const element = ref.current;
    follow.current = true;
    moving.current = false;
    intent.current = undefined;
    setPinned(true);
    if (!element) return;
    // The focus on "Jump to latest" went to the history in setPinned (SPEC-PLAT-02).
    scrollOwn(element, element.scrollHeight);
    reposition();
  };

  controls.current = {
    jump,
    anchor: () => {
      const element = ref.current;
      // Following, there is no place to keep: the history opens at the newest content again.
      if (!element || follow.current) return undefined;
      const visible = firstVisible(element);
      return visible ? { messageID: visible.id, offset: -visible.top } : undefined;
    },
    hold: (block) => {
      const element = ref.current;
      const found = element ? toggleOf(element, block) : undefined;
      if (!element || !found) return;
      holding.current = {
        block,
        top: found.toggle.getBoundingClientRect().top - element.getBoundingClientRect().top,
        from: found.diff.dataset.ocState,
        reading: false,
        at: Date.now(),
      };
      // Not following the bottom meanwhile: that would move the button as the box changes size.
      follow.current = false;
    },
  };

  /** The diff of the change row `block` and its button that switches the view, if rendered. */
  const toggleOf = (
    element: HTMLElement,
    block: string,
  ): { diff: HTMLElement; toggle: HTMLElement } | undefined => {
    const diff = element.ownerDocument.getElementById(domId(block));
    if (!diff || !element.contains(diff)) return undefined;
    const toggle = [...diff.querySelectorAll<HTMLElement>('button[data-block]')].find(
      (button) => button.dataset.block === block,
    );
    return toggle ? { diff, toggle } : undefined;
  };

  /** Ends holding: the view follows the bottom again if it ended up within 40 px of it. */
  const release = (element: HTMLElement) => {
    holding.current = undefined;
    follow.current = fromBottom(element) <= FOLLOW_PX;
    setPinned(follow.current);
  };

  /**
   * Keeps the held button where it was (a scroll the history makes itself), as far as the ends of
   * the history allow; false when nothing is held.
   */
  const keepHeld = (element: HTMLElement): boolean => {
    const held = holding.current;
    if (!held) return false;
    const found = toggleOf(element, held.block);
    if (!found || intending() !== undefined || Date.now() - held.at > HOLD_MS) {
      release(element);
      return false;
    }
    const state = found.diff.dataset.ocState;
    if (state === 'reading') held.reading = true;
    const delta =
      found.toggle.getBoundingClientRect().top - element.getBoundingClientRect().top - held.top;
    if (Math.abs(delta) >= 1) scrollOwn(element, element.scrollTop + delta);
    // The new view is in: the answer came (or there was one already).
    if (state !== 'reading' && (held.reading || state !== held.from)) release(element);
    return true;
  };

  /** Measures the rendered messages, then keeps the view where it belongs. */
  const layout = () => {
    const element = ref.current;
    if (!element) return;
    /** The anchor is not rendered yet: keep it for the next render. */
    let pending = false;
    if (seen.current !== undefined && Math.abs(element.scrollTop - seen.current) >= 1) {
      // Scrolled since the history last looked, and the event of that is still to come: the
      // view stays where it is now (scroll anchoring from here), the event decides on following.
      seen.current = element.scrollTop;
      moving.current = true;
      remember();
    }
    const shown = articles();
    for (const article of shown) {
      // Up to what follows it: the next message or a spacer. To the fraction of a pixel, not by
      // `offsetTop`, which rounds (issue 115): the difference of two rounded offsets changes by
      // 1 px with the fraction of the spacer above, which the estimate of these very heights
      // sets. Measured that way, a height and the spacer changed each other on every render, and
      // the history rendered without end and hung the page.
      const next = article.nextElementSibling;
      if (next instanceof HTMLElement) {
        heights.set(
          article.dataset.messageId ?? '',
          next.getBoundingClientRect().top - article.getBoundingClientRect().top,
        );
      }
    }
    heights.keep(new Set(keys));

    const saved = state.scrollAnchor.peek();
    if (saved) {
      // Back to the position of the saved state once (SPEC-CHAT-06), also when the message is
      // not rendered yet: its offset from the heights first, exactly once it is rendered.
      const target = shown.find((article) => article.dataset.messageId === saved.messageID);
      const offset = offsetOf(keys, heights, saved.messageID);
      // A restored position follows only within 40 px of the bottom, as a scroll there does.
      const restore = (top: number) => {
        scrollOwn(element, top);
        follow.current = fromBottom(element) <= FOLLOW_PX;
        setPinned(follow.current);
      };
      if (target) {
        state.scrollAnchor.value = undefined;
        restore(target.offsetTop + saved.offset);
      } else if (offset !== undefined && element.clientHeight > 0) {
        restore(listTop() + offset + saved.offset);
      } else if (keys.length > 0) {
        state.scrollAnchor.value = undefined;
      }
    } else if (keepHeld(element)) {
      // The button of a switching diff stays where it is (issue 270).
    } else if (
      follow.current &&
      intending() === undefined &&
      !(moving.current && fromBottom(element) > FOLLOW_PX)
    ) {
      scrollOwn(element, element.scrollHeight);
    } else if (first.current) {
      // Keeps the view; while the user scrolls and its event is still to come, as that scroll's
      // part: its event is not the history's own.
      const scroll = (top: number) => {
        if (!moving.current && intending() === undefined) {
          scrollOwn(element, top);
          return;
        }
        element.scrollTop = top;
        seen.current = element.scrollTop;
      };
      const anchor = first.current;
      const target = shown.find((article) => article.dataset.messageId === anchor.id);
      const offset = offsetOf(keys, heights, anchor.id);
      if (target && anchor.measured) {
        const delta = target.offsetTop - element.scrollTop - anchor.top;
        if (delta !== 0) scroll(element.scrollTop + delta);
      } else if (target) {
        // Rendered where the heights put it: the view is where the user scrolled to.
      } else if (offset !== undefined && element.clientHeight > 0) {
        // Older messages came in above: from the heights first, and the anchor stays, so that
        // the next render, which has the message, puts it exactly where it was.
        scroll(listTop() + offset - anchor.top);
        pending = true;
      }
    }
    if (!pending) remember();
    reposition();
    // An older page that stopped loading without coming in failed: asked again on a scroll.
    const paging = state.history.peek();
    const request = asked.current;
    if (request && wasLoading.current && !paging.loadingOlder && request.oldest === keys[0]) {
      request.failed = true;
    }
    wasLoading.current = paging.loadingOlder;
    loadOlder(false);
  };
  const latest = useRef(layout);
  latest.current = layout;

  // After every render, and when a message or the view changes its size without one (a new
  // width wraps the text anew).
  useLayoutEffect(() => latest.current());
  const observer = useMemo(
    () =>
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            // A frame's scroll events come before its resize observations: a scroll that has had
            // no event by now gets none, and following goes on.
            moving.current = false;
            latest.current();
          }),
    [],
  );
  /** The elements observed: the history and its rendered messages. */
  const observed = useRef(new Set<Element>());
  useLayoutEffect(() => {
    if (!observer) return;
    // Only what changed: messages that came are observed, those that left are not any more.
    const now = new Set<Element>(articles());
    if (ref.current) now.add(ref.current);
    for (const element of observed.current) {
      if (!now.has(element)) observer.unobserve(element);
    }
    for (const element of now) {
      if (!observed.current.has(element)) observer.observe(element);
    }
    observed.current = now;
  });
  useLayoutEffect(() => () => observer?.disconnect(), [observer]);

  return (
    <div {...elementProps('chat.history-area')} class="oc-history-area">
      <section
        {...elementProps('chat.history')}
        ref={ref}
        class="oc-history"
        role="log"
        aria-label={strings.history}
        // Streaming text is not read out token by token (SPEC-PLAT-03): the announcer (app.tsx)
        // says when an answer starts and ends.
        aria-live="off"
        // Focusable, so the keyboard can scroll it (SPEC-PLAT-02).
        tabIndex={0}
        onScroll={() => {
          const element = ref.current;
          if (!element) return;
          const top = element.scrollTop;
          const ours = own.current !== undefined && Math.abs(top - own.current) < 1;
          const input = intending();
          seen.current = top;
          own.current = undefined;
          moving.current = false;
          intent.current = undefined;
          // The user scrolls by input: the button of a switching diff is not held against them.
          if (input) holding.current = undefined;
          if (input && top < input.top - 0.5) {
            // The user scrolled up by input (wheel, keys, scroll bar, touch): following ends, also
            // after a step of less than 40 px.
            follow.current = false;
          } else if (ours && follow.current && !holding.current) {
            // The history's own scrolling while it follows, read after the page may have changed
            // size (a font, the input area): it still follows, back to the bottom.
            if (fromBottom(element) > 0) scrollOwn(element, element.scrollHeight);
          } else {
            // Any other scrolling (down, or not by input), or the browser's, which keeps the
            // view within the content: following ends further than 40 px from the bottom.
            follow.current = fromBottom(element) <= FOLLOW_PX;
          }
          setPinned(follow.current);
          remember();
          reposition();
          loadOlder(true);
          changed();
        }}
        onFocusIn={(event) => {
          const target = event.target instanceof Element ? event.target : null;
          focused.current =
            target?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId ?? undefined;
        }}
        onFocusOut={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && ref.current?.contains(next)) return;
          focused.current = undefined;
        }}
        onWheel={(event) => {
          if (event.deltaY < 0) intend();
        }}
        onPointerDown={(event) => {
          // On the scroll bar: the history itself, beside its content.
          const element = ref.current;
          if (element && event.target === element && event.offsetX >= element.clientWidth) {
            intend();
          }
        }}
        onTouchMove={intend}
        onKeyDown={(event) => {
          if (SCROLL_UP_KEYS.has(event.key)) intend();
          // SPEC-PLAT-02: Page Up and Page Down scroll the history, also from a button in it.
          if (event.key !== 'PageUp' && event.key !== 'PageDown') return;
          const element = ref.current;
          if (!element) return;
          event.preventDefault();
          const step = Math.max(FOLLOW_PX, element.clientHeight * 0.9);
          element.scrollTop += event.key === 'PageDown' ? step : -step;
        }}
      >
        {history.loadingOlder && (
          <p {...elementProps('chat.history-older')} class="oc-older">
            {strings.loadingOlder}
          </p>
        )}
        {messages.length === 0 ? (
          <p {...elementProps('chat.history-empty')} class="oc-empty">
            {strings.empty}
          </p>
        ) : null}
        <div
          {...elementProps('chat.history-spacer-before')}
          ref={before}
          class="oc-spacer"
          aria-hidden="true"
          style={{ height: `${String(drawn.before)}px` }}
        />
        {drawn.items.map((item) => {
          if (typeof item !== 'number') {
            return (
              <div
                key="oc-between"
                {...elementProps('chat.history-spacer-between')}
                class="oc-spacer"
                aria-hidden="true"
                style={{ height: `${String(item.gap)}px` }}
              />
            );
          }
          const message = messages[item];
          return message ? (
            <MessageView
              key={message.id}
              message={message}
              next={nextShown(messages, item)}
              footer={footers.get(message.id)}
              context={context}
              links={fileLinks.get(message.id)}
            />
          ) : null;
        })}
        <div
          {...elementProps('chat.history-spacer-after')}
          ref={after}
          class="oc-spacer"
          aria-hidden="true"
          style={{ height: `${String(drawn.after)}px` }}
        />
      </section>
      {!pinned && messages.length > 0 && (
        <button
          {...elementProps('chat.jump-to-latest')}
          class="oc-button oc-jump"
          type="button"
          onClick={() => context.command(WEBVIEW_ACTIONS.jumpToLatest)}
        >
          <Codicon id="chat.jump-icon" name="arrow-down" />
          {strings.jumpToLatest}
        </button>
      )}
    </div>
  );
}

/**
 * The message after `index` that an answer may go on into (issue 109): a notice between two steps
 * of one turn (an instructions update in a running turn, SPEC-CFG-04) is passed over, so the answer
 * is not drawn as ended before it (m7 of the review of pull request 407).
 */
export function nextShown(
  messages: readonly ViewMessage[],
  index: number,
): ViewMessage | undefined {
  for (let at = index + 1; at < messages.length; at++) {
    const message = messages[at];
    if (message?.role !== 'notice') return message;
  }
  return undefined;
}
