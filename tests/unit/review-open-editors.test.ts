// SPEC-CHG-08, FR-CHG-06, FR-CHG-07: files the agent changes while they are open in an editor.
// A document without unsaved changes is left to VS Code; one with unsaved changes gets a warning
// once a step of a session names its file around the time it changed on disk, one per file and
// burst, more than three files one together. Neither version is lost without the user's choice. The
// files OpenCode watches stay bounded and go with their session. A real session store, a fake VS
// Code host and a fake client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import {
  AGENT_GRACE_MS,
  BURST_MAX_MS,
  BURST_MS,
  CANDIDATE_TTL_MS,
  type DocumentChange,
  findGitRoot,
  inside,
  MAX_SINGLE_NOTIFICATIONS,
  MAX_WATCHED,
  OpenEditorGuard,
  type OpenEditorsHost,
  type PickItem,
  type RevertResult,
  ROOT_RETRY_MS,
  SAVE_QUIET_MS,
  WATCH_SYNC_MS,
} from '../../src/review/openEditors';
import { SessionStore } from '../../src/store/store';

let counter = 0;
const ev = (type: string, data: Json): ApiEvent => {
  counter++;
  return { type, id: `evt_${String(counter)}`, created: 1_000 + counter, data, raw: {} };
};

const COMPARE = 'Compare';
const KEEP = 'Keep my version';
const USE = 'Use agent’s version';
const KEEP_ALL = 'Keep my versions';
const USE_ALL = 'Use agent’s versions';

const t = (message: string, ...args: (string | number)[]) =>
  message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

interface Warning {
  message: string;
  actions: string[];
  answer(action: string | undefined): void;
}

/** The VS Code side: documents, folders, links, watchers and the answers of the user. */
class FakeHost implements OpenEditorsHost {
  docs = new Map<string, { path: string; dirty: boolean }>();
  folders = ['/ws'];
  /** Paths that are symbolic links, to their targets. */
  links = new Map<string, string>();
  gitRoots = new Map<string, string>([['/ws', '/ws']]);
  warnings: Warning[] = [];
  confirms: { message: string; action: string; answer(yes: boolean): void }[] = [];
  picks: { items: readonly PickItem[]; answer(path: string | undefined): void }[] = [];
  infos: string[] = [];
  compared: string[] = [];
  reverted: string[] = [];
  /** The version given with each revert. */
  revertVersions: (number | undefined)[] = [];
  revertWorks = true;
  /** What a revert reports instead of the default (the VS Code side's checks, tested on their own). */
  revertResult?: (path: string) => RevertResult | undefined;
  /** The version of each document; each edit adds one. */
  versions = new Map<string, number>();
  calls = 0;
  private readonly fileListeners = new Set<(path: string) => void>();
  private readonly docListeners = new Set<(change: DocumentChange) => void>();

