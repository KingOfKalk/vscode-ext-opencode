// A focus the host asks for (issue 457): `focusInput` and the `run` action `focusNext`, which
// the host sends when it opens a chat editor (SPEC-SES-02 AC-1, SPEC-SES-04 AC-1, SPEC-PLAT-02).
// A chat editor that was hidden or new loads its page first (`retainContextWhenHidden` is off),
// so the request reaches the page a moment after the open: by then the user may have opened a
// Quick Pick or an input box (the Command Palette, F2 in the Sessions view). A focus moved into the
// page then takes the focus from it, and VS Code closes a Quick Pick or an input box that loses the
// focus.
// VS Code's own focus of a webview that loads checks the same (it does not focus one while
// something else has the focus), so the page does too:
//
// - The page has the focus (`document.hasFocus()`): the request applies at once.
// - It has not: the request waits for the focus to come to the page (the window's `focus`: VS Code
//   focuses the webview once it has loaded, or when the Quick Pick closes and gives the focus
//   back). A newer request replaces it; a pointer press in the page drops it, as the user chose
//   where the focus goes.

/** Applies the host's focus requests only while the page has the focus. */
export interface HostFocus {
  /** Runs `apply` now if the page has the focus, else once the focus comes to the page. */
  request(apply: () => void): void;
  /** Stops listening; a waiting request is dropped. */
  dispose(): void;
}

export function hostFocus(window: Window): HostFocus {
  let waiting: (() => void) | undefined;
  const onFocus = () => {
    const apply = waiting;
    waiting = undefined;
    apply?.();
  };
  const onPointerDown = () => {
    waiting = undefined;
  };
  window.addEventListener('focus', onFocus);
  // Capture: before the page's own handlers and before the press moves the focus.
  window.addEventListener('pointerdown', onPointerDown, true);
  return {
    request(apply) {
      if (window.document.hasFocus()) {
        waiting = undefined;
        apply();
      } else {
        waiting = apply;
      }
    },
    dispose() {
      waiting = undefined;
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pointerdown', onPointerDown, true);
    },
  };
}
