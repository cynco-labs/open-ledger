/** Invoices and bills: who owes what, worked out from the entries themselves. */
import { isDate } from "./dates.ts";
import { text, textOrNull, type Db } from "./db.ts";
import { headerProblems, lineProblems, lineSet, problem, type Chart, type Draft } from "./entry.ts";
import { closest, fail, LedgerError, undone, type Problem } from "./errors.ts";
import type { Cite } from "./evidence.ts";
import type { Books, Entry, Recorded, StoredEntry } from "./ledger.ts";
import { convert, parseRate, RATE_EXAMPLE, type Rate } from "./exchange.ts";
import { decimalsOf, formatMoney, parseMoney } from "./money.ts";
import { credit, debit, type AccountType, type Line } from "./recipe.ts";
import { balancing, carry, movement, NOTHING, outstanding, type Standing } from "./settlement.ts";
import { FILLED, ROLES, type DocumentKind } from "./trade.ts";

export interface Party {
  /** Your own id for them. */
  id: string;
  name: string;
}

/**
 * When the tax falls due: once the document is issued, or as it is paid. It
 * depends on the country and the scheme, so the ledger asks and never guesses.
 */
export type TaxDue = "on_invoice" | "on_payment";

export interface InvoiceLine {
  /** Before tax, after any discount. */
  net: string;
  tax?: string;
  /** What it was for. Defaults to `sales`. */
  account?: string;
}

export interface BillLine {
  /** Before tax, after any discount. */
  net: string;
  tax?: string;
  /** Whether you may claim this tax back. If not, it is part of the cost. Required with `tax`. */
  claimTax?: boolean;
  /** What it was for, such as `rent`. */
  account: string;
}

interface NewDocument<L> {
  /** Its number. Creating it twice is safe. */
  id: string;
  date: string;
  /** The day payment is due. */
  due: string;
  lines: readonly L[];
  /** Required when there is tax to pay or claim. */
  taxDue?: TaxDue;
  /** Defaults to the book's own. Every amount on the lines is in it. */
  currency?: string;
  /**
   * What one unit of `currency` is worth in the book's currency on `date`,
   * such as "4.4512". Required for another currency.
   */
  rate?: string;
  /** The document itself, as added to `book.evidence`. */
  evidence?: readonly Cite[];
}

export type NewInvoice = NewDocument<InvoiceLine> & { customer: Party };
export type NewBill = NewDocument<BillLine> & { supplier: Party };

export interface Payment {
  /** Your own id for it, such as the bank transfer's. */
  id: string;
  date: string;
  /** In the currency of the invoice or bill. */
  amount: string;
  /** Where the money moved. Defaults to `bank`. */
  account?: string;
  /**
   * What a bank or payment provider kept on the way, in the book's currency.
   * `amount` is still all that was settled: a customer who owed 1000.00 and
   * sent it, of which 990.00 arrived, paid 1000.00 with a fee of 10.00.
   */
  fee?: string;
  /** What the fee is a cost of. Defaults to `bank_charges`. */
  feeAccount?: string;
  /** For another currency: what one unit of it was worth that day. */
  rate?: string;
  /**
   * Instead of `rate`: what `amount` came to in the book's currency, such as
   * the ringgit your bank credited for a payment in dollars.
   */
  bookAmount?: string;
  /** The statement line that shows the money move. */
  evidence?: readonly Cite[];
}

export interface CreditNote<L> {
  id: string;
  date: string;
  lines: readonly L[];
  /** The credit note itself, as added to `book.evidence`. */
  evidence?: readonly Cite[];
}

export type DocumentStatus =
  | "open"
  | "paid"
  /** Credit notes cancelled all of it. */
  | "credited"
  /** More was paid than is owed, so some should go back. */
  | "overpaid"
  | "written_off"
  | "void";

interface Figures {
  id: string;
  date: string;
  due: string;
  /** Its own currency. Its figures are in it unless they say otherwise. */
  currency: string;
  /** The rate it was issued at. Null in the book's own currency. */
  rate: string | null;
  status: DocumentStatus;
  total: string;
  credited: string;
  paid: string;
  writtenOff: string;
  outstanding: string;
  /** What the books carry `outstanding` at, in the book's currency. */
  carriedAt: string;
  /** Tax that will only fall due once this is paid, in the book's currency. */
  taxNotDue: string;
}

export type Invoice = Figures & { customer: Party };
export type Bill = Figures & { supplier: Party };

/** Amounts owed, in the book's currency, by how many days late they are. */
export interface Buckets {
  notDue: string;
  days1to30: string;
  days31to60: string;
  days61to90: string;
  over90: string;
  total: string;
}

export interface Aging<P> {
  asOf: string;
  currency: string;
  rows: (P & Buckets)[];
  /** `totals.total` always equals the balance sheet's figure for the day. */
  totals: Buckets;
}