  documents() {
    this.calls++;
    return [...this.docs.values()].map((doc) => ({ ...doc }));
  }
  workspaceFolders() {
    this.calls++;
    return this.folders;
  }
  /** Paths that are not on disk. */
  missing = new Set<string>();
  realpath(path: string) {
    return Promise.resolve(this.missing.has(path) ? undefined : (this.links.get(path) ?? path));
  }
  gitRoot(directory: string) {
    return Promise.resolve(this.gitRoots.get(directory));
  }
  onDidChangeFile(listener: (path: string) => void) {
    this.calls++;
    this.fileListeners.add(listener);
    return { dispose: () => this.fileListeners.delete(listener) };
  }
  onDidChangeDocument(listener: (change: DocumentChange) => void) {
    this.calls++;
    this.docListeners.add(listener);
    return { dispose: () => this.docListeners.delete(listener) };
  }
  onDidChangeWorkspaceFolders() {
    return { dispose: () => undefined };
  }
  warn(message: string, ...actions: string[]) {
    return new Promise<string | undefined>((resolve) => {
      this.warnings.push({ message, actions, answer: resolve });
    });
  }
  confirm(message: string, action: string) {
    return new Promise<boolean>((resolve) => {
      this.confirms.push({ message, action, answer: resolve });
    });
  }
  pick(items: readonly PickItem[]) {
    return new Promise<string | undefined>((resolve) => {
      this.picks.push({ items, answer: resolve });
    });
  }
  info(message: string) {
    this.infos.push(message);
  }
  compare(path: string) {
    this.compared.push(path);
    return Promise.resolve();
  }
  version(path: string) {
    return this.docs.has(path) ? (this.versions.get(path) ?? 1) : undefined;
  }
  revert(path: string, version?: number): Promise<RevertResult> {
    this.reverted.push(path);
    this.revertVersions.push(version);
    const result = this.revertResult?.(path);
    if (result) return Promise.resolve(result);
    if (!this.revertWorks) return Promise.resolve({ outcome: 'failed', others: [] });
    this.set(path, false);
    return Promise.resolve({ outcome: 'reverted', others: [] });
  }
  relativePath(path: string) {
    return path.replace(/^\/ws\//, '');
  }

  /** The watcher saw the file change. */
  touch(path: string): void {
    for (const listener of [...this.fileListeners]) listener(path);
  }
  /** The user types in a document with unsaved changes: its version goes up. */
  edit(path: string): void {
    this.versions.set(path, (this.versions.get(path) ?? 1) + 1);
  }
  /** The user saves a document: no unsaved changes, and VS Code says it was a save. */
  save(path: string): void {
    this.docs.set(path, { path, dirty: false });
    for (const listener of [...this.docListeners]) {
      listener({ path, dirty: false, open: true, saved: true });
    }
  }
  /** A document opens, or its unsaved state changes (`dirty`), or it closes (`undefined`). */
  set(path: string, dirty: boolean | undefined): void {
    if (dirty === undefined) this.docs.delete(path);
    else this.docs.set(path, { path, dirty });
    for (const listener of [...this.docListeners]) {
      listener({ path, dirty: dirty ?? false, open: dirty !== undefined });
    }
  }
}

const watchCalls: string[] = [];
const client = {
  fails: false,
  watchFile: vi.fn((directory: string, path: string) => {
    watchCalls.push(`watch ${directory} ${path}`);
    return client.fails ? Promise.reject(new Error('x')) : Promise.resolve();
  }),
  unwatchFile: vi.fn((directory: string, path: string) => {
    watchCalls.push(`unwatch ${directory} ${path}`);
    return Promise.resolve();
  }),
};

const log = { info: vi.fn<(m: string) => void>(), debug: vi.fn<(m: string) => void>() };
let store: SessionStore;
let host: FakeHost;
let guard: OpenEditorGuard;
let connected = true;

function makeGuard(
  limits?: { watched?: number; agentFiles?: number },
  platform: NodeJS.Platform = 'linux',
): OpenEditorGuard {
  return new OpenEditorGuard({
    store,
    client: () => (connected ? client : undefined),
    rootFolder: () => '/ws',
    host,
    log,
    t,
    limits,
    platform,
  });
}

let steps = 0;
/** A step of the session ended and named these files (relative to the Git root). */
function step(files: string[], sessionID = 'ses_a'): void {
  steps++;
  store.applyEvent(
    ev('session.step.ended', {
      sessionID,
      assistantMessageID: `msg_a${String(steps)}`,
      finish: 'stop',
      cost: 0,
      tokens: {},
      snapshot: 'snap',
      files,
    }),
  );
}

/** The last step failed after it ended, with the same files: on Stop, 2.4.3 sends both. */
function stepFailed(files: string[], sessionID = 'ses_a'): void {
  store.applyEvent(
    ev('session.step.failed', {
      sessionID,
      assistantMessageID: `msg_a${String(steps)}`,
      error: { type: 'aborted', message: 'Stopped' },
      snapshot: 'snap',
      files,
    }),
  );
}

function session(sessionID: string, directory = '/ws'): void {
  store.applyEvent(ev('session.created', { sessionID, location: { directory } }));
  store.applyEvent(
    ev('session.inbox.enqueued', {
      sessionID,
      inboxID: `msg_u_${sessionID}`,
      item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
    }),
  );
  store.applyEvent(ev('session.inbox.delivered', { sessionID, inboxID: `msg_u_${sessionID}` }));
}

/** Lets the guard finish its work and the burst end. */
async function settle(ms = BURST_MS): Promise<void> {
  await guard.settled();
  await vi.advanceTimersByTimeAsync(ms);
  await guard.settled();
}

/** Opens documents in the workspace folder; `dirty` ones have unsaved changes. */
function open(names: string[], dirty = true): string[] {
  return names.map((name) => {
    const path = `/ws/${name}`;
    host.set(path, dirty);
    return path;
  });
}

const names = (n: number) =>
  Array.from({ length: n }, (_, i) => `f${String(i).padStart(4, '0')}.ts`);

beforeEach(() => {
  vi.useFakeTimers();
  counter = 0;
  steps = 0;
  connected = true;
  client.fails = false;
  watchCalls.length = 0;
  client.watchFile.mockClear();
  client.unwatchFile.mockClear();
  log.info.mockClear();
  log.debug.mockClear();
  store = new SessionStore({ debug: vi.fn(), warn: vi.fn() });
  host = new FakeHost();
  guard = makeGuard();
  session('ses_a');
});

afterEach(() => {
  guard.dispose();
  vi.useRealTimers();
});

describe('activation (SPEC-INST-02)', () => {
  it('touches no document, folder or watcher before the store changes', () => {
    host = new FakeHost();
    const late = new OpenEditorGuard({
      store: new SessionStore({ debug: vi.fn(), warn: vi.fn() }),
      client: () => client,
      rootFolder: () => '/ws',
      host,
      log,
      t,
    });
    expect(host.calls).toBe(0);
    late.dispose();
  });
});

describe('documents without unsaved changes (FR-CHG-06, AC-1)', () => {
  it('are left to VS Code: no warning, no revert', async () => {
    const [path = ''] = open(['a.ts'], false);
    await settle();
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toEqual([]);
    expect(host.reverted).toEqual([]);
  });

  it("the extension's own Discard (SPEC-CHG-05, #233): an edit, its save, then the watcher's event: no warning", async () => {
    const [path = ''] = open(['a.ts'], false);
    await settle();
    // The agent changed the file; a step names it.
    host.touch(path);
    step(['a.ts']);
    await settle();
    // Discard: one WorkspaceEdit (unsaved for a moment), saved at once, then the watcher reports it.
    host.set(path, true);
    host.save(path);
    host.touch(path);
    await settle();
    // A file Discard creates or deletes has no document with unsaved changes either.
    host.touch('/ws/gone.ts');
    await settle(AGENT_GRACE_MS);
    expect(host.warnings).toEqual([]);
    expect(host.reverted).toEqual([]);
  });
});

describe('a document with unsaved changes (FR-CHG-07, AC-2)', () => {
  it('0 open editors: nothing to warn about', async () => {
    await settle();
    host.touch('/ws/a.ts');
    step(['a.ts']);
    await settle();
    expect(host.warnings).toEqual([]);
  });

  it('1 dirty: one warning with Compare, Keep my version and Use agent’s version, nothing reverted', async () => {
    const [path = ''] = open(['a.ts']);
    await settle();
    // The watcher reports the write before the step ends.
    host.touch(path);
    await settle();
    expect(host.warnings).toEqual([]);
    step(['a.ts']);
    await settle();
    expect(host.warnings.map(({ message, actions }) => ({ message, actions }))).toEqual([
      {
        message: 'OpenCode changed a.ts, which has unsaved changes.',
        actions: [COMPARE, KEEP, USE],
      },
    ]);
    expect(host.reverted).toEqual([]);
    expect(host.docs.get(path)?.dirty).toBe(true);
    expect(log.info).toHaveBeenCalledWith(
      'OpenCode changed 1 files that have unsaved changes; notified',
    );
  });

  it('also when the step ends first and the event comes up to AGENT_GRACE_MS later, not after', async () => {
    const [a = '', b = ''] = open(['a.ts', 'b.ts']);
    await settle();
    step(['a.ts', 'b.ts']);
    await settle(AGENT_GRACE_MS - 1_000);
    host.touch(a);
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed a.ts, which has unsaved changes.',
    ]);
    await settle(2_000);
    host.touch(b);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });

