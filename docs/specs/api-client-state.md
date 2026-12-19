---
title: "Spec: API client, event stream and session store"
doc_type: spec
spec_id: SPEC-API
version: "0.1"
status: draft
author: KingOfKalk
created: 2026-11-29
updated: 2026-12-16
language: en
derived_from:
  prd: ../prd/prd-opencode-vscode-extension.md
  prd_version: "0.6"
traces: [FR-CON-04, FR-CON-05, FR-CON-13, FR-SES-04, FR-SES-05, NFR-COMP-02, NFR-COMP-03, NFR-REL-01, NFR-PERF-01, NFR-PERF-02]
relates_to: [overview.md, instance-lifecycle.md, adr/api-client.md, state-machines.md]
---

# Spec: API client, event stream and session store

All OpenCode traffic goes through one API client in the extension host. One session store holds the state every view renders. Views never call OpenCode directly.

The connection state, the event stream with its resync, the session display status and the states of an answer and its parts as the code builds them, with what the user sees in each: [state-machines.md](state-machines.md#5-connection-state).

## SPEC-API-01 HTTP client

**Traces:** NFR-COMP-02, NFR-SEC-02

- Thin hand-written client over the global `fetch` of the extension host's Node runtime (Node 20 in VSCode 1.95, ADR-4), see ADR-2. Base URL from SPEC-INST-03, header `Authorization: Basic base64("opencode:" + password)` on every request.
- Types are generated from the OpenAPI document of the pinned version (`/openapi.json` of the running 2.4.1 binary) with `openapi-typescript` as TypeScript types only: `src/api/schema.d.ts`, made by `npm run api-types` and committed; the `Contract` job fails if it differs from a fresh run. No runtime schema validation; responses are decoded leniently (SPEC-API-08).
- List calls page with `limit` and `cursor` (`{data, cursor: {next}}`): the client asks for 200 per page and follows `cursor.next` until it is empty (`GET /api/session`); history pages hold 50 messages (SPEC-API-10).
- Timeouts: 30 s for normal calls; none for the SSE stream. No automatic retry for non-idempotent calls (`POST`, `PATCH`, `DELETE`); `GET` retries once after 1 s.
- Errors are mapped to `OpenCodeError { status, type, message, raw }`, where `type` is taken from the body (`_tag`, `type` or `name`, first present). Callers show `message` to the user and log `raw` at debug level.
- HTTP 401 means the instance was replaced; the client stops (calls in flight end, later calls fail at once) and the connection asks the instance manager (SPEC-INST-06): if it has a new instance, the connection follows it; if it is the same one, the manager ends it and restarts it like after a crash (back-off, Failed after 3 within 2 minutes), so a 401 never loops.

**Acceptance criteria**

- AC-1 Given OpenCode returns 409 with `{"_tag":"SessionBusyError","message":"..."}`, then the caller receives `type = "SessionBusyError"` and the message.
- AC-2 Given a response with extra unknown fields, then decoding succeeds and the known fields are used.

## SPEC-API-02 Event stream

**Traces:** FR-CON-05, FR-SES-05, NFR-COMP-03

- One `GET /api/event` SSE connection per instance, parsed line by line (`event:`, `data:`, `id:`), each `data` as one JSON event `{id, created, type, data}`; the payload is `data`, and `data.sessionID` names the session (2.4.1–2.4.3, `baseline` "streams a turn with reasoning, text, usage and a durable history"). Events that are saved by OpenCode also carry `durable: {aggregateID, seq, version}`; deltas, `usage.updated` and `tool.progress` do not.
- OpenCode sends a `server.connected` event (`data: {}`) on connect and a heartbeat about every 15 s, as the SSE comment `: heartbeat`; a comment counts as data for the 45 s rule (2.4.1, observed with a raw `GET /api/event`). If no event or heartbeat arrives for 45 s, the client treats the stream as dead and reconnects.
- Reconnect back-off: 0.5 s, 1 s, 2 s, 4 s, then every 8 s. It starts over only after a successful resync, not when an event arrives: a server whose snapshot routes keep failing is asked every 8 s, not every 0.5 s. A line or message above 32 MB ends the stream like any other failure.
- The stream has no replay. Every (re)connect is followed by a resync (SPEC-API-05). Live deltas missed during a gap are not recovered; the durable messages fetched by the resync replace them.

**Acceptance criteria**

- AC-1 Given the stream is connected, when no data arrives for 45 s, then the client reconnects and a resync runs.
- AC-2 Given two clients on the same instance (extension and a TUI connected via `--server`), when the TUI renames a session, then the new title shows in the Sessions view within 1 s (FR-SES-05).

## SPEC-API-03 Event mapping

**Traces:** FR-SES-04, FR-SES-05, NFR-COMP-02

The store reduces events by type. All events carry `sessionID` where they concern a session; events of all sessions (parents and children) arrive on the one stream.

| Event types (v2.4.x) | Store effect |
| --- | --- |
| `session.created`, `session.renamed`, `session.deleted`, `session.archived`, `session.forked`, `session.moved`, `session.metadata.updated`, `session.permissions` | Upsert or remove the session record |
| `session.execution.started`; `session.execution.succeeded`, `.failed`, `.interrupted`; `session.retry.scheduled` | Server status: `busy` from the start, `idle` from a terminal event, `retry` from a scheduled retry until the next step event. `session.status` and `session.idle` are in the event schema, but 2.4.1–2.4.3 do not send them (`baseline` "streams a turn with reasoning, text, usage and a durable history") |
| `session.execution.started`, `.succeeded`, `.failed`, `.interrupted` | Turn outcome; drives done, error, cancelled |
| `session.step.started`, `.first-token`, `.streamed`, `.ended`, `.failed` | Step lifecycle, timings, tokens, files changed (`step.ended.files`, `step.failed.files`); `.ended` and `.failed` with files also go to the review index of their session's turn (a stopped step keeps what it wrote; SPEC-CHG-01, v0.5.0), and each such step is reported with the change (`StoreChange.stepped`) for the guard of open editors (SPEC-CHG-08, #231) |
| `session.text.started`, `.delta`, `.ended`; `session.reasoning.*` | Streaming text and reasoning parts. `ordinal` counts per kind within the assistant message (text 0, reasoning 0), `.ended` carries the whole text |
| `session.tool.input.started`, `.delta`, `.ended`; `session.tool.called`, `.progress`, `.success`, `.failed` | Tool call parts (incl. `subagent`, `todowrite`) |
| `session.usage.updated` | Session tokens and cost, as totals of the session (set, not added) |
| `session.inbox.enqueued`, `.delivered`, `.cancelled`, `.delivery.changed` | Queued user messages. A delivered user item is the user message, with the inbox ID as message ID: the store creates it from the enqueued item. A delivered user or synthetic item starts a turn of the review index unless one runs (a steered message belongs to it); the end of the execution ends it (SPEC-CHG-01, v0.5.0) |
| `session.compaction.started`, `.delta`, `.ended`, `.failed` | Compaction progress |
| `session.agent.selected`, `session.model.selected` | Active agent and model |
| `permission.asked`, `permission.replied` (a reject is `reply: "reject"`) | Pending permission requests |
| `form.created`, `form.replied`, `form.cancelled` | Pending questions and forms |
| `mcp.status.changed` | MCP server status (SPEC-CFG-08): `{server}` and the `location` only, no status; the store reports it as a change of kind `mcp` (nothing of it is kept) and the Status view's reader reads `GET /api/mcp` again, once per burst, while the view is shown. Sent for every state change of every server (also `disabled`, the start as `pending`, a server that dies later) and after a change of the user config; not for a remote server that goes away (stays `connected`). The first read of a location (of `/api/mcp`, `/api/provider`, `/api/agent` and others, not `/api/session`) starts its servers and lists none; the events follow after 0.2 to 0.4 s (2.4.1, 2.4.6, 2.5.1; `probes-status` P2) |
| `model.updated`, `provider.updated`, `integration.updated`, `models-dev.refreshed`, `credential.updated`, `credential.switched` | Nothing is kept; the store reports a change of kind `catalog`, and the provider check reads the catalog again (SPEC-CFG-09) |
| `session.revert.staged`, `.cleared`, `.committed` | The session's staged revert (`SessionRecord.revert`); a commit drops it, the messages and the review index's turns from its boundary `to` on (SPEC-CHG-07, v0.5.0) |
| `filesystem.changed` | The changed path and its kind (`add`, `change`, `unlink`), as a change of kind `filesystem` for the guard of open editors; OpenCode sends it only for watched files (SPEC-CHG-08, v0.5.0, #231) |
| `session.instructions.updated` | One quiet notice in an open session's messages when it has a `text` (v0.8.0, #391; SPEC-CFG-04): an `other` message `type: "system"` under an ID of its own (the event names none), without the text; the history's `system` message replaces it on a reload; the first turn's event (no `text`) and a replayed event add none. `{sessionID, delta: {<section>: <SHA-256> \| "removed"}, text?}`: the first turn of every session lists each section of its system prompt without `text`; a changed instruction file sends `delta: {"core/instructions": …}` and the `text` the model gets as a `<system-update>` user message, which is also a message `type: "system"` (`description: "Instructions updated: core/instructions"`, `metadata: {notice: "instructions", instructionSources: ["core/instructions"]}`) of `GET /api/session/{id}/message` (2.4.1–2.4.3, `probes-instructions` "P2 …"; SPEC-CFG-04) |
| anything else | Ignored, logged once per type at debug level |

The exact payload fields are taken from the generated types of the pinned version; the mapping above is covered by contract tests (SPEC-DIST-04). 2.4.1–2.4.3 have no `session.updated`, `session.message`, `session.message.content.updated`, `session.usage.recorded` or `permission.rejected` (`baseline` "documents every route of the API baseline and every mapped event type in /openapi.json"): durable messages come from the `.ended` events of their parts and from `GET /api/session/{sessionID}/message`.

Unmapped events that 2.4.1–2.4.3 do send (`session.viewed`, `session.synthetic`, ...) are "anything else": logged once per type at debug. The types of this table that later sub-issues reduce (compaction, MCP, catalog changes) are ignored without a log line until then.

## SPEC-API-04 Connection state

**Traces:** FR-CON-04, FR-CON-13

- States: `connecting`, `connected`, `disconnected`, `error`.
  - `connecting`: instance starting or the event stream reconnecting.
  - `connected`: instance Running and stream open after a successful resync.
  - `disconnected`: instance Idle (not started yet) or Stopped, or no connection for 30 s.
  - `error`: instance Failed or workspace untrusted; carries the reason. The Status Bar item shows the reason `untrusted` as "restricted" without the error colour (SPEC-SES-03); the state value stays `error`.
- After 30 s in `connecting`, the state becomes `disconnected` (the 30 s start anew when the instance changes state, when a new instance is attached and on "Retry"; a dropped stream starts them too) and a "Retry" action appears (Status Bar tooltip, Sessions view welcome content, open chat editors). Automatic attempts continue every 8 s in the background; "Retry" forces an immediate attempt, including an instance restart if the process is gone.
- The state is published to the Status Bar item (SPEC-SES-03) and to every chat editor (SPEC-CHAT-02).

**Acceptance criteria**

- AC-1 Given the stream drops and every reconnect fails, then the Status Bar shows "connecting" for 30 s, then "disconnected" with a Retry action.
- AC-2 Given the state is `disconnected`, when the user clicks Retry and the instance is reachable, then the state becomes `connected` after the resync.

## SPEC-API-05 Resync

**Traces:** FR-CON-05, FR-SES-05, NFR-REL-01

After every (re)connect, in this order:

1. Open the event stream and buffer incoming events.
2. Fetch in parallel: `GET /api/session` (all sessions of the instance; filter roots and children client-side by `parentID`), `GET /api/session/active`, `GET /api/permission/request` (all pending permissions), `GET /api/form` (all pending forms).
3. For each session with an open chat editor: `GET /api/session/{sessionID}/message` (latest page) and `GET /api/session/{sessionID}/inbox`.
4. Replace the store's server-derived state with the snapshot, keeping client-only state (review state, unattended flag, interrupted flag, unsent input).
5. Apply the buffered events in order (dedupe by event `id`), then switch to live reduction. The replay is safe without a time filter: every reducer sets absolute state (totals, `.ended` texts, last status), and the deltas of a step in flight are not in the snapshot, because OpenCode saves a part when it ends (2.4.1, a message read during a stream has empty text parts).
6. Withdraw prompts for permissions and forms that are no longer pending (FR-PERM-10).

- Unsent input lives in the webview (SPEC-CHAT-06) and is never touched by a resync.
- Only sessions with an open chat editor (registered with the store) keep messages and parts: events of other sessions update their record, status, permissions and forms, and a chat editor loads the history when it opens. The open sessions are read when the snapshot is applied, so an editor that opened during the resync is fetched too. Events of a session whose history is on its way are held and replayed over it, so a turn that starts meanwhile is not lost.
- Sessions without an open chat editor keep no history across a resync (SPEC-API-07). A user message that was delivered without its enqueued item being known (it came in before the stream opened) makes the connection fetch that session's history again.
- A turn that ends during the disconnect (the session was working before the snapshot, is idle with outcome `succeeded` after it) ends as "done" like any other (SPEC-API-06).

**Acceptance criteria**

- AC-1 Given the user typed text in a chat editor, when the connection drops and comes back, then the text is still in the input box.
- AC-2 Given a permission request was answered in another client during a disconnect, when the resync finishes, then the extension no longer shows that request.
- AC-3 Given a turn finished during a disconnect, then after the resync the chat editor shows the final answer.

## SPEC-API-06 Session status

**Traces:** FR-SES-04, FR-SES-08, FR-UI-08

The store derives one display status per session (glossary "Session status"), highest first. The review row is a held edit request ("per change", #359) or the client flag `review` (`setFlag`, set by the task result in "per task", #235); the interrupted row is the client flag of the session recovery of SPEC-INST-07. "interrupted" goes before "error" and "cancelled": after an instance end the record still has the outcome of the turn before (SPEC-INST-07), which says nothing about the turn that was cut off. A new turn or message clears it.

| Display status | Condition |
| --- | --- |
| waiting for permission | at least one pending permission request for the session that is not an edit held for review |
| waiting for answer | at least one pending form for the session |
| waiting for review | at least one pending edit request held for review ("per change"), or the review manager has unresolved changes (SPEC-CHG-06) |
| working | server status `busy` or `retry` |
| interrupted | client flag from SPEC-INST-07 (set after an instance end, cleared by the next turn or message) |
| error | last turn outcome `failed` |
| cancelled | last turn outcome `interrupted` by the user or by a stop command |
| done | last turn outcome `succeeded` and the chat editor has not been the active editor since |
| idle | otherwise |

- **Counts and cascades use the server status, not the display status:** a session counts as "working" (FR-UI-08), as a running subagent, and as a target of cancel cascades and stop confirmations while its server status is `busy` or `retry`, even if its display status is a waiting status. "Waiting for the user" counts use the three waiting statuses. So a busy session waiting for permission counts in both.
- Statuses of child sessions are derived the same way; a parent additionally exposes `runningChildren` (SPEC-SUB-04).

**Acceptance criteria**

- AC-1 Given a working session with a pending permission, then its status is "waiting for permission".
- AC-2 Given a session finished while its chat editor was in a background tab, then it shows "done" until the user activates the tab, then "idle".
- AC-3 Given "per change", a held edit request and no other request of the session, then its status is "waiting for review"; with a shell request of the same session pending too, "waiting for permission" (F10 of #18, #359).

## SPEC-API-07 Several sessions and clients at once

**Traces:** FR-SES-04, NFR-COMP-03

- The store holds any number of sessions; events are routed by `sessionID`. Streaming in one session never blocks another.
- The extension makes no assumption that it is the only client: it never caches server state across a resync, sends prompts through `POST .../prompt` (OpenCode's inbox orders concurrent prompts), and treats permission and form replies from others as normal events.

**Acceptance criteria**

- AC-1 Given three sessions streaming at once, then each chat editor shows only its own output and all three statuses update independently.

## SPEC-API-08 Lenient decoding and unknown content

**Traces:** NFR-COMP-02

- Events and responses are plain JSON objects. Each reducer reads only the fields it needs, with defaults for missing optional fields. A missing required field drops that one event and logs a warning with the event type; the stream continues.
- Unknown event types: ignored (SPEC-API-03).
- Unknown message parts or tool names: stored as `{kind: "unknown", type, raw}` and rendered by the generic block in SPEC-CHAT-04 (type name, collapsed JSON).

**Acceptance criteria**

- AC-1 Given an event `{"type":"session.future.thing", ...}`, then nothing fails and the log has one debug line.
- AC-2 Given a tool call with tool name `newtool`, then the chat editor shows a generic tool block "newtool" with its input and output.

## SPEC-API-09 Keeping displayed content

**Traces:** NFR-REL-01

- Durable content (messages, parts, tool results) is stored by OpenCode in its DB and survives any crash.
- Live-only content: text, reasoning and tool-input deltas of a step that has not ended. The store keeps the accumulated delta text per part. If the instance ends while a part is still streaming (the instance manager reports Restarting, Stopped or Failed), the store keeps that text, marks the part and its message `incomplete` and sets every server status to idle; a resync keeps the longer of the streamed and the saved text, and keeps a half answer that was never saved. If only the stream dropped (the instance runs on), deltas were missed: the text streamed so far is dropped, because appending later deltas to it would glue text ("Hel" + "ld" for "Hello world"), and the part is marked `gap` until its `.ended` event brings the whole text (**version difference, #427, #444:** from 2.4.5 on the snapshot already holds the text streamed so far, so nothing before it is missing: the part keeps that text without `gap`; as the missed deltas leave unknown which buffered deltas it holds, the part is marked `gap` after all when a buffered delta could be one of them, see "How v1.0.0 builds it" below). A part that is first seen as a delta, or in a history read mid-step, is `gap` too (**version difference, #427:** from 2.4.5 on, [opencode#68097](https://github.com/anomalyco/opencode/pull/68097), a history read mid-step holds the text streamed so far, so the part has that text and no `gap`; the replay skips the deltas held while the history was read that the read already holds (#444, "How v1.0.0 builds it" below); contract `store` "keeps no messages of a session without an editor, and loads its history, marked as having a gap, when the editor opens mid-turn", 2.4.1 against 2.4.6 and 2.5.1); after the resync it is shown under the durable history with the note "Incomplete: OpenCode stopped before this was saved." until the session receives a new message. Then only the note goes: the answer stays ended (no streaming state, no busy state, Thinking collapsed) and a resync still keeps it if it was never saved.
- **How v1.0.0 builds it** (#444; `src/store/overlap.ts`, `SessionStore.replay` and `heldDeltas` in `src/store/store.ts`, `countStreamed`, `replaceMessages`, `dropHeldText` and `mergeText` in `src/store/state.ts`, `countStreamed` in `src/store/reduce.ts`, the replays in `src/api/connection.ts`): from 2.4.5 on ([opencode#68097](https://github.com/anomalyco/opencode/pull/68097)) OpenCode keeps, per running answer, the text of its open text part as broadcast so far: set empty at the part's start, extended by each batch of deltas (one batch every 100 ms) right after the batch is published, never before, and cleared at its end (`packages/core/src/session/runner/publish-stream-event.ts` lines 108, 271–277, 281, 463 and 470, `live-text.ts`; the same lines in v2.4.5 and v2.5.1); every history read puts it on the last text part (`packages/core/src/session/store.ts` lines 205, 210, 255 and 261). Reasoning gets no such text (line 282) and tool-input deltas are not published at all (lines 283–296), so in a read mid-step their parts stay empty and keep `gap`. A read therefore holds a run of whole deltas, and the events that waited while it was read (a history load, a resync's buffer) begin with the deltas it holds. To know where they begin, the store counts, for every session the stream brings (also one without a chat editor), how many characters each text or reasoning part brought since its `.started`: one number per part in flight, no text; dropped at its `.ended`, at the end of the execution, with the session, at the end of the instance and at a resync. `replaceMessages` notes each part that still streams with the text of the read, with that count; `SessionStore.replay` reduces the waiting events and skips exactly the deltas after the count that the read holds (from 0 if the part's `.started` is among the waiting events). Where the start is not known (a part whose `.started` the window never saw, or a resync, after which missed deltas make the count wrong) nothing is guessed: if no count of the first replayed deltas can end the text of the read, none is held and all are appended; if one can (they are held, or repeat its end by chance, which text cannot tell apart), the part's text goes and it is marked `gap` until `.ended`, as up to 2.4.4. The same happens when the deltas do not fit the text from the count (`dropHeldText`, a debug line with the number of deltas). So no text shows twice and none is hidden; the text of a resync's snapshot stays without `gap` unless such a fallback marks it. Up to 2.4.4 the read of an open part is empty and nothing changes. Not covered: a delta that reaches the window only after the answer of the read (the event stream and the read are two connections) would still show twice until `.ended`; a part read before its first batch of deltas is published, or whose start is not known, shows `gap` until `.ended`. Tests: `tests/unit/store-replay.test.ts` (the editor opened mid-answer with 0, 1 and n held deltas, some held and the rest not, none held, a repeat of the end by chance, a repeat partly held, fewer deltas than the read holds, deltas that do not fit, a read shorter than the count, an editor open from the start, a part started during the read, 100,000 characters in 1,000 deltas, an empty read, reasoning, a part that ended; an unknown start with 0 deltas, none that can end the read, "count: 10" and "0", " items", "ha" and "ha", "!", n held; a resync with 0, 1 and n buffered deltas, a part started after the reconnect, an empty snapshot, the instance ending before `.ended`; the count for 0, 1 and 50 sessions, its drops, and a part of 10,000 deltas), `tests/unit/connection.test.ts` ("a read that holds the text streamed so far"), contract `store` "shows each character once when the editor opens mid-turn and deltas come while the history is read" and "never shows text twice after a reconnect mid-turn: buffered deltas the snapshot may hold make a gap" (2.4.1, 2.4.6 and 2.5.1).
- If the extension host crashes, the webview's own state (SPEC-CHAT-06) holds the rendered history of the open chat editors, so the restored editor shows it at once, then replaces it with the resynced history.

**Acceptance criteria**

- AC-1 Given an answer is half streamed, when the OpenCode process is killed, then after the automatic restart the half answer is still visible, marked incomplete.

## SPEC-API-10 Delivery to views

**Traces:** NFR-PERF-01 (guideline), NFR-PERF-02 (guideline)

- Store changes for a chat editor are coalesced and posted as one `patch` message at most every 50 ms (and immediately for the first token of a step and for prompts).
- Message history is loaded per page (`GET /api/session/{sessionID}/message` with cursor, 50 messages per page); older pages load when the user scrolls to the top. The webview renders messages in a virtualized list (SPEC-CHAT-03).
  - The API lists newest first, and `cursor.next` gives the next older page. 2.4.1–2.4.3 give a `next` cursor on every page, also on the last one, whose next page is empty; so only a full page has older messages (`rendering` "lists the history newest first; `cursor.next` gives the next older page, also after the last one").
  - The store keeps the cursor of the next older page per open session. Reading the latest page again (a resync, a missed message) keeps the older pages loaded before, and their cursor, when the new page shares a message with them; otherwise (more than a page of messages came in meanwhile) they are dropped and paging starts over from the new page, so the history never has a hole.
  - Each message has a version that changes with every change of it: a patch builds and compares only the messages whose version changed, not the whole session.
- Native views (Sessions tree, Status Bar) are refreshed at most every 250 ms.