export interface DocumentQuery {
  status?: "open";
  /** Your id for the customer or supplier. */
  party?: string;
  /** Only those due before this day. With `status: "open"`, those overdue. */
  dueBefore?: string;
  /** 1 to 200. Defaults to 50. */
  limit?: number;
  cursor?: string;
}

/** What invoices and bills need from the book they are in. */
export interface Desk {
  readonly bookId: string;
  readonly db: Db;
  load(): Promise<Books>;
  stored(key: string): Promise<StoredEntry | null>;
  history(document: string): Promise<Entry[]>;
  /** Null when someone else changed the document first. */
  write(draft: Draft, books: Books, document: DocumentWrite): Promise<Recorded | null>;
  /** Something recorded again, which gains whatever evidence it did not cite yet. */
  again(recorded: Recorded, evidence: readonly Cite[] | undefined): Promise<Recorded>;
  reverse(entryId: string, options: { reason: string; date?: string }): Promise<Recorded>;
}

export type DocumentWrite =
  | { create: { kind: DocumentKind; number: string; party: Party; due: string; taxDue: TaxDue | null; currency: string; rate: string | null } }
  | { id: string; changes: string };

export interface StoredDocument {
  uuid: string;
  position: string;
  changes: string;
  number: string;
  party: Party;
  date: string;
  due: string;
  taxDue: string | null;
  currency: string;
  rate: string | null;
  standing: Standing;
  taxNotDue: bigint;
  total: bigint;
  void: boolean;
  firstEntry: string;
  /** The latest entry that has not been reversed. */
  lastEntry: string | null;
}

/**
 * A document and its sums: what is owed in its own currency, from the entries,
 * and what the books carry, from their lines.
 */
const SELECT = `
  select d.id::text as uuid, d.position::text as position, d.changes::text as changes, d.number, d.party_id, d.party_name,
         d.date::text as date, d.due::text as due, d.tax_due, d.currency, d.rate::text as rate, s.*, b.*
  from cynco_ledger.documents d cross join lateral (
    select coalesce(sum(owed) filter (where action = 'created'), 0)::text as total,
           coalesce(sum(owed) filter (where active and action in ('created', 'credited')), 0)::text as billed,
           coalesce(sum(owed_tax) filter (where active and action in ('created', 'credited')), 0)::text as billed_tax,
           coalesce(-sum(owed) filter (where active and action in ('paid', 'refunded')), 0)::text as paid,
           coalesce(-sum(owed) filter (where active and action = 'written_off'), 0)::text as written_off,
           coalesce(bool_or(active and action = 'tax_due'), false)::text as brought_forward,
           (array_agg(id order by position) filter (where action = 'created'))[1]::text as first_entry,
           (array_agg(id order by position desc) filter (where active))[1]::text as last_entry
    from (
      select e.id, e.position, e.owed, e.owed_tax, split_part(e.event, '.', 2) as action,
             e.reverses is null and not exists (select 1 from cynco_ledger.entries r where r.reverses = e.id) as active
      from cynco_ledger.entries e where e.document_id = d.id
    ) x
  ) s cross join lateral (
    select coalesce(sum(mine) filter (where account_id in ('receivable', 'payable')), 0)::text as carried,
           coalesce(-sum(mine) filter (where account_id in ('sales_tax', 'purchase_tax')), 0)::text as tax_now,
           coalesce(-sum(mine) filter (where account_id in ('sales_tax_not_due', 'purchase_tax_not_due')), 0)::text as tax_later
    from (
      -- Positive on the side that grows the document.
      select l.account_id, case d.kind when 'invoice' then l.debit - l.credit else l.credit - l.debit end as mine
      from cynco_ledger.entries e join cynco_ledger.lines l on l.entry_id = e.id where e.document_id = d.id
    ) y
  ) b`;

function readDocument(row: unknown): StoredDocument {
  const sum = (column: string) => BigInt(text(row, column));
  const taxDue = textOrNull(row, "tax_due");
  const last = textOrNull(row, "last_entry");
  return {
    uuid: text(row, "uuid"),
    position: text(row, "position"),
    changes: text(row, "changes"),
    number: text(row, "number"),
    party: { id: text(row, "party_id"), name: text(row, "party_name") },
    date: text(row, "date"),
    due: text(row, "due"),
    taxDue,
    total: sum("total"),
    taxNotDue: sum("tax_later"),
    void: last === null,
    firstEntry: text(row, "first_entry"),
    lastEntry: last,
    currency: text(row, "currency"),
    rate: textOrNull(row, "rate"),
    standing: {
      billed: sum("billed"),
      billedTax: sum("billed_tax"),
      carried: sum("carried"),
      tax: sum("tax_now") + sum("tax_later"),
      paid: sum("paid"),
      writtenOff: sum("written_off"),
      taxOnPayment: taxDue === "on_payment" && text(row, "brought_forward") === "false",
    },
  };
}

