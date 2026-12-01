import { describe, expect, it } from 'vitest';
import { versionMessage } from '../../src/version';

describe('versionMessage', () => {
  it('names OpenCode and the version', () => {
    expect(versionMessage('0.1.0')).toBe('OpenCode 0.1.0');
  });

  it('keeps a prerelease suffix', () => {
    expect(versionMessage('1.2.3-rc.1')).toBe('OpenCode 1.2.3-rc.1');
  });
});
