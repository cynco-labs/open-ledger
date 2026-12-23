/**
 * What stands between the books and closing them. `problems` are where the
 * books and the evidence disagree. `attention` is what only a person can
 * settle, and it rests on one idea: a person sees each way of booking
 * something once. After that the ledger knows it, and asks again only when
 * something changes: other accounts, another split, a far larger amount.
 */
import { dayAfter, dayBefore, isDate } from "./dates.ts";
import { list, text, textOrNull, type Db } from "./db.ts";
import { problem } from "./entry.ts";
import { fail, LedgerError, type Problem } from "./errors.ts";
import type { Finding } from "./evidence.ts";
import { decimalsOf, formatMoney } from "./money.ts";
import { compact, samePartyAs, says, telling, words } from "./source.ts";

export interface Check {
  /** Nothing to fix and nothing waiting for a person, so the books can close. */
  ready: boolean;
  through: string;
  /** Where the books disagree with what was seen. Fix them. */
  problems: Finding[];
  /** Calls the ledger cannot make. A person approves them. */
  attention: Finding[];
  counts: { statements: number; lines: number; linesExplained: number; documents: number; documentsExplained: number; entries: number };
}

export interface Approval {
  /** The entry, by its id or the first eight characters of it, or the evidence a person has looked at. */
  entry?: string;
  evidence?: string;
  /** Who: a name or an email. */
  by: string;
  /** Why it is right. */
  note: string;
  /**
   * With an entry that has only statement lines behind it: words their
   * descriptions share, such as `"KADPAY SALES"`. Later entries for lines with
   * those words need no approval while they are booked the same way. With
   * nothing behind it, as for depreciation: words of its own description, and
   * later ones must be for the same amount. Payments, transfers and entries
   * with documents behind them are remembered without this.
   */
  remember?: string;
  /** With a document: it does not belong in these books, such as a quotation. Otherwise it still has to be booked. */
  leaveOut?: boolean;
}

const MAX_FINDINGS = 500;
/** How many times larger than the one approved an entry may be before a person sees it again. */
const FAR_LARGER = 10n;
/** How long money may be on its way between two of your own accounts. */
const DAYS_IN_TRANSIT = 14;
/** What is owed for pay besides the pay itself. */
const PAYROLL = new Set(["pension_payable", "social_security_payable", "payroll_tax_payable"]);

export const LIVE = "e.reverses is null and not exists (select 1 from cynco_ledger.entries r where r.reverses = e.id)";
const APPROVED = "exists (select 1 from cynco_ledger.approvals a where a.evidence_id = v.id)";
/** A document that has to be booked: not a copy, unless a person said it is none, and not left out. */
const COUNTS = "v.kind <> 'line' and not cynco_ledger.stays_out(v.id, v.same_as is not null)";
/** Booked in full, or at what its lines come to: whether its total is wrong is then a question for a person. */
const BOOKED = "(v.explained = v.amount or exists (select 1 from jsonb_array_elements(v.findings) f where f ->> 'code' = 'does_not_add_up' and v.explained = (f ->> 'sum')::bigint))";
/** A person has seen the entry with every document it cites now. */
const SEEN = "exists (select 1 from cynco_ledger.approvals a where a.entry_id = e.id and a.documents = cynco_ledger.documents_of(e.id))";
/** How a line moves its account, in that account's own currency. */
const MOVED = `case when a.currency is null or a.currency = b.currency then l.debit - l.credit when l.debit > 0 then l.foreign_amount else -l.foreign_amount end`;

/** "maybank-2026-11#7 (2026-11-05, IBG AMIRUL HAKIM, out 3000.00)" */
export const lineLabel = (key: string, date: string, description: string, amount: bigint, decimals: number): string =>
  `${key} (${date}, ${description}, ${amount > 0n ? "in" : "out"} ${formatMoney(amount < 0n ? -amount : amount, decimals)})`;

interface Cited {
  key: string;
  kind: string;
  date: string;
  party: string | null;
  currency: string;
  amount: bigint;
  total: bigint | null;
  /** The amounts it lists that make up its total. */
  parts: bigint[];
  /** For a statement line, its words and account. */
  text: string;
  account: string | null;
}

/** An entry with all that is behind it. */
interface Booked {
  id: string;
  date: string;
  description: string;
  event: string | null;
  /** The invoice or bill it belongs to. */
  document: string | null;
  party: string | null;
  /** The tax in what it adds to its invoice or bill. */
  tax: bigint;
  lines: { account: string; type: string; debit: bigint; credit: bigint; foreign: { amount: bigint; currency: string } | null }[];
  cites: Cited[];
  pattern: string | null;
}

async function booked(db: Db, bookId: string, where: string, params: unknown[]): Promise<Booked[]> {
  // Each entry's rows are looked up by its id. Joining sums instead is planned badly before a database has statistics.
  const { rows } = await db.query(
    `select e.id::text as id, e.date::text as date, e.description, e.event,
            (select d.number from cynco_ledger.documents d where d.id = e.document_id) as document,
            (select d.party_name from cynco_ledger.documents d where d.id = e.document_id) as party, coalesce(e.owed_tax, 0)::text as tax,
            (select json_agg(json_build_object('account', l.account_id, 'debit', l.debit::text, 'credit', l.credit::text, 'foreign', l.foreign_amount::text) order by l.line_no)
             from cynco_ledger.lines l where l.entry_id = e.id)::text as lines,
            (select json_agg(json_build_object('key', v.key, 'kind', v.kind, 'date', v.date::text, 'party', v.party, 'currency', v.currency, 'amount', c.amount::text,
                                               'total', v.amount::text, 'parts', v.parts::text, 'text', v.description,
                                               'account', (select s.account_id from cynco_ledger.statements s where s.book_id = v.book_id and s.id = v.statement_id)) order by v.position)
             from cynco_ledger.citations c join cynco_ledger.evidence v on v.id = c.evidence_id where c.entry_id = e.id)::text as cites,
            (select a.pattern from cynco_ledger.approvals a where a.entry_id = e.id and a.pattern is not null order by a.position desc limit 1) as pattern
     from cynco_ledger.entries e where e.book_id = $1 and ${where}
     order by e.date, e.position`,
    [bookId, ...params],
  );
  if (rows.length === 0) return [];
  const chart = await db.query("select id, type, currency from cynco_ledger.accounts where book_id = $1", [bookId]);
  const accounts = new Map(chart.rows.map((row) => [text(row, "id"), { type: text(row, "type"), currency: textOrNull(row, "currency") }]));
  return rows.map((row) => ({
    id: text(row, "id"),
    date: text(row, "date"),
    description: text(row, "description"),
    event: textOrNull(row, "event"),
    document: textOrNull(row, "document"),
    party: textOrNull(row, "party"),
    tax: BigInt(text(row, "tax")),
    pattern: textOrNull(row, "pattern"),
    lines: list(row, "lines").map((l) => {
      const account = text(l, "account");
      const { type = "", currency = null } = accounts.get(account) ?? {};
      const foreign = textOrNull(l, "foreign");
      return { account, type, debit: BigInt(text(l, "debit")), credit: BigInt(text(l, "credit")), foreign: foreign === null || currency === null ? null : { amount: BigInt(foreign), currency } };
    }),
    cites: list(row, "cites").map((c) => {
      const total = textOrNull(c, "total");
      return {
        key: text(c, "key"), kind: text(c, "kind"), date: text(c, "date"), party: textOrNull(c, "party"), currency: text(c, "currency"),
        amount: BigInt(text(c, "amount")), total: total === null ? null : BigInt(total), parts: list(c, "parts").map((part) => BigInt(String(part))), text: text(c, "text"), account: textOrNull(c, "account"),
      };
    }),
  }));
}

