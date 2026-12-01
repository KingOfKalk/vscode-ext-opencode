---
title: "ADR-2: OpenCode API client"
doc_type: adr
adr_id: ADR-2
version: "0.1"
status: accepted
author: KingOfKalk
created: 2026-11-29
updated: 2026-11-29
traces: [NFR-COMP-02, NFR-COMP-04, NFR-COMP-03]
relates_to: [../api-client-state.md]
---

# ADR-2: OpenCode API client

## Context

- OpenCode 2.4.x exposes the V2 HttpApi under `/api`, labelled experimental as a whole.
- npm `@opencode/client@2.4.2` exists, but describes itself as a "private generation target for clients derived directly from OpenCode's authoritative Effect `HttpApi`". It decodes by schema (strict) and pulls in the Effect runtime.
- `@opencode-ai/sdk` (1.x) targets the V1 API and does not fit.
- NFR-COMP-02 requires tolerating unknown event types and fields.

## Decision

Own thin client over `fetch` and a hand-written SSE reader, with TypeScript types generated from the OpenAPI document of the pinned version (`openapi-typescript`), used as types only. No runtime schema validation; reducers read only the fields they need (SPEC-API-08). Contract tests (SPEC-DIST-04) guard the fields against each pinned release.

## Consequences

- Small bundle, no Effect runtime in the extension host, lenient by construction.
- The client must be updated by hand when routes change; generated types plus contract tests make such changes visible in CI.

## Alternatives considered

- `@opencode/client`: least code to write, but marked private, strict decoding conflicts with NFR-COMP-02, and its API can change without notice. Revisit if OpenCode publishes it as a supported SDK.
