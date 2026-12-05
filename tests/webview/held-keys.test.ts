// @vitest-environment jsdom
// Issue 135: the keys held down in the webview, which keep a held keybinding from answering.
import { fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HeldKeys } from '../../src/webview/held-keys';

describe('HeldKeys (issue 135)', () => {
  let keys: HeldKeys;
  let stop: () => void;
  const down = (key: string, code = '') => fireEvent.keyDown(document.body, { key, code });
  const up = (key: string, code = '') => fireEvent.keyUp(document.body, { key, code });

  beforeEach(() => {
    keys = new HeldKeys();
    stop = keys.listen(window);
  });
  afterEach(() => {
    stop();
  });

  it('holds nothing before an answer: a key down is not held until it is armed', () => {
    expect(keys.held).toBe(false);
    down('y', 'KeyY');
    expect(keys.held).toBe(false);
    keys.arm();
    expect(keys.held).toBe(true);
    // Its repeats keep it down; its keyup lets go of it.
    down('y', 'KeyY');
    expect(keys.held).toBe(true);
    up('y', 'KeyY');
    expect(keys.held).toBe(false);
  });

  it('a key pressed after the arming is not held; modifiers never count', () => {
    keys.arm();
    down('Control', 'ControlLeft');
    down('Alt', 'AltLeft');
    down('y', 'KeyY');
    expect(keys.held).toBe(false);
    keys.arm();
    expect(keys.held).toBe(true);
    // The modifiers let go, the letter still down: still held.
    up('Control', 'ControlLeft');
    up('Alt', 'AltLeft');
    expect(keys.held).toBe(true);
  });

  it('of several keys held, all must be let go; without a code the key names it', () => {
    down('y');
    down('Enter', 'Enter');
    keys.arm();
    up('Enter', 'Enter');
    expect(keys.held).toBe(true);
    up('y');
    expect(keys.held).toBe(false);
  });

  it('leaving the webview (blur, hidden) lets go of all keys', () => {
    down('y', 'KeyY');
    keys.arm();
    fireEvent.blur(window);
    expect(keys.held).toBe(false);
    down('y', 'KeyY');
    keys.arm();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(keys.held).toBe(false);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    // A visible tab again does not let go of anything.
    down('y', 'KeyY');
    keys.arm();
    fireEvent(document, new Event('visibilitychange'));
    expect(keys.held).toBe(true);
  });

  it('stops listening on its undo, which lets go of all keys', () => {
    down('y', 'KeyY');
    keys.arm();
    stop();
    expect(keys.held).toBe(false);
    down('y', 'KeyY');
    keys.arm();
    expect(keys.held).toBe(false);
    stop = keys.listen(window);
  });
});
