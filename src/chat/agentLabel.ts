// How an agent name reads (SPEC-CFG-07, issue 202): in the chat editor and in the Quick Pick of the
// Command Palette (#204). Shared by the host and the webview: no VS Code API, no DOM.

/**
 * An agent name as it reads: its first letter a capital, the rest as OpenCode names it ("build" is
 * "Build"). The name itself, which the host switches to, is never changed.
 */
export function agentLabel(name: string): string {
  return name.replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase());
}
