import { dayAfter, isDate } from "./dates.ts";
import { Bills, documentById, Invoices, untilSettled, type Desk, type DocumentWrite, type StoredDocument } from "./documents.ts";
import { list, sqlState, text, textOrNull, type Db } from "./db.ts";
import { draftEntry, draftEvent, draftLines, lineSet, problem, type Chart, type Draft, type Drafted, type EntryInput } from "./entry.ts";
import { closest, fail, LedgerError, undone, type Problem } from "./errors.ts";
import { approve, checkBook, forget, type Approval, type Check } from "./check.ts";
import { Evidence, evidenceError, resolveCitations, writeCitations, type Citation, type Cite, type Finding } from "./evidence.ts";
import { convert, parseRate, RATE_EXAMPLE } from "./exchange.ts";
import { decimalsOf, formatMoney, parseMoney } from "./money.ts";
import { ACCOUNT_TYPES, accountFault, growsByDebit, type Account, type EventInput, type EventRecipe, type Events, type Fields, type Line, type Pack } from "./recipe.ts";
import * as reports from "./reports.ts";
import type { Balance, BalanceSheet, ProfitAndLoss, TrialBalance } from "./reports.ts";
import { CLOSED_PERIOD, migrationSql } from "./schema.ts";
import { balancing, signed } from "./settlement.ts";
import { FILLED, type DocumentKind } from "./trade.ts";
import { verify, type Verification } from "./verify.ts";

/** What `record` takes for one event of a pack. */
export type InputOf<R> = R extends { readonly fields: infer F extends Fields } ? EventInput<F> : never;

export interface Recorded {
  entryId: string;
  /** False when this was already in the books, so nothing was written. */
  created: boolean;
  /** What a person has to look at before the month closes, such as an expense with no document. */
  attention?: Finding[];
}

export interface EntryLine {
  account: string;
  name: string;
  debit: string | null;
  credit: string | null;
  /** On an account kept in another currency, the same amount in that currency. */
  foreign: { currency: string; amount: string } | null;
}

export interface Entry {
  id: string;
  date: string;
  description: string;
  /** What happened and your id for it. Null for an entry posted by hand. */
  event: { name: string; id: string } | null;
  /** The entry this one cancels out. */
  reverses: string | null;
  /** The entry that cancels this one out. */
  reversedBy: string | null;
  /** The invoice or bill it belongs to, with your id for that. */
  document: { kind: DocumentKind; id: string } | null;
  lines: EntryLine[];
  /** The statement lines and documents it cites, and how much of each, in that evidence's own currency. */
  evidence: { id: string; currency: string; amount: string }[];
}

export type Preview =
  | { ok: true; description: string; lines: EntryLine[] }
  | { ok: false; problems: readonly Problem[] };

export interface EntryQuery {
  /** Only entries that touch this account. */
  account?: string;
  from?: string;
  to?: string;
  /** 1 to 200. Defaults to 50. */
  limit?: number;
  /** `nextCursor` from the page before. */
  cursor?: string;
}

export interface BookSummary {
  id: string;
  name: string;
  currency: string;
  closedThrough: string | null;
}

export interface AccountLine {
  entryId: string;
  date: string;
  description: string;
  event: Entry["event"];
  debit: string | null;
  credit: string | null;
  /** The account's balance after this line. */
  balance: string;
  /** The line and the balance after it in the account's own currency, if that is another one. */
  foreign: { amount: string; balance: string } | null;
}

/**
 * Balances are positive on the side the account normally grows: debits for
 * assets and expenses, credits for everything else.
 */
export interface AccountHistory {
  account: Account;
  from: string;
  to: string;
  currency: string;
  opening: string;
  lines: AccountLine[];
  closing: string;
  /** The same balances in the account's own currency, if that is another one. */
  foreign: { currency: string; opening: string; closing: string } | null;
  nextCursor: string | null;
}

export interface Transfer {
  /** Your own id for it. Recording it twice is safe. */
  id: string;
  date: string;
  /** Each amount is in its account's own currency. */
  from: { account: string; amount: string };
  to: { account: string; amount: string };
  /** What it was worth in the book's currency. Only needed when neither account is in it. */
  bookAmount?: string;
  /** The statement lines that show the money leave and arrive. */
  evidence?: readonly Cite[];
}

/** One amount in another currency, brought to a day's rate. */
export interface Revalued {
  /** The account it is in: a foreign account, `receivable` or `payable`. */
  account: string;
  currency: string;
  /** How much of that currency. Negative when you owe it. */
  amount: string;
  /** What the books carried it at, and what it is worth, in the book's currency. */
  carriedAt: string;
  worth: string;
  /** Negative for a loss. */
  gain: string;
}

export interface Books extends Chart {
  name: string;
  currency: string;
  closedThrough: string | null;
  /** Every entry must rest on evidence, or wait for a person. */
  evidenceRequired: boolean;
}

export interface StoredEntry {
  id: string;
  position: string;
  date: string;
  description: string;
  event: string | null;
  eventId: string | null;
  reverses: string | null;
  reversedBy: string | null;
  /** The invoice or bill it belongs to, by the ledger's own id. */
  documentId: string | null;
  document: Entry["document"];
  owed: { amount: bigint; tax: bigint; currency: string } | null;
  lines: Line[];
  evidence: Entry["evidence"];
}

export class Ledger<E extends Events> {
  readonly #db: Db;
  readonly #pack: Pack<E>;

  constructor(db: Db, pack: Pack<E>) {
    this.#db = plain(db);
    this.#pack = pack;
  }

  /** Creates or updates the ledger's tables. Safe to run on every start. */
  async migrate(): Promise<void> {
    await this.#db.query(migrationSql());
  }

