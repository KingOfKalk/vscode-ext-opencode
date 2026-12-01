// SPEC-INST-01 AC-3: the warning for a newer version is shown once per version.
import { describe, expect, it } from 'vitest';
import { newerVersionMessage } from '../../src/instance/messages';
import { firstWarning, type Store } from '../../src/instance/warnings';
import { format } from './l10n-format';

function memento(): Store {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue: T) =>
      values.has(key) ? (values.get(key) as T) : defaultValue,
    update: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

describe('firstWarning', () => {
  it('is true once per version', () => {
    const store = memento();
    expect(firstWarning(store, 'warned', '2.5.0')).toBe(true);
    expect(firstWarning(store, 'warned', '2.5.0')).toBe(false);
    expect(firstWarning(store, 'warned', '2.6.0')).toBe(true);
    expect(store.get('warned', [])).toEqual(['2.5.0', '2.6.0']);
  });
});

describe('newerVersionMessage', () => {
  it('names the version and the tested range', () => {
    expect(newerVersionMessage('2.5.0', '>=2.4.1 <2.5.0', format)).toBe(
      'OpenCode 2.5.0 is newer than the tested range >=2.4.1 <2.5.0; some features may not work.',
    );
  });
});