interface Standing {
  /** Statements show all of it: money against an invoice or bill already in the books, or between two accounts that each have one. */
  settles: "document" | "transfer" | null;
  /** Documents say all of it, so what is left to ask is whether it went to the right place. */
  documented: boolean;
  /** What the statement lines do not show: the side that says what the money was for. */
  claimed: bigint;
  /** How much of that documents in the book's currency say. */
  shown: bigint;
  /** What another currency was taken to be worth, or null if that cannot be told. */
  foreign: { currency: string; rate: number | null } | null;
  /** What a person who approves it would be approving. Null if nothing in it would tell a later one apart. */
  subject: string | null;
  texts: string[];
}

/** What one unit of a currency was taken to be worth. */
const rateOf = (value: bigint, currency: string, amount: bigint, other: string): number => Number(value) / 10 ** decimalsOf(currency) / (Number(amount) / 10 ** decimalsOf(other));

function standing(entry: Booked, currency: string): Standing {
  const documents = entry.cites.filter((c) => c.kind !== "line");
  const lines = entry.cites.filter((c) => c.kind === "line");
  const texts = lines.map((c) => c.text);
  const seen = new Set(lines.map((c) => c.account));
  const rest = entry.lines.filter((l) => !seen.has(l.account));
  const [debits, credits] = [rest.reduce((sum, l) => sum + l.debit, 0n), rest.reduce((sum, l) => sum + l.credit, 0n)];
  const claimed = debits > credits ? debits : credits;
  const home = documents.filter((c) => c.currency === currency && c.total !== null);
  // A credit note takes off what the others say, unless it is what the entry books.
  const signed = home.reduce((sum, c) => (c.kind === "credit_note" ? sum - c.amount : sum + c.amount), 0n);
  const shown = signed < 0n ? -signed : signed;

  if (lines.length > 0 && /^(invoice|bill)\.(paid|refunded)$/.test(entry.event ?? "")) {
    return { settles: "document", documented: false, claimed, shown, foreign: null, subject: `PAYMENT ${words(entry.party ?? "")} FOR ${lineWords(texts)}`, texts };
  }
  if (lines.length > 0 && rest.length === 0) {
    const [other] = entry.lines.flatMap((l) => (l.foreign === null ? [] : [{ currency: l.foreign.currency, rate: rateOf(l.debit + l.credit, currency, l.foreign.amount, l.foreign.currency) }]));
    const subject = documents.length > 0 ? null : `TRANSFER ${[...new Set(lines.map((c) => `${c.amount > 0n ? "TO" : "FROM"} ${c.account} ${usual(c.text)}`.trim()))].sort().join(" ")}`;
    return { settles: "transfer", documented: false, claimed, shown, foreign: other ?? null, subject, texts };
  }
  const abroad = documents.filter((c) => c.currency !== currency && c.total !== null && c.amount > 0n);
  const [first] = abroad;
  const foreign = first === undefined ? null : {
    currency: first.currency,
    rate: abroad.every((c) => c.currency === first.currency) ? rateOf(claimed - shown, currency, abroad.reduce((sum, c) => sum + c.amount, 0n), first.currency) : null,
  };
  // A payslip's total is the pay. What is owed to others for it comes on top.
  const paid = entry.lines.reduce((sum, l) => (PAYROLL.has(l.account) ? sum : sum + l.credit), 0n);
  const pay = home.length > 0 && home.every((c) => c.kind === "payslip" && c.amount === c.total) && claimed <= shown * 2n && paid <= shown;
  // Sales and pay are booked one way, whoever they are to.
  const subject = [...new Set(documents.map((c) => (c.kind === "invoice" || c.kind === "payslip" ? c.kind.toUpperCase() : words(`${c.kind} ${c.party ?? c.key}`))))].sort().join(" AND ");
  return { settles: null, documented: documents.length > 0 && (foreign !== null || shown >= claimed || pay), claimed, shown, foreign, subject, texts };
}

/** Which accounts an entry moves, which way, and by what share of it. */
function shape(entry: Booked): { total: bigint; parts: Map<string, bigint> } {
  const parts = new Map<string, bigint>();
  for (const { account, debit, credit } of entry.lines) {
    const key = `${debit > 0n ? "+" : "-"}${account}`;
    parts.set(key, (parts.get(key) ?? 0n) + debit + credit);
  }
  return { parts, total: entry.lines.reduce((sum, l) => sum + l.debit, 0n) };
}

/** Whether two entries book the same way: the same accounts, the same sides, and shares within a twentieth. */
function alike(a: ReturnType<typeof shape>, b: ReturnType<typeof shape>): boolean {
  if (a.parts.size !== b.parts.size) return false;
  return [...a.parts].every(([key, amount]) => {
    const other = b.parts.get(key);
    if (other === undefined) return false;
    const gap = amount * b.total - other * a.total;
    return (gap < 0n ? -gap : gap) * 20n <= a.total * b.total;
  });
}

/** What changes in a line each time, such as a reference or a date. */
const CHANGES = /\d|^(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC|JANUARY|FEBRUARY|MARCH|APRIL|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)$/;
/** The runs of words in a line between what changes. */
function runs(description: string): string[] {
  const found: string[][] = [[]];
  for (const word of words(description).split(" ")) {
    if (CHANGES.test(word)) found.push([]);
    else found.at(-1)?.push(word);
  }
  return found.map((run) => run.join(" ")).filter(Boolean);
}
const usual = (description: string): string => runs(description).join(" ");
const lineWords = (texts: readonly string[]): string => [...new Set(texts.map(usual))].sort().join(" AND ");
/** The longest words they all have, to remember them by. */
const shared = (texts: readonly string[]): string | undefined =>
  runs(texts[0] ?? "").filter((run) => texts.every((t) => says(t, run))).sort((a, b) => b.length - a.length)[0];

/**
 * Where the books disagree with the evidence through a date, and what only a
 * person can decide. With `entryId`, only the questions about that entry.
 */
