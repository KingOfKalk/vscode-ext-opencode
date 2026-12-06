// SPEC-CHAT-14, SPEC-CHAT-15, FR-CHAT-23: how the webview writes times, durations, token counts,
// costs and shares, in English and German; the edges (0, 1, many, very large, unusable).
import { describe, expect, it, vi } from 'vitest';
import type { MetricsStrings } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import * as fmt from '../../src/webview/format';
import { format } from './l10n-format';

// The webview shows the clock of the machine; the tests fix it.
process.env.TZ = 'UTC';

const strings = chatStrings(format).metrics as MetricsStrings;
const SECONDS = '{0} s';

describe('clock times (FR-CHAT-23)', () => {
  const at = Date.UTC(2026, 11, 6, 9, 41, 3);

  it('writes HH:MM as the language does, and the full date with seconds', () => {
    expect(fmt.clock(at, 'en')).toBe('09:41 AM');
    expect(fmt.clock(at, 'de')).toBe('09:41');
    expect(fmt.fullTime(at, 'en')).toMatch(/^Dec 6, 2026.*9:41:03\sAM$/);
    expect(fmt.fullTime(at, 'de')).toBe('06.12.2026, 09:41:03');
    expect(fmt.isoTime(at)).toBe('2026-12-06T09:41:03.000Z');
  });

  it('a turn across midnight: before and after read 11:59 PM and 12:00 AM, 23:59 and 00:00', () => {
    const before = Date.UTC(2026, 11, 6, 23, 59, 50);
    const after = Date.UTC(2026, 11, 7, 0, 0, 10);
    expect([fmt.clock(before, 'en'), fmt.clock(after, 'en')]).toEqual(['11:59 PM', '12:00 AM']);
    expect([fmt.clock(before, 'de'), fmt.clock(after, 'de')]).toEqual(['23:59', '00:00']);
  });

  it('gives an empty text, never an exception, for what is no date or no language', () => {
    for (const bad of [Number.NaN, Infinity, 8.64e15 + 1]) {
      expect(fmt.clock(bad, 'en')).toBe('');
      expect(fmt.fullTime(bad, 'en')).toBe('');
      expect(fmt.isoTime(bad)).toBe('');
    }
    expect(fmt.clock(at, 'not a language!')).toMatch(/09:41/);
    expect(fmt.clock(0, 'en')).toBe('12:00 AM');
  });

  it('tries a language Intl does not know once: the failure is remembered, not thrown on every call', () => {
    const made = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      fmt.clock(at, 'not a language 2!');
      const first = made.mock.calls.filter(([language]) => language === 'not a language 2!').length;
      expect(first).toBe(1);
      for (let call = 0; call < 50; call++) fmt.clock(at, 'not a language 2!');
      expect(made.mock.calls.filter(([language]) => language === 'not a language 2!')).toHaveLength(
        1,
      );
    } finally {
      made.mockRestore();
    }
  });

  it('the date for a screen reader, and whether two times are one day', () => {
    expect(fmt.date(at, 'en')).toBe('Dec 6, 2026');
    expect(fmt.date(at, 'de')).toBe('06.12.2026');
    expect(fmt.date(Number.NaN, 'en')).toBe('');
    expect(fmt.sameDay(at, at + 3_600_000)).toBe(true);
    expect(fmt.sameDay(at, Date.UTC(2026, 11, 7, 0, 0, 1))).toBe(false);
    expect(fmt.sameDay(at, Number.NaN)).toBe(false);
  });
});

describe('durations', () => {
  const d = (ms: number, language = 'en') => fmt.duration(ms, SECONDS, strings, language);

  it('writes seconds with two significant digits, minutes and hours beyond', () => {
    expect(d(0)).toBe('0 s');
    expect(d(320)).toBe('0.32 s');
    expect(d(1200)).toBe('1.2 s');
    expect(d(9800)).toBe('9.8 s');
    expect(d(42_000)).toBe('42 s');
    expect(d(59_400)).toBe('59 s');
    expect(d(59_600)).toBe('1 min 0 s');
    expect(d(125_000)).toBe('2 min 5 s');
    expect(d(3_599_000)).toBe('59 min 59 s');
    expect(d(3_780_000)).toBe('1 h 3 min');
    expect(d(100 * 3_600_000)).toBe('100 h 0 min');
  });

  it('uses the decimal comma in German and treats the unusable as 0', () => {
    expect(d(1200, 'de')).toBe('1,2 s');
    expect(d(-5)).toBe('0 s');
    expect(d(Number.NaN)).toBe('0 s');
    expect(d(Infinity)).toBe('0 s');
  });
});

describe('token counts', () => {
  const k = (count: number, language = 'en') => fmt.tokens(count, language);

  it('0, 1, many, very large', () => {
    expect(k(0)).toBe('0');
    expect(k(1)).toBe('1');
    expect(k(950)).toBe('950');
    expect(k(999.4)).toBe('999');
    // 999.6 rounds to 1000: it is "1k", not "1,000".
    expect(k(999.6)).toBe('1k');
    expect(k(999.5)).toBe('1k');
    expect(k(1000)).toBe('1k');
    expect(k(12_600)).toBe('12.6k');
    expect(k(999_960)).toBe('1M');
    expect(k(3_100_000)).toBe('3.1M');
    expect(k(1_000_000_000)).toBe('1B');
    expect(k(2.5e12)).toBe('2.5T');
    expect(k(1e15)).toBe('>999T');
    expect(k(Number.MAX_SAFE_INTEGER)).toBe('>999T');
  });

  it('uses the decimal comma in German, the unusable is 0', () => {
    expect(k(12_600, 'de')).toBe('12,6k');
    expect(k(-1)).toBe('0');
    expect(k(Number.NaN)).toBe('0');
  });

  it('writes the exact count with digit grouping', () => {
    expect(fmt.exact(1_000_000_000, 'en')).toBe('1,000,000,000');
    expect(fmt.exact(1_000_000_000, 'de')).toBe('1.000.000.000');
    expect(fmt.exact(Number.NaN, 'en')).toBe('0');
    expect(fmt.exact(12.6, 'en')).toBe('13');
  });
});

describe('costs and shares', () => {
  it('writes the cost in US dollars with two to four decimals', () => {
    expect(fmt.cost(0, 'en')).toBe('$0.00');
    expect(fmt.cost(0.004, 'en')).toBe('$0.004');
    expect(fmt.cost(0.0116, 'en')).toBe('$0.0116');
    expect(fmt.cost(1234.5, 'en')).toBe('$1,234.50');
    expect(fmt.cost(0.00004, 'en')).toBe('<$0.0001');
    expect(fmt.cost(0.004, 'de')).toBe('0,004 $');
    expect(fmt.cost(Number.NaN, 'en')).toBe('$0.00');
    expect(fmt.cost(-1, 'en')).toBe('$0.00');
  });

  it('writes the share of the context window, capped at 999 %', () => {
    const p = (used: number, limit: number) => fmt.percent(used, limit, strings, 'en');
    expect(p(0, 100_000)).toBe('0 %');
    expect(p(34_000, 100_000)).toBe('34 %');
    expect(p(100_000, 100_000)).toBe('100 %');
    expect(p(2_000_000, 100)).toBe('>999 %');
    expect(p(5, 0)).toBe('0 %');
    expect(p(Number.NaN, 10)).toBe('0 %');
  });
});
