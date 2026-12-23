/**
 * Reads the lines of a statement out of its text, whichever bank it is from.
 *
 * It knows no bank's layout. It looks for rows that end in amounts, and lets
 * the arithmetic decide: when a row's balance is the one before it plus or
 * minus its amount, both the amount and its direction are proven. Where a
 * bank prints a balance only now and then, the rows since the last one are
 * proven together, if exactly one choice of directions reaches it.
 *
 * It never guesses. Any row with an amount it cannot place is handed back,
 * and then nothing is proven.
 */
import { readDate } from "./csv.ts";
import { formatMoney } from "./money.ts";
import type { StatementLine } from "./evidence.ts";

export interface ReadStatement {
  /** Every row is accounted for, and the lines take the opening balance it prints to the closing one, through every balance between. */
  proven: boolean;
  from: string | null;
  to: string | null;
  opening: string | null;
  closing: string | null;
  lines: StatementLine[];
  /** Rows with an amount that did not fit, for a person or an agent to look at. */
  unread: string[];
}

export interface ReadOptions {
  /** The currency's decimals. The default is 2. */
  decimals?: number;
  /** The balance is what is owed, as on a card or a loan, so spending makes it grow. */
  owed?: boolean;
}

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE = new RegExp(
  `^\\s*(\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s?[/.-]\\s?\\d{1,2}(?:\\s?[/.-]\\s?\\d{2,4})?|\\d{1,2}[\\s-]?${MONTH}(?:[\\s-]?(?:\\d{4}|\\d{2})(?!\\d|[,.]\\d))?|${MONTH} \\d{1,2}(?:, \\d{4})?)(?=\\s)`,
  "i",
);
/** An amount as statements print them: always with cents, perhaps signed, CR or DR. */
const AMOUNT = /(?<![\d.,/-])(\()?(-|\+)?\s?(\d{1,3}(?:,\d{3})+|\d+)?\.(\d{2})(\))?\s?(\+|-)?\s?(CR|DR|OD)?(?![\d.,/])/gi;

interface Money {
  value: bigint;
  /** What the print says of its direction: 1 in, -1 out, 0 nothing. */
  sign: 0 | 1 | -1;
  at: number;
  end: number;
}

function amountsOf(row: string): Money[] {
  return [...row.matchAll(AMOUNT)].map((m) => {
    const minus = m[1] === "(" || m[2] === "-" || m[6] === "-" || /^(DR|OD)$/i.test(m[7] ?? "");
    const plus = m[2] === "+" || m[6] === "+" || /^CR$/i.test(m[7] ?? "");
    return { value: BigInt(`${(m[3] ?? "0").replaceAll(",", "")}${m[4]}`), sign: minus ? -1 : plus ? 1 : 0, at: m.index, end: m.index + m[0].length };
  });
}

const OPENING = /\b(opening\s+balance|beginning\s+balance|brought\s+forward|b\/f|baki\s+(permulaan|awal|bawa)|previous\s+(statement\s+)?balance|balance\s+b)/i;
const CLOSING = /\b(closing\s+balance|ending\s+balance|carried\s+forward|c\/f|baki\s+(akhir|penutup|legar)|balance\s+c|new\s+balance)/i;
/** Balances that begin and end a statement, unlike those carried from page to page. */
const FIRST = /\b(opening|beginning|permulaan|awal)\b/i;
const LAST = /\b(closing|ending|akhir|penutup)\b/i;

const NUMERIC = /^(\d{1,2})\s?([/.-])\s?(\d{1,2})(?:\s?[/.-]\s?(\d{2,4}))?$/;
const FORMATS = ["YYYY-MM-DD", "DD MMM YYYY", "DD MMM YY", "MMM DD, YYYY"];
const DAY = 86_400_000;