  /**
   * Opens a set of books, one per business. Safe to repeat: books already
   * open are left as they are, and gain any account the pack has added since.
   */
  async openBook(input: {
    id: string;
    name: string;
    currency: string;
    /**
     * "required" for books kept from statements and documents, such as by an
     * accounting firm: every entry must cite evidence, or wait for a person.
     * It cannot be undone.
     */
    evidence?: "required";
  }): Promise<Book<E>> {
    if (!input.id.trim() || !input.name.trim()) throw fail("invalid", "id", "A book needs an `id` and a `name`.");
    if (!/^[A-Z]{3}$/.test(input.currency)) {
      throw fail("invalid", "currency", '`currency` must be a three-letter code such as "MYR".');
    }
    if (input.evidence !== undefined && input.evidence !== "required") throw fail("invalid", "evidence", '`evidence` is "required", or left out.');
    const { rows: clashes } = await this.#db.query(
      `select a.code, a.name, p.name as ours from cynco_ledger.accounts a join jsonb_to_recordset($2::text::jsonb) as p (id text, code text, name text) on p.code = a.code and p.id <> a.id
       where a.book_id = $1 and not exists (select 1 from cynco_ledger.accounts b where b.book_id = $1 and b.id = p.id) order by a.code`,
      [input.id, JSON.stringify(this.#pack.accounts)],
    );
    if (clashes.length > 0) {
      const [first] = clashes;
      throw fail("conflict", "id", `Book "${input.id}" was opened with another chart of accounts: its ${text(first, "code")} is "${text(first, "name")}", not "${text(first, "ours")}". Open it with the pack it was opened with, or use another \`id\`.`);
    }
    await this.#db.query(
      `with book as (
         insert into cynco_ledger.books (id, name, currency, evidence_required) values ($1, $2, $3, $5) on conflict (id) do update
         set evidence_required = true where $5 and not cynco_ledger.books.evidence_required
       )
       insert into cynco_ledger.accounts (book_id, id, code, name, type, currency, statements)
       select $1, a.id, a.code, a.name, a.type, a.currency, coalesce(a.statements, false)
       from jsonb_to_recordset($4::text::jsonb) as a (id text, code text, name text, type text, currency text, statements boolean)
       on conflict (book_id, id) do update set statements = true where excluded.statements and not cynco_ledger.accounts.statements`,
      [input.id, input.name, input.currency, JSON.stringify(this.#pack.accounts), input.evidence === "required"],
    );
    const { rows } = await this.#db.query("select currency from cynco_ledger.books where id = $1", [input.id]);
    const currency = text(rows[0], "currency");
    if (currency !== input.currency) {
      throw fail("conflict", "currency", `Book "${input.id}" is already open in ${currency}. A book keeps one currency.`);
    }
    return this.book(input.id);
  }

  /** The books you have opened, in order of id. */
  async books(query: { search?: string; limit?: number; cursor?: string } = {}): Promise<{ books: BookSummary[]; nextCursor: string | null }> {
    const { search, limit = 50, cursor } = query;
    requireLimit(limit);
    const { rows } = await this.#db.query(
      `select id, name, currency, closed_through::text as closed_through from cynco_ledger.books
       where ($1::text is null or strpos(lower(id), lower($1)) > 0 or strpos(lower(name), lower($1)) > 0)
         and ($2::text is null or id > $2)
       order by id limit $3::int`,
      [search ?? null, cursor ?? null, limit + 1],
    );
    const books = rows.slice(0, limit).map((row) => ({
      id: text(row, "id"),
      name: text(row, "name"),
      currency: text(row, "currency"),
      closedThrough: textOrNull(row, "closed_through"),
    }));
    return { books, nextCursor: rows.length > limit ? (books.at(-1)?.id ?? null) : null };
  }

  /** Checks every entry in every book, and that the protections are on. */
  verify(): Promise<Verification> {
    return verify(this.#db);
  }

  /** The books already open under `id`. */
  book(id: string): Book<E> {
    return new Book(this.#db, this.#pack, id);
  }
}

export class Book<E extends Events> {
  readonly id: string;
  /** What customers owe you. */
  readonly invoices: Invoices;
  /** What you owe suppliers. */
  readonly bills: Bills;
  /** Statements and documents, which entries cite. */
  readonly evidence: Evidence;
  readonly #db: Db;
  readonly #pack: Pack<E>;

  constructor(given: Db, pack: Pack<E>, id: string) {
    const db = plain(given);
    this.id = id;
    this.#db = db;
    this.#pack = pack;
    const desk: Desk = {
      bookId: id,
      db,
      load: () => this.#load(),
      stored: async (key) => (await this.#select("e.key = $2", [key]))[0] ?? null,
      history: async (document) => {
        const books = await this.#load();
        const entries = await this.#select("e.document_id = $2::uuid", [document], null);
        return entries.map((entry) => this.#show(entry, books));
      },
      write: async (draft, books, document) => {
        refuseClosed(draft.date, books);
        const citations = await resolveCitations(this.#db, this.id, books, draft);
        const entryId = await this.#insert(draft, null, document, null, citations);
        return entryId === null ? null : this.#recorded(entryId, books, citations);
      },
      again: (recorded, evidence) => this.#again(recorded, evidence),
      reverse: (entryId, options) => this.reverse(entryId, options),
    };
    this.invoices = new Invoices(desk);
    this.bills = new Bills(desk);
    this.evidence = new Evidence(db, id, () => this.#load());
  }

  /**
   * The same book, writing through your transaction: the ledger entry and
   * your own rows are saved together, or neither is.
   */
  in(tx: Db): Book<E> {
    return new Book(tx, this.#pack, this.id);
  }

  /** Records something that happened. Recording it again changes nothing. */
  async record<K extends keyof E & string>(event: K, input: InputOf<E[K]>): Promise<Recorded> {
    const books = await this.#load();
    return this.#write(this.#draftEvent(event, input, books), books);
  }

  /** What `record` would write, or everything wrong with it. Writes nothing. */
  async preview<K extends keyof E & string>(event: K, input: InputOf<E[K]>): Promise<Preview> {
    const books = await this.#load();
    return this.#preview(this.#draftEvent(event, input, books), books);
  }

  /** Posts an entry whose debits and credits you choose yourself. */
  async post(entry: EntryInput): Promise<Recorded> {
    const books = await this.#load();
    return this.#write(draftEntry(entry, books), books);
  }

  /** What `post` would write, or everything wrong with it. Writes nothing. */
  async previewEntry(entry: EntryInput): Promise<Preview> {
    const books = await this.#load();
    return this.#preview(draftEntry(entry, books), books);
  }

  /** One entry by the id `record` and `post` return, or null. */
  async entry(entryId: string): Promise<Entry | null> {
    const books = await this.#load();
    const [found] = isUuid(entryId) ? await this.#select("e.id = $2::uuid", [entryId]) : [];
    return found ? this.#show(found, books) : null;
  }

  /** The entry an event wrote, or null if it was never recorded. */
  async find<K extends keyof E & string>(event: K, id: string): Promise<Entry | null> {
    const books = await this.#load();
    const [found] = await this.#select("e.key = $2", [`event:${event}:${id}`]);
    return found ? this.#show(found, books) : null;
  }

  /**
   * Cancels an entry with its mirror image, leaving both in the history. Use
   * it for mistakes: a customer's refund is its own event. The reversal is
   * dated like the original unless you give a `date`.
   */
  async reverse(entryId: string, options: { reason: string; date?: string }): Promise<Recorded> {
    return untilSettled(async () => {
      const books = await this.#load();
      const [original] = isUuid(entryId) ? await this.#select("e.id = $2::uuid", [entryId]) : [];
      if (!original) throw fail("not_found", "entryId", `This book has no entry "${entryId}".`);
      if (original.reverses) throw fail("invalid", "entryId", "This entry is itself a reversal. Record the original again under a new id.");
      if (!options.reason.trim()) throw fail("invalid", "reason", "`reason` must say why the entry is reversed.");
      if (original.reversedBy) return { entryId: original.reversedBy, created: false };
      const date = options.date ?? original.date;
      if (!isDate(date) || date < original.date) {
        throw fail("invalid", "date", `\`date\` must be a real date on or after the entry's own, ${original.date}.`);
      }
      const document = original.documentId === null ? null : await documentById(this.#db, original.documentId);
      if (document) refuseOutOfOrder(original, document);
      const draft: Draft = {
        key: `reversal:${original.id}`,
        date,
        description: `Reversal: ${options.reason.trim()}`,
        event: null,
        eventId: null,
        lines: original.lines.map((line) => ({ ...line, debit: line.credit, credit: line.debit })),
        ...(original.owed ? { owed: { ...original.owed, amount: -original.owed.amount, tax: -original.owed.tax } } : {}),
      };
      refuseClosed(date, books);
      const written = await this.#insert(draft, original.id, document && { id: document.uuid, changes: document.changes });
      // Null means someone else reversed it, or changed its document, first.
      return written === null ? null : { entryId: written, created: true };
    });
  }

  /**
   * Moves money between your own accounts, in the same currency or not. Record
   * a fee the bank took on its own, as an expense.
   */
  async transfer(input: Transfer): Promise<Recorded> {
    const books = await this.#load();
    const problems: Problem[] = [];
    const read = (side: "from" | "to") => {
      const { account, amount } = input[side];
      const found = books.accounts.get(account);
      if (!found || FILLED.has(account) || (found.type !== "asset" && found.type !== "liability")) {
        const fits = [...books.accounts.values()].filter((a) => (a.type === "asset" || a.type === "liability") && !FILLED.has(a.id)).map((a) => a.id);
        problems.push(problem(`${side}.account`, "invalid_account", `"${account}" is not an account this book keeps money in.`, closest(account, fits)));
      }
      const parsed = parseMoney(amount, decimalsOf(found?.currency ?? books.currency));
      if (!parsed.ok) problems.push(problem(`${side}.amount`, "invalid_amount", `\`amount\` ${parsed.message}`));
      return { account, currency: found?.currency, amount: parsed.ok ? parsed.value : 0n };
    };
    const from = read("from");
    const to = read("to");
    let value = from.currency === undefined ? from.amount : to.amount;
    if (from.currency !== undefined && to.currency !== undefined) {
      const parsed = parseMoney(input.bookAmount, books.decimals);
      if (parsed.ok) value = parsed.value;
      else problems.push(problem("bookAmount", "required", `Neither account is kept in ${books.currency}. Say what this was worth in ${books.currency}, as \`bookAmount\`.`));
    } else if (input.bookAmount !== undefined) {
      problems.push(problem("bookAmount", "unknown_field", `One of the accounts is kept in ${books.currency}, which already says what this was worth, so leave out \`bookAmount\`.`));
    }
    if (problems.length === 0 && from.currency === to.currency && from.amount !== to.amount) {
      problems.push(problem("to.amount", "unequal", "Both accounts are in the same currency, so both amounts must be the same."));
    }
    if (problems.length > 0) throw new LedgerError("invalid", problems);
    const line = (side: typeof from, sign: bigint): Line => signed(side.account, sign * value, side.currency === undefined ? undefined : side.amount);
    const name = (id: string) => books.accounts.get(id)?.name ?? id;
    const drafted = draftLines(
      { id: input.id, date: input.date, event: "exchange.transferred", description: `${name(from.account)} to ${name(to.account)}`, evidence: input.evidence },
      [line(to, 1n), line(from, -1n)],
      books,
    );
    return this.#write(drafted, books);
  }

  /**
   * Brings everything in other currencies to a day's rates, usually the last
   * day of a month, before you read its reports. Cash moves for good. What is
   * still owed moves for that day only and goes back the next, because its
   * real gain or loss is known only when it is paid.
   *
   * Run it again after recording something late, or with a corrected rate: it
   * writes only the difference. Then run it again for the days after.
   */
  async revalue({ date, rates }: { date: string; rates: Readonly<Record<string, string>> }): Promise<{ created: boolean; items: Revalued[] }> {
    if (!isDate(date)) throw fail("invalid", "date", "`date` must be a real date written YYYY-MM-DD.");
    let created = false;
    for (let tries = 0; tries < 100; tries++) {
      const books = await this.#load();
      const { items, cash, owed } = await this.#revaluation(date, rates, books);
      if (cash.length === 0 && owed.length === 0) return { created, items };
      refuseClosed(date, books);
      for (const [part, lines] of Object.entries({ cash, owed })) {
        if (lines.length === 0) continue;
        // Numbered, so two runs at once cannot both write the same difference.
        const { rows } = await this.#db.query(
          "select count(*)::text as n from cynco_ledger.entries where book_id = $1 and event = 'exchange.revalued' and starts_with(event_id, $2)",
          [this.id, `${date}:${part}:`],
        );
        const eventId = `${date}:${part}:${Number(text(rows[0], "n")) + 1}`;
        const draft: Draft = {
          key: `event:exchange.revalued:${eventId}`,
          date,
          description: `${part === "cash" ? "Foreign cash" : "Foreign amounts owed"} at the rates of ${date}`,
          event: "exchange.revalued",
          eventId,
          lines,
        };
        if ((await this.#insert(draft, null, null, part === "owed" ? dayAfter(date) : null)) !== null) created = true;
      }
      // Go round again: it ends when nothing is left to bring to the rate.
    }
    throw new Error("These books kept changing while the ledger revalued them. Try again.");
  }

  /**
   * Cites evidence for an entry already in the books, such as one your app
   * recorded before the bank statement came. Cite every line of an account
   * the entry moves at once: the entry must move it by exactly those lines.
   */
  async cite(entryId: string, evidence: readonly Cite[]): Promise<Recorded> {
    const books = await this.#load();
    const [stored] = isUuid(entryId) ? await this.#select("e.id = $2::uuid", [entryId]) : [];
    if (!stored) throw fail("not_found", "entryId", `This book has no entry "${entryId}".`);
    if (stored.reverses || stored.reversedBy) throw fail("invalid", "entryId", "This entry is reversed, or is itself a reversal, so it explains nothing.");
    const citations = await resolveCitations(this.#db, this.id, books, { date: stored.date, lines: stored.lines, owed: stored.owed ?? undefined, event: stored.event, evidence }, stored);
    await writeCitations(this.#db, this.id, stored.id, citations);
    return this.#recorded(stored.id, books, citations);
  }

  /**
   * Where the books disagree with their statements and documents, and what
   * waits for a person, through a date: by default, the latest one in them.
   * The books can close when it is \`ready\`.
   */
  check(options: { through?: string } = {}): Promise<Check> {
    return checkBook(this.#db, this.id, options);
  }

  /** Records a person's word on an entry or a piece of evidence the ledger cannot judge. */
  approve(approval: Approval): Promise<void> {
    return approve(this.#db, this.id, approval);
  }

  /** Stops an approved entry from speaking for later ones like it. What it approved stays approved. */
  forget(entryId: string): Promise<void> {
    return forget(this.#db, this.id, entryId);
  }

  /**
   * Closes the books through a date. Nothing on or before it can be written.
   * A book with statements or documents closes only when \`check\` is ready.
   */
  async close(through: string): Promise<void> {
    if (!isDate(through)) throw fail("invalid", "through", "`through` must be a real date written YYYY-MM-DD.");
    const { closedThrough, evidenceRequired } = await this.#load();
    if (closedThrough === through) return;
    const { rows: seen } = await this.#db.query("select 1 from cynco_ledger.evidence where book_id = $1 limit 1", [this.id]);
    const checked = evidenceRequired || seen.length > 0;
    if (checked) refuseOpen(await this.check({ through }));
    const { rows } = await this.#db.query(
      `with closed as (
         update cynco_ledger.books set closed_through = $2::date
         where id = $1 and (closed_through is null or closed_through < $2::date)
         returning id
       ), logged as (
         insert into cynco_ledger.closings (book_id, closed_through) select id, $2::date from closed
       )
       select id from closed`,
      [this.id, through],
    );
    if (rows.length === 0) {
      const now = await this.#load();
      if (now.closedThrough === through) return;
      throw fail("conflict", "through", `The books are already closed through ${now.closedThrough}. To move that back, use \`reopen\`.`);
    }
    if (!checked) return;
    // An entry may have come in between the check and the close. Nothing can now.
    try {
      refuseOpen(await this.check({ through }));
    } catch (error) {
      await this.reopen({ closedThrough, reason: "Something was recorded while the books were closing" });
      throw error;
    }
  }

  /**
   * Moves the closed date back to `closedThrough`, or opens everything with
   * null. The reason is kept in the history of closings.
   */
  async reopen(options: { closedThrough: string | null; reason: string }): Promise<void> {
    const { closedThrough: to, reason } = options;
    if (to !== null && !isDate(to)) throw fail("invalid", "closedThrough", "`closedThrough` must be a real date written YYYY-MM-DD, or null.");
    if (!reason.trim()) throw fail("invalid", "reason", "`reason` must say why the books are reopened.");
    await this.#load();
    const { rows } = await this.#db.query(
      `with opened as (
         update cynco_ledger.books set closed_through = $2::date
         where id = $1 and closed_through is not null and ($2::date is null or closed_through > $2::date)
         returning id
       ), logged as (
         insert into cynco_ledger.closings (book_id, closed_through, reason) select id, $2::date, $3 from opened
       )
       select id from opened`,
      [this.id, to, reason],
    );
    if (rows.length === 0) throw fail("conflict", "closedThrough", "The books are not closed that far, so there is nothing to reopen.");
  }

  /** Adds an account of your own. */
  async addAccount(account: Account): Promise<void> {
    const fault = accountFault(account);
    if (fault) throw fail("invalid", "account", fault);
    await this.#load();
    const { rows } = await this.#db.query(
      `insert into cynco_ledger.accounts (book_id, id, code, name, type, currency, statements) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict do nothing returning id`,
      [this.id, account.id, account.code, account.name, account.type, account.currency ?? null, account.statements === true],
    );
    if (rows.length > 0) return;
    const { currency, accounts } = await this.#load();
    const existing = accounts.get(account.id);
    const same = existing?.code === account.code && existing.name === account.name && existing.type === account.type;
    if (same && (existing.currency ?? currency) === (account.currency ?? currency)) {
      const { rows: was } = await this.#db.query("select statements::text as statements from cynco_ledger.accounts where book_id = $1 and id = $2", [this.id, account.id]);
      if (account.statements === undefined || (text(was[0], "statements") === "true") === account.statements) return;
      if (!account.statements) throw fail("conflict", "statements", `"${account.id}" gets statements, and this cannot be switched off: its books would no longer have to agree with them.`);
      await this.#db.query("update cynco_ledger.accounts set statements = true where book_id = $1 and id = $2", [this.id, account.id]);
      return;
    }
    throw fail("conflict", "account", `This book already has an account with the id "${account.id}" or the code "${account.code}".`);
  }

  async accounts(): Promise<Account[]> {
    return [...(await this.#load()).accounts.values()];
  }

  /** The book's name, currency and closed date. */
  async summary(): Promise<BookSummary> {
    const { name, currency, closedThrough } = await this.#load();
    return { id: this.id, name, currency, closedThrough };
  }

  /** The date of the most recent entry, or of the most recent evidence when nothing is booked yet. Null for an empty book. */
  async latestDate(): Promise<string | null> {
    const { rows } = await this.#db.query("select coalesce((select max(date) from cynco_ledger.entries where book_id = $1), (select max(date) from cynco_ledger.evidence where book_id = $1))::text as date", [this.id]);
    return textOrNull(rows[0], "date");
  }

  /** Entries in date order, a page at a time. */
  async entries(query: EntryQuery = {}): Promise<{ entries: Entry[]; nextCursor: string | null }> {
    const { account, from, to, limit = 50, cursor } = query;
    const books = await this.#load();
    if (account !== undefined) requireAccount(account, books);
    requireRange(from, to);
    requireLimit(limit);
    const [afterDate, afterPosition] = readCursor(cursor, 2);
    const found = await this.#select(
      `($2::text is null or exists (
          select 1 from cynco_ledger.lines x where x.entry_id = e.id and x.book_id = $1 and x.account_id = $2))
       and ($3::date is null or e.date >= $3::date)
       and ($4::date is null or e.date <= $4::date)
       and ($5::date is null or (e.date, e.position) > ($5::date, $6::bigint))`,
      [account ?? null, from ?? null, to ?? null, afterDate, afterPosition],
      limit + 1,
    );
    const page = found.slice(0, limit);
    const last = page.at(-1);
    return {
      entries: page.map((entry) => this.#show(entry, books)),
      nextCursor: found.length > limit && last ? `${last.date}_${last.position}` : null,
    };
  }

  /** Every line on one account, with its running balance, a page at a time. */
  async history(accountId: string, query: { from: string; to: string; limit?: number; cursor?: string }): Promise<AccountHistory> {
    const { from, to, limit = 50, cursor } = query;
    const books = await this.#load();
    const account = requireAccount(accountId, books);
    requireRange(from, to);
    requireLimit(limit);
    const [afterDate, afterPosition, afterLine] = readCursor(cursor, 3);
    const lines = `from cynco_ledger.lines l join cynco_ledger.entries e on e.id = l.entry_id
      where l.book_id = $1 and l.account_id = $2`;
    const { rows: sums } = await this.#db.query(
      `select coalesce(sum(l.debit - l.credit) filter (where e.date < $3::date), 0)::text as opening,
              coalesce(sum(l.debit - l.credit) filter (where e.date <= $4::date), 0)::text as closing,
              coalesce(sum(l.debit - l.credit) filter (where (e.date, e.position, l.line_no) <= ($5::date, $6::bigint, $7::int)), 0)::text as reached,
              coalesce(sum(${FOREIGN}) filter (where e.date < $3::date), 0)::text as foreign_opening,
              coalesce(sum(${FOREIGN}) filter (where e.date <= $4::date), 0)::text as foreign_closing,
              coalesce(sum(${FOREIGN}) filter (where (e.date, e.position, l.line_no) <= ($5::date, $6::bigint, $7::int)), 0)::text as foreign_reached
       ${lines}`,
      [this.id, accountId, from, to, afterDate, afterPosition, afterLine],
    );
    const { rows } = await this.#db.query(
      `select e.id::text as entry_id, e.date::text as date, e.position::text as position, l.line_no::text as line_no,
              e.description, e.event, e.event_id, l.debit::text as debit, l.credit::text as credit,
              coalesce(${FOREIGN}, 0)::text as foreign_amount
       ${lines} and e.date >= $3::date and e.date <= $4::date
         and ($5::date is null or (e.date, e.position, l.line_no) > ($5::date, $6::bigint, $7::int))
       order by e.date, e.position, l.line_no limit $8::int`,
      [this.id, accountId, from, to, afterDate, afterPosition, afterLine, limit + 1],
    );
    const sign = growsByDebit(account.type) ? 1n : -1n;
    const money = (value: bigint) => formatMoney(value, books.decimals);
    const { currency: own } = account;
    const inOwn = (value: bigint) => formatMoney(value * sign, decimalsOf(own ?? books.currency));
    let balance = BigInt(text(sums[0], cursor === undefined ? "opening" : "reached"));
    let foreign = BigInt(text(sums[0], cursor === undefined ? "foreign_opening" : "foreign_reached"));
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      account,
      from,
      to,
      currency: books.currency,
      opening: money(BigInt(text(sums[0], "opening")) * sign),
      lines: page.map((row) => {
        const debit = BigInt(text(row, "debit"));
        const credit = BigInt(text(row, "credit"));
        balance += debit - credit;
        const moved = BigInt(text(row, "foreign_amount"));
        foreign += moved;
        return {
          entryId: text(row, "entry_id"),
          date: text(row, "date"),
          description: text(row, "description"),
          event: eventOf(textOrNull(row, "event"), textOrNull(row, "event_id")),
          debit: debit > 0n ? money(debit) : null,
          credit: credit > 0n ? money(credit) : null,
          balance: money(balance * sign),
          foreign: own === undefined ? null : { amount: inOwn(moved), balance: inOwn(foreign) },
        };
      }),
      closing: money(BigInt(text(sums[0], "closing")) * sign),
      foreign:
        own === undefined
          ? null
          : { currency: own, opening: inOwn(BigInt(text(sums[0], "foreign_opening"))), closing: inOwn(BigInt(text(sums[0], "foreign_closing"))) },
      nextCursor: rows.length > limit && last ? ["date", "position", "line_no"].map((c) => text(last, c)).join("_") : null,
    };
  }

  async trialBalance({ asOf }: { asOf: string }): Promise<TrialBalance> {
    const { currency, decimals, balances } = await this.#balances(null, asOf);
    return { asOf, currency, ...reports.trialBalance(balances, decimals) };
  }

  async profitAndLoss({ from, to }: { from: string; to: string }): Promise<ProfitAndLoss> {
    const { currency, decimals, balances } = await this.#balances(from, to);
    return { from, to, currency, ...reports.profitAndLoss(balances, decimals) };
  }

  async balanceSheet({ asOf }: { asOf: string }): Promise<BalanceSheet> {
    const { currency, decimals, balances } = await this.#balances(null, asOf);
    return { asOf, currency, ...reports.balanceSheet(balances, decimals) };
  }

  /** What is held and owed in other currencies on a day, and the lines that bring it to `rates`. */
  async #revaluation(date: string, rates: Readonly<Record<string, string>>, books: Books) {
    const { rows } = await this.#db.query(
      `select l.account_id as account, a.currency, sum(${FOREIGN})::text as amount, sum(l.debit - l.credit)::text as carried
       from cynco_ledger.lines l
       join cynco_ledger.entries e on e.id = l.entry_id
       join cynco_ledger.accounts a on a.book_id = l.book_id and a.id = l.account_id
       where l.book_id = $1 and e.date <= $2::date and a.currency <> $3
       group by l.account_id, a.currency
       union all
       select case d.kind when 'invoice' then 'receivable' else 'payable' end, d.currency,
              sum(case d.kind when 'invoice' then e.owed else -e.owed end)::text, sum(x.carried)::text
       from cynco_ledger.documents d
       join cynco_ledger.entries e on e.document_id = d.id
       cross join lateral (
         select coalesce(sum(l.debit - l.credit), 0) as carried from cynco_ledger.lines l
         where l.entry_id = e.id and l.account_id in ('receivable', 'payable')
       ) x
       where d.book_id = $1 and e.date <= $2::date and d.currency <> $3
       group by d.kind, d.currency
       order by account, currency`,
      [this.id, date, books.currency],
    );
    const held = rows
      .map((row) => ({ account: text(row, "account"), currency: text(row, "currency"), amount: BigInt(text(row, "amount")), carried: BigInt(text(row, "carried")) }))
      .filter((h) => h.amount !== 0n || h.carried !== 0n);
    const problems = [...new Set(held.filter((h) => h.amount !== 0n).map((h) => h.currency))]
      .filter((currency) => !parseRate(Object.hasOwn(rates, currency) ? rates[currency] : undefined))
      .map((currency) => problem(`rates.${currency}`, "required", `These books hold ${currency} on ${date}. \`rates.${currency}\` must say how many ${books.currency} one ${currency} was worth, as a string such as ${RATE_EXAMPLE}.`));
    if (problems.length > 0) throw new LedgerError("invalid", problems);

    const cash: Line[] = [];
    let adjustment = 0n;
    const items = held.map(({ account, currency, amount, carried }): Revalued => {
      const rate = parseRate(rates[currency]);
      const worth = rate ? convert(amount, rate, decimalsOf(currency), books.decimals) : 0n;
      const gain = worth - carried;
      // Lines on a foreign account say how much of it moved: here, none.
      if (books.accounts.get(account)?.currency === undefined) adjustment += gain;
      else if (gain !== 0n) cash.push(signed(account, gain, 0n));
      const money = (value: bigint) => formatMoney(value, books.decimals);
      return { account, currency, amount: formatMoney(amount, decimalsOf(currency)), carriedAt: money(carried), worth: money(worth), gain: money(gain) };
    });
    if (cash.length > 0) {
      requireAccount("exchange_gains_cash", books);
      cash.push(...balancing("exchange_gains_cash", cash));
    }
    // An earlier run for this day is still in place until tomorrow, so write what it lacks.
    const { rows: before } = await this.#db.query(
      `select coalesce(sum(l.debit - l.credit), 0)::text as sum from cynco_ledger.lines l join cynco_ledger.entries e on e.id = l.entry_id
       where l.book_id = $1 and l.account_id = 'exchange_adjustments' and e.date <= $2::date`,
      [this.id, date],
    );
    const lacks = adjustment - BigInt(text(before[0], "sum"));
    if (lacks !== 0n) for (const id of ["exchange_adjustments", "exchange_gains_unrealised"]) requireAccount(id, books);
    const owed = lacks === 0n ? [] : [signed("exchange_adjustments", lacks), signed("exchange_gains_unrealised", -lacks)];
    return { items, cash, owed };
  }

  async #load(): Promise<Books> {
    const { rows } = await this.#db.query(
      `select b.name, b.currency, b.closed_through::text as closed_through, b.evidence_required::text as evidence_required,
              (select json_agg(json_build_object('id', a.id, 'code', a.code, 'name', a.name, 'type', a.type, 'currency', a.currency, 'statements', a.statements::text) order by a.code)
               from cynco_ledger.accounts a where a.book_id = b.id)::text as accounts
       from cynco_ledger.books b where b.id = $1`,
      [this.id],
    );
    const [row] = rows;
    if (!row) throw fail("not_found", "book", `There are no books "${this.id}". Open them first with \`openBook\`.`);
    const currency = text(row, "currency");
    const accounts = list(row, "accounts").map((a): Account => {
      const own = textOrNull(a, "currency");
      return {
        id: text(a, "id"),
        code: text(a, "code"),
        name: text(a, "name"),
        type: accountType(text(a, "type")),
        // A US dollar account is an ordinary one in books kept in US dollars.
        ...(own === null || own === currency ? {} : { currency: own }),
        ...(text(a, "statements") === "true" ? { statements: true } : {}),
      };
    });
    return {
      name: text(row, "name"),
      currency,
      decimals: decimalsOf(currency),
      closedThrough: textOrNull(row, "closed_through"),
      evidenceRequired: text(row, "evidence_required") === "true",
      accounts: new Map(accounts.map((a) => [a.id, a])),
    };
  }

  #draftEvent(name: string, input: object, chart: Chart): Drafted {
    const recipes: Events = this.#pack.events;
    const recipe: EventRecipe | undefined = Object.hasOwn(recipes, name) ? recipes[name] : undefined;
    if (recipe) return draftEvent(name, recipe, input, chart);
    const suggestions = closest(name, Object.keys(recipes));
    const hint = suggestions.length ? ` Did you mean ${suggestions.map((s) => `"${s}"`).join(" or ")}?` : "";
    return { ok: false, problems: [{ path: "event", code: "unknown_event", message: `There is no event "${name}".${hint}`, suggestions }] };
  }

  async #preview(drafted: Drafted, books: Books): Promise<Preview> {
    if (!drafted.ok) return drafted;
    const { draft } = drafted;
    try {
      const existing = await this.#existing(draft);
      if (!existing) refuseClosed(draft.date, books);
    } catch (error) {
      if (error instanceof LedgerError) return { ok: false, problems: error.problems };
      throw error;
    }
    return { ok: true, description: draft.description, lines: showLines(draft.lines, books) };
  }

  async #write(drafted: Drafted, books: Books): Promise<Recorded> {
    if (!drafted.ok) throw new LedgerError("invalid", drafted.problems);
    const { draft } = drafted;
    // Before the period check: a retry must succeed even after the month closes.
    const existing = await this.#existing(draft);
    if (existing) return this.#again(existing, draft.evidence);
    refuseClosed(draft.date, books);
    const citations = await resolveCitations(this.#db, this.id, books, draft);
    const entryId = await this.#insert(draft, null, null, null, citations);
    if (entryId !== null) return this.#recorded(entryId, books, citations);

    // Someone else recorded the same thing between the check and the insert.
    const winner = await this.#existing(draft);
    if (!winner) throw new Error("The ledger refused a duplicate it cannot find. Retry in a new transaction.");
    return winner;
  }

  /**
   * Writes an entry and its lines, or returns null if its key is taken or its
   * document has changed since it was read. It is one statement, so all of it
   * is saved or none is, even when the caller is not in a transaction. With
   * `undoneOn`, the reversal for that day is part of it too.
   */
  async #insert(
    draft: Draft,
    reverses: string | null = null,
    document: DocumentWrite | null = null,
    undoneOn: string | null = null,
    citations: readonly Citation[] = [],
  ): Promise<string | null> {
    const total = draft.lines.reduce((sum, line) => sum + line.debit, 0n);
    const lines = draft.lines.map((line, i) => ({
      line_no: i + 1,
      account_id: line.account,
      debit: line.debit.toString(),
      credit: line.credit.toString(),
      foreign_amount: line.foreign?.toString() ?? null,
    }));
    const [source, extra] = documentSource(document, draft.date);
    const { rows } = await this.#db
      .query(
        `with document as (${source}), entry as (
           insert into cynco_ledger.entries (book_id, key, date, description, event, event_id, reverses, total, line_count, owed, owed_tax, document_id)
           select $1, $2, $3::date, $4, $5, $6, $7::uuid, $8::bigint, $9::int, $11::bigint, $12::bigint, document.id from document
           -- Any conflict, not only the key: two reversals of one entry can meet on \`reverses\` first.
           on conflict do nothing
           returning id, book_id
         ), undo as (
           insert into cynco_ledger.entries (book_id, key, date, description, reverses, total, line_count)
           select book_id, 'reversal:' || id, $13::date, 'Reversal: rates move on', id, $8::bigint, $9::int from entry where $13::date is not null
           returning id, book_id
         ), written as (
           insert into cynco_ledger.lines (entry_id, book_id, line_no, account_id, debit, credit, foreign_amount)
           select e.id, e.book_id, l.line_no, l.account_id, case when e.undo then l.credit else l.debit end,
                  case when e.undo then l.debit else l.credit end, l.foreign_amount
           from (select id, book_id, false as undo from entry union all select id, book_id, true from undo) e,
                jsonb_to_recordset($10::text::jsonb) as l (line_no int, account_id text, debit bigint, credit bigint, foreign_amount bigint)
         ), cited as (
           insert into cynco_ledger.citations (entry_id, evidence_id, book_id, amount)
           select e.id, c.evidence_id, e.book_id, c.amount from entry e, jsonb_to_recordset($${14 + extra.length}::text::jsonb) as c (evidence_id uuid, amount bigint)
         )
         select id::text as id from entry`,
        [
          this.id, draft.key, draft.date, draft.description, draft.event, draft.eventId, reverses,
          total.toString(), lines.length, JSON.stringify(lines),
          draft.owed?.amount.toString() ?? null, draft.owed?.tax.toString() ?? null, undoneOn, ...extra,
          JSON.stringify(citations.map((c) => ({ evidence_id: c.evidenceId, amount: c.amount.toString() }))),
        ],
      )
      .catch((error: unknown) => {
        if (sqlState(error) === CLOSED_PERIOD) throw closedError(draft.date);
        throw evidenceError(error);
      });
    return rows.length > 0 ? text(rows[0], "id") : null;
  }

  /** Something already in the books, recorded again: it gains whatever evidence it did not cite yet. */
  async #again(recorded: Recorded, evidence: readonly Cite[] | undefined): Promise<Recorded> {
    if (evidence === undefined || evidence.length === 0) return recorded;
    const [stored] = await this.#select("e.id = $2::uuid", [recorded.entryId]);
    const cited = new Set(stored?.evidence.map((c) => c.id));
    const more = evidence.filter((cite) => !cited.has(typeof cite === "string" ? cite : cite.id));
    return more.length === 0 ? recorded : { ...(await this.cite(recorded.entryId, more)), created: false };
  }

  /** A new entry, with what a person has to look at in it. */
  async #recorded(entryId: string, books: Books, citations: readonly Citation[]): Promise<Recorded> {
    if (!books.evidenceRequired && citations.length === 0) return { entryId, created: true };
    const { attention } = await checkBook(this.#db, this.id, { entryId });
    return attention.length > 0 ? { entryId, created: true, attention } : { entryId, created: true };
  }

  /** The entry already holding this key, or a conflict if it says otherwise. */
  async #existing(draft: Draft): Promise<Recorded | null> {
    const [stored] = await this.#select("e.key = $2", [draft.key]);
    if (!stored) return null;
    const what = draft.event ? `"${draft.event}" ${draft.eventId}` : "This entry";
    const differs = [
      ...(stored.date === draft.date ? [] : [`the date was ${stored.date}`]),
      ...(lineSet(stored.lines) === lineSet(draft.lines) ? [] : ["the amounts or accounts were different"]),
    ];
    if (stored.reversedBy) throw undone(what, "reversed", differs);
    if (differs.length > 0) {
      throw fail("conflict", "id", `${what} is already recorded, but ${differs.join(" and ")}. To correct it, reverse it and record it under a new id.`);
    }
    return { entryId: stored.id, created: false };
  }

  async #select(where: string, params: unknown[], limit: number | null = 1): Promise<StoredEntry[]> {
    const { rows } = await this.#db.query(
      `select e.id::text as id, e.position::text as position, e.date::text as date, e.description, e.event, e.event_id,
              e.reverses::text as reverses, e.document_id::text as document_id,
              e.owed::text as owed, e.owed_tax::text as owed_tax,
              (select d.kind || ' ' || d.number from cynco_ledger.documents d where d.id = e.document_id) as document,
              (select d.currency from cynco_ledger.documents d where d.id = e.document_id) as document_currency,
              (select r.id from cynco_ledger.entries r where r.reverses = e.id)::text as reversed_by,
              (select json_agg(json_build_object('account', l.account_id, 'debit', l.debit::text, 'credit', l.credit::text, 'foreign', l.foreign_amount::text) order by l.line_no)
               from cynco_ledger.lines l where l.entry_id = e.id)::text as lines,
              (select json_agg(json_build_object('id', v.key, 'currency', v.currency, 'amount', abs(c.amount)::text) order by v.position)
               from cynco_ledger.citations c join cynco_ledger.evidence v on v.id = c.evidence_id where c.entry_id = e.id)::text as evidence
       from cynco_ledger.entries e
       where e.book_id = $1 and ${where}
       order by e.date, e.position
       ${limit === null ? "" : `limit ${limit}`}`,
      [this.id, ...params],
    );
    return rows.map((row) => ({
      id: text(row, "id"),
      position: text(row, "position"),
      date: text(row, "date"),
      description: text(row, "description"),
      event: textOrNull(row, "event"),
      eventId: textOrNull(row, "event_id"),
      reverses: textOrNull(row, "reverses"),
      reversedBy: textOrNull(row, "reversed_by"),
      documentId: textOrNull(row, "document_id"),
      document: documentOf(textOrNull(row, "document")),
      owed: textOrNull(row, "owed") === null ? null : { amount: BigInt(text(row, "owed")), tax: BigInt(text(row, "owed_tax")), currency: text(row, "document_currency") },
      evidence: list(row, "evidence").map((c) => {
        const currency = text(c, "currency");
        return { id: text(c, "id"), currency, amount: formatMoney(BigInt(text(c, "amount")), decimalsOf(currency)) };
      }),
      lines: list(row, "lines").map((l) => {
        const foreign = textOrNull(l, "foreign");
        return {
          account: text(l, "account"),
          debit: BigInt(text(l, "debit")),
          credit: BigInt(text(l, "credit")),
          ...(foreign === null ? {} : { foreign: BigInt(foreign) }),
        };
      }),
    }));
  }

  #show(entry: StoredEntry, books: Books): Entry {
    const { id, date, description, event, eventId, reverses, reversedBy, document, lines, evidence } = entry;
    return {
      id,
      date,
      description,
      event: eventOf(event, eventId),
      reverses,
      reversedBy,
      document,
      lines: showLines(lines, books),
      evidence,
    };
  }

  async #balances(from: string | null, to: string): Promise<Books & { balances: Balance[] }> {
    if (!isDate(to)) throw fail("invalid", from === null ? "asOf" : "to", "Dates must be real dates written YYYY-MM-DD.");
    requireRange(from ?? undefined, to);
    const books = await this.#load();
    const { rows } = await this.#db.query(
      `select l.account_id as account, sum(l.debit - l.credit)::text as balance
       from cynco_ledger.entries e join cynco_ledger.lines l on l.entry_id = e.id
       where e.book_id = $1 and ($2::date is null or e.date >= $2::date) and e.date <= $3::date
       group by l.account_id`,
      [this.id, from, to],
    );
    const sums = new Map(rows.map((row) => [text(row, "account"), BigInt(text(row, "balance"))]));
    return { ...books, balances: [...books.accounts.values()].map((a) => ({ ...a, balance: sums.get(a.id) ?? 0n })) };
  }
}

