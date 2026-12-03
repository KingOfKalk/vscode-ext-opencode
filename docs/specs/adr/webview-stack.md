---
title: "ADR-3: Chat editor webview stack"
doc_type: adr
adr_id: ADR-3
version: "0.1"
status: accepted
author: KingOfKalk
created: 2026-11-29
updated: 2026-11-29
traces: [FR-CHAT-03, FR-CHAT-11, NFR-SEC-06, NFR-UX-01, NFR-PERF-02]
relates_to: [../chat-editor.md]
---

# ADR-3: Chat editor webview stack

## Context

The chat editor renders streaming Markdown, code, diffs, Mermaid, forms and long histories under a strict CSP (scripts by nonce only, no `unsafe-eval`), with full keyboard and screen reader support.

## Decision

| Concern | Choice | Reason |
| --- | --- | --- |
| UI framework | Preact with hooks and signals | Small (about 10 KB), React-like component model, good for frequent partial updates |
| List virtualization | Own small virtualizer (variable heights, scroll anchoring) | Needed for FR-CHAT-22 anchoring rules; libraries assume fixed or measured lists without streaming growth |
| Markdown | markdown-it (`html: false`) plus GFM plugins | Fast, incremental re-render per message, raw HTML escaped |
| Syntax highlighting | highlight.js, CSS mapped to VSCode theme variables | No WASM, no `wasm-unsafe-eval` in the CSP; colors follow the theme approximately |
| Diagrams | Mermaid, pinned to 11.17.x (the version tested in spike F3), `securityLevel: "strict"` | Mermaid 12 exists; moving to it needs the spike F3 CSP and security tests to pass first |
| Icons | `@vscode/codicons` font, bundled | Native look |
| Styling | Plain CSS with native nesting, tokens as CSS variables, one file per component bundled by esbuild, no Sass; colours only from `--vscode-*` variables | No extra build step; the theme drives every colour (SPEC-CHAT-17) |
| Native look of controls | Own CSS on `--vscode-*` variables | `@vscode/webview-ui-toolkit` is deprecated |

## Consequences

- Highlighting does not match the editor's exact token colors (the webview cannot read the theme's token colors). Accepted for v1.
- The virtualizer is custom code and needs its own tests.

## Alternatives considered

- React: larger bundle, no functional benefit here.
- Svelte or Lit: fine technically; Preact chosen for the familiar model and tooling.
- Shiki: exact TextMate highlighting, but heavier and needs either WASM (CSP change) or the slower JS engine; revisit after v1.