  it('a change no step names (the user’s own tools) gives nothing, also after CANDIDATE_TTL_MS', async () => {
    const [path = ''] = open(['a.ts']);
    await settle();
    host.touch(path);
    step(['other.ts']);
    await settle(CANDIDATE_TTL_MS + 1_000);
    // The step comes too late for that event.
    step(['a.ts']);
    await settle();
    expect(host.warnings).toEqual([]);
  });

  it('a file of another session’s folder resolves against that folder’s Git root', async () => {
    host.gitRoots.set('/ws/pkg', '/ws');
    session('ses_b', '/ws/pkg');
    const [path = ''] = open(['pkg/a.ts']);
    await settle();
    host.touch(path);
    step(['pkg/a.ts'], 'ses_b');
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed a.ts, which has unsaved changes.',
    ]);
  });

  it('OpenCode’s filesystem.changed counts as an event; an unlink does not', async () => {
    const [a = '', b = ''] = open(['a.ts', 'b.ts']);
    await settle();
    store.applyEvent(ev('filesystem.changed', { file: a, event: 'change' }));
    store.applyEvent(ev('filesystem.changed', { file: b, event: 'unlink' }));
    step(['a.ts', 'b.ts']);
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed a.ts, which has unsaved changes.',
    ]);
  });

  it('OpenCode’s event through a symbolic link finds the document by its real path', async () => {
    const [path = ''] = open(['a.ts']);
    host.links.set('/link/a.ts', path);
    await settle();
    store.applyEvent(ev('filesystem.changed', { file: '/link/a.ts', event: 'change' }));
    step(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });

  it('a document whose file was not there when it opened is found once the file is', async () => {
    host.missing.add('/ws/new.ts');
    const [path = ''] = open(['new.ts']);
    await settle();
    host.missing.clear();
    host.touch(path);
    step(['new.ts']);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });

  it('a very long name is shown whole', async () => {
    const long = `${'n'.repeat(10_000)}.ts`;
    const [path = ''] = open([long]);
    await settle();
    host.touch(path);
    step([long]);
    await settle();
    expect(host.warnings[0]?.message).toBe(`OpenCode changed ${long}, which has unsaved changes.`);
  });
});

describe('bursts: one notification per file', () => {
  it('the same file changed 10 times in a burst, by 10 steps: one notification', async () => {
    const [path = ''] = open(['a.ts']);
    await settle();
    for (let i = 0; i < 10; i++) {
      host.touch(path);
      store.applyEvent(ev('filesystem.changed', { file: path, event: 'change' }));
      step(['a.ts']);
      await settle(10);
    }
    await settle();
    // While it is pending, more events of the same write add none.
    for (let i = 0; i < 10; i++) {
      host.touch(path);
      store.applyEvent(ev('filesystem.changed', { file: path, event: 'change' }));
    }
    await settle();
    expect(host.warnings).toHaveLength(1);
    // Newer writes (steps) while it is pending: one more notification for the burst (N2, #250).
    for (let i = 0; i < 10; i++) {
      host.touch(path);
      step(['a.ts']);
    }
    await settle();
    expect(host.warnings).toHaveLength(2);
  });

  it('a late repeat of the same write after the answer adds none; a new write does', async () => {
    const [path = ''] = open(['a.ts']);
    await settle();
    host.touch(path);
    step(['a.ts']);
    await settle();
    host.warnings[0]?.answer(undefined);
    await settle();
    // The watcher reports the old write once more: no step names the file again.
    host.touch(path);
    await settle();
    expect(host.warnings).toHaveLength(1);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(2);
  });

  it('files of one burst are notified together, at the latest after BURST_MAX_MS', async () => {
    // One file every 250 ms: each restarts the wait of BURST_MS, until BURST_MAX_MS (2 s) ends
    // the burst with the 8 files of 0 to 1,750 ms; the 2 after it are the next burst.
    const all = names(10);
    const paths = open(all);
    await settle();
    for (const [index, path] of paths.entries()) {
      host.touch(path);
      step([all[index] ?? '']);
      await guard.settled();
      await vi.advanceTimersByTimeAsync(BURST_MS - 50);
    }
    await settle(BURST_MAX_MS);
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed 8 files with unsaved changes.',
      'OpenCode changed f0008.ts, which has unsaved changes.',
      'OpenCode changed f0009.ts, which has unsaved changes.',
    ]);
  });
});

