// How the webview writes times, durations, token counts, costs and shares (SPEC-CHAT-14, -15,
// FR-CHAT-23): in the display language of VS Code, with `Intl`; the words come from the host
// (`ChatStrings.metrics`). Pure: no DOM. An unusable input (not a number, a date out of range, a
// language `Intl` does not know) gives a fallback or an empty text, never an exception: the
// numbers come from OpenCode.
import type { ChangesStrings, MetricsStrings } from '../chat/protocol';
import { type Plural, plural } from '../plural';

/**
 * `Intl.DateTimeFormat` objects are costly to make: one per language and kind. A language `Intl`
 * does not know is remembered too (`null`), so it is not tried, and does not throw, on every call.
 */
const formatters = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat | null>();

function cached<T extends Intl.DateTimeFormat | Intl.NumberFormat>(
  key: string,
  make: () => T,
): T | undefined {
  const known = formatters.get(key);
  if (known !== undefined) return known === null ? undefined : (known as T);
  try {
    const made = make();
    formatters.set(key, made);
    return made;
  } catch {
    formatters.set(key, null);
    return undefined;
  }
}

const dateTime = (language: string, kind: string, options: Intl.DateTimeFormatOptions) =>
  cached(`${kind}|${language}`, () => new Intl.DateTimeFormat(language, options)) ??
  cached(`${kind}|`, () => new Intl.DateTimeFormat(undefined, options));

const number = (language: string, kind: string, options: Intl.NumberFormatOptions) =>
  cached(`${kind}|${language}`, () => new Intl.NumberFormat(language, options)) ??
  cached(`${kind}|`, () => new Intl.NumberFormat(undefined, options));

/** A time (epoch ms) as a date for `Intl`; undefined if it is none (NaN, out of range). */
function dateOf(ms: number): Date | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** The clock time, `HH:MM` as the language writes it: "09:41", in English "09:41 AM". */
export function clock(ms: number, language: string): string {
  const date = dateOf(ms);
  if (!date) return '';
  return dateTime(language, 'clock', { hour: '2-digit', minute: '2-digit' })?.format(date) ?? '';
}

/** The full date and time with seconds, for the hover: "Dec 6, 2026, 9:41:03 AM". */
export function fullTime(ms: number, language: string): string {
  const date = dateOf(ms);
  if (!date) return '';
  return (
    dateTime(language, 'full', { dateStyle: 'medium', timeStyle: 'medium' })?.format(date) ?? ''
  );
}

/** The date alone, "Dec 5, 2026", for a screen reader. */
export function date(ms: number, language: string): string {
  const day = dateOf(ms);
  if (!day) return '';
  return dateTime(language, 'date', { dateStyle: 'medium' })?.format(day) ?? '';
}

/** Whether two times are on the same calendar day of this machine. */
export function sameDay(a: number, b: number): boolean {
  const first = dateOf(a);
  const second = dateOf(b);
  return (
    first !== undefined && second !== undefined && first.toDateString() === second.toDateString()
  );
}

/** The time as an ISO 8601 text for the `datetime` attribute of `time`. */
export function isoTime(ms: number): string {
  return dateOf(ms)?.toISOString() ?? '';
}

/** `{0}` and on in a text of the host. */
const fill = (template: string, ...args: string[]): string =>
  template.replace(/\{(\d+)\}/g, (match, index: string) => args[Number(index)] ?? match);

/**
 * A text of `ChatStrings` that names a count, in the form the count takes in the display language
 * (SPEC-PLAT-01, issue 248): `counted(strings.queue.count, 1, 'en')` is "1 queued message", with
 * 0 or 2 "0 queued messages", "2 queued messages". `shown` is how the count is written when that
 * is not `String(count)` ("999+", "12.6k", "1,000"); more arguments fill `{1}` and on.
 */
export function counted(
  forms: Plural,
  count: number,
  language: string,
  shown: string = String(count),
  ...more: string[]
): string {
  return fill(plural(count, forms, language), shown, ...more);
}

const plain = (value: number, language: string, digits: number): string =>
  number(language, `plain${String(digits)}`, { maximumFractionDigits: digits })?.format(value) ??
  String(value);

/**
 * A duration: "0.32 s" up to a minute (two significant digits), "2 min 5 s" up to an hour,
 * "1 h 3 min" beyond. Negative or unusable gives "0 s".
 */
