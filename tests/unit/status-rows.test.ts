// SPEC-CFG-08, FR-CFG-04: the rows of the Status view and its message, in English and German
// (SPEC-PLAT-01): 0, 1, 3 and 500 MCP servers, every state, a name of 1,000 characters, an error
// of 50,000 characters, providers (0, 1, 20) with every login kind, and what is never shown.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ConnectionStatus } from '../../src/api/connection';
import { canLogInTo, type McpServer, mcpLoginArgs } from '../../src/status/mcp';
import type { ProviderInfo } from '../../src/status/providers';
import {
  LABEL_LENGTH,
  MAX_ROWS,
  mcpStateLabel,
  statusMessage,
  type StatusRow,
  statusRows,
} from '../../src/status/rows';
import { format } from './l10n-format';

const german = JSON.parse(
  readFileSync(new URL('../../l10n/bundle.l10n.de.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const inGerman: typeof format = (message, ...args) => format(german[message] ?? message, ...args);

const server = (name: string, extra: Partial<McpServer> = {}): McpServer => ({
  name,
  state: 'connected',
  ...extra,
});
const provider = (id: string, extra: Partial<ProviderInfo> = {}): ProviderInfo => ({
  id,
  name: id,
  login: 'logged-in',
  kinds: ['key'],
  ...extra,
});

function rows(
  servers: McpServer[],
  providers: ProviderInfo[] = [],
  options: {
    loaded?: boolean;
    reading?: boolean;
    canLogin?: boolean;
    acceptsLogin?: (name: string) => boolean;
    language?: string;
    t?: typeof format;
  } = {},
): { mcp: StatusRow; providers: StatusRow } {
  const [mcp, list] = statusRows({
    mcp: { servers, loaded: options.loaded ?? true, reading: options.reading },
    providers: { list: providers, loaded: options.loaded ?? true, reading: options.reading },
    canLogin: options.canLogin ?? true,
    acceptsLogin: options.acceptsLogin,
    language: options.language ?? 'en',
    t: options.t ?? format,
  });
  if (!mcp || !list) throw new Error('two groups expected');
  return { mcp, providers: list };
}

describe('the MCP servers group (SPEC-CFG-08)', () => {
  it('0 servers: no description, one row that says so and opens the guide', () => {
    const { mcp } = rows([]);
    expect(mcp.label).toBe('MCP servers');
    expect(mcp.description).toBeUndefined();
    expect(mcp.children).toHaveLength(1);
    expect(mcp.children[0]).toMatchObject({
      id: 'note:mcp:empty',
      kind: 'empty',
      label: 'No MCP servers are configured.',
      guide: 'status',
    });
  });

  it('0 servers before the first read: no rows at all, no claim that none are configured', () => {
    expect(rows([], [], { loaded: false }).mcp.children).toEqual([]);
  });

  it('1 server: "1 of 1 connected", the singular count in the tooltip', () => {
    const { mcp } = rows([server('docs')]);
    expect(mcp.description).toBe('1 of 1 connected');
    expect(mcp.tooltip).toBe('MCP servers: 1 server, 1 of 1 connected');
    expect(mcp.accessibleLabel).toBe('MCP servers, 1 server, 1 of 1 connected');
    expect(mcp.children).toHaveLength(1);
    expect(mcp.children[0]).toMatchObject({
      id: 'mcp:docs',
      kind: 'mcp',
      label: 'docs',
      description: 'Connected',
      accessibleLabel: 'docs, Connected',
    });
  });

  // SPEC-CFG-08 AC-2
  it('3 servers in 3 states: "2 of 3 connected", the rows in the order given', () => {
    const { mcp } = rows([
      server('a'),
      server('b', { state: 'failed', error: 'boom' }),
      server('c', { state: 'pending' }),
    ]);
    expect(mcp.description).toBe('1 of 3 connected');
    expect(mcp.children.map((row) => [row.label, row.description])).toEqual([
      ['a', 'Connected'],
      ['b', 'Failed'],
      ['c', 'Starting'],
    ]);
  });

  it('500 servers: the group says "500 servers", 200 rows and "and 300 more"', () => {
    const many = Array.from({ length: 500 }, (_, index) =>
      server(`server-${String(index).padStart(3, '0')}`, index % 2 ? { state: 'failed' } : {}),
    );
    const { mcp } = rows(many);
    expect(mcp.description).toBe('250 of 500 connected');
    expect(mcp.tooltip).toBe('MCP servers: 500 servers, 250 of 500 connected');
    expect(mcp.children).toHaveLength(MAX_ROWS + 1);
    const last = mcp.children.at(-1);
    expect(last).toMatchObject({ kind: 'more', label: 'and 300 more' });
    expect(last?.tooltip).toBe('300 more servers are not shown.');
    // The ids of the rows are the names: no duplicate.
    expect(new Set(mcp.children.map((row) => row.id)).size).toBe(MAX_ROWS + 1);
  });

  it('201 servers: one more, said in the singular', () => {
    const { mcp } = rows(Array.from({ length: 201 }, (_, index) => server(`s${String(index)}`)));
    expect(mcp.children.at(-1)).toMatchObject({ label: 'and 1 more' });
    expect(mcp.children.at(-1)?.tooltip).toBe('1 more server is not shown.');
  });

  it('every state has its words, icon and accessible label', () => {
    const states: [McpServer['state'], string, string][] = [
      ['connected', 'Connected', 'check'],
      ['pending', 'Starting', 'sync~spin'],
      ['disabled', 'Off', 'circle-slash'],
      ['failed', 'Failed', 'error'],
      ['needs_auth', 'Needs login', 'lock'],
      ['unknown', 'Unknown', 'question'],
    ];
    for (const [state, words, icon] of states) {
      const row = rows([server('x', { state })]).mcp.children[0];
      expect(row?.description, state).toBe(words);
      expect(row?.icon, state).toBe(icon);
      expect(row?.accessibleLabel, state).toBe(`x, ${words}`);
      expect(mcpStateLabel(state, format)).toBe(words);
    }
  });

  it('shows the title of the server when it has one, and the configured name in the tooltip', () => {
    const [titled, plain] = rows([server('docs', { title: 'Docs Server' }), server('plain')]).mcp
      .children;
    expect(titled?.label).toBe('Docs Server');
    expect(titled?.accessibleLabel).toBe('Docs Server, Connected');
    expect(titled?.tooltip).toBe('Docs Server\nConfigured as: docs\nConnected');
    expect(titled?.id).toBe('mcp:docs');
    expect(plain?.label).toBe('plain');
    expect(plain?.tooltip).toBe('plain\nConnected');
  });

  it('a name of 1,000 characters: the label is cut, the tooltip is cut, the row stays one line', () => {
    const name = 'n'.repeat(1000);
    const row = rows([server(name)]).mcp.children[0];
    expect(row?.label.length).toBeLessThanOrEqual(LABEL_LENGTH + 1);
    expect(row?.label.endsWith('…')).toBe(true);
    expect(row?.tooltip.length).toBeLessThan(700);
    expect(row?.accessibleLabel.length).toBeLessThan(260);
  });

  it('a name with hidden characters and an icon code shows them as text', () => {
    const row = rows([server('a\u202Eb$(error)\nc')]).mcp.children[0];
    expect(row?.label).toBe('a\\u{202E}b\\$(error)\\nc');
  });

  it('a failed server: the error is in the tooltip; a server that is fine has none', () => {
    const [bad, good] = rows([
      server('bad', { state: 'failed', error: 'Request timed out' }),
      server('good'),
    ]).mcp.children;
    expect(bad?.tooltip).toBe('bad\nFailed\nRequest timed out');
    expect(good?.tooltip).toBe('good\nConnected');
  });

  it('needs login: the tooltip says how to log in, and no plain command with a name is left (Q7 a)', () => {
    const row = rows([server('remote-docs', { state: 'needs_auth', error: 'Unauthorized' })]).mcp
      .children[0];
    expect(row?.tooltip).toBe(
      'remote-docs\nNeeds login\nUnauthorized\nUse "Log In to MCP Server" on this row to sign in from a terminal.',
    );
    expect(row?.tooltip).not.toContain('opencode mcp auth');
  });
});

describe('what is never shown (SPEC-CFG-08)', () => {
  it('an error of 50,000 characters is cut to 500 in the tooltip', () => {
    const row = rows([server('big', { state: 'failed', error: 'x'.repeat(50_000) })]).mcp
      .children[0];
    const error = row?.tooltip.split('\n')[2] ?? '';
    expect(error.length).toBe(501);
    expect(error.endsWith('…')).toBe(true);
    expect(row?.tooltip.length).toBeLessThan(700);
  });

  // SPEC-CFG-08 AC-3
  it('an error with "Bearer …", "?token=" and a key by prefix shows none of the secret', () => {
    const secrets = [
      'abcDEF123456789xyzSECRET',
      'tokenvalue-0123456789',
      'sk-ant-api03-ABCDEFGHIJKLMNOP123456',
      'hunter2hunter2',
    ];
    const error = [
      `Error POSTing to endpoint: Authorization: Bearer ${secrets[0] ?? ''} (HTTP 500)`,
      `NotFound: ChildProcess.spawn (npx mcp-remote https://example.test/sse?token=${secrets[1] ?? ''} --header x)`,
      `provider rejected ${secrets[2] ?? ''}`,
      `{"password": "${secrets[3] ?? ''}"}`,
    ].join('\n');
    const row = rows([server('s', { state: 'failed', error })]).mcp.children[0];
    for (const secret of secrets) expect(row?.tooltip).not.toContain(secret);
    expect(row?.tooltip).toContain('[REDACTED]');
  });

  it('a raw error handed to the rows is redacted and cut again (defense in depth)', () => {
    const row = rows([
      server('s', { state: 'failed', error: `Bearer abcdefghijklmnop ${'y'.repeat(5000)}` }),
    ]).mcp.children[0];
    expect(row?.tooltip).not.toContain('abcdefghijklmnop');
    expect(row?.tooltip.length).toBeLessThan(700);
  });

  it('a provider shows its name and the kind of its login, nothing else it was given', () => {
    const row = rows(
      [],
      [
        {
          ...provider('p', { name: 'My Provider', kinds: ['key', 'env'] }),
          label: 'my work key',
          credentialID: 'cred_123',
          variable: 'MY_PROVIDER_API_KEY',
          headers: { authorization: 'Bearer abcdefghijklmnop' },
          settings: { apiKey: 'sk-aaaaaaaaaaaaaaaaaaaa' },
        } as ProviderInfo,
      ],
    ).providers.children[0];
    const everything = JSON.stringify(row);
    for (const secret of [
      'my work key',
      'cred_123',
      'MY_PROVIDER_API_KEY',
      'abcdefghijklmnop',
      'sk-aaaaaaaaaaaaaaaaaaaa',
    ]) {
      expect(everything).not.toContain(secret);
    }
    expect(row?.description).toBe('Logged in · API key, Environment variable');
  });
});

describe('the providers group (SPEC-CFG-08)', () => {
  it('0 providers (the free provider is off): a row that says so and opens the provider guide', () => {
    const { providers } = rows([], []);
    expect(providers.description).toBeUndefined();
    expect(providers.children[0]).toMatchObject({
      kind: 'empty',
      label: 'No providers are active.',
      guide: 'provider-login',
    });
    expect(rows([], [], { loaded: false }).providers.children).toEqual([]);
  });

  it('1 provider: "1 provider", the login in words', () => {
    const { providers } = rows([], [provider('anthropic', { name: 'Anthropic' })]);
    expect(providers.description).toBe('1 provider');
    expect(providers.children[0]).toMatchObject({
      id: 'provider:anthropic',
      label: 'Anthropic',
      description: 'Logged in · API key',
      accessibleLabel: 'Anthropic, Logged in · API key',
    });
  });

  it('20 providers: the count, all rows, in the order given', () => {
    const list = Array.from({ length: 20 }, (_, index) => provider(`p${String(index)}`));
    const { providers } = rows([], list);
    expect(providers.description).toBe('20 providers');
    expect(providers.children.map((row) => row.id)).toEqual(list.map((p) => `provider:${p.id}`));
  });

  it('500 providers: 200 rows and "and 300 more"', () => {
    const list = Array.from({ length: 500 }, (_, index) => provider(`p${String(index)}`));
    const { providers } = rows([], list);
    expect(providers.children).toHaveLength(MAX_ROWS + 1);
    expect(providers.children.at(-1)?.tooltip).toBe('300 more providers are not shown.');
  });

  it('says every login kind and state in words', () => {
    const cases: [Partial<ProviderInfo>, string, string][] = [
      [{ login: 'logged-in', kinds: ['key'] }, 'Logged in · API key', 'check'],
      [{ login: 'logged-in', kinds: ['oauth'] }, 'Logged in · OAuth', 'check'],
      [{ login: 'logged-in', kinds: ['env'] }, 'Logged in · Environment variable', 'check'],
      [{ login: 'logged-in', kinds: ['external'] }, 'Logged in · External login', 'check'],
      [{ login: 'logged-in', kinds: ['key', 'oauth'] }, 'Logged in · API key, OAuth', 'check'],
      [{ login: 'free', kinds: [] }, 'No login needed', 'check'],
      [{ login: 'local', kinds: [] }, 'No login needed', 'check'],
      [{ login: 'needs-login', kinds: [] }, 'Needs login', 'lock'],
      [{ login: 'configured', kinds: [] }, 'Set up in the configuration', 'check'],
      [{ login: 'not-set-up', kinds: [] }, 'Not set up', 'circle-slash'],
    ];
    for (const [extra, words, icon] of cases) {
      const row = rows([], [provider('p', extra)]).providers.children[0];
      expect(row?.description, words).toBe(words);
      expect(row?.icon, words).toBe(icon);
      expect(row?.accessibleLabel).toBe(`p, ${words}`);
    }
  });

  it('a provider that needs a login names the command that logs in', () => {
    const row = rows([], [provider('p', { login: 'needs-login', kinds: [] })]).providers
      .children[0];
    expect(row?.tooltip).toContain('"OpenCode: Log In to a Model Provider"');
  });

  it('a provider name of 1,000 characters is cut', () => {
    const row = rows([], [provider('p', { name: 'N'.repeat(1000) })]).providers.children[0];
    expect(row?.label.length).toBeLessThanOrEqual(LABEL_LENGTH + 1);
  });
});

describe('German texts (formal "Sie")', () => {
  const de = (servers: McpServer[], providers: ProviderInfo[] = []) =>
    rows(servers, providers, { language: 'de', t: inGerman });

  it('the groups, states and counts, singular and plural', () => {
    const one = de([server('a')], [provider('p')]);
    expect(one.mcp.label).toBe('MCP-Server');
    expect(one.mcp.description).toBe('1 von 1 verbunden');
    expect(one.mcp.tooltip).toBe('MCP-Server: 1 Server, 1 von 1 verbunden');
    expect(one.mcp.children[0]?.description).toBe('Verbunden');
    expect(one.providers.label).toBe('Anbieter');
    expect(one.providers.description).toBe('1 Anbieter');
    expect(one.providers.children[0]?.description).toBe('Angemeldet · API-Schlüssel');
  });

  it('the rest of the states and the empty rows', () => {
    const words = (state: McpServer['state']) =>
      de([server('a', { state })]).mcp.children[0]?.description;
    expect(words('pending')).toBe('Wird gestartet');
    expect(words('disabled')).toBe('Aus');
    expect(words('failed')).toBe('Fehlgeschlagen');
    expect(words('needs_auth')).toBe('Anmeldung erforderlich');
    expect(de([]).mcp.children[0]?.label).toBe('Es sind keine MCP-Server konfiguriert.');
    expect(de([], []).providers.children[0]?.label).toBe('Es sind keine Anbieter aktiv.');
  });

  it('"and n more", singular and plural', () => {
    const many = (count: number) =>
      de(
        Array.from({ length: MAX_ROWS + count }, (_, index) => server(`s${String(index)}`)),
      ).mcp.children.at(-1);
    expect(many(1)?.label).toBe('und 1 weitere');
    expect(many(1)?.tooltip).toBe('1 weiterer Server wird nicht angezeigt.');
    expect(many(300)?.tooltip).toBe('300 weitere Server werden nicht angezeigt.');
  });

  it('the action "Log In to MCP Server" in German, in the tooltip', () => {
    const row = de([server('a', { state: 'needs_auth' })]).mcp.children[0];
    expect(row?.tooltip).toContain('„Beim MCP-Server anmelden“');
  });
});

describe('the message above the tree (SPEC-CFG-08)', () => {
  const message = (status: ConnectionStatus, extra: object = {}, t: typeof format = format) =>
    statusMessage(
      {
        status,
        instance: 'running',
        mcpFailure: undefined,
        providersFailure: undefined,
        ...extra,
      },
      t,
    );

  it('none while connected and well', () => {
    expect(message({ state: 'connected' })).toBeUndefined();
  });

  it('a restricted workspace', () => {
    expect(message({ state: 'error', reason: { kind: 'untrusted' } })).toBe(
      'OpenCode does not run in Restricted Mode.',
    );
  });

  it('the instance is starting: connecting, or idle and not yet started', () => {
    expect(message({ state: 'connecting' })).toBe('OpenCode is starting.');
    expect(message({ state: 'disconnected' }, { instance: 'idle' })).toBe('OpenCode is starting.');
  });

  it('the instance is not running: stopped, crashed, lost', () => {
    expect(message({ state: 'disconnected' })).toBe('OpenCode is not running.');
    expect(message({ state: 'error' })).toBe('OpenCode is not running.');
  });

  it('a read that failed names why, for each list, with the way out', () => {
    expect(message({ state: 'connected' }, { mcpFailure: 'NetworkError: down' })).toBe(
      'Could not read the MCP servers: NetworkError: down · Use Refresh to try again.',
    );
    expect(
      message({ state: 'connected' }, { mcpFailure: 'a', providersFailure: 'b' })?.split('\n'),
    ).toEqual([
      'Could not read the MCP servers: a · Use Refresh to try again.',
      'Could not read the providers: b · Use Refresh to try again.',
    ]);
  });

  it('German', () => {
    expect(message({ state: 'connecting' }, {}, inGerman)).toBe('OpenCode wird gestartet.');
    expect(message({ state: 'disconnected' }, {}, inGerman)).toBe('OpenCode läuft nicht.');
    expect(message({ state: 'error', reason: { kind: 'untrusted' } }, {}, inGerman)).toBe(
      'OpenCode läuft im eingeschränkten Modus nicht.',
    );
    expect(message({ state: 'connected' }, { providersFailure: 'x' }, inGerman)).toBe(
      'Die Anbieter konnten nicht gelesen werden: x · Versuchen Sie es mit „Aktualisieren“ erneut.',
    );
  });
});

describe('an empty answer that is not believed yet shows "reading" (B1)', () => {
  it('0 servers and 0 providers while reading: one loading row each, not the empty row', () => {
    const result = rows([], [], { loaded: false, reading: true });
    expect(result.mcp.children).toHaveLength(1);
    expect(result.mcp.children[0]).toMatchObject({
      id: 'note:mcp:loading',
      kind: 'loading',
      label: 'Reading the MCP servers…',
      accessibleLabel: 'Reading the MCP servers…',
      guide: undefined,
    });
    expect(result.providers.children[0]).toMatchObject({
      id: 'note:providers:loading',
      kind: 'loading',
      label: 'Reading the providers…',
    });
    expect(result.mcp.description).toBeUndefined();
  });

  it('once the answer stands: the empty row, no loading row', () => {
    const result = rows([], [], { loaded: true, reading: false });
    expect(result.mcp.children.map((row) => row.kind)).toEqual(['empty']);
    expect(result.providers.children.map((row) => row.kind)).toEqual(['empty']);
  });

  it('rows that exist are shown, with no loading row, also while "reading"', () => {
    const result = rows([server('a')], [provider('p')], { loaded: false, reading: true });
    expect(result.mcp.children.map((row) => row.kind)).toEqual(['mcp']);
    expect(result.providers.children.map((row) => row.kind)).toEqual(['provider']);
  });

  it('not connected (reading false): no rows at all', () => {
    const result = rows([], [], { loaded: false, reading: false });
    expect(result.mcp.children).toEqual([]);
    expect(result.providers.children).toEqual([]);
  });

  it('German', () => {
    const result = rows([], [], { loaded: false, reading: true, language: 'de', t: inGerman });
    expect(result.mcp.children[0]?.label).toBe('Die MCP-Server werden gelesen …');
    expect(result.providers.children[0]?.label).toBe('Die Anbieter werden gelesen …');
  });
});

describe('the action "Log In to MCP Server" (Q7(a))', () => {
  const login = 'Use "Log In to MCP Server" on this row to sign in from a terminal.';
  const unavailable =
    '"Log In to MCP Server" is not available: the name of this server cannot be passed to the login command.';
  const rowOf = (name: string, options: Parameters<typeof rows>[2] = {}) =>
    rows([server(name, { state: 'needs_auth' })], [], options).mcp.children[0];

  it('a server that needs a login has the action, with its name; the tooltip names it', () => {
    const row = rowOf('docs');
    expect(row?.loginServer).toBe('docs');
    expect(row?.tooltip.split('\n').at(-1)).toBe(login);
    expect(row?.tooltip).not.toContain('opencode mcp auth');
  });

  it('0, 1 and n servers: only the one that needs a login has the action', () => {
    expect(rows([]).mcp.children.map((row) => row.loginServer)).toEqual([undefined]);
    expect(
      rows([server('a', { state: 'needs_auth' })]).mcp.children.map((row) => row.loginServer),
    ).toEqual(['a']);
    const list = rows([
      server('a'),
      server('b', { state: 'needs_auth' }),
      server('c', { state: 'failed', error: 'x' }),
      server('d', { state: 'pending' }),
      server('e', { state: 'disabled' }),
      server('f', { state: 'unknown' }),
      server('g'),
    ]).mcp.children;
    expect(list.map((row) => [row.id, row.loginServer])).toEqual([
      ['mcp:a', undefined],
      ['mcp:b', 'b'],
      ['mcp:c', undefined],
      ['mcp:d', undefined],
      ['mcp:e', undefined],
      ['mcp:f', undefined],
      ['mcp:g', undefined],
    ]);
    for (const row of list.filter((entry) => entry.loginServer === undefined)) {
      expect(row.tooltip, row.id).not.toContain('Log In');
    }
  });

  it('500 servers that all need a login: 200 rows with the action, none for "and 300 more"', () => {
    const many = Array.from({ length: 500 }, (_, index) =>
      server(`s${String(index).padStart(3, '0')}`, { state: 'needs_auth' }),
    );
    const children = rows(many).mcp.children;
    expect(children).toHaveLength(MAX_ROWS + 1);
    expect(children.slice(0, MAX_ROWS).every((row) => row.loginServer !== undefined)).toBe(true);
    expect(children.at(-1)?.loginServer).toBeUndefined();
  });

  it('while OpenCode does not run, the row has no action and no hint', () => {
    const row = rowOf('docs', { canLogin: false });
    expect(row?.loginServer).toBeUndefined();
    expect(row?.tooltip).toBe('docs\nNeeds login');
  });

  it('a name with spaces, quotes, ";" or "$()" is one argument: it has the action, and the name is as given', () => {
    for (const name of ['my server', "it's", 'a;b', '$(touch x)', 'say "hi"', 'x'.repeat(256)]) {
      expect(rowOf(name)?.loginServer, name).toBe(name);
    }
  });

  it('a name that starts with "-" has the action too: the command takes it after "--"', () => {
    for (const name of ['-h', '--help', '--server', '--', '-x']) {
      expect(rowOf(name)?.loginServer, name).toBe(name);
    }
  });

  it('a name that cannot be an argument has none, and says so', () => {
    for (const name of ['a\nb', 'a\u0000b', 'x'.repeat(257)]) {
      const row = rowOf(name);
      expect(row?.loginServer, name).toBeUndefined();
      expect(row?.tooltip.split('\n').at(-1), name).toBe(unavailable);
    }
  });

  it('a name the host cannot put on the command line (a Windows shim) has none, and says so; the others keep it', () => {
    const accepts = (name: string) => !name.includes('%');
    const result = rows(
      [
        server('100%', { state: 'needs_auth' }),
        server('fine', { state: 'needs_auth' }),
        server('also fine', { state: 'needs_auth' }),
      ],
      [],
      { acceptsLogin: accepts },
    ).mcp.children;
    expect(result.map((row) => row.loginServer)).toEqual([undefined, 'fine', 'also fine']);
    expect(
      result
        .find((row) => row.id === 'mcp:100%')
        ?.tooltip.split('\n')
        .at(-1),
    ).toBe(unavailable);
  });

  it('German: the tooltip names the action as the menu does', () => {
    const row = rowOf('a', { language: 'de', t: inGerman });
    expect(row?.tooltip.split('\n').at(-1)).toBe(
      'Verwenden Sie „Beim MCP-Server anmelden“ in dieser Zeile, um sich in einem Terminal anzumelden.',
    );
    expect(rowOf('a\nb', { language: 'de', t: inGerman })?.tooltip.split('\n').at(-1)).toContain(
      '„Beim MCP-Server anmelden“ ist nicht verfügbar',
    );
  });

  it('the label of the action in the manifest is the one the tooltip names', () => {
    const nls = JSON.parse(
      readFileSync(new URL('../../package.nls.json', import.meta.url), 'utf8'),
    ) as Record<string, string>;
    const nlsDe = JSON.parse(
      readFileSync(new URL('../../package.nls.de.json', import.meta.url), 'utf8'),
    ) as Record<string, string>;
    expect(login).toContain(`"${nls['command.status.mcpLogin.title']}"`);
    expect(german[login]).toContain(`„${nlsDe['command.status.mcpLogin.title']}“`);
  });
});

describe('the arguments of the login command (Q7(a))', () => {
  it('the name is the one element after "--server <url> --", whatever it holds', () => {
    for (const name of ['docs', 'my server', 'a;b', '$(x)', '"q"', "it's", '`id`', 'a\\b', '-h']) {
      expect(mcpLoginArgs(name, 'http://127.0.0.1:4096')).toEqual([
        'mcp',
        'auth',
        '--server',
        'http://127.0.0.1:4096',
        '--',
        name,
      ]);
    }
  });

  it('canLogInTo: any name but an empty one, a control character or one over 256 characters', () => {
    for (const name of [
      'a',
      'my server',
      '$(x)',
      'a-b',
      'a--b',
      ' -',
      '-a',
      '--',
      'x'.repeat(256),
      '日本語',
    ]) {
      expect(canLogInTo(name), name).toBe(true);
    }
    for (const name of ['', 'a\tb', 'a\r', '\u007f', 'x'.repeat(257)]) {
      expect(canLogInTo(name), JSON.stringify(name)).toBe(false);
    }
  });
});