export async function checkBook(db: Db, bookId: string, options: { through?: string | undefined; entryId?: string } = {}): Promise<Check> {
  const { rows: bookRows } = await db.query(
    `select b.currency, b.evidence_required::text as required, b.closed_through::text as closed,
            greatest((select max(date) from cynco_ledger.entries where book_id = b.id), (select max(date_to) from cynco_ledger.statements where book_id = b.id),
                     (select max(date) from cynco_ledger.evidence where book_id = b.id))::text as latest
     from cynco_ledger.books b where b.id = $1`,
    [bookId],
  );
  const [book] = bookRows;
  if (!book) throw fail("not_found", "book", `There are no books "${bookId}".`);
  if (options.through !== undefined && !isDate(options.through)) throw fail("invalid", "through", "`through` must be a real date written YYYY-MM-DD.");
  const through = options.through ?? textOrNull(book, "latest") ?? "9999-12-31";
  const required = text(book, "required") === "true";
  const currency = text(book, "currency");
  const closed = textOrNull(book, "closed");
  const only = options.entryId ?? null;
  const context: Context = { db, bookId, through, required, currency, closed };

  const problems = only === null ? [...(await openLines(context)), ...(await againstStatements(context)), ...(await openDocuments(context))] : [];
  const entries = await aboutEntries(context, only);
  const asked = new Set(entries.flatMap(({ entry, alike = [] }) => (entry === undefined ? [] : [entry, ...alike])));
  const attention = [...(only === null ? [...(await aboutEvidence(context, asked)), ...(await reversed(context))] : []), ...entries];
  const { rows: counted } = only !== null ? { rows: [] } : await db.query(
    `select (select count(*) from cynco_ledger.statements where book_id = $1 and date_from <= $2::date)::text as statements,
            count(*) filter (where v.kind = 'line')::text as lines,
            count(*) filter (where v.kind = 'line' and v.explained = v.amount)::text as lines_explained,
            count(*) filter (where v.amount is not null and ${COUNTS})::text as documents,
            count(*) filter (where v.amount is not null and ${BOOKED} and ${COUNTS})::text as documents_explained,
            (select count(*) from cynco_ledger.entries e where e.book_id = $1 and e.date <= $2::date)::text as entries
     from cynco_ledger.evidence v where v.book_id = $1 and v.date <= $2::date`,
    [bookId, through],
  );
  const n = (column: string) => (counted[0] ? Number(text(counted[0], column)) : 0);
  return {
    ready: problems.length === 0 && attention.length === 0,
    through,
    problems: problems.slice(0, MAX_FINDINGS),
    attention: attention.slice(0, MAX_FINDINGS),
    counts: { statements: n("statements"), lines: n("lines"), linesExplained: n("lines_explained"), documents: n("documents"), documentsExplained: n("documents_explained"), entries: n("entries") },
  };
}

interface Context {
  db: Db;
  bookId: string;
  through: string;
  required: boolean;
  currency: string;
  closed: string | null;
}

/** Statement lines not in the books. */
async function openLines({ db, bookId, through }: Context): Promise<Finding[]> {
  const { rows } = await db.query(
    `select v.key, v.date::text as date, v.description, v.amount::text as amount, v.explained::text as explained, v.currency
     from cynco_ledger.evidence v
     where v.book_id = $1 and v.kind = 'line' and v.date <= $2::date and v.explained <> v.amount
     order by v.date, v.position limit ${MAX_FINDINGS}`,
    [bookId, through],
  );
  return rows.map((row) => {
    const decimals = decimalsOf(text(row, "currency"));
    const amount = BigInt(text(row, "amount"));
    const left = amount - BigInt(text(row, "explained"));
    const key = text(row, "key");
    return {
      code: "line_unexplained",
      message: `${lineLabel(key, text(row, "date"), text(row, "description"), amount, decimals)} is not in the books${left === amount ? "" : `: ${formatMoney(left < 0n ? -left : left, decimals)} of it is left`}.`,
      fix: `Record what it was and cite "${key}".`,
      evidence: key,
      date: text(row, "date"),
    };
  });
}