/** Reads this statement's dates: whether the day or the month comes first, and the year when none is printed. */
function calendar(text: string, printed: readonly string[]): (date: string) => string | null {
  const full = [...text.matchAll(new RegExp(`\\b(?:\\d{1,2}[/.-]\\d{1,2}[/.-]|\\d{1,2}[\\s-]?${MONTH}[\\s-]?|${MONTH} \\d{1,2}, )(20\\d{2}|\\d{2})\\b`, "gi"))].map((m) => m[0]);
  const loose = /\b20[1-4]\d\b/.exec(text)?.[0];

  const read = (monthFirst: boolean) => {
    const whole = (date: string): string | null => {
      const n = NUMERIC.exec(date);
      if (n) return n[4] === undefined ? null : readDate(`${n[monthFirst ? 3 : 1]}/${n[monthFirst ? 1 : 3]}/${n[4]}`, n[4].length === 2 ? "DD/MM/YY" : "DD/MM/YYYY");
      const spaced = date.replace(/^(\d{1,2})[\s-]?([a-z]+)[\s-]?(?=\d|$)/i, (_, day: string, month: string) => `${day} ${month.slice(0, 3)} `).replace(/^([a-z]{3})[a-z]* /i, "$1 ").trim();
      for (const format of FORMATS) {
        // A two-digit year must not be taken from a four-digit one.
        if (format === "DD MMM YY" && /\d{4}$/.test(spaced)) continue;
        const found = readDate(spaced, format);
        if (found !== null) return found;
      }
      return null;
    };
    // Dates with no year are the ones nearest the first whole date the statement prints.
    const anchor = full.map(whole).find((d) => d !== null) ?? null;
    const near = anchor === null ? null : Date.parse(anchor);
    return (raw: string): string | null => {
      const date = raw.trim();
      const said = whole(date);
      if (said !== null) return said;
      const n = NUMERIC.exec(date);
      const bare = n && n[4] === undefined ? `${n[monthFirst ? 3 : 1]}/${n[monthFirst ? 1 : 3]}/` : null;
      const worded = /^(\d{1,2})[\s-]?([a-z]{3})[a-z]*$/i.exec(date) ?? /^([a-z]{3})[a-z]* (\d{1,2})$/i.exec(date);
      const [day, month] = worded ? (/^\d/.test(worded[1] ?? "") ? [worded[1], worded[2]] : [worded[2], worded[1]]) : [];
      if (bare === null && day === undefined) return null;
      const inYear = (year: number) => (bare !== null ? readDate(`${bare}${year}`, "DD/MM/YYYY") : readDate(`${day} ${month} ${year}`, "DD MMM YYYY"));
      if (near === null) return loose === undefined ? null : inYear(Number(loose));
      const year = new Date(near).getUTCFullYear();
      return [year - 1, year, year + 1].map(inYear).filter((d) => d !== null).sort((a, b) => Math.abs(Date.parse(a) - near) - Math.abs(Date.parse(b) - near))[0] ?? null;
    };
  };

  const dayFirst = read(false);
  const numeric = [...new Set([...printed, ...full])].map((d) => NUMERIC.exec(d.trim())).filter((n) => n !== null);
  if (numeric.some((n) => Number(n[1]) > 12) || numeric.every((n) => n[1] === n[3])) return dayFirst;
  const monthFirst = read(true);
  if (numeric.some((n) => Number(n[3]) > 12)) return monthFirst;
  // Either could be meant. A statement runs forward, over a short time.
  const spread = (by: (date: string) => string | null) => {
    const days = printed.map((d) => by(d)).filter((d) => d !== null).map((d) => Date.parse(d) / DAY);
    const back = days.some((d, i) => i > 0 && d < (days[i - 1] ?? d)) && days.some((d, i) => i > 0 && d > (days[i - 1] ?? d));
    return back ? Infinity : Math.max(...days) - Math.min(...days);
  };
  const [a, b] = [spread(dayFirst), spread(monthFirst)];
  if (a === b) return printed.some((d) => NUMERIC.test(d.trim())) ? () => null : dayFirst;
  return a < b ? dayFirst : monthFirst;
}

interface Row {
  date: string;
  description: string;
  value: bigint;
  sign: Money["sign"];
  print: string;
}

/** Past this many rows without a balance there are too many choices to try. */
const MAX_OPEN = 16;

