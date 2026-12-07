// What the session commands do, without the VS Code API (SPEC-SES-02): create a session in the
// session root folder, and hand a session to whoever opens it. The unit tests drive both with fakes;
// the contract tests run `createSession` against a real OpenCode.
import type { ApiClient, CreateSessionBody } from '../api/client';
import { OpenCodeError } from '../api/errors';
import { str } from '../api/json';
import { type ReviewMode, withReview } from '../permissions/modes';

export type CreateOutcome =
  | { ok: true; id: string }
  /** OpenCode's own error type and message (SPEC-API-01), or the network error. */
  | { ok: false; type: string; message: string };

/**
 * `POST /api/session` with `location.directory` = the session root folder (SPEC-INST-12, FR-CON-12).
 * Model and agent are left to OpenCode's defaults (SPEC-CFG-07 adds the pickers later). Not retried:
 * a second POST would create a second session (SPEC-API-01). With `review` the session starts with
 * that review mode, written at creation (SPEC-CHG-11, FR-CHG-17.1); without it, it names none and
 * the default counts.
 */
export async function createSession(
  client: Pick<ApiClient, 'createSession'>,
  directory: string,
  review?: ReviewMode,
): Promise<CreateOutcome> {
  try {
    const created = await client.createSession({
      location: { directory },
      // The generated type of `Session.Metadata` has no fields; any JSON object is one.
      ...(review === undefined
        ? {}
        : { metadata: withReview({}, review) as NonNullable<CreateSessionBody['metadata']> }),
    });
    const id = str(created?.id);
    if (id === undefined) {
      return { ok: false, type: 'InvalidResponse', message: 'OpenCode returned no session ID.' };
    }
    return { ok: true, id };
  } catch (error) {
    if (error instanceof OpenCodeError) {
      return { ok: false, type: error.type, message: error.message };
    }
    return {
      ok: false,
      type: 'Error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * What to focus once the chat editor is open: the input box (the default), or what waits for the
 * user, the pending area (SPEC-SES-04, SPEC-PERM-07). The permission cards extend what `pending`
 * focuses. `keep` shows the chat editor and moves no focus: a click on a row of the Sessions view
 * leaves the focus in the list, like the Explorer (SPEC-SES-01).
 */
export type OpenTarget = 'input' | 'pending' | 'keep';

/** Opens the chat editor of a session. Resolves when it is open. */
export type SessionOpener = (sessionID: string, target?: OpenTarget) => void | Promise<void>;

/**
 * The seam between the Sessions view and the chat editor (SPEC-SES-02 "Open", SPEC-CHAT-01): the
 * view and the commands call `open`; the chat editor registers its `SessionOpener` when it exists.
 * Until then `open` reports that nobody can open the session, and the caller says nothing.
 */
export class SessionOpeners {
  private opener: SessionOpener | undefined;

  /** Replaces any earlier opener; dispose to remove it. */
  register(opener: SessionOpener): { dispose(): void } {
    this.opener = opener;
    return {
      dispose: () => {
        if (this.opener === opener) this.opener = undefined;
      },
    };
  }

  get available(): boolean {
    return this.opener !== undefined;
  }

  /** False if no chat editor is registered. */
  async open(sessionID: string, target?: OpenTarget): Promise<boolean> {
    if (!this.opener) return false;
    await this.opener(sessionID, target);
    return true;
  }
}