/** Whether each account that gets statements agrees with them, day by day and to the end. */
async function againstStatements({ db, bookId, through, required }: Context): Promise<Finding[]> {
  const problems: Finding[] = [];
  const { rows: statements } = await db.query(
    `select s.id, s.account_id as account, s.date_from::text as date_from, s.date_to::text as date_to, s.opening::text as opening, s.closing::text as closing,
            a.type, coalesce(a.currency, b.currency) as currency, least(s.date_to, $2::date)::text as upto,
            coalesce(v.lines, 0)::text as lines, coalesce(v.unexplained, 0)::text as unexplained
     from cynco_ledger.statements s join cynco_ledger.accounts a on a.book_id = s.book_id and a.id = s.account_id join cynco_ledger.books b on b.id = s.book_id
     left join (select statement_id, sum(amount) as lines, sum(amount - explained) as unexplained from cynco_ledger.evidence
                where book_id = $1 and kind = 'line' and date <= $2::date group by statement_id) v on v.statement_id = s.id
     where s.book_id = $1 and s.date_from <= $2::date
     order by s.account_id, s.date_from`,
    [bookId, through],
  );
  // Books brought over from elsewhere start the day before the first statement, which shows what they start with.
  const { rows: next } = await db.query(
    "select account_id as account, opening::text as opening from cynco_ledger.statements where book_id = $1 and date_from = $2::date + 1",
    [bookId, through],
  );
  const opens = new Map(next.map((row) => [text(row, "account"), BigInt(text(row, "opening"))]));
  // How each of those accounts moved, day by day, from which every balance follows.
  const { rows: moves } = await db.query(
    `select l.account_id as account, a.type, coalesce(a.currency, b.currency) as currency, e.date::text as date, sum(${MOVED})::text as moved
     from cynco_ledger.lines l join cynco_ledger.entries e on e.id = l.entry_id
     join cynco_ledger.accounts a on a.book_id = l.book_id and a.id = l.account_id join cynco_ledger.books b on b.id = l.book_id
     where l.book_id = $1 and e.date <= $2::date
       and ((a.statements and $3::boolean) or l.account_id in (select account_id from cynco_ledger.statements where book_id = $1))
     group by l.account_id, a.type, a.currency, b.currency, e.date order by l.account_id, e.date`,
    [bookId, through, required],
  );
  const { rows: uncited } = await db.query(
    // Added up together rather than joined, for the same reason.
    `with odd as materialized (
       select entry_id, account_id from (
         select l.entry_id, l.account_id, ${MOVED} as amount from cynco_ledger.lines l
         join cynco_ledger.accounts a on a.book_id = l.book_id and a.id = l.account_id join cynco_ledger.books b on b.id = l.book_id
         where l.book_id = $1 and l.account_id in (select account_id from cynco_ledger.statements where book_id = $1)
         union all
         select c.entry_id, (select s.account_id from cynco_ledger.statements s where s.book_id = v.book_id and s.id = v.statement_id), -c.amount
         from cynco_ledger.citations c join cynco_ledger.evidence v on v.id = c.evidence_id where c.book_id = $1 and v.kind = 'line'
       ) x group by entry_id, account_id having sum(amount) <> 0
     )
     select e.id::text as id, e.date::text as date, e.description, s.id as statement, s.account_id as account
     from odd join cynco_ledger.entries e on e.id = odd.entry_id
     join cynco_ledger.statements s on s.book_id = $1 and s.account_id = odd.account_id and e.date between s.date_from and least(s.date_to, $2::date)
     where ${LIVE} order by e.date, e.position limit ${MAX_FINDINGS}`,
    [bookId, through],
  );
  const accounts = new Map<string, { type: string; currency: string; moves: { date: string; moved: bigint }[]; statements: unknown[] }>();
  const of = (row: unknown) => {
    const id = text(row, "account");
    const known = accounts.get(id) ?? { type: text(row, "type"), currency: text(row, "currency"), moves: [], statements: [] };
    accounts.set(id, known);
    return known;
  };
  for (const row of moves) of(row).moves.push({ date: text(row, "date"), moved: BigInt(text(row, "moved")) });
  for (const row of statements) of(row).statements.push(row);

  for (const [account, { type, currency, moves: days, statements: kept }] of accounts) {
    const natural = type === "liability" ? -1n : 1n;
    const show = (value: bigint) => formatMoney(natural * value, decimalsOf(currency));
    let day = 0;
    let balance = 0n;
    /** The balance at the end of a day. Asked for in order, so the days are gone through once. */
    const at = (date: string): bigint => {
      for (; day < days.length && (days[day]?.date ?? "") <= date; day++) balance += days[day]?.moved ?? 0n;
      return balance;
    };
    let previous: { id: string; to: string; closing: bigint } | null = null;
    for (const row of kept) {
      const [id, from, to, upto] = [text(row, "id"), text(row, "date_from"), text(row, "date_to"), text(row, "upto")];
      const [opening, closing] = [BigInt(text(row, "opening")), BigInt(text(row, "closing"))];
      const before = at(dayBefore(from));
      const after = at(upto);
      if (previous === null) {
        if (before !== opening) {
          problems.push({
            code: "opening_differs",
            message: `The books have "${account}" at ${show(before)} on ${dayBefore(from)}, but statement "${id}" opens at ${show(opening)}.`,
            fix: `Record the balance brought forward, or what is missing before ${from}, so the books start where the statement does.`,
            evidence: id,
            date: from,
          });
        }
      } else if (previous.to !== dayBefore(from) || previous.closing !== opening) {
        problems.push({
          code: "statement_gap",
          message: previous.to !== dayBefore(from)
            ? `"${account}" has no statement from ${dayAfter(previous.to)} to ${dayBefore(from)}, between "${previous.id}" and "${id}".`
            : `Statement "${previous.id}" closes at ${show(previous.closing)}, but "${id}" opens at ${show(opening)}.`,
          fix: "Add the missing statement, or check the balances typed in.",
          date: from,
        });
      }
      // Lines still open, entries that cite none, and a difference from before are reported on their own.
      const lines = BigInt(text(row, "lines"));
      if (!uncited.some((e) => text(e, "statement") === id) && after + BigInt(text(row, "unexplained")) - before !== lines) {
        problems.push({
          code: "balance_differs",
          message: `On ${upto} the books have "${account}" at ${show(after)}, but statement "${id}" has ${show(opening + lines)}.`,
          fix: "Look for an entry on this account that was reversed on another day than its own.",
          date: upto,
        });
      }
      previous = { id, to, closing };
    }
    // An account that has money in it, or has moved, is seen to the end or not at all.
    const covered = previous?.to ?? null;
    const last = at(through);
    const moved = days.find(({ date, moved: by }) => (covered === null || date > covered) && by !== 0n);
    if ((covered === null || covered < through) && !(covered === null && opens.get(account) === last) && (moved || (required && covered !== null && last !== 0n))) {
      problems.push({
        code: "statement_missing",
        message: `"${account}" has ${covered === null ? "no statement" : `no statement after ${covered}`}${moved ? `, but the books move it on ${moved.date}` : `, and ${show(last)} in it`}.`,
        fix: covered === null ? "Add its statement. If nobody sends one for it, the money belongs in another account, such as cash." : `Add the next statement. Until it comes, check and close through ${covered}.`,
        date: covered ?? moved?.date ?? through,
      });
    }
  }

  for (const row of uncited) {
    problems.push({
      code: "uncited_movement",
      message: `Entry "${text(row, "description")}" on ${text(row, "date")} moves "${text(row, "account")}", which statement "${text(row, "statement")}" covers, but does not cite the lines that show it.`,
      fix: "Cite its lines, or reverse it if the money never moved.",
      entry: text(row, "id"),
      date: text(row, "date"),
    });
  }

  if (required) {
    const { rows } = await db.query(
      `select coalesce(sum(l.debit - l.credit), 0)::text as balance, b.currency from cynco_ledger.books b
       left join (cynco_ledger.lines l join cynco_ledger.entries e on e.id = l.entry_id and e.date <= $2::date) on l.book_id = b.id and l.account_id = 'opening_balances'
       where b.id = $1 group by b.currency`,
      [bookId, through],
    );
    // Money sent more than two weeks ago that never arrived, or that arrived and was never sent.
    const { rows: [transit] } = await db.query(
      `select sum(case when old then l.debit else 0 end)::text as sent, sum(l.debit)::text as all_sent, sum(case when old then l.credit else 0 end)::text as arrived, sum(l.credit)::text as all_arrived
       from cynco_ledger.lines l cross join lateral (select e.date <= $2::date - ${DAYS_IN_TRANSIT} as old, e.date from cynco_ledger.entries e where e.id = l.entry_id) x
       where l.book_id = $1 and l.account_id = 'money_in_transit' and x.date <= $2::date`,
      [bookId, through],
    );
    const sum = (column: string) => BigInt(textOrNull(transit, column) ?? "0");
    const [lost, unsent] = [sum("sent") - sum("all_arrived"), sum("arrived") - sum("all_sent")];
    if (lost > 0n || unsent > 0n) {
      problems.push({
        code: "still_in_transit",
        message: `${formatMoney(lost > 0n ? lost : unsent, decimalsOf(text(rows[0], "currency")))} has been in "money_in_transit" for more than ${DAYS_IN_TRANSIT} days: it ${lost > 0n ? "left one account and never arrived in another" : "arrived in one account and never left another"}.`,
        fix: "Find the line that shows its other side. If it was no transfer, reverse it and record what it was.",
        date: through,
      });
    }
    const left = BigInt(text(rows[0], "balance"));
    if (left !== 0n) {
      problems.push({
        code: "opening_not_cleared",
        message: `"opening_balances" is left with ${formatMoney(left < 0n ? -left : left, decimalsOf(text(rows[0], "currency")))}. It only carries balances over from the old books, so it ends at nothing.`,
        fix: "Find what was brought forward twice, or not at all, or an invoice or bill of these books that was put against it.",
      });
    }
  }
  return problems;
}

