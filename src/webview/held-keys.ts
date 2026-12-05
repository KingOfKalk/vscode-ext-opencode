/**
 * The keys held down in the webview (issue 135): an answer command that comes while the key that
 * ran the last one, or opened a step, is still down is a held keybinding, not a new answer. It may
 * open a step, but it never answers, from the row of a card or from its step: a held key would
 * otherwise answer card after card as the focus moves on, or answer from a step once it settled.
 *
 * A key counts as down from its keydown (its repeats included) to its keyup. Modifier keys do not
 * count: a user who holds Ctrl+Alt and presses the letter again means it. Leaving the webview (a
 * blur, a hidden tab) releases them all, as their keyup goes elsewhere. A command run without the
 * focus in the webview (the Command Palette) sends no key events here: then the time window of the
 * caller applies alone.
 */
export class HeldKeys {
  /** The keys down now. */
  private readonly down = new Set<string>();
  /** Those of them that were down at the last answer command or step opening, not released since. */
  private readonly armed = new Set<string>();

  private static keyOf(event: KeyboardEvent): string | undefined {
    if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(event.key)) return undefined;
    return event.code !== '' ? event.code : event.key;
  }

  readonly onKeyDown = (event: KeyboardEvent): void => {
    const key = HeldKeys.keyOf(event);
    if (key !== undefined) this.down.add(key);
  };

  readonly onKeyUp = (event: KeyboardEvent): void => {
    const key = HeldKeys.keyOf(event);
    if (key === undefined) return;
    this.down.delete(key);
    this.armed.delete(key);
  };

  /** All keys count as released. */
  readonly release = (): void => {
    this.down.clear();
    this.armed.clear();
  };

  /** An answer command ran, or a step opened: the keys down now count until they are released. */
  arm(): void {
    for (const key of this.down) this.armed.add(key);
  }

  /** Whether a key that was down at the last answer command or step opening is still down. */
  get held(): boolean {
    return this.armed.size > 0;
  }

  /** Listens on `target` (capture, so no handler in between hides a key); returns the undo. */
  listen(target: Window): () => void {
    const onVisibility = () => {
      if (target.document.visibilityState === 'hidden') this.release();
    };
    target.addEventListener('keydown', this.onKeyDown, true);
    target.addEventListener('keyup', this.onKeyUp, true);
    target.addEventListener('blur', this.release);
    target.document.addEventListener('visibilitychange', onVisibility);
    return () => {
      target.removeEventListener('keydown', this.onKeyDown, true);
      target.removeEventListener('keyup', this.onKeyUp, true);
      target.removeEventListener('blur', this.release);
      target.document.removeEventListener('visibilitychange', onVisibility);
      this.release();
    };
  }
}

/** The keys of this webview: `start` listens, the cards arm it when a step opens. */
export const heldKeys = new HeldKeys();
