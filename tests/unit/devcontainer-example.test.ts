// NFR-DOC-03, NFR-ENV-04: the example DevContainer installs the newest tested OpenCode and the
// released .vsix of this version, and release-please keeps that version in step with releases.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import versions from '../../opencode-versions.json';

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')) as unknown;

interface Example {
  image: string;
  containerEnv: Record<string, string>;
  postCreateCommand: string;
  postAttachCommand: string;
  otherPortsAttributes: { onAutoForward: string };
}

const example = read('docs/examples/devcontainer.json') as Example;
const pkg = read('package.json') as { publisher: string; name: string; version: string };
const config = read('release-please-config.json') as {
  packages: Record<string, { 'extra-files'?: unknown[] }>;
};

describe('docs/examples/devcontainer.json (NFR-DOC-03)', () => {
  it('pins the base image and the newest tested OpenCode', () => {
    expect(example.image).toMatch(/^mcr\.microsoft\.com\/devcontainers\/base:\d+\.\d+\.\d+-\w+$/);
    expect(example.containerEnv.OPENCODE_VERSION).toBe(versions.tested.at(-1)?.version);
  });

  it('installs OpenCode on the PATH and the .vsix of this version from its GitHub release', () => {
    expect(example.containerEnv.VSCODE_EXT_OPENCODE_VERSION).toBe(pkg.version);
    expect(example.postCreateCommand).toContain(
      'curl -fsSL https://opencode.ai/v2/install | bash -s -- --version "$OPENCODE_VERSION"',
    );
    expect(example.postCreateCommand).toContain('/usr/local/bin/opencode');
    expect(example.postCreateCommand).toContain(
      'https://github.com/KingOfKalk/vscode-ext-opencode/releases/download/v$VSCODE_EXT_OPENCODE_VERSION/vscode-ext-opencode-$VSCODE_EXT_OPENCODE_VERSION.vsix',
    );
    // Once per version: a later attach does not install it again; another version is replaced.
    expect(example.postAttachCommand).toBe(
      'code --list-extensions --show-versions | grep -qix "KingOfKalk.vscode-ext-opencode@$VSCODE_EXT_OPENCODE_VERSION" || code --install-extension "$HOME/.cache/vscode-ext-opencode.vsix" --force',
    );
    expect(example.postAttachCommand).toContain(`${pkg.publisher}.${pkg.name}@`);
  });

  it('keeps VS Code from forwarding the port of the OpenCode server (NFR-ENV-04)', () => {
    expect(example.otherPortsAttributes).toEqual({ onAutoForward: 'ignore' });
  });

  it('follows releases: release-please updates the .vsix version in it', () => {
    expect(config.packages['.']?.['extra-files']).toContainEqual({
      type: 'json',
      path: 'docs/examples/devcontainer.json',
      jsonpath: '$.containerEnv.VSCODE_EXT_OPENCODE_VERSION',
    });
  });
});