/** Documents not in the books. */
async function openDocuments({ db, bookId, through, currency }: Context): Promise<Finding[]> {
  const { rows } = await db.query(
    `select v.key, v.kind, v.date::text as date, v.number, v.party, v.amount::text as amount, v.explained::text as explained, v.currency
     from cynco_ledger.evidence v
     where v.book_id = $1 and v.amount is not null and v.date <= $2::date and not ${BOOKED} and ${COUNTS}
     order by v.date, v.position limit ${MAX_FINDINGS}`,
    [bookId, through],
  );
  return rows.map((row) => {
    const [key, own] = [text(row, "key"), text(row, "currency")];
    const amount = BigInt(text(row, "amount"));
    const left = amount - BigInt(text(row, "explained"));
    const show = (value: bigint) => `${formatMoney(value, decimalsOf(own))}${own === currency ? "" : ` ${own}`}`;
    const name = [text(row, "kind").replace("_", " "), textOrNull(row, "number"), textOrNull(row, "party") && `from ${textOrNull(row, "party")}`].filter(Boolean).join(" ");
    return {
      code: "document_unexplained",
      message: `"${key}", ${name}, ${text(row, "date")}, ${show(amount)}${left === amount ? "" : `: ${show(left)} of it`} is not in the books.`,
      fix: `Record it citing "${key}". If it does not belong in these books, such as a quotation, a person leaves it out with a note.`,
      evidence: key,
      date: text(row, "date"),
    };
  });
}

/** What the ledger noticed when it read the evidence, and documents that may be one and the same. `asked` are entries a person is asked about anyway. */
async function aboutEvidence({ db, bookId, through }: Context, asked: ReadonlySet<string>): Promise<Finding[]> {
  const { rows: flagged } = await db.query(
    `select v.key, v.date::text as date, v.findings::text as findings,
            (select json_agg(json_build_object('id', e.id::text, 'seen', (${SEEN})::text)) from cynco_ledger.citations c join cynco_ledger.entries e on e.id = c.entry_id where c.evidence_id = v.id and ${LIVE})::text as cited
     from cynco_ledger.evidence v
     where v.book_id = $1 and v.date <= $2::date and v.same_as is null and jsonb_array_length(v.findings) > 0 and not ${APPROVED}
     order by v.date, v.position limit ${MAX_FINDINGS}`,
    [bookId, through],
  );
  const { rows: statements } = await db.query(
    `select s.id as key, s.date_to::text as date, s.findings::text as findings from cynco_ledger.statements s
     where s.book_id = $1 and s.date_from <= $2::date and jsonb_array_length(s.findings) > 0
       and not exists (select 1 from cynco_ledger.approvals a where a.book_id = s.book_id and a.statement_id = s.id)
     order by s.date_to, s.id limit ${MAX_FINDINGS}`,
    [bookId, through],
  );
  // One with no total is seen with the entry it is cited by, if a person sees that.
  const met = (row: unknown): boolean => list(row, "cited").some((e) => text(e, "seen") === "true" || asked.has(text(e, "id")));
  const { rows: twins } = await db.query(
    `with d as materialized (
       select v.id, v.key, v.position, v.date, v.amount, v.currency, v.number, v.party, v.same_as, v.digest, v.kind, v.kind in ('invoice', 'credit_note') as ours, ${APPROVED} as approved,
              regexp_replace(upper(coalesce(v.number, '')), '[^[:alnum:]]', '', 'g') as code
       from cynco_ledger.evidence v where v.book_id = $1 and v.kind <> 'line' and v.date <= $2::date and v.amount is not null
         and cynco_ledger.stays_out(v.id, null) is distinct from true
     )
     select b.key, a.key as other, b.date::text as date, b.currency, b.amount::text as amount, (b.amount <> a.amount)::text as differs, (b.same_as is not null)::text as copy
     from d b join d a on a.amount = b.amount and a.currency = b.currency and a.ours = b.ours and a.position < b.position and a.same_as is null
     where not b.approved
       and case
         -- Taken for a copy by its number and total alone.
         when b.same_as is not null then b.same_as = a.id and a.digest is distinct from b.digest and (a.party is null or b.party is null or a.date <> b.date)
         when a.digest = b.digest then true
         when a.code = '' and b.code = '' then a.date = b.date
         else abs(a.date - b.date) <= 14 and (strpos(a.code, b.code) > 0 or strpos(b.code, a.code) > 0)
       end
     union all
     -- Sent again with another total.
     select b.key, a.key, b.date::text, b.currency, b.amount::text, 'true', 'false'
     from d b join d a on a.code = b.code and a.kind = b.kind and a.position < b.position and a.same_as is null
     where not b.approved and b.same_as is null and b.code <> '' and b.kind in ('invoice', 'bill', 'credit_note') and a.amount <> b.amount and abs(a.date - b.date) <= 14
       and coalesce(cynco_ledger.party_code(a.party) = cynco_ledger.party_code(b.party), true)
     order by 3, 1 limit ${MAX_FINDINGS}`,
    [bookId, through],
  );
  return [
    ...[...statements, ...flagged].flatMap((row) =>
      list(row, "findings").filter((f) => text(f, "code") !== "no_total" || !met(row)).map((f) => ({ code: text(f, "code"), message: text(f, "message"), fix: text(f, "fix"), evidence: text(row, "key"), date: text(row, "date") })),
    ),
    ...twins.map((row) => {
      const [key, other, copy] = [text(row, "key"), text(row, "other"), text(row, "copy") === "true"];
      return {
        code: "maybe_copy",
        message: text(row, "differs") === "true"
          ? `"${key}" has the number of "${other}" and another total, as when one is sent again with a correction.`
          : `"${key}" and "${other}" are both for ${formatMoney(BigInt(text(row, "amount")), decimalsOf(text(row, "currency")))} and may be the same document.${copy ? " It was taken for a copy, so it is not in the books." : ""}`,
        fix: copy ? `If they are two documents, a person approves "${key}", and then it can be booked.` : `If they are one, reverse what cites "${key}" and leave it out. If they are two, a person approves "${key}".`,
        evidence: key,
        date: text(row, "date"),
      };
    }),
  ];
}

