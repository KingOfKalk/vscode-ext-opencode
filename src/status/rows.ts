// The rows of the Status view (SPEC-CFG-08): two groups, "MCP servers" and "Providers", each with
// one row per server or provider, drawn from what the readers hold (mcp.ts, providers.ts), and the
// message above the tree (the instance is starting, is not running, the workspace is restricted,
// a read failed). Read-only: no row has an action except the one that opens the user guide.
// Every text from outside (a server's name and title, its error, a provider's name) is plain text
// with hidden characters as escapes, icons as text and cut (`pickText`); an error is redacted
// first (errorText.ts). No VS Code API here, so the unit tests check every state in both
// languages.
import type { ConnectionStatus } from '../api/connection';
import type { InstanceState } from '../instance/manager';
import type { Translate } from '../instance/messages';
import { plural } from '../plural';
import { pickText } from '../ui/safeText';
import { cleanError } from './errorText';
import { canLogInTo, type McpServer, type McpState } from './mcp';
import type { LoginKind, ProviderInfo } from './providers';

/** More rows than this in a group are not drawn; the last row says how many (a very long list). */
export const MAX_ROWS = 200;
/** A label is cut here (UTF-16 units of the escaped text); a tooltip shows more. */
export const LABEL_LENGTH = 200;
export const TOOLTIP_NAME_LENGTH = 500;

export interface StatusRow {
  /** Stable across refreshes, so the state a user gave a group survives them. */
  id: string;
  kind: 'group' | 'mcp' | 'provider' | 'more' | 'empty' | 'loading';
  label: string;
  description: string | undefined;
  /** A codicon ID, with its animation (`sync~spin`). */
  icon: string;
  /** A theme colour ID for the icon. */
  color: string | undefined;
  /** Plain text, every outside text escaped and cut. */
  tooltip: string;
  /** `accessibilityInformation.label`: "<name>, <state>" (SPEC-CFG-08). */
  accessibleLabel: string;
  children: readonly StatusRow[];
  /** A click opens this section of the user guide (an empty group says where to read more). */
  guide: string | undefined;
  /**
   * A server that needs a login, with OpenCode running and a name the login command can take: the
   * row has the action "Log In" for it (Q7(a)). The name is the argument of the terminal command.
   */
  loginServer?: string | undefined;
}

export interface StatusInput {
  /** `reading`: connected, nothing read yet (or an empty answer not yet believed), no failure. */
  mcp: { servers: readonly McpServer[]; loaded: boolean; reading?: boolean };
  providers: { list: readonly ProviderInfo[]; loaded: boolean; reading?: boolean };
  /** OpenCode runs: a server that needs a login has the action "Log In". */
  canLogin?: boolean;
  /**
   * Whether the login command can take a server's name (the host knows the binary: a Windows shim
   * cannot quote every name). Default: any name an argument can be (`canLogInTo`).
   */
  acceptsLogin?: (name: string) => boolean;
  language: string;
  t: Translate;
}

export const GROUP_IDS = { mcp: 'group:mcp', providers: 'group:providers' } as const;

const ICONS: Record<McpState, { icon: string; color?: string }> = {
  connected: { icon: 'check', color: 'testing.iconPassed' },
  pending: { icon: 'sync~spin', color: 'charts.blue' },
  disabled: { icon: 'circle-slash' },
  failed: { icon: 'error', color: 'testing.iconFailed' },
  needs_auth: { icon: 'lock', color: 'list.warningForeground' },
  unknown: { icon: 'question' },
};

/** The state in words: the accessible alternative of the icon (SPEC-PLAT-03). */
export function mcpStateLabel(state: McpState, t: Translate): string {
  switch (state) {
    case 'connected':
      return t('Connected');
    case 'pending':
      return t('Starting');
    case 'disabled':
      return t('Off');
    case 'failed':
      return t('Failed');
    case 'needs_auth':
      return t('Needs login');
    case 'unknown':
      return t('Unknown');
  }
}

/** Outside text for a label or description: escapes, no icons, cut. */
const shown = (text: string, max = LABEL_LENGTH): string => pickText(text, max).text;

