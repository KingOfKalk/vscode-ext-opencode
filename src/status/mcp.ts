// The MCP servers of OpenCode as the Status view shows them (SPEC-CFG-08, FR-CFG-04): read from
// `GET /api/mcp` for the session root folder, on connect, on every `mcp.status.changed` (once per
// burst of events), on Refresh and when the view is shown, never while it is collapsed or hidden.
// OpenCode starts the servers of a location with the first read of it and that read lists none:
// the events follow after 0.2 to 0.4 s, and the reader reads again on the first one (#426 P2).
// What is kept of a server: its name, the server's own title, its state and its error text, cleaned
// and cut (errorText.ts). Never the integration ID, which only a remote server has. No VS Code API.
import type { ApiClient } from '../api/client';
import { isRecord, type Json, str } from '../api/json';
import { cleanError } from './errorText';
import { StatusReader, type StatusReaderOptions } from './reader';

/** The states of `GET /api/mcp`; `unknown` is one this version does not know (a later OpenCode). */
export const MCP_STATES = ['connected', 'pending', 'disabled', 'failed', 'needs_auth'] as const;
export type McpState = (typeof MCP_STATES)[number] | 'unknown';

export interface McpServer {
  /** The name in the user's configuration: the key of the row. */
  name: string;
  /** What the server called itself in `initialize`, if it did. */
  title?: string;
  state: McpState;
  /** `error` of a failed or needs-login server, redacted, cut and plain. */
  error?: string;
}

/**
 * The servers of an answer, sorted by name (OpenCode sorts them; the view does not rely on it).
 * Lenient (NFR-COMP-02): an entry without a name is skipped, a state this version does not know
 * is `unknown`, and a name listed twice counts once (the last).
 */
export function parseMcp(entries: readonly Json[]): McpServer[] {
  const byName = new Map<string, McpServer>();
  for (const entry of entries) {
    const name = str(entry.name);
    if (name === undefined || name === '') continue;
    const status = isRecord(entry.status) ? entry.status : {};
    const word = str(status.status);
    const state: McpState = MCP_STATES.find((known) => known === word) ?? 'unknown';
    const server: McpServer = { name, state };
    const title = str(entry.title);
    if (title !== undefined && title !== '') server.title = title;
    const error = str(status.error);
    if (error !== undefined && error !== '' && (state === 'failed' || state === 'needs_auth')) {
      server.error = cleanError(error);
    }
    byName.set(name, server);
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export type McpReaderOptions = Omit<
  StatusReaderOptions<McpServer[]>,
  'kind' | 'empty' | 'fetch' | 'name' | 'isEmpty' | 'retryDelaysMs'
>;

/** Reads `GET /api/mcp` while the view is shown. */
export class McpReader extends StatusReader<McpServer[]> {
  constructor(options: McpReaderOptions) {
    super({
      ...options,
      kind: 'mcp',
      empty: [],
      name: 'MCP servers',
      fetch: async (client: ApiClient, directory, signal) => {
        const servers = parseMcp(await client.mcpServers(directory, signal));
        // Counts only: no name, title or error text in the log.
        const count = (state: McpState) => servers.filter((s) => s.state === state).length;
        options.log.debug(
          `MCP servers read: ${String(servers.length)} (connected ${String(count('connected'))}, failed ${String(count('failed'))}, needs login ${String(count('needs_auth'))})`,
        );
        return servers;
      },
    });
  }
}
