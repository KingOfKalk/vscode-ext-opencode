// A new session of a default review mode "per change" (SPEC-CHG-11, FR-CHG-12; #360). The session
// is created without metadata; once the store knows its record (the switch needs it) it gets the
// mode with its rules in one `PATCH` (`ReviewModes.set`), before its chat editor opens. If the
// record does not arrive within `NEW_SESSION_WAIT_MS`, or the switch fails, nothing more is
// written: the user is told, and the picker shows "Per task" (`reviewOf`). Logs name the session
// ID only.
//
// No VS Code API here: the unit tests drive it with fakes and fake timers.
import type { Translate } from '../instance/messages';
import { notifyText } from '../ui/safeText';

/** How long a new session of a default "per change" waits for the store to know it. */
export const NEW_SESSION_WAIT_MS = 5000;

export interface KnowsSessions {
  session(id: string): unknown;
  onDidChange(listener: () => void): { dispose(): void };
}

/** Whether the store knows the session now, or does within `ms`; the listener goes either way. */
export function storeKnows(store: KnowsSessions, sessionID: string, ms: number): Promise<boolean> {
  if (store.session(sessionID)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      resolve(false);
    }, ms);
    const subscription = store.onDidChange(() => {
      if (!store.session(sessionID)) return;
      clearTimeout(timer);
      subscription.dispose();
      resolve(true);
    });
  });
}

export interface PerChangeDefaultDeps {
  store: KnowsSessions;
  /** Sets the session's review mode to "per change" (`ReviewModes.set`). */
  set(sessionID: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Shows a warning (`showWarningMessage`). */
  warn(message: string): void;
  log: { warn(message: string): void };
  t: Translate;
  /** `NEW_SESSION_WAIT_MS` by default. */
  waitMs?: number;
}

/** `SessionDeps.enterPerChange`: the mode for a new session, or a warning that it was not set. */
export function perChangeDefault(deps: PerChangeDefaultDeps): (sessionID: string) => Promise<void> {
  const { t } = deps;
  return async (sessionID) => {
    const known = await storeKnows(deps.store, sessionID, deps.waitMs ?? NEW_SESSION_WAIT_MS);
    const outcome = known
      ? await deps.set(sessionID)
      : { ok: false as const, error: t('The session did not arrive from OpenCode in time.') };
    if (outcome.ok) return;
    deps.log.warn(`Review mode perChange of new session ${sessionID} was not set`);
    deps.warn(
      t('The new session is not in review mode "Per change": {0}', notifyText(outcome.error)),
    );
  };
}