function mcpRow(
  server: McpServer,
  canLogin: boolean,
  accepts: (name: string) => boolean,
  t: Translate,
): StatusRow {
  const name = server.title ?? server.name;
  const label = shown(name);
  const state = mcpStateLabel(server.state, t);
  const lines = [shown(name, TOOLTIP_NAME_LENGTH)];
  if (server.title !== undefined && server.title !== server.name) {
    lines.push(t('Configured as: {0}', shown(server.name, TOOLTIP_NAME_LENGTH)));
  }
  lines.push(state);
  if (server.error !== undefined) lines.push(cleanError(server.error));
  // Q7(a): a server that needs a login has the action "Log In" (a terminal that runs
  // `opencode mcp auth <name> --server <url>`), while OpenCode runs and its name can be an argument.
  const loginServer =
    server.state === 'needs_auth' && canLogin && accepts(server.name) ? server.name : undefined;
  if (loginServer !== undefined) {
    lines.push(t('Use "Log In to MCP Server" on this row to sign in from a terminal.'));
  } else if (server.state === 'needs_auth' && canLogin) {
    lines.push(
      t(
        '"Log In to MCP Server" is not available: the name of this server cannot be passed to the login command.',
      ),
    );
  }
  const { icon, color } = ICONS[server.state];
  return {
    id: `mcp:${server.name}`,
    kind: 'mcp',
    label,
    description: state,
    icon,
    color,
    tooltip: lines.join('\n'),
    accessibleLabel: `${label}, ${state}`,
    loginServer,
    children: [],
    guide: undefined,
  };
}

function kindLabel(kind: LoginKind, t: Translate): string {
  switch (kind) {
    case 'key':
      return t('API key');
    case 'oauth':
      return t('OAuth');
    case 'external':
      return t('External login');
    case 'env':
      return t('Environment variable');
  }
}

/** "Logged in · API key", "No login needed", "Needs login", "Not set up" (SPEC-CFG-08). */
export function loginText(provider: ProviderInfo, t: Translate): string {
  switch (provider.login) {
    case 'logged-in':
      return t('Logged in · {0}', provider.kinds.map((kind) => kindLabel(kind, t)).join(', '));
    case 'needs-login':
      return t('Needs login');
    case 'free':
    case 'local':
      return t('No login needed');
    case 'configured':
      return t('Set up in the configuration');
    case 'not-set-up':
      return t('Not set up');
  }
}

function providerRow(provider: ProviderInfo, t: Translate): StatusRow {
  const label = shown(provider.name);
  const description = loginText(provider, t);
  const lines = [shown(provider.name, TOOLTIP_NAME_LENGTH), description];
  if (provider.login === 'needs-login') {
    lines.push(t('Log in again with the command "OpenCode: Log In to a Model Provider".'));
  }
  const look: Record<ProviderInfo['login'], { icon: string; color?: string }> = {
    'logged-in': { icon: 'check', color: 'testing.iconPassed' },
    'needs-login': { icon: 'lock', color: 'list.warningForeground' },
    free: { icon: 'check', color: 'testing.iconPassed' },
    local: { icon: 'check', color: 'testing.iconPassed' },
    configured: { icon: 'check', color: 'testing.iconPassed' },
    'not-set-up': { icon: 'circle-slash' },
  };
  const { icon, color } = look[provider.login];
  return {
    id: `provider:${provider.id}`,
    kind: 'provider',
    label,
    description,
    icon,
    color,
    tooltip: lines.join('\n'),
    accessibleLabel: `${label}, ${description}`,
    children: [],
    guide: undefined,
  };
}

function moreRow(
  group: 'mcp' | 'providers',
  more: number,
  language: string,
  t: Translate,
): StatusRow {
  const label = t('and {0} more', more);
  const tooltip =
    group === 'mcp'
      ? plural(
          more,
          {
            one: t('{0} more server is not shown.', more),
            other: t('{0} more servers are not shown.', more),
          },
          language,
        )
      : plural(
          more,
          {
            one: t('{0} more provider is not shown.', more),
            other: t('{0} more providers are not shown.', more),
          },
          language,
        );
  return {
    id: `note:${group}:more`,
    kind: 'more',
    label,
    description: undefined,
    icon: 'ellipsis',
    color: undefined,
    tooltip,
    accessibleLabel: label,
    children: [],
    guide: undefined,
  };
}

/** OpenCode lists nothing while it loads: not "none configured" before the answer stands. */
function loadingRow(group: 'mcp' | 'providers', t: Translate): StatusRow {
  const label = group === 'mcp' ? t('Reading the MCP servers…') : t('Reading the providers…');
  return {
    id: `note:${group}:loading`,
    kind: 'loading',
    label,
    description: undefined,
    icon: 'loading~spin',
    color: undefined,
    tooltip: label,
    accessibleLabel: label,
    children: [],
    guide: undefined,
  };
}

function emptyRow(group: 'mcp' | 'providers', t: Translate): StatusRow {
  const label =
    group === 'mcp' ? t('No MCP servers are configured.') : t('No providers are active.');
  return {
    id: `note:${group}:empty`,
    kind: 'empty',
    label,
    description: undefined,
    icon: 'info',
    color: undefined,
    tooltip:
      group === 'mcp'
        ? t('No MCP servers are configured. Select to read how to add one in the user guide.')
        : t('OpenCode lists no provider. Select to read how to set one up in the user guide.'),
    accessibleLabel: label,
    children: [],
    guide: group === 'mcp' ? 'status' : 'provider-login',
  };
}

