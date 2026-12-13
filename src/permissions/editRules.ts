// The session rules of review mode "per change" (SPEC-PERM-06; FR-CHG-21, FR-PERM-09; #357): pure
// functions, no I/O. They decide what runs without asking, so every function here keeps one
// promise: a rule that denies an edit stays a deny, and a rule that allows one becomes `ask`.
//
// What OpenCode does (2.4.1–2.4.3, `probes-per-change` P3, P4):
// - the rules of a request are the agent's (`GET /api/agent`: OpenCode's built-ins, the config's
//   top-level rules, then `agents.<name>`), then the session's; the last matching rule wins;
// - a rule's action is a wildcard as well, matched case-sensitively: `*` and `e*` match `edit`,
//   `E*` does not; `edit`, `write` and `patch` calls are all checked as action `edit`, so rules for
//   the actions `write` or `patch` never match anything;
// - `PATCH {permissions}` replaces the whole list; a saved approval lifts an `ask` to `allow`, never
//   a `deny`.
// So the extension appends, after the session's own rules, `edit * ask` and then a copy of every
// rule of the agent and of the session whose action matches `edit`, with the action set to `edit`,
// `allow` turned into `ask`, `ask` and `deny` kept (`editRulesFor`). Last match wins: per resource
// that is the stricter of the original effect and `ask`, for edits only.
//
// The extension keeps the rules it wrote in the session's metadata (`vscodeExt.perChange`
// `{agent, rules}`, the marker) and takes them out again, cut out where they are (`withoutLastBlock`,
// B1, F6): a rule another client added after them is kept, and ours never count as the session's
// own. No regular expression is built from a pattern (wildcard.ts).
import { isRecord, type Json } from '../api/json';
import { globMatch } from './wildcard';

/** An effect of a rule (`Permission.Effect`). */
export type Effect = 'allow' | 'ask' | 'deny';

/** One rule of a rule list (`Permission.Rule`). */
export interface Rule {
  action: string;
  resource: string;
  effect: Effect;
}

/** The action OpenCode checks for `edit`, `write` and `patch` calls. */
export const EDIT_ACTION = 'edit';

/** The metadata key of the rules this extension wrote (`{agent, rules}`). */
export const MARKER_KEY = 'vscodeExt.perChange';

/**
 * The marker's JSON stays within this many characters (1 MiB): the whole metadata goes in every
 * `session.metadata.updated` (states.ts, `MAX_METADATA_CHARS`). A rule list that would need more is
 * not written.
 */
export const MAX_MARKER_CHARS = 1_048_576;

/** The rules this extension appended to a session's rules, and the agent they were made for. */
export interface Marker {
  agent: string;
  rules: Rule[];
  /**
   * Ours were once not found in the session's list (another client changed them, F6): the list may
   * hold an altered old copy of ours. The flag stays while the marker does (N1): leaving cuts ours
   * out and keeps the marker without rules, so the session stays held and its requests checked,
   * until the list holds no rule that may be a copy of ours that asks (`keepsResidue`, R3, R11).
   */
  changed?: true;
}

const EFFECTS: ReadonlySet<string> = new Set(['allow', 'ask', 'deny']);

/** One rule, if `raw` is one: string action and resource, a known effect, no other key. */
function parseRule(raw: unknown): Rule | undefined {
  if (!isRecord(raw)) return undefined;
  const { action, resource, effect } = raw;
  if (Object.keys(raw).some((key) => key !== 'action' && key !== 'resource' && key !== 'effect')) {
    return undefined;
  }
  if (typeof action !== 'string' || typeof resource !== 'string') return undefined;
  if (typeof effect !== 'string' || !EFFECTS.has(effect)) return undefined;
  return { action, resource, effect: effect as Effect };
}

/**
 * A rule list as OpenCode sends it, or undefined if it is not one: not an array, or one entry that
 * is not a rule. A list the extension cannot read whole is never written back (it could not be
 * restored exactly) and decides nothing.
 */
export function parseRules(raw: unknown): Rule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rules: Rule[] = [];
  for (const entry of raw as unknown[]) {
    const rule = parseRule(entry);
    if (rule === undefined) return undefined;
    rules.push(rule);
  }
  return rules;
}

/**
 * How a wildcard is matched: `ignoreCase` for the case-insensitive reading (the server's case rule
 * is not known, m2).
 */
export interface MatchOptions {
  ignoreCase?: boolean;
}

