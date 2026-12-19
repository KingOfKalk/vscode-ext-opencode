// @vitest-environment jsdom
// #457: the host's focus requests (`focusInput`, `focusNext`) apply only while the page has the
// focus; otherwise they wait for the focus to come to the page, so a chat editor that loads late
// never takes the focus from a Quick Pick or an input box (VS Code closes them when they lose it).
import { fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type HostFocus, hostFocus } from '../../src/webview/host-focus';

describe('hostFocus (#457)', () => {
  let gate: HostFocus;
  let focused: boolean;

  beforeEach(() => {
    focused = false;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    gate = hostFocus(window);
  });
  afterEach(() => {
    gate.dispose();
    vi.restoreAllMocks();
  });

  it('applies a request at once while the page has the focus', () => {
    focused = true;
    const apply = vi.fn();
    gate.request(apply);
    expect(apply).toHaveBeenCalledTimes(1);
    // Nothing waits: the next focus of the page applies nothing again.
    fireEvent.focus(window);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('holds a request while the page has no focus and applies it once when the focus comes', () => {
    const apply = vi.fn();
    gate.request(apply);
    expect(apply).not.toHaveBeenCalled();
    focused = true;
    fireEvent.focus(window);
    expect(apply).toHaveBeenCalledTimes(1);
    fireEvent.blur(window);
    fireEvent.focus(window);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('applies only the newest of several requests that waited (1, n)', () => {
    const calls: number[] = [];
    for (const index of [1, 2, 3]) gate.request(() => calls.push(index));
    fireEvent.focus(window);
    expect(calls).toEqual([3]);
  });

  it('drops a waiting request when the page has the focus for a newer one', () => {
    const old = vi.fn();
    gate.request(old);
    focused = true;
    const now = vi.fn();
    gate.request(now);
    fireEvent.focus(window);
    expect(now).toHaveBeenCalledTimes(1);
    expect(old).not.toHaveBeenCalled();
  });

  it('drops a waiting request on a pointer press: the user chose where the focus goes', () => {
    const apply = vi.fn();
    gate.request(apply);
    fireEvent.pointerDown(document.body);
    focused = true;
    fireEvent.focus(window);
    expect(apply).not.toHaveBeenCalled();
  });

  it('drops a waiting request when it stops', () => {
    const apply = vi.fn();
    gate.request(apply);
    gate.dispose();
    fireEvent.focus(window);
    expect(apply).not.toHaveBeenCalled();
  });
});
