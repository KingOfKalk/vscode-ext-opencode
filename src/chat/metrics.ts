// The metrics of an answer (SPEC-CHAT-15): one answer is all assistant messages after one user
// message, until the next user message; the footer under its last step sums up the model or models,
// the tokens by kind, the cost and the two times. Pure, no VS Code API and no DOM: the webview
// computes it from the messages it holds, so a step that changes never leaves a stale footer in
// another message, and the unit tests drive it with plain messages.
import { modelKey, type ViewMessage, type ViewTokens, type ViewUsagePart } from './protocol';
import type { Tokens } from '../store/model';

/** What the footer of one answer shows. */
export interface TurnMetrics {
  /**
   * The models of its steps, once each by provider and ID (#191: the same ID under two providers is
   * two models), in the order they answered (more than one: switched). A step without a provider
   * (an older record) gives a model without one, a key of its own.
   */
  models: { id: string; provider?: string }[];
  /** The sums by kind; never set when no step reports tokens or they are all 0. */
  tokens?: ViewTokens;
  /** The sum in US dollars; only set when above 0 (issue 203): a free or unknown cost shows nothing. */
  cost?: number;
  /** The first output of any step, from the user's message (ms); unknown without its time. */
  firstOutput?: number;
  /** The end of the last step that ended, from the user's message (ms). */
  total?: number;
  /** When the last step that ended ended (epoch ms): the clock time of the answer's status row. */
  endedAt?: number;
  /** How many steps the answer has. */
  steps: number;
}

const NO_TOKENS: ViewTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

/** The tokens of all kinds. */
export const totalTokens = (tokens: ViewTokens): number =>
  tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;

/** A finite number, else undefined: a time or a count the host sent that cannot be used. */
const finite = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) ? value : undefined;

/**
 * The metrics of the answer `steps` to `user`; undefined when they know nothing the footer could
 * show. Times are differences to the user's message, never negative (a clock that went back
 * shows 0).
 */
export function turnMetrics(
  user: ViewMessage | undefined,
  steps: readonly ViewMessage[],
): TurnMetrics | undefined {
  if (steps.length === 0) return undefined;
  const models: { id: string; provider?: string }[] = [];
  const seen = new Set<string>();
  let tokens: ViewTokens | undefined;
  let cost: number | undefined;
  let first: number | undefined;
  let last: number | undefined;
  for (const message of steps) {
    const step = message.step;
    if (!step) continue;
    if (step.model !== undefined) {
      // No provider is the empty one, which no real provider has: its own key.
      const key = modelKey({ providerID: step.provider ?? '', id: step.model });
      if (!seen.has(key)) {
        seen.add(key);
        models.push(
          step.provider ? { id: step.model, provider: step.provider } : { id: step.model },
        );
      }
    }
    if (step.tokens) {
      const sum = tokens ?? NO_TOKENS;
      tokens = {
        input: sum.input + step.tokens.input,
        output: sum.output + step.tokens.output,
        reasoning: sum.reasoning + step.tokens.reasoning,
        cacheRead: sum.cacheRead + step.tokens.cacheRead,
        cacheWrite: sum.cacheWrite + step.tokens.cacheWrite,
      };
    }
    const stepCost = finite(step.cost);
    if (stepCost !== undefined) cost = (cost ?? 0) + stepCost;
    const firstToken = finite(step.firstToken);
    if (firstToken !== undefined)
      first = first === undefined ? firstToken : Math.min(first, firstToken);
    const completed = finite(step.completed);
    if (completed !== undefined) last = last === undefined ? completed : Math.max(last, completed);
  }
  // The last step was cut off and has no end (an older host sends none): it ends where it began, so
  // the time of the answer is never that of an earlier step (issue 203).
  const cut = steps.at(-1);
  const lastStep = cut?.incomplete ? cut.step : undefined;
  if (lastStep && finite(lastStep.completed) === undefined) {
    const began = finite(lastStep.created);
    if (began !== undefined && (last === undefined || began > last)) last = began;
  }
  const metrics: TurnMetrics = { models, steps: steps.length };
  const shown = tokens && totalTokens(tokens) > 0 ? tokens : undefined;
  if (shown) metrics.tokens = shown;
  // The cost shows only when above 0 (issue 203): a free model and an unknown cost have none.
  if (cost !== undefined && cost > 0) metrics.cost = cost;
  if (last !== undefined) metrics.endedAt = last;
  const start = finite(user?.at);
  if (start !== undefined) {
    if (first !== undefined) metrics.firstOutput = Math.max(0, first - start);
    if (last !== undefined) metrics.total = Math.max(0, last - start);
  }
  const known =
    models.length > 0 ||
    metrics.tokens !== undefined ||
    metrics.cost !== undefined ||
    metrics.firstOutput !== undefined ||
    metrics.total !== undefined ||
    metrics.endedAt !== undefined;
  return known ? metrics : undefined;
}

/** What `FooterMemo` knows of one answer: the messages it was computed from and its result. */
interface Remembered {
  user: ViewMessage | undefined;
  steps: readonly ViewMessage[];
  metrics: TurnMetrics | undefined;
}

const sameMessages = (a: readonly ViewMessage[], b: readonly ViewMessage[]): boolean =>
  a.length === b.length && a.every((message, index) => message === b[index]);

