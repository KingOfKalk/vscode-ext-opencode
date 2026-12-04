// Show Version (SPEC-SES-06): the build commit, the OpenCode server and VS Code.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildCommit,
  extensionVersionLabel,
  serverVersion,
  type VersionFacts,
  versionMessage,
} from '../../src/version';
import { format } from './l10n-format';

const SHA = 'c593eff0123456789abcdef0123456789abcdef0';

describe('buildCommit', () => {
  it('reads build.commit of the packaged package.json', () => {
    expect(buildCommit({ version: '0.1.0', build: { commit: SHA } })).toBe(SHA);
  });

  it('is undefined for a release or local build, which has no build field', () => {
    expect(buildCommit({ version: '0.1.0' })).toBeUndefined();
  });

  it('is undefined for the source package.json, which stays without a build field', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    );
    expect(buildCommit(manifest)).toBeUndefined();
  });

  it.each([
    undefined,
    null,
    'x',
    { build: null },
    { build: 'c593eff' },
    { build: {} },
    { build: { commit: 7 } },
    { build: { commit: 'c593eff' } },
    { build: { commit: SHA.toUpperCase() } },
    { build: { commit: `${SHA}0` } },
  ])('ignores anything but a full lower-case SHA: %j', (manifest) => {
    expect(buildCommit(manifest)).toBeUndefined();
  });
});

describe('extensionVersionLabel (the activation log line)', () => {
  it('names the short build commit', () => {
    expect(extensionVersionLabel('0.1.0', SHA)).toBe('0.1.0 (build c593eff)');
  });

  it('is the plain version without a build commit', () => {
    expect(extensionVersionLabel('0.1.0', undefined)).toBe('0.1.0');
    expect(extensionVersionLabel('0.1.0', undefined, false)).toBe('0.1.0');
  });

  it('says dev build in the dev build (SPEC-DIST-06), with or without the commit', () => {
    expect(extensionVersionLabel('0.1.0', SHA, true)).toBe('0.1.0 (dev build c593eff)');
    expect(extensionVersionLabel('0.1.0', undefined, true)).toBe('0.1.0 (dev build)');
  });
});

describe('serverVersion', () => {
  const checked = { version: '2.4.3' };

  it('is the version the running server reports', () => {
    expect(serverVersion({ instance: { version: '2.4.2' }, checkedBinary: checked })).toEqual({
      version: '2.4.2',
      running: true,
    });
  });

  it('falls back to the checked binary when the running server reports none', () => {
    expect(serverVersion({ instance: { version: undefined }, checkedBinary: checked })).toEqual({
      version: '2.4.3',
      running: true,
    });
  });

  it('takes only the X.Y.Z of what the server reports, else the checked version', () => {
    expect(
      serverVersion({ instance: { version: 'v2.4.2 [link](https://x)' }, checkedBinary: checked }),
    ).toEqual({ version: '2.4.2', running: true });
    expect(
      serverVersion({ instance: { version: 'see https://x' }, checkedBinary: checked }),
    ).toEqual({ version: '2.4.3', running: true });
  });

  it('is the checked version, not running, when the check passed but no server runs', () => {
    expect(serverVersion({ instance: undefined, checkedBinary: checked })).toEqual({
      version: '2.4.3',
      running: false,
    });
  });

  it('is undefined before a check passed', () => {
    expect(serverVersion({ instance: undefined, checkedBinary: undefined })).toBeUndefined();
  });
});

describe('versionMessage', () => {
  const facts: VersionFacts = {
    extension: '0.1.0',
    commit: SHA,
    server: { version: '2.4.3', running: true },
    vscode: '1.95.0',
  };

  it('names the extension with its build, the server and VS Code', () => {
    expect(versionMessage(facts, format)).toBe(
      'OpenCode extension 0.1.0 (build c593eff) · OpenCode server 2.4.3 · VS Code 1.95.0',
    );
  });

  it('has no build part without a build commit (a release or local build)', () => {
    expect(versionMessage({ ...facts, commit: undefined }, format)).toBe(
      'OpenCode extension 0.1.0 · OpenCode server 2.4.3 · VS Code 1.95.0',
    );
  });

  it('says dev build in the dev build (SPEC-DIST-06), with or without the build commit', () => {
    expect(versionMessage({ ...facts, dev: true }, format)).toBe(
      'OpenCode extension 0.1.0 (dev build c593eff) · OpenCode server 2.4.3 · VS Code 1.95.0',
    );
    expect(versionMessage({ ...facts, dev: true, commit: undefined }, format)).toBe(
      'OpenCode extension 0.1.0 (dev build) · OpenCode server 2.4.3 · VS Code 1.95.0',
    );
  });

  it('does not say dev build for a build that is none: dev false or not given', () => {
    expect(versionMessage({ ...facts, dev: false }, format)).not.toContain('dev build');
    expect(versionMessage(facts, format)).not.toContain('dev build');
  });

  it('says the server is not started when no version is known', () => {
    expect(versionMessage({ ...facts, server: undefined }, format)).toBe(
      'OpenCode extension 0.1.0 (build c593eff) · OpenCode server not started · VS Code 1.95.0',
    );
  });

  it('names the checked version of a server that does not run', () => {
    expect(versionMessage({ ...facts, server: { version: '2.4.3', running: false } }, format)).toBe(
      'OpenCode extension 0.1.0 (build c593eff) · OpenCode server 2.4.3 (not running) · VS Code 1.95.0',
    );
  });

  it('keeps a prerelease suffix', () => {
    expect(
      versionMessage({ ...facts, extension: '1.2.3-rc.1', commit: undefined }, format),
    ).toMatch(/^OpenCode extension 1\.2\.3-rc\.1 · /);
  });

  it('passes every text through the translation', () => {
    const german = new Map([
      ['OpenCode extension {0} (build {1})', 'OpenCode-Erweiterung {0} (Build {1})'],
      ['OpenCode extension {0} (dev build {1})', 'OpenCode-Erweiterung {0} (Dev-Build {1})'],
      ['OpenCode server not started', 'OpenCode-Server nicht gestartet'],
    ]);
    expect(
      versionMessage({ ...facts, server: undefined }, (message, ...args) =>
        format(german.get(message) ?? message, ...args),
      ),
    ).toBe(
      'OpenCode-Erweiterung 0.1.0 (Build c593eff) · OpenCode-Server nicht gestartet · VS Code 1.95.0',
    );
    expect(
      versionMessage({ ...facts, server: undefined, dev: true }, (message, ...args) =>
        format(german.get(message) ?? message, ...args),
      ),
    ).toBe(
      'OpenCode-Erweiterung 0.1.0 (Dev-Build c593eff) · OpenCode-Server nicht gestartet · VS Code 1.95.0',
    );
  });
});