export async function documentById(db: Db, uuid: string): Promise<StoredDocument> {
  const { rows } = await db.query(`${SELECT} where d.id = $1::uuid`, [uuid]);
  return readDocument(rows[0]);
}

function statusOf(document: StoredDocument): DocumentStatus {
  if (document.void) return "void";
  const left = outstanding(document.standing);
  if (left !== 0n) return left > 0n ? "open" : "overpaid";
  if (document.standing.writtenOff > 0n) return "written_off";
  return document.standing.paid > 0n ? "paid" : "credited";
}

/** Runs `attempt` until nobody else has changed the document under it. */
export async function untilSettled(attempt: () => Promise<Recorded | null>): Promise<Recorded> {
  for (let tries = 0; tries < 100; tries++) {
    const done = await attempt();
    if (done) return done;
  }
  throw new Error("This invoice or bill kept changing while the ledger wrote to it. Try again.");
}

/** Which accounts a line may name. A wrong one is almost always a slip. */
const LINE_TYPES: Readonly<Record<DocumentKind, readonly AccountType[]>> = {
  invoice: ["income", "liability", "equity"],
  bill: ["expense", "asset", "liability", "equity"],
};

interface ReadLines {
  /** The other side of the entry: what was sold or bought. */
  counter: Line[];
  /** In the document's currency. */
  total: bigint;
  tax: bigint;
  /** The same tax in the book's currency. */
  taxValue: bigint;
}

/** A document's currency, and its amounts in the book's. */
interface Money {
  currency: string;
  decimals: number;
  /** Null when it is the book's own currency. */
  rate: Rate | null;
  inBook(amount: bigint): bigint;
}

function moneyOf(currency: string, rate: Rate | null, books: Chart): Money {
  const decimals = decimalsOf(currency);
  return { currency, decimals, rate, inBook: (amount) => (rate ? convert(amount, rate, decimals, books.decimals) : amount) };
}

abstract class Documents<P, L extends InvoiceLine | BillLine> {
  readonly #desk: Desk;
  readonly #kind: DocumentKind;
  readonly #label: (party: Party) => P;

  constructor(desk: Desk, kind: DocumentKind, label: (party: Party) => P) {
    this.#desk = desk;
    this.#kind = kind;
    this.#label = label;
  }

  /** Records money paid against it, in full or in part. */
  pay(id: string, payment: Payment): Promise<Recorded> {
    return this.#money("paid", id, payment);
  }

  /** Records money that went back: a refund, or a payment that bounced. */
  refund(id: string, payment: Payment): Promise<Recorded> {
    return this.#money("refunded", id, payment);
  }

  /** Takes something off what is owed, for a return or a mistake in price. It uses the document's own rate. */
  credit(id: string, note: CreditNote<L>): Promise<Recorded> {
    return this.act("credited", id, note, `Credit note ${note.id} for ${this.#kind} ${id}`, ({ books, document, problems }) => {
      const money = moneyOf(document.currency, parseRate(document.rate), books);
      const read = this.#lines(note.lines, money, books, problems);
      const counter = read.counter.map((line) => ({ ...line, debit: line.credit, credit: line.debit }));
      return {
        counter,
        owed: { amount: -read.total, tax: -read.tax },
        apply: (at, refuse) => {
          const show = (value: bigint) => formatMoney(value, money.decimals);
          if (read.total > at.billed || read.tax > at.billedTax || at.billedTax - read.tax > at.billed - read.total) {
            return refuse("lines", "too_much", `This credits ${show(read.total)} with ${show(read.tax)} tax, but only ${show(at.billed)} with ${show(at.billedTax)} tax is left to credit.`);
          }
          // The last of the tax takes all that is left of it, so rounding leaves nothing behind.
          const tax = read.tax === at.billedTax || read.taxValue > at.tax ? at.tax : read.taxValue;
          const goods = counter.reduce((sum, line) => sum + line.debit + line.credit, 0n);
          return { after: { ...at, billed: at.billed - read.total, billedTax: at.billedTax - read.tax, tax: at.tax - tax }, value: -(goods + tax) };
        },
      };
    });
  }

  /**
   * Makes tax that was waiting for payment due now. Some countries set a
   * limit on the wait, such as twelve months for Malaysian service tax.
   */
  makeTaxDue(id: string, options: { id: string; date: string; evidence?: readonly Cite[] }): Promise<Recorded> {
    return this.act("tax_due", id, options, `Tax due on ${this.#kind} ${id}`, ({ document }) => ({
      owed: { amount: 0n, tax: 0n },
      apply: (at, refuse) =>
        document.taxNotDue === 0n ? refuse("id", "nothing_waiting", "No tax is waiting for payment here.") : { after: { ...at, taxOnPayment: false }, value: 0n },
    }));
  }

