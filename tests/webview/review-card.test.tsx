// @vitest-environment jsdom
// SPEC-CHG-09 (FR-CHG-21, FR-PERM-09; #358): the review card of a held edit. One card per call,
// its files with +N −M and their diff boxes (asked for by request and index, never a path), Open
// diff, Accept (the only primary button) and Reject... with its step. A card that does not show
// the change in full, or whose file changed, asks before Accept, and only that confirmation sends
// `unlisted` or `overwrite`; Accept waits while the agent's rules are checked; a held key never
// answers. Paths and input are untrusted: hidden characters show as escapes, markup as text. 0, 1,
// 3, 4 and 50 files; 0, 1 and 10,000 characters of feedback; EN and DE.
import { act, fireEvent } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewPending,
  ViewReviewFile,
} from '../../src/chat/protocol';
import { MAX_FEEDBACK_LENGTH, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { GRANT_SETTLE_MS } from '../../src/webview/permission';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;
const german = chatStrings((key, ...args) =>
  (DE[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);
const english = chatStrings(identity);

const file = (path: string, extra: Partial<ViewReviewFile> = {}): ViewReviewFile => ({
  path,
  kind: 'modified',
  added: 2,
  removed: 1,
  ...extra,
});

const held = (
  id: string,
  files: ViewReviewFile[],
  extra: Partial<ViewPending> = {},
): ViewPending => ({
  id,
  kind: 'review',
  text: `edit ${files.map((one) => one.path).join(', ')}`,
  action: 'edit',
  review: { tool: 'edit', files },
  ...extra,
});

describe('review cards (SPEC-CHG-09)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const init = (pending: ViewPending[], texts: ChatStrings = english): InitMessage => ({
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: texts === german ? 'de' : 'en',
    strings: texts,
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Edit',
      status: 'waiting-permission',
      statusText: 'Waiting',
      icon: 'shield',
      presence: 'known',
      busy: true,
      approval: 'asConfigured',
      review: 'perTask',
      ...(pending.length > 0 ? { pending } : {}),
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: [],
  });
  const open = async (pending: ViewPending[], texts?: ChatStrings) => {
    stop = start(api, root);
    await host(init(pending, texts));
  };
  const settle = () =>
    act(() => {
      vi.advanceTimersByTime(GRANT_SETTLE_MS);
    });
  const at = (id: string, scope: ParentNode = root) =>
    scope.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
  const all = (id: string, scope: ParentNode = root) => [
    ...scope.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`),
  ];
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command');
  const queries = () =>
    posted.filter((message) => (message as { type?: string }).type === 'diffQuery');

  beforeEach(() => {
    vi.useFakeTimers();
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
    vi.useRealTimers();
  });

  it('shows no card without a held edit, one per held edit, in arrival order', async () => {
    await open([]);
    expect(all('chat.review-card')).toEqual([]);
    stop?.();
    const cards = Array.from({ length: 50 }, (_, index) =>
      held(`per_${String(index)}`, [file('a.ts')]),
    );
    await open(cards);
    expect(all('chat.review-card').map((card) => card.getAttribute('data-request'))).toEqual(
      cards.map((card) => card.id),
    );
  });

  it('names the card, its tool and files; asks for the diffs of up to 3 files open, by index', async () => {
    await open([
      held('per_1', [
        file('src/a.ts'),
        file('b.ts', { kind: 'added', added: 5, removed: 0 }),
        file('c.ts'),
      ]),
    ]);
    const card = at('chat.review-card');
    expect(card?.getAttribute('aria-label')).toBe('Review needed: edit src/a.ts, b.ts, c.ts');
    expect(at('chat.review-title')?.textContent).toBe('Review this change · 3 files');
    expect(all('chat.review-file').map((row) => row.getAttribute('data-oc-state'))).toEqual([
      'modified',
      'added',
      'modified',
    ]);
    expect(all('chat.review-file-toggle').map((t) => t.getAttribute('aria-expanded'))).toEqual([
      'true',
      'true',
      'true',
    ]);
    expect(queries()).toEqual(
      [0, 1, 2].map((index): unknown =>
        expect.objectContaining({
          type: 'diffQuery',
          sessionID: 'ses_a',
          turn: 'held:per_1',
          path: String(index),
          view: 'compact',
          held: { request: 'per_1', index },
        }),
      ),
    );
    // A query names the request and the index only: the host reads the diff from its own request.
    for (const query of queries()) {
      expect(Object.keys(query as object).sort()).toEqual(
        ['held', 'path', 'seq', 'sessionID', 'turn', 'type', 'view'].sort(),
      );
    }
  });

  it('shows the rows of 4 files closed, and 50 with "and N more"', async () => {
    await open([
      held(
        'per_1',
        Array.from({ length: 4 }, (_, index) => file(`f${String(index)}.ts`)),
      ),
      held(
        'per_2',
        Array.from({ length: 50 }, (_, index) => file(`g${String(index)}.ts`)),
        {
          review: {
            tool: 'edit',
            files: Array.from({ length: 50 }, (_, index) => file(`g${String(index)}.ts`)),
            moreFiles: 950,
            unshown: 950,
          },
        },
      ),
    ]);
    expect(queries()).toEqual([]);
    const second = root.querySelector('[data-request="per_2"]') as HTMLElement;
    expect(at('chat.review-title', second)?.textContent).toBe('Review this change · 1000 files');
    expect(at('chat.review-more', second)?.textContent).toBe('and 950 more');
  });

  it('posts Open diff with the request and index; Accept once it settled; Reject with feedback', async () => {
    await open([held('per_1', [file('a.ts')])]);
    fireEvent.click(at('chat.review-open-diff') as HTMLElement);
    expect(commands()).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.openHeldDiff.command,
        sessionID: 'ses_a',
        held: { request: 'per_1', index: 0 },
      },
    ]);
    posted = [];
    // A click right after the card appeared answers nothing (issue 135).
    fireEvent.click(at('chat.review-accept') as HTMLElement);
    expect(commands()).toEqual([]);
    await settle();
    fireEvent.click(at('chat.review-accept') as HTMLElement);
    expect(commands()).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.acceptChange.command,
        sessionID: 'ses_a',
        request: 'per_1',
      },
    ]);
  });

  it('rejects with 0, 1 and 10,000 characters of feedback; Cancel and Escape send nothing', async () => {
    for (const feedback of ['', 'x', 'y'.repeat(MAX_FEEDBACK_LENGTH)]) {
      posted = [];
      await open([held('per_1', [file('a.ts')])]);
      fireEvent.click(at('chat.review-reject') as HTMLElement);
      const field = at('chat.review-feedback') as HTMLTextAreaElement;
      expect(document.activeElement).toBe(field);
      expect(field.maxLength).toBe(MAX_FEEDBACK_LENGTH);
      fireEvent.input(field, { target: { value: feedback } });
      // Escape closes the step; nothing goes.
      fireEvent.keyDown(field, { key: 'Escape' });
      expect(at('chat.review-reject-step')).toBeNull();
      fireEvent.click(at('chat.review-reject') as HTMLElement);
      fireEvent.click(at('chat.review-reject-cancel') as HTMLElement);
      expect(commands()).toEqual([]);
      fireEvent.click(at('chat.review-reject') as HTMLElement);
      await settle();
      fireEvent.click(at('chat.review-reject-send') as HTMLElement);
      expect(commands()).toEqual([
        {
          type: 'command',
          command: WEBVIEW_ACTIONS.rejectChange.command,
          sessionID: 'ses_a',
          request: 'per_1',
          ...(feedback === '' ? {} : { feedback }),
        },
      ]);
      stop?.();
      stop = undefined;
    }
  });

  it('names the other requests of the step in the reject step and sends them', async () => {
    await open([
      held('per_1', [file('a.ts')], { step: [{ id: 'per_2', action: 'shell', text: 'npm test' }] }),
    ]);
    fireEvent.click(at('chat.review-reject') as HTMLElement);
    expect(at('chat.review-reject-heading')?.textContent).toBe(
      'Reject this change and 1 other request of this step',
    );
    expect(all('chat.review-step-item').map((item) => item.textContent)).toEqual(['npm test']);
    await settle();
    fireEvent.click(at('chat.review-reject-send') as HTMLElement);
    expect(commands()).toEqual([
      expect.objectContaining({ request: 'per_1', step: ['per_1', 'per_2'] }),
    ]);
  });

  it('asks before Accept of a change not shown in full or with a changed file, and says so', async () => {
    await open([
      held('per_1', [file('a.ts', { changed: true }), file('big.ts', { cut: true })], {
        review: {
          tool: 'edit',
          files: [file('a.ts', { changed: true }), file('big.ts', { cut: true })],
          unshown: 1,
          changed: 1,
          overwrite: [0],
        },
      }),
    ]);
    // The cut file has no diff box and says why; the changed one warns.
    expect(at('chat.review-cut')?.textContent).toBe(
      'Its diff is too large to show here. Open diff shows it.',
    );
    expect(at('chat.review-changed')?.textContent).toBe(
      'This file changed since the agent proposed this edit.',
    );
    expect(queries()).toHaveLength(1);
    fireEvent.click(at('chat.review-accept') as HTMLElement);
    expect(commands()).toEqual([]);
    expect(at('chat.review-confirm-text')?.textContent).toBe(
      '1 file is not shown in full. 1 file changed since the agent proposed this edit. Accepting overwrites your change. Accept anyway?',
    );
    expect(document.activeElement).toBe(at('chat.review-confirm-cancel'));
    // Its button waits a moment.
    fireEvent.click(at('chat.review-confirm-accept') as HTMLElement);
    expect(commands()).toEqual([]);
    await settle();
    fireEvent.click(at('chat.review-confirm-accept') as HTMLElement);
    expect(commands()).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.acceptChange.command,
        sessionID: 'ses_a',
        request: 'per_1',
        unlisted: true,
        overwrite: [0],
      },
    ]);
  });

  it('asks before Accept of a change that cannot be shown, with its input or without', async () => {
    await open([
      held('per_1', [], {
        review: {
          tool: 'edit',
          files: [],
          missing: true,
          input: [{ key: 'filePath', value: 'a.ts' }],
        },
      }),
      held('per_2', [], { review: { tool: 'edit', files: [], missing: true } }),
    ]);
    expect(all('chat.review-missing')).toHaveLength(2);
    expect(at('chat.review-input-item')?.textContent).toBe('filePath: a.ts');
    expect(at('chat.review-input-missing')?.textContent).toBe('Its input is not available.');
    fireEvent.click(at('chat.review-accept') as HTMLElement);
    expect(at('chat.review-confirm-text')?.textContent).toBe(
      'This change cannot be shown. Accept anyway?',
    );
    await settle();
    fireEvent.click(at('chat.review-confirm-accept') as HTMLElement);
    expect(commands()).toEqual([expect.objectContaining({ request: 'per_1', unlisted: true })]);
  });

  it('keeps Accept inert while the rules are checked; Reject stays', async () => {
    await open([
      held('per_1', [file('a.ts')], {
        review: { tool: 'edit', files: [file('a.ts')], checking: true },
      }),
    ]);
    await settle();
    expect(at('chat.review-card')?.getAttribute('data-oc-state')).toBe('checking');
    expect(at('chat.review-checking')?.textContent).toBe(
      'Checking whether this agent may edit files...',
    );
    const accept = at('chat.review-accept') as HTMLElement;
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(accept);
    expect(commands()).toEqual([]);
    fireEvent.click(at('chat.review-reject') as HTMLElement);
    await settle();
    fireEvent.click(at('chat.review-reject-send') as HTMLElement);
    expect(commands()).toEqual([expect.objectContaining({ request: 'per_1' })]);
  });

  it('waits with Accept while the guard reads the files the first time, then settles again', async () => {
    const files = [file('a.ts')];
    await open([
      held('per_1', files, { review: { tool: 'edit', files, checking: true, reading: true } }),
    ]);
    await settle();
    expect(at('chat.review-checking')?.textContent).toBe('Checking the files of this change...');
    expect(at('chat.review-accept')?.getAttribute('aria-disabled')).toBe('true');
    // The read ends: Accept waits its moment again, then goes.
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: init([held('per_1', files)]).session,
    });
    expect(at('chat.review-checking')).toBeNull();
    fireEvent.click(at('chat.review-accept') as HTMLElement);
    expect(commands()).toEqual([]);
    await settle();
    fireEvent.click(at('chat.review-accept') as HTMLElement);
    expect(commands()).toEqual([expect.objectContaining({ request: 'per_1' })]);
  });

  it('says only Reject goes when the check of the rules keeps failing', async () => {
    await open([
      held('per_1', [file('a.ts')], {
        review: { tool: 'edit', files: [file('a.ts')], checking: true, checkFailed: true },
      }),
    ]);
    await settle();
    expect(at('chat.review-checking')?.textContent).toBe(
      'This edit could not be checked against the agent’s rules: only Reject is possible.',
    );
    const accept = at('chat.review-accept') as HTMLElement;
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(accept);
    expect(commands()).toEqual([]);
  });

  it('shows hidden characters as escapes and markup as text', async () => {
    await open([
      held('per_1', [file('src/\u202Eevil.ts'), file('<img src=x onerror=alert(1)>.ts')]),
    ]);
    const names = all('chat.review-name').map((name) => name.textContent);
    expect(names).toEqual(['\\u{202E}evil.ts', '<img src=x onerror=alert(1)>.ts']);
    expect(root.querySelector('img')).toBeNull();
    expect(at('chat.review-card')?.getAttribute('aria-label')).toContain('\\u{202E}');
  });

  it('shows hidden characters and markup of the diff content as text', async () => {
    await open([held('per_1', [file('a.ts')])]);
    const [query] = queries() as { seq: number; turn: string; path: string }[];
    await host({
      type: 'diff',
      protocol: PROTOCOL,
      seq: query?.seq ?? -1,
      turn: query?.turn ?? '',
      path: query?.path ?? '',
      view: 'compact',
      patch: '@@ -1,1 +1,1 @@\n-ok\n+<img src=x onerror=alert(1)> ‮evil\n',
    });
    const diff = at('chat.review-diff');
    expect(diff?.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(diff?.textContent).toContain('\\u{202E}evil');
    expect(diff?.textContent).not.toContain('‮');
    expect(root.querySelector('img')).toBeNull();
  });

  it('names a move, a non-UTF-8 file and a file it cannot check; confirms exactly the files it showed', async () => {
    const files = [
      file('a.ts', { changed: true }),
      file('new.ts', { from: 'old/‮old.ts' }),
      file('l.bin', { lossy: true, unknown: true }),
    ];
    await open([
      held('per_1', files, {
        review: { tool: 'edit', files, unshown: 1, changed: 1, unknown: 1, overwrite: [0, 2] },
      }),
    ]);
    expect(at('chat.review-from')?.textContent).toBe('Moved from old/\\u{202E}old.ts');
    expect(at('chat.review-lossy-text')?.textContent).toBe(
      'This file is not UTF-8: accepting replaces bytes this card cannot show.',
    );
    expect(at('chat.review-unknown-file-text')?.textContent).toBe(
      'This file cannot be checked for changes of yours.',
    );
    expect(at('chat.review-unknown-text')?.textContent).toBe(
      '1 file cannot be checked for changes of yours. Accepting may overwrite them.',
    );
    fireEvent.click(at('chat.review-accept') as HTMLElement);
    expect(commands()).toEqual([]);
    expect(at('chat.review-confirm-text')?.textContent).toBe(
      '1 file is not shown in full. 1 file changed since the agent proposed this edit. Accepting overwrites your change. 1 file cannot be checked for changes of yours. Accepting may overwrite them. Accept anyway?',
    );
    await settle();
    fireEvent.click(at('chat.review-confirm-accept') as HTMLElement);
    expect(commands()).toEqual([
      expect.objectContaining({ request: 'per_1', unlisted: true, overwrite: [0, 2] }),
    ]);
  });

  it('runs Accept and Reject of the Command Palette on the focused review card only', async () => {
    await open([held('per_1', [file('a.ts')])]);
    await settle();
    (at('chat.review-card') as HTMLElement).focus();
    await host({ type: 'run', protocol: PROTOCOL, action: 'deny' });
    expect(commands()).toEqual([]);
    await act(() => {
      vi.advanceTimersByTime(GRANT_SETTLE_MS);
    });
    await host({ type: 'run', protocol: PROTOCOL, action: 'rejectChange' });
    // Reject opens its step; nothing goes.
    expect(at('chat.review-reject-step')).not.toBeNull();
    expect(commands()).toEqual([]);
  });

  it('says it in German', async () => {
    await open(
      [
        held('per_1', [file('a.ts', { unsaved: true })], {
          step: [{ id: 'per_2', action: 'shell', text: 'npm test' }],
        }),
      ],
      german,
    );
    expect(at('chat.review-card')?.getAttribute('aria-label')).toBe('Prüfung nötig: edit a.ts');
    expect(at('chat.review-accept')?.textContent).toBe('Annehmen');
    expect(at('chat.review-reject')?.textContent).toBe('Ablehnen...');
    expect(at('chat.review-unsaved')?.textContent).toBe(
      'Diese Datei hat ungespeicherte Änderungen im Editor.',
    );
    fireEvent.click(at('chat.review-reject') as HTMLElement);
    expect(at('chat.review-reject-heading')?.textContent).toBe(
      'Diese Änderung und 1 weitere Anfrage dieses Schritts ablehnen',
    );
  });
});