describe('how many files: one each up to three, one together for more', () => {
  it.each([2, MAX_SINGLE_NOTIFICATIONS])(
    '%i dirty in one step: one notification each',
    async (n) => {
      const paths = open(names(n));
      await settle();
      for (const path of paths) host.touch(path);
      step(names(n));
      await settle();
      expect(host.warnings.map(({ message }) => message)).toEqual(
        names(n).map((name) => `OpenCode changed ${name}, which has unsaved changes.`),
      );
    },
  );

  it('30 dirty in one step: one notification; Compare opens a Quick Pick of the 30', async () => {
    const paths = open(names(30));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(30));
    await settle();
    expect(host.warnings.map(({ message, actions }) => ({ message, actions }))).toEqual([
      {
        message: 'OpenCode changed 30 files with unsaved changes.',
        actions: [COMPARE, KEEP_ALL, USE_ALL],
      },
    ]);
    host.warnings[0]?.answer(COMPARE);
    await settle();
    expect(host.picks[0]?.items).toHaveLength(30);
    expect(host.picks[0]?.items[0]).toEqual({
      label: 'f0000.ts',
      description: 'f0000.ts',
      path: '/ws/f0000.ts',
    });
    host.picks[0]?.answer('/ws/f0007.ts');
    await settle();
    // The file chosen is compared and gets its own notification; the other 29 stay together.
    expect(host.compared).toEqual(['/ws/f0007.ts']);
    expect(host.warnings.slice(1).map(({ message }) => message)).toEqual([
      'OpenCode changed f0007.ts, which has unsaved changes.',
      'OpenCode changed 29 files with unsaved changes.',
    ]);
    expect(host.reverted).toEqual([]);
  });

  it('1,000 dirty in one step: one notification, Keep my versions keeps all', async () => {
    const paths = open(names(1_000));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(1_000));
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed 1000 files with unsaved changes.',
    ]);
    host.warnings[0]?.answer(KEEP_ALL);
    await settle();
    expect(log.info).toHaveBeenCalledWith("Kept the user's version of 1000 files");
    // The same writes reported again: nothing; the next step that writes them all: one again.
    for (const path of paths) host.touch(path);
    await settle();
    expect(host.warnings).toHaveLength(1);
    for (const path of paths) host.touch(path);
    step(names(1_000));
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed 1000 files with unsaved changes.',
      'OpenCode changed 1000 files with unsaved changes.',
    ]);
    expect(host.reverted).toEqual([]);
  });

  it('Use agent’s versions asks with a modal naming the count; Cancel brings the notification back', async () => {
    const paths = open(names(4));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(4));
    await settle();
    host.warnings[0]?.answer(USE_ALL);
    await settle();
    expect(host.confirms.map(({ message, action }) => ({ message, action }))).toEqual([
      {
        message:
          'Use OpenCode’s version of 4 files? Your unsaved changes to them will be discarded.',
        action: USE_ALL,
      },
    ]);
    host.confirms[0]?.answer(false);
    await settle();
    expect(host.reverted).toEqual([]);
    expect(host.warnings).toHaveLength(2);
    host.warnings[1]?.answer(USE_ALL);
    await settle();
    host.confirms[1]?.answer(true);
    await settle();
    expect(host.reverted).toEqual(paths);
  });
});

describe('the answers: neither version is lost without the user’s choice', () => {
  async function warned(): Promise<string> {
    const [path = ''] = open(['a.ts']);
    await settle();
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(1);
    return path;
  }

  it('Keep my version reverts nothing; the same write adds no notification, a later step of the agent does (review 1, major 2)', async () => {
    const path = await warned();
    host.warnings[0]?.answer(KEEP);
    await settle();
    // The watchers report the same write again: no step named the file since.
    host.touch(path);
    store.applyEvent(ev('filesystem.changed', { file: path, event: 'change' }));
    await settle(CANDIDATE_TTL_MS);
    expect(host.warnings).toHaveLength(1);
    expect(host.reverted).toEqual([]);
    // An hour later the agent writes the file again, the document still unsaved: warned again.
    await settle(60 * 60_000);
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(2);
    expect(host.reverted).toEqual([]);
  });

  it('closing the notification reverts nothing', async () => {
    await warned();
    host.warnings[0]?.answer(undefined);
    await settle();
    expect(host.reverted).toEqual([]);
  });

  it('Compare opens the comparison and brings the notification back', async () => {
    const path = await warned();
    host.warnings[0]?.answer(COMPARE);
    await settle();
    expect(host.compared).toEqual([path]);
    expect(host.warnings).toHaveLength(2);
    expect(host.reverted).toEqual([]);
  });

  it('Use agent’s version reverts that document only', async () => {
    const path = await warned();
    open(['b.ts']);
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.reverted).toEqual([path]);
    expect(host.docs.get('/ws/b.ts')?.dirty).toBe(true);
  });

  it('Use agent’s version keeps changes made after a save in between, and says so', async () => {
    const path = await warned();
    host.set(path, false);
    host.set(path, true);
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.reverted).toEqual([]);
    expect(host.infos).toEqual([
      'a.ts changed in the editor since; your unsaved changes were kept.',
    ]);
  });

  it('Use agent’s version on a closed document does nothing; a failed revert says so', async () => {
    const path = await warned();
    host.set(path, undefined);
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.reverted).toEqual([]);
    host.set(path, true);
    host.touch(path);
    step(['a.ts']);
    await settle();
    host.revertWorks = false;
    host.warnings[1]?.answer(USE);
    await settle();
    expect(host.infos).toEqual([
      'Could not load OpenCode’s version of a.ts; your unsaved changes were kept.',
    ]);
  });

  it('Compare after the document was saved ends the notification', async () => {
    const path = await warned();
    host.set(path, false);
    host.warnings[0]?.answer(COMPARE);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });
});