/** The SQL that yields the document's id, or no row if it has moved on. */
function documentSource(document: DocumentWrite | null, date: string): [string, unknown[]] {
  if (document === null) return ["select null::uuid as id", []];
  if ("create" in document) {
    const { kind, number, party, due, taxDue, currency, rate } = document.create;
    return [
      `insert into cynco_ledger.documents (book_id, kind, number, party_id, party_name, date, due, tax_due, currency, rate)
       values ($1, $14, $15, $16, $17, $18::date, $19::date, $20, $21, $22::numeric) on conflict (book_id, kind, number) do nothing returning id`,
      [kind, number, party.id, party.name, date, due, taxDue, currency, rate],
    ];
  }
  return [
    "update cynco_ledger.documents set changes = changes + 1 where id = $14::uuid and changes = $15::bigint returning id",
    [document.id, document.changes],
  ];
}

/**
 * An invoice's entries build on each other: how much tax a payment makes due
 * depends on those before it. So they come off in the order they went on.
 */
function refuseOutOfOrder(entry: StoredEntry, document: StoredDocument): void {
  if (document.lastEntry === entry.id) return;
  throw fail(
    "conflict",
    "entryId",
    `"${document.number}" has later entries that build on this one. Reverse those first, latest first. If a payment bounced or was returned, record it with \`refund\` instead.`,
  );
}

