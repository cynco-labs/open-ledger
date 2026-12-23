/** Statement lines straight from a bank's CSV, so nobody retypes them. */
import { isDate } from "./dates.ts";
import { problem } from "./entry.ts";
import { closest, LedgerError, type Problem } from "./errors.ts";
import type { StatementLine } from "./evidence.ts";

/** Which column holds what, by the CSV's own headings. */
export interface Columns {
  date: string;
  description: string;
  /** Money in and money out, in a column each... */
  in?: string;
  out?: string;
  /** ...or in one, with a minus for money out. For a card that lists what you spent with no minus, name that column `out` and leave out `in`. */
  amount?: string;
  balance?: string;
  /** How its dates are written: `"YYYY-MM-DD"`, the default, or such as `"DD/MM/YYYY"` or `"DD MMM YY"`. */
  dates?: string;
}

/** Rows of cells, quotes and all. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [[]];
  let cell = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const separator = [",", ";", "\t"].sort((a, b) => source.split(b).length - source.split(a).length)[0] ?? ",";
  for (let i = 0; i < source.length; i++) {
    const c = source[i] ?? "";
    if (quoted) {
      if (c !== '"') cell += c;
      else if (source[i + 1] === '"') cell += source[++i];
      else quoted = false;
    } else if (c === '"' && cell.trim() === "") quoted = true;
    else if (c === separator || c === "\n") {
      rows.at(-1)?.push(cell.trim());
      cell = "";
      if (c === "\n") rows.push([]);
    } else cell += c;
  }
  rows.at(-1)?.push(cell.trim());
  return rows.filter((row) => row.some(Boolean));
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** "05/11/2026" read as "DD/MM/YYYY" is "2026-11-05". Null if it does not fit. */
export function readDate(value: string, format: string): string | null {
  const parts: ("Y" | "M" | "D")[] = [];
  const pattern = format.toUpperCase().replace(/Y+|M+|D+|[^YMD]+/g, (run) => {
    const kind = run[0];
    if (kind !== "Y" && kind !== "M" && kind !== "D") return run.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*");
    parts.push(kind);
    if (kind === "Y") return run.length === 4 ? "(\\d{4})" : "(\\d{2})";
    return kind === "M" && run.length >= 3 ? "([A-Z]{3})[A-Z]*" : "(\\d{1,2})";
  });
  const match = new RegExp(`^${pattern}`).exec(value.trim().toUpperCase());
  if (!match) return null;
  const got = { Y: "", M: "", D: "" };
  parts.forEach((kind, i) => (got[kind] = match[i + 1] ?? ""));
  const month = /^\d+$/.test(got.M) ? got.M : String(MONTHS.indexOf(got.M) + 1);
  const date = `${got.Y.length === 2 ? `20${got.Y}` : got.Y}-${month.padStart(2, "0")}-${got.D.padStart(2, "0")}`;
  return isDate(date) ? date : null;
}

/** "1,360.00", "RM 1,360.00", "(1,360.00)", "1,360.00-" and "1,360.00 DR" as a plain amount with its sign. Null if it is no amount. */
function plainAmount(cell: string): string | null {
  const written = cell.trim().replaceAll("\u2212", "-");
  if (/^-*$/.test(written)) return "";
  const match = /^(\(?)([-+]?)\s*(?:[A-Z]{1,3}|[$€£¥₹])?\s*([-+]?)\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)\s*([-+]?)\s*(\)?)\s*(CR|DR)?$/i.exec(written);
  if (!match) return null;
  const [, open, before, inner, size = "", after, , side] = match;
  const out = open !== "" || [before, inner, after].includes("-") || side?.toUpperCase() === "DR";
  return `${out ? "-" : ""}${size.replaceAll(",", "").replace(/^\./, "0.")}`;
}

const isZero = (amount: string): boolean => !/[1-9]/.test(amount);

/** Every row that moves money. A row that moves none, such as a balance brought forward, is left out. */
export function linesFromCsv(text: string, columns: Columns): StatementLine[] {
  const rows = parseCsv(text);
  const problems: Problem[] = [];
  const top = rows.findIndex((row) => row.includes(columns.date) && row.includes(columns.description));
  const headings = rows[top] ?? [];
  const at = (name: string | undefined, field: string): number => {
    if (name === undefined) return -1;
    const index = headings.indexOf(name);
    if (index < 0) problems.push(problem(`columns.${field}`, "unknown_column", `The file has no column "${name}".`, closest(name, (rows[top < 0 ? 0 : top] ?? []).filter(Boolean))));
    return index;
  };
  const index = { date: at(columns.date, "date"), description: at(columns.description, "description"), in: at(columns.in, "in"), out: at(columns.out, "out"), amount: at(columns.amount, "amount"), balance: at(columns.balance, "balance") };
  if (columns.amount === undefined && columns.out === undefined) {
    problems.push(problem("columns", "required", "Name the columns for money `in` and `out`, or the one for `amount`."));
  }
  if (problems.length > 0) throw new LedgerError("invalid", problems);

  const lines = rows.slice(top + 1).flatMap((row, i): StatementLine[] => {
    const cell = (n: number): string => {
      const amount = n < 0 ? "" : plainAmount(row[n] ?? "");
      if (amount === null) problems.push(problem(`row ${top + i + 2}`, "invalid_amount", `"${row[n]}" under "${headings[n]}" is not an amount written like 1,360.00.`));
      return amount ?? "";
    };
    const one = index.amount >= 0 ? index.amount : index.in < 0 ? index.out : -1;
    const signed = cell(one);
    const [plus, minus] = signed.startsWith("-") ? ["", signed.slice(1)] : [signed, ""];
    const [into = "", out = ""] = one < 0 ? [cell(index.in).replace("-", ""), cell(index.out).replace("-", "")] : one === index.amount ? [plus, minus] : [minus, plus];
    if (isZero(into) && isZero(out)) return [];
    const written = row[index.date] ?? "";
    const date = readDate(written, columns.dates ?? "YYYY-MM-DD");
    if (date === null) problems.push(problem(`row ${top + i + 2}`, "invalid_date", `"${written}" is not a date written ${columns.dates ?? "YYYY-MM-DD"}. Say how this file writes them, in \`columns.dates\`.`));
    const balance = cell(index.balance);
    return [{
      date: date ?? "",
      description: row[index.description] ?? "",
      ...(isZero(into) ? { out } : isZero(out) ? { in: into } : { in: into, out }),
      ...(balance ? { balance } : {}),
    }];
  });
  if (problems.length > 0) throw new LedgerError("invalid", problems.slice(0, 5));
  // Some banks list the latest first.
  const [first, last] = [lines[0], lines.at(-1)];
  return first && last && first.date > last.date && lines.every((line, i) => i === 0 || line.date <= (lines[i - 1]?.date ?? "")) ? lines.reverse() : lines;
}
