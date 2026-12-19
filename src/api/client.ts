// The HTTP client of the OpenCode API (SPEC-API-01, ADR-2): the global `fetch`, Basic auth on every
// request, a 30 s timeout, one retry for `GET`, and `OpenCodeError` for every failure. The types
// of the requests come from the generated `schema.d.ts`; responses are read leniently (SPEC-API-08)
// and returned as plain JSON. No VS Code API here: the unit tests drive it with a fake `fetch`.
import { BUSY_ERROR, BusyError, errorMessage, errorType, OpenCodeError } from './errors';
import { isRecord, type Json, records, str } from './json';
import type { operations } from './schema';

/** Normal calls time out after this long (SPEC-API-01); the event stream has no timeout. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** A `GET` that failed is tried once more after this long (SPEC-API-01). */
export const RETRY_DELAY_MS = 1_000;
/** The page size of list calls; SPEC-API-10 loads history 50 messages at a time. */
export const PAGE_SIZE = 200;
export const HISTORY_PAGE_SIZE = 50;
/** Guards against a server that never stops giving a `next` cursor. */
const MAX_PAGES = 100;
/** The most sessions `sessions()` reads (review 1 of #342, N6): a list this long may lack some. */
export const MAX_SESSIONS = MAX_PAGES * PAGE_SIZE;

export type CreateSessionBody =
  operations['session.create']['requestBody']['content']['application/json'];
export type PromptBody = operations['session.prompt']['requestBody']['content']['application/json'];
export type CommandBody =
  operations['session.command']['requestBody']['content']['application/json'];
export type UpdateSessionBody =
  operations['session.update']['requestBody']['content']['application/json'];
export type PermissionReplyBody =
  operations['session.permission.reply']['requestBody']['content']['application/json'];
export type FormReplyBody =
  operations['session.form.reply']['requestBody']['content']['application/json'];
export type SyntheticBody =
  operations['session.synthetic']['requestBody']['content']['application/json'];

/**
 * The range and context of a turn diff (SPEC-CHG-01): `from` the user message that started the
 * turn (the newest one's turn without it), `to` a later user message whose turn ends the range,
 * `context` the lines around each change (an integer of 0 or more; without it, the whole file).
 */
export interface DiffQuery {
  from?: string;
  to?: string;
  context?: number;
}

/** The lists of `ApiClient.catalog`, as plain JSON records (NFR-COMP-02). */
export interface Catalog {
  models: Json[];
  providers: Json[];
  integrations: Json[];
}

/** What the client needs of the logger; `Logger` has both methods. */
export interface ApiLog {
  apiCall(method: string, route: string, status: number, ms: number): void;
  debug(message: string): void;
}