/** The one choice of directions that takes `from` to `to`, or null if there is none, or more than one. */
function directions(rows: readonly Row[], from: bigint, to: bigint): (1 | -1)[] | null {
  const loose = rows.filter((row) => row.sign === 0);
  if (loose.length > MAX_OPEN) return null;
  const known = rows.reduce((sum, row) => sum + BigInt(row.sign) * row.value, 0n);
  // Starting from every loose row going out, find which must come in.
  const need = to - from - known + loose.reduce((sum, row) => sum + row.value, 0n);
  let found = -1;
  for (let choice = 0; choice < 2 ** loose.length; choice++) {
    if (loose.reduce((sum, row, i) => (choice & (1 << i) ? sum + 2n * row.value : sum), 0n) !== need) continue;
    if (found >= 0) return null;
    found = choice;
  }
  if (found < 0) return null;
  let i = 0;
  return rows.map((row) => (row.sign !== 0 ? row.sign : found & (1 << i++) ? 1 : -1));
}

export function readStatement(text: string, { decimals = 2, owed = false }: ReadOptions = {}): ReadStatement {
  const prints = text.split(/\r?\n|\f/);
  const dateOf = calendar(text, prints.flatMap((print) => (amountsOf(print).length > 0 ? (DATE.exec(print)?.[1] ?? []) : [])));
  const lines: StatementLine[] = [];
  const unread: string[] = [];
  // Amounts are read in hundredths. A currency with fewer decimals must print zeros there.
  const show = (value: bigint): string => {
    if (decimals >= 2) return formatMoney(value * 10n ** BigInt(decimals - 2), decimals);
    const unit = 10n ** BigInt(2 - decimals);
    if (value % unit !== 0n) unread.push(formatMoney(value, 2));
    return formatMoney(value / unit, decimals);
  };
  /** What a balance says: below zero when overdrawn, or when a card is overpaid. */
  const balanceOf = ({ value, sign }: Money): bigint => (sign === (owed ? 1 : -1) ? -value : value);
  let opening: bigint | null = null;
  let balance: bigint | null = null;
  let closing: bigint | null = null;
  /** Rows since the last balance. */
  let waiting: Row[] = [];
  /** What the next words without an amount belong to. */
  let open: { description: string } | null = null;
  let day: string | null = null;
  /** The closing balance has been reached, so what follows may not be the statement's. */
  let ended = false;
  let finished = false;
  /** Rows after the end. They matter only if the statement turns out to go on. */
  let after: string[] = [];

  /** Proves the waiting rows against a printed balance, or gives them up. */
  const settle = (to: bigint, print: string): void => {
    const signs = balance === null ? null : directions(waiting, balance, to);
    if (signs) {
      waiting.forEach((row, i) => {
        // On a card, what makes the balance grow is money out.
        const line: StatementLine = { date: row.date, description: row.description, ...((signs[i] === 1) !== owed ? { in: show(row.value) } : { out: show(row.value) }) };
        if (i === waiting.length - 1) line.balance = show(to);
        lines.push(line);
        if (open === row) open = line;
      });
      if (waiting.length > 0) {
        unread.push(...after);
        after = [];
      } else if (balance !== to) unread.push(print);
    } else {
      unread.push(...waiting.map((row) => row.print));
      open = null;
    }
    waiting = [];
    // Carry on from the balance it prints, so one bad row costs one row.
    balance = to;
  };

  for (const print of prints) {
    const amounts = amountsOf(print);
    const last = amounts.at(-1);
    const tidy = print.trim().replace(/\s+/g, " ");
    const dated = DATE.exec(print);
    if (!last) {
      // Amounts without cents, in columns.
      if (dated && /\s{2,}\d{1,3}(?:,?\d{3})*\s{2,}\d{1,3}(?:,?\d{3})*\s*$/.test(print)) unread.push(tidy);
      // Words under a line belong to it, until something else begins.
      if (open && tidy && !dated && tidy.length < 80) open.description = `${open.description} ${tidy}`.trim();
      else if (!tidy) open = null;
      continue;
    }
    const isLine = dated !== null && amounts.length > 1;
    if (!isLine && OPENING.test(print) && !CLOSING.test(print)) {
      open = null;
      // A second beginning after an end is another account's, unless it takes up just where the page before stopped.
      if (finished && lines.length > 0 && FIRST.test(print) && (last.value === 0n || balanceOf(last) !== balance)) unread.push(tidy);
      ended = false;
      // Repeated at the top of each page, it must agree with where we are.
      if (balance !== null) settle(balanceOf(last), tidy);
      opening ??= balanceOf(last);
      balance = balanceOf(last);
      continue;
    }
    if (!isLine && CLOSING.test(print)) {
      open = null;
      closing = balanceOf(last);
      if (waiting.length > 0) settle(closing, tidy);
      ended = lines.length > 0 && closing === balance;
      finished ||= ended && LAST.test(print);
      continue;
    }
    const date = dated ? dateOf(dated[1] ?? "") : null;
    if (balance === null) {
      // Before any balance there is nothing to prove a row by.
      if (date !== null && last.value !== 0n) unread.push(tidy);
      continue;
    }
    if (date === null) {
      // An amount among the words is part of them. One that ends the row may be a line of the day above.
      if (!dated && print.slice(last.end).trim() !== "") continue;
      if (!dated && /[a-z]/i.test(tidy) && (day === null || ended)) continue;
      if (!dated && open && amounts.length === 1 && last.at < 60 && !/\s{3,}\S*$/.test(print.slice(0, last.end))) {
        open.description = `${open.description} ${tidy}`;
        // Harmless beside a balance on every row. Without one, it could be the row that is missing.
        if (waiting.length > 0) unread.push(tidy);
        continue;
      }
    }
    open = null;
    const on: string | null = date ?? (dated ? null : day);
    const amount = amounts.at(-2) ?? last;
    if (ended && amounts.length < 2) {
      after.push(tidy);
      continue;
    }
    // Some print rows that move nothing, such as interest of .00.
    if (amount.value === 0n && (amounts.length < 2 || balanceOf(last) === balance)) continue;
    if (on === null || amounts.length > 3 || amount.value === 0n) {
      (ended ? after : unread).push(tidy);
      continue;
    }
    day = on;
    let words = print.slice(dated?.[0].length ?? 0, amounts[0]?.at);
    // Some print the day it was posted as well, before the words.
    const again = DATE.exec(` ${words.trim()} `);
    if (dated && again && shape(again[1] ?? "") === shape(dated[1] ?? "") && dateOf(again[1] ?? "") !== null) words = words.trim().slice((again[1] ?? "").length);
    const sign = owed && amount.sign !== 0 ? (amount.sign === 1 ? -1 : 1) : amount.sign;
    const row: Row = { date: on, description: words.trim().replace(/\s+/g, " "), value: amount.value, sign, print: tidy };
    open = row;
    if (amounts.length === 1) {
      waiting.push(row);
      continue;
    }
    const to = balanceOf(last);
    if (ended && !directions([row], balance, to)) {
      open = null;
      after.push(tidy);
      continue;
    }
    ended = false;
    // A row that stands on its own does not go down with those before it.
    if (waiting.length > 0 && !directions([...waiting, row], balance, to) && directions([row], balance, to)) {
      unread.push(...waiting.map((w) => w.print));
      waiting = [];
    }
    waiting.push(row);
    settle(to, tidy);
  }
  unread.push(...waiting.map((row) => row.print));
  const dates = lines.map((line) => line.date).sort();
  const end = closing ?? balance;
  return {
    proven: lines.length > 0 && unread.length === 0 && opening !== null && closing !== null && closing === balance,
    from: dates[0] ?? null,
    to: dates.at(-1) ?? null,
    opening: opening === null ? null : show(opening),
    closing: end === null ? null : show(end),
    lines,
    unread,
  };
}

/** How a date is written, so that "7 ELEVEN" or "03 May" in a description is not taken for the second date of a row. */
const shape = (date: string): string => date.trim().replace(/\d+/g, "9").replace(/[a-z]+/gi, "a").replace(/\s+/g, " ");
