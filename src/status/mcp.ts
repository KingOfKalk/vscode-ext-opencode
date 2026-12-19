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
 * The servers of an answer, sorted by the label the row shows (title, else name), case-insensitively,
 * like the providers (OpenCode sorts by name; the view does not rely on it).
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
  const label = (server: McpServer): string => server.title ?? server.name;
  return [...byName.values()].sort(
    (a, b) =>
      compare(label(a).toLowerCase(), label(b).toLowerCase()) ||
      compare(label(a), label(b)) ||
      compare(a.name, b.name),
  );
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `GET /api/mcp` lists none for the first read of a location (it starts the servers, #426 P2) and
 * says nothing when there are none: an empty answer is read once more after this wait.
 */
export const MCP_RETRY_MS = [1_000] as const;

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
      isEmpty: (list) => list.length === 0,
      retryDelaysMs: MCP_RETRY_MS,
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

/**
 * Whether a server name can be the argument of `opencode mcp auth -- <name>`: the terminal runs the
 * binary itself, so the name is one argument and no shell reads it, and after `--` OpenCode takes
 * a name that starts with `-` as a name; but no argument holds a control character or is empty.
 */
export function canLogInTo(name: string): boolean {
  return (
    name !== '' &&
    name.length <= 256 &&
    ![...name].some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    })
  );
}

/**
 * The arguments of the login command of a server (Q7(a)): `--server` makes OpenCode store the
 * credential in the database of the instance at `url`, not in that of the user's own account. The
 * name is one element after `--` (every tested version takes it as a name, also one that starts
 * with `-`, `tests/contract/status.test.ts`), and no shell reads it.
 */
export function mcpLoginArgs(name: string, url: string): string[] {
  return ['mcp', 'auth', '--server', url, '--', name];
}