export interface ClientOptions {
  /** The origin of the instance, e.g. `http://127.0.0.1:4096` (`RunningInstance.url`). */
  origin: string;
  /** The `Authorization` header value (`RunningInstance.authorization`); never logged. */
  authorization: string;
  fetch?: typeof fetch;
  log?: ApiLog;
  timeoutMs?: number;
  retryDelayMs?: number;
  /**
   * A 401 means the instance was replaced (SPEC-API-01): the client stops and this asks the
   * instance manager's owner to resync. The call itself still fails with the 401.
   */
  onUnauthorized?: () => void;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  signal?: AbortSignal;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ApiClient {
  readonly origin: string;
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private stopped = false;
  /** Aborted by `stop`: ends every call in flight and the event stream. */
  private readonly lifetime = new AbortController();

  constructor(private readonly options: ClientOptions) {
    this.origin = options.origin;
    this.authorization = options.authorization;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  }

  /**
   * Ends the calls in flight (they fail with an `AbortError`), and every later call fails at once;
   * the owner replaces the client when the instance changes.
   */
  stop(): void {
    this.stopped = true;
    this.lifetime.abort();
  }

  /** The headers of a request, for the event stream which does its own fetch. */
  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: this.authorization, ...extra };
  }

  /**
   * One call. `GET` is tried once more after 1 s if it got no answer or a 5xx; `POST`, `PATCH`
   * and `DELETE` never are (SPEC-API-01). Resolves the decoded JSON body, or `undefined` for an
   * empty one (204).
   */
  async request(method: string, path: string, options: RequestOptions = {}): Promise<unknown> {
    const attempts = method === 'GET' ? 2 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.attempt(method, path, options);
      } catch (error) {
        const retryable =
          error instanceof OpenCodeError &&
          (error.status === 0 || error.status >= 500) &&
          error.type !== 'AbortError';
        if (attempt >= attempts || !retryable || this.stopped) throw error;
        await sleep(this.retryDelayMs);
      }
    }
  }

  private async attempt(method: string, path: string, options: RequestOptions): Promise<unknown> {
    if (this.stopped)
      throw new OpenCodeError(0, 'AbortError', 'The connection was closed.', undefined);
    const query = Object.entries(options.query ?? {}).filter(([, value]) => value !== undefined);
    const search =
      query.length === 0
        ? ''
        : `?${new URLSearchParams(query.map(([k, v]) => [k, String(v)])).toString()}`;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    this.lifetime.signal.addEventListener('abort', onAbort, { once: true });
    const started = performance.now();
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(this.origin + path + search, {
        method,
        headers: this.headers(
          options.body === undefined ? {} : { 'content-type': 'application/json' },
        ),
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      this.options.log?.apiCall(method, path, 0, performance.now() - started);
      if (this.stopped) {
        throw new OpenCodeError(0, 'AbortError', 'The connection was closed.', undefined);
      }
      if (timedOut) {
        throw new OpenCodeError(
          0,
          'TimeoutError',
          `No answer within ${String(this.timeoutMs / 1000)} s.`,
          undefined,
        );
      }
      if (options.signal?.aborted) {
        throw new OpenCodeError(0, 'AbortError', 'The call was cancelled.', undefined);
      }
      throw new OpenCodeError(
        0,
        'NetworkError',
        error instanceof Error ? error.message : String(error),
        undefined,
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      this.lifetime.signal.removeEventListener('abort', onAbort);
    }
    this.options.log?.apiCall(method, path, response.status, performance.now() - started);
    const body = decode(text);
    if (response.ok) return body;
    if (response.status === 401) this.options.onUnauthorized?.();
    const type = errorType(body) ?? `http.${String(response.status)}`;
    const message = errorMessage(body, response.statusText || `HTTP ${String(response.status)}`);
    // SPEC-CHG-07, FR-CHG-20: a session that works refuses stage, clear and commit with 409.
    if (type === BUSY_ERROR && response.status === 409) {
      throw new BusyError(message, body, isRecord(body) ? str(body.sessionID) : undefined);
    }
    throw new OpenCodeError(response.status, type, message, body);
  }

  /**
   * `GET /api/event`: the open SSE response body (SPEC-API-02). No timeout and no retry: the
   * stream's own watchdog and reconnect take over. Fails with an OpenCodeError on any status
   * other than 200 and on a network error.
   */
  async openEventStream(signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    if (this.stopped)
      throw new OpenCodeError(0, 'AbortError', 'The connection was closed.', undefined);
    const started = performance.now();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}/api/event`, {
        headers: this.headers({ accept: 'text/event-stream' }),
        // `stop` ends the stream too.
        signal: AbortSignal.any([signal, this.lifetime.signal]),
      });
    } catch (error) {
      this.options.log?.apiCall('GET', '/api/event', 0, performance.now() - started);
      throw new OpenCodeError(
        0,
        signal.aborted || this.stopped ? 'AbortError' : 'NetworkError',
        error instanceof Error ? error.message : String(error),
        undefined,
      );
    }
    this.options.log?.apiCall('GET', '/api/event', response.status, performance.now() - started);
    if (response.ok && response.body) return response.body;
    const body = decode(await response.text().catch(() => ''));
    if (response.status === 401) this.options.onUnauthorized?.();
    throw new OpenCodeError(
      response.status,
      errorType(body) ?? `http.${String(response.status)}`,
      errorMessage(body, response.statusText || `HTTP ${String(response.status)}`),
      body,
    );
  }

  // The routes of the API baseline (overview §4) that v0.2.0 uses. The later sub-issues add theirs.

  /** `GET /api/info`. */
  info(): Promise<unknown> {
    return this.request('GET', '/api/info');
  }

  /** `GET /api/session`: every session of the instance, root and child (SPEC-API-05), all pages. */
  async sessions(): Promise<Json[]> {
    const all: Json[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.request('GET', '/api/session', {
        query: { limit: PAGE_SIZE, cursor },
      });
      all.push(...records(isRecord(body) ? body.data : undefined));
      cursor = str(isRecord(body) && isRecord(body.cursor) ? body.cursor.next : undefined);
      if (cursor === undefined) break;
    }
    return all;
  }

  /**
   * `GET /api/session/{sessionID}`: the session record, as `GET /api/session` lists it; undefined
   * if the body has none. A deleted or unknown session is 404.
   */
  async session(sessionID: string): Promise<Json | undefined> {
    const data = dataOf(await this.request('GET', `/api/session/${encodeURIComponent(sessionID)}`));
    return isRecord(data) ? data : undefined;
  }

  /** `GET /api/session/active`: `{<sessionID>: {type: "running"}}`, the executions of this process. */
  async activeSessions(): Promise<Json> {
    const body = await this.request('GET', '/api/session/active');
    return isRecord(body) && isRecord(body.data) ? body.data : {};
  }

  /** `GET /api/permission/request`: all pending permission requests of the instance. */
  async permissionRequests(): Promise<Json[]> {
    return records(dataOf(await this.request('GET', '/api/permission/request')));
  }

  /**
   * `POST /api/session/{sessionID}/permission/{requestID}/reply` (SPEC-PERM-02, SPEC-SUB-03: the
   * route of the session that asked, also a child's). `message` goes with `reject` only. Never
   * retried; a request that is no longer pending is 404 `PermissionNotFoundError` (SPEC-PERM-08).
   */
  async replyPermission(
    sessionID: string,
    requestID: string,
    body: PermissionReplyBody,
  ): Promise<void> {
    await this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
      { body },
    );
  }

  /**
   * `GET /api/permission/saved?projectID=…`: the saved approvals of one project (SPEC-PERM-09), all
   * of them in one response, no pages (2.4.1–2.4.3, `saved-approvals`: 500 in one list). Without
   * `projectID` OpenCode lists those of the project of the location (the server's default one), so
   * the project is always named; an unknown one gives none. The approvals are
   * user content: the API log names the route only, never the query.
   */
  async savedApprovals(projectID: string, signal?: AbortSignal): Promise<Json[]> {
    return records(
      dataOf(await this.request('GET', '/api/permission/saved', { query: { projectID }, signal })),
    );
  }

  /**
   * `DELETE /api/permission/saved/{id}` (SPEC-PERM-09): one at a time, there is no bulk delete.
   * Never retried. 204 also for an ID that is gone (removed by another client) or never was
   * (2.4.1–2.4.3, `saved-approvals`).
   */
  async removeSavedApproval(id: string): Promise<void> {
    await this.request('DELETE', `/api/permission/saved/${encodeURIComponent(id)}`);
  }

  /**
   * `GET /api/location?location[directory]=…`: the project OpenCode files a directory under, as the
   * `projectID` of its sessions (2.4.1–2.4.3, `saved-approvals`); undefined if the body names none.
   */
  async projectOf(directory: string, signal?: AbortSignal): Promise<string | undefined> {
    const body = await this.request('GET', '/api/location', {
      query: { 'location[directory]': directory },
      signal,
    });
    return isRecord(body) && isRecord(body.project) ? str(body.project.id) : undefined;
  }

  /** `GET /api/form`: all pending forms and questions of the instance. */
  async forms(): Promise<Json[]> {
    return records(dataOf(await this.request('GET', '/api/form')));
  }

  /**
   * `POST /api/session/{sessionID}/form/{formID}/reply` with `{answer}` (SPEC-PERM-05, SPEC-SUB-03:
   * the route of the session that asked). Never retried. A wrong value or key is 400
   * `FormInvalidAnswerError` naming the field; an answered or dismissed form is 409
   * `FormAlreadySettledError`, an unknown one 404 `FormNotFoundError` (SPEC-PERM-08). The answer is
   * user content: the API log names the route only.
   */
  async replyForm(
    sessionID: string,
    formID: string,
    answer: FormReplyBody['answer'],
  ): Promise<void> {
    await this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply`,
      { body: { answer } },
    );
  }

  /**
   * `DELETE /api/session/{sessionID}/form/{formID}?message=<reason>` (SPEC-PERM-05): without a
   * reason the call is declined and the turn ends, with one the model gets it. Never retried; 409
   * and 404 as for `replyForm`. The reason is in the query, which the API log never writes.
   */
  async cancelForm(sessionID: string, formID: string, reason?: string): Promise<void> {
    await this.request(
      'DELETE',
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`,
      reason === undefined || reason === '' ? {} : { query: { message: reason } },
    );
  }

  /**
   * `GET /api/session/{sessionID}/message/{messageID}`: one message as the history lists it, or
   * undefined if the body has none. A pending shell request's message has its tool calls with
   * their decoded input (2.4.1–2.4.3, `probes-permissions` "SPEC-PERM-02 (#145): …"). The message
   * is user content: the API log names the route only.
   */
  async message(
    sessionID: string,
    messageID: string,
    signal?: AbortSignal,
  ): Promise<Json | undefined> {
    const body = await this.request(
      'GET',
      `/api/session/${encodeURIComponent(sessionID)}/message/${encodeURIComponent(messageID)}`,
      { signal },
    );
    const message = dataOf(body);
    return isRecord(message) ? message : undefined;
  }

  /** `GET /api/session/{sessionID}/message`: the latest page, newest first (SPEC-API-10). */
  async messages(sessionID: string, signal?: AbortSignal): Promise<Json[]> {
    return (await this.messagePage(sessionID, { signal })).messages;
  }

  /**
   * One page of the history, newest first: the latest, or the one `cursor` points to (SPEC-API-10).
   * `older` is the cursor of the next older page. OpenCode 2.4.x gives a `next` cursor on every
   * page, also on the last one (the next page is then empty), so only a full page has one
   * (`rendering` "lists the history newest first; `cursor.next` gives the next older page").
   */
  async messagePage(
    sessionID: string,
    options: { cursor?: string; signal?: AbortSignal } = {},
  ): Promise<{ messages: Json[]; older?: string }> {
    const body = await this.request(
      'GET',
      `/api/session/${encodeURIComponent(sessionID)}/message`,
      {
        query: { limit: HISTORY_PAGE_SIZE, cursor: options.cursor },
        signal: options.signal,
      },
    );
    const messages = records(dataOf(body));
    const next = str(isRecord(body) && isRecord(body.cursor) ? body.cursor.next : undefined);
    return next !== undefined && messages.length >= HISTORY_PAGE_SIZE
      ? { messages, older: next }
      : { messages };
  }

  /** `GET /api/session/{sessionID}/inbox`: the queued messages. */
  async inbox(sessionID: string, signal?: AbortSignal): Promise<Json[]> {
    const body = await this.request('GET', `/api/session/${encodeURIComponent(sessionID)}/inbox`, {
      signal,
    });
    return records(dataOf(body));
  }

  /**
   * What the provider check (SPEC-CFG-09) reads for the location `directory`: `GET /api/model`,
   * `GET /api/provider` and `GET /api/integration`. The lists are empty until the catalog of the
   * location has loaded (the first call starts that). The models are listed whether or not the
   * user is logged in; the `connections` of the integrations say which providers are. Not
   * `GET /api/credential`: it returns the secrets in clear text (SPEC-INST-03).
   */
  async catalog(directory: string, signal?: AbortSignal): Promise<Catalog> {
    const read = async (path: string) =>
      records(
        dataOf(
          await this.request('GET', path, { query: { 'location[directory]': directory }, signal }),
        ),
      );
    const [models, providers, integrations] = await Promise.all([
      read('/api/model'),
      read('/api/provider'),
      read('/api/integration'),
    ]);
    return { models, providers, integrations };
  }

  /**
   * `GET /api/mcp?location[directory]=…`: the MCP servers of the location as `{name, status, title?,
   * integrationID?}`, sorted by name (SPEC-CFG-08, #426 probes P1 to P3). `status` is an object
   * `{status, error?}`. The first read of a location starts its servers and lists none; the
   * `mcp.status.changed` events follow, so the Status view reads again on them. The `error` of a
   * failed server repeats command arguments, URLs, stderr and HTTP bodies and is not cut by
   * OpenCode: the caller cuts and redacts it. The API log names the route only, never the body.
   */
  async mcpServers(directory: string, signal?: AbortSignal): Promise<Json[]> {
    return records(
      dataOf(
        await this.request('GET', '/api/mcp', {
          query: { 'location[directory]': directory },
          signal,
        }),
      ),
    );
  }

  /**
   * `GET /api/agent?location[directory]=…`: the agents of the location, with `mode` and `hidden`
   * (SPEC-CFG-07, 2.4.1–2.4.3 `probes-instance` "SPEC-CFG-07 (P8)…"). Empty until the catalog of
   * the location has loaded (`agent.updated` announces it).
   */
  async agents(directory: string, signal?: AbortSignal): Promise<Json[]> {
    return records(
      dataOf(
        await this.request('GET', '/api/agent', {
          query: { 'location[directory]': directory },
          signal,
        }),
      ),
    );
  }

  /**
   * `GET /api/config?location[directory]=…`: the config documents of the location, lowest priority
   * first, as `{type: "document", path, info}` (`info.permissions`, `info.agents`,
   * `info.default_agent`), and its config directories as `{type: "directory", path}` (2.4.1–2.4.3,
   * `probes-per-change` P3). The body is the list itself. Review mode "per change" reads it to tell
   * a loaded agent catalog from one that is not, and for the default agent (perChange.ts). The
   * documents are user content: the API log names the route only, never the body.
   */
  async config(directory: string, signal?: AbortSignal): Promise<Json[]> {
    return records(
      await this.request('GET', '/api/config', {
        query: { 'location[directory]': directory },
        signal,
      }),
    );
  }

  /**
   * `GET /api/fs/find?query=…&limit=…&location[directory]=…`: files and folders of the location
   * whose relative path matches `query` (fuzzy, case-insensitive), best first, as `{path, type}`;
   * a folder's path ends with `/` (SPEC-CHAT-09, probe P9 in `probes-instance`). It ignores
   * `.gitignore`, `files.exclude` and hidden files: the caller filters (chat/mentions.ts). A query
   * of 100,000 characters is refused with 431, so the caller caps it.
   */
  async findFiles(
    directory: string,
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<Json[]> {
    return records(
      dataOf(
        await this.request('GET', '/api/fs/find', {
          query: { 'location[directory]': directory, query, limit: String(limit) },
          signal,
        }),
      ),
    );
  }

  /**
   * `POST /api/session/{sessionID}/model` with `{model: {providerID, id, variant?}}` (SPEC-CFG-07):
   * 204. OpenCode checks nothing, so the caller offers only models that are usable; the turn after
   * a model that is not fails with `provider.no-route`. Applies from the next model step. Never
   * retried.
   */
  async switchModel(
    sessionID: string,
    model: { providerID: string; id: string; variant?: string },
  ): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/model`, {
      body: { model },
    });
  }

  /**
   * `POST /api/session/{sessionID}/agent` with `{agent}` (SPEC-CFG-07): 204, also for a name that
   * does not exist (the next turn then fails with "Agent not found"), so the caller offers only
   * the agents of the list. Applies from the next model step. Never retried.
   */
  async switchAgent(sessionID: string, agent: string): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/agent`, {
      body: { agent },
    });
  }

  /** `POST /api/session`: the new session record. */
  async createSession(body: CreateSessionBody): Promise<Json | undefined> {
    const created = dataOf(await this.request('POST', '/api/session', { body }));
    return isRecord(created) ? created : undefined;
  }

  /** `POST /api/session/{sessionID}/prompt`: the inbox item. Never retried (SPEC-API-01). */
  async prompt(sessionID: string, body: PromptBody): Promise<Json | undefined> {
    const sent = dataOf(
      await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/prompt`, { body }),
    );
    return isRecord(sent) ? sent : undefined;
  }

  /**
   * `DELETE /api/session/{sessionID}/inbox/{inboxID}` (SPEC-CHAT-05): removes a queued or held
   * message. Never retried. 204 also for an item that was delivered already or never existed, then
   * without an event (2.4.1–2.4.3, probe P3): only `session.inbox.cancelled` says it was removed.
   */
  async cancelInbox(sessionID: string, inboxID: string): Promise<void> {
    await this.request(
      'DELETE',
      `/api/session/${encodeURIComponent(sessionID)}/inbox/${encodeURIComponent(inboxID)}`,
    );
  }

  /**
   * `PATCH /api/session/{sessionID}/inbox/{inboxID}` `{delivery: "steer"}` (SPEC-CHAT-07, "Send
   * queue now"): on an idle session it starts one execution that delivers this item first, then
   * every other held item, oldest first (probe P1). Never retried; 409 for an item that is not held
   * (delivered, never existed) or is steered already.
   */
  async steerInbox(sessionID: string, inboxID: string): Promise<void> {
    await this.request(
      'PATCH',
      `/api/session/${encodeURIComponent(sessionID)}/inbox/${encodeURIComponent(inboxID)}`,
      { body: { delivery: 'steer' } },
    );
  }

  /**
   * `GET /api/command?location[directory]=…` (SPEC-CHAT-08, F5): the commands of the location as
   * `{name, description?}`, nothing else (no source, no template). Empty until the catalog of the
   * location has loaded (the first call starts that; `command.updated` announces it).
   */
  async commands(directory: string, signal?: AbortSignal): Promise<Json[]> {
    return records(
      dataOf(
        await this.request('GET', '/api/command', {
          query: { 'location[directory]': directory },
          signal,
        }),
      ),
    );
  }

  /**
   * `POST /api/session/{sessionID}/command` `{name, text, files?, agents?, delivery?}` (SPEC-CHAT-08,
   * F4): OpenCode renders the command's template with `text` as its arguments and sends it like a
   * prompt; 204 without a body. An unknown name is 404 `CommandNotFoundError`. Never retried.
   */
  async command(sessionID: string, body: CommandBody): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/command`, { body });
  }

  /** `POST /api/session/{sessionID}/interrupt`. */
  async interrupt(sessionID: string): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/interrupt`);
  }

  /**
   * `POST /api/session/{sessionID}/compact`: a manual compaction, which steers (runs at the next
   * step boundary, or now when idle). Never retried, like a prompt.
   */
  async compact(sessionID: string): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/compact`, {
      body: {},
    });
  }

  /** `PATCH /api/session/{sessionID}`: rename, metadata, archive. */
  async updateSession(sessionID: string, body: UpdateSessionBody): Promise<void> {
    await this.request('PATCH', `/api/session/${encodeURIComponent(sessionID)}`, { body });
  }

  /**
   * `DELETE /api/session/{sessionID}` (204, SPEC-SES-02): the session, every session below it and
   * its messages; a session that works is interrupted first. Never retried. An unknown or already
   * deleted session is 404 (`SessionNotFoundError`).
   */
  async deleteSession(sessionID: string): Promise<void> {
    await this.request('DELETE', `/api/session/${encodeURIComponent(sessionID)}`);
  }

  /**
   * `GET /api/session/{sessionID}/diff?from&to&context` (SPEC-CHG-01): one `FileDiff.Info` per file
   * the turn (or range) changed, `{file, status, additions, deletions, patch}`, sorted by path in
   * byte order; `file` is relative to the Git root (2.4.1–2.4.3, `probes-review` P1 to P3). The
   * patches of one call share a 10 MB cap. `from` must be a user message: an assistant message is
   * 400, an unknown one 404 `MessageNotFoundError`. The patches are user content: the API log names
   * the route only, never the query or the body.
   */
  async sessionDiff(sessionID: string, query: DiffQuery, signal?: AbortSignal): Promise<Json[]> {
    return records(
      dataOf(
        await this.request('GET', `/api/session/${encodeURIComponent(sessionID)}/diff`, {
          query: {
            from: query.from,
            to: query.to,
            context: query.context === undefined ? undefined : String(query.context),
          },
          signal,
        }),
      ),
    );
  }

  /**
   * `POST /api/session/{sessionID}/revert/stage` `{messageID, files}` (SPEC-CHG-07): restores the
   * files of the session's steps from `messageID` on and answers the `Session.Revert`
   * `{messageID, snapshot?, files}`; staging again moves the boundary (P6). Never retried. 409
   * `BusyError` while the session works, 404 for an unknown message.
   */
  async revertStage(sessionID: string, messageID: string, files = true): Promise<Json | undefined> {
    const staged = dataOf(
      await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, {
        body: { messageID, files },
      }),
    );
    return isRecord(staged) ? staged : undefined;
  }

  /**
   * `DELETE /api/session/{sessionID}/revert` (SPEC-CHG-07, FR-CHG-05): puts the files of the
   * staged revert back, over the user's edits to them (P7); 204, also with nothing staged. Never
   * retried. 409 `BusyError` while the session works.
   */
  async revertClear(sessionID: string): Promise<void> {
    await this.request('DELETE', `/api/session/${encodeURIComponent(sessionID)}/revert`);
  }

  /**
   * `POST /api/session/{sessionID}/revert/commit` (SPEC-CHG-07): drops the messages from the
   * boundary on and keeps the files (P7); 204, also with nothing staged. Never retried. 409
   * `BusyError` while the session works.
   */
  async revertCommit(sessionID: string): Promise<void> {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/revert/commit`);
  }

  /**
   * `POST /api/session/{sessionID}/synthetic` `{text, resume?, delivery?}` (SPEC-CHG-05): a note
   * for the model. With `resume: false` on an idle session it waits in the inbox and starts no
   * turn; the next prompt's model request carries it once (P9). Answers the inbox item. Never
   * retried. The text is user content: the API log names the route only.
   */
  async synthetic(sessionID: string, body: SyntheticBody): Promise<Json | undefined> {
    const item = dataOf(
      await this.request('POST', `/api/session/${encodeURIComponent(sessionID)}/synthetic`, {
        body,
      }),
    );
    return isRecord(item) ? item : undefined;
  }

  /**
   * `[EXPERIMENTAL]` `POST /api/experimental/fs/watch?location[directory]=…` `{path}` (204,
   * SPEC-CHG-08): OpenCode sends `filesystem.changed` for that file for 24 hours; watching it again
   * resets the expiry (2.4.1–2.4.3, `probes-review` P10). `path` is relative to `directory`. Never
   * retried. The path is user content: the API log names the route only.
   */
  async watchFile(directory: string, path: string): Promise<void> {
    await this.request('POST', '/api/experimental/fs/watch', {
      query: { 'location[directory]': directory },
      body: { path },
    });
  }

  /** `[EXPERIMENTAL]` `DELETE /api/experimental/fs/watch?location[directory]=…` `{path}`: ends a `watchFile`. */
  async unwatchFile(directory: string, path: string): Promise<void> {
    await this.request('DELETE', '/api/experimental/fs/watch', {
      query: { 'location[directory]': directory },
      body: { path },
    });
  }
}

/** The `data` of a response body. */
function dataOf(body: unknown): unknown {
  return isRecord(body) ? body.data : undefined;
}

/** JSON if the text is JSON, else the text itself, else `undefined` for an empty body. */
function decode(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
