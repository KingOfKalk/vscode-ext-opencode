// SPEC-SES-01: which sessions the Sessions view lists, in which order, and what a row says, in
// English and German (SPEC-PLAT-01), with the status in words for screen readers (SPEC-PLAT-03).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DisplayStatus } from '../../src/store/status';
import { SessionStore } from '../../src/store/store';
import {
  relativeTime,
  sameFolder,
  type SessionRow,
  sessionRows,
  shortTime,
  statusIcon,
  statusLabel,
} from '../../src/ui/sessionRows';
import { format } from './l10n-format';

const german = JSON.parse(
  readFileSync(new URL('../../l10n/bundle.l10n.de.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const inGerman: typeof format = (message, ...args) => format(german[message] ?? message, ...args);

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ROOT = '/work/api';

interface Raw {
  id: string;
  title?: string;
  directory?: string;
  updated: number;
  parentID?: string;
  archived?: boolean;
  model?: { id: string; providerID: string };
  agent?: string;
}

const raw = (s: Raw) => ({
  id: s.id,
  ...(s.title === undefined ? {} : { title: s.title }),
  ...(s.parentID === undefined ? {} : { parentID: s.parentID }),
  ...(s.model === undefined ? {} : { model: s.model }),
  ...(s.agent === undefined ? {} : { agent: s.agent }),
  location: { directory: s.directory ?? ROOT },
  time: { created: s.updated - HOUR, updated: s.updated, ...(s.archived ? { archived: 1 } : {}) },
});

/** A real store, filled the way a resync does: `running` are the executing sessions. */
function store(sessions: Raw[], running: string[] = []): SessionStore {
  const filled = new SessionStore({ debug: () => undefined, warn: () => undefined });
  filled.applySnapshot({
    sessions: sessions.map(raw),
    active: Object.fromEntries(running.map((id) => [id, { type: 'running' }])),
    permissions: [],
    forms: [],
    messages: new Map(),
    inbox: new Map(),
  });
  return filled;
}

const rows = (source: SessionStore, t: typeof format = format, language = 'en', root = ROOT) =>
  sessionRows(source, { root, now: NOW, language, t });

describe('order (SPEC-SES-01 AC-1)', () => {
  it('lists the working session first, then the others by last activity', () => {
    const source = store(
      [
        { id: 'A', title: 'A', updated: NOW - HOUR },
        { id: 'B', title: 'B', updated: NOW - 2 * HOUR },
        { id: 'C', title: 'C', updated: NOW - 5 * MINUTE },
      ],
      ['B'],
    );
    expect(rows(source).map((row) => row.id)).toEqual(['B', 'C', 'A']);
  });

  it('puts waiting sessions with the working ones, and sorts that group by last activity too', () => {
    const source = store(
      [
        { id: 'idle-new', updated: NOW - MINUTE },
        { id: 'working-old', updated: NOW - 3 * HOUR },
        { id: 'waiting', updated: NOW - 2 * HOUR },
        { id: 'working-new', updated: NOW - 10 * MINUTE },
      ],
      ['working-old', 'working-new'],
    );
    source.applyEvent({
      type: 'permission.asked',
      data: { id: 'per_1', sessionID: 'waiting', action: 'read', resources: ['.env'] },
      raw: {},
    });
    expect(rows(source).map((row) => [row.id, row.status])).toEqual([
      ['working-new', 'working'],
      ['waiting', 'waiting-permission'],
      ['working-old', 'working'],
      ['idle-new', 'idle'],
    ]);
  });

  it('keeps the order of equal times stable (by ID)', () => {
    const source = store([
      { id: 'b', updated: NOW },
      { id: 'a', updated: NOW },
    ]);
    expect(rows(source).map((row) => row.id)).toEqual(['a', 'b']);
  });
});

describe('which sessions (SPEC-SES-01, SPEC-INST-12)', () => {
  it('lists root sessions of the session root folder only, not child or archived ones', () => {
    const source = store([
      { id: 'mine', updated: NOW },
      { id: 'child', parentID: 'mine', updated: NOW },
      { id: 'archived', updated: NOW, archived: true },
      { id: 'elsewhere', directory: '/work/web', updated: NOW },
    ]);
    expect(rows(source).map((row) => row.id)).toEqual(['mine']);
    expect(rows(source, format, 'en', '/work/web').map((row) => row.id)).toEqual(['elsewhere']);
  });

  it('compares folders without trailing separators, and drive letters without case', () => {
    expect(sameFolder('/work/api/', '/work/api')).toBe(true);
    expect(sameFolder('/work/api', '/work/web')).toBe(false);
    expect(sameFolder('C:\\Work\\api', 'c:/work/api')).toBe(true);
    // Case counts on other systems.
    expect(sameFolder('/work/API', '/work/api')).toBe(false);
  });

  it('lists a record without a folder: the database is the workspace’s own', () => {
    const source = new SessionStore({ debug: () => undefined, warn: () => undefined });
    source.applySnapshot({
      sessions: [{ id: 'bare', time: { created: 1, updated: 2 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    expect(rows(source).map((row) => row.id)).toEqual(['bare']);
  });
});

describe('a row (SPEC-SES-01 AC-2)', () => {
  const source = store(
    [
      {
        id: 'S',
        title: 'Fix the build',
        updated: NOW - 5 * MINUTE,
        model: { id: 'big', providerID: 'acme' },
        agent: 'build',
      },
    ],
    [],
  );

  it('has the title, the relative time, the status in words and a tooltip, in English', () => {
    const [row] = rows(source);
    expect(row).toMatchObject({
      id: 'S',
      label: 'Fix the build',
      description: '· 5 min',
      status: 'idle',
      statusText: 'Idle',
      icon: 'circle-outline',
      accessibleLabel: 'Fix the build, Idle, last activity 5 minutes ago',
    });
    expect(row?.tooltip.split('\n\n')).toEqual([
      '**Fix the build**',
      'Status: Idle',
      // The full words, then the exact date and time (Markdown-escaped parentheses).
      expect.stringMatching(/^Last activity: 5 minutes ago \\\(December \d+, 2026 at .*\\\)$/),
      'Model: acme/big',
      'Agent: build',
      'Folder: /work/api',
    ]);
  });

  it('is in German with the German bundle: title, time, status and tooltip', () => {
    const [row] = rows(source, inGerman, 'de');
    expect(row).toMatchObject({
      label: 'Fix the build',
      description: '· 5 Min.',
      statusText: 'Inaktiv',
      accessibleLabel: 'Fix the build, Inaktiv, letzte Aktivität vor 5 Minuten',
    });
    const lines = row?.tooltip.split('\n\n') ?? [];
    expect(lines).toContain('Status: Inaktiv');
    expect(lines).toContain('Modell: acme/big');
    expect(lines).toContain('Ordner: /work/api');
    // Markdown-escaped, and in the time zone of the machine.
    expect(lines[2]).toMatch(
      /^Letzte Aktivität: vor 5 Minuten \\\(\d+\\\. Dezember 2026 um \d\d:\d\d\\\)$/,
    );
  });

  it('names a session without a title, and leaves out what it does not know', () => {
    const [row] = rows(store([{ id: 'N', updated: NOW }]));
    expect(row).toMatchObject({ label: 'Untitled session', description: '· now' });
    expect(row?.tooltip).not.toContain('Model:');
    expect(row?.tooltip).not.toContain('Agent:');
    expect(rows(store([{ id: 'N', updated: NOW }]), inGerman, 'de')[0]).toMatchObject({
      label: 'Unbenannte Sitzung',
      description: '· jetzt',
    });
  });
  it('names a session whose title is empty or blank like one without a title', () => {
    for (const title of ['', '   ']) {
      const [row] = rows(store([{ id: 'E', title, updated: NOW }]));
      expect(row, JSON.stringify(title)).toMatchObject({
        label: 'Untitled session',
        accessibleLabel: 'Untitled session, Idle, last activity now',
      });
      expect(row?.tooltip.startsWith('**Untitled session**')).toBe(true);
    }
    expect(rows(store([{ id: 'E', title: ' x ', updated: NOW }]))[0]?.label).toBe(' x ');
  });

  it('marks an unattended session before the time, in its accessible label and in the tooltip (SPEC-PERM-04)', () => {
    const unattended = store([{ id: 'U', updated: NOW }]);
    unattended.setFlag('U', 'unattended', true);
    expect(rows(unattended)[0]?.tooltip).toContain('Runs unattended');
    expect(rows(unattended, inGerman, 'de')[0]?.tooltip).toContain('Läuft unbeaufsichtigt');
    expect(rows(unattended)[0]).toMatchObject({
      description: '· Unattended · now',
      accessibleLabel: 'Untitled session, Idle, runs unattended, last activity now',
    });
    expect(rows(unattended, inGerman, 'de')[0]?.description).toBe('· Unbeaufsichtigt · jetzt');
    // With a time of its own: "Title · Unattended · 4 days".
    const old = store([{ id: 'O', updated: NOW - 4 * DAY }]);
    old.setFlag('O', 'unattended', true);
    expect(rows(old)[0]?.description).toBe('· Unattended · 4 days');
    expect(rows(old)[0]?.accessibleLabel).toBe(
      'Untitled session, Idle, runs unattended, last activity 4 days ago',
    );
  });

  it('does not let a title or a path become Markdown', () => {
    const [row] = rows(
      store([{ id: 'E', title: '[x](command:evil) *b*', directory: ROOT, updated: NOW }]),
    );
    expect(row?.label).toBe('[x](command:evil) *b*');
    expect(row?.tooltip).toContain('**\\[x\\]\\(command:evil\\) \\*b\\***');
    expect(row?.tooltip).not.toContain('[x](command:evil)');
  });

  it('falls back to English for a language Intl does not know', () => {
    expect(relativeTime(NOW - 5 * MINUTE, NOW, 'not a locale!')).toBe('5 minutes ago');
    expect(shortTime(NOW - 5 * MINUTE, NOW, 'not a locale!')).toBe('5 min');
  });
});

describe('the row time as "name · 4 days" (SPEC-SES-01, #285)', () => {
  it('has 0, 1 and 500 sessions: a description with the dot and the time each', () => {
    expect(rows(store([]))).toEqual([]);
    const one = rows(store([{ id: 'one', title: 'Only', updated: NOW - 4 * DAY }]));
    expect(one.map((row) => [row.label, row.description])).toEqual([['Only', '· 4 days']]);
    const many = rows(
      store(
        Array.from({ length: 500 }, (_, i) => ({
          id: `s${String(i).padStart(3, '0')}`,
          title: `Session ${i}`,
          updated: NOW - i * HOUR,
        })),
      ),
    );
    expect(many).toHaveLength(500);
    for (const row of many) {
      expect(row.description).toMatch(/^· (now|\d+ (min|hr|days?|wks?))$/);
    }
    // The newest first: "now", 1 hr, 2 hr, ...; the oldest, 499 hours (20 days), is 2 wks.
    expect(many[0]?.description).toBe('· now');
    expect(many[1]?.description).toBe('· 1 hr');
    expect(many[499]?.description).toBe('· 2 wks');
  });

  it('keeps a very long name whole in the label, and the time in the description', () => {
    const title = 'a very long running session '.repeat(300);
    const [row] = rows(store([{ id: 'L', title, updated: NOW - 4 * DAY }]));
    expect(row?.label).toBe(title);
    expect(row?.description).toBe('· 4 days');
    expect(row?.accessibleLabel).toBe(`${title}, Idle, last activity 4 days ago`);
  });
});

describe('relative time', () => {
  const short = (ago: number, language = 'en') => shortTime(NOW - ago, NOW, language);
  const long = (ago: number, language = 'en') => relativeTime(NOW - ago, NOW, language);

  /** Every step and its boundaries: name, age, English, German. */
  const STEPS: [string, number, string, string][] = [
    ['0 s', 0, 'now', 'jetzt'],
    ['59 s', 59_000, 'now', 'jetzt'],
    ['1 min', MINUTE, '1 min', '1 Min.'],
    ['59 min', 59 * MINUTE, '59 min', '59 Min.'],
    ['1 hr', HOUR, '1 hr', '1 Std.'],
    ['16 hrs', 16 * HOUR, '16 hr', '16 Std.'],
    ['23 hrs', 23 * HOUR, '23 hr', '23 Std.'],
    ['1 day', DAY, '1 day', '1 Tg.'],
    ['4 days', 4 * DAY, '4 days', '4 Tg.'],
    ['6 days', 6 * DAY, '6 days', '6 Tg.'],
    ['1 wk', 7 * DAY, '1 wk', '1 Wo.'],
    ['2 wks', 14 * DAY, '2 wks', '2 Wo.'],
    ['4 wks', 28 * DAY, '4 wks', '4 Wo.'],
    ['29 days', 29 * DAY, '4 wks', '4 Wo.'],
    ['1 mo', 30 * DAY, '1 mth', '1 Mon.'],
    ['3 mos', 100 * DAY, '3 mths', '3 Mon.'],
    ['11 mos', 340 * DAY, '11 mths', '11 Mon.'],
    ['364 days', 364 * DAY, '11 mths', '11 Mon.'],
    ['1 yr', 365 * DAY, '1 yr', '1 J'],
    ['10 yrs', 3650 * DAY, '10 yrs', '10 J'],
  ];

  it.each(STEPS)('%s: short form, in English and German', (_name, ago, english, german) => {
    expect(short(ago)).toBe(english);
    expect(short(ago, 'de')).toBe(german);
  });

  it('has no "ago" and no leading or trailing space in the short form', () => {
    for (const [, ago] of STEPS) {
      for (const language of ['en', 'de', 'fr']) {
        expect(short(ago, language), language).not.toMatch(/ago|vor |^\s|\s$/);
      }
    }
  });

  it('keeps the full words with "ago" for the tooltip and the accessible label', () => {
    expect([long(0), long(59_000), long(MINUTE), long(59 * MINUTE), long(HOUR)]).toEqual([
      'now',
      'now',
      '1 minute ago',
      '59 minutes ago',
      '1 hour ago',
    ]);
    expect([long(23 * HOUR), long(DAY), long(4 * DAY), long(6 * DAY)]).toEqual([
      '23 hours ago',
      'yesterday',
      '4 days ago',
      '6 days ago',
    ]);
    expect([7, 14, 30, 100, 365].map((days) => long(days * DAY))).toEqual([
      'last week',
      '2 weeks ago',
      'last month',
      '3 months ago',
      'last year',
    ]);
    expect(long(4 * DAY, 'de')).toBe('vor 4 Tagen');
    expect(long(2 * HOUR, 'de-AT')).toBe('vor 2 Stunden');
  });

  it('is localized', () => {
    expect([short(0, 'de'), short(5 * MINUTE, 'de'), short(2 * HOUR, 'de-AT')]).toEqual([
      'jetzt',
      '5 Min.',
      '2 Std.',
    ]);
  });

  it('treats a time in the future (clock skew) as now', () => {
    expect(shortTime(NOW + HOUR, NOW, 'en')).toBe('now');
    expect(shortTime(NOW + 400 * DAY, NOW, 'de')).toBe('jetzt');
    expect(relativeTime(NOW + HOUR, NOW, 'en')).toBe('now');
  });
});

describe('status icons and words (SPEC-SES-01, SPEC-PLAT-03)', () => {
  const ALL: [DisplayStatus, string, string, string][] = [
    ['idle', 'circle-outline', 'Idle', 'Inaktiv'],
    ['working', 'sync~spin', 'Working', 'Arbeitet'],
    ['waiting-permission', 'shield', 'Waiting for permission', 'Wartet auf Berechtigung'],
    ['waiting-answer', 'question', 'Waiting for an answer', 'Wartet auf eine Antwort'],
    ['waiting-review', 'diff', 'Waiting for review', 'Wartet auf Prüfung'],
    ['done', 'check', 'Done', 'Fertig'],
    ['cancelled', 'circle-slash', 'Cancelled', 'Abgebrochen'],
    ['interrupted', 'debug-disconnect', 'Interrupted', 'Unterbrochen'],
    ['error', 'error', 'Error', 'Fehler'],
  ];

  it.each(ALL)('%s has the codicon %s and the words %s / %s', (status, icon, english, de) => {
    expect(statusIcon(status).icon).toBe(icon);
    expect(statusLabel(status, format)).toBe(english);
    expect(statusLabel(status, inGerman)).toBe(de);
  });

  it('gives every status its own icon, and a colour to all but the quiet ones', () => {
    const icons = ALL.map(([status]) => statusIcon(status).icon);
    expect(new Set(icons).size).toBe(ALL.length);
    expect(statusIcon('working').color).toBeDefined();
    expect(statusIcon('error').color).toBeDefined();
    expect(statusIcon('idle').color).toBeUndefined();
  });

  it('shows done, error and cancelled sessions with the status of their last turn', () => {
    const source = store([
      { id: 'ok', updated: NOW },
      { id: 'bad', updated: NOW - MINUTE },
      { id: 'stopped', updated: NOW - 2 * MINUTE },
    ]);
    for (const [id, type] of [
      ['ok', 'session.execution.succeeded'],
      ['bad', 'session.execution.failed'],
      ['stopped', 'session.execution.interrupted'],
    ] as const) {
      source.applyEvent({ type, data: { sessionID: id }, raw: {} });
    }
    const byId = new Map(rows(source).map((row: SessionRow) => [row.id, row.status]));
    expect(byId).toEqual(
      new Map([
        ['ok', 'done'],
        ['bad', 'error'],
        ['stopped', 'cancelled'],
      ]),
    );
  });

  it('SPEC-INST-07: an interrupted session says why in its tooltip, in English and German', () => {
    const source = store([
      { id: 'cut', updated: NOW },
      { id: 'ok', updated: NOW - MINUTE },
    ]);
    source.setFlag('cut', 'interrupted', true);
    const [cut, ok] = rows(source);
    expect(cut?.status).toBe('interrupted');
    // Escaped Markdown: the full stop comes with a backslash.
    expect(cut?.tooltip).toContain('Interrupted when OpenCode stopped');
    expect(ok?.tooltip).not.toContain('Interrupted when');
    const [german] = rows(source, inGerman, 'de');
    expect(german?.tooltip).toContain('Unterbrochen, als OpenCode beendet wurde');
  });
});