/** Entries still in these books because their reversal is dated after them, and reversals of what a person had approved. */
async function reversed({ db, bookId, through, closed }: Context): Promise<Finding[]> {
  const { rows } = await db.query(
    `select r.id::text as id, e.date::text as date, e.description, r.date::text as undone, (r.date > $2::date)::text as later
     from cynco_ledger.entries r join cynco_ledger.entries e on e.id = r.reverses
     where r.book_id = $1 and e.date <= $2::date and e.event is distinct from 'exchange.revalued'
       and not exists (select 1 from cynco_ledger.approvals a where a.entry_id = r.id)
       and case when r.date > $2::date then $3::date is null or e.date > $3::date
                -- What it explained is open again and reported as such, unless it explained nothing.
                else ($3::date is null or r.date > $3::date)
                  and exists (select 1 from cynco_ledger.approvals a where a.entry_id = e.id and not a.reversed)
                  and not exists (select 1 from cynco_ledger.citations c join cynco_ledger.evidence v on v.id = c.evidence_id
                                  where c.entry_id = e.id and c.amount <> 0 and (v.kind = 'line' or ${COUNTS})) end
     order by e.date, e.position limit ${MAX_FINDINGS}`,
    [bookId, through, closed],
  );
  return rows.map((row) => ({
    entry: text(row, "id"),
    date: text(row, "date"),
    ...(text(row, "later") === "true"
      ? {
          code: "reversed_later",
          message: `"${text(row, "description")}" on ${text(row, "date")} is reversed only on ${text(row, "undone")}, so it still counts on ${through}.`,
          fix: "If it was a mistake, it should come off on its own day. If it is an accrual, a person approves it.",
        }
      : {
          code: "approval_undone",
          message: `"${text(row, "description")}" on ${text(row, "date")} was approved by a person and has been reversed on ${text(row, "undone")}.`,
          fix: "If it should be out of the books, a person approves the reversal. If not, record it again under a new id.",
        }),
  }));
}

/** An invoice or bill of the book, for telling which one a statement line names. */
interface Named {
  kind: string;
  number: string;
  party: string;
}

/** Finds invoices, bills and parties in the words of a line, however many the book has. */
function naming(all: readonly Named[]): { number(line: string, kind: string): Named | undefined; tells(line: string, kind: string, party: string): boolean; party(line: string, kind: string): Named | undefined } {
  const numbers = new Map<string, Named>();
  /** For each word of a name, whose it is. */
  const owners = new Map<string, Map<string, Named>>();
  for (const named of all) {
    const code = compact(named.number);
    if (code.length >= 4) numbers.set(`${named.kind} ${code}`, named);
    for (const word of telling(named.party)) {
      const key = `${named.kind} ${word}`;
      const known = owners.get(key) ?? new Map<string, Named>();
      owners.set(key, known.set(words(named.party), named));
    }
  }
  const spans = (line: string): string[] => {
    const all = words(line).split(" ");
    return all.flatMap((_, i) => [1, 2, 3, 4, 5].flatMap((n) => (i + n <= all.length ? [all.slice(i, i + n).join(" ")] : [])));
  };
  const alone = (key: string): Named | undefined => {
    const [only, other] = owners.get(key)?.values() ?? [];
    return other === undefined ? only : undefined;
  };
  return {
    number: (line, kind) => spans(line).map((span) => numbers.get(`${kind} ${compact(span)}`)).find((n) => n !== undefined),
    // A word two parties share, such as "ARKED" of Arked Media and Arked Print, tells of neither.
    tells: (line, kind, party) => telling(party).some((word) => says(line, word) && (owners.get(`${kind} ${word}`)?.size ?? 0) <= 1) || says(line, words(party)),
    party: (line, kind) => spans(line).map((span) => alone(`${kind} ${span}`)).find((n) => n !== undefined),
  };
}

/** Whether an amount is one of `parts` or some of them together. */
function madeOf(amount: bigint, parts: readonly bigint[]): boolean {
  let sums = new Set([0n]);
  for (const part of parts) {
    sums = new Set([...sums, ...[...sums].map((sum) => sum + part)]);
    if (sums.has(amount)) return true;
    // More than this is no longer worth working out: a person looks.
    if (sums.size > 10_000) return false;
  }
  return false;
}