/**
 * The footers of a history: the metrics of each answer by the ID of its last step, where the
 * footer goes. An answer still being written has none: the newest one only while `settled` (the
 * session does not work), and none whose last step still streams. One pass over the messages.
 *
 * The memo keeps each answer's metrics by the identity of its messages (the store replaces a
 * message that changed, state.ts): an answer whose messages are the same objects is not computed
 * again, and one that was computed again keeps its old object when the figures are the same. So a
 * patch costs the answers it changed, not the history, and a footer that did not change stays the
 * same object (its message is not rendered again).
 */
export class FooterMemo {
  private known = new Map<string, Remembered>();
  /** How many answers were computed so far (not reused); for the tests. */
  computed = 0;

  update(messages: readonly ViewMessage[], settled: boolean): Map<string, TurnMetrics> {
    const footers = new Map<string, TurnMetrics>();
    const known = new Map<string, Remembered>();
    let user: ViewMessage | undefined;
    let steps: ViewMessage[] = [];
    const end = (newest: boolean) => {
      const last = steps.at(-1);
      if (last && last.streaming !== true && (!newest || settled)) {
        const before = this.known.get(last.id);
        let metrics: TurnMetrics | undefined;
        if (before && before.user === user && sameMessages(before.steps, steps)) {
          metrics = before.metrics;
        } else {
          this.computed++;
          metrics = turnMetrics(user, steps);
          if (before?.metrics && metrics && sameMetrics(before.metrics, metrics)) {
            metrics = before.metrics;
          }
        }
        known.set(last.id, { user, steps, metrics });
        if (metrics) footers.set(last.id, metrics);
      }
      steps = [];
    };
    for (const message of messages) {
      if (message.role === 'user') {
        end(false);
        user = message;
      } else if (message.role === 'assistant') {
        // A notice (an instructions update, #391) is no step: the footer stays on the last answer.
        steps.push(message);
      }
    }
    end(true);
    this.known = known;
    return footers;
  }
}

/** The footers of a history, computed from scratch (see `FooterMemo`). */
export const turnFooters = (
  messages: readonly ViewMessage[],
  settled: boolean,
): Map<string, TurnMetrics> => new FooterMemo().update(messages, settled);

/** Whether two metrics are the same, so a footer that did not change keeps its object. */
export function sameMetrics(a: TurnMetrics, b: TurnMetrics): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** What `treeUsage` reads of a session: its totals as the store keeps them (`Tokens`, `cost`). */
export interface UsageSource {
  session(id: string):
    | {
        tokens?: Tokens;
        cost?: number;
      }
    | undefined;
  /** Every session below `id`, at any depth (`SessionStore.descendants`). */
  descendants(id: string): { id: string }[];
}

/** The usage of a session tree (SPEC-CHAT-14, FR-CHAT-08). */
export interface TreeUsage {
  /** The session itself. */
  own: ViewUsagePart;
  /** Its subagents, at any depth; `count`: the sessions that are known, 0 for none. */
  subagents: ViewUsagePart & { count: number };
  /** `own` and `subagents` together. */
  total: ViewUsagePart;
}

/** A count the server sent, else 0: an unknown or broken figure never poisons a sum. */
const amount = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) ? value : 0;

/**
 * The usage of the session and of every subagent session below it, each as OpenCode reports it
 * (`Session.tokens`, `Session.cost`; spike F4: a parent's totals do not hold its children's), added
 * per token kind and for the cost: `tokens(s) = s.tokens + sum(tokens(c) for every child c)`. One
 * pass over the descendants, so linear in the size of the tree. A subagent that is not known (gone
 * between the two reads) or has no cost counts 0 and is not counted; so does a session without
 * tokens. Pure: the host passes the store.
 */
export function treeUsage(source: UsageSource, id: string): TreeUsage {
  const part = (session: ReturnType<UsageSource['session']>): ViewUsagePart => ({
    tokens: {
      input: amount(session?.tokens?.input),
      output: amount(session?.tokens?.output),
      reasoning: amount(session?.tokens?.reasoning),
      cacheRead: amount(session?.tokens?.cache.read),
      cacheWrite: amount(session?.tokens?.cache.write),
    },
    cost: amount(session?.cost),
  });
  const own = part(source.session(id));
  const subagents = { tokens: { ...NO_TOKENS }, cost: 0, count: 0 };
  for (const descendant of source.descendants(id)) {
    const record = source.session(descendant.id);
    if (!record) continue;
    const used = part(record);
    subagents.count++;
    subagents.cost += used.cost;
    subagents.tokens.input += used.tokens.input;
    subagents.tokens.output += used.tokens.output;
    subagents.tokens.reasoning += used.tokens.reasoning;
    subagents.tokens.cacheRead += used.tokens.cacheRead;
    subagents.tokens.cacheWrite += used.tokens.cacheWrite;
  }
  return {
    own,
    subagents,
    total: {
      tokens: {
        input: own.tokens.input + subagents.tokens.input,
        output: own.tokens.output + subagents.tokens.output,
        reasoning: own.tokens.reasoning + subagents.tokens.reasoning,
        cacheRead: own.tokens.cacheRead + subagents.tokens.cacheRead,
        cacheWrite: own.tokens.cacheWrite + subagents.tokens.cacheWrite,
      },
      cost: own.cost + subagents.cost,
    },
  };
}