/**
 * OpenCode's wildcard of rules (2.4.1–2.4.3, `probes-permissions`, `probes-per-change` P3): the
 * whole text, `*` any run (`/` and spaces included), `?` one character, `\` read as `/` on both
 * sides, and a trailing ` *` that may match nothing. Case-sensitive, except with `ignoreCase`.
 */
export function ruleMatches(pattern: string, text: string, options: MatchOptions = {}): boolean {
  let p = pattern.replaceAll('\\', '/');
  let t = text.replaceAll('\\', '/');
  if (options.ignoreCase === true) {
    p = p.toLowerCase();
    t = t.toLowerCase();
  }
  if (globMatch(p, t)) return true;
  return p.endsWith(' *') && globMatch(p.slice(0, -2), t);
}

/** Whether a rule's action applies to edit calls (`*`, `e*`, `edit`; never `write` or `patch`). */
export function matchesEdit(rule: Rule, options: MatchOptions = {}): boolean {
  return ruleMatches(rule.action, EDIT_ACTION, options);
}

/**
 * The rules a request of a session is checked against, in OpenCode's order (P3): the agent's (its
 * `GET /api/agent` entry, which already holds the config's rules once the catalog has loaded),
 * then the session's own. No `GET /api/config` rules are merged: they would be counted twice.
 */
export function effectiveRules(agentRules: readonly Rule[], sessionRules: readonly Rule[]): Rule[] {
  return [...agentRules, ...sessionRules];
}

/**
 * The rules "per change" appends (SPEC-PERM-06): `edit * ask`, then each rule of `rules` whose
 * action matches `edit`, in order, with the action set to `edit`, `allow` turned into `ask`, `ask`
 * and `deny` kept. Appended after `rules`, the last match is per resource `deny` where `rules`
 * deny and `ask` everywhere else. Rules of other actions are left alone (FR-PERM-05).
 */
export function editRulesFor(rules: readonly Rule[]): Rule[] {
  const ours: Rule[] = [{ action: EDIT_ACTION, resource: '*', effect: 'ask' }];
  for (const rule of rules) {
    // The server's case rule is not known here (m2): an action that matches only without case
    // (`E*`) may or may not apply. Its deny is copied (over-restricts at worst); its allow or ask is
    // not (a copy could turn a deny after it into an ask).
    const applies = matchesEdit(rule);
    if (!applies && !(rule.effect === 'deny' && matchesEdit(rule, { ignoreCase: true }))) continue;
    ours.push({
      action: EDIT_ACTION,
      resource: rule.resource,
      effect: rule.effect === 'allow' ? 'ask' : rule.effect,
    });
  }
  return ours;
}

/** Whether two rule lists are the same, rule by rule. */
export function sameRules(a: readonly Rule[], b: readonly Rule[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (rule, i) =>
        rule.action === b[i]?.action &&
        rule.resource === b[i]?.resource &&
        rule.effect === b[i]?.effect,
    )
  );
}

/** Whether `rules` ends with `tail` (an empty tail ends every list). */
export function endsWith(rules: readonly Rule[], tail: readonly Rule[]): boolean {
  return tail.length <= rules.length && sameRules(rules.slice(rules.length - tail.length), tail);
}

/** The session's rules with ours appended. */
export function withOurRules(sessionRules: readonly Rule[], ours: readonly Rule[]): Rule[] {
  return [...sessionRules, ...ours];
}

/**
 * The session's rules without the ones the marker names, or undefined while they are not the last
 * rules of the list any more (F6: another client changed the list after them; they are left).
 */
export function withoutOurRules(sessionRules: readonly Rule[], marker: Marker): Rule[] | undefined {
  if (!endsWith(sessionRules, marker.rules)) return undefined;
  return sessionRules.slice(0, sessionRules.length - marker.rules.length);
}

/**
 * The effect of the last rule of `rules` that matches an edit of `resource`, or undefined if none
 * does (OpenCode's base `* * allow` always does).
 */
export function editEffect(
  rules: readonly Rule[],
  resource: string,
  options: MatchOptions = {},
): Effect | undefined {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (rule && matchesEdit(rule, options) && ruleMatches(rule.resource, resource, options)) {
      return rule.effect;
    }
  }
  return undefined;
}

/** Whether `rules` deny an edit of any of `resources` (the race of a new child, F5). */
export function deniesEdit(rules: readonly Rule[], resources: readonly string[]): boolean {
  // The server's case rule is not known (m2): a deny under either reading counts (the safe side).
  return resources.some(
    (resource) =>
      editEffect(rules, resource) === 'deny' ||
      editEffect(rules, resource, { ignoreCase: true }) === 'deny',
  );
}