  /** Cancels one that should never have existed. It must have no payments or credit notes. */
  async void(id: string, options: { reason: string; date?: string }): Promise<Recorded> {
    return this.#desk.reverse((await this.#find(id)).firstEntry, options);
  }

  /** Where it stands, with every entry behind it. Null if there is none. */
  async get(id: string): Promise<(Figures & P & { history: Entry[] }) | null> {
    const { decimals } = await this.#desk.load();
    const document = await this.#look(id);
    if (!document) return null;
    return { ...this.#show(document, decimals), history: await this.#desk.history(document.uuid) };
  }

  /** In order of the day they are due, a page at a time. */
  async list(query: DocumentQuery = {}): Promise<{ items: (Figures & P)[]; nextCursor: string | null }> {
    const { status, party, dueBefore, limit = 50, cursor } = query;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw fail("invalid", "limit", "`limit` must be a whole number from 1 to 200.");
    if (dueBefore !== undefined && !isDate(dueBefore)) throw fail("invalid", "dueBefore", "`dueBefore` must be a real date written YYYY-MM-DD.");
    const [afterDue, afterPosition] = cursor?.split("_") ?? [];
    if (cursor !== undefined && !(isDate(afterDue) && /^\d{1,18}$/.test(afterPosition ?? ""))) {
      throw fail("invalid", "cursor", "`cursor` must be the `nextCursor` of the page before.");
    }
    const { decimals } = await this.#desk.load();
    const { rows } = await this.#desk.db.query(
      `${SELECT}
       where d.book_id = $1 and d.kind = $2
         and ($3::text is null or d.party_id = $3)
         and ($4::date is null or d.due < $4::date)
         and ($5::date is null or (d.due, d.position) > ($5::date, $6::bigint))
         ${status === "open" ? "and s.billed::bigint > s.paid::bigint + s.written_off::bigint" : ""}
       order by d.due, d.position limit $7::int`,
      [this.#desk.bookId, this.#kind, party ?? null, dueBefore ?? null, afterDue ?? null, afterPosition ?? null, limit + 1],
    );
    const page = rows.slice(0, limit).map(readDocument);
    const last = page.at(-1);
    return {
      items: page.map((d) => this.#show(d, decimals)),
      nextCursor: rows.length > limit && last ? `${last.due}_${last.position}` : null,
    };
  }

  /** Who owes what at the end of a day, by how late it is. */
  async aging({ asOf }: { asOf: string }): Promise<Aging<P>> {
    if (!isDate(asOf)) throw fail("invalid", "asOf", "`asOf` must be a real date written YYYY-MM-DD.");
    const { decimals, currency } = await this.#desk.load();
    const { rows } = await this.#desk.db.query(
      `select party_id, (array_agg(party_name order by position desc))[1] as party_name,
              coalesce(sum(owed) filter (where owed < 0 or late <= 0), 0)::text as "notDue",
              coalesce(sum(owed) filter (where owed > 0 and late between 1 and 30), 0)::text as "days1to30",
              coalesce(sum(owed) filter (where owed > 0 and late between 31 and 60), 0)::text as "days31to60",
              coalesce(sum(owed) filter (where owed > 0 and late between 61 and 90), 0)::text as "days61to90",
              coalesce(sum(owed) filter (where owed > 0 and late > 90), 0)::text as "over90"
       from (
         select d.party_id, d.party_name, d.position, $3::date - d.due as late,
                sum(case d.kind when 'invoice' then l.debit - l.credit else l.credit - l.debit end) as owed
         from cynco_ledger.lines l
         join cynco_ledger.entries e on e.id = l.entry_id
         join cynco_ledger.documents d on d.id = e.document_id
         where l.book_id = $1 and l.account_id = $2 and e.date <= $3::date
         group by d.id
       ) x
       where owed <> 0 group by party_id order by sum(owed) desc, party_id`,
      [this.#desk.bookId, ROLES[this.#kind].owed, asOf],
    );
    const names = ["notDue", "days1to30", "days31to60", "days61to90", "over90"] as const;
    const buckets = (sums: readonly unknown[]): Buckets => {
      const of = (name: (typeof names)[number]) => sums.reduce<bigint>((sum, row) => sum + BigInt(text(row, name)), 0n);
      const money = (value: bigint) => formatMoney(value, decimals);
      return {
        notDue: money(of("notDue")),
        days1to30: money(of("days1to30")),
        days31to60: money(of("days31to60")),
        days61to90: money(of("days61to90")),
        over90: money(of("over90")),
        total: money(names.reduce((sum, name) => sum + of(name), 0n)),
      };
    };
    return {
      asOf,
      currency,
      rows: rows.map((row) => ({ ...this.#label({ id: text(row, "party_id"), name: text(row, "party_name") }), ...buckets([row]) })),
      totals: buckets(rows),
    };
  }

  protected async open(input: NewDocument<L>, party: Party): Promise<Recorded> {
    const kind = this.#kind;
    return untilSettled(async () => {
      const books = await this.#ready();
      const problems = headerProblems("id", input.id, input.date);
      if (!isDate(input.due)) problems.push(problem("due", "invalid_date", "`due` must be a real date written YYYY-MM-DD."));
      else if (isDate(input.date) && input.due < input.date) problems.push(problem("due", "invalid_date", "`due` is before `date`."));
      if (!party?.id?.trim() || !party.name?.trim()) {
        problems.push(problem(kind === "invoice" ? "customer" : "supplier", "invalid_party", "Say who it is with, as `{ id, name }`."));
      }
      const { currency = books.currency } = input;
      const rate = currency === books.currency ? null : parseRate(input.rate);
      if (!/^[A-Z]{3}$/.test(currency)) problems.push(problem("currency", "invalid_currency", '`currency` must be a three-letter code such as "USD".'));
      else rateProblem(input.rate, currency, books, problems);
      const { counter, total, tax, taxValue } = this.#lines(input.lines, moneyOf(currency, rate, books), books, problems);
      if (tax > 0n ? !isTaxDue(input.taxDue) : input.taxDue !== undefined && !isTaxDue(input.taxDue)) {
        problems.push(problem("taxDue", "required", '`taxDue` must say when this tax falls due: "on_invoice" or "on_payment". It depends on your country and tax scheme.'));
      }
      if (problems.length === 0 && total === 0n) problems.push(problem("lines", "zero_amount", "This adds up to zero, so there is nothing to owe."));
      if (problems.length > 0) throw new LedgerError("invalid", problems);

      const value = taxValue + counter.reduce((sum, line) => sum + line.debit + line.credit, 0n);
      const after: Standing = { ...NOTHING, billed: total, billedTax: tax, carried: value, tax: taxValue, taxOnPayment: input.taxDue === "on_payment" };
      const taxDue = input.taxDue ?? null;
      const draft: Draft = {
        key: `event:${kind}.created:${input.id}`,
        date: input.date,
        description: `${kind === "invoice" ? "Invoice" : "Bill"} ${input.id}, ${party.name}`,
        event: `${kind}.created`,
        eventId: input.id,
        lines: [...movement(kind, NOTHING, after), ...counter],
        owed: { amount: total, tax, currency },
        evidence: input.evidence,
      };
      const stored = await this.#desk.stored(draft.key);
      if (stored) {
        const was = await this.#find(input.id);
        return this.#desk.again(repeated(stored, `${kind} ${input.id}`, "voided", [
          ...(stored.date === draft.date ? [] : [`its date was ${stored.date}`]),
          ...(was.due === input.due ? [] : [`it was due ${was.due}`]),
          ...(was.party.id === party.id ? [] : [`it was with "${was.party.id}"`]),
          ...(was.currency === currency && sameRate(was.rate, input.rate) ? [] : ["its currency or rate was different"]),
          ...(lineSet(stored.lines) === lineSet(draft.lines) && was.total === total && was.taxDue === taxDue ? [] : ["its amounts, accounts or tax were different"]),
        ]), input.evidence);
      }
      refuseFaults(draft, books);
      return this.#desk.write(draft, books, { create: { kind, number: input.id, party, due: input.due, taxDue, currency, rate: rate && input.rate ? input.rate : null } });
    });
  }

  /** Records something that changes a document already there. */
  protected act(action: string, number: string, input: { id: string; date: string; evidence?: readonly Cite[] | undefined }, description: string, plan: Plan): Promise<Recorded> {
    const event = `${this.#kind}.${action}`;
    return untilSettled(async () => {
      const books = await this.#ready();
      const problems = headerProblems("id", input.id, input.date);
      const document = await this.#find(number);
      const { counter, owed, apply, rest = "exchange_gains" } = plan({ books, document, problems });
      if (problems.length > 0) throw new LedgerError("invalid", problems);

      const key = `event:${event}:${input.id}`;
      const stored = await this.#desk.stored(key);
      if (stored) {
        // Tax lines follow from what was paid before, so only the caller's own part is compared.
        const theirs = stored.lines.filter((line) => !FILLED.has(line.account));
        return this.#desk.again(repeated(stored, `"${event}" ${input.id}`, "reversed", [
          ...(stored.documentId === document.uuid ? [] : [`it was for another ${this.#kind}`]),
          ...(stored.date === input.date ? [] : [`the date was ${stored.date}`]),
          ...((!counter || lineSet(theirs) === lineSet(counter)) && (!owed || stored.owed?.amount === owed.amount) ? [] : ["the amounts or accounts were different"]),
        ]), input.evidence);
      }
      const refuse: Refuse = (path, code, message) => {
        throw new LedgerError("invalid", [problem(path, code, message)]);
      };
      const name = `${this.#kind === "invoice" ? "Invoice" : "Bill"} ${number}`;
      if (document.void) refuse("id", "void", `${name} was voided.`);
      if (document.standing.writtenOff > 0n) refuse("id", "written_off", `${name} was written off. Reverse the write-off first.`);
      if (input.date < document.date) {
        refuse("date", "too_early", `\`date\` is before the ${this.#kind}'s own, ${document.date}.${action === "paid" ? ` For money paid ahead, record it to an account such as "${this.#kind === "invoice" ? "customer_deposits" : "deposits_paid"}" on its day, then pay the ${this.#kind} from that account.` : ""}`);
      }

      const before = document.standing;
      const { after, value } = apply(before, refuse);
      const change = outstanding(after) - outstanding(before);
      after.carried = carry(outstanding(before), before.carried, change, value);
      const lines = [...movement(this.#kind, before, after), ...(counter ?? [])];
      lines.push(...balancing(rest, lines));
      if (lines.length < 2) refuse("amount", "too_small", `This is worth less than the smallest amount of ${books.currency}, so there is nothing to record.`);
      const draft: Draft = {
        key,
        date: input.date,
        description,
        event,
        eventId: input.id,
        lines,
        owed: { amount: change, tax: after.billedTax - before.billedTax, currency: document.currency },
        evidence: input.evidence,
      };
      refuseFaults(draft, books);
      return this.#desk.write(draft, books, { id: document.uuid, changes: document.changes });
    });
  }

  #money(action: "paid" | "refunded", number: string, payment: Payment): Promise<Recorded> {
    const { account = "bank" } = payment;
    const description = `${action === "paid" ? "Payment" : "Refund"} ${payment.id} for ${this.#kind} ${number}`;
    return this.act(action, number, payment, description, ({ books, document, problems }) => {
      const { currency } = document;
      const { decimals } = moneyOf(currency, null, books);
      const show = (value: bigint) => formatMoney(value, decimals);
      const amount = readAmount("amount", payment.amount, decimals, problems);
      const value = currency === books.currency ? amount : valueOf(payment, amount, currency, books, problems);
      if (currency === books.currency) {
        for (const field of ["rate", "bookAmount"] as const) {
          if (payment[field] !== undefined) problems.push(problem(field, "unknown_field", `${number} is in ${currency}, the book's own currency, so leave out \`${field}\`.`));
        }
      }
      accountProblem("account", account, ["asset", "liability"], books, problems);
      const { feeAccount = "bank_charges" } = payment;
      const fee = payment.fee === undefined ? 0n : readAmount("fee", payment.fee, books.decimals, problems);
      if (payment.fee !== undefined) accountProblem("feeAccount", feeAccount, ["expense"], books, problems);
      const kept = books.accounts.get(account)?.currency;
      if (kept !== undefined && kept !== currency) {
        problems.push(problem("account", "wrong_currency", `"${account}" is kept in ${kept} and this ${this.#kind} is in ${currency}. Use an account in ${currency} or ${books.currency}, then \`book.transfer\`.`));
      }
      const moneyIn = (this.#kind === "invoice") === (action === "paid");
      if (fee !== 0n && kept !== undefined) problems.push(problem("fee", "wrong_currency", `"${account}" is kept in ${kept}. Record this fee as its own entry.`));
      else if (moneyIn && fee >= value && fee !== 0n) problems.push(problem("fee", "too_much", `A fee of ${formatMoney(fee, books.decimals)} leaves nothing of ${formatMoney(value, books.decimals)}.`));
      const foreign = kept === undefined ? undefined : amount;
      const change = action === "paid" ? -1n : 1n;
      return {
        counter: [moneyIn ? debit(account, value - fee, foreign) : credit(account, value + fee, foreign), ...(fee === 0n ? [] : [debit(feeAccount, fee)])],
        owed: { amount: change * amount, tax: 0n },
        apply: (at, refuse) => {
          const left = outstanding(at);
          if (action === "refunded" && amount > at.paid) refuse("amount", "too_much", `Only ${show(at.paid)} was paid, so ${show(amount)} cannot go back.`);
          if (action === "paid" && amount > left) {
            refuse("amount", "too_much", left > 0n
              ? `Only ${show(left)} is still owed, so ${show(amount)} is too much. Pay that much of it, and record the rest as its own entry to an account for money paid ahead, such as "${this.#kind === "invoice" ? "customer_deposits" : "deposits_paid"}". Both can cite the same line, each with its \`amount\`.`
              : "Nothing is owed on it any more.");
          }
          return { after: { ...at, paid: at.paid - change * amount }, value: change * value };
        },
      };
    });
  }

  #lines(input: readonly L[], money: Money, books: Books, problems: Problem[]): ReadLines {
    const kind = this.#kind;
    const read: ReadLines = { counter: [], total: 0n, tax: 0n, taxValue: 0n };
    if (!Array.isArray(input) || input.length === 0) {
      problems.push(problem("lines", "required", "`lines` needs at least one line, such as `{ net: \"100.00\" }`."));
      return read;
    }
    for (const [i, line] of input.entries()) {
      const at = `lines[${i}]`;
      const amount = (field: "net" | "tax", value: unknown): bigint => {
        const parsed = parseMoney(value, money.decimals);
        if (parsed.ok) return parsed.value;
        problems.push(problem(`${at}.${field}`, "invalid_amount", `\`${field}\` ${parsed.message}`));
        return 0n;
      };
      const known = ["net", "tax", "account", ...(kind === "bill" ? ["claimTax"] : [])];
      for (const field of Object.keys(line)) {
        if (!known.includes(field)) problems.push(problem(`${at}.${field}`, "unknown_field", `A line does not take \`${field}\`.`, closest(field, known)));
      }
      const net = amount("net", line.net);
      const tax = line.tax === undefined ? 0n : amount("tax", line.tax);
      const account = line.account ?? (kind === "invoice" ? "sales" : "");
      accountProblem(`${at}.account`, account, LINE_TYPES[kind], books, problems);
      const claim: unknown = kind === "invoice" ? true : Reflect.get(line, "claimTax");
      if (tax > 0n && typeof claim !== "boolean") {
        problems.push(problem(`${at}.claimTax`, "required", "`claimTax` must say whether you may claim this tax back: true or false. If not, it is part of the cost."));
      }
      const taxValue = money.inBook(tax);
      const own = money.inBook(net) + (claim === true ? 0n : taxValue);
      if (own > 0n) read.counter.push(kind === "invoice" ? credit(account, own) : debit(account, own));
      if (claim === true) {
        read.tax += tax;
        read.taxValue += taxValue;
      }
      read.total += net + tax;
    }
    return read;
  }

  async #ready(): Promise<Books> {
    const books = await this.#desk.load();
    const missing = [...Object.values(ROLES[this.#kind]), "exchange_gains"].filter((id) => !books.accounts.has(id));
    if (missing.length === 0) return books;
    throw fail("invalid", "book", `This book has no ${missing.map((id) => `"${id}"`).join(", ")} account. Add \`...tradeAccounts\` to your pack's accounts and call \`openBook\` again.`);
  }

  async #look(number: string): Promise<StoredDocument | null> {
    const { rows } = await this.#desk.db.query(`${SELECT} where d.book_id = $1 and d.kind = $2 and d.number = $3`, [this.#desk.bookId, this.#kind, number]);
    return rows.length > 0 ? readDocument(rows[0]) : null;
  }

  async #find(number: string): Promise<StoredDocument> {
    const document = await this.#look(number);
    if (document) return document;
    throw fail("not_found", "id", `This book has no ${this.#kind} "${number}".`);
  }

  #show(document: StoredDocument, decimals: number): Figures & P {
    const { number, party, date, due, currency, rate, standing, total, taxNotDue } = document;
    const money = (value: bigint) => formatMoney(value, decimalsOf(currency));
    return {
      ...this.#label(party),
      id: number,
      date,
      due,
      currency,
      rate,
      status: statusOf(document),
      total: money(total),
      credited: money(document.void ? 0n : total - standing.billed),
      paid: money(standing.paid),
      writtenOff: money(standing.writtenOff),
      outstanding: money(outstanding(standing)),
      carriedAt: formatMoney(standing.carried, decimals),
      taxNotDue: formatMoney(taxNotDue, decimals),
    };
  }
}

/** Money customers owe you. */
export class Invoices extends Documents<{ customer: Party }, InvoiceLine> {
  constructor(desk: Desk) {
    super(desk, "invoice", (customer) => ({ customer }));
  }

