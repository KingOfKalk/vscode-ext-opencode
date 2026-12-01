// Version policy of OpenCode (SPEC-INST-01, NFR-COMP-01). The constants come from
// opencode-versions.json at build time: esbuild and Vitest inline the two fields.
import { minimum, range } from '../../opencode-versions.json';

/** The oldest OpenCode version the extension supports (`MIN_SUPPORTED`). */
export const MIN_SUPPORTED: string = minimum;
/** The versions the contract tests cover (`TESTED_RANGE`), e.g. `>=2.4.1 <2.5.0`. */
export const TESTED_RANGE: string = range;

type Triple = [number, number, number];

const SEMVER = /(\d+)\.(\d+)\.(\d+)/;

/** The first semantic version `X.Y.Z` in a text, e.g. the output of `opencode --version`. */
export function parseVersion(text: string): string | undefined {
  const match = SEMVER.exec(text);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : undefined;
}

function triple(version: string): Triple {
  const match = SEMVER.exec(version);
  if (!match) throw new Error(`no version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Negative if `a` is older than `b`, 0 if equal, positive if newer. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [triple(a), triple(b)];
  for (let i = 0; i < 3; i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

const COMPARATOR = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/;

/** Whether `version` meets every space-separated comparator of `range` (`>=2.4.1 <2.5.0`). */
export function satisfies(version: string, range: string): boolean {
  return range
    .split(/\s+/)
    .filter((part) => part !== '')
    .every((part) => {
      const match = COMPARATOR.exec(part);
      if (!match?.[2]) throw new Error(`unsupported range: ${range}`);
      const order = compareVersions(version, match[2]);
      switch (match[1]) {
        case '>=':
          return order >= 0;
        case '<=':
          return order <= 0;
        case '>':
          return order > 0;
        case '<':
          return order < 0;
        default:
          return order === 0;
      }
    });
}

/**
 * `tooOld`: below the minimum, the instance does not start. `newer`: outside the tested range,
 * the instance starts with a warning. `supported`: in the tested range.
 */
export type VersionVerdict = 'supported' | 'newer' | 'tooOld';

export function versionVerdict(
  version: string,
  min: string = MIN_SUPPORTED,
  tested: string = TESTED_RANGE,
): VersionVerdict {
  if (compareVersions(version, min) < 0) return 'tooOld';
  return satisfies(version, tested) ? 'supported' : 'newer';
}