/**
 * The rules without the last run of `block` in them, or undefined if `block` is not in `rules` as
 * one run (B1: another client's rule after ours leaves ours in the middle; they are cut out there,
 * so they are never taken for the session's own).
 */
export function withoutLastBlock(
  rules: readonly Rule[],
  block: readonly Rule[],
): Rule[] | undefined {
  if (block.length === 0 || block.length > rules.length) return undefined;
  for (let start = rules.length - block.length; start >= 0; start--) {
    if (sameRules(rules.slice(start, start + block.length), block)) {
      return [...rules.slice(0, start), ...rules.slice(start + block.length)];
    }
  }
  return undefined;
}

/**
 * The session's own rules as the source of copies when ours could not be found in them (B1): its
 * edit rules that do not deny are left out, as they may be an old copy of ours (`edit * ask` after an
 * agent's deny would turn it into an ask). Over-restricts at worst.
 */
export function strictOwn(own: readonly Rule[]): Rule[] {
  return own.filter((rule) => rule.effect === 'deny' || !matchesEdit(rule, { ignoreCase: true }));
}

/**
 * Whether a rule may be a copy of one of ours that asks (R1, R9): action `edit` and effect `ask`,
 * the shape of every rule of a block of ours that is not a deny (`editRulesFor`). With `changed`
 * (another client altered ours once, F6) also any `ask` whose action matches `edit` under either
 * case reading (m2). An `allow` is never ours: our blocks hold none (R11).
 */
export function asksLikeOurs(rule: Rule, changed = false): boolean {
  if (rule.effect !== 'ask') return false;
  return rule.action === EDIT_ACTION || (changed && matchesEdit(rule, { ignoreCase: true }));
}

/**
 * Whether a session's rules, ours cut out, still need a marker without rules (a residue: N1, R1,
 * R3, R9, R11): a rule among them may be a copy of ours that asks (`asksLikeOurs`), left by a
 * window without memory of a lost marker or altered by another client. After an agent's deny such
 * a rule would turn it into an ask. A list without one keeps every deny of the agent a deny: the
 * residue goes. The same test finds ours in a list without the marker (R8).
 */
export function keepsResidue(remaining: readonly Rule[], changed: boolean): boolean {
  return remaining.some((rule) => asksLikeOurs(rule, changed));
}

/**
 * Whether rules another window wrote are at least as strict as `ours` (M6): `edit * ask` first, no
 * `allow`, no `ask` after a `deny`, and every deny of ours among them. Then this window leaves them.
 */
export function atLeastAsStrict(theirs: readonly Rule[], ours: readonly Rule[]): boolean {
  const first = theirs[0];
  if (first?.action !== EDIT_ACTION || first.resource !== '*' || first.effect !== 'ask') {
    return false;
  }
  let denied = false;
  for (const rule of theirs) {
    if (rule.action !== EDIT_ACTION || rule.effect === 'allow') return false;
    if (rule.effect === 'deny') denied = true;
    else if (denied) return false;
  }
  const keys = new Set(theirs.map((rule) => JSON.stringify(rule)));
  return ours.every(
    (rule) =>
      rule.effect !== 'deny' ||
      keys.has(
        JSON.stringify({ action: rule.action, resource: rule.resource, effect: rule.effect }),
      ),
  );
}

/** The marker the metadata holds, or undefined for none or one that is not `{agent, rules}`. */
export function markerOf(metadata: unknown): Marker | undefined {
  const raw = isRecord(metadata) ? metadata[MARKER_KEY] : undefined;
  if (!isRecord(raw) || typeof raw.agent !== 'string') return undefined;
  const rules = parseRules(raw.rules);
  if (rules === undefined) return undefined;
  return raw.changed === true
    ? { agent: raw.agent, rules, changed: true }
    : { agent: raw.agent, rules };
}

/** The metadata with the marker set, or without it (`undefined`): every other key kept. */
export function withMarker(metadata: unknown, marker: Marker | undefined): Json {
  const base = isRecord(metadata) ? metadata : {};
  const others = Object.fromEntries(Object.entries(base).filter(([key]) => key !== MARKER_KEY));
  if (marker === undefined) return others;
  const value = { agent: marker.agent, rules: marker.rules };
  return { ...others, [MARKER_KEY]: marker.changed ? { ...value, changed: true } : value };
}

/** Whether the marker fits the metadata (`MAX_MARKER_CHARS`). */
export function markerFits(marker: Marker): boolean {
  return JSON.stringify(marker).length <= MAX_MARKER_CHARS;
}
