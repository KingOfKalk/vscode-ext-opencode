// The providers of OpenCode as the Status view shows them (SPEC-CFG-08): the active providers of
// `GET /api/provider`, each with the login kind taken from the `connections` of its integration
// (`GET /api/integration`), read through the one `CatalogReader` the provider check and the
// pickers share (SPEC-CFG-09), while the view is shown.
//
// What is kept of a provider: its ID, its name and how it is logged in. Never the credential
// `label` or ID, the name of an environment variable, `headers`, `settings` or `body` of a
// provider of the config (all of them come back in clear text, #426 P5), and never the `message`
// or `url` of a connection that needs a login: the catalog is reduced to these few fields at the
// read and dropped. No VS Code API here.
import type { CatalogReader } from '../api/catalogReader';
import type { Catalog } from '../api/client';
import { isRecord, type Json, records, str } from '../api/json';
import { FREE_PROVIDER } from '../api/providers';
import { StatusReader, type StatusReaderOptions } from './reader';

/** How a connection logs a provider in; `external` is a credential OpenCode finds elsewhere. */
export type LoginKind = 'key' | 'oauth' | 'external' | 'env';

/** The order the kinds are listed in. */
const KIND_ORDER: readonly LoginKind[] = ['key', 'oauth', 'external', 'env'];

/**
 * - `logged-in`: a usable connection (`kinds` says which);
 * - `needs-login`: a connection OpenCode reports as `needs_auth` and no usable one;
 * - `free`: the free built-in provider, which needs no login;
 * - `configured`: no connection, but the config of the provider has a key;
 * - `local`: no connection and no key, but a `baseURL` (a local model): no login needed;
 * - `not-set-up`: listed, with no way to use it yet (its key variable is unset).
 */
export type LoginState =
  'logged-in' | 'needs-login' | 'free' | 'configured' | 'local' | 'not-set-up';

export interface ProviderInfo {
  id: string;
  name: string;
  login: LoginState;
  kinds: readonly LoginKind[];
}

const needsAuth = (connection: Json): boolean =>
  isRecord(connection.status) && str(connection.status.status) === 'needs_auth';

/** A non-empty string at `key` of a record (only whether it is there is looked at). */
const has = (value: unknown, key: string): boolean => {
  if (!isRecord(value)) return false;
  const found = value[key];
  return typeof found === 'string' && found !== '';
};

/**
 * The active providers of a catalog, sorted by name. Lenient (NFR-COMP-02): a provider without an
 * ID is skipped, one that OpenCode lists as `disabled` is not shown, and every field that is not
 * named above is ignored.
 */
export function providerInfos(
  catalog: Pick<Catalog, 'providers' | 'integrations'>,
): ProviderInfo[] {
  const integrations = new Map(
    catalog.integrations.map((integration) => [str(integration.id), integration]),
  );
  const found = new Map<string, ProviderInfo>();
  for (const provider of catalog.providers) {
    const id = str(provider.id);
    if (id === undefined || id === '' || str(provider.activation) === 'disabled') continue;
    const connections = records(integrations.get(str(provider.integrationID) ?? id)?.connections);
    const usable = connections.filter((connection) => !needsAuth(connection));
    const kinds = new Set<LoginKind>();
    for (const connection of usable) {
      const type = str(connection.type);
      if (type === 'env') kinds.add('env');
      else if (type === 'credential') {
        const method = str(connection.method);
        kinds.add(method === 'oauth' ? 'oauth' : method === 'external' ? 'external' : 'key');
      }
    }
    let login: LoginState;
    if (kinds.size > 0) login = 'logged-in';
    else if (connections.length > 0) login = 'needs-login';
    else if (id === FREE_PROVIDER) login = 'free';
    else if (has(provider.settings, 'apiKey') || has(provider.options, 'apiKey')) {
      login = 'configured';
    } else if (has(provider.settings, 'baseURL') || has(provider.options, 'baseURL')) {
      login = 'local';
    } else login = 'not-set-up';
    found.set(id, {
      id,
      name: str(provider.name) ?? id,
      login,
      kinds: KIND_ORDER.filter((kind) => kinds.has(kind)),
    });
  }
  return [...found.values()].sort(
    (a, b) =>
      compare(a.name.toLowerCase(), b.name.toLowerCase()) ||
      compare(a.name, b.name) ||
      compare(a.id, b.id),
  );
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** An empty list is read again after these waits, as the provider check does (SPEC-CFG-09). */
export const PROVIDER_RETRY_MS = [1_000, 2_000, 4_000] as const;

export type ProviderReaderOptions = Omit<
  StatusReaderOptions<ProviderInfo[]>,
  'kind' | 'empty' | 'fetch' | 'name' | 'isEmpty' | 'retryDelaysMs'
> & { catalogs: CatalogReader };

/**
 * Reads the catalog while the view is shown. The catalog loads in stages and the first read is
 * empty: the catalog events read it again, and an empty list is read again after 1, 2 and 4 s.
 */
export class ProviderReader extends StatusReader<ProviderInfo[]> {
  constructor({ catalogs, ...options }: ProviderReaderOptions) {
    super({
      ...options,
      kind: 'catalog',
      empty: [],
      name: 'providers',
      isEmpty: (list) => list.length === 0,
      retryDelaysMs: PROVIDER_RETRY_MS,
      fetch: async (client, directory, signal) => {
        const providers = providerInfos(await catalogs.read(client, directory, signal));
        options.log.debug(`Providers read: ${String(providers.length)}`);
        return providers;
      },
    });
  }
}
