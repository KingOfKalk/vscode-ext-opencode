// SPEC-INST-01: version parsing and policy.
import { describe, expect, it } from 'vitest';
import versions from '../../opencode-versions.json';
import {
  compareVersions,
  MIN_SUPPORTED,
  parseVersion,
  satisfies,
  TESTED_RANGE,
  versionVerdict,
} from '../../src/instance/opencodeVersion';

describe('version constants', () => {
  it('come from opencode-versions.json', () => {
    expect(MIN_SUPPORTED).toBe(versions.minimum);
    expect(TESTED_RANGE).toBe(versions.range);
  });
});

describe('parseVersion', () => {
  it('finds the first X.Y.Z in the output of --version', () => {
    expect(parseVersion('2.4.3\n')).toBe('2.4.3');
    expect(parseVersion('opencode v2.5.0-beta.1 (linux-arm64)')).toBe('2.5.0');
    expect(parseVersion('build 10.20.30, schema 1.2.3')).toBe('10.20.30');
  });

  it('is undefined without a version', () => {
    expect(parseVersion('opencode development build')).toBeUndefined();
    expect(parseVersion('')).toBeUndefined();
  });
});

describe('compareVersions', () => {
  it('compares numerically, part by part', () => {
    expect(compareVersions('2.4.10', '2.4.9')).toBeGreaterThan(0);
    expect(compareVersions('2.3.99', '2.4.0')).toBeLessThan(0);
    expect(compareVersions('2.4.1', '2.4.1')).toBe(0);
  });
});

describe('satisfies', () => {
  it('checks every comparator of the range', () => {
    expect(satisfies('2.4.1', '>=2.4.1 <2.5.0')).toBe(true);
    expect(satisfies('2.4.99', '>=2.4.1 <2.5.0')).toBe(true);
    expect(satisfies('2.5.0', '>=2.4.1 <2.5.0')).toBe(false);
    expect(satisfies('2.4.0', '>=2.4.1 <2.5.0')).toBe(false);
    expect(satisfies('1.0.0', '=1.0.0')).toBe(true);
    expect(satisfies('1.0.0', '1.0.0')).toBe(true);
    expect(satisfies('1.0.1', '>1.0.0 <=1.0.1')).toBe(true);
  });

  it('rejects a range it cannot read', () => {
    expect(() => satisfies('1.0.0', '^1.0.0')).toThrow(/unsupported range/);
  });
});

describe('versionVerdict (SPEC-INST-01)', () => {
  it('rejects a version below the minimum (AC-2: 2.3.2)', () => {
    expect(versionVerdict('2.3.2', '2.4.1', '>=2.4.1 <2.5.0')).toBe('tooOld');
  });

  it('starts a version above the tested range with a warning (AC-3: 2.5.0)', () => {
    expect(versionVerdict('2.5.0', '2.4.1', '>=2.4.1 <2.5.0')).toBe('newer');
  });

  it('accepts the tested versions', () => {
    for (const { version } of versions.tested) expect(versionVerdict(version)).toBe('supported');
  });
});