/** What a person has not seen yet among the entries. */
async function aboutEntries({ db, bookId, through, required, currency, closed }: Context, only: string | null): Promise<Finding[]> {
  const entries = await booked(
    db,
    bookId,
    `e.date <= $2::date and ($3::date is null or e.date > $3::date) and ${LIVE} and ($4::uuid is null or e.id = $4::uuid)
     and ($5::boolean or exists (select 1 from cynco_ledger.citations c where c.entry_id = e.id))
     and not ${SEEN}`,
    [through, closed, only, required],
  );
  if (entries.length === 0) return [];
  // A rule lasts as long as the entry it was made on.
  const approved = !required ? [] : (await booked(
    db, bookId, `e.id in (select a.entry_id from cynco_ledger.approvals a where a.book_id = $1 and a.pattern is not null) and ${LIVE} and ${SEEN}`, [],
  )).map((entry) => ({ entry, shape: shape(entry), ...standing(entry, currency) }));
  const rules = new Map<string, typeof approved>();
  for (const rule of approved) rules.set(rule.entry.pattern ?? "", [...(rules.get(rule.entry.pattern ?? "") ?? []), rule]);
  /** Whether a person has approved another that is booked like it. */
  const known = (subject: string | null, own: ReturnType<typeof shape>): boolean =>
    subject !== null && (rules.get(subject) ?? []).some((r) => alike(r.shape, own) && own.total <= r.shape.total * FAR_LARGER);
  const near = (foreign: Standing["foreign"]): boolean =>
    approved.some((r) => r.foreign !== null && r.foreign.currency === foreign?.currency && r.foreign.rate !== null && foreign.rate !== null && Math.abs(r.foreign.rate / foreign.rate - 1) <= 0.1);

  // Only what some entry needs is looked up, as each entry is checked as it is written.
  let lookup: ReturnType<typeof naming> | undefined;
  const names = async () =>
    (lookup ??= naming((await db.query("select kind, number, party_name as party from cynco_ledger.documents where book_id = $1 order by position desc limit 50000", [bookId])).rows
      .map((row) => ({ kind: text(row, "kind"), number: text(row, "number"), party: text(row, "party") }))));
  let unpaid: { number: string; party: string; left: bigint }[] | undefined;
  const open = async () =>
    (unpaid ??= (await db.query(
      `select d.number, d.party_name as party, sum(e.owed)::text as left from cynco_ledger.documents d join cynco_ledger.entries e on e.document_id = d.id
       where d.book_id = $1 and d.currency = $2 and e.date <= $3::date group by d.id having sum(e.owed) > 0`, [bookId, currency, through],
    )).rows.map((row) => ({ number: text(row, "number"), party: text(row, "party"), left: BigInt(text(row, "left")) })));
  const { rows: [own] } = await db.query("select name from cynco_ledger.books where id = $1", [bookId]);
  const ours = text(own, "name");

  const decimals = decimalsOf(currency);
  const show = (value: bigint) => formatMoney(value, decimals);
  const attention: Finding[] = [];
  /** The same question asked by many entries, such as each week's card sales, is one question. */
  const asked = new Map<string, { finding: Finding; shape: ReturnType<typeof shape>; total: bigint; texts: string[] }[]>();
  const ask = (entry: Booked, code: string, message: string, fix: string, group: { key: string; texts: string[] } | null = null) => {
    const own = shape(entry);
    const key = `${code} ${group?.key}`;
    const same = group && asked.get(key)?.find((a) => alike(a.shape, own));
    if (same) {
      (same.finding.alike ??= []).push(entry.id);
      same.total += own.total;
      same.texts.push(...group.texts);
      return;
    }
    const finding: Finding = { code, message, fix, entry: entry.id, date: entry.date };
    attention.push(finding);
    if (group) asked.set(key, [...(asked.get(key) ?? []), { finding, shape: own, total: own.total, texts: [...group.texts] }]);
  };

  for (const entry of entries) {
    const { date, description } = entry;
    const documents = entry.cites.filter((c) => c.kind !== "line");
    for (const other of documents) {
      // Without a total, such as last month's trial balance, there is nothing to count twice.
      if (other.total === null || other.date.slice(0, 7) === date.slice(0, 7)) continue;
      ask(entry, "other_month", `"${description}" on ${date} books "${other.key}", which is dated ${other.date}, in another month. If that month's books already have it, it is counted twice.`,
        "Date it in the document's month, or approve it if it belongs here, such as a late bill.");
    }
    if (!required) continue;
    const own = shape(entry);
    const { settles, documented, claimed, shown, foreign, subject, texts } = standing(entry, currency);
    // Whoever wrote the entry wrote its description, so say what it really does.
    const side = (name: "debit" | "credit") => entry.lines.filter((l) => l[name] > 0n).map((l) => `${l.account} ${show(l[name])}`).join(", ");
    const does = `debits ${side("debit")} and credits ${side("credit")}`;
    if (entry.cites.length === 0) {
      // Nothing but its writer says what it is, so what is remembered of it is held to the amount too.
      if (approved.some((r) => r.entry.cites.length === 0 && says(description, r.entry.pattern ?? "") && alike(r.shape, own) && own.total * 20n <= r.shape.total * 21n)) continue;
      ask(entry, "no_evidence", `"${description}" on ${date} ${does}, and cites no evidence at all.`, "Cite the document or statement line it comes from, or have a person approve it. For one that comes back each month for the same amount: --remember \"WORDS OF ITS DESCRIPTION\".");
      continue;
    }
    const unsaid = `The statement (${texts.join("; ")}) shows that money moved, not what for.`;
    if (entry.party !== null) {
      const { party } = entry;
      const other = documents.find((c) => c.party !== null && !samePartyAs(c.party, party) && !(c.kind === "invoice" && samePartyAs(c.party, ours)));
      const amount = settles === null ? null : documents.find((c) => c.total !== null && c.kind !== "line" && c.total !== c.amount);
      if (other || amount) {
        ask(entry, "names_another", other ? `"${description}" on ${date} is with ${party}, but cites "${other.key}" of ${other.party}.` : `"${description}" on ${date} cites "${amount?.key}", which is for another amount.`,
          "Reverse it and record it against the right one, or a person approves it if this is right.");
        continue;
      }
    }
    if (settles === "document") {
      const { party, document } = entry;
      if (party === null || document === null) continue;
      const kind = entry.event?.split(".")[0] ?? "";
      const line = texts.join(" ");
      // Money at another rate, or less a fee, differs from what was owed by a little.
      const apart = entry.lines.reduce((sum, l) => (l.type === "income" || l.type === "expense" ? sum + l.debit + l.credit : sum), 0n);
      if (apart * 10n > own.total && !known(subject, own)) {
        ask(entry, "far_from_owed", `"${description}" on ${date} ${does}. More than a tenth of it is a gain, a loss or a cost, not the ${kind} of ${party}.`, "Check the rate, the amount and the line. If they are right, a person approves it.");
        continue;
      }
      const code = compact(document);
      if (code.length >= 4 && compact(line).includes(code)) continue;
      // As an entry is written, a plain name is enough. `check` also looks whether another party shares it.
      if (only !== null && samePartyAs(party, line)) continue;
      const book = await names();
      const number = book.number(line, kind);
      if (number === undefined && (book.tells(line, kind, party) || (rules.get(subject ?? "")?.length ?? 0) > 0)) continue;
      const another = number ? `"${number.number}" of ${number.party}` : book.party(line, kind)?.party;
      ask(entry, another ? "names_another" : "names_nobody", `"${description}" on ${date} is for ${kind} "${document}" of ${party}, but its line says "${texts.join("; ")}", which names ${another ?? "neither"}.`,
        `If it is another's money, reverse it and record what it was. If it is right, a person approves it${number ? "" : `, and lines like it are not asked about again for ${party}`}.`);
      continue;
    }
    if (settles === "transfer") {
      if (known(subject, own) && (foreign === null || near(foreign))) continue;
      const rate = foreign?.rate ? ` That takes ${foreign.currency} at ${foreign.rate.toPrecision(4)} ${currency} each.` : "";
      ask(entry, "first_time", `"${description}" on ${date} ${does}, as one movement of money between your own accounts, for the lines ${[...new Set(texts)].map((t) => `"${t}"`).join(" and ")}.${rate}`,
        "If the lines are two ends of one transfer, a person approves it, and later ones like it are not asked about. If not, reverse it and record what each was.", subject === null ? null : { key: subject, texts: [] });
      continue;
    }
    if (!documented) {
      if (texts.length > 0 && approved.some((r) => !r.documented && r.settles === null && r.entry.cites.length > 0 && texts.every((t) => says(t, r.entry.pattern ?? "")) && alike(r.shape, own) && own.total <= r.shape.total * FAR_LARGER)) continue;
      const [first = ""] = texts;
      const common = usual(first);
      const parked = entry.lines.some((l) => l.account === "suspense");
      const group = documents.length === 0 && !parked && common !== "" && texts.every((t) => usual(t) === common) ? { key: common, texts } : null;
      const silent = documents.filter((c) => c.total === null).map((c) => `"${c.key}"`);
      ask(
        entry,
        "no_document",
        `"${description}" on ${date} ${does}, with ${shown === 0n ? "no document that says so" : `documents (${documents.map((c) => `"${c.key}"`).join(", ")}) for only ${show(shown)} of ${show(claimed)}`}.${silent.length ? ` It cites ${silent.join(", ")}, added with no total.` : ""}${texts.length ? ` ${unsaid}` : ""}`,
        parked ? "Ask what it was, then reverse it and record it as that. A person can approve leaving it unexplained for now." : "Cite the bill, receipt or payslip behind it. With none, a person approves it.",
        group,
      );
      continue;
    }
    if (foreign && !near(foreign)) {
      const rate = foreign.rate === null ? "more than one other currency" : `${foreign.currency} at ${foreign.rate.toPrecision(4)} ${currency} each`;
      ask(entry, "exchange_rate", `"${description}" on ${date} ${does}. That takes ${rate}.`, "Check the rate for that day. Once a person approves it, rates near it need no approval.", { key: `${foreign.currency} ${foreign.rate?.toPrecision(2)} ${subject}`, texts: [] });
      continue;
    }
    const listed = documents.flatMap((c) => c.parts);
    if (entry.tax !== 0n && listed.length > 0 && !madeOf(entry.tax < 0n ? -entry.tax : entry.tax, listed)) {
      ask(entry, "tax_not_listed", `"${description}" on ${date} ${does}, but ${documents.map((c) => `"${c.key}"`).join(", ")} does not list that tax.`, "Take the tax off the document, not from a rate. If the document only prints a total with tax in it, a person approves it.", { key: subject ?? "", texts: [] });
      continue;
    }
    if (entry.event === null) {
      // A bill, and later the receipt for paying it, would count the cost twice.
      const receipt = documents.find((c) => c.party !== null && c.currency === currency);
      const due = receipt && (await open()).find((d) => samePartyAs(d.party, receipt.party ?? "") && (d.left === shown || documents.some((c) => c.total === d.left)));
      if (due) {
        ask(entry, "may_pay", `"${description}" on ${date} ${does}, for "${receipt.key}". "${due.number}" of ${due.party} is still unpaid and for the same amount, so this may be its payment.`, `If it is, reverse it and record a payment of "${due.number}". If they are two, a person approves it.`);
        continue;
      }
    }
    if (known(subject, own)) continue;
    ask(entry, "first_time", `"${description}" on ${date} ${does}, for ${documents.map((c) => `"${c.key}"`).join(", ")}.`,
      "Nothing like it has been booked this way before. If it is right, a person approves it, and later ones like it are not asked about. If not, reverse it and record it again.", { key: subject ?? "", texts: [] });
  }
  for (const { finding, total, texts } of [...asked.values()].flat()) {
    const remember = shared(texts);
    if (finding.alike) finding.message += ` ${finding.alike.length} more like it, ${show(total)} in all.`;
    if (remember !== undefined) {
      finding.fix = `Cite the bill, receipt or payslip behind it. With none, a person approves it. To settle all like it, and next month's: --remember "${remember}".`;
    }
  }
  return attention;
}

