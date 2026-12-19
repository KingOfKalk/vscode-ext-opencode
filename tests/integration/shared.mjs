// What the Integration runner (run.mjs, outside), the mock LLM (mock.ts, in the runner) and the
// driver and suite (in the extension host) share: the files of a run directory, the canaries and
// the prompts.

/** The only OpenCode version of the Integration job (decision 9 of #14): the newest tested one. */
export const OPENCODE_VERSION = '2.5.1';

/**
 * How long the start of OpenCode waits for the recorder of the driver at most (the launcher of
 * run.mjs, `launcher.mjs`, `hold.mjs`).
 */
export const HOLD_MS = 10_000;

/** The two phases: the session, and the same profile after VS Code closed and started again. */
export const PHASES = /** @type {const} */ ([1, 2]);

/**
 * Files in the run directory. `phase` names the phase that runs now (written by the runner before
 * each start of VS Code); the mock writes its turn log; the driver its records and its state.
 */
export const FILES = {
  phase: 'phase',
  mockLog: 'mock-log.json',
  /** The canary ports, written by the runner (`CanaryPorts`). */
  canaries: 'canaries.json',
  /** @param {number | string} phase */
  results: (phase) => `results-${String(phase)}.json`,
  /** @param {number | string} phase */
  connections: (phase) => `connections-${String(phase)}.jsonl`,
  /** @param {number | string} phase `RecorderState` */
  recorder: (phase) => `recorder-${String(phase)}.json`,
  /**
   * The environment of an instance, written by `hold.mjs` where the guard cannot read it from
   * the process (macOS, Windows): JSON, named by the PID the extension logs.
   * @param {number | string} pid
   */
  environ: (pid) => `environ-${String(pid)}.json`,
};

/**
 * The control of the network test (SPEC-PLAT-05 AC-1): in phase 1 the driver opens one connection
 * of each kind to a loopback port of the runner, and looks up a loopback address, before the suite
 * starts. Each must be recorded, or the recorder is blind to it on this VS Code (its Node).
 */
export const CANARIES = /** @type {const} */ ([
  'net.connect',
  'net.Socket.connect',
  'tls.connect',
  'http.get',
  'https.get',
  'fetch http',
  'fetch https',
  'dgram.send',
  'dns.lookup',
]);

/**
 * The canaries told by their tag, not by a port: a UDP socket and a name lookup have none in the
 * records.
 * @type {readonly CanaryKind[]}
 */
export const TAGGED_CANARIES = ['dgram.send', 'dns.lookup'];

/**
 * @typedef {typeof CANARIES[number]} CanaryKind
 * @typedef {Partial<Record<CanaryKind, number>>} CanaryPorts the port of each canary that sends to
 *   one (all but `dns.lookup`)
 * @typedef {{ startedAt: number, failures: number }} RecorderState written by the driver: when it
 *   started to record, and how many records it could not write
 */

/**
 * The prompt of each chat editor. The mock LLM holds the answer to each until both have arrived,
 * so both turns run at the same time (SPEC-CHAT-01 AC-2).
 */
export const PROMPTS = {
  a: 'Integration prompt A: answer in a few words.',
  b: 'Integration prompt B: answer in a few words.',
};

/**
 * The prompt of a third chat editor in phase 1 (SPEC-INST-07, SPEC-INST-09): the mock never
 * answers it, so VS Code quits while its turn works, and phase 2 finds the session interrupted.
 */
export const HANGING = 'Integration prompt C: work until VS Code closes.';

/**
 * The files of the workspace, a Git repository (OpenCode's snapshots need one), for SPEC-CHG-08:
 * the agent writes both while `saved` is open without and `dirty` with unsaved changes.
 */
export const EDITED = {
  saved: {
    name: 'saved.ts',
    before: 'export const saved = 0;\n',
    after: 'export const saved = 1;\n',
  },
  dirty: {
    name: 'dirty.ts',
    before: 'export const dirty = 0;\n',
    after: 'export const dirty = 1;\n',
  },
};

/** The prompt whose answer writes the files of `EDITED` (SPEC-CHG-08 AC-1, AC-2). */
export const EDIT = 'Integration prompt D: write the two files.';

/**
 * The turn log of the mock LLM, written as JSON by mock.ts. `finished`: the answer went out to
 * its end; `aborted`: the client closed the connection before; `hanging`: a turn of `HANGING`;
 * `edit`: a turn of `EDIT`. `served`: the model requests the mock served, title requests aside
 * (`MockLlm.served`, #404).
 * @typedef {{ title: boolean, prompts: ('a' | 'b')[], hanging: boolean, edit: boolean, aborted: boolean, finished: boolean }} MockTurn
 * @typedef {{ turns: MockTurn[], released: boolean, served: number }} MockLog
 */

/**
 * The proof of the backstop (#411, after #404): a provider other than the mock, enabled next to it,
 * at a recorder of the runner on 127.0.0.2 (loopback, but not in NO_PROXY, so it stands in for any
 * host of the internet) that counts connections and never answers. In phase 2 the suite sends a
 * turn to it: the backstop must refuse it at the closed proxy, so the recorder gets no connection.
 */
export const STRAY = {
  provider: 'stray',
  model: 'x',
  prompt: 'Integration prompt E: to a provider other than the mock.',
};

/**
 * The MCP servers of the Integration config in phase 1 (SPEC-CFG-08, #428): the stdio fixture of
 * the contract tests, one that connects and one that exits at once, and `MCP_LOGIN`. The Status view
 * lists them, and the log says how many connected, failed and need a login (`Status view: 3 MCP
 * servers (connected 1, failed 1, needs login 1)`), which is all the suite can observe of a tree
 * view. Phase 2 configures none: the Status view shows its empty group (#429: 0 and n).
 */
export const MCP_SERVERS = {
  ok: { name: 'fixture-ok', mode: 'ok:1:Fixture title' },
  fails: { name: 'fixture-fails', mode: 'exit:3' },
};

/**
 * NFR-UX-01 (#429): the remote MCP server of phase 1 that needs a login, at the loopback HTTP
 * fixture of the contract tests in its `unauthorized` mode (every request is 401): OpenCode lists
 * it as `needs_auth`, and its row has the action "Log In to MCP Server". No real server, no login.
 */
export const MCP_LOGIN = { name: 'fixture-login' };
