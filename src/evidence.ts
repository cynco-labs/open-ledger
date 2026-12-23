/**
 * Evidence is what was seen outside the books: the lines of a bank or card
 * statement, and documents such as bills, receipts and payslips. Entries
 * cite it, and the ledger keeps one law about it:
 *
 *   every amount seen is explained once, and every amount booked points to
 *   something seen.
 *
 * Postgres refuses what breaks the law outright: an account with a statement
 * moving by anything but the lines it cites, and evidence explained twice or
 * cited through a copy. `check` reports what is still open: lines and
 * documents not yet in the books, statements that do not meet the books, and
 * the calls only a person can make. Closing a month waits for all of them.
 */
import { lineLabel, LIVE } from "./check.ts";
import { linesFromCsv, type Columns } from "./csv.ts";
import { isDate } from "./dates.ts";
import { list, sqlState, text, textOrNull, type Db } from "./db.ts";
import { problem } from "./entry.ts";
import { closest, fail, LedgerError, type Problem } from "./errors.ts";
import type { Books, StoredEntry } from "./ledger.ts";
import { decimalsOf, formatMoney, MAX_AMOUNT, parseMoney, type ParsedMoney } from "./money.ts";
import { readStatement } from "./read.ts";
import type { Line } from "./recipe.ts";
import { amountsOf, compact, datesIn, digestOf, notOwed, otherCurrency, readFileText, statedCurrency, telling } from "./source.ts";
import { FILLED } from "./trade.ts";

export type EvidenceKind = "invoice" | "bill" | "receipt" | "payslip" | "credit_note" | "other";
const KINDS: readonly EvidenceKind[] = ["invoice", "bill", "receipt", "payslip", "credit_note", "other"];

/**
 * Evidence an entry rests on, by its id: a statement line such as
 * `"maybank-2026-11#7"`, or a document's id. On its own it cites all that is
 * left of it; with `amount`, only that much.
 */
export type Cite = string | { id: string; amount: string };

export interface StatementLine {
  date: string;
  description: string;
  /** Money into the account, as the statement prints it. */
  in?: string;
  /** Money out of the account. */
  out?: string;
  /** The balance the statement prints after this line, if it prints one. */
  balance?: string;
}

export interface NewStatement {
  /** Your id for it, such as `"maybank-2026-11"`. Its lines are `"maybank-2026-11#1"` on. */
  id: string;
  /** The account it is a statement of: a bank, a card provider, a loan. */
  account: string;
  /** The file to read it from, on the machine the ledger runs on. */
  file?: string;
  /** Where it came from, if not `file`. */
  source?: string;
  /** The statement's text, if you read it yourself. */
  text?: string;
  from: string;
  to: string;
  /** The balances as the statement prints them: for a card or a loan, what is owed. A minus for the other side. */
  opening?: string;
  closing?: string;
  /**
   * Every line, in the statement's order. Leave them out, and the balances
   * too, and the ledger reads them from `file` itself, whichever bank it is
   * from. It takes them only if they lead from the opening balance to the
   * closing one through every balance printed between.
   */
  lines?: readonly StatementLine[];
  /** For a CSV, instead of `lines`: which column holds what. */
  columns?: Columns;
}

export interface NewEvidence {
  /** Your id for it, such as the document's number. */
  id: string;
  kind: EvidenceKind;
  file?: string;
  source?: string;
  text?: string;
  /** The date the document gives itself. */
  date: string;
  /** Its own number, such as `"SD-7840"`. */
  number?: string;
  /** Who it is from, or to. */
  party?: string;
  /** What it adds up to, tax included. Leave it out for one with no amount, such as a contract. */
  total?: string;
  currency?: string;
  /** The amounts it lists that make up `total`, such as each line and the tax. */
  lines?: readonly string[];
  description?: string;
}

/** Something the books, or a person, still have to deal with. */
export interface Finding {
  code: string;
  message: string;
  /** What to do about it. */
  fix: string;
  /** The evidence it is about. */
  evidence?: string;
  /** The entry it is about. */
  entry?: string;
  /** Later entries that raise the same question, from lines that say the same, on the same accounts. */
  alike?: string[];
  date?: string;
}

export interface Added {
  id: string;
  /** False when it was already there, so nothing was written. */
  created: boolean;
  /** The evidence this is a copy of. A copy cannot be cited. */
  copyOf?: string;
  /** What did not match its text. Each waits for a person in `check`. */
  findings: Finding[];
  /** A statement's lines, with the ids to cite them by. */
  lines?: { id: string; date: string; description: string; in?: string; out?: string }[];
}

export interface EvidenceItem {
  id: string;
  kind: "line" | EvidenceKind;
  date: string;
  description: string;
  number: string | null;
  party: string | null;
  source: string;
  currency: string;
  /** A line's amount, or a document's total, or null for a document with none. */
  amount: string | null;
  /** For a line, which way the money went. */
  direction: "in" | "out" | null;
  explained: string;
  left: string | null;
  statement: string | null;
  copyOf: string | null;
  findings: Finding[];
  approvals: { by: string; note: string; at: string }[];
  citedBy: { entryId: string; date: string; description: string; amount: string }[];
}

export interface StatementSummary {
  id: string;
  account: string;
  source: string;
  from: string;
  to: string;
  opening: string;
  closing: string;
  lines: number;
  explained: number;
}

/** A citation ready to write. */
export interface Citation {
  evidenceId: string;
  amount: bigint;
}

/** What an entry is, for working out what it cites. */
export interface Citing {
  date: string;
  lines: readonly Line[];
  /** How it changes its invoice or bill, in that document's currency. */
  owed?: { amount: bigint; tax: bigint; currency: string } | undefined;
  event?: string | null | undefined;
  evidence?: readonly Cite[] | undefined;
}

const MAX_ID = 200;

function parseSigned(input: unknown, decimals: number): ParsedMoney {
  if (typeof input === "string" && input.startsWith("-")) {
    const parsed = parseMoney(input.slice(1), decimals);
    return parsed.ok ? { ok: true, value: -parsed.value } : parsed;
  }
  return parseMoney(input, decimals);
}

async function sourceOf(input: { file?: string | undefined; source?: string | undefined; text?: string | undefined }, problems: Problem[]) {
  const source = input.source ?? input.file;
  if (typeof source !== "string" || !source.trim()) {
    problems.push(problem("file", "required", "Give the `file` it came from, or say where with `source`."));
    return { source: "", text: null, digest: null };
  }
  if (input.text !== undefined && typeof input.text !== "string") problems.push(problem("text", "invalid_text", "`text` must be text."));
  const read = input.file === undefined ? null : await readFileText(input.file);
  if (input.file !== undefined && !read) problems.push(problem("file", "unreadable", `There is no file "${input.file}" here, or it cannot be read.`));
  if (read?.text && input.text !== undefined) problems.push(problem("text", "unknown_field", "The ledger reads this file itself, so leave out `text`."));
  return { source, text: read?.text ?? (typeof input.text === "string" ? input.text : null), digest: read?.digest ?? null };
}