/** A line's amount in its account's own currency, debits positive. */
const FOREIGN = "case when l.credit > 0 then -l.foreign_amount else l.foreign_amount end";

export const isUuid = (value: string): boolean => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

function accountType(value: string) {
  const type = ACCOUNT_TYPES.find((t) => t === value);
  if (!type) throw new TypeError(`Unknown account type "${value}".`);
  return type;
}

const eventOf = (name: string | null, id: string | null): Entry["event"] => (name !== null && id !== null ? { name, id } : null);

/** Reads "invoice INV-1". */
function documentOf(value: string | null): Entry["document"] {
  if (value === null) return null;
  const space = value.indexOf(" ");
  return { kind: value.slice(0, space) === "invoice" ? "invoice" : "bill", id: value.slice(space + 1) };
}

function requireLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw fail("invalid", "limit", "`limit` must be a whole number from 1 to 200.");
}

/** Splits a cursor into its date and numbers; all null for the first page. */
function readCursor(cursor: string | undefined, size: 2 | 3): (string | null)[] {
  if (cursor === undefined) return [null, null, null].slice(0, size);
  const [date, ...numbers] = cursor.split("_");
  if (!isDate(date) || numbers.length !== size - 1 || !numbers.every((n, i) => (i === 0 ? /^\d{1,18}$/ : /^\d{1,9}$/).test(n))) {
    throw fail("invalid", "cursor", "`cursor` must be the `nextCursor` of the page before.");
  }
  return [date, ...numbers];
}

