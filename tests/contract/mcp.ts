// Helpers of the probes of MCP servers and provider logins (#426, SPEC-CFG-08, SPEC-INST-05): the
// stdio fixture as a configured server, a merge into the sandbox's user config, and the reads of
// `GET /api/mcp`. Nothing here reaches the network; remote servers are loopback fixtures.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  eventually,
  type EventStream,
  type Instance,
  type OpenCodeEvent,
  type Sandbox,
} from './harness';

/** The stdio MCP fixture (`fixtures/mcp-stdio.mjs`). */
export const STDIO_FIXTURE = fileURLToPath(new URL('./fixtures/mcp-stdio.mjs', import.meta.url));

/** A unique string for a command line, so a test finds the processes of its own servers. */
export const newMarker = (): string => `mcp-probe-${randomBytes(6).toString('hex')}`;

/** What `GET /api/mcp` lists for one server. */
export interface McpServer {
  name: string;
  title?: string;
  integrationID?: string;
  status: { status: string; error?: string };
}

/**
 * A local MCP server of the stdio fixture in `mode` (see the fixture). `marker` is a further
 * argument: it changes nothing, the command line of the process carries it. `extra` is added to the
 * server's config (`disabled`, `timeout`, `environment`, ...).
 */
export function localServer(
  mode: string,
  marker?: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'local',
    command: [process.execPath, STDIO_FIXTURE, mode, ...(marker === undefined ? [] : [marker])],
    ...extra,
  };
}

export const remoteServer = (
  url: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({ type: 'remote', url, ...extra });

const userConfigPath = (sandbox: Sandbox) => join(sandbox.config, 'opencode', 'opencode.json');

/**
 * Adds to the sandbox's user config (the mock provider stays): `servers` as `mcp.servers`, and
 * `extra` on top level, `providers` merged into the mock's.
 */
export function addToUserConfig(
  sandbox: Sandbox,
  servers: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
): void {
  const config = JSON.parse(readFileSync(userConfigPath(sandbox), 'utf8')) as Record<string, any>;
  if (servers !== undefined) config.mcp = { ...config.mcp, servers };
  const { providers, ...rest } = extra;
  Object.assign(config, rest);
  if (providers !== undefined) config.providers = { ...config.providers, ...(providers as object) };
  writeFileSync(userConfigPath(sandbox), JSON.stringify(config, null, 2));
}

/** The query of a location. */
export const at = (directory: string): string =>
  `?location[directory]=${encodeURIComponent(directory)}`;

/** `GET /api/mcp` for `directory`: the servers, in the order OpenCode lists them. */
export async function listMcp(
  instance: Instance,
  directory: string,
): Promise<{ location: { directory: string }; data: McpServer[] }> {
  const read = await instance.api('GET', `/api/mcp${at(directory)}`);
  if (read.status !== 200) {
    throw new Error(`GET /api/mcp: HTTP ${String(read.status)} ${JSON.stringify(read.body)}`);
  }
  return read.body as { location: { directory: string }; data: McpServer[] };
}

/** The servers of `directory` as a map by name. */
export async function mcpByName(
  instance: Instance,
  directory: string,
): Promise<Record<string, McpServer>> {
  const { data } = await listMcp(instance, directory);
  return Object.fromEntries(data.map((server) => [server.name, server]));
}

/** Polls `GET /api/mcp` until `ready` holds for the list; returns it. */
export function settledMcp(
  instance: Instance,
  directory: string,
  what: string,
  ready: (servers: Record<string, McpServer>) => boolean,
  ms = 20_000,
): Promise<Record<string, McpServer>> {
  return eventually(
    what,
    async () => {
      const servers = await mcpByName(instance, directory);
      return ready(servers) ? servers : undefined;
    },
    ms,
  );
}

/** The `mcp.status.changed` events of a stream from index `from` on, as `server@directory`. */
export const mcpEvents = (stream: EventStream, from = 0): OpenCodeEvent[] =>
  stream.events.slice(from).filter((event) => event.type === 'mcp.status.changed');

/** An event's `server` and `location.directory`, for a readable comparison. */
export const describeEvent = (event: OpenCodeEvent): string =>
  `${String(event.data?.server)}@${String((event as { location?: { directory?: string } }).location?.directory)}`;