/** An entry's whole id, from that or the start of it. */
async function entryId(db: Db, bookId: string, given: string): Promise<string> {
  const start = given.toLowerCase();
  const fill = (digit: string) => `${start}${"00000000-0000-0000-0000-000000000000".slice(start.length).replaceAll("0", digit)}`;
  const { rows } = /^[0-9a-f-]{8,36}$/.test(start) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(fill("0"))
    ? await db.query("select id::text as id from cynco_ledger.entries where book_id = $1 and id between $2::uuid and $3::uuid limit 2", [bookId, fill("0"), fill("f")])
    : { rows: [] };
  if (rows.length === 2) throw fail("invalid", "entry", `More than one entry starts with "${given}". Give more of its id.`);
  if (rows.length === 0) throw fail("not_found", "entry", `This book has no entry "${given}".`);
  return text(rows[0], "id");
}

/** Records a person's word on an entry or a piece of evidence. */
export async function approve(db: Db, bookId: string, input: Approval): Promise<void> {
  const problems: Problem[] = [];
  if ((input.entry === undefined) === (input.evidence === undefined)) problems.push(problem("entry", "required", "Approve one `entry` or one piece of `evidence`."));
  if (typeof input.by !== "string" || !input.by.trim()) problems.push(problem("by", "required", "`by` must say who approves it."));
  if (typeof input.note !== "string" || !input.note.trim()) problems.push(problem("note", "required", "`note` must say why it is right."));
  if (input.remember !== undefined && (typeof input.remember !== "string" || !words(input.remember))) problems.push(problem("remember", "invalid_text", "`remember` must be words from the lines' descriptions."));
  if (input.remember !== undefined && input.entry === undefined) problems.push(problem("remember", "entry_only", "Only an approved entry can be remembered."));
  if (input.leaveOut !== undefined && (typeof input.leaveOut !== "boolean" || input.evidence === undefined)) problems.push(problem("leaveOut", "evidence_only", "Only a document can be left out of the books."));
  if (problems.length > 0) throw new LedgerError("invalid", problems);

  if (input.evidence !== undefined) {
    const { rows } = await db.query(
      `insert into cynco_ledger.approvals (book_id, evidence_id, statement_id, approved_by, note, leave_out)
       select $1, x.evidence, x.statement, $3, $4, $5 from (
         select id as evidence, null as statement from cynco_ledger.evidence where book_id = $1 and key = $2 and (kind <> 'line' or not $5)
         union all select null, id from cynco_ledger.statements where book_id = $1 and id = $2 and not $5
       ) x returning 1`,
      [bookId, input.evidence, input.by.trim(), input.note.trim(), input.leaveOut === true],
    );
    if (rows.length === 0) throw fail("not_found", "evidence", `This book has no ${input.leaveOut ? "document" : "evidence"} "${input.evidence}".`);
    return;
  }
  const id = await entryId(db, bookId, input.entry ?? "");
  const [found] = await booked(db, bookId, "e.id = $2::uuid", [id]);
  if (!found) throw fail("not_found", "entry", `This book has no entry "${input.entry}".`);
  const { rows } = await db.query("select currency from cynco_ledger.books where id = $1", [bookId]);
  const { settles, documented, subject, texts } = standing(found, text(rows[0], "currency"));
  let pattern = settles !== null || documented ? subject : null;
  if (input.remember !== undefined && settles === null && !documented) {
    pattern = words(input.remember);
    const against = found.cites.length === 0 ? [found.description] : texts;
    if (against.length === 0) throw fail("invalid", "remember", "This entry cites no statement line, so there is no description to remember.");
    const misses = against.filter((t) => !says(t, pattern ?? ""));
    if (misses.length > 0) throw fail("invalid", "remember", `"${input.remember}" is not in ${misses.map((t) => `"${t}"`).join(", ")}. Use words every line it cites shares.`);
  }
  await db.query("insert into cynco_ledger.approvals (book_id, entry_id, approved_by, note, pattern) values ($1, $2::uuid, $3, $4, $5)", [bookId, id, input.by.trim(), input.note.trim(), pattern]);
}

/** Stops an approved entry from speaking for later ones. What it approved stays approved. */
export async function forget(db: Db, bookId: string, entry: string): Promise<void> {
  const id = await entryId(db, bookId, entry);
  const { rows } = await db.query("update cynco_ledger.approvals set pattern = null where book_id = $1 and entry_id = $2::uuid and pattern is not null returning 1", [bookId, id]);
  if (rows.length === 0) throw fail("not_found", "entry", `Nothing is remembered from entry "${entry}".`);
}
