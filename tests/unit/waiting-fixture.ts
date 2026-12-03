// Helpers for the tests of the waiting signals (SPEC-SES-03 to -05, SPEC-PERM-07, SPEC-SUB-04):
// a session store filled with sessions and the events that make a session work, wait or end.
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { SessionStore } from '../../src/store/store';

export const ROOT = '/work/api';

export const newStore = (): SessionStore =>
  new SessionStore({ debug: () => undefined, warn: () => undefined });

let counter = 0;

/** An event as the stream delivers it. */
export function ev(type: string, data: Json = {}): ApiEvent {
  counter++;
  // The store takes the time of an event from `created`: the clock the test runs on.
  return { type, id: `evt_w${String(counter)}`, created: Date.now(), data, raw: { type, data } };
}

export interface SessionSpec {
  id: string;
  title?: string;
  updated?: number;
  parentID?: string;
  agent?: string;
  directory?: string;
  archived?: boolean;
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  /** The server's times of the last execution start and end. */
  busy?: number;
  idle?: number;
}

/** `GET /api/session` as the snapshot has it. */
export function sessionJson(spec: SessionSpec): Json {
  const updated = spec.updated ?? 10_000;
  return {
    id: spec.id,
    title: spec.title ?? spec.id,
    location: { directory: spec.directory ?? ROOT },
    time: {
      created: updated - 1000,
      updated,
      ...(spec.archived ? { archived: updated } : {}),
      ...(spec.busy === undefined ? {} : { busy: spec.busy }),
      ...(spec.idle === undefined ? {} : { idle: spec.idle }),
    },
    ...(spec.parentID === undefined ? {} : { parentID: spec.parentID }),
    ...(spec.agent === undefined ? {} : { agent: spec.agent }),
    ...(spec.outcome === undefined ? {} : { outcome: spec.outcome }),
  };
}

export function fill(
  store: SessionStore,
  sessions: SessionSpec[],
  extra: { active?: string[]; permissions?: Json[]; forms?: Json[] } = {},
): void {
  store.applySnapshot({
    sessions: sessions.map(sessionJson),
    active: Object.fromEntries((extra.active ?? []).map((id) => [id, { type: 'running' }])),
    permissions: extra.permissions ?? [],
    forms: extra.forms ?? [],
    messages: new Map(),
    inbox: new Map(),
  });
}

export const started = (store: SessionStore, id: string) =>
  store.applyEvent(ev('session.execution.started', { sessionID: id }));
export const succeeded = (store: SessionStore, id: string) =>
  store.applyEvent(ev('session.execution.succeeded', { sessionID: id }));
export const failed = (store: SessionStore, id: string) =>
  store.applyEvent(ev('session.execution.failed', { sessionID: id }));
export const interrupted = (store: SessionStore, id: string) =>
  store.applyEvent(ev('session.execution.interrupted', { sessionID: id }));

export const asks = (store: SessionStore, id: string, sessionID: string) =>
  store.applyEvent(
    ev('permission.asked', { id, sessionID, action: 'read', resources: ['.env'], source: {} }),
  );
export const answered = (store: SessionStore, id: string, sessionID: string) =>
  store.applyEvent(ev('permission.replied', { requestID: id, sessionID, reply: 'once' }));
export const question = (store: SessionStore, id: string, sessionID: string) =>
  store.applyEvent(
    ev('form.created', { form: { id, sessionID, title: 'Which one?', fields: [] } }),
  );
export const answeredForm = (store: SessionStore, id: string, sessionID: string) =>
  store.applyEvent(ev('form.replied', { id, sessionID }));