describe('review 1: Use agent’s version reverts only what the user chose', () => {
  async function warnedOne(): Promise<string> {
    const [path = ''] = open(['a.ts']);
    await settle();
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(1);
    return path;
  }
  /** `n` files warned about together; Use agent's versions chosen and confirmed. */
  async function usedAll(n: number, before?: (paths: string[]) => void): Promise<string[]> {
    const paths = open(names(n));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(n));
    await settle();
    host.warnings[0]?.answer(USE_ALL);
    await settle();
    before?.(paths);
    host.confirms[0]?.answer(true);
    await settle();
    return paths;
  }
  const notActive = (at: string) => (path: string) =>
    path === at ? ({ outcome: 'notActive', others: [] } as const) : undefined;

  it('blocker 1 (c): 4 files, the 2nd cannot be made the active editor: the group stops there, the rest keep their changes', async () => {
    host.revertResult = notActive('/ws/f0001.ts');
    const paths = await usedAll(4);
    expect(host.reverted).toEqual(paths.slice(0, 2));
    expect(paths.slice(1).map((path) => host.docs.get(path)?.dirty)).toEqual([true, true, true]);
    expect(host.infos).toEqual([
      'Could not show f0001.ts as the active editor, so OpenCode’s version was not loaded; the other 2 files keep your unsaved changes too.',
    ]);
  });

  it('blocker 1 (c): 1,000 files, the 1st cannot be made the active editor: nothing else is reverted', async () => {
    host.revertResult = notActive('/ws/f0000.ts');
    const paths = await usedAll(1_000);
    expect(host.reverted).toEqual([paths[0]]);
    expect(host.infos).toEqual([
      'Could not show f0000.ts as the active editor, so OpenCode’s version was not loaded; the other 999 files keep your unsaved changes too.',
    ]);
  });

  it('blocker 1 (c): 1 file that cannot be made the active editor keeps its changes', async () => {
    const path = await warnedOne();
    host.revertResult = notActive(path);
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.docs.get(path)?.dirty).toBe(true);
    expect(host.infos).toEqual([
      'Could not show a.ts as the active editor, so OpenCode’s version was not loaded; your unsaved changes were kept.',
    ]);
  });

  it('blocker 1 (b): 0 other documents lost changes: no further warning', async () => {
    await warnedOne();
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });

  it('blocker 1 (b): 1 other document lost its changes: a warning names it, with Undo', async () => {
    const path = await warnedOne();
    open(['b.ts']);
    host.revertResult = (at) => {
      host.set(at, false);
      return { outcome: 'reverted', others: ['/ws/b.ts'] };
    };
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.reverted).toEqual([path]);
    expect(host.warnings.slice(1).map(({ message, actions }) => ({ message, actions }))).toEqual([
      {
        message: 'b.ts lost its unsaved changes too; Undo in its editor brings them back.',
        actions: [],
      },
    ]);
  });

  it('blocker 1 (b): 30 other documents lost changes: one warning names 10 of them; the group stops', async () => {
    const others = open(names(40).slice(10));
    host.revertResult = (at) => {
      host.set(at, false);
      return { outcome: 'reverted', others };
    };
    const paths = await usedAll(4);
    expect(host.reverted).toEqual([paths[0]]);
    expect(host.warnings.slice(1).map(({ message }) => message)).toEqual([
      `30 other files lost their unsaved changes too (${names(20).slice(10).join(', ')}, …); Undo in their editors brings them back.`,
    ]);
    expect(host.infos).toEqual([
      'Stopped after f0000.ts: other files lost their unsaved changes as well. The other 3 files keep your unsaved changes.',
    ]);
  });

  it('major 3: edits since the warning: a modal asks first; Cancel keeps them', async () => {
    const path = await warnedOne();
    host.edit(path);
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.confirms.map(({ message, action }) => ({ message, action }))).toEqual([
      {
        message: 'a.ts changed in the editor since the warning. Discard all its unsaved changes?',
        action: USE,
      },
    ]);
    host.confirms[0]?.answer(false);
    await settle();
    expect(host.reverted).toEqual([]);
    expect(host.docs.get(path)?.dirty).toBe(true);
  });

  it('major 3: edits since the warning, confirmed: reverted, with the version the user confirmed', async () => {
    const path = await warnedOne();
    host.edit(path);
    host.warnings[0]?.answer(USE);
    await settle();
    host.confirms[0]?.answer(true);
    await settle();
    expect(host.reverted).toEqual([path]);
    expect(host.revertVersions).toEqual([2]);
  });

  it('major 3: no edits since the warning: no modal, the version of the warning', async () => {
    const path = await warnedOne();
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.confirms).toEqual([]);
    expect(host.reverted).toEqual([path]);
    expect(host.revertVersions).toEqual([1]);
  });

  it('major 3: typed again between the modal and the revert: kept, and said', async () => {
    const path = await warnedOne();
    host.revertResult = () => ({ outcome: 'changed', others: [] });
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.docs.get(path)?.dirty).toBe(true);
    expect(host.infos).toEqual([
      'a.ts changed in the editor since; your unsaved changes were kept.',
    ]);
  });

  it('major 3: 2 of 4 files edited since the group warning: one more modal; Cancel keeps those 2', async () => {
    const paths = open(names(4));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(4));
    await settle();
    host.edit(paths[1] ?? '');
    host.edit(paths[2] ?? '');
    host.warnings[0]?.answer(USE_ALL);
    await settle();
    host.confirms[0]?.answer(true);
    await settle();
    expect(host.confirms[1]?.message).toBe(
      '2 of these files changed in the editor since the warning. Discard all their unsaved changes too?',
    );
    host.confirms[1]?.answer(false);
    await settle();
    expect(host.reverted).toEqual([paths[0], paths[3]]);
    expect(host.infos).toEqual([
      '2 files changed in the editor since the warning; your unsaved changes to them were kept.',
    ]);
  });

  it('minor 7: a document saved before Use is not reverted (1, and 1 of 4)', async () => {
    const path = await warnedOne();
    host.set(path, false);
    host.warnings[0]?.answer(USE);
    await settle();
    expect(host.reverted).toEqual([]);
    host.warnings.length = 0;
    host.confirms.length = 0;
    const paths = await usedAll(4, (all) => host.set(all[1] ?? '', false));
    expect(host.reverted).toEqual([paths[0], paths[2], paths[3]]);
  });
});

