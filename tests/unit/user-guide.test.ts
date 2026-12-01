// SPEC-DIST-03: the user guide in the .vsix states what the code does.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import versions from '../../opencode-versions.json';

const guide = readFileSync(new URL('../../docs/user-guide.md', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');

describe('docs/user-guide.md', () => {
  it('has the sections the fix actions open', () => {
    // "Open install guide" opens #install, or #set-up-opencode for a version that is too old.
    expect(guide).toMatch(/^## Install$/m);
    expect(guide).toMatch(/^## Set up OpenCode$/m);
    expect(guide).toMatch(/^## Sessions and the TUI$/m);
    expect(guide).toMatch(/^## Troubleshooting$/m);
  });

  it('states the supported versions of opencode-versions.json (NFR-COMP-01)', () => {
    expect(guide).toContain(`| Minimum | ${versions.minimum} |`);
    expect(guide).toContain(`\`${versions.range}\``);
    for (const { version } of versions.tested) expect(guide).toContain(version);
  });

  it('states where sessions are visible (SPEC-INST-11 AC-2)', () => {
    expect(guide).toContain(
      'The extension starts its own OpenCode server per window with its own session database. Sessions created here are not visible in an OpenCode TUI started separately; a TUI sees them only when it connects to this server.',
    );
  });
});

describe('README.md', () => {
  it('states the supported versions and links the guide (NFR-COMP-01)', () => {
    expect(readme).toContain(`OpenCode ${versions.minimum} or newer`);
    expect(readme).toContain(`\`${versions.range}\``);
    expect(readme).toContain('(docs/user-guide.md)');
  });
});
