// The Integration job restores the OpenCode cache of the newest tested version (the key the
// `Contract (X.Y.Z)` leg and `Lifecycle (linux)` save, #311): it must be the version the job uses.
import { describe, expect, it } from 'vitest';
import versions from '../../opencode-versions.json';
import { OPENCODE_VERSION } from '../integration/shared.mjs';

describe('the OpenCode version of the Integration job (decision 9 of #14)', () => {
  it('is the newest tested version, whose cache the CI job restores', () => {
    expect(OPENCODE_VERSION).toBe(versions.tested.at(-1)?.version);
  });
});