  create(invoice: NewInvoice): Promise<Recorded> {
    return this.open(invoice, invoice.customer);
  }

  /**
   * Gives up on what is still owed. Tax that was waiting for payment is
   * dropped with it. Tax already due stays due: whether you may take it back
   * depends on your country, so record that with `post` when you do.
   */
  writeOff(id: string, options: { id: string; date: string; reason: string; evidence?: readonly Cite[] }): Promise<Recorded> {
    return this.act("written_off", id, options, `Invoice ${id} written off: ${options.reason}`, ({ books, problems }) => {
      if (!options.reason?.trim()) problems.push(problem("reason", "required", "`reason` must say why you are giving up on it."));
      accountProblem("account", "bad_debts", ["expense"], books, problems);
      return {
        rest: "bad_debts",
        apply: (at, refuse) => {
          const left = outstanding(at);
          return left > 0n ? { after: { ...at, writtenOff: left }, value: -at.carried } : refuse("id", "nothing_owed", "Nothing is owed on it, so there is nothing to write off.");
        },
      };
    });
  }
}

/** Money you owe suppliers. */
export class Bills extends Documents<{ supplier: Party }, BillLine> {
  constructor(desk: Desk) {
    super(desk, "bill", (supplier) => ({ supplier }));
  }

  create(bill: NewBill): Promise<Recorded> {
    return this.open(bill, bill.supplier);
  }
}

type Refuse = (path: string, code: string, message: string) => never;

type Plan = (given: { books: Books; document: StoredDocument; problems: Problem[] }) => {
  /** The caller's own side of the entry. */
  counter?: Line[];
  /** The change they asked for, in the document's currency, to tell a retry from a different request. */
  owed?: { amount: bigint; tax: bigint };
  /** Where any difference goes. Defaults to exchange gains, and there is none in the book's own currency. */
  rest?: "exchange_gains" | "bad_debts";
  /** Where the document should stand after and what the change is worth in the book's currency, or a refusal. */
  apply(at: Standing, refuse: Refuse): { after: Standing; value: bigint };
};

function readAmount(field: string, input: unknown, decimals: number, problems: Problem[]): bigint {
  const parsed = parseMoney(input, decimals);
  if (!parsed.ok) problems.push(problem(field, "invalid_amount", `\`${field}\` ${parsed.message}`));
  else if (parsed.value === 0n) problems.push(problem(field, "zero_amount", `\`${field}\` is zero, so no money moved.`));
  return parsed.ok ? parsed.value : 0n;
}

/** What a payment in another currency was worth, from its rate or the amount itself. */
function valueOf({ rate, bookAmount }: Payment, amount: bigint, currency: string, books: Chart, problems: Problem[]): bigint {
  if ((rate === undefined) === (bookAmount === undefined)) {
    problems.push(problem("rate", "required", `This is in ${currency}. Say what it was worth in ${books.currency}: either \`rate\`, or \`bookAmount\` if you know the ${books.currency} amount that moved.`));
    return 0n;
  }
  if (bookAmount !== undefined) return readAmount("bookAmount", bookAmount, books.decimals, problems);
  rateProblem(rate, currency, books, problems);
  const parsed = parseRate(rate);
  return parsed ? moneyOf(currency, parsed, books).inBook(amount) : 0n;
}

function rateProblem(rate: string | undefined, currency: string, books: Chart, problems: Problem[]): void {
  if (currency === books.currency) {
    if (rate !== undefined) problems.push(problem("rate", "unknown_field", `This is in ${currency}, the book's own currency, so leave out \`rate\`.`));
  } else if (!parseRate(rate)) {
    problems.push(problem("rate", rate === undefined ? "required" : "invalid_rate", `\`rate\` must say how many ${books.currency} one ${currency} is worth, as a string such as ${RATE_EXAMPLE}.`));
  }
}

/** "4.4" and "4.40" are the same rate. */
function sameRate(a: string | null, b: string | undefined): boolean {
  const [x, y] = [parseRate(a), parseRate(b)];
  return x && y ? x.numerator * y.denominator === y.numerator * x.denominator : x === y;
}

const isTaxDue = (value: unknown): value is TaxDue => value === "on_invoice" || value === "on_payment";

/** The answer to a repeated request, or a conflict if it says otherwise. */
function repeated(stored: StoredEntry, what: string, how: string, differs: readonly string[]): Recorded {
  if (stored.reversedBy) throw undone(what, how, differs);
  if (differs.length > 0) throw fail("conflict", "id", `${what} is already recorded, but ${differs.join(" and ")}.`);
  return { entryId: stored.id, created: false };
}

function refuseFaults(draft: Draft, chart: Chart): void {
  const faults = lineProblems(draft.lines, chart);
  if (faults.length > 0) throw new LedgerError("invalid", faults);
}

function accountProblem(path: string, id: string, types: readonly AccountType[], { accounts }: Chart, problems: Problem[]): void {
  const fits = [...accounts.values()].filter((a) => types.includes(a.type) && !FILLED.has(a.id)).map((a) => a.id);
  if (fits.includes(id)) return;
  const near = closest(id, fits);
  const kinds = types.length > 1 ? `${types.slice(0, -1).join(", ")} or ${types.at(-1)}` : types.join();
  const why = !id ? "`account` is required." : FILLED.has(id) ? `The ledger fills in "${id}" itself.` : accounts.has(id) ? `"${id}" does not fit here.` : `This book has no account "${id}".`;
  problems.push(problem(path, "invalid_account", `${why} Name an ${kinds} account${near.length ? "." : `, such as ${fits.slice(0, 5).map((f) => `"${f}"`).join(", ")}.`}`, near));
}