describe('review 1: which events and steps count', () => {
  it('minor 4: the watcher event of the user’s own save is not the agent’s; a write after SAVE_QUIET_MS is', async () => {
    const [path = ''] = open(['a.ts'], false);
    await settle();
    // The agent wrote while the document was clean; the user types, saves and types on.
    step(['a.ts']);
    await settle();
    host.set(path, true);
    host.save(path);
    host.set(path, true);
    host.touch(path);
    store.applyEvent(ev('filesystem.changed', { file: path, event: 'change' }));
    await settle(SAVE_QUIET_MS - 500);
    expect(host.warnings).toEqual([]);
    await settle(SAVE_QUIET_MS);
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });

  it('minor 5: a step that ended and then failed (Stop) with the same files warns once', async () => {
    const [path = ''] = open(['a.ts']);
    await settle();
    host.touch(path);
    step(['a.ts']);
    stepFailed(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(1);
    host.warnings[0]?.answer(undefined);
    await settle();
    host.touch(path);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });

  it('minor 8: a file open by its path and through a link, both unsaved: a warning for each', async () => {
    host.links.set('/ws/link.ts', '/ws/a.ts');
    open(['a.ts', 'link.ts']);
    await settle();
    store.applyEvent(ev('filesystem.changed', { file: '/ws/a.ts', event: 'change' }));
    step(['a.ts']);
    await settle();
    expect(host.warnings.map(({ message }) => message).sort()).toEqual([
      'OpenCode changed a.ts, which has unsaved changes.',
      'OpenCode changed link.ts, which has unsaved changes.',
    ]);
  });

  it('minor 9: no Git root yet: looked for again after ROOT_RETRY_MS', async () => {
    host.gitRoots.clear();
    const [path = ''] = open(['a.ts']);
    await settle();
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toEqual([]);
    host.gitRoots.set('/ws', '/ws');
    await settle(ROOT_RETRY_MS);
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });

  it.each([
    ['darwin', 1],
    ['win32', 1],
    ['linux', 0],
  ] as const)(
    'minor 10: on %s a watcher path in another case is the same file: %i warning',
    async (platform, count) => {
      guard.dispose();
      guard = makeGuard(undefined, platform);
      // It starts with the store's next change.
      session('ses_c');
      const [path = ''] = open(['a.ts']);
      await settle();
      host.touch(path.toUpperCase());
      step(['a.ts']);
      await settle();
      expect(host.warnings).toHaveLength(count);
    },
  );

  it('minor 11: Keep my versions logs the files kept, not those notified', async () => {
    const paths = open(names(4));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(4));
    await settle();
    host.set(paths[0] ?? '', false);
    host.warnings[0]?.answer(KEEP_ALL);
    await settle();
    expect(log.info).toHaveBeenCalledWith("Kept the user's version of 3 files");
  });
});

describe('#250 N2: an unanswered notification does not swallow a later write', () => {
  /** `n` files, all written by one step and warned about; nobody answers. */
  async function warnedAbout(n: number): Promise<string[]> {
    const paths = open(names(n));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(n));
    await settle();
    return paths;
  }

  it('0 pending: the first write warns, as before', async () => {
    await warnedAbout(1);
    expect(host.warnings).toHaveLength(1);
  });

  it('1 pending: write 1 unanswered, write 2 in a later step warns again; answering that one acts', async () => {
    const [path = ''] = await warnedAbout(1);
    await settle(5 * 60_000);
    host.touch(path);
    step(['f0000.ts']);
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed f0000.ts, which has unsaved changes.',
      'OpenCode changed f0000.ts, which has unsaved changes.',
    ]);
    host.warnings[1]?.answer(USE);
    await settle();
    expect(host.reverted).toEqual([path]);
  });

  it('1 pending: the same write reported again adds none', async () => {
    const [path = ''] = await warnedAbout(1);
    host.touch(path);
    store.applyEvent(ev('filesystem.changed', { file: path, event: 'change' }));
    await settle(CANDIDATE_TTL_MS);
    expect(host.warnings).toHaveLength(1);
  });

  it('1 pending: the older notification, once the newer one is out, does not come back after Compare', async () => {
    const [path = ''] = await warnedAbout(1);
    host.touch(path);
    step(['f0000.ts']);
    await settle();
    expect(host.warnings).toHaveLength(2);
    host.warnings[0]?.answer(COMPARE);
    await settle();
    expect(host.compared).toEqual([path]);
    expect(host.warnings).toHaveLength(2);
    // The newer one is the one in charge: Compare brings it back.
    host.warnings[1]?.answer(COMPARE);
    await settle();
    expect(host.warnings).toHaveLength(3);
  });

  it('3 pending (one each): a later step naming all three warns for each', async () => {
    const paths = await warnedAbout(3);
    expect(host.warnings).toHaveLength(3);
    for (const path of paths) host.touch(path);
    step(names(3));
    await settle();
    expect(host.warnings).toHaveLength(6);
  });

  it('30 pending together: a later step gives a second notification for the 30', async () => {
    const paths = await warnedAbout(30);
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed 30 files with unsaved changes.',
    ]);
    for (const path of paths) host.touch(path);
    step(names(30));
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed 30 files with unsaved changes.',
      'OpenCode changed 30 files with unsaved changes.',
    ]);
    host.warnings[1]?.answer(USE_ALL);
    await settle();
    host.confirms[0]?.answer(true);
    await settle();
    expect(host.reverted).toEqual(paths);
  });

  it('1,000 pending together: a later step gives a second notification for the 1,000', async () => {
    const paths = await warnedAbout(1_000);
    for (const path of paths) host.touch(path);
    step(names(1_000));
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed 1000 files with unsaved changes.',
      'OpenCode changed 1000 files with unsaved changes.',
    ]);
  });

  it('only the files the later step names warn again', async () => {
    const [a = '', b = ''] = await warnedAbout(2);
    host.touch(a);
    host.touch(b);
    step(['f0001.ts']);
    await settle();
    expect(host.warnings.map(({ message }) => message)).toEqual([
      'OpenCode changed f0000.ts, which has unsaved changes.',
      'OpenCode changed f0001.ts, which has unsaved changes.',
      'OpenCode changed f0001.ts, which has unsaved changes.',
    ]);
  });
});