/** The rows of the two groups: the servers in the order given, the providers as given. */
export function statusRows(input: StatusInput): StatusRow[] {
  const { t, language } = input;
  const servers = input.mcp.servers;
  const mcpChildren: StatusRow[] = servers
    .slice(0, MAX_ROWS)
    .map((server) => mcpRow(server, input.canLogin === true, input.acceptsLogin ?? canLogInTo, t));
  if (servers.length > MAX_ROWS) {
    mcpChildren.push(moreRow('mcp', servers.length - MAX_ROWS, language, t));
  }
  if (input.mcp.loaded && servers.length === 0) mcpChildren.push(emptyRow('mcp', t));
  else if (input.mcp.reading === true && servers.length === 0)
    mcpChildren.push(loadingRow('mcp', t));
  const connected = servers.filter((server) => server.state === 'connected').length;
  const mcpCount = plural(
    servers.length,
    { one: t('{0} server', servers.length), other: t('{0} servers', servers.length) },
    language,
  );
  const mcpDescription =
    servers.length === 0 ? undefined : t('{0} of {1} connected', connected, servers.length);
  const mcpLabel = t('MCP servers');

  const list = input.providers.list;
  const providerChildren: StatusRow[] = list
    .slice(0, MAX_ROWS)
    .map((provider) => providerRow(provider, t));
  if (list.length > MAX_ROWS) {
    providerChildren.push(moreRow('providers', list.length - MAX_ROWS, language, t));
  }
  if (input.providers.loaded && list.length === 0) providerChildren.push(emptyRow('providers', t));
  else if (input.providers.reading === true && list.length === 0) {
    providerChildren.push(loadingRow('providers', t));
  }
  const providerCount = plural(
    list.length,
    { one: t('{0} provider', list.length), other: t('{0} providers', list.length) },
    language,
  );
  const providerLabel = t('Providers');

  return [
    {
      id: GROUP_IDS.mcp,
      kind: 'group',
      label: mcpLabel,
      description: mcpDescription,
      icon: 'server',
      color: undefined,
      tooltip:
        mcpDescription === undefined ? mcpLabel : `${mcpLabel}: ${mcpCount}, ${mcpDescription}`,
      accessibleLabel:
        mcpDescription === undefined ? mcpLabel : `${mcpLabel}, ${mcpCount}, ${mcpDescription}`,
      children: mcpChildren,
      guide: undefined,
    },
    {
      id: GROUP_IDS.providers,
      kind: 'group',
      label: providerLabel,
      description: list.length === 0 ? undefined : providerCount,
      icon: 'account',
      color: undefined,
      tooltip: list.length === 0 ? providerLabel : `${providerLabel}: ${providerCount}`,
      accessibleLabel: list.length === 0 ? providerLabel : `${providerLabel}, ${providerCount}`,
      children: providerChildren,
      guide: undefined,
    },
  ];
}

export interface MessageInput {
  status: ConnectionStatus;
  /** The instance manager's state: `idle` means nothing has started it yet. */
  instance: InstanceState;
  /** Why the last read of each list failed, if it did (cleaned and cut by the reader). */
  mcpFailure: string | undefined;
  providersFailure: string | undefined;
}

/**
 * The message above the tree, plain text, or `undefined`: the workspace is restricted, the
 * instance is starting or is not running (no row is true then), or a read failed.
 */
export function statusMessage(input: MessageInput, t: Translate): string | undefined {
  const { status } = input;
  if (status.state === 'error' && status.reason?.kind === 'untrusted') {
    return t('OpenCode does not run in Restricted Mode.');
  }
  if (
    status.state === 'connecting' ||
    (status.state === 'disconnected' && input.instance === 'idle')
  ) {
    return t('OpenCode is starting.');
  }
  if (status.state !== 'connected') return t('OpenCode is not running.');
  const lines: string[] = [];
  if (input.mcpFailure !== undefined) {
    lines.push(
      t('Could not read the MCP servers: {0} · Use Refresh to try again.', input.mcpFailure),
    );
  }
  if (input.providersFailure !== undefined) {
    lines.push(
      t('Could not read the providers: {0} · Use Refresh to try again.', input.providersFailure),
    );
  }
  return lines.length === 0 ? undefined : lines.join('\n');
}

/**
 * One line for the log when the lists change: counts only, never a name, title or error. The
 * Integration test (a real VS Code, which sees the log and nothing of the tree) reads it.
 */
export function summaryLine(mcp: readonly McpServer[], providers: number): string {
  const count = (state: McpState) => mcp.filter((server) => server.state === state).length;
  return `Status view: ${String(mcp.length)} MCP servers (connected ${String(count('connected'))}, failed ${String(count('failed'))}, needs login ${String(count('needs_auth'))}), ${String(providers)} providers`;
}
