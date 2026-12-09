// SPEC-CHAT-09 (FR-CTX-07, #196): the name-based "sensitive" badge, independent of Git.
import { describe, expect, it } from 'vitest';
import {
  isSensitivePath,
  SENSITIVE_FILES,
  SENSITIVE_FOLDERS,
  SENSITIVE_NAMES,
} from '../../src/chat/sensitive';

describe('isSensitivePath (the name list)', () => {
  it('matches every name of the list', () => {
    const names = [
      '.env',
      '.env.local',
      '.env.production',
      'server.pem',
      '.pem',
      'tls.key',
      'cert.p12',
      'cert.pfx',
      'release.jks',
      'release.keystore',
      'vault.kdbx',
      'id_rsa',
      'id_dsa',
      'id_ecdsa',
      'id_ed25519',
      'id_work',
      'id_github',
      'id_ed25519_sk',
      'secrets.yml',
      'secrets.toml',
      'secrets.env',
      'secrets.properties',
      '.npmrc',
      '.pypirc',
      '.netrc',
      '_netrc',
      '.git-credentials',
      '.htpasswd',
      '.pgpass',
      'credentials',
      'credentials.json',
      'secrets.json',
      'secrets.yaml',
    ];
    for (const name of names) {
      expect(isSensitivePath(name), name).toBe(true);
      expect(isSensitivePath(`src/deep/${name}`), `src/deep/${name}`).toBe(true);
    }
  });

  it('matches the folders and the files in them, and the folders themselves', () => {
    for (const path of [
      '.ssh',
      '.ssh/',
      '.ssh/config',
      '.ssh/keys/work',
      'home/.aws/credentials',
      '.aws',
      '.gnupg/pubring.kbx',
      '.gnupg',
      '.kube/config',
      'a/.kube/config',
      '.docker/config.json',
    ]) {
      expect(isSensitivePath(path), path).toBe(true);
    }
  });

  it('does not match near misses', () => {
    for (const path of [
      'env.ts',
      '.environment',
      'keyboard.ts',
      'key.ts',
      'monkey.tsx',
      'id_rsa.pub',
      'id_ed25519.pub',
      'id_utils.ts',
      'id_map.py',
      'secrets.ts',
      'secrets.test.ts',
      'Secrets.Py',
      'secrets.js',
      'secrets.go',
      'id.ts',
      'identity.ts',
      '.env.example',
      '.env.sample',
      '.env.template',
      '.env.dist',
      '.env.local.example',
      'secrets',
      'secrets.',
      'secret.json',
      'credentials.ts',
      'npmrc',
      '.kube/other',
      '.kube',
      '.docker/other.json',
      'docker/config.json',
      'config',
      'ssh/config',
      'src/a.ts',
      'README.md',
    ]) {
      expect(isSensitivePath(path), path).toBe(false);
    }
  });

  it('ignores case', () => {
    for (const path of [
      '.ENV',
      'Server.PEM',
      'ID_RSA',
      '.Env.Local',
      '.SSH/Config',
      'Secrets.JSON',
      'SECRETS.JSON',
      'ID_GITHUB',
      'ID_ED25519_SK',
    ]) {
      expect(isSensitivePath(path), path).toBe(true);
    }
    expect(isSensitivePath('.ENV.EXAMPLE')).toBe(false);
    expect(isSensitivePath('ID_RSA.PUB')).toBe(false);
    expect(isSensitivePath('Secrets.Py')).toBe(false);
    expect(isSensitivePath('ID_UTILS.TS')).toBe(false);
  });

  it('reads both separators', () => {
    expect(isSensitivePath('src\\config\\.env')).toBe(true);
    expect(isSensitivePath('C:\\Users\\me\\.ssh\\id_rsa')).toBe(true);
    expect(isSensitivePath('.kube\\config')).toBe(true);
    expect(isSensitivePath('.docker\\config.json')).toBe(true);
    expect(isSensitivePath('src\\env.ts')).toBe(false);
    expect(isSensitivePath('a\\id_rsa.pub')).toBe(false);
  });

  it('reads a name as Windows does, without trailing dots and spaces', () => {
    expect(isSensitivePath('.env ')).toBe(true);
    expect(isSensitivePath('server.pem.')).toBe(true);
    expect(isSensitivePath('.ssh./id')).toBe(true);
    expect(isSensitivePath('key.ts.')).toBe(false);
  });

  it('is false for no name (0), true for one (1), and judges the last name of many (n)', () => {
    for (const path of ['', '/', '\\', '//', ' ', '...']) {
      expect(isSensitivePath(path), JSON.stringify(path)).toBe(false);
    }
    expect(isSensitivePath('.env')).toBe(true);
    expect(isSensitivePath('/.env')).toBe(true);
    expect(isSensitivePath('a/b/c/d/e/f/g/h/.env')).toBe(true);
    expect(isSensitivePath('a/b/c/d/e/f/g/h/env')).toBe(false);
    // A sensitive folder anywhere on the way marks what is in it.
    expect(isSensitivePath('a/.ssh/b/c/d/e.txt')).toBe(true);
  });

  it('answers for 4,096 characters, as for a short name (very large)', () => {
    const long = 'a'.repeat(4096);
    expect(isSensitivePath(long)).toBe(false);
    expect(isSensitivePath(`${long.slice(0, 4087)}.env`.slice(0, 4096))).toBe(false);
    expect(isSensitivePath(`${long.slice(0, 4092)}.pem`)).toBe(true);
    expect(isSensitivePath(`.env.${'x'.repeat(4091)}`)).toBe(true);
    expect(isSensitivePath(`${'a/'.repeat(2047)}.env`)).toBe(true);
    expect(isSensitivePath(`${'a/'.repeat(2047)}.ssh`)).toBe(true);
    expect(isSensitivePath(`${long.slice(0, 4087)}.pem.x`)).toBe(false);
    // Only spaces and dots: no name.
    expect(isSensitivePath(' .'.repeat(2048))).toBe(false);
  });

  it('exports the list the spec quotes', () => {
    expect(SENSITIVE_NAMES.exact).toContain('.env');
    expect(SENSITIVE_NAMES.extensions).toContain('.pem');
    expect(SENSITIVE_FOLDERS).toEqual(['.ssh', '.aws', '.gnupg']);
    expect(SENSITIVE_FILES).toEqual([
      ['.kube', 'config'],
      ['.docker', 'config.json'],
    ]);
  });
});
