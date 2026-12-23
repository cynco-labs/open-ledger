/** Reads the files evidence comes from, and says what they do and do not say. */
import { createHash } from "node:crypto";
import { parseCsv, readDate } from "./csv.ts";

const TEXT_FILES = /\.(txt|csv|tsv|md|json|xml|html?)$/i;

export const digestOf = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

/** Words in capitals with one space between, whatever the script, for telling texts alike. */
export const words = (value: string): string => value.normalize("NFKC").toUpperCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Whether a text has these words, whole and in this order: "FEE" is not in "COFFEE". */
export const says = (text: string, pattern: string): boolean => pattern !== "" && ` ${words(text)} `.includes(` ${pattern} `);
export const compact = (value: string): string => words(value).replaceAll(" ", "");

/**
 * The text of a file and a digest of its bytes, or null if there is no such
 * file. Text files are read as they are and PDFs through `pdftotext`, when it
 * is installed. Anything else, such as a photo, has no text the ledger can read.
 */
export async function readFileText(file: string): Promise<{ text: string | null; digest: string } | null> {
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(file).catch(() => null);
  if (!bytes) return null;
  const digest = digestOf(bytes);
  // Postgres cannot hold a NUL, and no text needs one.
  const clean = (text: string): string | null => text.replaceAll("\0", " ").trim() ? text.replaceAll("\0", " ") : null;
  if (TEXT_FILES.test(file)) return { text: clean(bytes.toString("utf8")), digest };
  if (!/\.pdf$/i.test(file)) return { text: null, digest };
  const { execFile } = await import("node:child_process");
  const text = await new Promise<string | null>((resolve) => {
    execFile("pdftotext", ["-layout", "-enc", "UTF-8", file, "-"], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : clean(stdout)));
  });
  return { text, digest };
}

/** Every amount written in `text`, in smallest units: "1,360.00", "1360" and "RM1,360.00" all count. */
export function amountsIn(text: string, decimals: number): Set<bigint> {
  const found = new Set<bigint>();
  for (const [token] of text.matchAll(/\d{1,3}(?:,\d{3})+(?!\d)(?:\.\d+)?|\d+(?:\.\d+)?|(?<!\d)\.\d+/g)) {
    const [whole = "", printed = ""] = token.replaceAll(",", "").split(".");
    // "1,000.00" yen is 1000.
    const fraction = printed.replace(/0+$/, "").padEnd(Math.min(printed.length, decimals), "0");
    if (fraction.length > decimals || whole.length > 17) continue;
    found.add(BigInt(whole + fraction.padEnd(decimals, "0")));
  }
  return found;
}

/** The amounts in a file. In a CSV a comma parts two amounts, so its cells are read one by one. */
export const amountsOf = (source: string, text: string, decimals: number): Set<bigint> =>
  amountsIn(/\.(csv|tsv)$/i.test(source) ? parseCsv(text).flat().join("\n") : text, decimals);

/** Every date written in `text`. "03/11/2026" is both 3 November and 11 March, as nothing says which. */
export function datesIn(text: string): Set<string> {
  const found = new Set<string>();
  const add = (value: string, ...formats: string[]) => {
    for (const format of formats) {
      const date = readDate(value, format);
      if (date !== null) found.add(date);
    }
  };
  for (const [date] of text.matchAll(/\b\d{4}([/.-])\d{1,2}\1\d{1,2}\b/g)) add(date.replace(/[/.]/g, "-"), "YYYY-MM-DD");
  for (const [date, separator = "/", year = ""] of text.matchAll(/\b\d{1,2}\s?([/.-])\s?\d{1,2}\s?\1\s?(\d{4}|\d{2})\b/g)) {
    const y = year.length === 4 ? "YYYY" : "YY";
    add(date.replaceAll(" ", "").replaceAll(separator, "/"), `DD/MM/${y}`, `MM/DD/${y}`);
  }
  for (const [, day, month = "", year = ""] of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?[\s,./-]*([a-z]{3,9})[\s,./-]*(\d{4}|\d{2})\b/gi)) add(`${day} ${month} ${year}`, year.length === 4 ? "DD MMM YYYY" : "DD MMM YY");
  for (const [, month, day, year] of text.matchAll(/\b([a-z]{3,9})[\s.]*(\d{1,2})(?:st|nd|rd|th)?[\s,]+(\d{4})\b/gi)) add(`${day} ${month} ${year}`, "DD MMM YYYY");
  return found;
}

const CURRENCIES: readonly (readonly [string, RegExp])[] = [
  ["USD", /\bUSD\b|\bUS\$/],
  ["SGD", /\bSGD\b|(?<![A-Z])S\$/],
  ["EUR", /\bEUR\b|€/],
  ["GBP", /\bGBP\b|£/],
  ["MYR", /\bMYR\b|\bRM\s?\d/],
  ["AUD", /\bAUD\b|(?<![A-Z])A\$/],
  ["HKD", /\bHKD\b|\bHK\$/],
  ["JPY", /\bJPY\b/],
  ["CNY", /\bCNY\b|\bRMB\b/],
  ["IDR", /\bIDR\b/],
  ["THB", /\bTHB\b/],
  ["INR", /\bINR\b|₹/],
];

/** The currency a document is in by its own words, when it names one and not the one it was said to be in. */
export function otherCurrency(text: string, currency: string): string | null {
  const named = CURRENCIES.filter(([, sign]) => sign.test(text)).map(([code]) => code);
  return named.includes(currency) || new RegExp(`\\b${currency}\\b`).test(text) ? null : (named[0] ?? null);
}

/** The currency a statement says it is in: "Currency: USD". */
export function statedCurrency(text: string): string | null {
  const code = /\b(?:currency|CURRENCY|Currency|mata\s*wang|MATA\s*WANG|Mata\s*[Ww]ang)\b[^A-Za-z]{0,40}([A-Z]{3})\b/.exec(text)?.[1];
  return CURRENCIES.find(([known]) => known === code)?.[0] ?? null;
}

/** What the top of a page calls itself, when that is something nobody owes. */
export const notOwed = (text: string): string | null => /\b(quotation|quote|pro[\s-]?forma|estimate|sebut\s?harga)\b/i.exec(text.trimStart().slice(0, 600))?.[1]?.toLowerCase() ?? null;

/** Words in so many names that they tell nobody apart. */
const COMMON = new Set(
  ("AND THE FOR CO COMPANY CORP CORPORATION INC LLC LLP LTD LIMITED PLC GMBH PTE PTY SDN BHD BERHAD PLT ENTERPRISE ENTERPRISES TRADING SERVICE SERVICES SUPPLY SUPPLIES " +
    "SOLUTION SOLUTIONS GROUP HOLDING HOLDINGS INTERNATIONAL GLOBAL MALAYSIA SINGAPORE KEDAI RESTORAN RESTAURANT CAFE SHOP STORE SYARIKAT PERNIAGAAN BIN BINTI " +
    "BANK TRANSFER PAYMENT PAYMENTS INVOICE BILL").split(" "),
);

/** The words of a name that tell whose it is. All of them, if none stands out. */
export function telling(name: string): string[] {
  const all = words(name).split(" ").filter(Boolean);
  const own = all.filter((word) => word.length >= 3 && !COMMON.has(word) && !/^\d+$/.test(word));
  return own.length > 0 ? own : all.length > 0 ? [all.join(" ")] : [];
}

/** Whether two names may be one party's: "Segar Dairy" and "SEGAR DAIRY SUPPLIES SDN BHD". */
export const samePartyAs = (a: string, b: string): boolean => telling(a).some((word) => says(b, word)) || telling(b).some((word) => says(a, word));