function requireAccount(id: string, { accounts }: Chart): Account {
  const account = accounts.get(id);
  if (account) return account;
  const near = closest(id, accounts.keys());
  throw fail("invalid", "account", `This book has no account "${id}".${near.length ? ` Did you mean "${near[0]}"?` : ""}`);
}

function requireRange(from: string | undefined, to: string | undefined): void {
  for (const [name, value] of Object.entries({ from, to })) {
    if (value !== undefined && !isDate(value)) throw fail("invalid", name, `\`${name}\` must be a real date written YYYY-MM-DD.`);
  }
  if (from !== undefined && to !== undefined && from > to) throw fail("invalid", "from", "`from` must not be after `to`.");
}

const closedError = (date: string, through?: string): LedgerError =>
  fail(
    "period_closed",
    "date",
    `${date} is in a closed period${through ? `: the books are closed through ${through}` : ""}. Use a later date, or \`reopen\` the books.`,
  );

function refuseOpen({ ready, problems, attention }: Check): void {
  if (ready) return;
  const open = [...problems, ...attention].slice(0, 50);
  throw new LedgerError("not_ready", open.map((f) => ({ path: f.evidence ?? f.entry ?? "books", code: f.code, message: `${f.message} ${f.fix}` })));
}

function refuseClosed(date: string, { closedThrough }: Books): void {
  if (closedThrough !== null && date <= closedThrough) throw closedError(date, closedThrough);
}

const showLines = (lines: readonly Line[], { accounts, decimals }: Chart): EntryLine[] =>
  lines.map(({ account, debit, credit, foreign }) => {
    const currency = accounts.get(account)?.currency;
    return {
      account,
      name: accounts.get(account)?.name ?? account,
      debit: debit > 0n ? formatMoney(debit, decimals) : null,
      credit: credit > 0n ? formatMoney(credit, decimals) : null,
      foreign: currency === undefined || foreign === undefined ? null : { currency, amount: formatMoney(foreign, decimalsOf(currency)) },
    };
  });

/** The database, with text it cannot hold refused in the ledger's own words. */
const plain = (db: Db): Db => ({
  query: (sql, params) =>
    db.query(sql, params).catch((error: unknown) => {
      if (sqlState(error) !== "22021") throw error;
      throw fail("invalid", "text", "Some of this text holds a character no text can have, such as a NUL. Type it again.");
    }),
});

/** Connects a pack of recipes to your Postgres. */
export const createLedger = <const E extends Events>(options: { db: Db; pack: Pack<E> }): Ledger<E> =>
  new Ledger(options.db, options.pack);