export function duration(
  ms: number,
  seconds: string,
  strings: MetricsStrings,
  language: string,
): string {
  const total = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (total < 59_500) {
    const value =
      number(language, 'seconds', { maximumSignificantDigits: 2 })?.format(total / 1000) ??
      String(Math.round(total / 100) / 10);
    return fill(seconds, value);
  }
  const wholeSeconds = Math.round(total / 1000);
  if (wholeSeconds < 3600) {
    return fill(
      strings.minutesSeconds,
      plain(Math.floor(wholeSeconds / 60), language, 0),
      plain(wholeSeconds % 60, language, 0),
    );
  }
  const minutes = Math.round(wholeSeconds / 60);
  return fill(
    strings.hoursMinutes,
    plain(Math.floor(minutes / 60), language, 0),
    plain(minutes % 60, language, 0),
  );
}

const UNITS = ['', 'k', 'M', 'B', 'T'];

/**
 * A token count in a few characters: "950", "12.6k", "3.1M", "1B" (10⁹). One decimal, none when
 * it would be 0; beyond 999T ">999T". Negative or unusable gives "0".
 */
export function tokens(count: number, language: string): string {
  // A count is whole; 999.6 is "1000" rounded, so it is "1k", not "1,000".
  const value = Number.isFinite(count) ? Math.round(Math.max(0, count)) : 0;
  if (value < 1000) return plain(value, language, 0);
  let unit = 0;
  let scaled = value;
  while (scaled >= 1000 && unit < UNITS.length - 1) {
    scaled /= 1000;
    unit++;
  }
  // 999,960 is "1000k" rounded: it is "1M".
  if (Math.round(scaled * 10) / 10 >= 1000) {
    if (unit === UNITS.length - 1) return '>999T';
    scaled /= 1000;
    unit++;
  }
  return `${plain(scaled, language, 1)}${UNITS[unit] ?? ''}`;
}

/** The whole count with digit grouping, for the hover and the details: "12,600". */
export function exact(count: number, language: string): string {
  return plain(Number.isFinite(count) ? Math.round(count) : 0, language, 0);
}

/**
 * A cost in US dollars with two to four decimals: "$0.00", "$0.004", "$0.0116", "$1,234.50"; below
 * a hundredth of a cent "<$0.0001", so a real cost never reads as nothing.
 */
export function cost(usd: number, language: string): string {
  const value = Number.isFinite(usd) ? Math.max(0, usd) : 0;
  const money = number(language, 'cost', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
  if (!money) return `$${value.toFixed(2)}`;
  if (value > 0 && value < 0.0001) return `<${money.format(0.0001)}`;
  return money.format(value);
}

/** The most the share of the context window shows: a fill far above 100 % is only "too much". */
const MAX_PERCENT = 999;

/** `used` of `limit` as a whole percent: "34 %", ">999 %" beyond. */
export function percent(used: number, limit: number, strings: MetricsStrings, language: string) {
  const share =
    limit > 0 && Number.isFinite(used) ? Math.round((Math.max(0, used) / limit) * 100) : 0;
  return share > MAX_PERCENT
    ? `>${fill(strings.percent, plain(MAX_PERCENT, language, 0))}`
    : fill(strings.percent, plain(share, language, 0));
}

/**
 * A file size (FR-CHG-18, issue 228): "512 B" below a kibibyte, else one decimal in KB, MB or GB of
 * 1,024: "1.2 KB", "2.0 MB". Negative or unusable gives "0 B".
 */
export function fileSize(bytes: number, strings: ChangesStrings, language: string): string {
  const value = Number.isFinite(bytes) ? Math.max(0, Math.round(bytes)) : 0;
  if (value < 1024) return fill(strings.bytes, plain(value, language, 0));
  const units = [strings.kilobytes, strings.megabytes, strings.gigabytes];
  let scaled = value / 1024;
  let unit = 0;
  // 1,023.96 KB is "1024.0 KB" rounded: it is "1.0 MB".
  while (Math.round(scaled * 10) / 10 >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit++;
  }
  const text =
    number(language, 'size', { minimumFractionDigits: 1, maximumFractionDigits: 1 })?.format(
      scaled,
    ) ?? scaled.toFixed(1);
  return fill(units[unit] ?? strings.gigabytes, text);
}