describe('#250 hardening: the same step again refreshes its time, not its sequence number', () => {
  it('a step that fails on Stop a minute after it ended is still the agent’s write, and warns once', async () => {
    const [path = ''] = open(['a.ts']);
    await settle();
    step(['a.ts']);
    await settle(2 * AGENT_GRACE_MS);
    // 2.4.3 sends the failed step on Stop, with the same files; the watcher reports the write now.
    stepFailed(['a.ts']);
    host.touch(path);
    await settle();
    expect(host.warnings).toHaveLength(1);
    host.warnings[0]?.answer(undefined);
    await settle();
    // The same step again adds no notification: it is the same write.
    stepFailed(['a.ts']);
    host.touch(path);
    await settle();
    expect(host.warnings).toHaveLength(1);
  });
});

describe('#250 N3: Use agent’s version stops a group when the command ran and the target is still dirty', () => {
  const stillDirty = (at: string) => (path: string) =>
    path === at ? ({ outcome: 'stillDirty', others: [] } as const) : undefined;
  async function used(n: number): Promise<string[]> {
    const paths = open(names(n));
    await settle();
    for (const path of paths) host.touch(path);
    step(names(n));
    await settle();
    host.warnings[0]?.answer(n <= MAX_SINGLE_NOTIFICATIONS ? USE : USE_ALL);
    await settle();
    host.confirms[0]?.answer(true);
    await settle();
    return paths;
  }

  it('1 file: the changes are kept, and it says so', async () => {
    host.revertResult = stillDirty('/ws/f0000.ts');
    await used(1);
    expect(host.infos).toEqual([
      'Could not load OpenCode’s version of f0000.ts; your unsaved changes were kept.',
    ]);
  });

  it('4 files, the 2nd still dirty: the group stops there, the count of the rest is named', async () => {
    host.revertResult = stillDirty('/ws/f0001.ts');
    const paths = await used(4);
    expect(host.reverted).toEqual(paths.slice(0, 2));
    expect(paths.slice(1).map((path) => host.docs.get(path)?.dirty)).toEqual([true, true, true]);
    expect(host.infos).toEqual([
      'Could not load OpenCode’s version of f0001.ts; the other 2 files keep your unsaved changes too.',
    ]);
  });

  it('the 4th of 4 still dirty: nothing is left, the plain message', async () => {
    host.revertResult = stillDirty('/ws/f0003.ts');
    const paths = await used(4);
    expect(host.reverted).toEqual(paths);
    expect(host.infos).toEqual([
      'Could not load OpenCode’s version of f0003.ts; your unsaved changes were kept.',
    ]);
  });

  it('the 3rd of 4 still dirty: one file is left, the singular form', async () => {
    host.revertResult = stillDirty('/ws/f0002.ts');
    await used(4);
    expect(host.infos).toEqual([
      'Could not load OpenCode’s version of f0002.ts; the other 1 file keeps your unsaved changes too.',
    ]);
  });

  it('1,000 files, the 1st still dirty: nothing else is reverted', async () => {
    host.revertResult = stillDirty('/ws/f0000.ts');
    const paths = await used(1_000);
    expect(host.reverted).toEqual([paths[0]]);
    expect(host.infos).toEqual([
      'Could not load OpenCode’s version of f0000.ts; the other 999 files keep your unsaved changes too.',
    ]);
  });

  it('a file that is not open (failed) does not stop the group', async () => {
    host.revertResult = (path) =>
      path === '/ws/f0001.ts' ? { outcome: 'failed', others: [] } : undefined;
    const paths = await used(4);
    expect(host.reverted).toEqual(paths);
  });
});

describe('paths outside the workspace folders are ignored', () => {
  it('a file outside the workspace', async () => {
    host.gitRoots.set('/ws', '/');
    host.set('/other/x.ts', true);
    await settle();
    host.touch('/other/x.ts');
    step(['other/x.ts']);
    await settle();
    expect(host.warnings).toEqual([]);
  });

  it('a symbolic link in the workspace to a file outside', async () => {
    host.links.set('/ws/link.ts', '/outside/x.ts');
    host.gitRoots.set('/ws', '/');
    open(['link.ts']);
    await settle();
    host.touch('/ws/link.ts');
    step(['outside/x.ts', 'ws/link.ts']);
    await settle();
    expect(host.warnings).toEqual([]);
  });

  it('a step path that leaves the Git root, or is absolute', () => {
    expect(inside('/ws', '../x.ts')).toBeUndefined();
    expect(inside('/ws', 'a/../../x.ts')).toBeUndefined();
    expect(inside('/ws', '/ws/a.ts')).toBeUndefined();
    expect(inside('/ws', '')).toBeUndefined();
    expect(inside('/ws', 'a/b.ts')).toBe('/ws/a/b.ts');
  });

  it('a step without a Git root (no repository) counts for nothing', async () => {
    host.gitRoots.clear();
    const [path = ''] = open(['a.ts']);
    await settle();
    host.touch(path);
    step(['a.ts']);
    await settle();
    expect(host.warnings).toEqual([]);
  });
});

