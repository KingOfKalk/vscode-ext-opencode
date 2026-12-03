// What the Integration runner (run.mjs, outside), the mock LLM (mock.ts, in the runner) and the
// driver and suite (in the extension host) share: the files of a run directory and the prompts.

/** The only OpenCode version of the Integration job (decision 9 of #14). */
export const OPENCODE_VERSION = '2.4.3';

/** The two phases: the session, and the same profile after VS Code closed and started again. */
export const PHASES = /** @type {const} */ ([1, 2]);

/**
 * Files in the run directory. `phase` names the phase that runs now (written by the runner before
 * each start of VS Code); the mock writes its turn log; the driver its records.
 */
export const FILES = {
  phase: 'phase',
  mockLog: 'mock-log.json',
  /** @param {number | string} phase */
  results: (phase) => `results-${String(phase)}.json`,
  /** @param {number | string} phase */
  connections: (phase) => `connections-${String(phase)}.jsonl`,
  /** @param {number | string} phase */
  recorder: (phase) => `recorder-${String(phase)}.json`,
};

/**
 * The prompt of each chat editor. The mock LLM holds the answer to each until both have arrived,
 * so both turns run at the same time (SPEC-CHAT-01 AC-2).
 */
export const PROMPTS = {
  a: 'Integration prompt A: answer in a few words.',
  b: 'Integration prompt B: answer in a few words.',
};

/**
 * The turn log of the mock LLM, written as JSON by mock.ts.
 * @typedef {{ title: boolean, prompts: ('a' | 'b')[], aborted: boolean }} MockTurn
 * @typedef {{ turns: MockTurn[], released: boolean }} MockLog
 */
