// One reader of the model catalog for everyone who needs it (#189, SPEC-CFG-07, SPEC-CFG-09): the
// provider check and the pickers both read `GET /api/model`, `/api/provider` and `/api/integration`
// on the same events (connect, every catalog event once per burst, the re-reads of an empty
// catalog). Each asked for the three lists on its own, so one `agent.updated` cost six requests.
// The reader joins them: a call that comes while a read of the same location is in flight shares
// that read, so two consumers that start in the same tick (their debounce timers of one event
// fire together) make one set of requests.
//
// A read is joined only while it is still current: the reader counts a version that goes up with
// every catalog event of the store, every change of the connection and every call that asks for
// `fresh` data (a picker that opens, the way back from the login terminal), and a read is shared
// only with calls of the same version, instance (client) and location. So a call never gets
// data that is older than the change it was made for. A read that nobody waits for any more is
// aborted; one that is left behind by a newer version finishes for those who still wait for it.
// A finished read is not kept: the next call asks OpenCode again. No VS Code API here.
import type { StoreChange } from '../store/store';
import type { ApiClient, Catalog } from './client';
import type { ConnectionStatus } from './connection';

export interface CatalogReaderOptions {
  connection: {
    onDidChangeState(listener: (status: ConnectionStatus) => void): { dispose(): void };
  };
  store: { onDidChange(listener: (change: StoreChange) => void): { dispose(): void } };
}

export interface CatalogReadOptions {
  /**
   * The caller needs data that is newer than this call: a read that is in flight began before it
   * and is not joined. Callers that come after it (same version) join the new read.
   */
  fresh?: boolean;
}

/** A read of the three lists, and how many callers wait for it. */
interface Flight {
  client: ApiClient;
  directory: string;
  version: number;
  controller: AbortController;
  waiters: number;
  promise: Promise<Catalog>;
}

/** Why `signal` aborted, as an Error (a caller may abort with any value). */
function reasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('The read was aborted');
}

export class CatalogReader {
  private version = 0;
  private flight: Flight | undefined;
  private readonly subscriptions: { dispose(): void }[];

  constructor(options: CatalogReaderOptions) {
    this.subscriptions = [
      options.connection.onDidChangeState(() => this.version++),
      options.store.onDidChange((change) => {
        if (change.kinds.has('catalog')) this.version++;
      }),
    ];
  }

  /**
   * The catalog of `directory`. Rejects when `signal` aborts (with its reason) or the call fails;
   * a failure is the one of the shared read, so every caller of it sees the same error.
   */
  read(
    client: ApiClient,
    directory: string,
    signal: AbortSignal,
    options: CatalogReadOptions = {},
  ): Promise<Catalog> {
    if (signal.aborted) return Promise.reject(reasonOf(signal));
    if (options.fresh) this.version++;
    let flight = this.flight;
    if (
      !flight ||
      flight.client !== client ||
      flight.directory !== directory ||
      flight.version !== this.version
    ) {
      flight = this.begin(client, directory);
    }
    return this.wait(flight, signal);
  }

  dispose(): void {
    for (const subscription of this.subscriptions.splice(0)) subscription.dispose();
  }

  private begin(client: ApiClient, directory: string): Flight {
    const controller = new AbortController();
    const flight: Flight = {
      client,
      directory,
      version: this.version,
      controller,
      waiters: 0,
      promise: client.catalog(directory, controller.signal).finally(() => {
        if (this.flight === flight) this.flight = undefined;
      }),
    };
    this.flight = flight;
    return flight;
  }

  private wait(flight: Flight, signal: AbortSignal): Promise<Catalog> {
    flight.waiters++;
    return new Promise<Catalog>((resolve, reject) => {
      const onAbort = () => {
        // The last one to give up ends the requests; the others keep the read.
        if (--flight.waiters === 0) {
          if (this.flight === flight) this.flight = undefined;
          flight.controller.abort(reasonOf(signal));
        }
        reject(reasonOf(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      flight.promise.then(
        (catalog) => {
          signal.removeEventListener('abort', onAbort);
          resolve(catalog);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }
}