describe('the files OpenCode watches (fs/watch)', () => {
  const sync = () => settle(WATCH_SYNC_MS);

  it('0: none without a change of the agent', async () => {
    open(['a.ts']);
    await sync();
    expect(client.watchFile).not.toHaveBeenCalled();
  });

  it('1: an open document the agent changed, relative to the root folder', async () => {
    open(['a.ts', 'b.ts'], false);
    await sync();
    step(['a.ts']);
    await sync();
    expect(watchCalls).toEqual(['watch /ws a.ts']);
    expect(guard.watchedFiles).toEqual(['a.ts']);
    // Closed: no longer watched.
    host.set('/ws/a.ts', undefined);
    await sync();
    expect(watchCalls.at(-1)).toBe('unwatch /ws a.ts');
    expect(guard.watchedFiles).toEqual([]);
  });

  it('30: all of them, released when the session goes away', async () => {
    open(names(30));
    await sync();
    step(names(30));
    await sync();
    expect(client.watchFile).toHaveBeenCalledTimes(30);
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
    await sync();
    expect(client.unwatchFile).toHaveBeenCalledTimes(30);
    expect(guard.watchedFiles).toEqual([]);
  });

  it('a file two sessions changed stays watched until both are gone', async () => {
    session('ses_b');
    open(['a.ts']);
    await sync();
    step(['a.ts']);
    step(['a.ts'], 'ses_b');
    await sync();
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_a' }));
    await sync();
    expect(guard.watchedFiles).toEqual(['a.ts']);
    store.applyEvent(ev('session.deleted', { sessionID: 'ses_b' }));
    await sync();
    expect(guard.watchedFiles).toEqual([]);
  });

  it(`1,000: at most ${String(MAX_WATCHED)}, those with unsaved changes first; all end on dispose`, async () => {
    const clean = names(1_000).slice(0, 900);
    const dirty = names(1_000).slice(900);
    open(clean, false);
    open(dirty, true);
    await sync();
    step(names(1_000));
    await sync();
    expect(client.watchFile).toHaveBeenCalledTimes(MAX_WATCHED);
    expect(guard.watchedFiles).toEqual(dirty);
    guard.dispose();
    await Promise.resolve();
    expect(client.unwatchFile).toHaveBeenCalledTimes(MAX_WATCHED);
  });

  it('minor 6 of review 1: a watch still on its way when the guard goes is ended once it arrives', async () => {
    let arrive: () => void = () => undefined;
    client.watchFile.mockImplementationOnce((directory: string, path: string) => {
      watchCalls.push(`watch ${directory} ${path}`);
      return new Promise<void>((resolve) => {
        arrive = resolve;
      });
    });
    open(['a.ts']);
    await sync();
    step(['a.ts']);
    await guard.settled();
    await vi.advanceTimersByTimeAsync(WATCH_SYNC_MS);
    expect(watchCalls).toEqual(['watch /ws a.ts']);
    guard.dispose();
    arrive();
    await vi.advanceTimersByTimeAsync(0);
    expect(watchCalls).toEqual(['watch /ws a.ts', 'unwatch /ws a.ts']);
  });

  it('a file outside the root folder is left to the FileSystemWatcher', async () => {
    host.folders = ['/ws', '/ws2'];
    host.gitRoots.set('/ws', '/');
    guard.dispose();
    guard = makeGuard();
    host.set('/ws2/a.ts', true);
    await sync();
    step(['ws2/a.ts']);
    await sync();
    expect(client.watchFile).not.toHaveBeenCalled();
  });

  it('not connected: nothing is sent; failed watches are tried again with the next change', async () => {
    connected = false;
    open(['a.ts']);
    await sync();
    step(['a.ts']);
    await sync();
    expect(client.watchFile).not.toHaveBeenCalled();
    connected = true;
    client.fails = true;
    open(['b.ts']);
    await sync();
    expect(guard.watchedFiles).toEqual([]);
    client.fails = false;
    open(['c.ts']);
    await sync();
    expect(guard.watchedFiles).toEqual(['a.ts']);
  });

  it('a resync sends every watch again (a new instance has none)', async () => {
    open(['a.ts']);
    await sync();
    step(['a.ts']);
    await sync();
    expect(client.watchFile).toHaveBeenCalledTimes(1);
    store.applySnapshot({
      sessions: [{ id: 'ses_a', location: { directory: '/ws' } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    await sync();
    expect(client.watchFile).toHaveBeenCalledTimes(2);
  });
});

describe('findGitRoot', () => {
  it('finds the nearest folder with .git, a file or a folder; none at the top', async () => {
    const dirname = (path: string) => path.replace(/\/[^/]*$/, '') || '/';
    const has = (entries: string[]) => (path: string) => Promise.resolve(entries.includes(path));
    expect(await findGitRoot('/a/b/c', has(['/a/.git']), dirname)).toBe('/a');
    expect(await findGitRoot('/a/b/c', has(['/a/b/c/.git', '/a/.git']), dirname)).toBe('/a/b/c');
    expect(await findGitRoot('/a/b', has([]), dirname)).toBeUndefined();
  });
});
