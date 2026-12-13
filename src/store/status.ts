// The display status of a session (SPEC-API-06): one status per session, highest first. Counts and
// cascades do not use it but the server status (`busy` or `retry`), so a working session that waits
// for a permission counts as working and as waiting.
import type { ServerStatus, TurnOutcome } from './model';
import type { Flag } from './state';

export type DisplayStatus =
  | 'waiting-permission'
  | 'waiting-answer'
  | 'waiting-review'
  | 'working'
  | 'error'
  | 'cancelled'
  | 'interrupted'
  | 'done'
  | 'idle';

export const WAITING_STATUSES: readonly DisplayStatus[] = [
  'waiting-permission',
  'waiting-answer',
  'waiting-review',
];

export interface StatusInput {
  server: ServerStatus;
  /** The outcome of the last turn. */
  outcome: TurnOutcome | undefined;
  /** Pending permission requests that are not held for review. */
  pendingPermissions: number;
  pendingForms: number;
  /**
   * Pending edit requests held for review in review mode "per change" (SPEC-CHG-06, F10 of #18,
   * #359): "waiting for review", not "waiting for permission". Not counted in `pendingPermissions`.
   */
  heldEdits?: number;
  flags: ReadonlySet<Flag>;
}

export function displayStatus(input: StatusInput): DisplayStatus {
  // A request that is not a held edit (a shell command of the same session) still asks first.
  if (input.pendingPermissions > 0) return 'waiting-permission';
  if (input.pendingForms > 0) return 'waiting-answer';
  // A held edit (#359), or set by the review manager while the session has unresolved changes
  // (SPEC-CHG-06).
  if ((input.heldEdits ?? 0) > 0 || input.flags.has('review')) return 'waiting-review';
  if (input.server === 'busy' || input.server === 'retry') return 'working';
  // Set after an instance end (SPEC-INST-07, instance/recovery.ts). Before the outcome: a killed
  // turn leaves the outcome of the turn before, which says nothing about this one.
  if (input.flags.has('interrupted')) return 'interrupted';
  if (input.outcome === 'failed') return 'error';
  if (input.outcome === 'interrupted') return 'cancelled';
  if (input.outcome === 'succeeded' && input.flags.has('unseen')) return 'done';
  return 'idle';
}