function idProblems(path: string, id: unknown, problems: Problem[]): void {
  if (typeof id !== "string" || !id.trim() || id.length > MAX_ID || id.includes("#")) {
    problems.push(problem(path, "invalid_id", `\`${path}\` must be your own id for this, 1 to ${MAX_ID} characters, without "#".`));
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** How each account moves, in its own currency, debits positive. */
export function movements(lines: readonly Line[], books: Books): Map<string, bigint> {
  const moved = new Map<string, bigint>();
  for (const line of lines) {
    const foreign = books.accounts.get(line.account)?.currency !== undefined;
    const amount = foreign ? (line.debit > 0n ? 1n : -1n) * (line.foreign ?? 0n) : line.debit - line.credit;
    moved.set(line.account, (moved.get(line.account) ?? 0n) + amount);
  }
  return moved;
}

export class Evidence {
  readonly #db: Db;
  readonly #bookId: string;
  readonly #load: () => Promise<Books>;

  constructor(db: Db, bookId: string, load: () => Promise<Books>) {
    this.#db = db;
    this.#bookId = bookId;
    this.#load = load;
  }

  /**
   * Adds a statement and every line on it. It is refused unless the lines
   * take the opening balance to the closing one, and to each balance it
   * prints on the way. Adding the same statement again changes nothing.
   */
  async addStatement(input: NewStatement): Promise<Added> {
    const books = await this.#load();
    const problems: Problem[] = [];
    idProblems("id", input.id, problems);
    const account = books.accounts.get(input.account);
    if (!account || (account.type !== "asset" && account.type !== "liability") || FILLED.has(input.account)) {
      const fits = [...books.accounts.values()].filter((a) => (a.type === "asset" || a.type === "liability") && !FILLED.has(a.id)).map((a) => a.id);
      problems.push(problem("account", "invalid_account", `"${input.account}" is not an account this book keeps money in.`, closest(String(input.account), fits)));
    }
    const currency = account?.currency ?? books.currency;
    const decimals = decimalsOf(currency);
    const show = (value: bigint) => formatMoney(value, decimals);
    // What the statement prints grows with money in for a bank, and with money out for a card or loan.
    const natural = account?.type === "liability" ? -1n : 1n;
    if (!isDate(input.from)) problems.push(problem("from", "invalid_date", "`from` must be a real date written YYYY-MM-DD."));
    if (!isDate(input.to)) problems.push(problem("to", "invalid_date", "`to` must be a real date written YYYY-MM-DD."));
    else if (isDate(input.from) && input.to < input.from) problems.push(problem("to", "invalid_date", "`to` is before `from`."));
    const balance = (path: string, value: unknown) => {
      const parsed = parseSigned(value, decimals);
      if (!parsed.ok) problems.push(problem(path, "invalid_amount", `\`${path}\` ${parsed.message}`));
      return parsed.ok ? parsed.value : 0n;
    };
    const { source, text: content, digest: fileDigest } = await sourceOf(input, problems);
    let given: readonly unknown[] = [];
    let printed: { opening: string | null; closing: string | null } = { opening: null, closing: null };
    const read = content === null || input.columns !== undefined ? null : readStatement(content, { decimals, owed: natural < 0n });
    if (input.lines !== undefined && input.columns !== undefined) problems.push(problem("columns", "unknown_field", "Give `lines` or `columns`, not both."));
    else if (input.lines !== undefined) {
      if (Array.isArray(input.lines)) given = input.lines;
      else problems.push(problem("lines", "required", "`lines` must be a list."));
    } else if (input.columns === undefined) {
      if (read?.proven) {
        given = read.lines;
        printed = read;
      } else if (problems.length === 0) {
        const stuck = read?.unread.slice(0, 3).map((row) => `"${row}"`).join("; ");
        problems.push(problem("lines", "not_proven", `The ledger could not read this statement by itself${stuck ? `: ${read?.unread.length} rows do not follow from the balance before them, starting with ${stuck}` : ""}. Give every line as \`lines\`, or for a CSV its \`columns\`. \`cynco-ledger read --json\` prints what it could read.`));
      }
    }
    else if (content === null) problems.push(problem("columns", "unreadable", "There is no text to read `columns` from. Give the CSV as `file`."));
    else given = linesFromCsv(content, input.columns);
    const opening = balance("opening", input.opening ?? printed.opening ?? undefined);
    const closing = balance("closing", input.closing ?? printed.closing ?? undefined);
    const stated = content === null ? null : statedCurrency(content);
    if (stated !== null && stated !== currency) problems.push(problem("account", "wrong_currency", `The statement says it is in ${stated}, but "${input.account}" is kept in ${currency}. Add an account kept in ${stated} for it.`));
    const lines = given.map((line, i) => {
      const at = `lines[${i}]`;
      const field = (name: string): unknown => (isRecord(line) ? line[name] : undefined);
      const date = field("date");
      const description = field("description");
      if (!isDate(date)) problems.push(problem(`${at}.date`, "invalid_date", "`date` must be a real date written YYYY-MM-DD."));
      else if (isDate(input.from) && isDate(input.to) && (date < input.from || date > input.to)) {
        problems.push(problem(`${at}.date`, "outside", `${date} is outside the statement, ${input.from} to ${input.to}.`));
      }
      if (typeof description !== "string" || !description.trim()) problems.push(problem(`${at}.description`, "required", "`description` must be the line's text."));
      const into = field("in");
      const out = field("out");
      let amount = 0n;
      if ((into === undefined) === (out === undefined)) {
        problems.push(problem(at, "invalid_line", "A line has `in` or `out`, not both."));
      } else {
        const name = into === undefined ? "out" : "in";
        const parsed = parseMoney(into ?? out, decimals);
        if (!parsed.ok) problems.push(problem(`${at}.${name}`, "invalid_amount", `\`${name}\` ${parsed.message}`));
        else if (parsed.value === 0n) problems.push(problem(`${at}.${name}`, "zero_amount", `\`${name}\` is zero: leave the line out.`));
        else amount = name === "in" ? parsed.value : -parsed.value;
      }
      const shown = field("balance");
      return {
        date: typeof date === "string" ? date : "",
        description: typeof description === "string" ? description.trim() : "",
        amount,
        balance: shown === undefined ? null : balance(`${at}.balance`, shown),
      };
    });
    if (lines.length > 20_000) problems.push(problem("lines", "too_many_lines", "A statement holds at most 20000 lines. Split it by month."));
    if (problems.length > 0) throw new LedgerError("invalid", problems);

    let running = opening;
    for (const [i, line] of lines.entries()) {
      running += natural * line.amount;
      if (line.balance !== null && line.balance !== running) {
        throw fail(
          "invalid",
          `lines[${i}].balance`,
          `After line ${i + 1} (${line.date}, ${line.description}) the lines come to ${show(running)}, but the statement prints ${show(line.balance)}: ${show(line.balance > running ? line.balance - running : running - line.balance)} apart. Check this line and the ones before it for one missed, doubled or mistyped.`,
        );
      }
    }
    if (running !== closing) {
      throw fail(
        "invalid",
        "lines",
        `The opening balance of ${show(opening)} and these lines come to ${show(running)}, but the statement closes at ${show(closing)}: ${show(running > closing ? running - closing : closing - running)} apart. A line is missing, doubled or mistyped.`,
      );
    }

    // Typed by someone, though the ledger can read it: the two must say the same.
    if (input.lines !== undefined && read?.proven) {
      const differs = (i: number): boolean => {
        const [typed, shown] = [lines[i], read.lines[i]];
        const amount = parseMoney(shown?.in ?? shown?.out, decimals);
        return !typed || !shown || !amount.ok || typed.date !== shown.date || typed.amount !== (shown.in === undefined ? -amount.value : amount.value);
      };
      const at = Array.from({ length: Math.max(lines.length, read.lines.length) }, (_, i) => i).find(differs);
      if (at !== undefined || show(opening) !== read.opening) {
        const shown = read.lines[at ?? 0];
        throw fail("invalid", `lines[${at ?? 0}]`, `${source} does not say this. ${shown ? `Its line ${(at ?? 0) + 1} is ${shown.date}, ${shown.description}, ${shown.in === undefined ? `out ${shown.out}` : `in ${shown.in}`}` : `It has only ${read.lines.length} lines`}, and it opens at ${read.opening}. The ledger can read this statement by itself: leave out \`lines\`, \`opening\` and \`closing\`.`);
      }
    }

    const amounts = content === null ? null : amountsOf(input.file ?? source, content, decimals);
    /** What a person should see about the statement as a whole. */
    const whole: Finding[] = [];
    if (content === null && (input.file !== undefined || books.evidenceRequired)) {
      whole.push({ code: "unread", message: `The ledger could not read ${source}, so nothing checked its ${lines.length} lines or its balances.`, fix: "Compare them with the statement and approve it if they are all right." });
    }
    if (amounts !== null) {
      for (const [name, value] of [["opening", opening], ["closing", closing]] as const) {
        const size = value < 0n ? -value : value;
        // Many print nothing for nothing.
        if (size !== 0n && !amounts.has(size)) whole.push({ code: "balance_not_in_source", message: `${show(value)} is not in ${source}, yet it is given as the ${name} balance.`, fix: "Read the balance off the statement again. If it is right, a person approves it." });
      }
      if (input.lines !== undefined && !read?.proven && books.evidenceRequired) {
        whole.push({ code: "typed", message: `The ${lines.length} lines of ${source} were typed in, not read by the ledger.`, fix: "Compare them with it and approve it if none is missing. For a CSV with a row for each line, `columns` lets the ledger read it." });
      }
    }
    // November's file does not show what happened in December.
    const dated = content === null ? new Set<string>() : new Set([...datesIn(content), ...(read?.lines ?? []).map((line) => line.date), ...(input.columns ? lines.map((line) => line.date) : [])].map((date) => date.slice(0, 7)));
    const unseen = dated.size === 0 ? [] : [...new Set([input.from.slice(0, 7), input.to.slice(0, 7)])].filter((month) => !dated.has(month));
    if (unseen.length > 0) {
      whole.push({ code: "period_not_in_source", message: `${source} has no date in ${unseen.join(" or ")}, yet it is given as a statement from ${input.from} to ${input.to}.`, fix: "Take the first and last day off the statement. If they are right, a person approves it." });
    }
    const rows = lines.map((line, n) => {
      const size = line.amount < 0n ? -line.amount : line.amount;
      const findings: Finding[] = [];
      if (amounts && !amounts.has(size)) {
        findings.push({
          code: "not_in_source",
          message: `${show(size)} is not in ${source}, yet line ${n + 1} says it.`,
          fix: "Compare the line with the statement. If it is wrong, remove the statement and add it again. If it is right, a person approves it.",
        });
      }
      return { n: n + 1, date: line.date, description: line.description, amount: line.amount.toString(), findings };
    });
    // Debits positive, as the ledger counts them.
    const stored = { opening: natural * opening, closing: natural * closing };
    const digest = digestOf(JSON.stringify([input.account, input.from, input.to, stored.opening.toString(), stored.closing.toString(), rows.map((r) => [r.date, r.description, r.amount])]));

    await this.#refuseTaken("evidence", "key", input.id);
    const { rows: overlap } = await this.#db.query(
      `select id, date_from::text as date_from, date_to::text as date_to from cynco_ledger.statements
       where book_id = $1 and account_id = $2 and id <> $3 and date_from <= $5::date and $4::date <= date_to limit 1`,
      [this.#bookId, input.account, input.id, input.from, input.to],
    );
    const [clash] = overlap;
    if (clash) {
      throw fail("conflict", "from", `Statement "${text(clash, "id")}" of "${input.account}" already covers ${text(clash, "date_from")} to ${text(clash, "date_to")}. Each day of an account is on one statement.`);
    }
    const { rows: written } = await this.#db
      .query(
        `with s as (
           insert into cynco_ledger.statements (book_id, id, account_id, source, digest, date_from, date_to, opening, closing, findings)
           values ($1, $2, $3, $4, $5, $6::date, $7::date, $8::bigint, $9::bigint, $13::text::jsonb)
           on conflict (book_id, id) do nothing
           returning id
         ), l as (
           insert into cynco_ledger.evidence (book_id, key, kind, statement_id, line_no, date, currency, amount, description, source, digest, findings)
           select $1, s.id || '#' || l.n, 'line', s.id, l.n, l.date::date, $10, l.amount, l.description, $4, $11, l.findings
           from s cross join jsonb_to_recordset($12::text::jsonb) as l (n int, date text, amount bigint, description text, findings jsonb)
           returning 1
         )
         select (select count(*) from s)::text as created`,
        [this.#bookId, input.id, input.account, source, digest, input.from, input.to, stored.opening.toString(), stored.closing.toString(), currency, fileDigest, JSON.stringify(rows), JSON.stringify(whole)],
      )
      .catch((error: unknown) => {
        if (sqlState(error) === "CL006") throw fail("conflict", "from", "Another statement of this account covers some of the same days.");
        throw evidenceError(error);
      });
    const created = text(written[0], "created") === "1";
    if (!created) {
      const { rows: was } = await this.#db.query("select digest from cynco_ledger.statements where book_id = $1 and id = $2", [this.#bookId, input.id]);
      if (text(was[0], "digest") !== digest) {
        throw fail("conflict", "id", `Statement "${input.id}" is already added, with other dates, balances or lines. If the first one was wrong, reverse what cites it, remove it and add this one.`);
      }
    }
    const findings = [...whole.map((f) => ({ ...f, evidence: input.id, date: input.to })), ...rows.flatMap((row) => row.findings.map((f) => ({ ...f, evidence: `${input.id}#${row.n}`, date: row.date })))];
    return {
      id: input.id,
      created,
      findings,
      lines: rows.map((row) => {
        const amount = BigInt(row.amount);
        const size = formatMoney(amount < 0n ? -amount : amount, decimals);
        return { id: `${input.id}#${row.n}`, date: row.date, description: row.description, ...(amount > 0n ? { in: size } : { out: size }) };
      }),
    };
  }

  /**
   * Adds a document. When the ledger can read it, it checks that the total,
   * the number and each listed amount are really in it, and that the amounts
   * add up; what does not match waits for a person. A copy of a document
   * already added, by its bytes or by its number and total, is kept as a copy
   * and cannot be cited, so it cannot be booked twice.
   */
  async addDocument(input: NewEvidence): Promise<Added> {
    const books = await this.#load();
    const problems: Problem[] = [];
    idProblems("id", input.id, problems);
    if (!KINDS.includes(input.kind)) problems.push(problem("kind", "invalid_kind", `\`kind\` must be one of ${KINDS.map((k) => `"${k}"`).join(", ")}.`, closest(String(input.kind), KINDS)));
    if (!isDate(input.date)) problems.push(problem("date", "invalid_date", "`date` must be the document's own date, written YYYY-MM-DD."));
    const currency = input.currency ?? books.currency;
    if (!/^[A-Z]{3}$/.test(currency)) problems.push(problem("currency", "invalid_currency", '`currency` must be a three-letter code such as "USD".'));
    const decimals = decimalsOf(currency);
    const show = (value: bigint) => formatMoney(value, decimals);
    const amount = (path: string, value: unknown): bigint | null => {
      const parsed = parseMoney(value, decimals);
      if (!parsed.ok) problems.push(problem(path, "invalid_amount", `\`${path}\` ${parsed.message}`));
      return parsed.ok ? parsed.value : null;
    };
    const total = input.total === undefined ? null : amount("total", input.total);
    const parts = (Array.isArray(input.lines) ? input.lines : []).map((line, i) => amount(`lines[${i}]`, line));
    if ((input.kind === "invoice" || input.kind === "bill") && parts.length === 0) {
      problems.push(problem("lines", "required", "`lines` must list the amounts that make up its total, tax included, as the document prints them."));
    }
    if (input.lines !== undefined && total === null && problems.length === 0) problems.push(problem("total", "required", "Give the `total` that `lines` add up to."));
    for (const name of ["number", "party", "description"] as const) {
      const value: unknown = input[name];
      if (value !== undefined && (typeof value !== "string" || !value.trim())) problems.push(problem(name, "invalid_text", `\`${name}\` must be text.`));
    }
    const { source, text: content, digest } = await sourceOf(input, problems);
    if (problems.length > 0) throw new LedgerError("invalid", problems);

    const findings: Finding[] = [];
    const finding = (code: string, message: string, fix: string, more: { sum?: string } = {}) => findings.push({ code, message, fix, ...more });
    if (total === null) {
      finding("no_total", `${source} was added with no total, so nothing checks that it is in the books.`, "If it has an amount, remove it and add it again with its `total`. If not, cite it where it is used, or a person approves it.");
    }
    if (content !== null) {
      const [other, name] = [otherCurrency(content, currency), notOwed(content)];
      if (total !== null && other !== null) finding("other_currency", `${source} is in ${other} by its own words, but was added as ${currency}.`, `Remove it and add it again with "currency": "${other}". If it is in ${currency}, a person approves it.`);
      if (name !== null && ["bill", "invoice", "receipt"].includes(input.kind)) finding("not_owed", `${source} calls itself a ${name}, which nobody owes.`, `Remove it, or have a person leave it out. If it really is a ${input.kind}, a person approves it.`);
      const dates = datesIn(content);
      if (dates.size > 0 && !dates.has(input.date)) finding("date_not_in_source", `${input.date} is not in ${source}. The dates in it are ${[...dates].sort().slice(0, 4).join(", ")}.`, "Read the date off the document again. If it is right, a person approves it.");
    }
    if (total !== null && content === null) {
      finding("unread", `The ledger could not read ${source}, so nothing checked that it says ${show(total)}.`, "Look at it and approve it if the figures are right.");
    }
    if (total !== null && content !== null) {
      const amounts = amountsOf(input.file ?? source, content, decimals);
      if (!amounts.has(total)) {
        const near = [...amounts].filter((a) => a >= 100n && a <= MAX_AMOUNT).sort((a, b) => Number((a > total ? a - total : total - a) - (b > total ? b - total : total - b))).slice(0, 3);
        finding("total_not_in_source", `${show(total)} is not in ${source}.${near.length ? ` The nearest amounts in it are ${near.map(show).join(", ")}.` : ""}`, "Read the total off the document again. If it is right, approve it.");
      }
      for (const part of parts) {
        if (part !== null && !amounts.has(part)) finding("line_not_in_source", `${show(part)} is not in ${source}.`, "Read the amount off the document again. If it is right, approve it.");
      }
      if (input.number !== undefined && !compact(content).includes(compact(input.number))) {
        finding("number_not_in_source", `"${input.number}" is not in ${source}.`, "Read the number off the document again. If it is right, approve it.");
      }
      const { party } = input;
      if (party !== undefined && !telling(party).some((word) => compact(content).includes(compact(word))) && !(await this.#knownWithout(party))) {
        finding("party_not_in_source", `"${party}" is not in ${source}.`, "Read who it is from off the document again. If it is right, as when the name is only in a picture, a person approves it, and is not asked about that party again.");
      }
    }
    const sum = parts.reduce<bigint>((all, part) => all + (part ?? 0n), 0n);
    if (total !== null && parts.length > 0 && sum !== total) {
      finding("does_not_add_up", `Its amounts add up to ${show(sum)}, but its total says ${show(total)}: ${show(sum > total ? sum - total : total - sum)} apart.`, "Ask who issued it which figure is right. Book what was really owed, and approve the document with a note.", { sum: `${sum}` });
    }

    await this.#refuseTaken("statements", "id", input.id);
    const side = input.kind === "invoice" ? "sale" : input.kind === "credit_note" ? "credit" : "purchase";
    const fingerprint = input.number !== undefined && total !== null ? `${side}|${compact(input.number)}|${currency}|${total}` : null;
    const { rows: existing } = await this.#db.query(
      `select v.key, v.kind, v.date::text as date, v.number, v.amount::text as amount, v.currency, v.source, v.digest, v.findings::text as findings
       from cynco_ledger.evidence v where v.book_id = $1 and v.key = $2`,
      [this.#bookId, input.id],
    );
    /** Adding it again changes nothing, unless it says something else this time. */
    const again = (own: unknown): Added => {
      const sumOf = (f: unknown) => list({ f: JSON.stringify(f) }, "f").map((x) => textOrNull(x, "sum")).find((x) => x !== null) ?? null;
      const differs = [
        ...(text(own, "kind") === input.kind ? [] : ["kind"]),
        ...(text(own, "date") === input.date ? [] : ["date"]),
        ...(textOrNull(own, "number") === (input.number ?? null) ? [] : ["number"]),
        ...(textOrNull(own, "amount") === (total?.toString() ?? null) && text(own, "currency") === currency ? [] : ["total"]),
        ...(text(own, "source") === source ? [] : ["source"]),
        ...(digest === null || (textOrNull(own, "digest") ?? digest) === digest ? [] : ["file"]),
        ...(sumOf(JSON.parse(text(own, "findings"))) === sumOf(findings) ? [] : ["lines"]),
      ];
      if (differs.length > 0) throw fail("conflict", "id", `Evidence "${input.id}" is already added, with a different ${differs.join(", ")}. If this is a correction, reverse what cites it, remove it and add it again. If it is another document, give it its own id.`);
      return { id: input.id, created: false, findings };
    };
    if (existing.length > 0) return again(existing[0]);
    // Postgres finds the document this is a copy of, one writer at a time, so two copies sent at once are not both taken for the original.
    const { rows: written } = await this.#db.query(
      `insert into cynco_ledger.evidence (book_id, key, kind, date, currency, amount, number, party, description, source, digest, fingerprint, findings, parts)
       values ($1, $2, $3, $4::date, $5, $6::bigint, $7, $8, $9, $10, $11, $12, $13::text::jsonb, $14::text::jsonb)
       on conflict (book_id, key) do nothing returning same_as::text as same_as`,
      [this.#bookId, input.id, input.kind, input.date, currency, total?.toString() ?? null, input.number ?? null, input.party ?? null, input.description ?? "", source, digest, fingerprint, JSON.stringify(findings), JSON.stringify(parts.map(String))],
    ).catch((error: unknown) => {
      throw evidenceError(error);
    });
    // Someone else took the id in between.
    if (written.length === 0) return this.addDocument(input);
    const original = textOrNull(written[0], "same_as");
    // Asked on its own, as the original may have been written since the insert began.
    const copyOf = original === null ? null : text((await this.#db.query("select key from cynco_ledger.evidence where id = $1::uuid", [original])).rows[0], "key");
    if (copyOf) {
      return {
        id: input.id,
        created: true,
        copyOf,
        findings: [{ code: "copy", message: `This is a copy of "${copyOf}", so it cannot be cited and cannot be booked twice.`, fix: `Cite "${copyOf}". If they are really two documents, approve this one.`, evidence: input.id }],
      };
    }
    return { id: input.id, created: true, findings: findings.map((f) => ({ ...f, evidence: input.id, date: input.date })) };
  }

  /** Whether a person has already approved a document of this party whose name the ledger did not find. */
  async #knownWithout(party: string): Promise<boolean> {
    const { rows } = await this.#db.query(
      `select 1 from cynco_ledger.evidence v where v.book_id = $1 and v.kind <> 'line' and upper(v.party) = upper($2)
         and v.findings @> '[{"code":"party_not_in_source"}]' and cynco_ledger.stays_out(v.id, null) = false limit 1`,
      [this.#bookId, party],
    );
    return rows.length > 0;
  }

  /**
   * Takes back a statement or document added by mistake, once no entry in the
   * books cites it. A document a person has approved or left out stays. What
   * goes is kept in `cynco_ledger.removals`.
   */
  async remove(id: string): Promise<void> {
    const { rows } = await this.#db
      .query("select cynco_ledger.remove_evidence($1, $2)::text as n", [this.#bookId, id])
      .catch((error: unknown) => {
        if (sqlState(error) !== "23503") throw error;
        throw fail("conflict", "id", `"${id}" cannot be removed: an entry in the books cites it, a person has decided on it, or another document is a copy of it. Reverse the entries that cite it first.`);
      });
    if (text(rows[0], "n") === "0") throw fail("not_found", "id", `This book has no statement or document "${id}".`);
  }

  async #refuseTaken(table: "evidence" | "statements", column: "key" | "id", id: string): Promise<void> {
    const { rows } = await this.#db.query(`select 1 from cynco_ledger.${table} where book_id = $1 and ${column} = $2`, [this.#bookId, id]);
    if (rows.length > 0) throw fail("conflict", "id", `"${id}" is already the id of a ${table === "evidence" ? "document" : "statement"} in this book. Choose another.`);
  }

  /** One piece of evidence, with the entries that cite it. Null if there is none. */
  async get(id: string): Promise<EvidenceItem | null> {
    const [item] = await this.#items("v.key = $2", [id], 1);
    return item ?? null;
  }

  /** Evidence by date, in the order it was added. */
  async list(query: { kind?: "line" | "document"; from?: string; to?: string; open?: boolean; statement?: string; limit?: number; cursor?: string } = {}): Promise<{ items: EvidenceItem[]; nextCursor: string | null }> {
    const { kind, from, to, open = false, statement, limit = 100, cursor } = query;
    if ((from !== undefined && !isDate(from)) || (to !== undefined && !isDate(to))) throw fail("invalid", "from", "`from` and `to` must be real dates written YYYY-MM-DD.");
    if (cursor !== undefined && !/^\d{1,18}$/.test(cursor)) throw fail("invalid", "cursor", "`cursor` must be the `nextCursor` of the page before.");
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw fail("invalid", "limit", "`limit` must be a whole number from 1 to 500.");
    const items = await this.#items(
      `($2::date is null or v.date >= $2::date) and ($3::date is null or v.date <= $3::date) and ($4::text is null or v.statement_id = $4)
       and (not $5::boolean or (v.same_as is null and v.amount is not null and v.explained <> v.amount))
       and ($6::bigint is null or (v.date, v.position) > (select w.date, w.position from cynco_ledger.evidence w where w.position = $6::bigint))
       and ($7::text is null or (v.kind = 'line') = ($7 = 'line'))`,
      [from ?? null, to ?? null, statement ?? null, open, cursor ?? null, kind ?? null],
      limit + 1,
    );
    const page = items.slice(0, limit);
    return { items: page.map(({ position: _, ...item }) => item), nextCursor: items.length > limit ? (page.at(-1)?.position ?? null) : null };
  }

  /** The statements added, by account and date. */
  async statements(query: { from?: string; to?: string } = {}): Promise<StatementSummary[]> {
    const { rows } = await this.#db.query(
      `select s.id, s.account_id, s.source, s.date_from::text as date_from, s.date_to::text as date_to, s.opening::text as opening, s.closing::text as closing,
              a.type, coalesce(a.currency, b.currency) as currency,
              (select count(*) from cynco_ledger.evidence v where v.book_id = s.book_id and v.statement_id = s.id)::text as lines,
              (select count(*) from cynco_ledger.evidence v where v.book_id = s.book_id and v.statement_id = s.id and v.explained = v.amount)::text as explained
       from cynco_ledger.statements s join cynco_ledger.accounts a on a.book_id = s.book_id and a.id = s.account_id join cynco_ledger.books b on b.id = s.book_id
       where s.book_id = $1 and ($2::date is null or s.date_to >= $2::date) and ($3::date is null or s.date_from <= $3::date)
       order by s.account_id, s.date_from`,
      [this.#bookId, query.from ?? null, query.to ?? null],
    );
    return rows.map((row) => {
      const decimals = decimalsOf(text(row, "currency"));
      const natural = text(row, "type") === "liability" ? -1n : 1n;
      return {
        id: text(row, "id"),
        account: text(row, "account_id"),
        source: text(row, "source"),
        from: text(row, "date_from"),
        to: text(row, "date_to"),
        opening: formatMoney(natural * BigInt(text(row, "opening")), decimals),
        closing: formatMoney(natural * BigInt(text(row, "closing")), decimals),
        lines: Number(text(row, "lines")),
        explained: Number(text(row, "explained")),
      };
    });
  }

  async #items(where: string, params: unknown[], limit: number): Promise<(EvidenceItem & { position: string })[]> {
    const { rows } = await this.#db.query(
      `select v.key, v.kind, v.position::text as position, v.date::text as date, v.description, v.number, v.party, v.source, v.currency,
              v.amount::text as amount, v.explained::text as explained, v.statement_id, o.key as copy_of, v.findings::text as findings,
              (select json_agg(json_build_object('by', a.approved_by, 'note', a.note, 'at', a.created_at::text) order by a.position)
               from cynco_ledger.approvals a where a.evidence_id = v.id)::text as approvals,
              (select json_agg(json_build_object('entryId', e.id::text, 'date', e.date::text, 'description', e.description, 'amount', c.amount::text) order by e.date, e.position)
               from cynco_ledger.citations c join cynco_ledger.entries e on e.id = c.entry_id where c.evidence_id = v.id and ${LIVE})::text as cited_by
       from cynco_ledger.evidence v left join cynco_ledger.evidence o on o.id = v.same_as
       where v.book_id = $1 and ${where}
       order by v.date, v.position limit ${limit}`,
      [this.#bookId, ...params],
    );
    return rows.map((row) => {
      const decimals = decimalsOf(text(row, "currency"));
      const raw = textOrNull(row, "amount");
      const amount = raw === null ? null : BigInt(raw);
      const explained = BigInt(text(row, "explained"));
      const size = (value: bigint) => formatMoney(value < 0n ? -value : value, decimals);
      const kind = text(row, "kind");
      return {
        id: text(row, "key"),
        position: text(row, "position"),
        kind: kind === "line" ? "line" : (KINDS.find((k) => k === kind) ?? "other"),
        date: text(row, "date"),
        description: text(row, "description"),
        number: textOrNull(row, "number"),
        party: textOrNull(row, "party"),
        source: text(row, "source"),
        currency: text(row, "currency"),
        amount: amount === null ? null : size(amount),
        direction: kind === "line" && amount !== null ? (amount > 0n ? "in" : "out") : null,
        explained: size(explained),
        left: amount === null ? null : size(amount - explained),
        statement: textOrNull(row, "statement_id"),
        copyOf: textOrNull(row, "copy_of"),
        findings: list(row, "findings").map(readFinding),
        approvals: list(row, "approvals").map((a) => ({ by: text(a, "by"), note: text(a, "note"), at: text(a, "at") })),
        citedBy: list(row, "cited_by").map((c) => ({ entryId: text(c, "entryId"), date: text(c, "date"), description: text(c, "description"), amount: size(BigInt(text(c, "amount"))) })),
      };
    });
  }
}

function readFinding(value: unknown): Finding {
  return { code: text(value, "code"), message: text(value, "message"), fix: text(value, "fix") };
}

interface EvidenceRow {
  uuid: string;
  key: string;
  kind: string;
  date: string;
  description: string;
  currency: string;
  amount: bigint | null;
  explained: bigint;
  account: string | null;
  copyOf: string | null;
  out: boolean;
  citedBy: string | null;
}

/**
 * Works out what an entry's citations amount to, or refuses them with what
 * to fix: evidence that does not exist, a copy, more than is left of
 * something, a line of another day, or an account with a statement moving
 * by other than the lines cited. Postgres checks the same again when the
 * entry is written, so two writers at once cannot get past it.
 */
export async function resolveCitations(db: Db, bookId: string, books: Books, entry: Citing, existing: StoredEntry | null = null): Promise<Citation[]> {
  const problems: Problem[] = [];
  const given: unknown = entry.evidence ?? [];
  if (!Array.isArray(given)) throw fail("invalid", "evidence", "`evidence` must be a list, even of one.");
  const cites = given.map((cite: unknown, i) => {
    if (typeof cite === "string") return { id: cite, amount: undefined, at: `evidence[${i}]` };
    if (!isRecord(cite) || typeof cite.id !== "string") {
      problems.push(problem(`evidence[${i}]`, "invalid_evidence", 'Cite evidence by its id, as "id", or as { id, amount }.'));
      return { id: "", amount: undefined, at: `evidence[${i}]` };
    }
    return { id: cite.id, amount: cite.amount, at: `evidence[${i}]` };
  });
  const seen = new Set<string>();
  for (const cite of cites) {
    if (seen.has(cite.id)) problems.push(problem(cite.at, "repeated", `"${cite.id}" is cited twice. Cite it once, with the whole amount.`));
    seen.add(cite.id);
  }
  const { rows } = cites.length === 0 ? { rows: [] } : await db.query(
    `select v.id::text as uuid, v.key, v.kind, v.date::text as date, v.description, v.currency, v.amount::text as amount, v.explained::text as explained,
            s.account_id, o.key as copy_of,
            (v.kind <> 'line' and cynco_ledger.stays_out(v.id, v.same_as is not null))::text as stays_out,
            (select string_agg(e.id::text || ' (' || e.description || ')', ', ') from cynco_ledger.citations c join cynco_ledger.entries e on e.id = c.entry_id
             where c.evidence_id = v.id and c.amount <> 0 and ${LIVE}) as cited_by
     from cynco_ledger.evidence v
     left join cynco_ledger.statements s on s.book_id = v.book_id and s.id = v.statement_id
     left join cynco_ledger.evidence o on o.id = v.same_as
     where v.book_id = $1 and v.key = any($2::text[])`,
    [bookId, cites.map((c) => c.id)],
  );
  const found = new Map<string, EvidenceRow>(rows.map((row) => {
    const amount = textOrNull(row, "amount");
    return [text(row, "key"), {
      uuid: text(row, "uuid"),
      key: text(row, "key"),
      kind: text(row, "kind"),
      date: text(row, "date"),
      description: text(row, "description"),
      currency: text(row, "currency"),
      amount: amount === null ? null : BigInt(amount),
      explained: BigInt(text(row, "explained")),
      account: textOrNull(row, "account_id"),
      copyOf: textOrNull(row, "copy_of"),
      out: text(row, "stays_out") === "true",
      citedBy: textOrNull(row, "cited_by"),
    }];
  }));
  const missing = cites.filter((c) => c.id && !found.has(c.id));
  if (missing.length > 0) {
    const { rows: keys } = await db.query("select key from cynco_ledger.evidence where book_id = $1 order by position desc limit 5000", [bookId]);
    const known = keys.map((row) => text(row, "key"));
    for (const cite of missing) problems.push(problem(cite.at, "unknown_evidence", `This book has no evidence "${cite.id}". Add it first.`, closest(cite.id, known)));
  }

  const total = entry.lines.reduce((sum, line) => sum + line.debit, 0n);
  const documents = cites.filter((c) => found.get(c.id)?.kind !== "line").length;
  const [what, action] = (entry.event ?? "").split(".");
  const citations: (Citation & { row: EvidenceRow })[] = [];
  for (const cite of cites) {
    const row = found.get(cite.id);
    if (!row) continue;
    const decimals = decimalsOf(row.currency);
    const show = (value: bigint) => formatMoney(value < 0n ? -value : value, decimals);
    if (row.out) {
      problems.push(row.copyOf === null
        ? problem(cite.at, "left_out", `A person left "${row.key}" out of these books. If it belongs in them after all, a person approves it.`)
        : problem(cite.at, "copy", `"${row.key}" is a copy of "${row.copyOf}". Cite "${row.copyOf}"; if it is already in the books, this is the same document booked twice.`));
      continue;
    }
    if (existing && row.kind !== "line" && row.amount !== null && books.closedThrough !== null && entry.date <= books.closedThrough) {
      problems.push(problem(cite.at, "period_closed", `This entry is in a closed period, so it takes no more documents. If "${row.key}" is what it was for, a person leaves it out with a note that says so.`));
      continue;
    }
    const misfit = kindMisfit(what, action, row.kind);
    if (misfit !== null) {
      problems.push(problem(cite.at, "wrong_kind", `"${row.key}" was added as ${/^[aeiou]/.test(row.kind) ? "an" : "a"} ${row.kind.replace("_", " ")}, and this records ${misfit}.`));
      continue;
    }
    if (entry.owed && action === "created" && row.kind !== "line" && row.amount !== null && row.currency !== entry.owed.currency) {
      problems.push(problem(cite.at, "wrong_currency", `"${row.key}" is in ${row.currency}, but this ${what} is in ${entry.owed.currency}. Record it in ${row.currency}, with a \`rate\`.`));
      continue;
    }
    const left = row.amount === null ? null : row.amount - row.explained;
    let amount: bigint;
    if (row.amount === null && cite.amount === undefined) {
      // With no total, such as last month's trial balance, it is referred to and vouches for no amount.
      amount = 0n;
    } else if (cite.amount !== undefined) {
      const parsed = parseMoney(cite.amount, decimals);
      if (!parsed.ok) {
        problems.push(problem(`${cite.at}.amount`, "invalid_amount", `\`amount\` ${parsed.message}`));
        continue;
      }
      amount = row.kind === "line" && row.amount !== null && row.amount < 0n ? -parsed.value : parsed.value;
    } else if (row.kind === "line") {
      amount = left ?? 0n;
    } else if (entry.owed && entry.owed.amount !== 0n && row.currency === entry.owed.currency) {
      amount = entry.owed.amount < 0n ? -entry.owed.amount : entry.owed.amount;
    } else if (documents > 1 || row.kind === "payslip") {
      amount = left ?? 0n;
    } else if (row.currency === books.currency) {
      amount = total;
    } else {
      problems.push(problem(cite.at, "amount_required", `"${row.key}" is in ${row.currency}. Say how much of it this entry books, as { id, amount }.`));
      continue;
    }
    if (row.kind === "line" && amount === 0n) {
      problems.push(problem(cite.at, "already_explained", `${lineLabel(row.key, row.date, row.description, row.amount ?? 0n, decimals)} is already in the books${row.citedBy ? `, by ${row.citedBy}` : ""}.`));
      continue;
    }
    if (left !== null && row.amount !== null && (amount > 0n ? left < amount : left > amount)) {
      const was = row.kind === "line" ? lineLabel(row.key, row.date, row.description, row.amount, decimals) : `"${row.key}", which totals ${show(row.amount)},`;
      problems.push(problem(cite.at, "too_much", `This books ${show(amount)} against ${was} ${left === 0n ? "and it is already in the books" : `and only ${show(left)} of it is left`}${row.citedBy ? `, explained by ${row.citedBy}` : ""}.`));
      continue;
    }
    if (row.kind === "line" && row.date !== entry.date) {
      problems.push(problem(cite.at, "other_day", `${row.key} is dated ${row.date}, so date this entry ${row.date}: then the account matches its statement day by day.`));
      continue;
    }
    citations.push({ evidenceId: row.uuid, amount, row });
  }
  // Documents can speak for no more than the entry books, or one would hide another that never was booked.
  const owed = entry.owed !== undefined && entry.owed.amount !== 0n ? entry.owed : undefined;
  const [limit, currency] = owed ? [owed.amount < 0n ? -owed.amount : owed.amount, owed.currency] : [total, books.currency];
  const before = existing ? await citedBefore(db, existing.id) : [];
  const documented = [...before, ...citations.map(({ amount, row }) => ({ kind: row.kind, currency: row.currency, account: row.account, amount }))].filter((c) => c.kind !== "line" && c.currency === currency);
  const said = documented.reduce((sum, c) => (c.kind === "credit_note" && action !== "credited" ? sum - c.amount : sum + c.amount), 0n);
  if (said > limit && citations.some((c) => c.row.kind !== "line")) {
    const show = (value: bigint) => formatMoney(value, decimalsOf(currency));
    problems.push(problem("evidence", "too_much", `This entry books ${show(limit)}, but cites documents for ${show(said)}. Say how much of each it books, as { id, amount }, or book the rest.`));
  }
  const lines = [...before, ...citations.map(({ amount, row }) => ({ kind: row.kind, currency: row.currency, account: row.account, amount }))].filter((c) => c.kind === "line");
  problems.push(...hidden(entry.lines, lines, books));
  if (problems.length > 0) throw new LedgerError("invalid", problems);

  // An account with a statement for the day moves by exactly the lines cited.
  const { rows: covering } = await db.query(
    "select id, account_id from cynco_ledger.statements where book_id = $1 and $2::date between date_from and date_to",
    [bookId, entry.date],
  );
  const kept = new Map<string, string>(covering.map((row) => [text(row, "account_id"), text(row, "id")]));
  const cited = new Map<string, bigint>();
  for (const { account, amount } of lines) if (account !== null) cited.set(account, (cited.get(account) ?? 0n) + amount);
  for (const { row } of citations) if (row.account !== null && !kept.has(row.account)) kept.set(row.account, row.key.split("#")[0] ?? "");
  const moved = movements(entry.lines, books);
  for (const [account, statement] of kept) {
    const by = moved.get(account) ?? 0n;
    const shown = cited.get(account) ?? 0n;
    if (by === shown) continue;
    const decimals = decimalsOf(books.accounts.get(account)?.currency ?? books.currency);
    const show = (value: bigint) => `${value > 0n ? "in" : "out"} ${formatMoney(value < 0n ? -value : value, decimals)}`;
    const { rows: near } = await db.query(
      `select v.key, v.date::text as date, v.description, (v.amount - v.explained)::text as left
       from cynco_ledger.evidence v join cynco_ledger.statements s on s.book_id = v.book_id and s.id = v.statement_id
       where v.book_id = $1 and s.account_id = $2 and v.explained <> v.amount and abs(v.date - $3::date) <= 7
       order by abs((v.amount - v.explained) - $4::bigint), abs(v.date - $3::date), v.position limit 3`,
      [bookId, account, entry.date, (by - shown).toString()],
    );
    const suggestions = near.map((row) => text(row, "key"));
    const options = near.map((row) => lineLabel(text(row, "key"), text(row, "date"), text(row, "description"), BigInt(text(row, "left")), decimals)).join("; ");
    const what = by === 0n ? `cites ${show(shown)} of statement "${statement}" but does not move "${account}"` : `moves "${account}" ${show(by)} on ${entry.date}, which statement "${statement}" covers, but cites ${shown === 0n ? "none of its lines" : `lines for ${show(shown)}`}`;
    problems.push({
      path: "evidence",
      code: "statement_mismatch",
      message: `This ${what}.${options ? ` Lines with something left near that day: ${options}.` : ""} Cite the lines that show this money, or correct the amount.`,
      ...(suggestions.length ? { suggestions } : {}),
    });
  }
  if (problems.length > 0) throw new LedgerError("invalid", problems);
  return citations.map(({ evidenceId, amount }) => ({ evidenceId, amount }));
}

interface CitedBefore {
  kind: string;
  currency: string;
  account: string | null;
  amount: bigint;
}

async function citedBefore(db: Db, entryId: string): Promise<CitedBefore[]> {
  const { rows } = await db.query(
    `select v.kind, v.currency, s.account_id, c.amount::text as amount from cynco_ledger.citations c
     join cynco_ledger.evidence v on v.id = c.evidence_id left join cynco_ledger.statements s on s.book_id = v.book_id and s.id = v.statement_id
     where c.entry_id = $1::uuid`,
    [entryId],
  );
  return rows.map((row) => ({ kind: text(row, "kind"), currency: text(row, "currency"), account: textOrNull(row, "account_id"), amount: BigInt(text(row, "amount")) }));
}

/**
 * Money in and money out of one account, set against each other in one entry.
 * Each has to show on the entry's other lines, as sales and the fee kept from
 * them do, or what they were for is lost.
 */
function hidden(entry: readonly Line[], cited: readonly CitedBefore[], books: Books): Problem[] {
  return [...new Set(cited.map((c) => c.account))].flatMap((account) => {
    const own = cited.filter((c) => c.account === account);
    const into = own.reduce((sum, c) => (c.amount > 0n ? sum + c.amount : sum), 0n);
    const out = own.reduce((sum, c) => (c.amount < 0n ? sum - c.amount : sum), 0n);
    if (account === null || into === 0n || out === 0n) return [];
    const rest = entry.filter((line) => line.account !== account);
    const [debits, credits] = [rest.reduce((sum, l) => sum + l.debit, 0n), rest.reduce((sum, l) => sum + l.credit, 0n)];
    if (books.accounts.get(account)?.currency === undefined && credits >= into && debits >= out) return [];
    const show = (value: bigint) => formatMoney(value, decimalsOf(books.accounts.get(account)?.currency ?? books.currency));
    return [problem("evidence", "netted", `This cites ${show(into)} into "${account}" and ${show(out)} out of it, but its other lines do not say what each was for. Record each in its own entry.`)];
  });
}

/** What an entry records, if a document of this kind cannot be what it rests on. */
function kindMisfit(what: string | undefined, action: string | undefined, kind: string): string | null {
  if (action === "created" && what === "invoice" && ["bill", "receipt", "payslip", "credit_note"].includes(kind)) return "an invoice of your own";
  if (action === "created" && what === "bill" && ["invoice", "payslip", "credit_note"].includes(kind)) return "a supplier's bill";
  if (action === "credited" && !["credit_note", "other", "line"].includes(kind)) return "a credit note";
  // A bill is booked by the entry that creates it. Its payment can rest on the receipt.
  if ((action === "paid" || action === "refunded" || action === "transferred") && !["receipt", "other", "line"].includes(kind)) return "money paid, which a receipt or statement line shows";
  return null;
}

/** Writes citations for an entry already in the books. */
export async function writeCitations(db: Db, bookId: string, entryId: string, citations: readonly Citation[]): Promise<void> {
  if (citations.length === 0) return;
  await db
    .query(
      `insert into cynco_ledger.citations (entry_id, evidence_id, book_id, amount)
       select $2::uuid, c.evidence_id, $1, c.amount from jsonb_to_recordset($3::text::jsonb) as c (evidence_id uuid, amount bigint)`,
      [bookId, entryId, JSON.stringify(citations.map((c) => ({ evidence_id: c.evidenceId, amount: c.amount.toString() })))],
    )
    .catch((error: unknown) => {
      throw evidenceError(error);
    });
}

/** The ledger's own words for what Postgres refused about evidence. */
export function evidenceError(error: unknown): unknown {
  const state = sqlState(error);
  if (state === "23505") return fail("conflict", "evidence", "This entry already cites some of that evidence.");
  if (state === "CL009") return fail("conflict", "evidence", "This entry has been reversed, so it explains nothing.");
  if (state === "CL001") return fail("period_closed", "evidence", "This entry is in a closed period, so it takes no more documents.");
  if (state === "CL007") return fail("conflict", "evidence", "Someone else explained some of this evidence first, or it is a copy or was left out. Check it and try again.");
  if (state === "CL008") return fail("invalid", "evidence", "This entry does not move its statement accounts by the lines it cites.");
  return error;
}
