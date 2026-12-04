// The lists of tests/e2e/known-axe.ts name real themes, fixtures, scenes and elements (issue #108):
// an entry with a typo would never match and so never be stale, and would hide nothing but itself.
// And the icons the E2E tests expect to measure are every icon of the catalogue. Here, not in
// tests/unit: it imports the E2E fixtures, which use the DOM.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURES } from '../e2e/fixtures';
import {
  EXPECTED_ICONS,
  HOVER_UNDER_RING,
  INCOMPLETE_DECISIONS,
  KNOWN_FINDINGS,
  KNOWN_FOCUS_RINGS,
  KNOWN_ICONS,
} from '../e2e/known-axe';
import { SCENES } from '../e2e/scenes';
import { THEMES } from '../e2e/themes';

const CATALOGUE = readFileSync(
  join(import.meta.dirname, '..', '..', 'docs', 'ui-elements.md'),
  'utf8',
);
/** The `data-oc-id`s of docs/ui-elements.md. */
const IDS = new Set([...CATALOGUE.matchAll(/^\| `([\w.-]+)` \|/gm)].map((match) => match[1] ?? ''));
const REAL = THEMES.filter((theme) => theme.realContrast).map((theme) => theme.slug);
const FIXTURE_NAMES = FIXTURES.map((fixture) => fixture.name);
const SCENE_FIXTURES = SCENES.map((scene) => scene.fixture);

describe('known-axe.ts', () => {
  it('reads the catalogue', () => {
    expect(IDS.size).toBeGreaterThan(100);
    expect(IDS).toContain('chat.copy-code');
    expect(REAL).toEqual(['dark-modern', 'light-modern', 'hc-dark', 'hc-light']);
    expect(FIXTURE_NAMES.length).toBeGreaterThan(5);
  });

  it('scopes every entry to a real theme and a fixture there is', () => {
    for (const entry of [...KNOWN_FINDINGS, ...INCOMPLETE_DECISIONS, ...KNOWN_ICONS]) {
      expect(REAL, JSON.stringify(entry)).toContain(entry.theme);
      expect(FIXTURE_NAMES, JSON.stringify(entry)).toContain(entry.fixture);
    }
    for (const entry of [...KNOWN_FOCUS_RINGS, ...HOVER_UNDER_RING]) {
      expect(REAL, entry.reason).toContain(entry.theme);
    }
  });

  it('scopes an icon of a hovered button to a fixture of a scene of the button states test', () => {
    for (const entry of KNOWN_ICONS.filter((each) => each.hovered)) {
      expect(SCENE_FIXTURES, entry.reason).toContain(entry.fixture);
    }
  });

  it('names elements of the catalogue', () => {
    for (const entry of [...KNOWN_ICONS, ...INCOMPLETE_DECISIONS]) {
      expect(IDS, JSON.stringify(entry)).toContain(entry.id);
    }
    for (const entry of [...KNOWN_FOCUS_RINGS, ...HOVER_UNDER_RING]) {
      expect(entry.ids.length, entry.reason).toBeGreaterThan(0);
      for (const id of entry.ids) expect(IDS, entry.reason).toContain(id);
    }
  });

  it('expects every icon of the catalogue to be measured, in fixtures there are', () => {
    const icons = [...IDS].filter((id) => /^chat\.[\w-]+-icon$/.test(id)).sort();
    expect(icons.length).toBeGreaterThan(5);
    expect([...new Set(Object.values(EXPECTED_ICONS).flat())].sort()).toEqual(icons);
    for (const [where, ids] of Object.entries(EXPECTED_ICONS)) {
      expect([...FIXTURE_NAMES, 'buttons'], where).toContain(where);
      expect(ids.length, where).toBeGreaterThan(0);
    }
    // Every fixture expects icons: each shows at least the status of its session.
    expect(Object.keys(EXPECTED_ICONS).sort()).toEqual([...FIXTURE_NAMES, 'buttons'].sort());
  });
});
